import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { PortalStateStore } from "../../../../agent/src/db/portal-state.ts";
import { createAgentFacade } from "../facade.ts";
import { NakoRuntime } from "../runtime.ts";
import { profileScope } from "../delegation/slack-profiles.ts";
import { processResult } from "../delegation/continuations.ts";
import { requestInbox } from "../delegation/requests.ts";
import { prepareTeamUploads } from "../../../../agent/src/agent/team-uploads.ts";
import { writeTaskOrigin } from "../task-origin.ts";
import type { ProcessExit } from "../../../../agent/src/tools/terminal.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function sse(events: Array<{ event: string; data: unknown }>): Response {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

type CapturedWire = {
  system: unknown;
  tools: unknown;
  messages: Array<{ role: string; content: unknown }>;
};

function stripCache(msgs: CapturedWire["messages"]) {
  return msgs.map(m => ({
    ...m,
    content: Array.isArray(m.content) ? m.content.map(({ cache_control: _cc, ...rest }: Record<string, unknown>) => rest) : m.content,
  }));
}

async function setupWorkspace() {
  const rootHome = mkdtempSync(join(tmpdir(), "nako-cache-"));
  ensureRootDirs(rootHome);
  writeFileSync(join(rootHome, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  writeFileSync(join(rootHome, "SOUL.md"), "Public voice.\n<!-- owner only below -->\nPrivate owner notes.\n", "utf8");
  mkdirSync(join(rootHome, "skills", "alpha"), { recursive: true });
  writeFileSync(join(rootHome, "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill.\n---\nAlpha body.\n", "utf8");

  const db = await openDatabase(":memory:");
  const portalState = new PortalStateStore(db);
  await portalState.putModelPreset({
    id: "team",
    name: "Team",
    instructions: "",
    pick: { provider: "anthropic", model: "claude-sonnet-4-6", effort: "", speed: "" },
  });

  const captured: CapturedWire[] = [];
  let nextToolCall: { name: string; input: Record<string, unknown> } | undefined;
  let onExit: ((exit: ProcessExit) => void) | undefined;

  const runtime = new NakoRuntime({ rootHome, database: db });
  runtime.facade = createAgentFacade(runtime, {
    connectMcp: false,
    portalApiCall: async (_method, path) => path === "/presets" ? (await portalState.modelPicks()).presets : [],
    onProcessExit: (exit) => onExit?.(exit),
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as CapturedWire;
      captured.push(body);
      const call = nextToolCall;
      nextToolCall = undefined;
      if (call) {
        return sse([
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `call_${captured.length}`, name: call.name } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        ]);
      }
      return sse([
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ]);
    },
  });

  await runtime.config.update((config) => {
    config.model = { provider: "anthropic", default: "claude-sonnet-4-6" };
    config.modules = { slack: { enabled: true, settings: { my_account: "UOWNER" } } };
    config.slack = {
      coworker_access: true,
      team_preset: "team",
      profile_instructions: "Shared team instructions.",
      default_profile: { team: "T1", permissions: "Default teammate permissions." },
      people: [
        { portal_account: "alice", permissions: "Alice permissions.", context: "Alice context" },
        { portal_account: "bob", permissions: "Bob permissions.", context: "Bob context" },
      ],
    };
  });
  await runtime.store.setKv("portal:role:alice", "user");
  await runtime.store.setKv("portal:role:bob", "user");
  await runtime.store.setKv("portal:name:alice", "Alice");
  await runtime.store.setKv("portal:name:bob", "Bob");

  cleanups.push(async () => {
    await runtime.close();
    rmSync(rootHome, { recursive: true, force: true });
  });

  return {
    rootHome,
    runtime,
    captured,
    setNextCall: (call: { name: string; input: Record<string, unknown> }) => { nextToolCall = call; },
    setOnExit: (fn: (exit: ProcessExit) => void) => { onExit = fn; },
  };
}

test("teammates share one static system prompt and tool prefix, uploads and skill edits never mutate the prefix, and wakeups preserve tools while rejecting human-only actions", async () => {
  const { rootHome, runtime, captured, setNextCall, setOnExit } = await setupWorkspace();

  // 1. Alice turn 1 (no upload)
  await runtime.handleInbound({ platform: "portal", chatId: "chat-a", accountId: "alice", userId: "member", text: "hello" });
  const aliceTurn1 = captured.at(-1)!;

  // 2. Bob turn 1 in a different chat -> must share the exact same system prompt and tool definitions!
  await runtime.handleInbound({ platform: "portal", chatId: "chat-b", accountId: "bob", userId: "member", text: "hi" });
  const bobTurn1 = captured.at(-1)!;
  expect(bobTurn1.system).toEqual(aliceTurn1.system);
  expect(bobTurn1.tools).toEqual(aliceTurn1.tools);
  expect(JSON.stringify(aliceTurn1.messages)).toContain("Alice permissions.");
  expect(JSON.stringify(bobTurn1.messages)).toContain("Bob permissions.");

  // 3. Alice turn 2 with an upload, then turn 3 without an upload -> system and tools stay identical, prior messages untouched
  const file = { filename: "notes.txt", content_type: "text/plain", data: new TextEncoder().encode("hello file") };
  await prepareTeamUploads([file]);
  await runtime.handleInbound({ platform: "portal", chatId: "chat-a", accountId: "alice", userId: "member", text: "read this", files: [file] });
  const aliceUpload = captured.at(-1)!;
  expect(aliceUpload.system).toEqual(aliceTurn1.system);
  expect(aliceUpload.tools).toEqual(aliceTurn1.tools);
  expect(JSON.stringify(aliceUpload.messages.at(-1))).toContain("notes.txt");
  expect(JSON.stringify(aliceUpload.system)).not.toContain("notes.txt");

  // 4. Edit a skill mid-session -> active Alice chat keeps its snapshotted static system prompt
  mkdirSync(join(rootHome, "skills", "beta"), { recursive: true });
  writeFileSync(join(rootHome, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: Beta skill.\n---\nBeta body.\n", "utf8");
  await runtime.handleInbound({ platform: "portal", chatId: "chat-a", accountId: "alice", userId: "member", text: "follow up" });
  const aliceFollowup = captured.at(-1)!;
  expect(aliceFollowup.system).toEqual(aliceTurn1.system);
  expect(aliceFollowup.tools).toEqual(aliceTurn1.tools);
  // Prior turn prefix (messages before the new follow-up) stays byte-for-byte identical modulo moving cache_control
  expect(stripCache(aliceFollowup.messages.slice(0, aliceUpload.messages.length))).toEqual(stripCache(aliceUpload.messages));

  // 5. Background process wakeup on Alice's chat keeps identical tools & system, but rejects request_owner_help
  const exited = Promise.withResolvers<ProcessExit>();
  setOnExit((exit) => exited.resolve(exit));
  runtime.workSink = () => ({});
  setNextCall({ name: "terminal", input: { command: "echo bg-done", background: true } });
  await runtime.handleInbound({ platform: "portal", chatId: "chat-a", accountId: "alice", userId: "member", text: "run bg" });
  const exit = await exited.promise;
  setNextCall({ name: "request_owner_help", input: { offered: false, question: "Can I ship this?" } });
  await processResult(runtime, exit);
  const aliceWakeup = captured.at(-2)!;
  expect(aliceWakeup.system).toEqual(aliceTurn1.system);
  expect(aliceWakeup.tools).toEqual(aliceTurn1.tools);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
});

test("owner chats keep system prompt and tool definitions stable across background wakeups and mid-session task_origin updates", async () => {
  const { runtime, captured, setNextCall } = await setupWorkspace();

  // 1. Owner Portal turn 1
  await runtime.handleInbound({
    platform: "portal", chatId: "owner-1", userId: "owner", sender: { type: "user", id: "owner" }, text: "start",
  });
  const ownerTurn1 = captured.at(-1)!;
  const session = (await runtime.findChat("portal", "owner-1"))!;

  // 2. Process wakeup turn (non-human sender) -> same system prompt and tools, but owner_requests / team_permissions blocked
  await runtime.store.appendMessage({
    sessionId: session.id, role: "user", content: "[Background job finished]", sender: { type: "process", id: "p1" },
  });
  setNextCall({ name: "tool_call", input: { calls: [{ name: "team_permissions", arguments: { action: "list" } }] } });
  await runtime.handleInbound({
    platform: "portal", chatId: "owner-1", userId: "owner", trigger: "process",
    sender: { type: "process", id: "p1" }, text: "[Background job finished 2]",
  });
  const ownerWakeup = captured.at(-2)!;
  expect(ownerWakeup.system).toEqual(ownerTurn1.system);
  expect(ownerWakeup.tools).toEqual(ownerTurn1.tools);
  const toolReply = captured.at(-1)!;
  expect(JSON.stringify(toolReply.messages.at(-1))).toContain("Private owner message required.");

  // 3. A task_origin arrives mid-session -> injected at bottom, system prompt stays identical
  await writeTaskOrigin(runtime.store, session.id, { replyTo: "slack:C1:1.0", rules: "keep it short" });
  await runtime.handleInbound({
    platform: "portal", chatId: "owner-1", userId: "owner", sender: { type: "user", id: "owner" }, text: "update",
  });
  const ownerAfterOrigin = captured.at(-1)!;
  expect(ownerAfterOrigin.system).toEqual(ownerTurn1.system);
  expect(ownerAfterOrigin.tools).toEqual(ownerTurn1.tools);
  expect(JSON.stringify(ownerAfterOrigin.messages.at(-1))).toContain("keep it short");
});

test("a teammate prompt upgrade carries work, but a permission change starts clean for just that person", async () => {
  const { runtime, captured } = await setupWorkspace();
  const say = (accountId: string, text: string) => runtime.handleInbound({ platform: "portal", chatId: "reports", accountId, userId: "member", text });
  const chat = (account: string) => runtime.findChat("portal", "reports", account);
  await say("alice", "private report");
  await say("bob", "other task");
  const alice = (await chat("alice"))!;
  const bob = (await chat("bob"))!;
  await runtime.store.setKv(`nako_prompt:${JSON.stringify(["alice", alice.id])}`, "retired teammate instructions");
  expect((await say("alice", "get the totals")).text).toBe("ok");
  const upgraded = (await chat("alice"))!;
  expect(upgraded.parent_session_id).toBe(alice.id);
  expect(JSON.stringify(captured.at(-1))).toContain("get the totals");
  expect(JSON.stringify(captured.at(-1))).toContain("Alice permissions.");
  expect(JSON.stringify(captured.at(-1))).not.toMatch(/private report|retired teammate instructions/);
  await runtime.config.update(config => { config.slack!.people![0]!.permissions = "Only public files."; });
  const before = captured.length;
  expect((await say("alice", "public report")).text).toBe("ok");
  expect((await chat("alice"))?.parent_session_id).toBe(upgraded.id);
  const fresh = JSON.stringify(captured.slice(before));
  expect(fresh).toContain("Only public files.");
  expect(fresh).toContain("public report");
  expect(fresh).not.toMatch(/Alice permissions|private report|get the totals|Handed off from/);
  await say("bob", "continue");
  expect((await chat("bob"))?.id).toBe(bob.id);
  expect(JSON.stringify(captured.at(-1))).toContain("other task");
});

test("an existing Slack thread picks up the new prompt and current sender even if the summary fails", async () => {
  const { runtime, captured, setNextCall } = await setupWorkspace();
  const config = await runtime.config.get();
  const userId = "UHELP";
  await runtime.access.add("slack-users", [userId]);
  const workspace = { channel: "C1", user: userId, verify: async () => true };
  const chatId = `C1:200.1:guest${profileScope(config, config.slack!.default_profile, workspace, userId)}:team:${userId}`;
  const file = { filename: "brief.txt", data: new TextEncoder().encode("brief") };
  const say = (text: string, ts: string, files?: typeof file[]) => runtime.handleInbound({ platform: "slack", userId, chatType: "thread", channelType: "channel", chatId, text, files, replyThread: "200.1",
    platformMessage: { id: ts, workspace: "T1", bot: "UBOT", text },
    slackEvent: { team: "T1", internal: true, bot: "UBOT", ts, length: text.length, workspace } });
  await say("legacy instructions", "200.1");
  const old = (await runtime.findChat("slack", chatId))!;
  await runtime.store.setKv(`nako_prompt:${JSON.stringify(["default", old.id])}`, "obsolete prompt");
  setNextCall({ name: "request_owner_help", input: { question: "unwanted request", offered: false } });
  expect((await say("make a document", "201.1", [file])).text).toBe("ok");
  expect((await runtime.findChat("slack", chatId))?.parent_session_id).toBe(old.id);
  const reply = JSON.stringify(captured.at(-1));
  expect(reply).toContain("make a document");
  expect(reply).toMatch(/Current upload .*brief.txt/);
  expect(reply).toContain("Slack: UHELP");
  expect(reply).not.toMatch(/legacy instructions|obsolete prompt|unwanted request/);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
});
