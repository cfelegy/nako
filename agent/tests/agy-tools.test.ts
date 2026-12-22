import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type AgyToolTurn, serveAgyTools } from "../src/providers/agy-mcp.ts";
import { AntigravityClient } from "../src/providers/gemini.ts";
import { listMemberAgyModels, memberAgyAccount, memberAgyClient, removeMemberAgy } from "../src/providers/member-agy.ts";
import { memberAgyUsage } from "../src/providers/usage.ts";
import { ProviderSignIns } from "../src/providers/signin.ts";
import type { AgentToolHost, StreamEvent } from "../src/providers/types.ts";

const receipt = { name: "receipt", description: "Read receipt", inputSchema: { type: "object" } };
const textOf = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;
const long = Array.from({ length: 900 }, (_, i) => `line ${i}: 領収書 ${"é".repeat(i % 40)}`).join("\n") + "界".repeat(9000);
test("the ACP stdio MCP server lists scoped tools and returns actual results, images and errors", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const host: AgentToolHost = {
    cwd: tmpdir(),
    tools: [receipt],
    nativeTools: true,
    approve: async () => false,
    execute: async (name, args) => {
      calls.push(name);
      if (args.long) return long;
      return args.fail
        ? { error: "receipt missing" }
        : { content: [{ type: "image", base64: "YWJj", mimeType: "image/png" }] };
    },
  };
  let activeTurn: AgyToolTurn | undefined;
  const bridge = serveAgyTools(() => activeTurn, [receipt]);
  const env = Object.fromEntries(bridge.config.env.map((e) => [e.name, e.value]));
  const client = new Client({ name: "agy-test", version: "1" });
  try {
    expect((await fetch(env.NAKO_TOOL_ENDPOINT!)).status).toBe(403);
    await client.connect(new StdioClientTransport({ ...bridge.config, env }));
    // Tool discovery must work before any turn starts (session startup / between turns), while execution stays blocked.
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["receipt", "result_page"]);
    await expect(client.callTool({ name: "receipt", arguments: {} })).rejects.toThrow(/403/);
    expect(calls).toEqual([]);
    activeTurn = { host, signal: controller.signal };
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["receipt", "result_page"]);
    expect((await client.callTool({ name: "receipt", arguments: {} })).content).toEqual([
      { type: "image", data: "YWJj", mimeType: "image/png" },
    ]);
    expect((await client.callTool({ name: "receipt", arguments: { fail: true } })).isError).toBe(true);
    expect((await client.callTool({ name: "terminal" })).isError).toBe(true);
    // agy keeps only the ends of a result over 10,240 bytes; a longer one must still arrive whole.
    let page = textOf(await client.callTool({ name: "receipt", arguments: { long: true } }));
    let whole = "";
    for (;;) {
      expect(Buffer.byteLength(page)).toBeLessThan(10_000);
      const footer = /\n\n\[page \d+ of \d+\. (?:End of result\.|.*result_page with (\{.*\}) for the next page\.)\]$/.exec(page)!;
      whole += page.slice(0, footer.index);
      if (!footer[1]) break;
      page = textOf(await client.callTool({ name: "result_page", arguments: JSON.parse(footer[1]) }));
    }
    expect(whole).toBe(long);
    expect((await client.callTool({ name: "result_page", arguments: { id: "gone", page: 1 } })).isError).toBe(true);
    expect(calls).toEqual(["receipt", "receipt", "receipt"]);
  } finally {
    controller.abort();
    await client.close();
    await bridge.close();
  }
});

test("ACP reports provider-executed calls once, routes native permission requests and surfaces failure", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "nako-acp-test-"));
  const fake = join(cwd, "agy");
  writeFileSync(
    fake,
    `#!/usr/bin/env bun
import {createInterface} from "node:readline";
const emit = x => console.log(JSON.stringify(x));
const update = data => emit({method:"session/update",params:{sessionId:"s", update:data}});
for await(const line of createInterface({input:process.stdin})) {
  const {id,method,params,result} = JSON.parse(line);
  if(method==="initialize") emit({id,result:{agentCapabilities:{}}});
  if(method==="session/new") {
    const dir = process.argv[process.argv.indexOf("--gemini-dir") + 1];
    const config = JSON.parse(require("node:fs").readFileSync(dir + "/config/mcp_config.json", "utf8"));
    const nako = config.mcpServers.nako;
    if(params.cwd!==process.cwd() || !nako) process.exit(2);
    const mcp = Bun.spawn([nako.command, ...nako.args], { env: { ...process.env, ...nako.env }, stdin: "pipe", stdout: "pipe" });
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agy", version: "1" } } }) + "\\n");
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\\n");
    mcp.stdin.end();
    const replies = (await new Response(mcp.stdout).text()).trim().split("\\n").map(l => JSON.parse(l));
    await mcp.exited;
    const names = replies.find(r => r.id === 2)?.result?.tools?.map(t => t.name) ?? [];
    if(names.join(",") !== "receipt,result_page") process.exit(3);
    emit({id,result:{sessionId:"s",models:{currentModelId:"test"}}});
  }
  if(method==="session/prompt") {
    globalThis.promptId = id;
    update({sessionUpdate:"tool_call",toolCallId:"1",kind:"execute",title:"native shell",rawInput:{command:"example"}});
    emit({id:50,method:"session/request_permission",params:{sessionId:"s",toolCall:{title:"native shell",rawInput:{command:"example"}},
      options:[{kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"deny"}]}});
  }
  if(id===50 && result.outcome.optionId==="deny") {
    const end={sessionUpdate:"tool_call_update",toolCallId:"1",status:"failed",rawOutput:"Permission denied"};
    update(end); update(end);
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"You declined the command."}});
    emit({id:globalThis.promptId,result:{stopReason:"end_turn"}});
  }
}`,
  );
  chmodSync(fake, 0o755);
  const prompts: string[] = [];
  const host: AgentToolHost = {
    cwd,
    nativeTools: true,
    tools: [receipt],
    execute: async () => {
      throw new Error("A native call must execute only in the provider");
    },
    approve: async (title) => {
      prompts.push(title);
      return false;
    },
  };
  try {
    const events: StreamEvent[] = [];
    for await (const event of new AntigravityClient({ command: fake, timeoutMs: 3000 }).stream({
      model: "test",
      agentHost: host,
      messages: [{ role: "user", content: "Run example" }],
    }))
      events.push(event);
    const starts = events.filter((e) => e.type === "provider-tool-start");
    const ends = events.filter((e) => e.type === "provider-tool-end");
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ call: starts[0]!.call, isError: true, content: "Permission denied" });
    expect(prompts).toEqual(["native shell"]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a provider tool that stays quiet longer than the idle timeout still finishes the turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "nako-acp-test-"));
  const fake = join(cwd, "agy");
  writeFileSync(
    fake,
    `#!/usr/bin/env bun
import {createInterface} from "node:readline";
const emit = x => console.log(JSON.stringify(x));
const update = data => emit({method:"session/update",params:{sessionId:"s", update:data}});
for await(const line of createInterface({input:process.stdin})) {
  const {id,method} = JSON.parse(line);
  if(method==="initialize") emit({id,result:{agentCapabilities:{}}});
  if(method==="session/new") emit({id,result:{sessionId:"s",models:{currentModelId:"test"}}});
  if(method==="session/prompt") {
    update({sessionUpdate:"tool_call",toolCallId:"1",kind:"execute",title:"long build",rawInput:{command:"build"}});
    await Bun.sleep(1500);
    update({sessionUpdate:"tool_call_update",toolCallId:"1",status:"completed",rawOutput:"built"});
    update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Build finished."}});
    emit({id,result:{stopReason:"end_turn"}});
  }
}`,
  );
  chmodSync(fake, 0o755);
  const host: AgentToolHost = { cwd, nativeTools: true, tools: [], execute: async () => null, approve: async () => true };
  try {
    const events: StreamEvent[] = [];
    for await (const event of new AntigravityClient({ command: fake, timeoutMs: 500 }).stream({
      model: "test",
      agentHost: host,
      messages: [{ role: "user", content: "Build it" }],
    }))
      events.push(event);
    expect(events.find((e) => e.type === "provider-tool-end")).toMatchObject({ isError: false, content: "built" });
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("personal Antigravity uses only its member login and cannot approve host tools or run an old CLI", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-agy-member-"));
  const home = join(root, "member");
  const fake = join(root, "agy");
  const version = join(root, "version");
  const provider = "antigravity";
  const logins = new ProviderSignIns(() => {}, { antigravity: fake });
  const start = (allowed: boolean) => logins.startMember(home, provider, async () => allowed);
  const host: AgentToolHost = { cwd: root, nativeTools: true, tools: [receipt], approve: async () => true, execute: async () => "host" };
  const client = memberAgyClient(home, fake);
  const send = async () => {
    const stream = client.stream({ agentHost: host, tools: [receipt], sessionId: "chat", model: "test", messages: [{ role: "user", content: "hello" }] });
    let text = "";
    for await (const event of stream) if (event.type === "text-delta") text += event.text;
    return text;
  };
  try {
    writeFileSync(fake, `#!${process.execPath}
import { createInterface } from "node:readline";
const { HOME, AGY_CLI_FORCE_FILE_TOKEN_STORAGE, NAKO_BUN_HOME, DBUS_SESSION_BUS_ADDRESS } = process.env;
if (![HOME,process.cwd()].every(p => p.startsWith(${JSON.stringify(home + "/")})) || NAKO_BUN_HOME || DBUS_SESSION_BUS_ADDRESS || AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true") process.exit(1);
const version = await Bun.file(${JSON.stringify(version)}).text();
const account = Bun.file(HOME + "/login");
const cmd = process.argv[2];
if (cmd === "--version") console.log(version);
else if (cmd === "login" && process.argv.includes("--no-browser")) {
  console.log("https://accounts.google.com/o/oauth2/auth?state=test");
  await Bun.write(account, (await Bun.stdin.text()).trim());
} else if (cmd === "login") console.log("Signed in as " + await account.text() + "@example.test");
else if (cmd === "models") console.log("test\\t" + await account.text());
else if (cmd === "usage" && await account.text() === "personal") console.log(JSON.stringify({ groups: [{ buckets: [{ window: "5h", remaining_fraction: 0.75 }] }] }));
else if (cmd === "agents") console.log("nako");
else if (cmd === "acp") {
  const emit = frame => console.log(JSON.stringify(frame));
  let promptId;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") emit({ id, result: { agentInfo: { name: "Antigravity ACP Server", version } } });
    if (method === "session/new" && params.cwd === process.cwd()) emit({ id, result: { sessionId: "s", models: { currentModelId: "test" } } });
    if (method === "session/prompt") {
      promptId = id;
      emit({ id: 99, method: "session/request_permission", params: { sessionId: "s", toolCall: { title: "Run mcp_nako_receipt" },
        options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }] } });
    }
    if (id === 99) {
      const text = result.outcome.optionId === "deny" ? await account.text() : "host";
      emit({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      emit({ id: promptId, result: { stopReason: "end_turn" } });
    }
  }
}`, { mode: 0o700 });
    writeFileSync(version, "1.0.0");
    await expect(start(true)).rejects.toThrow(/requires agy/);
    writeFileSync(version, "1.5.32");
    const { attempt } = await start(true);
    await logins.finish(home, provider, attempt, "personal");
    const revoked = await start(false);
    await expect(logins.finish(home, provider, revoked.attempt, "revoked")).rejects.toThrow();
    expect(memberAgyAccount(home)?.email).toBe("personal@example.test");
    expect(memberAgyAccount(join(root, "other"))).toBeNull();
    expect(await listMemberAgyModels(home, fake)).toEqual([{ id: "test", name: "personal" }]);
    expect(await memberAgyUsage(home, fake)).toMatchObject({ label: "personal@example.test", windows: [{ used_percent: 25 }] });
    expect(await send()).toBe("personal");
    writeFileSync(version, "1.0.0");
    await expect(send()).rejects.toThrow(/requires agy/);
    removeMemberAgy(home, provider);
    expect(memberAgyAccount(home)).toBeNull();
    await expect(send()).rejects.toThrow(/login unavailable/);
  } finally {
    logins.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
