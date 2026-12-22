import { workErp } from "../delegation/work-erp.ts";
import { deliverErpWrite } from "../delegation/erp-write.ts";
import { McpConnection } from "../../../../agent/src/mcp/client.ts";
import { personalErpTools } from "../delegation/slack-profiles.ts";
import { z } from "zod";
import { DEFAULT_ERP_API_URL, DEFAULT_ERP_SERVER_NAME } from "../docs/erp.ts";
import { CoreAgent } from "../../../../agent/src/agent/facade.ts";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { searchCachedDocs } from "../../../../agent/src/docs-view.ts";
import { runDocSyncCycle } from "../docs/sync.ts";
import { ModuleHost } from "../modules/host.ts";
import { erpDocuments, MODULES } from "../modules/index.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { McpManager, mcpToolName } from "../../../../agent/src/mcp/manager.ts";
import { NakoRuntime } from "../runtime.ts";
import { PortalLink } from "../transports/portal-link.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nako-mcp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ctx = (rootHome: string) => ({ sessionId: "s1", accountId: "default", rootHome, cwd: rootHome });

/** A real MCP server process speaking stdio, built with the SDK. */
function writeStdioServer(dir: string): string {
  const mcp = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
  const stdio = import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js");
  const zod = import.meta.resolve("zod");
  const path = join(dir, "server.mjs");
  writeFileSync(
    path,
    `import { McpServer } from ${JSON.stringify(mcp)};
import { StdioServerTransport } from ${JSON.stringify(stdio)};
import { z } from ${JSON.stringify(zod)};
const server = new McpServer({ name: "fixture", version: "1.2.3" });
server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() } },
  async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }));
server.registerTool("greet-user", { description: "Greets someone by name", inputSchema: { name: z.string() } },
  async ({ name }) => ({ content: [{ type: "text", text: "hello " + name + " from " + process.env.GREETER }] }));
server.registerTool("explode", { description: "Always fails", inputSchema: {} },
  async () => ({ isError: true, content: [{ type: "text", text: "kaboom" }] }));
await server.connect(new StdioServerTransport());
`,
  );
  return path;
}

describe("MCP stdio servers", () => {
  test("connects, registers deferred tools, calls them, and enable/disable persists through onSaveEnabled", async () => {
    const home = tempDir();
    const script = writeStdioServer(home);
    const saved: Array<[string, boolean]> = [];
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      rootHome: home,
      env: { GREETER: "nako" },
      onSaveEnabled: (name, enabled) => {
        saved.push([name, enabled]);
      },
      servers: {
        local: { command: process.execPath, args: [script], env: { GREETER: "${GREETER}" }, disabled_tools: ["explode"] },
      },
    });
    cleanups.push(() => manager.shutdown());

    const [status] = await manager.startAll();
    expect(status).toMatchObject({ name: "local", transport: "stdio", state: "connected", tools: 2, server: { name: "fixture", version: "1.2.3" } });

    // Deferred: not sent with every request, but discoverable and callable through the meta-tools.
    const specNames = registry.specs().map((s) => s.name);
    expect(specNames).not.toContain("mcp__local__add");
    expect(specNames).toContain("tool_search");
    const found = (await registry.call("tool_search", { queries: ["greets someone"] }, ctx(home))) as {
      results: Array<{ tools: Array<{ name: string }> }>;
    };
    expect(found.results[0]!.tools.map((t) => t.name)).toEqual(["mcp__local__greet_user"]);
    const described = (await registry.call("tool_describe", { names: ["mcp__local__add"] }, ctx(home))) as {
      tools: Array<{ inputSchema: { required?: string[] } }>;
    };
    expect(described.tools[0]!.inputSchema.required?.toSorted()).toEqual(["a", "b"]);

    const called = (await registry.call(
      "tool_call",
      {
        calls: [
          { name: "mcp__local__add", arguments: { a: 2, b: 3 } },
          { name: "mcp__local__greet_user", arguments: { name: "alex" } },
        ],
      },
      ctx(home),
    )) as { results: unknown[] };
    expect(called.results).toEqual(["5", "hello alex from nako"]);
    expect(registry.has("mcp__local__explode")).toBe(false);
    expect(manager.tools("local").find((t) => t.name === "explode")?.enabled).toBe(false);

    const probe = await manager.test("local");
    expect(probe.ok).toBe(true);
    expect(probe.tools.toSorted()).toEqual(["add", "explode", "greet-user"]);

    const off = await manager.disable("local");
    expect(off).toMatchObject({ enabled: false, state: "disabled", tools: 0 });
    expect(registry.has("mcp__local__add")).toBe(false);
    expect(saved).toEqual([["local", false]]);

    const on = await manager.enable("local");
    expect(on.state).toBe("connected");
    expect(saved).toEqual([["local", false], ["local", true]]);
    expect(await registry.call("mcp__local__add", { a: 40, b: 2 }, ctx(home))).toBe("42");
  }, 30_000);

  test("a server that cannot start reports the error and registers nothing", async () => {
    const home = tempDir();
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      rootHome: home,
      servers: { broken: { command: process.execPath, args: ["-e", "console.error('missing api key'); process.exit(3)"], connect_timeout: 10 } },
    });
    cleanups.push(() => manager.shutdown());
    const [status] = await manager.startAll();
    expect(status!.state).toBe("error");
    expect(status!.error).toContain("missing api key");
    expect(registry.list()).toEqual([]);
  }, 30_000);
});

describe("MCP Streamable HTTP servers with OAuth", () => {
  test("refreshes an expired access token from mcp-tokens before connecting", async () => {
    const home = tempDir();
    const issued: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/token") {
          const form = new URLSearchParams(await req.text());
          if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== "refresh-1" || form.get("client_id") !== "client-abc") {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          issued.push("fresh-token");
          return Response.json({ access_token: "fresh-token", token_type: "Bearer", expires_in: 3600 });
        }
        if (url.pathname === "/mcp") {
          if (req.headers.get("authorization") !== "Bearer fresh-token") return new Response("unauthorized", { status: 401 });
          const mcp = new McpServer({ name: "remote", version: "0.0.1" });
          mcp.registerTool("whoami", { description: "Who the token belongs to", inputSchema: {} }, async () => ({
            content: [{ type: "text", text: "alex" }],
          }));
          const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
          await mcp.connect(transport);
          return transport.handleRequest(req);
        }
        return new Response("not found", { status: 404 });
      },
    });
    cleanups.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    const tokens = join(home, "mcp-tokens");
    mkdirSync(tokens, { recursive: true });
    writeFileSync(
      join(tokens, "remote.json"),
      JSON.stringify({ access_token: "stale-token", token_type: "Bearer", refresh_token: "refresh-1", expires_at: Date.now() / 1000 - 10 }),
    );
    writeFileSync(join(tokens, "remote.client.json"), JSON.stringify({ client_id: "client-abc", redirect_uris: ["http://127.0.0.1/cb"] }));
    writeFileSync(
      join(tokens, "remote.meta.json"),
      JSON.stringify({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
      }),
    );

    const registry = new ToolRegistry();
    const manager = new McpManager({ registry, rootHome: home, servers: { remote: { url: `${origin}/mcp`, deferred: false } } });
    cleanups.push(() => manager.shutdown());

    const status = await manager.start("remote");
    expect(status).toMatchObject({ state: "connected", transport: "http", tools: 1 });
    expect(issued).toEqual(["fresh-token"]);
    const saved = JSON.parse(readFileSync(join(tokens, "remote.json"), "utf8")) as { access_token: string; refresh_token: string; expires_at: number };
    expect(saved.access_token).toBe("fresh-token");
    expect(saved.refresh_token).toBe("refresh-1");
    expect(saved.expires_at).toBeGreaterThan(Date.now() / 1000 + 3000);

    // deferred: false puts the tool straight into the model's tool list.
    expect(registry.specs().map((s) => s.name)).toContain("mcp__remote__whoami");
    expect(await registry.call("mcp__remote__whoami", {}, ctx(home))).toBe("alex");
  }, 30_000);
});

describe("MCP Streamable HTTP servers with a bearer header from .env", () => {
  test("a token renewed in .env is used on the next tool call, with no restart", async () => {
    const home = tempDir();
    let accepted = "token-1";
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== `Bearer ${accepted}`) return new Response("unauthorized", { status: 401 });
        const mcp = new McpServer({ name: "erp", version: "0.0.1" });
        mcp.registerTool("whoami", { description: "Who the token belongs to", inputSchema: {} }, async () => ({
          content: [{ type: "text", text: `signed in with ${accepted}` }],
        }));
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      },
    });
    cleanups.push(() => server.stop(true));

    writeFileSync(join(home, ".env"), "ERP_TOKEN=token-1\n");
    const registry = new ToolRegistry();
    const manager = new McpManager({
      registry,
      rootHome: home,
      env: { ERP_TOKEN: "token-1" },
      servers: { erp: { url: `http://127.0.0.1:${server.port}/mcp`, headers: { Authorization: "Bearer ${ERP_TOKEN}" }, deferred: false } },
    });
    cleanups.push(() => manager.shutdown());
    expect(await manager.start("erp")).toMatchObject({ state: "connected", tools: 1 });
    expect(await registry.call("mcp__erp__whoami", {}, ctx(home))).toBe("signed in with token-1");

    // The old token stops working and a renewal job writes the new one into .env.
    accepted = "token-2";
    writeFileSync(join(home, ".env"), "ERP_TOKEN=token-2\n");
    expect(await registry.call("mcp__erp__whoami", {}, ctx(home))).toBe("signed in with token-2");
  }, 30_000);
});

/** An OAuth-protected MCP server that signs in through the browser, like the ERP. */
function oauthServer() {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const refreshed: string[] = [];
  let issued = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const origin = url.origin;
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register") {
        const body = (await req.json()) as { redirect_uris: string[] };
        return Response.json({ client_id: "nako-client", redirect_uris: body.redirect_uris }, { status: 201 });
      }
      if (url.pathname === "/authorize") {
        const code = `code-${codes.size + 1}`;
        codes.set(code, { challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return Response.redirect(back.toString(), 302);
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "refresh_token") refreshed.push(form.get("refresh_token")!);
        else {
          const pending = codes.get(form.get("code") ?? "");
          codes.delete(form.get("code") ?? "");
          const challenge = new Bun.CryptoHasher("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
          if (!pending || pending.challenge !== challenge || pending.redirect !== form.get("redirect_uri")) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
        }
        issued += 1;
        return Response.json({ access_token: `session-${issued}`, token_type: "Bearer", expires_in: 3600, refresh_token: `session-${issued}` });
      }
      if (url.pathname === "/mcp") {
        if (!req.headers.get("authorization")?.startsWith("Bearer session-")) return new Response("unauthorized", { status: 401 });
        const mcp = new McpServer({ name: "erp", version: "0.0.1" });
        mcp.registerTool("whoami", { description: "Who is signed in", inputSchema: {} }, async () => ({ content: [{ type: "text", text: "alex" }] }));
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, refreshed };
}

describe("MCP sign-in from the Portal", () => {
  test("a browser sign-in saves tokens, brings the server's tools back, and its link works once", async () => {
    const root = tempDir();
    ensureRootDirs(root);
    const { origin } = oauthServer();
    const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
    await runtime.config.set({ mcp_servers: { erp: { url: `${origin}/mcp`, auth: "oauth", deferred: false } } });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null });
    cleanups.push(() => runtime.close());
    const portal = new PortalLink(runtime).methods() as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const callback = "https://portal.example.test/api/mcp/oauth/callback/erp";

    const started = (await portal.mcp_start_signin!("erp", callback)) as { flow_id: string; status: string; authorization_url: string };
    expect(started.status).toBe("authorization_required");
    expect(await portal.mcp_start_signin!("erp", callback).catch((e: Error) => e.message)).toContain("already open");

    // The user signs in; the server sends the browser back to the Portal's callback.
    const back = new URL((await fetch(started.authorization_url, { redirect: "manual" })).headers.get("location")!);
    expect(`${back.origin}${back.pathname}`).toBe(callback);
    const code = back.searchParams.get("code");
    expect(await portal.mcp_oauth_callback!("erp", code, "forged-state", null, null)).toBe("expired");
    expect(await portal.mcp_oauth_callback!("erp", code, back.searchParams.get("state"), null, null)).toBe("ok");
    expect(await portal.mcp_oauth_callback!("erp", code, back.searchParams.get("state"), null, null)).toBe("rejected");

    expect(await portal.mcp_signin!(started.flow_id)).toMatchObject({ status: "approved" });
    const listed = (await portal.mcp_servers!()) as { servers: Array<{ name: string; status: string; signed_in: boolean }> };
    expect(listed.servers.find((s) => s.name === "erp")).toMatchObject({ status: "connected", signed_in: true });
    const saved = JSON.parse(readFileSync(join(root, "mcp-tokens", "erp.json"), "utf8")) as { access_token: string };
    expect(saved.access_token).toBe("session-1");
  }, 30_000);

  test("a signed-in server renews its session before it ends, with no tool call in between", async () => {
    const home = tempDir();
    const { origin, refreshed } = oauthServer();
    const tokens = join(home, "mcp-tokens");
    mkdirSync(tokens, { recursive: true });
    // Due for refresh in a moment: the session still has 61 seconds, refresh opens a minute before the end.
    writeFileSync(join(tokens, "erp.json"), JSON.stringify({ access_token: "session-0", token_type: "Bearer", refresh_token: "session-0", expires_at: Date.now() / 1000 + 61 }));
    writeFileSync(join(tokens, "erp.client.json"), JSON.stringify({ client_id: "nako-client", redirect_uris: ["http://127.0.0.1:41265/callback"] }));
    writeFileSync(
      join(tokens, "erp.meta.json"),
      JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ["code"] }),
    );
    const manager = new McpManager({ registry: new ToolRegistry(), rootHome: home, servers: { erp: { url: `${origin}/mcp`, auth: "oauth" } } });
    cleanups.push(() => manager.shutdown());

    expect(await manager.start("erp")).toMatchObject({ state: "connected" });
    expect(refreshed).toEqual([]);
    await Bun.sleep(1500);

    expect(refreshed).toEqual(["session-0"]);
    const saved = JSON.parse(readFileSync(join(tokens, "erp.json"), "utf8")) as { access_token: string };
    expect(saved.access_token).toBe("session-1");
  }, 30_000);
});

test("ERP tools and search share a renewable application login without disclosing it or reviving a disabled server", async () => {
  const home = tempDir();
  ensureRootDirs(home);
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  const vault = runtime.vault();
  vault.put("CLIENT", "test-app");
  vault.put("KEY", "first-secret");
  let accepted = "";
  let issued = 0;
  const doc = { id: "a", title: "Birds", revision: 1, body: "pelican" };
  const api = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/auth/token/application") {
        const body = z.object({ clientId: z.string(), clientSecret: z.string() }).parse(await req.json());
        if (body.clientId !== "test-app" || body.clientSecret !== vault.get("KEY")) return new Response(null, { status: 403 });
        const payload = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString("base64url");
        accepted = `test.${payload}.${++issued}`;
        return Response.json({ data: { token: accepted, sessionTtlSeconds: 3600 } });
      }
      if (!accepted || req.headers.has("cookie") || req.headers.get("authorization") !== `Bearer ${accepted}`) {
        return new Response(null, { status: 401 });
      }
      if (pathname === "/erp-context") return Response.json({ data: [doc] });
      if (pathname === "/erp-context/a") return Response.json({ data: doc });
      if (pathname !== "/erp-gpt/mcp") return new Response(null, { status: 404 });
      const mcp = new McpServer({ name: "erp", version: "1" });
      for (const tool of ["lookup", "delete"]) {
        mcp.registerTool(tool, { inputSchema: {} }, async () => ({ content: [{ type: "text", text: doc.body }] }));
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(req);
    },
  });
  cleanups.push(() => api.stop(true), () => runtime.close());
  const host = new ModuleHost({ runtime, modules: MODULES, portal: async () => null, notify: async () => {}, post: async () => {}, judge: async () => null });
  const agent = new class extends CoreAgent {
    async registry() { return (await this.getContext()).tools.registry; }
  }(runtime, { moduleMcp: c => host.mcp(c) });
  cleanups.push(() => agent.shutdown());
  const settings = { api_url: api.url.origin, client_id: "CLIENT", client_secret: "KEY", mcp_enabled: false };
  const server = { url: `${api.url.origin}/erp-gpt/mcp`, disabled_tools: ["delete"] };
  await runtime.config.set({ mcp_servers: { [DEFAULT_ERP_SERVER_NAME]: server } });
  await host.set("erp", { enabled: true, settings });
  const lookup = mcpToolName(DEFAULT_ERP_SERVER_NAME, "lookup");
  expect((await agent.registry()).has(lookup)).toBe(false);
  await host.set("erp", { settings: { ...settings, mcp_enabled: true } });
  const config = await runtime.config.get();
  const provider = erpDocuments(config, home, { NAKO_ERP_TOKEN: "legacy" }, (name) => vault.get(name));
  const [registry, run] = await Promise.all([agent.registry(), runDocSyncCycle(DocStore.forRoot(home, {}), provider)]);
  expect(run.errors).toEqual([]);
  expect(searchCachedDocs(home, "pelican", 10, {}).results.map((r) => r.doc_id)).toEqual(["erp:a"]);
  expect(registry.has(mcpToolName(DEFAULT_ERP_SERVER_NAME, "delete"))).toBe(false);
  expect(await registry.call(lookup, {}, ctx(home))).toBe("pelican");
  expect(issued).toBe(1);
  const visible = JSON.stringify([await host.view(), await runtime.config.get(), run]);
  expect(visible).not.toContain("first-secret");
  expect(visible).not.toContain(accepted);
  accepted = "revoked";
  expect(await registry.call(lookup, {}, ctx(home))).toBe("pelican");
  vault.put("KEY", "second-secret");
  expect((await runDocSyncCycle(DocStore.forRoot(home, {}), provider)).errors).toEqual([]);
  expect(issued).toBe(3);
  await host.set("erp", { enabled: false });
  expect((await agent.registry()).has(lookup)).toBe(false);
  await expect(agent.mcpSetEnabled(DEFAULT_ERP_SERVER_NAME, true)).rejects.toThrow();
});

const change = { method: "POST", path: "/vendor-receivables", body: { reference: "AR-1", amount: 42 } };

test("personal ERP tools register under standard mcp__ names without a work_read wrapper", async () => {
  const { scope, server } = await memberErp();
  const registry = new ToolRegistry();
  registry.registerAll(personalErpTools(scope, server));
  expect(registry.has("work_read")).toBe(false);
  expect(registry.has(mcpToolName(DEFAULT_ERP_SERVER_NAME, "read"))).toBe(true);
  expect(registry.has(mcpToolName(DEFAULT_ERP_SERVER_NAME, "write"))).toBe(true);
  expect(registry.has(mcpToolName(DEFAULT_ERP_SERVER_NAME, "context_history"))).toBe(true);
});

async function memberErp() {
  const home = tempDir();
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  const state = { token: "member", active: true, writable: true };
  const scope = {
    runtime, sessionId: "chat", eventId: "first", requester: "portal:member", grant: {},
    check: async () => { if (!state.active) throw Error("Chat unavailable"); },
    checkWrite: async () => { if (!state.writable) throw Error("Workspace changed"); },
  };
  const server = workErp(scope, async () => state.token, async token => {
    if (state.token === token) state.token = "";
  });
  const original = globalThis.fetch;
  function respond(handle: (req: Request) => Promise<Response>) {
    globalThis.fetch = Object.assign((url: RequestInfo | URL, init?: RequestInit) => handle(new Request(url, init)), { preconnect: original.preconnect });
  }
  cleanups.push(() => { globalThis.fetch = original; });
  return { scope, server, state, respond, url: `${DEFAULT_ERP_API_URL}/erp-gpt/mcp` };
}

test("member ERP sends only the current grant to the exact endpoint and stops when access changes", async () => {
  const { scope, server, state, respond, url } = await memberErp();
  const received: string[] = [];
  respond(async req => {
    received.push(req.url);
    return Response.json({ headers: Object.fromEntries(req.headers), redirect: req.redirect });
  });
  const read = server.fetch!;
  const write = server.writeFetch!(scope.checkWrite);
  const headers = { authorization: "Bearer owner", cookie: "owner", "x-agent-client-secret": "owner", "mcp-protocol-version": "2025-06-18" };
  expect(await (await read(new URL(url), { headers, redirect: "follow" })).json()).toEqual({
    headers: { authorization: "Bearer member", "mcp-protocol-version": "2025-06-18" }, redirect: "error",
  });
  state.token = "app";
  expect(await (await write(url)).json()).toMatchObject({ headers: { authorization: "Bearer app" } });
  for (const target of [`${url}/oauth`, `${url}?query`, `https://other.test/erp-gpt/mcp`]) {
    await expect(read(target)).rejects.toThrow(/endpoint/i);
  }
  state.writable = false;
  await expect(write(url)).rejects.toThrow(/workspace/i);
  state.active = false;
  await expect(read(url)).rejects.toThrow(/chat/i);
  expect(received).toEqual([url, url]);
});

test("member ERP reports denied operations and invalidates a rejected login without retrying a write", async () => {
  const { scope, server, state, respond } = await memberErp();
  const attempts: string[] = [];
  respond(async req => {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await req.json() as { id: number; method: string; params: { name: string } };
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "erp", version: "1" },
    } });
    if (method !== "tools/call") return new Response(null, { status: 202 });
    attempts.push(params.name);
    if (params.name === "write") {
      if (req.headers.get("authorization") !== "Bearer renewed") return new Response("sensitive", { status: 401 });
      const text = JSON.stringify({ status: 201, body: { success: true, data: change.body } });
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
    }
    const text = JSON.stringify({ status: 403, body: { error: "sensitive" } });
    return Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
  });
  const connection = new McpConnection(server.name, server.config!, {
    tokenDir: join(scope.runtime.rootHome, "mcp-tokens"), fetch: server.writeFetch!(scope.checkWrite),
  });
  cleanups.push(() => connection.close());
  await connection.connect();
  await expect(connection.callTool("read", { path: "/accounts" })).rejects.toThrow(/reconnect/i);
  expect(state.token).toBe("member");
  const write = () => deliverErpWrite(scope, DEFAULT_ERP_API_URL, change, () => connection.callTool("write", change));
  const result = await write();
  expect(result).toEqual({ error: expect.stringMatching(/reconnect/i) });
  expect(JSON.stringify(result)).not.toContain("sensitive");
  expect(state.token).toBe("");
  expect(attempts).toEqual(["read", "write"]);
  scope.eventId = "next";
  state.token = "renewed";
  expect(await write()).toContain('"status":201');
  expect(await write()).toHaveProperty("error");
  expect(attempts).toEqual(["read", "write", "write"]);
});

test("member ERP records distinct context edits once and keeps an uncertain save on hold across events", async () => {
  const { scope } = await memberErp();
  const id = crypto.randomUUID();
  const writes: string[] = [];
  const save = (append: string) => deliverErpWrite(scope, DEFAULT_ERP_API_URL, { id, append }, async () => {
    writes.push(append);
    return JSON.stringify({ id, saved: append !== "uncertain", revision: writes.length });
  }, "edit_context");
  expect(await save("intro")).toContain('"revision":1');
  expect(await save("intro")).toHaveProperty("error");
  expect(await save("notes")).toContain('"revision":2');
  expect(await save("uncertain")).toHaveProperty("error");
  scope.eventId = "next";
  expect(await save("uncertain")).toHaveProperty("error");
  expect(await save("intro")).toContain('"revision":4');
  expect(writes).toEqual(["intro", "notes", "uncertain", "intro"]);
});
