import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgentTurn } from "../src/agent/loop.ts";
import { AnthropicClient } from "../src/providers/anthropic.ts";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { ClaudePool, usageWindows } from "../src/providers/claude-pool.ts";
import { ClaudeCliClient } from "../src/providers/claude-cli.ts";
import { saveLogin } from "../src/providers/accounts.ts";
import { memberContext, memberHome, memberProviders, removeMemberAccount } from "../src/providers/member.ts";
import { memberFetch, validateMemberUrl } from "../src/providers/member-http.ts";
import { ProviderSignIns } from "../src/providers/signin.ts";
import { AuthLoader } from "../src/providers/auth.ts";
import { type FetchLike, PromptByteLimitError } from "../src/providers/http.ts";
import { AntigravityClient, GeminiClient } from "../src/providers/gemini.ts";
import { OpenAIChatClient, toResponsesInput } from "../src/providers/openai.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import type { ChatMessage, StreamEvent, ToolSchemaSpec } from "../src/providers/types.ts";

type Captured = { method: string; path: string; headers: Record<string, string>; body: string };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sse(events: Array<{ event?: string; data: unknown }>): string {
  return events.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join("");
}

test("member custom endpoints cannot send a key to local or reserved addresses, even after DNS changes", async () => {
  for (const url of ["http://api.example.test", "https://user:pass@api.example.test", "https://api.example.test/?key=test",
    "https://localhost.", "https://0x7f000001", "https://169.254.169.254", "https://100.64.1.1", "https://192.0.2.1",
    "https://[::ffff:10.0.0.1]", "https://[fc00::1]", "https://[2002:7f00:1::]", "https://[2001:db8::1]"]) {
    expect(() => validateMemberUrl(url)).toThrow("public HTTPS");
  }

  const external = { address: "8.8.8.8", family: 4, ttl: 0 } as const;
  const dns = spyOn(Bun.dns, "lookup").mockResolvedValueOnce([external])
    .mockResolvedValue([external, { ...external, address: "10.0.0.1" }]);
  const received: string[] = [];
  const network = spyOn<{ fetch: FetchLike }, "fetch">(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    received.push(`${req.url} ${req.headers.get("host")} ${req.headers.get("authorization")}`);
    return new Response("models");
  });
  cleanups.push(() => { dns.mockRestore(); network.mockRestore(); });
  const url = "https://api.example.test:8443/v1/models";
  const load = () => memberFetch(url, { headers: { authorization: "Bearer sample" } });
  expect(await (await load()).text()).toBe("models");
  await expect(load()).rejects.toThrow("public HTTPS");
  expect(received).toEqual(["https://8.8.8.8:8443/v1/models api.example.test:8443 Bearer sample"]);
});

/** A local HTTP server that records requests and answers each from `handler`. */
function mockServer(handler: (req: Captured) => Response | Promise<Response>) {
  const requests: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const captured: Captured = {
        method: request.method,
        path: url.pathname + url.search,
        headers: Object.fromEntries(request.headers.entries()),
        body: await request.text(),
      };
      requests.push(captured);
      return handler(captured);
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

function streamResponse(body: string): Response {
  // Split mid-event so the client's SSE reader has to join chunks.
  const mid = Math.floor(body.length / 2);
  const chunks = [body.slice(0, mid), body.slice(mid)];
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function textOf(events: StreamEvent[], type: "text-delta" | "reasoning-delta"): string {
  return events.map((e) => (e.type === type ? e.text : "")).join("");
}

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

function fakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: "none" })}.${b64url(payload)}.sig`;
}

const WEATHER_TOOL: ToolSchemaSpec = {
  name: "get_weather",
  description: "Weather for a city",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};

const TOOL_HISTORY: ChatMessage[] = [
  { role: "user", content: "weather in Paris?" },
  { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Paris" } }] },
  { role: "tool", content: "18C and sunny", toolCallId: "call_1", toolName: "get_weather" },
  { role: "user", content: "and tomorrow?" },
];

test("a member can sign in and chat with Claude without inheriting host settings or exposing other logins", async () => {
  const root = tempDir("nako-member-");
  const home = memberHome(root, "team");
  const other = memberHome(root, "TEAM");
  const provider = "claude-subscription";
  const path = process.env.PATH;
  const hostKey = process.env.MEMBER_TEST_HOST_SECRET;
  process.env.PATH = `${root}:${path}`;
  process.env.MEMBER_TEST_HOST_SECRET = "host-only";
  cleanups.push(() => {
    process.env.PATH = path;
    if (hostKey === undefined) delete process.env.MEMBER_TEST_HOST_SECRET;
    else process.env.MEMBER_TEST_HOST_SECRET = hostKey;
  });
  writeFileSync(join(root, "claude"), `#!/usr/bin/env bun
const { HOME, CLAUDE_CONFIG_DIR: dir, MEMBER_TEST_HOST_SECRET } = process.env;
const member = ${JSON.stringify(home + "/")};
if (MEMBER_TEST_HOST_SECRET || ![HOME, dir, process.cwd()].every(path => path.startsWith(member))) process.exit(1);
if (process.argv.includes("login")) {
  console.log("https://claude.ai/oauth/authorize?state=test");
  const name = (await Bun.stdin.text()).trim();
  await Bun.write(dir + "/.claude.json", JSON.stringify({oauthAccount:{emailAddress:name+"@example.test"}}));
  await Bun.write(dir + "/.credentials.json", JSON.stringify({claudeAiOauth:{accessToken:name+"-token"}}));
} else {
  const {request_id} = await Bun.stdin.json();
  const token = (await Bun.file(dir + "/.credentials.json").json()).claudeAiOauth.accessToken;
  if (request_id) {
    const response = request_id === "models" ? {models:[{value:"opus",displayName:"Opus"}]}
      : {rate_limits:{five_hour:{utilization:token === "full-token" ? 100 : 10}}};
    console.log(JSON.stringify({type:"control_response",response:{request_id,response}}));
  } else {
    console.log(JSON.stringify({type:"stream_event",event:{type:"content_block_delta",index:0,delta:{type:"text_delta",text:token.split("-")[0]}}}));
    console.log(JSON.stringify({type:"stream_event",event:{type:"message_stop"}}));
    console.log(JSON.stringify({type:"result",subtype:"success"}));
  }
}
`, { mode: 0o700 });
  const changes: string[] = [];
  const logins = new ProviderSignIns(changed => changes.push(changed));
  cleanups.push(() => logins.shutdown());
  const start = (allowed = true) => logins.startMember(home, provider, async () => allowed);
  const revoked = await start(false);
  await expect(start()).rejects.toThrow();
  await expect(logins.finish(home, provider, revoked.attempt, "revoked")).rejects.toThrow();
  writeFileSync(join(home, ".env"), "OPENAI_API_KEY=host-only");
  const { auth, registry } = memberContext(home);
  expect(auth.peek(provider)).toBeNull();
  expect(auth.peek("openai")).toBeNull();
  for (const name of ["full", "available"]) {
    const { attempt } = await start();
    expect(() => logins.poll(other, provider, attempt)).toThrow();
    await logins.finish(home, provider, attempt, name);
  }
  expect(changes).toEqual([]);
  expect(memberContext(other).auth.peek(provider)).toBeNull();
  const accounts = memberProviders(home).find(row => row.slug === provider)!.accounts!;
  expect(accounts).toHaveLength(2);
  expect(JSON.stringify(accounts)).not.toContain("-token");
  expect((await registry.listModels(provider)).some(row => row.id === "opus")).toBe(true);
  const send = () => collect(registry.client(provider).stream({ model: "opus", messages: [{ role: "user", content: "hello" }] }));
  expect(textOf(await send(), "text-delta")).toBe("available");
  const id = accounts.find(account => account.email === "available@example.test")!.id;
  expect(() => removeMemberAccount(home, provider, "..")).toThrow();
  removeMemberAccount(home, provider, id);
  await expect(send()).rejects.toMatchObject({ status: 429 });
  expect(auth.peek(provider)).toMatchObject({ accessToken: "full-token" });
});

test("removing an active ChatGPT login during refresh leaves only the remaining member login usable", async () => {
  const root = tempDir("nako-member-codex-");
  const home = memberHome(root, "personal");
  const provider = "openai-codex";
  mkdirSync(home, { recursive: true });
  for (const name of ["first", "second"]) {
    const directory = tempDir("nako-login-");
    const tokens = { access_token: name, refresh_token: `${name}-refresh`, account_id: `${name}-org` };
    writeFileSync(join(directory, "auth.json"), JSON.stringify({ tokens }));
    saveLogin(home, provider, directory);
  }
  const accounts = () => memberProviders(home).find(row => row.slug === provider)!.accounts!;
  const [first, second] = accounts();
  const refresh = Promise.withResolvers<Response>();
  const { auth } = memberContext(home, () => refresh.promise);
  expect(auth.peek(provider)).toMatchObject({ accessToken: "second" });
  const pending = auth.refresh(provider);
  removeMemberAccount(home, provider, second!.id);
  refresh.resolve(Response.json({ access_token: "rotated", refresh_token: "rotated-refresh" }));
  expect(await pending).toMatchObject({ accessToken: "first" });
  const next = memberContext(home, async () => Response.json({ access_token: "renewed" }));
  await next.auth.refresh(provider);
  expect(accounts()).toEqual([first!]);
  removeMemberAccount(home, provider, first!.id);
  expect(auth.peek(provider)).toBeNull();
});

test("routes by remaining model-specific quota, rotates equal accounts, and retries after cooldown", async () => {
  const accounts = ["A", "B", "C", "D"].map(source => ({ kind: "oauth" as const, accessToken: "test", source }));
  let now = 0;
  let probes = 0;
  const pool = new ClaudePool(async account => {
    probes++;
    if (account.source === "D") throw new Error("probe unavailable");
    return usageWindows({ limits: [
      { kind: "weekly_all", percent: account.source === "C" ? 100 : 79 },
      { kind: "weekly_scoped", percent: account.source === "A" ? 100 : 98, scope: { model: { display_name: "Fable" } } },
    ] });
  }, () => now);
  const opus = "claude-opus-5-5[1m]";
  const picks = await Promise.all([pool.candidates(accounts, opus, true), pool.candidates(accounts, opus, true)]);
  expect(picks.map(rows => rows[0]?.source)).toEqual(["A", "B"]);
  expect(probes).toBe(4);
  expect((await pool.candidates(accounts, "claude-fable-5-2[1m]")).map(a => a.source)).toEqual(["B", "D"]);
  pool.failed(accounts[0]!, opus, 429);
  expect((await pool.candidates(accounts, opus)).map(a => a.source)).toEqual(["B", "D"]);
  now += 60_001;
  expect((await pool.candidates(accounts, opus)).map(a => a.source)).toEqual(["A", "B", "D"]);
});

test("Claude chats keep an eligible login across turns and gateway replacements, and stay on their failover login", async () => {
  const home = tempDir("nako-claude-routing-");
  for (const login of ["A", "B"]) {
    const dir = join(home, "claude-logins", login);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture" } }));
  }
  const command = join(home, "claude");
  writeFileSync(command, `#!/usr/bin/env bun
const fs = require("node:fs");
const dir = process.env.CLAUDE_CONFIG_DIR;
const login = require("node:path").basename(dir);
const { used, error } = JSON.parse(fs.readFileSync(dir + "/state.json"));
const input = await Bun.stdin.text();
if (JSON.parse(input).type === "control_request") {
  console.log(JSON.stringify({type:"control_response",response:{request_id:"usage",response:{rate_limits:{five_hour:{utilization:used}}}}}));
} else {
  fs.appendFileSync(${JSON.stringify(join(home, "attempts"))}, login);
  if (error === "partial") console.log(JSON.stringify({type:"stream_event",event:{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"partial"}}}));
  if (error) console.log(JSON.stringify({type:"assistant",error:"rate_limit"}));
  else {
    console.log(JSON.stringify({type:"stream_event",event:{type:"message_stop"}}));
    console.log(JSON.stringify({type:"result",subtype:"success"}));
  }
}
`, { mode: 0o700 });
  const state = (login: string, used: number, error: boolean | "partial" = false) =>
    writeFileSync(join(home, "claude-logins", login, "state.json"), JSON.stringify({ used, error }));
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const makeClient = () => new ClaudeCliClient(new AuthLoader({ rootHome: home, env: {} }), command, store);
    let client = makeClient();
    const send = async (sessionId: string) => {
      writeFileSync(join(home, "attempts"), "");
      await collect(client.stream({ sessionId, model: "claude-opus-5-5", messages: [{ role: "user", content: "test" }] }));
      return readFileSync(join(home, "attempts"), "utf8");
    };
    state("A", 10); state("B", 70);
    expect(await send("one")).toBe("A");
    state("A", 99); state("B", 1);
    client = makeClient();
    expect(await send("one")).toBe("A");
    expect(await send("two")).toBe("B");
    state("A", 99, true);
    expect(await send("one")).toBe("AB");
    state("A", 0); state("B", 90);
    client = makeClient();
    expect(await send("one")).toBe("B");
    state("B", 100);
    client.pool.invalidate();
    expect(await send("one")).toBe("A");
    state("A", 50, "partial");
    state("B", 80);
    client.pool.invalidate();
    await expect(send("one")).rejects.toThrow("rate_limit");
    expect(readFileSync(join(home, "attempts"), "utf8")).toBe("A");
    rmSync(join(home, "claude-logins", "A"), { recursive: true });
    expect(await send("one")).toBe("B");
  } finally {
    await db.close();
  }
});

test("a chat Claude Code rejects as too long is shortened and answered", async () => {
  const home = tempDir("nako-claude-overflow-");
  const login = join(home, "claude-logins", "account");
  mkdirSync(login, { recursive: true });
  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test" } }));
  const command = join(home, "claude");
  writeFileSync(command, `#!/usr/bin/env bun
let size = 0;
for await (const line of require("node:readline").createInterface({input: process.stdin})) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") process.exit(0);
  size += line.length;
  if (frame.shouldQuery === false) console.log(JSON.stringify({type:"result",num_turns:0}));
}
if (size > 100_000) {
  console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Prompt is too long"}));
  process.exit(1);
}
for (const event of [{type:"content_block_start",index:0,content_block:{type:"text",text:""}},
  {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"Answered"}}, {type:"content_block_stop",index:0}, {type:"message_stop"}
]) console.log(JSON.stringify({type:"stream_event",event}));
console.log(JSON.stringify({type:"result",subtype:"success"}));
`, { mode: 0o700 });
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const { id: sessionId } = await store.createSession({ source: "portal" });
    await store.appendMessage({ sessionId, role: "user", content: "Read the log" });
    await store.appendMessage({ sessionId, role: "assistant", content: "x".repeat(150_000) });
    const client = new ClaudeCliClient(new AuthLoader({ rootHome: home, env: {} }), command);
    const result = await runAgentTurn({ store, sessionId, routes: [{ provider: client.id, model: "claude-opus-5-6", client }], systemPrompt: "sys",
      userMessage: "What failed?", executor: { execute: () => Promise.reject(new Error("no tools")) }, toolContext: { accountId: "default", rootHome: home, cwd: home } });
    expect(result).toMatchObject({ status: "completed", text: "Answered" });
  } finally {
    await db.close();
  }
});

test("Claude subscription chats use the selected CLI login, replay history and return Nako tool calls", async () => {
  const home = tempDir("nako-claude-cli-");
  const login = join(home, "claude-logins", "account");
  mkdirSync(login, { recursive: true });
  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test" } }));
  const auth = new AuthLoader({ rootHome: home, env: {} });
  expect(new ProviderRegistry({ auth }).client("claude-subscription-directsdk-experimental")).toBeInstanceOf(ClaudeCliClient);
  const command = join(home, "claude");
  writeFileSync(command, `#!/usr/bin/env bun
if (process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(login)} || process.env.ANTHROPIC_API_KEY) process.exit(1);
const readline = require("node:readline").createInterface({input: process.stdin});
const frames = [];
for await (const line of readline) {
  const frame = JSON.parse(line);
  frames.push(frame);
  if (frame.shouldQuery === false) console.log(JSON.stringify({type:"result",num_turns:0}));
}
if (frames.length === 1 && frames[0].type === "control_request") process.exit(0);
if (frames.length === 1) {
  if (process.env.DISABLE_PROMPT_CACHING === "1" || frames[0].message.content.some(b => b.cache_control)) process.exit(4);
} else {
  if (frames.length !== 3 || frames[1].message.content[0].name !== "mcp__nako__get_weather") process.exit(2);
  if (process.env.DISABLE_PROMPT_CACHING !== "1" || frames[2].message.content.at(-1).cache_control?.type !== "ephemeral") process.exit(4);
}
if (process.cwd() !== ${JSON.stringify(join(home, "cache", "claude-workspace"))}) process.exit(3);
const sessionArg = process.argv.indexOf("--session-id");
if (sessionArg === -1 || !/^[0-9a-f-]{36}$/.test(process.argv[sessionArg+1])) process.exit(5);
for (const event of [
  {type:"message_start",message:{usage:{input_tokens:10}}},
  {type:"content_block_start",index:0,content_block:{type:"tool_use",name:"mcp__nako__get_weather",id:"next"}},
  {type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json:'{"city":"Paris"}'}},
  {type:"content_block_stop",index:0},
  {type:"content_block_start",index:1,content_block:{type:"tool_use",name:"mcp__nako__mcp__slack__conversations_history",id:"deferred"}},
  {type:"content_block_delta",index:1,delta:{type:"input_json_delta",partial_json:'{"channel_id":"C1"}'}},
  {type:"content_block_stop",index:1}, {type:"message_stop"}
]) console.log(JSON.stringify({type:"stream_event",event}));
console.log(JSON.stringify({type:"result",subtype:"error_max_turns",is_error:true}));
process.exitCode = 1;
`, { mode: 0o700 });
  const client = new ClaudeCliClient(auth, command);
  const opening = await collect(client.stream({ sessionId: "new-session", messages: [{ role: "user", content: "Weather?" }],
    model: "claude-opus-5-5[1m]", tools: [WEATHER_TOOL] }));
  expect(opening.at(-1)?.type).toBe("done");
  const events = await collect(client.stream({ sessionId: "existing-session", messages: TOOL_HISTORY, model: "claude-opus-5-5[1m]", tools: [WEATHER_TOOL] }));
  expect(events).toContainEqual({ type: "tool-call", call: { id: "next", name: "get_weather", arguments: { city: "Paris" } } });
  expect(events).toContainEqual({ type: "tool-call", call: { id: "deferred", name: "mcp__slack__conversations_history", arguments: { channel_id: "C1" } } });
  expect(events.at(-1)?.type).toBe("done");
});

describe("Anthropic Messages streaming", () => {
  test("streams text, thinking, and a tool call, and marks system plus newest user turn for caching", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Need the " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "forecast." } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-abc" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "now." } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_9", name: "get_weather", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"city": "Pa' } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'ris", "day": 2}' } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]),
      ),
    );
    const client = new AnthropicClient({
      baseUrl: server.url,
      credentials: { get: () => Promise.resolve({ kind: "api-key", apiKey: "sk-ant-api-test", source: "test" }) },
    });

    const events = await collect(client.stream({ model: "claude-opus-5-5[1m]", systemPrompt: "Be brief.", messages: TOOL_HISTORY, tools: [WEATHER_TOOL] }));

    expect(textOf(events, "text-delta")).toBe("Checking now.");
    expect(textOf(events, "reasoning-delta")).toBe("Need the forecast.");
    expect(events).toContainEqual({ type: "reasoning-signature", signature: "sig-abc" });
    expect(events).toContainEqual({ type: "tool-call", call: { id: "toolu_9", name: "get_weather", arguments: { city: "Paris", day: 2 } } });
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 115, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 5 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_use" });

    const req = server.requests[0]!;
    expect(req.path).toBe("/v1/messages");
    expect(req.headers["x-api-key"]).toBe("sk-ant-api-test");
    expect(req.headers.authorization).toBeUndefined();
    const body = JSON.parse(req.body);
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.stream).toBe(true);
    expect(body.system).toEqual([{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }]);
    // History: tool result rides in a user message, the newest user text carries the cache breakpoint.
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(body.messages[1].content).toEqual([{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }]);
    expect(body.messages[2].content).toEqual([
      { type: "tool_result", tool_use_id: "call_1", content: "18C and sunny" },
      { type: "text", text: "and tomorrow?", cache_control: { type: "ephemeral" } },
    ]);
  });

  test("a Claude subscription never sends its login to a base URL", async () => {
    const home = tempDir("nako-auth-");
    mkdirSync(join(home, "claude-logins", "acct1"), { recursive: true });
    writeFileSync(join(home, "claude-logins", "acct1", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "private", expiresAt: 4_000_000_000_000 } }));
    const registry = new ProviderRegistry({
      auth: new AuthLoader({ rootHome: home, env: {} }),
      config: { model: { provider: "claude-subscription", default: "claude-opus-5-5", base_url: "https://proxy.example.test" } },
    });

    expect(() => registry.client("claude-subscription", { baseUrl: "https://proxy.example.test" })).toThrow("only runs through Claude Code");
    expect(registry.routes()).toEqual([]);
  });
});

describe("OpenAI-protocol streaming", () => {
  test("Chat Completions joins tool-call fragments and reports usage", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { data: { choices: [{ index: 0, delta: { reasoning: "thinking..." } }] } },
          { data: { choices: [{ index: 0, delta: { content: "Let me " } }] } },
          { data: { choices: [{ index: 0, delta: { content: "check." } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_weather", arguments: '{"ci' } }] } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Oslo"}' } }] } }] } },
          { data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "get_weather", arguments: '{"city":"Rome"}' } }] } }] } },
          { data: { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
          { data: { choices: [], usage: { prompt_tokens: 50, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 32 }, completion_tokens_details: { reasoning_tokens: 4 } } } },
          { data: "[DONE]" },
        ]),
      ),
    );
    const client = new OpenAIChatClient({
      id: "openrouter",
      baseUrl: server.url,
      credentials: { get: () => Promise.resolve({ kind: "api-key", apiKey: "or-key", source: "test" }) },
    });

    const events = await collect(client.stream({ model: "anthropic/claude-sonnet-5", reasoningEffort: "high", systemPrompt: "sys", messages: TOOL_HISTORY, tools: [WEATHER_TOOL] }));

    expect(textOf(events, "text-delta")).toBe("Let me check.");
    expect(textOf(events, "reasoning-delta")).toBe("thinking...");
    expect(events.filter((e) => e.type === "tool-call")).toEqual([
      { type: "tool-call", call: { id: "c1", name: "get_weather", arguments: { city: "Oslo" } } },
      { type: "tool-call", call: { id: "c2", name: "get_weather", arguments: { city: "Rome" } } },
    ]);
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 50, outputTokens: 9, cacheReadTokens: 32, reasoningTokens: 4 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });

    const req = server.requests[0]!;
    expect(req.path).toBe("/chat/completions");
    expect(req.headers.authorization).toBe("Bearer or-key");
    const body = JSON.parse(req.body);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "weather in Paris?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "18C and sunny" },
      { role: "user", content: "and tomorrow?" },
    ]);
    expect(body.tools[0]).toEqual({ type: "function", function: { name: "get_weather", description: "Weather for a city", parameters: WEATHER_TOOL.inputSchema } });
  });

  test("Codex refreshes after a 401, sends the account header, and streams a Responses tool call", async () => {
    const home = tempDir("nako-codex-");
    const oldToken = fakeJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-old" } });
    const newToken = fakeJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        version: 1,
        providers: { "openai-codex": { tokens: { access_token: oldToken, refresh_token: "rt-1" }, auth_mode: "chatgpt" } },
        credential_pool: { "openai-codex": [{ id: "p1", access_token: oldToken, refresh_token: "rt-1" }] },
      }),
    );
    const tokenServer = mockServer(() => Response.json({ access_token: newToken, refresh_token: "rt-2" }));
    const api = mockServer((req) => {
      if (req.headers.authorization !== `Bearer ${newToken}`) return new Response("expired", { status: 401 });
      return streamResponse(
        sse([
          { event: "response.reasoning_summary_text.delta", data: { type: "response.reasoning_summary_text.delta", delta: "Plan: call tool." } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "One sec." } },
          { event: "response.output_item.added", data: { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather", arguments: "" } } },
          { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"city":' } },
          { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"Lima"}' } },
          { event: "response.output_item.done", data: { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather" } } },
          {
            event: "response.completed",
            data: { type: "response.completed", response: { status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_A", name: "get_weather", arguments: '{"city":"Lima"}' }], usage: { input_tokens: 80, output_tokens: 12, input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 6 } } } },
          },
        ]),
      );
    });
    const auth = new AuthLoader({ rootHome: home, env: {}, codexTokenUrl: `${tokenServer.url}/oauth/token` });
    const client = new ProviderRegistry({ auth, baseUrls: { "openai-codex": api.url } }).client("openai-codex");

    const events = await collect(client.stream({ model: "gpt-6-luna", systemPrompt: "sys", messages: TOOL_HISTORY, tools: [WEATHER_TOOL], maxTokens: 999 }));

    expect(textOf(events, "reasoning-delta")).toBe("Plan: call tool.");
    expect(textOf(events, "text-delta")).toBe("One sec.");
    expect(events.filter((e) => e.type === "tool-call")).toEqual([{ type: "tool-call", call: { id: "call_A", name: "get_weather", arguments: { city: "Lima" } } }]);
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 80, outputTokens: 12, cacheReadTokens: 64, reasoningTokens: 6 } });

    expect(api.requests).toHaveLength(2);
    const ok = api.requests[1]!;
    expect(ok.path).toBe("/responses");
    expect(ok.headers["chatgpt-account-id"]).toBe("acct-123");
    const body = JSON.parse(ok.body);
    expect(body).toMatchObject({ model: "gpt-6-luna", stream: true, store: false, instructions: "" });
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.tools[0]).toEqual({ type: "function", name: "get_weather", description: "Weather for a city", parameters: WEATHER_TOOL.inputSchema, strict: false });
    expect(body.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "sys" }] },
      { role: "user", content: [{ type: "input_text", text: "weather in Paris?" }] },
      { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      { type: "function_call_output", call_id: "call_1", output: "18C and sunny" },
      { role: "user", content: [{ type: "input_text", text: "and tomorrow?" }] },
    ]);

    const saved = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
    expect(saved.providers["openai-codex"].tokens).toEqual({ access_token: newToken, refresh_token: "rt-2" });
    expect(saved.providers["openai-codex"].auth_mode).toBe("chatgpt");
    expect(saved.credential_pool["openai-codex"][0]).toMatchObject({ access_token: newToken, refresh_token: "rt-2" });
  });
});

describe("Gemini and Antigravity", () => {
  test("Gemini streams thoughts, text and a signed function call, and replays the signature", async () => {
    const server = mockServer(() =>
      streamResponse(
        sse([
          { data: { candidates: [{ content: { role: "model", parts: [{ text: "Considering units.", thought: true }] } }] } },
          { data: { candidates: [{ content: { role: "model", parts: [{ text: "Looking it up." }] } }] } },
          {
            data: {
              candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Kyoto" } }, thoughtSignature: "gsig-1" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 70, toolUsePromptTokenCount: 4, candidatesTokenCount: 11, thoughtsTokenCount: 5, cachedContentTokenCount: 20 },
            },
          },
        ]),
      ),
    );
    const home = tempDir("nako-gem-");
    writeFileSync(join(home, ".env"), "GEMINI_API_KEY=gem-key\n");
    const client = new ProviderRegistry({ auth: new AuthLoader({ rootHome: home, env: {} }), baseUrls: { gemini: server.url } }).client("gemini");
    const request = { model: "models/gemini-3-pro-preview", systemPrompt: "sys", reasoningEffort: "high", tools: [WEATHER_TOOL] };
    const history: ChatMessage[] = [
      { role: "user", content: [{ type: "text", text: "weather?" }, { type: "image", mimeType: "image/png", base64: "AA==" }] },
      { role: "system", content: "Use metric units." },
    ];
    const events = await collect(client.stream({ ...request, messages: history }));

    expect(textOf(events, "reasoning-delta")).toBe("Considering units.");
    expect(textOf(events, "text-delta")).toBe("Looking it up.");
    const call = events.find(e => e.type === "tool-call")!.call;
    expect(call.id).toBeTruthy();
    expect(call).toMatchObject({ name: "get_weather", arguments: { city: "Kyoto" }, signature: "gsig-1" });
    expect(events).toContainEqual({ type: "usage", usage: { inputTokens: 70, outputTokens: 16, cacheReadTokens: 20, reasoningTokens: 5 } });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });

    history.push({ role: "assistant", content: "", toolCalls: [call] }, { role: "tool", content: "rain", toolCallId: call.id });
    await collect(client.stream({ ...request, messages: history }));
    const req = server.requests[1]!;
    expect(req.path).toBe("/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse");
    expect(req.headers["x-goog-api-key"]).toBe("gem-key");
    const body = JSON.parse(req.body);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys\n\nUse metric units." }] });
    expect(body.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "high" });
    expect(body.contents).toMatchObject([
      { role: "user", parts: [{ text: "weather?" }, { inlineData: { mimeType: "image/png", data: "AA==" } }] },
      { role: "model", parts: [{ functionCall: { id: call.id, name: "get_weather", args: { city: "Kyoto" } }, thoughtSignature: "gsig-1" }] },
      { role: "user", parts: [{ functionResponse: { id: call.id, name: "get_weather", response: { content: "rain" } } }] },
    ]);
    expect(body.tools[0].functionDeclarations[0]).toEqual({ name: "get_weather", description: "Weather for a city", parametersJsonSchema: WEATHER_TOOL.inputSchema });
  });

  test("rejects oversized UTF-8 prompts before either CLI transport can truncate the latest user message", async () => {
    const client = new AntigravityClient({ command: "/no-such-agy" });
    const prefix = "界".repeat(60_000);
    const image = { type: "image" as const, mimeType: "image/png", base64: "AA==" };
    for (const content of ["latest question", [{ type: "text" as const, text: "latest question" }, image]]) {
      await expect(collect(client.stream({ model: "gemini-test", systemPrompt: prefix, messages: [{ role: "user", content }] })))
        .rejects.toBeInstanceOf(PromptByteLimitError);
    }
  });

  test("uses native ACP images for user attachments and vision results, without repeating their base64 in text", async () => {
    const dir = tempDir("nako-agy-media-");
    const fake = join(dir, "agy");
    const seen = join(dir, "prompt.json");
    writeFileSync(fake, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line);
  const response = result => console.log(JSON.stringify({jsonrpc:"2.0", id:m.id, result}));
  if (m.method === "initialize") response({agentCapabilities:{promptCapabilities:{image:true}}});
  if (m.method === "session/new") response({sessionId:"session",models:{currentModelId:"other"}});
  if (m.method === "session/set_model" && m.params.modelId === "gemini-test") response({});
  if (m.method === "session/prompt") {
    await Bun.write(${JSON.stringify(seen)}, JSON.stringify(m.params.prompt));
    console.log(JSON.stringify({method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"magenta"}}}}));
    response({stopReason:"end_turn"});
  }
}`);
    chmodSync(fake, 0o755);
    const image = { type: "image" as const, mimeType: "image/png", base64: "aW1hZ2U=" };
    const client = new AntigravityClient({ command: fake, timeoutMs: 3000 });
    const events = await collect(client.stream({ model: "gemini-test", messages: [
      { role: "user", content: [{ type: "text", text: "Which color?" }, image] },
      { role: "tool", toolName: "vision_analyze", content: JSON.stringify({ content: [image] }) },
    ] }));
    const parts = JSON.parse(readFileSync(seen, "utf8"));
    expect(parts).toHaveLength(4);
    expect(parts[1].text).toContain("Which color?");
    expect(parts[3].text).toContain("[Attached image 1]");
    expect(parts[0].text).not.toContain(image.base64);
    expect(parts[2]).toEqual({ type: "image", mimeType: "image/png", data: image.base64 });
    expect(textOf(events, "text-delta")).toBe("magenta");
  });

  test("waits out a quiet agy and reports a missing final reply", async () => {
    const dir = tempDir("nako-agy-watchdog-");
    const fake = join(dir, "agy");
    writeFileSync(fake, `#!/usr/bin/env bun
import {createInterface} from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  const result = method==="session/new" ? {sessionId:"s",models:{currentModelId:"test"}} : method==="session/prompt" ? {stopReason:"end_turn"} : {};
  if(method==="session/prompt" && params.prompt.some(p=>p.text?.includes("think"))) {
    await Bun.sleep(1500);
    console.log(JSON.stringify({method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"thought it over"}}}}));
  }
  console.log(JSON.stringify({id, result}));
}`);
    chmodSync(fake, 0o755);
    const client = new AntigravityClient({ command: fake, timeoutMs: 500 });
    const run = (content: string) => collect(client.stream({ model: "test", messages: [{ role: "user", content }] }));
    expect((await run("think")).at(-1)).toEqual({ type: "done", finishReason: "stop" });
    await expect(run("empty")).rejects.toThrow("no final answer");
  });

  test("a chat keeps one agy conversation, catches it up on turns other models answered, and restarts when history changes", async () => {
    const dir = tempDir("nako-agy-warm-");
    const fake = join(dir, "agy");
    const log = join(dir, "log.jsonl");
    // Each process logs its start and every prompt it receives, then answers "ok".
    writeFileSync(fake, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const pid = process.pid;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid, start: true }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  const response = result => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") response({ agentCapabilities: {} });
  if (m.method === "session/new") response({ sessionId: "s", models: { currentModelId: "test" } });
  if (m.method === "session/prompt") {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid, prompt: m.params.prompt.map(p => p.text ?? "").join("") }) + "\\n");
    console.log(JSON.stringify({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }));
    response({ stopReason: "end_turn" });
  }
}`);
    chmodSync(fake, 0o755);
    const client = new AntigravityClient({ command: fake, rootHome: dir, timeoutMs: 3000 });
    const ask = (messages: ChatMessage[]) => collect(client.stream({ sessionId: "chat", model: "test", messages }));
    const entries = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));

    const history: ChatMessage[] = [{ role: "user", content: "first question" }];
    await ask(history);
    history.push({ role: "assistant", content: "ok" }, { role: "user", content: "second question" });
    await ask(history);
    // Claude answers a turn agy never saw, then the chat switches back.
    history.push({ role: "assistant", content: "ok" }, { role: "user", content: "asked claude" }, { role: "assistant", content: "claude's answer" },
      { role: "user", content: "back to agy" });
    await ask(history);
    let log1 = entries();
    expect(log1.filter(e => e.start)).toHaveLength(1);
    const [, second, third] = log1.filter(e => e.prompt).map(e => e.prompt);
    expect(second).toContain("second question");
    expect(second).not.toContain("first question");
    expect(third).toContain("asked claude");
    expect(third).toContain("claude's answer");
    expect(third).toContain("back to agy");
    expect(third).not.toContain("second question");

    // An earlier message changed (compaction, an edit) while the chat kept growing: agy's copy is
    // stale, so a new conversation gets all of it.
    history[0] = { role: "user", content: "summary of earlier turns" };
    history.push({ role: "assistant", content: "ok" }, { role: "user", content: "after compaction" });
    await ask(history);
    log1 = entries();
    expect(log1.filter(e => e.start)).toHaveLength(2);
    const last = log1.at(-1)!;
    expect(last.pid).not.toBe(log1[0].pid);
    expect(last.prompt).toContain("summary of earlier turns");
    expect(last.prompt).toContain("after compaction");
  });

});

describe("ProviderRegistry", () => {
  test("Claude subscription keeps 1M picks and effort options when the CLI resolves plain model IDs", async () => {
    const home = tempDir("nako-claude-models-");
    const auth = new AuthLoader({ rootHome: home, env: { CLAUDE_CODE_OAUTH_TOKEN: "test" } });
    writeFileSync(join(home, "claude"), `#!/usr/bin/env bun
const { request_id, request } = await Bun.stdin.json();
if (request.subtype !== "initialize") process.exit(1);
const models = [
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", supportedEffortLevels: ["high", "max"] },
  { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable", supportedEffortLevels: ["medium"] },
  { value: "claude-opus-9", displayName: "Unreleased" },
];
console.log(JSON.stringify({ type: "control_response", response: { request_id, response: { models } } }));
`, { mode: 0o700 });
    const path = process.env.PATH;
    process.env.PATH = `${home}:${path}`;
    try {
      const models = await new ProviderRegistry({ auth }).listModels("claude-subscription");
      expect(models.find(row => row.id === "claude-fable-5-1[1m]")).toMatchObject({ contextWindow: 1_000_000, efforts: ["medium"] });
      expect(models.find(row => row.id === "claude-opus-9")).toMatchObject({ contextWindow: 1_000_000 });
      expect(models.find(row => row.id === "claude-opus-5-5[1m]")).toMatchObject({ contextWindow: 1_000_000, efforts: ["high", "max"] });
    } finally {
      process.env.PATH = path;
    }
  });

  test("Codex lists only visible models with the signed-in account's efforts and speed tiers", async () => {
    const home = tempDir("nako-catalog-");
    const token = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "chosen" } });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ providers: { "openai-codex": { tokens: { access_token: token } } } }));
    const server = mockServer(({ path, headers }) => {
      if (path !== "/codex/models?client_version=0.177.3" || headers.authorization !== `Bearer ${token}` || headers["chatgpt-account-id"] !== "chosen") {
        return new Response(null, { status: 401 });
      }
      return Response.json({ models: [
        { slug: "internal", visibility: "hide" },
        { slug: "new", display_name: "New", visibility: "list", context_window: 123456, max_context_window: 999999,
          supported_reasoning_levels: [{ effort: "low" }, { effort: "persistent" }], service_tiers: [{ id: "priority" }, { id: "ultrafast" }] },
        { slug: "gpt-6.2-sol", visibility: "list", context_window: 80000, supported_reasoning_levels: [], service_tiers: [{ id: "other" }] },
      ] });
    });
    const auth = new AuthLoader({ rootHome: home, env: { OPENAI_API_KEY: "other" } });
    const registry = new ProviderRegistry({ auth, baseUrls: { "openai-codex": `${server.url}/codex/` } });
    expect(await registry.listModels("codex")).toEqual([
      { id: "new", name: "New", contextWindow: 123456, efforts: ["low", "persistent"], speeds: ["normal", "fast", "ultrafast"] },
      { id: "gpt-6.2-sol", name: "gpt-6.2-sol", contextWindow: 80000, efforts: [], speeds: [] },
    ]);
  });

  test("Gemini includes chat models from later pages and never returns a partial catalog after a page fails", async () => {
    let outage = false;
    const server = mockServer(({ path, headers }) => {
      if (headers["x-goog-api-key"] !== "google" || headers.authorization) return new Response(null, { status: 401 });
      if (path === "/v1beta/models") return Response.json({ models: [
        { name: "models/embedding", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-3-pro-image-preview", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemini-3-pro-preview", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 800000 },
      ], nextPageToken: "p+2" });
      if (path !== "/v1beta/models?pageToken=p%2B2" || outage) return new Response(null, { status: 503 });
      return Response.json({ models: [{ name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 700000, thinking: true }] });
    });
    const auth = new AuthLoader({ rootHome: tempDir("nako-catalog-"), env: { GEMINI_API_KEY: "google", OPENAI_API_KEY: "other" } });
    const registry = new ProviderRegistry({ auth, baseUrls: { gemini: server.url } });
    expect(await registry.listModels("google")).toMatchObject([
      { id: "gemini-3-pro-preview", contextWindow: 800000, efforts: ["low", "high"] },
      { id: "gemini-2.5-pro", contextWindow: 700000, efforts: [] },
    ]);
    outage = true;
    await expect(registry.listModels("google")).rejects.toThrow("503");
  });

  test("OpenRouter excludes non-text outputs and honors per-model effort restrictions beyond the first 60 models", async () => {
    const data = Array.from({ length: 60 }, (_, index) => ({ id: `chat-${index}` }));
    const server = mockServer(() => Response.json({ data: [
      ...data,
      { id: "media", architecture: { output_modalities: ["image"] } },
      { id: "advanced", architecture: { output_modalities: ["text"] }, context_length: 90000,
        reasoning: { supported_efforts: ["high", "low", "none"], mandatory: true } },
    ] }));
    const auth = new AuthLoader({ rootHome: tempDir("nako-catalog-"), env: { OPENROUTER_API_KEY: "router" } });
    const registry = new ProviderRegistry({ auth, baseUrls: { openrouter: server.url } });
    const rows = await registry.listModels("openrouter");
    expect(rows).toHaveLength(61);
    expect(rows.at(-1)).toMatchObject({ id: "advanced", contextWindow: 90000, efforts: ["high", "low"], speeds: [] });
  });

  test("reports provider status from the root home without exposing secrets, and builds the fallback chain", () => {
    const home = tempDir("nako-reg-");
    writeFileSync(join(home, ".env"), "OPENROUTER_API_KEY=sk-or-secret-value\n");
    mkdirSync(join(home, "claude-logins", "a"), { recursive: true });
    writeFileSync(join(home, "claude-logins", "a", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-secret", refreshToken: "rt-secret", expiresAt: 4_000_000_000_000 } }));
    const auth = new AuthLoader({ rootHome: home, env: {}, agyCommand: null });
    const registry = new ProviderRegistry({
      auth,
      config: {
        model: { provider: "claude-subscription-directsdk-experimental", default: "claude-opus-5-5[1m]", base_url: "process://claude-subscription-directsdk-experimental" },
        fallback_model: { provider: "openrouter", model: "anthropic/claude-sonnet-5" },
      },
    });

    const status = registry.status();
    const byId = Object.fromEntries(status.map((s) => [s.id, s]));
    expect(byId["claude-subscription"]).toMatchObject({ configured: true, authKind: "oauth", refreshable: true, expiresAt: 4_000_000_000_000 });
    expect(byId["claude-subscription"]!.models.map((m) => m.id)).toContain("claude-opus-5-5");
    expect(byId.openrouter).toMatchObject({ configured: true, authKind: "api-key", source: "env:OPENROUTER_API_KEY" });
    expect(byId.anthropic!.configured).toBe(false);
    expect(byId["openai-codex"]!.configured).toBe(false);
    expect(byId.antigravity!.configured).toBe(false);
    const serialized = JSON.stringify(status);
    for (const secret of ["sk-or-secret-value", "sk-ant-oat-secret", "rt-secret"]) expect(serialized).not.toContain(secret);

    expect(registry.routes().map((r) => [r.provider, r.model, r.client.id])).toEqual([
      ["claude-subscription", "claude-opus-5-5[1m]", "claude-subscription"],
      ["openrouter", "anthropic/claude-sonnet-5", "openrouter"],
    ]);
  });
});


test.each(["skydive_control", "machine_desktop"])("Codex receives the desktop image from %s", toolName => {
  const frame = { type: "image" as const, mimeType: "image/jpeg", base64: "YWJj" };
  const { input } = toResponsesInput([{ role: "tool", toolName, toolCallId: "shot", content: [frame] }]);
  expect(input).toEqual([{ type: "function_call_output", call_id: "shot", output: [{ type: "input_image", image_url: "data:image/jpeg;base64,YWJj" }] }]);
});

test.each(["chat", "google"])("%s receives the desktop image after all tool responses", async format => {
  const data = format === "chat" ? { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }
    : { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
  const server = mockServer(() => streamResponse(sse([{ data }])));
  const Client = format === "chat" ? OpenAIChatClient : GeminiClient;
  const client = new Client({
    id: format, baseUrl: server.url,
    credentials: { get: () => Promise.resolve({ kind: "api-key", apiKey: "test-key", source: "test" }) },
  });
  const shot = { name: "machine_desktop", id: "shot", arguments: { action: { kind: "screenshot" } } };
  const frame = { type: "image" as const, mimeType: "image/jpeg", base64: "/9j/VGVzdA==" };
  await collect(client.stream({ model: "test", messages: [
    { role: "user", content: "check this screen" },
    { role: "assistant", content: "", toolCalls: [shot, { ...shot, id: "again" }] },
    { role: "tool", toolName: shot.name, toolCallId: shot.id, content: [{ type: "text", text: "640 x 480" }, frame] },
    { role: "tool", toolName: shot.name, toolCallId: "again", content: "one action at a time" },
  ] }));
  const { body } = server.requests[0]!;
  expect(body).toContain("640 x 480");
  expect(body).toContain("one action at a time");
  expect(body.indexOf(frame.base64)).toBeGreaterThan(body.indexOf("one action at a time"));
});
