import { join } from "node:path";
import { z } from "zod";
import { loadEnv, type McpServerConfig } from "../config/index.ts";
import { defineTool, type ToolRegistry } from "../tools/registry.ts";
import { McpConnection, type McpToolInfo, transportKind } from "./client.ts";
import { McpTokenStore, refreshIfNeeded } from "./oauth.ts";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export type McpServerState = "disabled" | "connecting" | "connected" | "needs_auth" | "error" | "stopped";

export type McpServerStatus = {
  name: string;
  transport: "stdio" | "http" | "invalid";
  enabled: boolean;
  state: McpServerState;
  error: string | null;
  authorization_url: string | null;
  tools: number;
  server: { name: string; version: string } | null;
};

/** A module owns this server name even when switched off (no config). Never persist its transport. */
export type ModuleMcpServer = {
  name: string; config?: McpServerConfig; fetch?: FetchLike; key?: string;
  /** Bind a final access check and disable auth retries on non-idempotent work calls. */
  writeFetch?: (check: () => Promise<void>) => FetchLike;
};

type ServerEntry = {
  fetch?: FetchLike;
  config: McpServerConfig;
  state: McpServerState;
  error: string | null;
  connection: McpConnection | null;
  tools: McpToolInfo[];
};

/** `whim-erp` → `whim_erp`: registry names keep to letters, digits and `_`. */
function cleanName(s: string): string {
  return s.replaceAll(/[^A-Za-z0-9_]/g, "_");
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${cleanName(server)}__${cleanName(tool)}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function toolAllowed(cfg: McpServerConfig, tool: string): boolean {
  if (cfg.tools && cfg.tools.length > 0 && !cfg.tools.includes(tool)) return false;
  return !cfg.disabled_tools?.includes(tool);
}

/**
 * Connects the MCP servers from config `mcp_servers`, registers their tools into the
 * ToolRegistry (deferred by default, named mcp__<server>__<tool>), and serves the Portal's
 * status / list / test / enable / disable / tools actions.
 */
export class McpManager {
  readonly #registry: ToolRegistry;
  readonly #rootHome: string;
  readonly #onSaveEnabled: ((name: string, enabled: boolean) => Promise<void> | void) | undefined;
  readonly #env: Record<string, string | undefined> | undefined;
  readonly #fetch: FetchLike | undefined;
  readonly #managed = new Map<string, string>();
  readonly #servers = new Map<string, ServerEntry>();
  readonly #refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: {
    registry: ToolRegistry;
    rootHome: string;
    servers?: Record<string, McpServerConfig>;
    modules?: ModuleMcpServer[];
    onSaveEnabled?: (name: string, enabled: boolean) => Promise<void> | void;
    env?: Record<string, string | undefined>;
    fetch?: FetchLike;
  }) {
    this.#registry = options.registry;
    this.#rootHome = options.rootHome;
    this.#onSaveEnabled = options.onSaveEnabled;
    this.#env = options.env;
    this.#fetch = options.fetch;
    for (const [name, config] of Object.entries(options.servers ?? {})) {
      this.#servers.set(name, { config, state: config.enabled === false ? "disabled" : "stopped", error: null, connection: null, tools: [] });
    }
    this.useModules(options.modules ?? [], options.servers, false);
  }

  managed(name: string): boolean {
    return this.#managed.has(name);
  }

  /** Replace only changed module connections. Removing a module gives its original server back. */
  useModules(modules: ModuleMcpServer[], servers: Record<string, McpServerConfig> | undefined, connect: boolean) {
    const next = new Map(modules.map((m) => [m.name, m]));
    const starts = [];
    for (const name of new Set([...this.#managed.keys(), ...next.keys()])) {
      const module = next.get(name);
      const key = module && JSON.stringify([module.key, module.config]);
      if (this.#managed.get(name) === key) continue;
      if (key) this.#managed.set(name, key);
      else this.#managed.delete(name);
      const old = this.#servers.get(name);
      if (old) {
        clearTimeout(this.#refreshTimers.get(name));
        this.#refreshTimers.delete(name);
        void this.#disconnect(name, old);
        this.#servers.delete(name);
      }
      const config = module ? module.config : servers?.[name];
      if (!config) continue;
      this.#servers.set(name, { config, fetch: module?.fetch, state: config.enabled === false ? "disabled" : "stopped", error: null, connection: null, tools: [] });
      if (connect && config.enabled !== false) starts.push(this.start(name));
    }
    return starts;
  }

  get #tokenDir(): string {
    return join(this.#rootHome, "mcp-tokens");
  }

  /** Read on every connect, so a token rewritten in the root .env works without a restart. */
  #currentEnv(): Record<string, string | undefined> {
    return { ...(this.#env ?? process.env), ...loadEnv(this.#rootHome) };
  }

  #entry(name: string): ServerEntry {
    const entry = this.#servers.get(name);
    if (!entry) throw new Error(`No MCP server named "${name}"`);
    return entry;
  }

  async startAll(): Promise<McpServerStatus[]> {
    await Promise.allSettled([...this.#servers.entries()].filter(([, e]) => e.config.enabled !== false).map(([name]) => this.start(name)));
    return this.status();
  }

  async start(name: string): Promise<McpServerStatus> {
    const entry = this.#entry(name);
    await this.#disconnect(name, entry);
    entry.state = "connecting";
    entry.error = null;
    let connection: McpConnection | null = null;
    try {
      connection = new McpConnection(name, entry.config, { tokenDir: this.#tokenDir, env: this.#currentEnv(), fetch: entry.fetch ?? this.#fetch });
      await connection.connect();
      entry.tools = await connection.listTools();
      if (this.#servers.get(name) !== entry) {
        await connection.close();
        return this.#statusOf(name, entry, null);
      }
      entry.connection = connection;
      entry.state = "connected";
      this.#register(name, entry);
    } catch (err) {
      await connection?.close().catch(() => undefined);
      entry.connection = null;
      entry.tools = [];
      entry.error = errorText(err);
      entry.state = connection?.authorizationUrl ? "needs_auth" : "error";
      if (connection?.authorizationUrl) entry.error = `Sign-in needed: ${connection.authorizationUrl}`;
    }
    if (!entry.fetch && this.#servers.get(name) === entry) this.#keepSignedIn(name);
    return this.#statusOf(name, entry, connection?.authorizationUrl ?? null);
  }

  /**
   * Refreshes a server's OAuth tokens when they come due, even while nothing calls it. Some
   * servers (the ERP) only renew a session that is still alive, so a refresh that waits for the
   * next tool call after an idle hour finds the session gone and needs a new browser sign-in.
   */
  #keepSignedIn(name: string): void {
    clearTimeout(this.#refreshTimers.get(name));
    this.#refreshTimers.delete(name);
    if (!this.#servers.has(name) || this.#servers.get(name)?.fetch) return;
    const store = new McpTokenStore(this.#tokenDir, name);
    const tokens = store.tokens();
    if (!tokens?.refresh_token || tokens.expires_at === undefined) return;
    const dueMs = Math.max(0, (tokens.expires_at - 60) * 1000 - Date.now());
    const timer = setTimeout(() => {
      this.#refreshTimers.delete(name);
      refreshIfNeeded(store, this.#fetch).then(
        () => this.#keepSignedIn(name),
        () => undefined,
      );
    }, dueMs);
    timer.unref?.();
    this.#refreshTimers.set(name, timer);
  }

  async stop(name: string): Promise<McpServerStatus> {
    const entry = this.#entry(name);
    clearTimeout(this.#refreshTimers.get(name));
    this.#refreshTimers.delete(name);
    await this.#disconnect(name, entry);
    entry.state = entry.config.enabled === false ? "disabled" : "stopped";
    return this.#statusOf(name, entry, null);
  }

  async #disconnect(name: string, entry: ServerEntry): Promise<void> {
    this.#registry.unregisterSource(`mcp:${name}`);
    const conn = entry.connection;
    entry.connection = null;
    entry.tools = [];
    await conn?.close().catch(() => undefined);
  }

  #register(name: string, entry: ServerEntry): void {
    this.#registry.unregisterSource(`mcp:${name}`);
    for (const tool of entry.tools) {
      if (!toolAllowed(entry.config, tool.name)) continue;
      this.#registry.register(
        defineTool({
          name: mcpToolName(name, tool.name),
          description: tool.description || `${tool.name} from MCP server ${name}`,
          parameters: z.record(z.string(), z.unknown()),
          jsonSchema: tool.inputSchema,
          deferred: entry.config.deferred ?? true,
          source: `mcp:${name}`,
          execute: async (args, ctx) => {
            if (this.#servers.get(name) !== entry) return { error: "MCP connection changed" };
            let live = entry.connection;
            if (!live?.connected || live.headersChanged(this.#currentEnv())) {
              // The server went away (crash, idle close) or its .env token changed: reconnect once before failing the call.
              const restarted = await this.start(name);
              live = entry.connection;
              if (restarted.state !== "connected" || !live) return { error: `MCP server "${name}" is ${restarted.state}: ${restarted.error ?? ""}` };
            }
            return live.callTool(tool.name, args, ctx.signal);
          },
        }),
      );
    }
  }

  #statusOf(name: string, entry: ServerEntry, authUrl: string | null): McpServerStatus {
    let transport: McpServerStatus["transport"] = "invalid";
    try {
      transport = transportKind(entry.config);
    } catch {
      // Reported through `error` once a start is attempted.
    }
    return {
      name,
      transport,
      enabled: entry.config.enabled !== false,
      state: entry.state,
      error: entry.error,
      authorization_url: authUrl ?? entry.connection?.authorizationUrl ?? null,
      tools: entry.tools.filter((t) => toolAllowed(entry.config, t.name)).length,
      server: entry.connection?.serverInfo ?? null,
    };
  }

  status(): McpServerStatus[] {
    return [...this.#servers.entries()].map(([name, e]) => this.#statusOf(name, e, null));
  }

  /** Omit environment and headers. Commands, arguments and URLs are returned without redaction. */
  list(): Array<{ name: string; transport: string; enabled: boolean; command?: string; args?: string[]; url?: string; deferred: boolean }> {
    return [...this.#servers.entries()].map(([name, e]) => {
      const row: { name: string; transport: string; enabled: boolean; command?: string; args?: string[]; url?: string; deferred: boolean } = {
        name,
        transport: e.config.url ? "http" : e.config.command ? "stdio" : "invalid",
        enabled: e.config.enabled !== false,
        deferred: e.config.deferred ?? true,
      };
      if (e.config.command) Object.assign(row, { command: e.config.command, args: e.config.args ?? [] });
      if (e.config.url) row.url = e.config.url;
      return row;
    });
  }

  /** Connects a throwaway client, lists the tools and disconnects; the live connection is untouched. */
  async test(name: string): Promise<{ ok: boolean; tools: string[]; error: string | null; elapsed_ms: number }> {
    const entry = this.#entry(name);
    const started = Date.now();
    const conn = new McpConnection(name, entry.config, { tokenDir: this.#tokenDir, env: this.#currentEnv(), fetch: entry.fetch ?? this.#fetch });
    try {
      await conn.connect();
      const tools = await conn.listTools();
      return { ok: true, tools: tools.map((t) => t.name), error: null, elapsed_ms: Date.now() - started };
    } catch (err) {
      return { ok: false, tools: [], error: errorText(err), elapsed_ms: Date.now() - started };
    } finally {
      await conn.close().catch(() => undefined);
    }
  }

  tools(name: string): Array<McpToolInfo & { registered_as: string; enabled: boolean }> {
    const entry = this.#entry(name);
    return entry.tools.map((t) => Object.assign({}, t, { registered_as: mcpToolName(name, t.name), enabled: toolAllowed(entry.config, t.name) }));
  }

  async enable(name: string): Promise<McpServerStatus> {
    const entry = this.#entry(name);
    entry.config = { ...entry.config, enabled: true };
    await this.#persistEnabled(name, true);
    return this.start(name);
  }

  async disable(name: string): Promise<McpServerStatus> {
    const entry = this.#entry(name);
    entry.config = { ...entry.config, enabled: false };
    await this.#persistEnabled(name, false);
    return this.stop(name);
  }

  async #persistEnabled(name: string, enabled: boolean): Promise<void> {
    await this.#onSaveEnabled?.(name, enabled);
  }

  async shutdown(): Promise<void> {
    for (const timer of this.#refreshTimers.values()) clearTimeout(timer);
    this.#refreshTimers.clear();
    const closing = [...this.#servers.entries()].map(([name, e]) => this.#disconnect(name, e));
    this.#servers.clear();
    await Promise.allSettled(closing);
  }
}
