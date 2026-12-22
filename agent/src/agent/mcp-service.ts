/** MCP server configuration, lifecycle controls, tool filtering, and OAuth sign-in flows. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { AppConfig, McpServerConfig } from "../config/index.ts";
import type { McpManager, McpServerStatus } from "../mcp/manager.ts";
import { McpTokenStore } from "../mcp/oauth.ts";
import { McpSignIns } from "../mcp/signin.ts";
import type { CoreRuntime } from "./runtime.ts";
import type { AgentFacadeOptions, ContextAccess } from "./agent-context.ts";

const McpAddBodySchema = z.looseObject({
  name: z.string().min(1),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  auth: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  token: z.string().optional(),
});

function mapMcpStatus(state: string): "connected" | "connecting" | "failed" | "disabled" | "lazy" | "configured" | "installing" {
  switch (state) {
    case "connected":
      return "connected";
    case "connecting":
      return "connecting";
    case "disabled":
      return "disabled";
    case "error":
    case "needs_auth":
      return "failed";
    default:
      return "configured";
  }
}

function mcpAuthKind(rawCfg: McpServerConfig | undefined): "none" | "header" | "oauth" {
  if (rawCfg?.auth === "oauth" || (rawCfg?.auth && typeof rawCfg.auth === "object")) return "oauth";
  if (rawCfg?.headers && Object.keys(rawCfg.headers).length > 0) return "header";
  return "none";
}

function formatMcpServer(
  item: ReturnType<McpManager["list"]>[number],
  st: McpServerStatus | undefined,
  rawCfg: McpServerConfig | undefined,
  rootHome: string,
) {
  const auth = mcpAuthKind(rawCfg);
  const state = st?.state ?? (item.enabled ? "stopped" : "disabled");
  const hasOauthToken = auth === "oauth" && existsSync(join(rootHome, "mcp-tokens", `${item.name}.json`));
  return {
    name: item.name,
    url: item.url ?? "",
    command: item.command ?? "",
    args: item.args ?? [],
    env: Object.keys(rawCfg?.env ?? {}),
    auth,
    enabled: item.enabled,
    plugin: "",
    status: mapMcpStatus(state),
    error: st?.error ?? "",
    signed_in: auth !== "oauth" || st?.state === "connected" || hasOauthToken,
    picked: Boolean(rawCfg?.tools?.length || rawCfg?.disabled_tools?.length),
    codex: "",
    installing: false,
  };
}

export class McpService {
  readonly #runtime: CoreRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #access: ContextAccess;
  #signIns: McpSignIns | null = null;

  constructor(runtime: CoreRuntime, options: AgentFacadeOptions, access: ContextAccess) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
  }

  get #signInsMcp(): McpSignIns {
    this.#signIns ??= new McpSignIns(this.#options.fetch);
    return this.#signIns;
  }

  async mcpServers(): Promise<unknown> {
    const ctx = await this.#access.getContext();
    const statuses = new Map(ctx.mcp.status().map((s) => [s.name, s]));
    const servers = ctx.mcp
      .list()
      .filter((item) => !ctx.mcp.managed(item.name))
      .map((item) => formatMcpServer(item, statuses.get(item.name), ctx.config.mcp_servers?.[item.name], ctx.rootHome));
    return { servers, codex: false };
  }

  #checkOwner(config: AppConfig, name: string) {
    if (this.#options.moduleMcp?.(config).some((server) => server.name === name)) {
      throw new Error("Manage this server in Modules");
    }
  }

  async mcpAdd(body: unknown): Promise<{ name: string }> {
    const parsed = McpAddBodySchema.parse(body ?? {});
    const name = parsed.name.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new Error("MCP server names may only use letters, digits, dots, hyphens, and underscores");
    }
    if (!parsed.url && !parsed.command) throw new Error("Provide either a URL or a command for the MCP server");
    const entry: McpServerConfig = { enabled: true };
    if (parsed.url) entry.url = parsed.url.trim();
    if (parsed.command) entry.command = parsed.command.trim();
    if (parsed.args && parsed.args.length > 0) entry.args = parsed.args;
    if (parsed.env && Object.keys(parsed.env).length > 0) entry.env = parsed.env;
    if (parsed.auth) entry.auth = parsed.auth;
    if (parsed.token) entry.headers = { Authorization: `Bearer ${parsed.token}` };
    await this.#runtime.config.update((draft) => {
      this.#checkOwner(draft, name);
      draft.mcp_servers = { ...draft.mcp_servers, [name]: entry };
    });
    await this.#access.reloadContext();
    this.#runtime.emit("mcp_changed");
    return { name };
  }

  async mcpSetEnabled(name: string, enabled: boolean): Promise<void> {
    const ctx = await this.#access.getContext();
    this.#checkOwner(ctx.config, name);
    if (enabled) await ctx.mcp.enable(name);
    else await ctx.mcp.disable(name);
    this.#runtime.emit("mcp_changed");
  }

  async mcpRemove(name: string): Promise<void> {
    const ctx = await this.#access.getContext();
    this.#checkOwner(ctx.config, name);
    if (!ctx.config.mcp_servers?.[name]) throw new Error(`No MCP server named "${name}"`);
    await this.#runtime.config.update((draft) => {
      if (draft.mcp_servers) delete draft.mcp_servers[name];
    });
    await this.#access.reloadContext();
    this.#runtime.emit("mcp_changed");
  }

  async mcpTest(name: string): Promise<unknown> {
    const ctx = await this.#access.getContext();
    const res = await ctx.mcp.test(name);
    const disabled = new Set(ctx.config.mcp_servers?.[name]?.disabled_tools ?? []);
    return {
      ok: res.ok,
      error: res.error ?? "",
      tools: res.tools.map((toolName) => ({ name: toolName, description: "", on: !disabled.has(toolName) })),
    };
  }

  async mcpSetTools(name: string, tools: string[], on: string[]): Promise<void> {
    const ctx = await this.#access.getContext();
    this.#checkOwner(ctx.config, name);
    if (!ctx.config.mcp_servers?.[name]) throw new Error(`No MCP server named "${name}"`);
    const onSet = new Set(on);
    const disabled = tools.filter((t) => !onSet.has(t));
    await this.#runtime.config.update((draft) => {
      const server = draft.mcp_servers?.[name];
      if (!server) return;
      if (disabled.length > 0) server.disabled_tools = disabled;
      else delete server.disabled_tools;
    });
    await this.#access.reloadContext();
    this.#runtime.emit("mcp_changed");
  }

  async mcpStartSignin(name: string, redirectUri: string): Promise<unknown> {
    const ctx = await this.#access.getContext();
    this.#checkOwner(ctx.config, name);
    const cfg = ctx.config.mcp_servers?.[name];
    if (!cfg) throw new Error(`No MCP server named "${name}"`);
    if (!cfg.url) throw new Error("Servers run by a command sign in with keys, not a browser");
    const store = new McpTokenStore(join(ctx.rootHome, "mcp-tokens"), name);
    // `auth: {type: oauth, client_id_secret, client_secret_secret, scope, params}` reads a
    // pre-registered OAuth client from the vault, for servers without dynamic client registration (Google).
    const auth = typeof cfg.auth === "object" ? cfg.auth : null;
    if (auth && typeof auth.client_id_secret === "string") {
      const vault = this.#runtime.vault();
      const clientId = vault.get(auth.client_id_secret);
      const clientSecret = typeof auth.client_secret_secret === "string" ? vault.get(auth.client_secret_secret) : null;
      if (!clientId) throw new Error(`Vault has no ${auth.client_id_secret}`);
      return this.#signInsMcp.start(name, cfg.url, store, redirectUri, {
        client: { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) },
        scope: typeof auth.scope === "string" ? auth.scope : undefined,
        extraParams: (auth.params as Record<string, string> | undefined) ?? undefined,
      });
    }
    return this.#signInsMcp.start(name, cfg.url, store, redirectUri);
  }

  mcpSignin(flowId: string): unknown {
    return this.#signInsMcp.poll(flowId);
  }

  mcpCancelSignin(flowId: string): void {
    this.#signInsMcp.cancel(flowId);
  }

  async mcpOauthCallback(name: string, code: string | null, state: string | null, error: string | null, iss: string | null): Promise<string> {
    const { outcome, flow } = await this.#signInsMcp.callback(name, { code, state, error, iss });
    if (flow) {
      // The new tokens are on disk: reconnect so its tools come back without a restart.
      await (await this.#access.getContext()).mcp.start(flow.name).catch(() => undefined);
      this.#runtime.emit("mcp_changed");
    }
    return outcome;
  }
}
