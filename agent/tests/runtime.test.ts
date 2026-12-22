import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CoreAgent, createCoreAgent } from "../src/agent/facade.ts";
import { CoreRuntime, type TurnOutput } from "../src/agent/runtime.ts";
import { openDatabase } from "../src/db/database.ts";
import { PortalStateStore } from "../src/db/portal-state.ts";
import { BadRequestError } from "../src/errors.ts";
import { activeMemberHome } from "../src/providers/member.ts";

let rootHome: string;
let runtime: CoreRuntime;

beforeEach(async () => {
  rootHome = mkdtempSync(join(tmpdir(), "nako-requester-"));
  runtime = new CoreRuntime({ rootHome, database: await openDatabase(":memory:") });
});

afterEach(async () => {
  await runtime.drain(100);
  await runtime.close();
  rmSync(rootHome, { recursive: true, force: true });
});

const chat = { platform: "slack", chatId: "C1:team:U1", userId: "U1", text: "first" };

test("only the requester opening a chat can queue messages, stop it or add to its transcript", async () => {
  const release = Promise.withResolvers<void>();
  runtime.facade.runTurn = async turn => {
    await release.promise;
    return { outcome: "success", text: turn.steering?.drain().map(m => m.content).join(",") ?? "" };
  };
  const other = { ...chat, userId: "U2", text: "foreign", files: [{ filename: "foreign.txt", data: new Uint8Array() }] };
  const first = runtime.acceptInbound(chat);
  const racing = runtime.acceptInbound(other);
  try {
    await expect(racing).rejects.toThrow();
    const { accepted } = await first;
    expect(() => runtime.joinRunningTurn(accepted.sessionId!, other)).toThrow();
    expect(() => runtime.joinRunningTurn(accepted.sessionId!, { ...chat, sender: { type: "user", id: "U2" } })).toThrow();
    await expect(runtime.acceptInbound({ ...other, text: "/stop" })).rejects.toThrow();
    await runtime.acceptInbound({ ...chat, text: "second" });
  } finally {
    release.resolve();
  }
  const { accepted, done } = await first;
  expect(await done).toMatchObject({ outcome: "success", text: "second" });
  await expect(runtime.recordInbound(other)).rejects.toThrow();
  await expect(runtime.acceptInbound({ ...chat, userId: null })).rejects.toThrow();
  expect((await runtime.store.getMessages(accepted.sessionId!)).map(m => m.content)).toEqual(["first", "second"]);
  expect(readdirSync(rootHome)).not.toContain("attachments");
});

test("a pre-opened Portal chat uses the sender of each turn, including process notices", async () => {
  const portal = { platform: "portal", chatId: "home", text: "hi" };
  await runtime.ensureChat(portal.platform, portal.chatId);
  runtime.facade.runTurn = async turn => ({ outcome: "success", text: `for ${turn.requesterId}` });
  expect((await runtime.handleInbound({ ...portal, userId: "owner" })).text).toBe("for owner");
  expect((await runtime.handleInbound({ ...portal, trigger: "process", sender: { type: "process", id: "job" } })).text).toBe("for null");
});

test("handoff and restart preserve the requester and skip unverified platform resumes", async () => {
  runtime.facade.runTurn = async turn => turn.session.parent_session_id
    ? { outcome: "cancelled", paused: true, text: "" }
    : { outcome: "success", text: "", handoff: { note: "continue", pending: [] } };
  expect((await runtime.handleInbound(chat)).paused).toBe(true);
  const active = await runtime.findChat(chat.platform, chat.chatId);
  for (const userId of [undefined, "U2", 17]) {
    const chatId = `other-${userId}`;
    const session = await runtime.ensureChat("discord", chatId, { userId: "U1" });
    await runtime.store.setKv(`resume_turn:${session.id}`, JSON.stringify({ platform: "discord", chatId, userId, accountId: "default" }));
  }
  runtime.facade.runTurn = async turn => ({ outcome: "success", text: `for ${turn.requesterId}` });
  const finished = Promise.withResolvers<TurnOutput>();
  const resumed = await runtime.resumePaused(() => ({ finished: (_, output) => finished.resolve(output) }));
  expect(resumed).toEqual([active!.id]);
  expect((await finished.promise).text).toBe("for U1");
});

function modelReply() {
  return new Response('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n');
}

test("workspace turns and follow-up replies require explicit coworker access before sending any text", async () => {
  writeFileSync(join(rootHome, ".env"), "OPENAI_API_KEY=test\n");
  const policy = { teamWorkspace: true as const, instructions: "Help with work", checkAccess: async () => {}, turnTools: [] };
  const sent: string[] = [];
  const facade = new CoreAgent(runtime, {
    connectMcp: false, policy: async () => policy,
    fetch: async (_, init) => {
      sent.push(String(init?.body));
      return modelReply();
    },
  });
  runtime.facade = facade;
  const session = await runtime.ensureChat(chat.platform, chat.chatId, chat);
  const request = { session, rootHome, accountId: "default", text: "follow up", attachments: [], history: [], signal: AbortSignal.timeout(5000) };
  const settings = { default_profile: { team: "T1", permissions: "Help" } };
  const model = { provider: "openai", default: "shared" };
  const enabled = await runtime.config.set({ model, slack: { ...settings, coworker_access: true } });
  expect((await runtime.handleInbound(chat)).text).toBe("ok");
  expect(await facade.restrictedReply(request, enabled, policy)).toBe("ok");
  sent.length = 0;
  for (const slack of [settings, { ...settings, coworker_access: false }]) {
    const disabled = await runtime.config.set({ model, slack });
    expect((await runtime.handleInbound(chat)).outcome).toBe("failure");
    await expect(facade.restrictedReply(request, disabled, policy)).rejects.toThrow();
    expect(sent).toEqual([]);
  }
});

test("a guest can use the delegated tool until revocation without seeing owner instructions or exception details", async () => {
  writeFileSync(join(rootHome, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key\n");
  writeFileSync(join(rootHome, "SOUL.md"), "Private owner instructions");
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  const requests: string[] = [];
  let allowed = true;
  let unavailable = false;
  runtime.facade = createCoreAgent(runtime, {
    connectMcp: false,
    policy: async turn => ({
      guest: true, instructions: "restricted",
      delegatedTools: allowed ? [{
        name: "lookup", description: "find ticket", parameters: z.object({}),
        execute: async () => {
          if (unavailable) throw new Error("private tool details");
          return `ticket for ${turn.requesterId}`;
        },
      }] : [],
    }),
    fetch: async (_, init) => {
      requests.push(String(init?.body));
      const ask = requests.length % 2 === 1;
      const block = ask ? { type: "tool_use", id: `call${requests.length}`, name: "lookup" } : { type: "text" };
      const delta = ask ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: "done" };
      const events = [
        { type: "content_block_start", index: 0, content_block: block },
        { type: "content_block_delta", index: 0, delta },
        { type: "content_block_stop", index: 0 },
      ];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    },
  });
  await runtime.handleInbound(chat);
  unavailable = true;
  await runtime.handleInbound({ ...chat, text: "retry" });
  unavailable = false;
  allowed = false;
  await runtime.handleInbound({ ...chat, text: "again" });
  const session = await runtime.findChat(chat.platform, chat.chatId);
  const results = (await runtime.store.getMessages(session!.id)).filter(m => m.role === "tool");
  expect(results[0]!.content).toContain("ticket for U1");
  expect(results[1]!.finish_reason).toBe("tool_error");
  expect(results[1]!.content).not.toContain("private tool details");
  expect(results[2]!.finish_reason).toBe("tool_error");
  expect(requests.join("")).not.toContain("private tool details");
  expect(requests.join("")).not.toContain("Private owner instructions");
  expect(requests.join("")).not.toContain("read_file");
});

async function connectMember(accountId: string) {
  await runtime.store.setKv(`portal:role:${accountId}`, "user");
  const home = await activeMemberHome(rootHome, runtime.store, accountId);
  mkdirSync(home, { recursive: true });
  const tokens = { access_token: "same" };
  writeFileSync(join(home, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens } } }));
}

test("a personal conversation never switches to the shared API after a disconnect and reset", async () => {
  writeFileSync(join(rootHome, ".env"), "OPENAI_API_KEY=test\n");
  await runtime.config.set({ model: { provider: "openai", default: "shared" } });
  const sent: string[] = [];
  const facade = createCoreAgent(runtime, {
    policy: async () => ({ guest: true, checkAccess: async () => {}, instructions: "restricted" }),
    fetch: async (_, init) => {
      if (!init?.body) return Response.json({ models: [{ slug: "personal" }] });
      sent.push(JSON.parse(String(init.body)).model);
      return modelReply();
    },
  });
  runtime.facade = facade;
  const message = { platform: "portal", accountId: "first", userId: "member", chatId: "one", text: "personal history" };
  await connectMember("first");
  const session = await runtime.ensureChat("portal", "one", message);
  await facade.memberModels!("first", session.id, { provider: "openai-codex", model: "personal" });
  expect((await runtime.handleInbound(message)).outcome).toBe("success");
  await runtime.store.setKv("portal:credential-generation:first", crypto.randomUUID());
  expect(await facade.memberModels!("first", session.id)).toMatchObject({ model: "" });
  expect((await runtime.handleInbound(message)).outcome).toBe("failure");
  expect(await facade.memberModels!("first", session.id, { reset: true })).toMatchObject({ model: "", overridden: false });
  expect((await runtime.handleInbound(message)).outcome).toBe("failure");
  expect((await runtime.handleInbound({ ...message, chatId: "new", text: "shared chat" })).outcome).toBe("success");
  expect(sent).toEqual(["personal", "shared"]);
  await connectMember("first");
  expect((await runtime.handleInbound(message)).outcome).toBe("success");
  expect(sent.at(-1)).toBe("personal");
});

test("Portal members on the same subscription keep separate catalogs, defaults and chat picks", async () => {
  const provider = "openai-codex";
  const picks = new PortalStateStore(runtime.database);
  await connectMember("first");
  await connectMember("second");
  let offered = "private";
  const facade = createCoreAgent(runtime, {
    fetch: async () => Response.json({ models: [{ slug: "standard" }, { slug: offered }] }),
  });
  runtime.facade = facade;
  const session = await runtime.ensureChat("portal", "one", { accountId: "first", userId: "member" });
  await picks.putModelPreset({ id: "choice", name: "Choice", pick: { provider, model: "private" } }, "first");
  await facade.memberModels!("first", undefined, { presetId: "choice" });
  await facade.memberModels!("first", session.id, { provider, model: "standard" });
  offered = "other";
  expect(await facade.memberModels!("second")).toMatchObject({ model: "standard", providers: [{ models: ["standard", "other"] }] });
  await expect(facade.memberOptions!("second", provider, "private")).rejects.toThrow(BadRequestError);
  await expect(facade.memberModels!("second", undefined, { presetId: "choice" })).rejects.toThrow(BadRequestError);
  await expect(facade.memberModels!("second", session.id, { reset: true })).rejects.toThrow(BadRequestError);
  await expect(facade.memberModels!("first", session.id, { provider: "antigravity", model: "other" })).rejects.toThrow(BadRequestError);
  expect(await facade.memberModels!("first", session.id)).toMatchObject({ model: "standard", overridden: true });
  expect(await facade.memberModels!("first", session.id, { reset: true })).toMatchObject({ model: "private", presetId: "choice", overridden: false });
});
