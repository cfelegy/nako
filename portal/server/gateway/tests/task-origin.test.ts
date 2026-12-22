import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { PortalStateStore } from "../../../../agent/src/db/portal-state.ts";
import { createPortal } from "../../app.ts";
import { Store } from "../../store/store.ts";
import { type InboundMessage, NakoRuntime } from "../runtime.ts";
import { readThreadPage } from "../../../../agent/src/transcript/thread-page.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const REQUEST = "slack:C1:1700000000.000001";
const RULES = "build sam's asks right away; hold the PR for alex's review; ask access questions in the slack thread";
const QUESTION = "alex, can i open a route to this stack for sam only?";
const PRIVATE = "the gate key lives in the local config";

type Step = { text: string } | { call: string; args: unknown };

function sse(steps: Step[]): Response {
  const events: Array<{ event: string; data: unknown }> = [{ event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } }];
  for (const [index, step] of steps.entries()) {
    const block = "text" in step ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${crypto.randomUUID().slice(0, 8)}`, name: step.call };
    const delta = "text" in step ? { type: "text_delta", text: step.text } : { type: "input_json_delta", partial_json: JSON.stringify(step.args) };
    events.push(
      { event: "content_block_start", data: { type: "content_block_start", index, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index } },
    );
  }
  const stop = steps.some(step => "call" in step) ? "tool_use" : "end_turn";
  events.push({ event: "message_delta", data: { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } } }, { event: "message_stop", data: { type: "message_stop" } });
  return new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** A runtime with a fake model (`answer` replies to the last message), a fake Slack outbox and a fake Portal. */
async function setup(answer: (last: string) => Step[], portalDir?: string) {
  const root = mkdtempSync(join(tmpdir(), "nako-origin-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const systems: string[] = [];
  const payloads: string[] = [];
  const fetch = async (_url: unknown, options?: { body?: string }) => {
    const body = JSON.parse(options?.body ?? "{}") as { system?: unknown; messages?: unknown[] };
    systems.push(JSON.stringify(body.system ?? ""));
    payloads.push(JSON.stringify(body.messages ?? []));
    return sse(answer(JSON.stringify(body.messages?.at(-1) ?? "")));
  };
  const outbox: Array<{ target: string; message: string }> = [];
  const slack = { failNext: 0 };
  const steered: string[] = [];
  const db = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome: root, database: db });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  runtime.facade = createAgentFacade(runtime, {
    connectMcp: false, fetch: fetch as never, agyCommand: null,
    onSendMessage: async ({ target, message }) => {
      if (slack.failNext > 0) {
        slack.failNext--;
        throw new Error("slack is down");
      }
      outbox.push({ target, message });
      return { ok: true, platform: "slack", ts: [String(outbox.length)] };
    },
    portalDir,
    portalApiCall: portalDir ? undefined : async (method, path) => {
      if (method === "POST" && path === "/sessions") return { session: (await runtime.ensureChat("portal", "build", { title: "build" })).id };
      steered.push(path);
      return { ok: true };
    },
  });
  cleanups.push(() => runtime.close());
  return { runtime, outbox, slack, systems, payloads, steered };
}

const spawn = (args: Record<string, unknown>): Step[] => [{ call: "tool_call", args: { calls: [{ name: "spawn_thread", arguments: args }] } }];
const isToolResult = (last: string) => last.includes("tool_result");

test("a private reply to a legacy task after handoff runs no tools, applies no old rules and leaves relays blocked", async () => {
  const { runtime, outbox, systems } = await setup(last => {
    if (last.includes("posted nothing to")) return [{ call: "send_message", args: { target: REQUEST, message: "automatic reply" } }];
    if (isToolResult(last)) return [{ text: "private answer" }];
    return [{ call: "send_message", args: { target: REQUEST, message: "invented tool call" } }];
  });
  const chat = await runtime.ensureChat("portal", "old-task");
  await runtime.store.setKv(`task_origin:${chat.id}`, JSON.stringify({ replyTo: REQUEST, rules: RULES }));
  const live = (await runtime.store.handOff(chat.id))!;
  await runtime.store.appendMessage({ sessionId: live.id, role: "user", content: "earlier question" });
  const message = { platform: "portal", chatId: "old-task", userId: "owner", text: "continue here" };
  const reply = await runtime.handleInbound({ ...message, sender: { type: "user", id: "owner" } });
  expect(reply.text).toBe("private answer");
  expect(outbox).toEqual([]);
  expect(systems.join("")).not.toContain(RULES);
  const relay = await runtime.ensureChat("portal", "relay");
  await expect(runtime.handleInbound({ ...message, sender: { type: "thread", id: relay.id } })).rejects.toThrow();
  await expect(runtime.handleInbound({ ...message, trigger: "process", sender: { type: "process", id: "job" } })).rejects.toThrow();
  await expect(runtime.handleInbound(message)).rejects.toThrow();
  await expect(runtime.handleInbound({ ...message, trigger: "resume", sender: { type: "user", id: "owner" } })).rejects.toThrow();
  expect((await runtime.store.getMessages(live.id)).filter(m => m.role === "user").map(m => m.content)).toEqual(["earlier question", "continue here"]);
});

test("after two handoffs, a blocker reaches the Slack request once, with the requester's rules and nothing private", async () => {
  let phase: "working" | "blocked" | "posts" = "working";
  const { runtime, outbox, slack, systems, payloads } = await setup((last) => {
    if (last.includes("being handed off")) return [{ text: "NOTE: building the department mapping" }];
    if (last.includes("posted nothing to")) {
      return phase === "blocked" ? [{ call: "send_message", args: { target: REQUEST, message: QUESTION } }] : [{ text: "NO_REPLY" }];
    }
    if (last.includes("build the department mapping")) return spawn({ brief: "build the mapping", preset: "Good Code", reply_to: REQUEST, rules: RULES });
    if (isToolResult(last)) return [{ text: phase === "blocked" && last.includes("slack is down") ? `blocked on access. ${PRIVATE}` : "posted" }];
    if (phase === "blocked") return [{ call: "tool_call", args: { calls: [{ name: "send_message", arguments: { target: REQUEST, message: QUESTION } }] } }];
    if (phase === "posts") return [{ call: "send_message", args: { target: REQUEST, message: "the link is ready" } }];
    return [{ text: "continuing the build" }];
  });

  // A verified owner DM starts a Portal task with delivery to the Slack request.
  await runtime.config.set({ ...await runtime.config.get(), modules: { slack: { enabled: true, settings: { my_account: "U1" } } } });
  await runtime.access.add("slack-users", ["U1"]);
  await runtime.access.add("slack-admins", ["U1"]);
  await runtime.handleInbound({ platform: "slack", chatId: "D1:owner:U1", chatType: "dm", userId: "U1", text: "build the department mapping" });
  const first = (await runtime.findChat("portal", "build"))!;

  // Two handoffs. Nothing is owed yet, so nothing goes to Slack.
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "/handoff" });
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "/handoff" });
  const third = (await runtime.findChat("portal", "build"))!;
  expect((await runtime.store.getSession(third.parent_session_id!))?.parent_session_id).toBe(first.id);
  expect(outbox).toEqual([]);

  // The third thread is blocked and asks in Slack, but that post fails: it stays owed, and the
  // end-of-turn check gets it there once, without the private reply.
  phase = "blocked";
  slack.failNext = 1;
  systems.length = 0;
  payloads.length = 0;
  const out = await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox).toEqual([{ target: REQUEST, message: QUESTION }]);
  expect(out.text).toBe(`blocked on access. ${PRIVATE}`);
  expect(payloads[0]).toContain(RULES);

  // The check stays out of the Portal transcript; the reply to Alex there is still drawn.
  const drawn = (await readThreadPage(runtime.store, third, null, null)).messages.map(m => String(m.text));
  expect(drawn.some(text => text.includes("posted nothing to") || text.trim() === "NO_REPLY")).toBe(false);
  expect(drawn).toContain(`blocked on access. ${PRIVATE}`);

  // A turn with nothing owed posts nothing; a turn that posted itself isn't asked again.
  phase = "working";
  systems.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox).toHaveLength(1);
  expect(systems).toHaveLength(2);
  phase = "posts";
  systems.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  expect(outbox.map(m => m.message)).toEqual([QUESTION, "the link is ready"]);
  expect(systems).toHaveLength(2);
});

test("a thread working for one request isn't steered by another request, and a newer rule replaces the old one", async () => {
  let target = "";
  const { runtime, steered, systems, payloads } = await setup((last) => {
    if (last.includes("first ask")) return spawn({ brief: "first", preset: "Good Code", reply_to: REQUEST, rules: "old rule" });
    if (last.includes("other ask")) return spawn({ brief: "other", to: target, reply_to: "slack:C1:999.000" });
    if (last.includes("new rule please")) return spawn({ brief: "rule changed", to: target, reply_to: REQUEST, rules: "new rule" });
    if (last.includes("posted nothing to")) return [{ text: "NO_REPLY" }];
    return [{ text: "ok" }];
  });
  await runtime.handleInbound({ platform: "portal", chatId: "owner", text: "first ask" });
  target = (await runtime.findChat("portal", "build"))!.id;

  await runtime.handleInbound({ platform: "portal", chatId: "other", text: "other ask" });
  expect(steered).toEqual([]);

  await runtime.handleInbound({ platform: "portal", chatId: "owner", text: "new rule please" });
  expect(steered).toEqual([`/sessions/${target}/messages`]);
  systems.length = 0;
  payloads.length = 0;
  await runtime.handleInbound({ platform: "portal", chatId: "build", text: "keep going" });
  const latestContext = payloads[0]!.split("<verified_turn_context>").at(-1)!;
  expect(latestContext).toContain("new rule");
  expect(latestContext).not.toContain("old rule");
  expect(systems[0]).not.toContain("new rule");
});

async function permissionChat() {
  const dir = mkdtempSync(join(tmpdir(), "nako-team-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "portal.db"));
  cleanups.push(() => store.close());
  writeFileSync(join(dir, "local-token"), "test-local");
  const app = createPortal({ origin: "https://portal.example.test", data: dir, home: dir, webRoot: dir }, store);
  cleanups.push(() => app.close());
  const local = app.serveLocal(0);
  cleanups.push(() => local.stop(true));
  writeFileSync(join(dir, "local-url"), `http://127.0.0.1:${local.port}`);
  let calls: Step[] = [];
  const { runtime, outbox } = await setup(last => isToolResult(last) ? [{ text: "done" }] : calls, dir);
  await new PortalStateStore(runtime.database).putModelPreset({
    id: "staff", name: "Staff", instructions: "", pick: { provider: "anthropic", model: "claude-sonnet-5-5", effort: "", speed: "" },
  });
  const member = async (name: string, active = true) => {
    const { accountId } = store.invite(name, "user");
    if (active) store.addCredential(Buffer.from(name), Buffer.from("key"), 0, name, accountId);
    await runtime.store.setKv(`portal:role:${accountId}`, "user");
    return accountId;
  };
  const linked = await member("Kai");
  const solo = await member("Robin");
  const pending = await member("Pending", false);
  await runtime.access.add("slack-users", ["UOWNER", "UKAI", "UCASEY"]);
  await runtime.access.add("slack-admins", ["UOWNER"]);
  await runtime.config.update(config => {
    config.modules = { slack: { enabled: true, settings: { my_account: "UOWNER" } } };
    config.slack = {
      team_preset: "staff", coworker_access: true, default_profile: { team: "T1", permissions: "read docs" },
      people: [{ slack_id: "UKAI", portal_account: linked, permissions: "check stock", context: "warehouse" }],
    };
  });
  const ask = async (args: unknown[], overrides?: Partial<InboundMessage>) => {
    calls = args.map(input => ({ call: "tool_call", args: { calls: [{ name: "team_permissions", arguments: input }] } }));
    const message: InboundMessage = { platform: "portal", chatId: "private", userId: "owner", sender: { type: "user", id: "owner" },
      text: `team permissions: ${JSON.stringify(args)}`, ...overrides };
    await runtime.handleInbound(message);
    const session = await runtime.findChat(message.platform, message.chatId, message.accountId);
    const rows = await runtime.store.getMessages(session!.id);
    const results = rows.slice(rows.findLastIndex(row => row.role === "user")).filter(row => row.role === "tool");
    return results.map(row => {
      const result = JSON.parse(row.content!);
      return result.results?.[0] ?? result;
    });
  };
  return { runtime, ask, outbox, linked, solo, pending, store };
}

test("private owner permission changes preserve linked context and parallel edits, and clears follow future defaults", async () => {
  const { runtime, ask, linked, solo, pending, outbox } = await permissionChat();
  await runtime.ensureChat("slack", "D1:guest:dm:UCASEY", { userId: "UCASEY", displayName: "Casey", chatType: "dm" });
  const [list, linkedPrompt] = await ask([{ action: "list" }, { action: "show", slack_id: "UKAI" }]);
  expect(list.members).toContainEqual({ name: "Kai", portal_account: linked, slack_id: "UKAI" });
  expect(list.members).toContainEqual({ slack_id: "UCASEY", untrusted_slack_name: "Casey" });
  expect(JSON.stringify(list)).not.toContain(pending);
  expect(JSON.stringify(list)).not.toContain("UOWNER");
  expect(linkedPrompt).toMatchObject({ portal_account: linked, context: "warehouse", effective: "check stock", default_permissions: "read docs" });
  const [edit] = await ask([
    { action: "set", portal_account: linked, permissions: "prepare counts" },
    { action: "set", portal_account: solo, permissions: "check receipts" },
    { action: "set", slack_id: "UCASEY", permissions: "read samples" },
  ]);
  expect(edit).toMatchObject({ original: "check stock", effective: "prepare counts" });
  const saved = (await runtime.config.get()).slack!;
  expect(saved.people).toEqual(expect.arrayContaining([
    expect.objectContaining({ slack_id: "UKAI", portal_account: linked, context: "warehouse", permissions: "prepare counts" }),
    expect.objectContaining({ portal_account: solo, permissions: "check receipts" }),
  ]));
  const [casey] = await ask([{ action: "show", slack_id: "UCASEY" }]);
  expect(casey).toMatchObject({ effective: "read samples", inherits_default: false });
  const [reset] = await ask([{ action: "clear", slack_id: "UKAI" }, { action: "clear", portal_account: solo }, { action: "clear", slack_id: "UCASEY" }]);
  expect(reset).toMatchObject({ effective: "read docs", inherits_default: true });
  await runtime.config.update(config => { config.slack!.default_profile!.permissions = "review docs"; });
  const [after, plain, slack] = await ask([{ action: "show", portal_account: linked }, { action: "show", portal_account: solo }, { action: "show", slack_id: "UCASEY" }]);
  expect(slack).toMatchObject({ effective: "review docs", inherits_default: true });
  expect(after).toMatchObject({ slack_id: "UKAI", effective: "review docs", context: "warehouse" });
  expect(plain).toMatchObject({ effective: "review docs", inherits_default: true });
  expect(outbox).toEqual([]);
});

test("team permissions reject resumed, synthetic, member and Slack turns, and ineligible or ambiguous identities", async () => {
  const { runtime, ask, linked, pending, solo, store, outbox } = await permissionChat();
  const before = await runtime.config.get();
  const set = { action: "set", slack_id: "UKAI", permissions: "share reports" };
  for (const turn of [
    { userId: "member", accountId: solo, sender: undefined },
    { sender: undefined }, { trigger: "resume" }, { chatId: "inbox" },
    { platform: "slack", chatType: "channel", chatId: "C1:owner-channel:UOWNER", userId: "UOWNER", sender: { type: "user", id: "UOWNER" },
      platformMessage: { id: "1", workspace: "T1", bot: null, text: "change team permissions" } },
  ] satisfies Partial<InboundMessage>[]) {
    const [refused] = await ask([set], turn);
    expect(refused.error).toBeString();
  }
  store.revokeAccount(solo);
  await runtime.store.setKv(`portal:role:${linked}`, "revoked");
  const refused = await ask([set, { ...set, slack_id: "UOWNER" }, { ...set, slack_id: "UOTHER" },
    { ...set, slack_id: "UCASEY", portal_account: linked }, { action: "set", portal_account: pending, permissions: "read" },
    { action: "set", portal_account: solo, permissions: "read" }]);
  expect(refused).toHaveLength(6);
  for (const result of refused) expect(result.error).toBeString();
  expect(await runtime.config.get()).toEqual(before);
  await runtime.config.update(config => { delete config.slack!.default_profile; });
  const [off] = await ask([{ ...set, slack_id: "UCASEY" }]);
  expect(off.error).toBeString();
  expect((await runtime.config.get()).slack?.people).toEqual(before.slack?.people);
  expect(outbox).toEqual([]);
});
