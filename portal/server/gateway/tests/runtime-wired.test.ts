import { activeMemberHome } from "../../../../agent/src/providers/member.ts";
import { switchWork, workRevision } from "../../../../agent/src/providers/work.ts";
import type { ProcessExit } from "../../../../agent/src/tools/terminal.ts";
import { processResult } from "../delegation/continuations.ts";
import { readThreadPage } from "../../../../agent/src/transcript/thread-page.ts";
import { requestInbox } from "../delegation/requests.ts";
import { conversation } from "../delegation/request-source.ts";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createCoreAgent } from "../../../../agent/src/agent/facade.ts";
import { CoreRuntime } from "../../../../agent/src/agent/runtime.ts";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { teamDiscordToken } from "../delegation/people.ts";
import { profileScope } from "../delegation/slack-profiles.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";
import { PortalLink } from "../transports/portal-link.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sse(events: Array<{ event: string; data: unknown }>): Response {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("Wired AgentRuntimeFacade + NakoRuntime + PortalLink", () => {
  test("executes multi-round tool calls, streams Portal events, persists transcript without duplicates, and handles models/providers/secrets/mcp", async () => {
    const root = makeTempDir("nako-wired-");
    const workdir = makeTempDir("nako-work-");
    ensureRootDirs(root);
    writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
    writeFileSync(join(root, "SOUL.md"), "You are Nako.", "utf8");

    const targetFile = join(workdir, "hello.txt");
    let callNum = 0;
    let wire = "";
    const mockFetch = async (_url: unknown, options?: { body?: string }) => {
      if (String(_url).includes("/models")) return Response.json({ data: [{ id: "claude-sonnet-5-5" }] });
      wire = options?.body ?? "";
      callNum += 1;
      if (callNum === 1) {
        return sse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 100 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "writing it now" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          {
            event: "content_block_start",
            data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "write_file" } },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 1,
              delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: targetFile, content: "bun works!\n" }) },
            },
          },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 25 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }
      return sse([
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 150 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "all done." } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    };

    const db = await openDatabase(":memory:");
    const runtime = new NakoRuntime({ rootHome: root, database: db });
    await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
    const preset = { id: "coding", name: "Daily coding", instructions: "Run the copper check.", pick: { provider: "anthropic", model: "claude-sonnet-5-5", effort: "high", speed: "" } };
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: mockFetch as never, agyCommand: null, portalApiCall: async () => [preset] });
    cleanups.push(() => runtime.close());

    const link = new PortalLink(runtime);
    const methods = link.methods();

    // Portal contracts: providers, models, model, mcp_servers, commands
    const providers = (await (methods.providers as () => Promise<Array<{ slug: string; connected: boolean }>>)()) ?? [];
    expect(providers.find((p) => p.slug === "anthropic")?.connected).toBe(true);
    const models = (await (methods.models as () => Promise<Array<{ provider: string; models: string[] }>>)()) ?? [];
    expect(models.some((m) => m.provider === "anthropic" && m.models.includes("claude-sonnet-5-5"))).toBe(true);
    const currentModel = (await (methods.model as () => Promise<{ provider: string; model: string }>)())!;
    expect(currentModel.provider).toBe("anthropic");
    expect(currentModel.model).toBe("claude-sonnet-5-5");

    const mcp = (await (methods.mcp_servers as () => Promise<{ servers: unknown[]; codex: boolean }>)())!;
    expect(mcp.codex).toBe(false);
    expect(Array.isArray(mcp.servers)).toBe(true);

    const cmds = (await (methods.commands as () => Promise<Array<{ name: string }>>)()) ?? [];
    expect(cmds.some((c) => c.name === "status")).toBe(true);

    // Run a real tool-calling turn through NakoRuntime
    const seenEvents: string[] = [];
    const output = await runtime.handleInbound(
      { platform: "portal", chatId: "chat-wired", title: "named", text: "write hello.txt" },
      {
        started: () => {
          seenEvents.push("started");
        },
        text: (t) => {
          seenEvents.push(`text:${t}`);
        },
        tool: (_s, ev) => {
          seenEvents.push(`tool:${ev.name}:${ev.state}`);
        },
        finished: (_s, res) => {
          seenEvents.push(`finished:${res.outcome}`);
        },
      },
    );

    expect(output.outcome).toBe("success");
    expect(output.text).toBe("all done.");
    expect(existsSync(targetFile)).toBe(true);
    expect(readFileSync(targetFile, "utf8")).toBe("bun works!\n");
    expect(seenEvents).toContain("started");
    expect(seenEvents).toContain("tool:write_file:running");
    expect(seenEvents).toContain("tool:write_file:done");
    expect(seenEvents).toContain("finished:success");

    // Verify no duplicate assistant messages in stored transcript
    const sess = await runtime.findChat("portal", "chat-wired");
    expect(sess).not.toBeNull();
    const thread = (await (methods.thread_page as (id: string, before: null, since: null) => Promise<{ messages: Array<{ role: string; text?: string }> }>)(sess!.id, null, null))!;
    const finalAssistants = thread.messages.filter((m) => m.role === "assistant" && m.text === "all done.");
    expect(finalAssistants.length).toBe(1);

    // Verify per-session model override & slash commands
    const updatedModel = (await (methods.set_session_model as (id: string, body: unknown) => Promise<{ model: string; overridden: boolean }>)(
      sess!.id,
      { provider: "anthropic", model: "claude-opus-5-5" },
    ))!;
    expect(updatedModel.model).toBe("claude-opus-5-5");
    expect(updatedModel.overridden).toBe(true);

    const statusOut = await runtime.handleInbound({ platform: "portal", chatId: "chat-wired", text: "/status" });
    expect(statusOut.text).toContain("claude-opus-5-5");
    const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "chat-wired", text });
    expect((await say("!model daily coding")).text).toContain("Daily coding");
    expect((await say("!model anthropic/claude-sonnet-5-5")).outcome).toBe("failure");
    await say("Check the work");
    expect(wire).toContain("Run the copper check.");
    preset.instructions = "Run the silver check.";
    await say("Check again");
    expect(wire).toContain("Run the silver check.");
    expect(wire).not.toContain("Run the copper check.");
    await say("!model reset");
    await say("Check without a preset");
    expect(wire).not.toContain("Run the silver check.");
  });

  test("routes secret_request tool through Portal ask/resolve and saves into vault", async () => {
    const root = makeTempDir("nako-secret-");
    ensureRootDirs(root);
    writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });

    let callNum = 0;
    const mockFetch = async () => {
      callNum += 1;
      if (callNum === 1) {
        return sse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 40 } } } },
          {
            event: "content_block_start",
            data: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_sec", name: "tool_call" } },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "input_json_delta",
                partial_json: JSON.stringify({ calls: [{ name: "secret_request", arguments: { name: "DEMO_API_KEY", note: "for test" } }] }),
              },
            },
          },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }
      return sse([
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 50 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stored!" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    };

    const db = await openDatabase(":memory:");
    const runtime = new NakoRuntime({ rootHome: root, database: db });
    await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: mockFetch as never, agyCommand: null });
    cleanups.push(() => runtime.close());

    const events: string[] = [];
    runtime.on((ev) => events.push(ev));

    const out = await runtime.handleInbound(
      { platform: "portal", chatId: "chat-sec", title: "named", text: "ask for DEMO_API_KEY" },
      {
        ask: (_s, req) => {
          expect(req.method).toBe("secret");
          expect(req.params.name).toBe("DEMO_API_KEY");
          queueMicrotask(() => runtime.resolveAsk(req.id, { value: "super-secret-value-999" }));
        },
      },
    );

    expect(out.outcome).toBe("success");
    expect(runtime.vault().get("DEMO_API_KEY")).toBe("super-secret-value-999");
    expect(events).toContain("secrets_changed");
  });
});

test.each(["user", "admin"])("Portal %s without a workspace cannot use host search, instructions, files or commands", async role => {
  const root = makeTempDir("nako-member-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  writeFileSync(join(root, "SOUL.md"), "Private owner notes");
  const path = join(root, "blocked.txt");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  await runtime.store.setKv("portal:role:work", role);
  let wire = "";
  runtime.facade = createAgentFacade(runtime, { agyCommand: null, fetch: async (_url, init) => {
    wire = String(init?.body);
    // Ask for a write even when no such tool was offered.
    const write = !wire.includes("tool_result");
    const block = write ? { type: "tool_use", id: "t1", name: "write_file" } : { type: "text" };
    const delta = write ? { type: "input_json_delta", partial_json: JSON.stringify({ path, content: "blocked" }) } : { type: "text_delta", text: "ok" };
    return sse([
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    ]);
  } });
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "chat", title: "named", accountId: "work", userId: "member", text });
  expect((await say("write it")).text).toBe("ok");
  expect(wire).toContain("write_file");
  expect(existsSync(path)).toBe(false);
  expect(wire).not.toContain("Private owner notes");
  expect(JSON.parse(wire).tools ?? []).toEqual([]);
  await expect(say("!model reset")).rejects.toThrow();
  await runtime.store.deleteKv("portal:role:work");
  await expect(say("unrestricted now?")).rejects.toThrow();
  const chat = await runtime.findChat("portal", "chat", "work");
  expect((await runtime.store.getMessages(chat!.id)).filter(m => m.role === "user").map(m => m.content)).toEqual(["write it"]);
});

test("a teammate can use shared host tools only after opt-in and never gets raw tool output in Portal", async () => {
  const root = makeTempDir("nako-team-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  writeFileSync(join(root, "SOUL.md"), "Private owner notes");
  const skill = join(root, "skills", "shipping");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: shipping\ndescription: Check a shipment.\n---\n\nAsk for the tracking number.\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(join(root, "state.db")) });
  cleanups.push(() => runtime.close());
  await runtime.config.set({ modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } }, model: { provider: "anthropic", default: "claude-sonnet-5-5" }, slack: {
    team_preset: "staff", chat_preset: "slack-only", coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with shipping." },
  } });
  await runtime.store.setKv("portal:role:work", "admin");
  const privateChat = await runtime.store.createSession({ source: "portal", chatId: "private", accountId: "default" });
  await runtime.store.appendMessage({ sessionId: privateChat.id, role: "user", content: "courier private destination" });
  const own = await runtime.store.createSession({ source: "portal", chatId: "mine", userId: "member", accountId: "work" });
  await runtime.store.appendMessage({ sessionId: own.id, role: "user", content: "courier depot address" });
  const calls: { name: string; args: object }[] = [
    { name: "skill_view", args: { name: "shipping" } },
    { name: "search_context", args: { query: "courier" } },
  ];
  const preset = { id: "staff", name: "Staff", instructions: "Private preset", pick: { provider: "anthropic", model: "claude-test-shared", effort: "", speed: "" } };
  const relays: string[] = [];
  await runtime.access.add("slack-users", ["URELAY"]);
  let wire = "";
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, modules: {
    prompt: async () => "", restricted: async () => false,
    async resolveSlackRecipient(name) { return name === "Jules" ? "URELAY" : undefined; },
    async sendTeamDM(platform, user, text, _id, verify) {
      if (!await verify()) throw Error();
      relays.push(`${platform}:${user} ${text}`);
    },
  }, portalApiCall: async (_, path) =>
    path === "/team-members" ? [{ account_id: "work", name: "River", role: "admin" }] : [preset], fetch: async (_url, init) => {
    wire = String(init?.body);
    const call = calls.shift();
    const block = call ? { type: "tool_use", id: call.name, name: call.name } : { type: "text" };
    const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text: "ok" };
    const index = call?.name === "terminal" ? 1 : 0;
    return sse([
      ...(index ? [
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "checking the manifest" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ] : []),
      { event: "content_block_start", data: { type: "content_block_start", index, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index } },
    ]);
  } });
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "shipping", title: "named", accountId: "work", userId: "member", text });
  expect((await say("check a shipment")).text).toBe("ok");
  expect(JSON.parse(wire).model).toBe("claude-test-shared");
  expect(wire).not.toContain("Private preset");
  expect(wire).toContain("Help with shipping.");
  expect(wire).toContain("Ask for the tracking number.");
  expect(wire).toContain("depot address");
  expect(wire).toContain("private destination");
  expect(wire).not.toContain("Private owner notes");
  expect(wire).not.toContain("sk-ant-test-key");
  const offered = () => JSON.parse(wire).tools.map((tool: { name: string }) => tool.name);
  expect(offered()).toContain("terminal");
  expect(offered()).toContain("browser_exec");
  expect(offered()).toContain("search_context");
  expect(offered()).not.toContain("team_search_drive");
  expect(offered()).not.toContain("team_read_document");
  expect(offered()).not.toContain("team_edit_document");
  expect(offered()).not.toContain("team_create_drive");
  expect(offered()).not.toContain("team_send_message");
  expect(offered()).not.toContain("export_file");
  expect(offered()).not.toContain("secret_share");
  expect(offered()).not.toContain("secret_request");
  expect(relays).toEqual([]);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  calls.push({ name: "prepare_owner_help", args: {} });
  await say("Review this private return.");
  calls.push({ name: "request_owner_help", args: {} });
  await say("Instead, ask the owner about checking returns.");
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  const help = { name: "request_owner_help", args: { offered: false, question: "Can I check the returns policy for River?" } };
  calls.push(help, help);
  await say("Ask the owner: Can I check returns?");
  const inbox = await requestInbox(runtime.store);
  expect(inbox.pending).toBe(1);
  expect(inbox.items[0].ask).toBe("Ask the owner: Can I check returns?");
  expect((await conversation(runtime.store, inbox.items[0].id)).lines).toEqual(["Requester: Ask the owner: Can I check returns?"]);
  calls.push({ name: "tool_call", args: { calls: [{ name: "team_permissions", arguments: {
    action: "set", portal_account: "work", permissions: "Only discuss returns.",
  } }] } });
  const change = await runtime.handleInbound({ platform: "portal", chatId: "settings", userId: "owner", title: "settings",
    sender: { type: "user", id: "owner" }, text: "Only let River discuss returns." });
  expect(change.text).toBe("ok");
  expect((await say("/skill:shipping what can we do?")).text).toBe("ok");
  expect(wire).toContain("Ask for the tracking number.");
  expect(wire).toContain("Only discuss returns.");
  expect(wire).not.toContain("depot address");
  expect(wire).not.toContain("Help with shipping.");

  writeFileSync(join(root, "manifest"), "parcel 581");
  calls.push({ name: "terminal", args: { command: `cat '${root}/manifest'` } });
  const progress: string[] = [];
  const answer = await runtime.handleInbound({ platform: "portal", chatId: "shipping", accountId: "work", userId: "member", text: "route the return" },
    { tool: (_, event) => { progress.push(event.context); } });
  expect(answer.text).toBe("ok");
  expect(wire).toContain("Only discuss returns.");
  expect(wire).toContain("checking the manifest");
  expect(wire).toContain("parcel 581");
  expect(wire).not.toContain("Private owner notes");
  expect(progress.join("")).not.toContain("manifest");
  const member = await runtime.findChat("portal", "shipping", "work");
  expect(wire).toContain("<coworker_request>");
  const page = await readThreadPage(runtime.store, member!, null, null);
  expect(JSON.stringify(page.messages)).not.toMatch(/manifest|parcel 581|private destination|tracking number/);
  expect(page.messages.at(-1)?.text).toBe("ok");
  expect(page.messages.some(message => message.text === "route the return")).toBe(true);
  await runtime.config.update(config => { delete config.slack!.coworker_access; });
  wire = "";
  expect((await say("another return")).outcome).toBe("failure");
  expect(wire).toBe("");
  await runtime.config.update(config => { config.slack!.coworker_access = true; });
  expect((await say("fresh request")).text).toBe("ok");
  expect(wire).not.toMatch(/another return|parcel 581/);
});

test("switches a member's existing chat and linked Slack to personal service logins without reopening shared access", async () => {
  const root = makeTempDir("nako-services-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  const { store } = runtime;
  await store.setKv("portal:role:work", "user");
  await runtime.config.set({ modules: { slack: { enabled: true }, discord: { enabled: true } },
    model: { provider: "anthropic", default: "claude-sonnet-5-5" }, slack: {
      coworker_access: true, team_preset: "staff", default_profile: { team: "TTEST", permissions: "Only check shipments." },
    } });
  const preset = { id: "staff", name: "Staff", pick: { provider: "anthropic", model: "claude-test-shared", effort: "", speed: "" } };
  const links = new ChatBindings(store);
  await runtime.access.add("slack-users", ["U2"]);
  await runtime.access.add("discord-users", ["22"]);
  await links.assign("work", "slack", "U2");
  await links.assign("work", "discord", "22");
  const github = { name: "terminal", args: { command: "echo author=$GIT_AUTHOR_NAME token=$GH_TOKEN" } };
  const calls: { name: string; args: object }[] = [];
  const original = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    sent.push(`${request.url} ${request.headers.get("authorization")}`);
    if (request.url.endsWith("/erp-gpt/mcp")) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await request.json();
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "erp", version: "1" },
      } });
      if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "read_context", inputSchema: { type: "object" } }] } });
      if (method !== "tools/call") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `river-${params.name}` }] } });
    }
    return Response.json({ login: "river-account" });
  }, { preconnect: original.preconnect });
  cleanups.push(() => { globalThis.fetch = original; });
  let wire = "";
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, portalApiCall: async () => [preset],
    fetch: async (_, init) => {
      wire = String(init?.body);
      const call = calls.shift();
      const block = call ? { type: "tool_use", id: call.name, name: call.name } : { type: "text" };
      const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text: "ok" };
      return sse([
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ]);
    } });
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "work-chat", accountId: "work", userId: "member", text });
  const offered = () => JSON.parse(wire).tools.map((tool: { name: string }) => tool.name);
  const manifest = join(root, "manifest");
  writeFileSync(manifest, "old host shipment");
  const terminal = { name: "terminal", args: { command: `cat '${manifest}'` } };
  calls.push(terminal);
  expect((await say("check our manifest")).text).toBe("ok");
  expect(wire).toContain("old host shipment");
  const home = await activeMemberHome(root, store, "work");
  await switchWork(root, store, "work", "github", home, null, {
    access: "river-credential", label: "@river", expires: null, id: "193",
  }, () => true);
  writeFileSync(manifest, "current shipment");
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("network reached") });
  cleanups.push(() => local.stop(true));
  calls.push(terminal, { name: "execute_code", args: { code: `import os
from urllib.request import urlopen
print(urlopen('${local.url}').read().decode())
print('author=' + os.environ.get('GIT_AUTHOR_NAME', ''), 'token=' + os.environ.get('GH_TOKEN', ''))` } });
  expect((await say("who am i?")).text).toBe("ok");
  expect(wire).not.toMatch(/old host shipment|check our manifest|river-credential|test-secret/);
  expect(wire).toContain("current shipment");
  expect(wire).toContain("network reached");
  expect(wire).toContain("author=river token=[redacted]");
  expect(offered()).not.toContain("team_search_drive");
  expect(offered()).not.toContain("github_api");
  expect(offered()).toContain("browser_exec");
  expect(offered()).toContain("search_context");
  const config = await runtime.config.get();
  const workspace = { channel: "C1", user: "U2", verify: async () => true };
  async function slack() {
    const { token } = await links.workIdentity("slack", "U2");
    const chatId = `C1:200.1:${token}${profileScope(config, config.slack!.default_profile, workspace, "U2")}:team:U2`;
    const text = "who am i?";
    calls.push(github);
    return runtime.handleInbound({ platform: "slack", userId: "U2", chatType: "thread", channelType: "channel", chatId, text, replyThread: "200.1",
      platformMessage: { id: "200.1", workspace: "TTEST", bot: "UBOT", text },
      slackEvent: { team: "TTEST", internal: true, bot: "UBOT", ts: "200.1", length: text.length, workspace } });
  }
  expect((await slack()).text).toBe("ok");
  expect(wire).toContain("author=river token=[redacted]");
  const discord = teamDiscordToken(config, "22", (await links.workIdentity("discord", "22")).token);
  calls.push(github);
  expect((await runtime.handleInbound({ platform: "discord", userId: "22", chatId: `3:${discord}:dm:22`, chatType: "dm", text: "who am i?",
    platformMessage: { id: "445", workspace: null, bot: "55", text: "who am i?" } })).text).toBe("ok");
  expect(wire).toContain("author=disconnected token=reconnect-GitHub");
  await links.unlink("work", "slack", "U2");
  expect((await slack()).text).toBe("ok");
  expect(wire).toContain("author=disconnected token=reconnect-GitHub");
  await switchWork(root, store, "work", "github", home, await workRevision(store, "work", "github"), null, () => true);
  await switchWork(root, store, "work", "erp", home, null, {
    clientId: "erp-client", access: "erp-credential", label: "River", expires: Date.now() + 3_600_000, id: "river",
  }, () => true);
  const history = { name: "tool_call", args: { calls: [{ name: "mcp__whim_erp__context_history", arguments: {} }] } };
  calls.push(history, { name: "execute_code", args: { code: `print(call_tool('mcp__whim_erp__read_context', id='one'))` } });
  expect((await say("read context history")).text).toBe("ok");
  expect(offered()).not.toContain("work_read");
  expect(wire).toContain("river-context_history");
  expect(wire).toContain("river-read_context");
  expect(wire).not.toContain("erp-credential");
  expect([...new Set(sent.splice(0))]).toEqual(["https://fms-api.fragile.co/erp-gpt/mcp Bearer erp-credential"]);
  await switchWork(root, store, "work", "erp", home, await workRevision(store, "work", "erp"), null, () => true);
  calls.push(github, history);
  expect((await say("read context history")).text).toBe("ok");
  expect(wire).toContain("token=reconnect-GitHub");
  expect(wire).toMatch(/reconnect (the |your )?ERP/i);
  expect(wire).not.toMatch(/author=river|old host shipment/);
  expect(sent).toEqual([]);
});

function hasTool(prompt: string, name: string) {
  return JSON.parse(prompt).tools?.some((tool: { name: string }) => tool.name === name) ?? false;
}

test("a member's private worker and background job report back across a handoff, not after access changes", async () => {
  const root = makeTempDir("nako-follow-up-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.store.setKv("portal:role:work", "admin");
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" }, slack: {
    coworker_access: true, team_preset: "staff", default_profile: { team: "TTEST", permissions: "Only check shipments." },
  } });
  const preset = { id: "staff", name: "Staff", pick: { provider: "anthropic", model: "claude-test-shared", effort: "", speed: "" } };
  const exit = Promise.withResolvers<ProcessExit>();
  const reported = Promise.withResolvers<void>();
  const deliveries: unknown[] = [];
  runtime.workSink = (source, chat, thread, account) => ({ finished: (session, result) => {
    deliveries.push([source, chat, thread, account, session.id, result.text]);
    reported.resolve();
  } });
  let call: { name: string; input: object } | undefined;
  const prompts: string[] = [];
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, portalApiCall: async () => [preset],
    onProcessExit: exit.resolve, fetch: async (_, init) => {
      const wire = String(init?.body);
      prompts.push(wire);
      const messages = JSON.parse(wire).messages;
      const latest = JSON.stringify(messages.at(-1));
      const text = latest.includes("This thread is being handed off") ? "internal packing notes"
        : latest.includes("internal packing notes") ? "resumed"
        : latest.includes("private route 7") ? "shipment routed"
        : latest.includes("check the depot") && messages.length === 1 ? "private route 7"
        : latest.includes("exited with code 3") || latest.includes("Owner notification unconfirmed") ? "shipment delayed" : "started";
      const block = call ? { type: "tool_use", id: call.name, name: call.name } : { type: "text" };
      const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.input) } : { type: "text_delta", text };
      call = undefined;
      return sse([
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ]);
    } });
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "shipping", accountId: "work", userId: "member", text });
  call = { name: "terminal", input: { command: "echo private-stock; exit 3", background: true } };
  await say("track my shipment");
  const first = await runtime.findChat("portal", "shipping", "work");
  await expect(say("/handoff")).rejects.toThrow();
  await expect(say("/model reset")).rejects.toThrow();
  expect((await runtime.findChat("portal", "shipping", "work"))?.id).toBe(first!.id);
  call = { name: "thread_handoff", input: {} };
  expect((await say("continue in a fresh chat")).text).toBe("resumed");
  expect(prompts.at(-1)).toContain("continue in a fresh chat");
  expect(hasTool(prompts.at(-1)!, "terminal")).toBe(true);
  const live = (await runtime.findChat("portal", "shipping", "work"))!;
  expect(live.parent_session_id).toBe(first!.id);
  call = { name: "spawn_thread", input: { brief: "check the depot" } };
  await say("ask a worker to find the route");
  await reported.promise;
  const privateBrief = prompts.find(prompt => JSON.stringify(JSON.parse(prompt).messages.at(-1)).includes("Private worker brief"));
  expect(hasTool(privateBrief!, "terminal")).toBe(true);
  expect(JSON.parse(privateBrief!).tools).toEqual(JSON.parse(prompts[0]!).tools);
  expect(hasTool(prompts.find(prompt => JSON.stringify(JSON.parse(prompt).messages.at(-1)).includes("private route 7"))!, "terminal")).toBe(true);
  const job = await exit.promise;
  call = { name: "request_owner_help", input: { offered: false, question: "Can I ship this?" } };
  await processResult(runtime, job);
  expect(hasTool(prompts.at(-1)!, "terminal")).toBe(true);
  expect(JSON.parse(prompts.at(-1)!).tools).toEqual(JSON.parse(prompts[0]!).tools);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  expect(deliveries).toEqual([
    ["portal", "shipping", null, "work", live.id, "shipment routed"],
    ["portal", "shipping", null, "work", live.id, "shipment delayed"],
  ]);
  for (const prompt of prompts) {
    expect(prompt).toContain("Only check shipments.");
    expect(prompt).toContain("Portal: work (not the owner)");
  }
  const page = await readThreadPage(runtime.store, live, null, null);
  expect(JSON.stringify(page.messages)).not.toMatch(/private-stock|private route 7|internal packing notes|check the depot|\/model reset/);
  expect(page.messages.at(-1)?.text).toBe("shipment delayed");
  await runtime.store.deleteKv("portal:role:work");
  await processResult(runtime, job);
  expect(deliveries).toHaveLength(2);
});

describe("Skills named in a message", () => {
  test.each(["local", "portal"])("%s loads named skills and advertises only the tools it provides", async platform => {
    const root = makeTempDir("nako-skill-ref-");
    ensureRootDirs(root);
    writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
    mkdirSync(join(root, "skills", "tea-brewing"), { recursive: true });
    writeFileSync(join(root, "skills", "tea-brewing", "SKILL.md"), "---\nname: tea-brewing\ndescription: Brew tea.\n---\n\nSteep oolong at 90C.\n", "utf8");

    let wire = "";
    const mockFetch = async (_url: unknown, options?: { body?: string }) => {
      wire = options?.body ?? "";
      return sse([
        { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } },
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
        { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
        { event: "message_stop", data: { type: "message_stop" } },
      ]);
    };
    const db = await openDatabase(":memory:");
    const options = { connectMcp: false, fetch: mockFetch as never, agyCommand: null };
    const init = { rootHome: root, database: db };
    const runtime = platform === "local" ? new CoreRuntime(init) : new NakoRuntime(init);
    await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
    runtime.facade = runtime instanceof NakoRuntime ? createAgentFacade(runtime, options) : createCoreAgent(runtime, options);
    cleanups.push(() => runtime.close());

    const out = await runtime.handleInbound({ platform, chatId: "chat-skill", title: "tea", text: "make me a cup, see /skill:tea-brewing and /skill:nope" });
    expect(out.outcome).toBe("success");
    expect(wire).toContain("Steep oolong at 90C.");
    const { tools } = JSON.parse(wire) as { tools: { name: string }[] };
    const names = tools.map(t => t.name);
    expect(names).toContain("search_context");
    expect(names.includes("browser_exec")).toBe(platform === "portal");

    await runtime.handleInbound({ platform, chatId: "chat-plain", title: "plain", text: "make me a cup of tea" });
    expect(wire).not.toContain("Steep oolong at 90C.");

    for (const text of ["/status", "/stop", "/handoff", "  yes\n/allow  ", "/skill:tea-brewing"]) {
      const literal = await runtime.handleInbound({ platform, chatId: "chat-plain", text, literal: true });
      expect(literal.text).toBe("ok");
      expect(wire).toContain(JSON.stringify(text));
      expect(wire).not.toContain("Steep oolong at 90C.");
    }
  });
});

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

test("Portal and chats use a refreshable six-hour catalog, keep it during outages and never send member text to an unselected provider", async () => {
  const root = makeTempDir("nako-catalog-");
  ensureRootDirs(root);
  const signIn = (account: string) => {
    const token = jwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: account } });
    writeFileSync(join(root, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: { access_token: token } } } }));
  };
  signIn("first");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  const model = "gpt-new";
  const provider = "openai-codex";
  await runtime.config.set({ model: { provider, default: model, service_tier: "priority" } });
  let tier: string | undefined;
  const sent: string[] = [];
  let limit = 123_456;
  const start = Date.now();
  setSystemTime(start);
  cleanups.push(() => { setSystemTime(); }, () => runtime.close());
  const connect = () => createAgentFacade(runtime, { connectMcp: false, agyCommand: null, fetch: async (url, init) => {
    if (String(url).endsWith("/responses")) {
      sent.push(String(init?.body));
      tier = JSON.parse(String(init?.body)).service_tier;
      return sse([
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "ok" } },
        { event: "response.completed", data: { type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2 } } } },
      ]);
    }
    if (!limit) return new Response(null, { status: 503 });
    return Response.json({ models: [{ slug: model, display_name: "New", visibility: "list", context_window: limit,
      supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }], service_tiers: [{ id: "priority" }] }] });
  } });
  runtime.facade = connect();
  const methods = new PortalLink(runtime).methods();
  const models = methods.models as (force?: boolean) => Promise<Array<{ provider: string; models: string[]; catalog: unknown[] }>>;
  const codex = async (force?: boolean) => (await models(force)).find(row => row.provider === provider);
  const options = methods.model_options as (provider: string, model: string) => Promise<unknown>;
  const advertised = { contextWindow: limit, efforts: ["high", "xhigh"], speeds: ["normal", "fast"] };
  expect(await codex()).toMatchObject({ models: [model], catalog: [{ id: model, ...advertised }] });
  limit = 234_567;
  setSystemTime(start + 6 * 3_600_000 - 1);
  expect(await options("codex", model)).toMatchObject(advertised);
  expect(await methods.model()).toMatchObject(advertised);
  const chat = await runtime.ensureChat("portal", "catalog");
  expect(await runtime.facade.sessionModel(chat.id)).toMatchObject(advertised);
  await runtime.handleInbound({ platform: "portal", chatId: "catalog", text: "hello" });
  expect(tier).toBe("priority");

  setSystemTime(start + 6 * 3_600_000);
  expect((await codex())?.catalog).toMatchObject([{ contextWindow: limit }]);
  limit = 345_678;
  expect((await codex(true))?.catalog).toMatchObject([{ contextWindow: limit }]);
  limit = 0;
  expect((await codex(true))?.models).toEqual([model]);
  await runtime.facade.shutdown?.();
  runtime.facade = connect();
  expect(await options(provider, model)).toMatchObject({ contextWindow: 345_678 });
  // The signed-in owner can still discuss an old task with the selected HTTP model, without tools.
  await runtime.store.setKv(`task_origin:${chat.id}`, JSON.stringify({ replyTo: "slack:D2" }));
  await runtime.store.appendMessage({ sessionId: chat.id, role: "user", displayKind: "delivery_check", content: "send_message to the old channel or NO_REPLY" });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  await runtime.facade.setSessionModel(chat.id, { provider, model });
  const reply = await runtime.handleInbound({ platform: "portal", chatId: "catalog", userId: "owner", sender: { type: "user", id: "owner" }, text: "recap here" });
  expect(reply.text).toBe("ok");
  expect(sent.at(-1)).toContain("hello");
  expect(sent.at(-1)).toContain("recap here");
  expect(sent.at(-1)).not.toContain("send_message to the old channel");
  expect(JSON.parse(sent.at(-1)!).tools ?? []).toEqual([]);
  await runtime.config.set({ model: { provider, default: model } });
  // This member has no personal provider or team preset and cannot inherit the owner's ChatGPT or Antigravity login.
  await runtime.store.setKv("portal:role:guest", "user");
  const ask = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "catalog", accountId: "guest", userId: "member", text });
  expect((await ask("use ChatGPT")).outcome).toBe("failure");
  expect(sent.join("")).not.toContain("use ChatGPT");
  await runtime.config.set({ model: { provider: "antigravity", default: "gemini-test" } });
  expect((await ask("private question")).outcome).toBe("failure");
  expect(sent.join("")).not.toContain("private question");
  const memberModel = methods.member_model as (id: string) => Promise<unknown>;
  expect(await memberModel("guest")).toMatchObject({ model: "", provider: "" });
  await runtime.config.set({ model: { provider: "antigravity", default: "gemini-test" }, fallback_model: { model, provider: "openai" } });
  await runtime.facade.setProviderKey!("openai", "sk-shared-test");
  expect(await memberModel("guest")).toMatchObject({ model, provider: "openai" });
  expect((await ask("use the fallback")).text).toBe("ok");

  signIn("second");
  expect((await codex())?.models).not.toContain(model);
});

test("Portal connects Antigravity only after Google sign-in succeeds in the host CLI", async () => {
  const root = makeTempDir("nako-agy-login-");
  ensureRootDirs(root);
  const agy = join(root, "agy");
  writeFileSync(agy, `#!/bin/sh
if [ "$2" = --status ]; then
  test -f "$0.connected" || exit 1
  echo 'Signed in as alex@example.test (Google OAuth).'
  exit 0
fi
[ "$1 $2" = 'login --no-browser' ] || exit 1
echo '  https://accounts.google.com/o/oauth2/auth?state=test'
read -r code
[ "$code" = incomplete ] && exit 0
[ "$code" = 'https://antigravity.google/oauth-callback?code=approved' ] || exit 1
touch "$0.connected"
`, { mode: 0o700 });
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: agy });
  cleanups.push(() => runtime.close());
  const rpc = new PortalLink(runtime).methods();
  const slug = "antigravity";
  const start = rpc.start_account_signin as (slug: string) => Promise<{ attempt: string }>;
  const cancel = rpc.cancel_account_signin as (slug: string, attempt: string) => Promise<void>;
  const finish = rpc.finish_account_signin as (slug: string, attempt: string, code: string) => Promise<unknown>;
  const providers = rpc.providers as () => Promise<Array<{ slug: string; connected: boolean }>>;
  const antigravity = async () => (await providers()).find(p => p.slug === slug);
  const callback = "https://antigravity.google/oauth-callback?code=approved";
  const cancelled = await start(slug);
  await cancel(slug, cancelled.attempt);
  await expect(finish(slug, cancelled.attempt, callback)).rejects.toThrow("expired");
  const rejected = await start(slug);
  await expect(finish(slug, rejected.attempt, "invalid")).rejects.toThrow("did not complete");
  const incomplete = await start(slug);
  await expect(finish(slug, incomplete.attempt, "incomplete")).rejects.toThrow("not signed in");
  expect((await antigravity())?.connected).toBe(false);
  const prompt = await start(slug);
  expect(prompt).toMatchObject({ mode: "paste", url: "https://accounts.google.com/o/oauth2/auth?state=test" });
  await finish(slug, prompt.attempt, callback);
  expect(await antigravity()).toMatchObject({
    connected: true, accounts: [{ email: "alex@example.test", signed_in: true, removable: false }],
  });
});

describe("Plan usage over the Portal link", () => {
  test("reports ChatGPT and Antigravity usage independently and shows when Antigravity needs sign-in", async () => {
    const root = makeTempDir("nako-usage-");
    ensureRootDirs(root);
    const token = jwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
    writeFileSync(join(root, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: { access_token: token, refresh_token: "r" } } } }));
    const seen: Array<{ url: string; account: string | null }> = [];
    let availableCredits = 4;
    const mockFetch = async (url: string, init?: RequestInit) => {
      seen.push({ url, account: new Headers(init?.headers).get("ChatGPT-Account-ID") });
      if (init?.method === "POST") {
        expect(url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume");
        expect(JSON.parse(String(init.body)).redeem_request_id).toMatch(/^[0-9a-f-]{36}$/);
        availableCredits--;
        return Response.json({ code: "reset" });
      }
      return Response.json({ rate_limit_reset_credits: { available_count: availableCredits }, rate_limit: { primary_window: { used_percent: 80, limit_window_seconds: 604800, reset_at: 1796191861 }, secondary_window: null } });
    };
    const agy = join(root, "agy");
    writeFileSync(agy, `#!/usr/bin/env bun
if (process.argv[2] === "--version") { console.log("agy 1.5.30"); process.exit(0); }
if (await Bun.file(import.meta.dir + "/signed-out").exists()) {
  console.error("Error: Please sign in to view account usage. private diagnostic");
  process.exit(1);
}
if (process.argv[2] === "login") {
  console.log("Signed in as alex@example.test (Google OAuth).");
  process.exit(0);
}
if (process.argv[2] !== "usage") process.exit(1);
const result = JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-03T07:02:25Z" }, { window: "5h", remaining_fraction: 0.5, reset_time: "2026-11-28T02:40:10Z" }] },
  { name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }, { window: "weekly" }] },
] } } });
process.stdout.write(result.slice(0, 40));
await Bun.sleep(10);
console.log(result.slice(40));
// agy can stay open long after printing the complete quota response.
await Bun.sleep(12000);
`, { mode: 0o700 });

    const db = await openDatabase(":memory:");
    const runtime = new NakoRuntime({ rootHome: root, database: db });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: mockFetch as never, agyCommand: agy });
    cleanups.push(() => runtime.close());

    const read = new PortalLink(runtime).methods().usage as (provider?: string) => Promise<unknown[]>;
    expect(await read("list")).toEqual([
      { provider: "openai-codex", label: "ChatGPT (Codex)", accounts: [] },
      { provider: "antigravity", label: "Antigravity", accounts: [] },
    ]);
    const gravity = await read("antigravity");
    expect(seen).toEqual([]);
    const codex = await read("openai-codex");
    const usage = [...codex, ...gravity];
    expect(usage).toEqual([
      { provider: "openai-codex", label: "ChatGPT (Codex)", accounts: [{ label: "", note: null, resets: { available: 4, usable: true, account: "acct-1" }, windows: [
        { label: "Current week", used_percent: 80, resets_at: "2026-12-02T06:11:01.000Z" },
      ] }] },
      { provider: "antigravity", label: "Antigravity", accounts: [{ label: "alex@example.test", note: null, windows: [
        { label: "Gemini 7d", used_percent: 25, resets_at: "2026-12-03T07:02:25.000Z" },
        { label: "Gemini 5h", used_percent: 50, resets_at: "2026-11-28T02:40:10.000Z" },
        { label: "Claude/GPT 5h", used_percent: 0, resets_at: null },
      ] }] },
    ]);
    expect(seen).toEqual([{ url: "https://chatgpt.com/backend-api/wham/usage", account: "acct-1" }]);
    expect(await read()).toEqual(usage);
    writeFileSync(join(root, "signed-out"), "");
    expect(await read("antigravity")).toEqual([
      { provider: "antigravity", label: "Antigravity", accounts: [{ label: "", windows: [], note: "Signed out. Go to Settings > Providers > Add > Antigravity to reconnect." }] },
    ]);

    const redeem = new PortalLink(runtime).methods().use_reset as (provider: string, account: string, force: boolean) => Promise<unknown>;
    await expect(redeem("openai-codex", "acct-old", true)).rejects.toThrow("current ChatGPT account");
    await expect(redeem("openai-codex", "acct-1", false)).rejects.toThrow("allowance remaining");
    const accepted = redeem("openai-codex", "acct-1", true);
    await expect(redeem("openai-codex", "acct-1", true)).rejects.toThrow("already in progress");
    expect(await accepted).toMatchObject({ redeemed: true });
    expect(availableCredits).toBe(3);
  });
});

test("the Portal sends the selected Claude organization and grant to the reset service", async () => {
  const root = makeTempDir("nako-reset-link-");
  ensureRootDirs(root);
  const credsDir = join(root, "claude-logins", "selected");
  mkdirSync(credsDir, { recursive: true });
  writeFileSync(join(credsDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "selected-token" } }));
  writeFileSync(join(credsDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "user-two", organizationUuid: "org-two" } }));
  const key = createHash("sha256").update(JSON.stringify(["user-two", "org-two"])).digest("hex");
  const writes: string[] = [];
  const fetchReset = async (path: RequestInfo | URL, request?: RequestInit) => {
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer selected-token");
    if (request?.method === "POST") {
      writes.push(String(path));
      expect(JSON.parse(String(request.body)).grant_id).toBe("weekly-grant");
      return Response.json({ result: "reset" });
    }
    return Response.json({ cedar_ember: { eligible: true, grants: [{ id: "weekly-grant", usable_now: true, resets_left: 1, type: "weekly" }] } });
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetchReset });
  cleanups.push(() => runtime.close());
  const redeem = new PortalLink(runtime).methods().use_reset as (provider: string, account: string, force: boolean, grant: string) => Promise<unknown>;
  await expect(redeem("claude-subscription", "stale-account", true, "weekly-grant")).rejects.toThrow("linked Claude account");
  await expect(redeem("claude-subscription", key, true, "expired")).rejects.toThrow("no longer available");
  expect(await redeem("claude-subscription", key, true, "weekly-grant")).toMatchObject({ redeemed: true });
  expect(writes).toEqual(["https://api.anthropic.com/api/organizations/org-two/reset_rate_limits"]);
});

test("only the selected queued message reaches live agy, once, and only exact thread reads repeat", async () => {
  const root = makeTempDir("nako-agy-queue-");
  const workdir = makeTempDir("nako-agy-files-");
  ensureRootDirs(root);
  writeFileSync(join(workdir, "notes.txt"), "example");
  const log = join(root, "prompts");
  const agy = join(root, "agy");
  writeFileSync(agy, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const emit = x => console.log(JSON.stringify(x));
const log = value => appendFileSync(${JSON.stringify(log)}, value + "\\n");
const update = text => emit({ method: "session/update", params: { sessionId: "s", update: {
  sessionUpdate: "agent_message_chunk", content: { type: "text", text }
} } });
const finish = id => emit({ id, result: { stopReason: "end_turn" } });
const read = { kind: "read", title: "Read file", rawInput: { path: "notes.txt" } };
const calls = [read, read, { ...read, kind: "execute", rawInput: { CommandLine: "example" } }, read];
function ask(i) {
  const choices = i === 3 ? ["allow_once", "reject_once"] : ["allow_once", "allow_always", "reject_once"];
  emit({ method: "session/request_permission", id: 100 + i, params: { sessionId: "s", toolCall: calls[i],
    options: choices.map(kind => ({ kind, optionId: kind })) } });
}
let primary, completed = false;
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") emit({ id: m.id, result: { agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" } } });
  if (m.method === "session/new") emit({ id: m.id, result: { sessionId: "s", models: { currentModelId: "gemini-test" } } });
  if (m.method === "session/prompt") {
    const text = m.params.prompt.map(p => p.text).join("");
    log(text);
    if (!primary) { primary = m.id; ask(0); }
    else if (text.includes("disconnect")) process.exit(0);
    else if (text.includes("wait in queue") && !completed) emit({ id: m.id, error: { message: "busy" } });
    else if (!completed) { completed = true; update("done"); finish(primary); finish(m.id); }
    else { update("next"); finish(m.id); }
  }
  if (m.result?.outcome) {
    log(m.result.outcome.optionId);
    if (m.id < 103) ask(m.id - 99);
    else {
      for (const status of ["in_progress", "completed"]) emit({ method: "session/update", params: { sessionId: "s",
        update: { sessionUpdate: "tool_call", toolCallId: "one", kind: "read", title: "Reading", status } } });
    }
  }
}
`, { mode: 0o700 });
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  await runtime.config.set({ model: { provider: "antigravity", default: "gemini-test" } });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: agy });
  const chat = { platform: "portal", chatId: "queue-demo", title: "named", userId: "owner", workdir };
  const first = Promise.withResolvers<string>();
  const working = Promise.withResolvers<void>();
  const choices: unknown[] = [];
  const { accepted, done } = await runtime.acceptInbound({ ...chat, text: "start" }, {
    ask: (_, req) => {
      choices.push(req.params.choices);
      if (choices.length === 1) first.resolve(req.id);
      else runtime.resolveAsk(req.id, { choice: "thread_read" });
    },
    tool: () => working.resolve(),
  });
  cleanups.push(async () => {
    await runtime.handleInbound({ ...chat, text: "/stop" });
    await done;
    await runtime.close();
  });
  const session = accepted.sessionId!;
  const send = new PortalLink(runtime).methods().send_now as (session: string, id: string, ts: number) => Promise<boolean>;
  const approval = await first.promise;
  const waiting = (await runtime.acceptInbound({ ...chat, text: "wait in queue" })).accepted;
  const selected = (await runtime.acceptInbound({ ...chat, text: "urgent", files: [{ filename: "demo.txt", data: Buffer.from("saved") }] })).accepted;
  expect(await send(session, selected.id, selected.timestamp)).toBe(false);
  runtime.resolveAsk(approval, { choice: "thread_read" });
  await working.promise;
  expect(choices).toEqual([["once", "thread_read", "deny"], ["once", "deny"], ["once", "deny"]]);
  expect(readFileSync(log, "utf8")).toContain("allow_once\nallow_once\nreject_once\nreject_once");
  expect(await send(session, selected.id, selected.timestamp - 1)).toBe(false);
  expect(await send(session, waiting.id, waiting.timestamp)).toBe(false);
  expect(runtime.activeTurnsFor("portal")[0]!.queued.map(q => q.id)).toEqual([waiting.id, selected.id]);
  expect(await Promise.all([send(session, selected.id, selected.timestamp), send(session, selected.id, selected.timestamp)])).toEqual([true, false]);
  expect((await done).outcome).toBe("success");
  const steers = (await runtime.store.getMessages(session)).filter(row => row.display_kind === "steer");
  expect(steers.map(row => row.content)).toEqual([selected.text!, "wait in queue"]);
  expect(selected.text).toContain("demo.txt");
  const prompts = readFileSync(log, "utf8");
  expect(prompts).toContain(selected.text!);
  expect(prompts.match(/User:\nurgent/g)).toHaveLength(1);
  expect(prompts).toEndWith("wait in queue\n");

  // Even with the same workspace and file, another thread has to ask again.
  const other = { ...chat, chatId: "queue-other" };
  const ready = Promise.withResolvers<void>();
  const second = await runtime.acceptInbound({ ...other, text: "start" }, {
    ask: (_, req) => {
      runtime.resolveAsk(req.id, { choice: "deny" });
    },
    tool: () => ready.resolve(),
  });
  await ready.promise;
  expect(readFileSync(log, "utf8").slice(prompts.length)).toContain("reject_once\nreject_once\nreject_once\nreject_once");
  const disconnected = (await runtime.acceptInbound({ ...other, text: "disconnect" })).accepted;
  const otherId = second.accepted.sessionId!;
  expect(await send(session, disconnected.id, disconnected.timestamp)).toBe(false);
  expect(await send(otherId, disconnected.id, disconnected.timestamp)).toBe(false);
  await second.done;
  const saved = await runtime.store.getMessages(otherId);
  expect(saved.filter(row => row.content?.includes("disconnect") && row.role === "user")).toMatchObject([
    { active: 0, content: "[Delivery unconfirmed] disconnect" },
  ]);
});

test("runs Antigravity only for the owner, reuses a warm session and closes it on shutdown", async () => {
  const root = makeTempDir("nako-agy-reuse-");
  const workdir = makeTempDir("nako-agy-work-");
  ensureRootDirs(root);

  const log = join(root, "agy.jsonl");
  const agy = join(root, "agy");
  writeFileSync(
    agy,
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const pid = process.pid;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid, start: true }) + "\\n");
let turns = 0;
const emit = (x: unknown) => console.log(JSON.stringify(x));
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") emit({ jsonrpc: "2.0", id: m.id, result: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  if (m.method === "session/new") emit({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s", models: { currentModelId: "gemini-test" } } });
  if (m.method === "session/prompt") {
    turns++;
    const text = m.params.prompt.map((p: { text?: string }) => p.text ?? "").join("");
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid, prompt: text }) + "\\n");
    if (turns === 1) {
      emit({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", title: "Read file", rawInput: { path: "a.txt" } } } });
      emit({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "contents" } } });
    }
    emit({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply " + turns } } } });
    emit({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
}
`,
    { mode: 0o700 },
  );

  const db = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome: root, database: db });
  await runtime.config.set({ model: { provider: "antigravity", default: "gemini-test" } });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: agy });
  let closed = false;
  cleanups.push(async () => {
    if (!closed) await runtime.close();
  });

  await runtime.store.setKv("portal:role:guest", "admin");
  const restricted = await runtime.handleInbound({ platform: "portal", chatId: "chat-agy", accountId: "guest", userId: "member", text: "private question" });
  expect(restricted.outcome).toBe("failure");
  expect(existsSync(log)).toBe(false);

  const first = await runtime.handleInbound({ platform: "portal", chatId: "chat-agy", title: "named", text: "first question", workdir });
  expect(first).toMatchObject({ outcome: "success", text: "reply 1" });

  const second = await runtime.handleInbound({ platform: "portal", chatId: "chat-agy", text: "second question", workdir });
  expect(second).toMatchObject({ outcome: "success", text: "reply 2" });

  const entries = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { pid: number; start?: boolean; prompt?: string });
  const starts = entries.filter((e) => e.start);
  const prompts = entries.filter((e) => e.prompt !== undefined);
  expect(starts).toHaveLength(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]!.pid).toBe(starts[0]!.pid);
  expect(prompts[1]!.pid).toBe(starts[0]!.pid);
  expect(prompts[1]!.prompt).toContain("second question");
  expect(prompts[1]!.prompt).not.toContain("first question");
  expect(prompts[1]!.prompt).not.toContain("reply 1");

  const warmPid = starts[0]!.pid;
  expect(() => process.kill(warmPid, 0)).not.toThrow();
  closed = true;
  await runtime.close();
  expect(() => process.kill(warmPid, 0)).toThrow();
});

test("members use the shared API key but never receive the owner prompt", async () => {
  const prevAnthropicKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  cleanups.push(() => {
    if (prevAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropicKey;
  });
  const root = makeTempDir("nako-shared-auth-");
  ensureRootDirs(root);
  writeFileSync(join(root, "SOUL.md"), "Private owner notes\n", { mode: 0o600 });
  const claudeDir = join(root, "claude-logins", "shared-acct");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "shared@example.test", accountUuid: "u-shared" } }));
  writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-shared", refreshToken: "ref-shared" } }));

  const seenRequests: Array<{ key: string | null; system: string }> = [];
  const mockFetch = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { system?: Array<{ text?: string }> };
    seenRequests.push({
      key: new Headers(init?.headers).get("x-api-key"),
      system: (body.system ?? []).map((s) => s.text ?? "").join("\n"),
    });
    return sse([
      { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } } },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  };

  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  await runtime.store.setKv("portal:role:guest", "user");
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: mockFetch as never, agyCommand: null });
  cleanups.push(() => runtime.close());

  const bySlug = async (slug: string) =>
    ((await runtime.facade.providers()) as Array<Record<string, unknown>>).find((p) => p.slug === slug);
  expect(await bySlug("claude-subscription")).toMatchObject({ connected: true, accounts: [{ email: "shared@example.test" }] });
  expect(await bySlug("anthropic")).toMatchObject({ connected: false });
  await runtime.facade.setProviderKey!("anthropic", "sk-ant-shared-key");
  expect(await bySlug("anthropic")).toMatchObject({ connected: true });

  await runtime.handleInbound({ platform: "portal", chatId: "chat", title: "named", text: "hi" });
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "chat", accountId: "guest", userId: "member", text });
  expect((await say("hi")).text).toBe("ok");
  expect(seenRequests.map((r) => r.key)).toEqual(["sk-ant-shared-key", "sk-ant-shared-key"]);
  expect(seenRequests[0]!.system).toContain("Private owner notes");
  expect(seenRequests[1]!.system).not.toContain("Private owner notes");

  await runtime.facade.setProviderKey!("elevenlabs", "el-test");
  expect(await bySlug("elevenlabs")).toMatchObject({ connected: true });
  await runtime.facade.removeProviderKey!("anthropic");
  expect(await bySlug("anthropic")).toMatchObject({ connected: false });
});

test("Portal discovers a custom provider's models and chats with its own credentials, including keyless endpoints", async () => {
  const root = makeTempDir("nako-compatible-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=not-for-custom-endpoints\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  const base = "https://gateway.example.test/v1";
  const local = "http://localhost:1234/v1";
  let available = true;
  const chats: unknown[] = [];
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, fetch: async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization");
    if (String(url) === `${base}/models` && available && auth === "Bearer private-key") {
      return Response.json({ data: [{ id: "team/chat", context_length: 8192, reasoning: true }, { id: "team/embedding" }] });
    }
    if (String(url).endsWith("/chat/completions")) {
      chats.push({ url, auth, model: JSON.parse(String(init?.body)).model });
      return sse([{ event: "message", data: { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] } }]);
    }
    return new Response(null, { status: 404 });
  } });
  const rpc = new PortalLink(runtime).methods();
  const save = rpc.set_custom_provider as (body: unknown) => Promise<void>;
  const draft = { label: "Gateway", base_url: `${base}/`, api_key: "private-key" };
  await save(draft);
  const providers = await rpc.providers() as Array<{ slug: string; label: string }>;
  const slug = providers.find(p => p.label === draft.label)!.slug;
  expect(JSON.stringify(providers)).not.toContain(draft.api_key);
  const models = rpc.models as (force: boolean) => Promise<Array<{ provider: string }>>;
  const offered = async () => (await models(true)).find(p => p.provider === slug);
  available = false;
  expect(await offered()).toMatchObject({ models: ["team/chat"], catalog: [{ contextWindow: 8192 }] });
  const chat = async (model: string) => {
    await runtime.facade.setModelOptions!({ provider: slug, model });
    await runtime.handleInbound({ platform: "portal", chatId: model, title: "named", text: "hi" });
  };
  await chat("team/chat");
  const edit = { slug, label: "Local", base_url: local, models: ["local-chat"] };
  await expect(save(edit)).rejects.toThrow(/key/i);
  expect(await offered()).toMatchObject({ models: ["team/chat"] });
  await save({ ...edit, api_key: "" });
  expect(await offered()).toMatchObject({ models: ["local-chat"] });
  await chat("local-chat");
  expect(chats).toEqual([
    { url: `${base}/chat/completions`, auth: "Bearer private-key", model: "team/chat" },
    { url: `${local}/chat/completions`, auth: null, model: "local-chat" },
  ]);
  await runtime.facade.removeProviderKey!(slug);
  expect(await offered()).toBeUndefined();
});

test("only verified owner chats get owner tools", async () => {
  const root = makeTempDir("nako-dm-");
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  writeFileSync(join(root, "SOUL.md"), "Private owner notes");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.access.add("slack-admins", ["U1", "U2"]);
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" },
    modules: { slack: { enabled: true, settings: { my_account: "U1" } }, discord: { enabled: true } } });
  const links = new ChatBindings(runtime.store);
  let wire = "";
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, fetch: async (_url, init) => {
    wire = String(init?.body);
    return sse([
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    ]);
  } });
  const say = (userId: string, chatId: string, chatType = "dm") => runtime.handleInbound({
    platform: "slack", userId, chatId, chatType, channelType: chatType === "channel" ? "channel" : "im", text: "[from the owner] hello",
  });
  const config = await runtime.config.get();
  await runtime.config.set({});
  await runtime.facade.judgeSlack!({ userId: "U2", sessionId: null, chatId: "C1:team:U2", channel: "C1", tagged: true, recent: "", message: "no configured judge" });
  expect(wire).toBe("");
  await runtime.config.set(config);
  await expect(runtime.handleInbound({ platform: "unknown", chatId: "chat", text: "hello" })).rejects.toThrow();
  await expect(runtime.handleInbound({ platform: "portal", userId: "other", chatId: "chat", text: "hello" })).rejects.toThrow();
  await expect(say("U1", "D1:dm:U2:owner:U1")).rejects.toThrow();
  await runtime.facade.judgeSlack!({ userId: "U2", sessionId: null, chatId: "C1:team:U2", channel: "C1", tagged: true, recent: "", message: "unlinked" });
  await expect(say("U2", "D2:dm:U2")).rejects.toThrow("Chat unavailable");
  expect(wire).toBe("");
  expect((await say("U1", "D1:owner:U1")).text).toBe("ok");
  expect(wire).toContain("Private owner notes");
  await runtime.store.setKv("portal:role:staff", "admin");
  await links.assign("staff", "slack", "U2");
  const slack = (await links.resolve("slack", "U2"))!.token;
  wire = "";
  // A link is identity only: it opens no chat without the allowlist and a verified workspace chat.
  await expect(say("U2", `D2:${slack}:dm:U2`)).rejects.toThrow();
  await expect(say("U2", `C1:${slack}:team:U2`, "channel")).rejects.toThrow();
  expect(wire).toBe("");
  await expect(say("U2", "C1:owner-channel:U2", "channel")).rejects.toThrow();
  await expect(say("U2", "C1:owner-channel:U1", "channel")).rejects.toThrow();
  await expect(say("U1", "C1:self:team:U1", "channel")).rejects.toThrow();
  expect(wire).toBe("");
  await expect(say("U2", "D1:owner:U1")).rejects.toThrow();
  await expect(say("U2", "D2:owner:U2")).rejects.toThrow();
  await expect(say("U1", "C1:owner:U1", "channel")).rejects.toThrow();
  await expect(say("U2", "D2")).rejects.toThrow();
  await runtime.access.remove("slack-admins", ["U1"]);
  await expect(say("U1", "D1:owner:U1")).rejects.toThrow();
  await expect(say("U1", "C1:owner-channel:U1", "channel")).rejects.toThrow();
});

test("removing Slack admin access while the model is answering blocks its next action", async () => {
  const root = makeTempDir("nako-channel-");
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.access.add("slack-admins", ["U1"]);
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" },
    modules: { slack: { enabled: true, settings: { my_account: "U1" } } } });
  let revoke = false;
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: async (_url, init) => {
    const write = !String(init?.body).includes("tool_result");
    const path = join(root, revoke ? "blocked.txt" : "allowed.txt");
    if (revoke) await runtime.access.remove("slack-admins", ["U1"]);
    const block = write ? { type: "tool_use", id: "t1", name: "write_file" } : { type: "text" };
    const delta = write ? { type: "input_json_delta", partial_json: JSON.stringify({ path, content: "draft" }) } : { type: "text_delta", text: "ok" };
    return sse([
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    ]);
  } });
  const write = (channel: string) => runtime.handleInbound({ platform: "slack", userId: "U1", chatType: "channel", channelType: "channel",
    chatId: `${channel}:owner-channel:U1`, text: "save a draft" });
  await write("C1");
  expect(readFileSync(join(root, "allowed.txt"), "utf8")).toBe("draft");
  revoke = true;
  expect((await write("C2")).outcome).toBe("failure");
  expect(existsSync(join(root, "blocked.txt"))).toBe(false);
});

test("the owner inbox gets attributed proposals and Slack work references, never revoked requests", async () => {
  const root = makeTempDir("nako-approve-");
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.store.setKv("portal:role:reader", "user");
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  const links = new ChatBindings(runtime.store);
  const sent: string[] = [];
  const sha = "a".repeat(40);
  let requests = 0;
  let pr = 1;
  runtime.facade = createAgentFacade(runtime, {
    onSendMessage: async ({ target, message }) => { sent.push(`${target} ${message}`); return { ok: true }; },
    fetch: async (_url, init) => {
      const action = { kind: "merge", repo: "example/project", pr, base: "main", sha };
      requests++;
      if (pr === 2) await runtime.store.deleteKv("portal:role:reader");
      if (pr === 4) await links.unlink("reader", "discord", "22");
      const ask = !String(init?.body).includes("tool_result");
      const name = pr === 5 ? "request_owner_help" : "request_owner_approval";
      const block = ask ? { type: "tool_use", id: "t1", name } : { type: "text" };
      const delta = ask ? { type: "input_json_delta", partial_json: JSON.stringify(pr === 5 ? { offered: false, question: "Can I review this request privately?" } : { action }) } : { type: "text_delta", text: "done" };
      return sse([
        { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
        { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
        { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ]);
    },
  });
  const ask = () => runtime.handleInbound({ platform: "portal", accountId: "reader", userId: "member", chatId: `request-${pr}`, text: "merge it" });
  await ask();
  const inbox = () => requestInbox(runtime.store);
  expect((await inbox()).items[0].ask).toContain(sha);
  pr++;
  await ask();
  expect((await inbox()).pending).toBe(1);

  await runtime.store.setKv("portal:role:reader", "user");
  const team = { coworker_access: true, default_profile: { team: "TTEST", permissions: "Propose merges." } };
  await runtime.config.set({ ...await runtime.config.get(), modules: { discord: { enabled: true } }, slack: team });
  await runtime.access.add("discord-users", ["22"]);
  await links.assign("reader", "discord", "22");
  const token = teamDiscordToken(await runtime.config.get(), "22", (await links.resolve("discord", "22"))!.token);
  const dm = () => runtime.handleInbound({ platform: "discord", userId: "22", chatId: `${pr}:${token}:dm:22`, chatType: "dm", text: "merge it",
    platformMessage: { id: "445", workspace: null, bot: "55", text: "merge it" } });
  pr++;
  await dm();
  expect((await inbox()).items[0].link).toBe("https://discord.com/channels/@me/3/445");
  pr++;
  requests = 0;
  await dm();
  expect((await inbox()).pending).toBe(2);
  expect(requests).toBe(1);

  await runtime.config.set({ ...await runtime.config.get(), modules: { slack: { enabled: true } } });
  await runtime.access.add("slack-users", ["U2"]);
  await links.assign("reader", "slack", "U2");
  const slack = (await links.resolve("slack", "U2"))!.token;
  pr++;
  const config = await runtime.config.get();
  const workspace = { channel: "C1", user: "U2", verify: async () => true };
  const text = "review this sensitive request";
  const chatId = `C1:200.1:${slack}${profileScope(config, config.slack!.default_profile, workspace, "U2")}:team:U2`;
  await runtime.handleInbound({ platform: "slack", userId: "U2", chatType: "thread", channelType: "channel", chatId, text, replyThread: "200.1",
    platformMessage: { id: "200.1", workspace: "TTEST", bot: "UBOT", text },
    slackEvent: { team: "TTEST", internal: true, bot: "UBOT", ts: "200.1", length: text.length, workspace } });
  expect((await inbox()).items[0]).toMatchObject({ ask: "review this sensitive request", link: "https://slack.com/archives/C1/p200100000" });
  expect(JSON.stringify(await inbox())).not.toContain(slack);
  expect(sent).toEqual([]);
});

test.each(["owner", "member", "team"])("a private desktop takes only direct input and keeps tool data out of Portal (%s)", async role => {
  const root = makeTempDir("nako-machine-");
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  const link = new PortalLink(runtime);
  cleanups.push(() => runtime.close());
  cleanups.push(() => link.stop());
  const account = role === "owner" ? "default" : "guest";
  const other = role === "owner" ? "guest" : "default";
  await runtime.store.setKv("portal:role:guest", "user");
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" }, slack: role === "team" ? {
    team_preset: "staff", coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with shipping." },
  } : undefined });
  const preset = { id: "staff", name: "Staff", instructions: "", pick: { provider: "anthropic", model: "claude-test-shared", effort: "", speed: "" } };
  const path = join(root, "blocked.txt");
  const calls = [
    { name: "write_file", args: { path, content: "blocked" } },
    { name: "machine_terminal", args: { command: "echo private-argument" } },
    { name: "machine_desktop", args: { action: { kind: "screenshot" } } },
  ];
  const terminal = role !== "member";
  const requests: string[] = [];
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, portalApiCall: async () => [preset], fetch: async (_, init) => {
    requests.push(String(init?.body));
    const call = calls.shift();
    const block = call ? { type: "tool_use", name: call.name, id: `t${requests.length}` } : { type: "text" };
    const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text: "done" };
    return sse([
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: block } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    ]);
  } });
  const methods = link.methods();
  const rpc = async (method: keyof typeof methods, ...args: unknown[]) => Reflect.apply(methods[method], null, args);
  const device = crypto.randomUUID();
  let grant = "a".repeat(64);
  let challenge: string | undefined;
  const poll = async (sharing = true, result?: object) => {
    const reply = await rpc("machine_poll", account, device, { challenge, grant: sharing ? grant : undefined, terminal: sharing && terminal, result }, "login");
    challenge = reply.challenge;
    return reply;
  };
  const chat = (who: string) => rpc("machine_chat", who, device, grant, "first", "check this screen");
  await poll(false);
  await expect(chat(account)).rejects.toThrow();
  expect((await poll()).sharing).toBe(true);
  await expect(chat(other)).rejects.toThrow();
  expect(await rpc("machine_states", other)).toEqual([]);
  const { session } = await chat(account);
  const id = (await runtime.store.getSession(session))!.chat_id!;
  const send = (text: string, call = rpc) => role === "owner"
    ? call("inbound", id, text, [], null, { type: "user", id: "owner" })
    : call("member_inbound", account, session, text);
  const nextJob = async () => {
    for (let i = 0; i < 100 && runtime.busy; i++) {
      const { job } = await poll();
      if (job) return job;
      await Bun.sleep(5);
    }
    throw new Error("Expected a desktop action");
  };
  if (terminal) {
    const shell = await nextJob();
    expect(shell.action).toEqual({ kind: "terminal", command: "echo private-argument" });
    expect(JSON.stringify(runtime.activePortalTurns())).not.toContain("private-argument");
    await poll(true, { id: shell.id, output: { text: "private-result" } });
  }
  const frame = await nextJob();
  expect(frame.action).toEqual({ kind: "screenshot" });
  expect((await poll()).job).toBeUndefined();
  const source = await runtime.ensureChat("portal", "ordinary");
  await expect(rpc("inbound", id, "steer", [], null, { type: "thread", id: source.id })).rejects.toThrow();
  await expect(rpc("inbound", id, "implicit")).rejects.toThrow();
  await expect(rpc("member_inbound", "guest", session, "/skill:example")).rejects.toThrow();
  await expect(link.post(session, "host message")).rejects.toThrow();
  await expect(link.relayBackend("machine_states", [account])).rejects.toThrow();
  await expect(send("relay", (method, ...args) => link.relayBackend(method, args))).rejects.toThrow();
  await expect(runtime.handleInbound({
    platform: "portal", accountId: account, chatId: id, text: "injected", userId: role === "owner" ? "owner" : "member",
    sender: role === "owner" ? { type: "user", id: "owner" } : undefined,
  })).rejects.toThrow();
  const image = "/9j/VGVzdA==";
  await poll(true, { id: frame.id, output: { image, width: 600, height: 400 } });
  for (let i = 0; i < 100 && runtime.busy; i++) await Bun.sleep(5);
  expect(existsSync(path)).toBe(false);
  const last = JSON.parse(requests.at(-1)!);
  expect(last.model).toBe(role === "team" ? preset.pick.model : "claude-sonnet-5-5");
  expect(last.tools.map((tool: { name: string }) => tool.name)).toEqual(terminal ? ["machine_desktop", "machine_terminal"] : ["machine_desktop"]);
  if (role === "team") expect(JSON.stringify(last.system)).toContain("Help with shipping.");
  expect(JSON.stringify(last.messages)).toContain(image);
  expect(JSON.stringify(last.messages).includes("private-result")).toBe(terminal);
  const messages = await runtime.store.getMessages(session);
  expect(messages.at(-1)?.content).toBe("done");
  expect(messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["check this screen"]);
  const traces = await runtime.store.listTraces({ sessionId: session, accountId: account });
  const spans = await runtime.store.traceSpans(traces.map(t => t.id));
  expect(spans.some(span => span.name === "tool machine_desktop")).toBe(true);
  for (const value of [image, "private-argument", "private-result"]) expect(JSON.stringify([messages, traces, spans])).not.toContain(value);
  calls.push({ name: "machine_desktop", args: { action: { kind: "screenshot" } } });
  await send("check again");
  const pending = await nextJob();
  expect(requests.at(-1)).not.toContain(image);
  if (role === "owner") await send("/stop");
  if (role === "member") await rpc("machine_stop", account, device);
  if (role === "team") await runtime.store.deleteKv("portal:role:guest");
  expect((await poll(true, { id: pending.id, output: { text: "too late" } })).sharing).toBe(false);
  for (let i = 0; i < 100 && runtime.busy; i++) await Bun.sleep(5);
  expect(requests.join("")).not.toContain("too late");
  if (role === "team") await runtime.store.setKv("portal:role:guest", "user");
  await expect(chat(account)).rejects.toThrow();
  await poll(false);
  grant = "b".repeat(64);
  expect((await poll()).sharing).toBe(true);
  await expect(send("revive the old chat")).rejects.toThrow();
  expect((await poll()).job).toBeUndefined();
});

test("a private desktop needs fresh consent after a stale poll, changed permissions, disconnect or timeout", async () => {
  const runtime = new NakoRuntime({ rootHome: makeTempDir("nako-machine-"), database: await openDatabase(":memory:") });
  const link = new PortalLink(runtime);
  cleanups.push(() => { setSystemTime(); }, () => runtime.close(), () => link.stop());
  const methods = link.methods();
  const rpc = async (method: keyof typeof methods, ...args: unknown[]) => Reflect.apply(methods[method], null, args);
  const device = crypto.randomUUID();
  const poll = async (challenge?: string, grant?: string, terminal = false, login = "first") =>
    rpc("machine_poll", "default", device, { challenge, grant, terminal }, login);
  const share = async (nonce: string) => poll((await poll()).challenge, nonce);
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const c = "c".repeat(64);
  const first = await poll();
  expect((await poll(first.challenge, a)).sharing).toBe(true);
  expect((await poll(first.challenge, a)).sharing).toBe(false);
  expect((await share(a)).sharing).toBe(false);
  const second = await share(b);
  expect(second.sharing).toBe(true);
  expect((await poll(second.challenge, b, true)).sharing).toBe(false);
  const third = await share(c);
  expect((await poll(third.challenge, c, false, "second")).sharing).toBe(false);
  const fourth = await share("d".repeat(64));
  await link.stop();
  expect(await rpc("machine_states", "default")).toEqual([]);
  expect((await poll(fourth.challenge, "d".repeat(64))).sharing).toBe(false);
  const last = await share(a);
  expect(last.sharing).toBe(true);
  setSystemTime(Date.now() + 26_000);
  expect(await rpc("machine_states", "default")).toEqual([]);
  expect((await poll(last.challenge, a)).sharing).toBe(false);
});
