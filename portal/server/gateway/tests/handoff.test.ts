import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { type AppConfig, ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { readThreadPage } from "../../../../agent/src/transcript/thread-page.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function reply(text: string, inputTokens = 10): Response {
  const events = [
    { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: inputTokens } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
  return new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function setup(config: AppConfig = {}, fill = "", answers = ["NOTE: finish the importer, next step is the CSV parser", "picking up the CSV parser"], promptSizes: number[] = []) {
  const root = mkdtempSync(join(tmpdir(), "nako-handoff-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const wires: string[] = [];
  const fetch = async (_url: unknown, options?: { body?: string }) => {
    if (String(_url).includes("/models")) return Response.json({ data: [{ id: "claude-sonnet-5-5", max_input_tokens: 100_000 }] });
    wires.push(options?.body ?? "");
    return reply(answers.shift() ?? "extra", promptSizes.shift() ?? 10);
  };
  const db = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome: root, database: db });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" }, ...config });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetch as never, agyCommand: null });
  cleanups.push(() => runtime.close());
  const first = await runtime.ensureChat("portal", "chat-1", { title: "importer" });
  for (const [role, content] of [["user", "build the importer"], ["assistant", "on it"], ["user", `use the vendor format${fill}`], ["assistant", "done with the reader"]]) {
    await runtime.store.appendMessage({ sessionId: first.id, role: role!, content: content! });
  }
  return { runtime, first, wires };
}

// Past 80% of the model's 1M window, the line compaction uses (about 4 chars a token).
const FULL = " x".repeat(1_700_000);

test("a full chat hands off to a linked thread that starts from Nako's note and answers the new message", async () => {
  const { runtime, first, wires } = await setup({}, FULL);

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });

  expect(out.text).toBe("picking up the CSV parser");
  const old = await runtime.store.getSession(first.id);
  expect(old?.end_reason).toBe("handoff");
  const next = await runtime.findChat("portal", "chat-1");
  expect(next?.id).not.toBe(first.id);
  expect(next).toMatchObject({ parent_session_id: first.id, title: "importer" });
  const contents = (await runtime.store.getMessages(next!.id)).map((m) => m.content ?? "");
  expect(contents[0]).toContain("NOTE: finish the importer");
  expect(contents[0]).toContain(first.id);
  expect(contents[1]).toBe("now do the CSV parser");
  expect(contents.at(-1)).toBe("picking up the CSV parser");
  // A portal refresh from the original question reads through the handoff without dropping it.
  const question = (await runtime.store.getMessages(first.id)).find(m => m.content === "now do the CSV parser")!;
  let since: number | undefined = question.id;
  const said: unknown[] = [];
  while (since) {
    const page = await readThreadPage(runtime.store, next!, null, since);
    said.push(...page.messages.filter(m => m.role !== "tool" && (m.origin as { type?: string } | undefined)?.type !== "handoff").map(m => m.text));
    since = page.next;
  }
  expect(said).toEqual(["now do the CSV parser", "picking up the CSV parser"]);
  // The new thread's request carries the note, not the old transcript.
  expect(wires[1]).toContain("NOTE: finish the importer");
  expect(wires[1]).not.toContain("use the vendor format");
});

test("a chat below the line stays put; /handoff, with or without a goal, hands off right away; handoff: false keeps the chat", async () => {
  const below = await setup();
  await below.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });
  expect((await below.runtime.findChat("portal", "chat-1"))?.id).toBe(below.first.id);

  const goal = await setup();
  await goal.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff move on to the parser" });
  expect((await goal.runtime.store.getSession(goal.first.id))?.end_reason).toBe("handoff");
  expect(goal.wires[0]).toContain("move on to the parser");

  const bare = await setup();
  await bare.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff" });
  expect((await bare.runtime.store.getSession(bare.first.id))?.end_reason).toBe("handoff");
  const next = await bare.runtime.findChat("portal", "chat-1");
  const seeded = (await bare.runtime.store.getMessages(next!.id)).map((m) => m.content ?? "");
  expect(seeded[0]).toContain("NOTE: finish the importer");
  expect(seeded).not.toContain("/handoff");

  const literal = await setup({}, FULL);
  await literal.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff", literal: true });
  expect(literal.wires[1]).toContain('"/handoff"');

  const off = await setup({ compression: { handoff: false } }, FULL);
  await off.runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });
  expect((await off.runtime.findChat("portal", "chat-1"))?.id).toBe(off.first.id);
});

test("switching models hands off on the next turn, with the note written by the model the chat left", async () => {
  const { runtime, first, wires } = await setup();
  await runtime.facade.setSessionModel(first.id, { provider: "anthropic", model: "claude-haiku-4-5" });

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "keep going" });

  expect(out.text).toBe("picking up the CSV parser");
  expect((await runtime.store.getSession(first.id))?.end_reason).toBe("handoff");
  const next = await runtime.findChat("portal", "chat-1");
  expect(next).toMatchObject({ parent_session_id: first.id, model: "claude-haiku-4-5" });
  expect(JSON.parse(wires[0]!).model).toBe("claude-sonnet-5-5");
  expect(JSON.parse(wires[1]!).model).toBe("claude-haiku-4-5");

  // The new thread's next message doesn't hand off again.
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "and then?" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(next!.id);
});

test("switching away and back before the next message keeps the chat where it is", async () => {
  const { runtime, first } = await setup();
  await runtime.facade.setSessionModel(first.id, { provider: "anthropic", model: "claude-haiku-4-5" });
  await runtime.facade.setSessionModel(first.id, { provider: "anthropic", model: "claude-sonnet-5-5" });
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "keep going" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(first.id);
});

test("a turn the provider measured near the line hands off on the next message's first check, though the stored text is short", async () => {
  // The line is 800k (80% of this 1M window). The first turn came back measured at 790k:
  // under the line by itself, but with room for the reply the next request would pass it.
  const { runtime, first, wires } = await setup({}, "", ["sure", "NOTE: finish the importer, next step is the CSV parser", "picking up the CSV parser"], [790_000]);
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "short question" });
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(first.id);

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "now do the CSV parser" });

  expect(out.text).toBe("picking up the CSV parser");
  expect((await runtime.store.getSession(first.id))?.end_reason).toBe("handoff");
  expect(wires).toHaveLength(3);
});

test("a chat near the provider's advertised limit hands off even if the built-in window is larger", async () => {
  const { runtime, first } = await setup({}, "", ["sure", "NOTE: continue", "done"], [95_000]);
  await runtime.facade.models();
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "short question" });
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "and the next one" });
  expect((await runtime.store.getSession(first.id))?.end_reason).toBe("handoff");
});

test("a chat measured at half of its model's 1M window is not handed off", async () => {
  const { runtime, first, wires } = await setup({}, "", ["sure", "still here"], [500_000, 500_000]);
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "short question" });

  const out = await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "and the next one" });

  expect(out.text).toBe("still here");
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(first.id);
  expect(wires).toHaveLength(2);
});

test("a thread that was already handed off is not continued a second time", async () => {
  const { runtime, first } = await setup();
  const next = (await runtime.store.handOff(first.id))!;

  expect(await runtime.store.handOff(first.id)).toBeNull();

  const chats = await runtime.store.db.selectFrom("sessions").select("id").where("chat_id", "=", "chat-1").execute();
  expect(chats.map((row) => row.id).toSorted()).toEqual([first.id, next.id].toSorted());
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(next.id);
});

test("stale session ids keep resolving to the live thread across handoffs", async () => {
  const { PortalLink } = await import("../transports/portal-link.ts");
  const { createGroupTools } = await import("../tools/groups.ts");
  const { readTaskOrigin, writeTaskOrigin } = await import("../task-origin.ts");
  const { runtime, first } = await setup();
  await runtime.store.appendMessage({ sessionId: first.id, role: "user", content: "findable_pre_handoff_marker" });
  await writeTaskOrigin(runtime.store, first.id, { replyTo: "slack:C1:1.0", rules: "keep it short" });

  const mid = (await runtime.store.handOff(first.id))!;
  const live = (await runtime.store.handOff(mid.id))!;
  await runtime.store.appendMessage({ sessionId: live.id, role: "assistant", content: "reply on live thread" });

  // Batch lookups map every segment to the same stable chat id and resolve both chat_id and legacy session ids to the live session.
  expect(await runtime.store.chatsOf([first.id, mid.id, live.id], { source: "portal" })).toEqual(
    new Map([[first.id, "chat-1"], [mid.id, "chat-1"], [live.id, "chat-1"]]),
  );
  expect(await runtime.store.liveSessionsOf(["chat-1", first.id], { source: "portal" })).toEqual(
    new Map([["chat-1", live.id], [first.id, live.id]]),
  );

  const link = new PortalLink(runtime, { portalDir: runtime.rootHome });
  const rpc = link.methods() as Record<string, (...args: unknown[]) => Promise<unknown>>;
  expect(await rpc.chats_of!([first.id, live.id])).toEqual({ [first.id]: "chat-1", [live.id]: "chat-1" });
  expect(await rpc.sessions_of!(["chat-1", first.id])).toEqual({ "chat-1": live.id, [first.id]: live.id });

  // Old ids resolve to the live session. Searching earlier message text finds it too.
  const status = await rpc.thread_status!(first.id, 4, 0) as { messages: Array<{ text?: string }> };
  expect(status.messages.some((m) => m.text === "reply on live thread")).toBe(true);
  await rpc.set_title!(first.id, "renamed via stale id");
  expect((await runtime.store.getSession(live.id))?.title).toBe("renamed via stale id");
  const hits = await rpc.search_sessions!("findable_pre_handoff_marker") as Array<{ id: string }>;
  expect(hits.map((h) => h.id)).toContain(live.id);
  expect(await link.post(first.id, "posted to stale id")).toBe("chat-1");
  expect((await runtime.store.getMessages(live.id)).some((m) => m.content === "posted to stale id")).toBe(true);
  await runtime.facade.setSessionModel(first.id, { provider: "anthropic", model: "claude-haiku-4-5" });
  expect((await runtime.store.getSession(live.id))?.model).toBe("claude-haiku-4-5");

  // Following up through spawn_thread with an old session id updates task_origin on the live session and returns its id.
  let postedPath = "";
  const spawn = createGroupTools({
    portalDir: runtime.rootHome,
    sessions: runtime.store,
    call: async (_method, path) => {
      postedPath = path;
      return { status: "sent" };
    },
  }).find((t) => t.name === "spawn_thread")!;
  const result = await spawn.execute(
    { to: first.id, brief: "follow up", reply_to: "slack:C1:1.0", rules: "updated rule" } as never,
    { sessionId: live.id, accountId: "default", rootHome: runtime.rootHome, cwd: runtime.rootHome } as never,
  );
  expect(result).toEqual({ session_id: live.id });
  expect(postedPath).toBe(`/sessions/${encodeURIComponent(live.id)}/messages`);
  expect(await readTaskOrigin(runtime.store, live.id)).toEqual({ replyTo: "slack:C1:1.0", rules: "updated rule" });
});

test("archived chats stay out of the sidebar after a handoff", async () => {
  const { runtime, first } = await setup();
  await runtime.store.setArchived(first.id, true);
  await runtime.handleInbound({ platform: "portal", chatId: "chat-1", text: "/handoff" });
  const next = (await runtime.findChat("portal", "chat-1"))!;
  expect(next.parent_session_id).toBe(first.id);
  expect(await runtime.store.listSessions({ source: "portal" })).toHaveLength(0);
  expect((await runtime.store.listSessions({ source: "portal", archived: true })).map(s => s.id)).toEqual([next.id]);
});

test("helpers for archived chats or Slack requests start archived unless explicitly made visible", async () => {
  const { createGroupTools } = await import("../tools/groups.ts");
  const { runtime, first } = await setup();
  const spawn = createGroupTools({
    portalDir: runtime.rootHome,
    sessions: runtime.store,
    call: async (_method, _path, body) => {
      const { title, archived } = body as { title: string; archived: boolean };
      const child = await runtime.store.createSession({ source: "portal", chatId: title, title, archived });
      return { session: child.id };
    },
  }).find(t => t.name === "spawn_thread")!;
  const ctx = { sessionId: first.id, accountId: "default", rootHome: runtime.rootHome, cwd: runtime.rootHome, platform: "portal" };
  const task = { brief: "format the sheet", preset: "Coding" };
  await spawn.execute({ ...task, title: "ordinary" }, ctx);
  const slack = await spawn.execute({ ...task, title: "request", reply_to: "slack:C1:1.0" }, ctx) as { session_id: string };
  const request = await runtime.store.getSession(slack.session_id);
  expect(request?.archived).toBe(1);
  await runtime.store.setArchived(slack.session_id, false);
  await spawn.execute({ ...task, title: "helper" }, { ...ctx, sessionId: slack.session_id });
  await runtime.store.setArchived(first.id, true);
  await spawn.execute({ ...task, title: "background" }, ctx);
  await spawn.execute({ ...task, title: "visible", archived: false }, ctx);
  expect((await runtime.store.listSessions({ source: "portal" })).map(s => s.title).toSorted()).toEqual(["ordinary", "request", "visible"]);
});

test("a detached Skydive guide keeps knowledge access without desktop tools, while handed-off Dive tasks get full agent tools", async () => {
  const { runtime, wires } = await setup();
  const send = async (chatId: string) => {
    await runtime.handleInbound({ platform: "portal", userId: "owner", chatId, text: "What can you help with?" });
    return (JSON.parse(wires.at(-1)!).tools ?? []).map((t: { name: string }) => t.name).toSorted();
  };
  expect(await send(`skydive-${crypto.randomUUID()}`)).toEqual(["search_context", "skill_view", "skills_list"]);
  const deskTools = await send(`dive-desk-${crypto.randomUUID()}`);
  expect(deskTools).toContain("terminal");
  expect(deskTools).toContain("browser_exec");
  expect(await send("chat-1")).toContain("terminal");
});

test("a legacy prompt forces one handoff even below the limit with automatic compression off", async () => {
  const { runtime, first, wires } = await setup({ compression: { handoff: false } });
  await runtime.store.setKv(`nako_prompt:${JSON.stringify(["default", first.id])}`, "retired tool rules");
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "chat-1", text });
  expect((await say("parse the rest")).text).toBe("picking up the CSV parser");
  const next = await runtime.findChat("portal", "chat-1");
  expect(next?.parent_session_id).toBe(first.id);
  expect(wires[0]).toContain("use the vendor format");
  expect(JSON.parse(wires[0]!).tools ?? []).toEqual([]);
  expect(wires.join("")).not.toContain("retired tool rules");
  expect(wires[1]).not.toContain("use the vendor format");
  expect(wires[1]).toContain("NOTE: finish the importer");
  expect(wires[1]!.match(/parse the rest/g)).toHaveLength(1);
  await say("what remains?");
  expect((await runtime.findChat("portal", "chat-1"))?.id).toBe(next!.id);
});
