import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpServerConfig } from "../config/index.ts";
import type { ContentPart } from "../providers/types.ts";
import { FileOAuthProvider, McpTokenStore, refreshIfNeeded } from "./oauth.ts";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export type McpToolInfo = { name: string; description: string; inputSchema: Record<string, unknown> };
export type McpTransportKind = "stdio" | "http";

/** Replaces `${NAME}` with values from `env` (unknown names become empty). */
export function interpolate(value: string, env: Record<string, string | undefined>): string {
  return value.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => env[name] ?? "");
}

function interpolateRecord(rec: Record<string, string> | undefined, env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(rec ?? {}).map(([k, v]) => [k, interpolate(v, env)]));
}

export function transportKind(cfg: McpServerConfig): McpTransportKind {
  if (cfg.url) return "http";
  if (cfg.command) return "stdio";
  throw new Error("An MCP server needs either `command` (stdio) or `url` (HTTP)");
}

function wantsOAuth(cfg: McpServerConfig, store: McpTokenStore): boolean {
  if (cfg.auth === "oauth") return true;
  if (typeof cfg.auth === "object" && cfg.auth.type === "oauth") return true;
  return cfg.auth === undefined && store.hasTokens();
}

type ToolContentBlock = { type: string; text?: string; data?: string; mimeType?: string; resource?: { uri?: string; text?: string } };

/** Converts an MCP tool result into what the registry returns to the model. */
export function convertToolResult(result: { content?: unknown; isError?: boolean; structuredContent?: unknown }): unknown {
  const blocks = (Array.isArray(result.content) ? result.content : []) as ToolContentBlock[];
  const parts: ContentPart[] = [];
  for (const b of blocks) {
    if (b.type === "text" && b.text !== undefined) parts.push({ type: "text", text: b.text });
    else if (b.type === "image" && b.data) parts.push({ type: "image", mimeType: b.mimeType ?? "image/png", base64: b.data });
    else if (b.type === "resource" && b.resource) parts.push({ type: "text", text: b.resource.text ?? `[resource ${b.resource.uri ?? ""}]` });
    else if (b.type === "resource_link") parts.push({ type: "text", text: `[resource link ${JSON.stringify(b)}]` });
  }
  const text = parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
  if (result.isError) return { error: text || "MCP tool reported an error" };
  if (parts.some((p) => p.type === "image")) return { content: parts };
  if (result.structuredContent !== undefined && !text) return result.structuredContent;
  return text;
}

/** One live connection to an MCP server over stdio or Streamable HTTP. */
export class McpConnection {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly kind: McpTransportKind;
  readonly tokens: McpTokenStore;
  readonly #env: Record<string, string | undefined>;
  readonly #fetch: FetchLike | undefined;
  #client: Client | null = null;
  #oauth: FileOAuthProvider | null = null;
  #stderr = "";
  #headers: Record<string, string> = {};

  constructor(name: string, config: McpServerConfig, options: { tokenDir: string; env?: Record<string, string | undefined>; fetch?: FetchLike }) {
    this.name = name;
    this.config = config;
    this.kind = transportKind(config);
    this.tokens = new McpTokenStore(options.tokenDir, name);
    this.#env = options.env ?? process.env;
    this.#fetch = options.fetch;
  }

  get connected(): boolean {
    return this.#client !== null;
  }

  /** Set when the server asked for an interactive OAuth login. */
  get authorizationUrl(): string | null {
    return this.#oauth?.pendingAuthorizationUrl?.toString() ?? null;
  }

  get stderrTail(): string {
    return this.#stderr.slice(-2000);
  }

  get serverInfo(): { name: string; version: string } | null {
    const v = this.#client?.getServerVersion();
    return v ? { name: v.name, version: v.version } : null;
  }

  async #transport(): Promise<Transport> {
    if (this.kind === "stdio") {
      const transport = new StdioClientTransport({
        command: interpolate(this.config.command!, this.#env),
        args: (this.config.args ?? []).map((a) => interpolate(a, this.#env)),
        env: { ...getDefaultEnvironment(), ...interpolateRecord(this.config.env, this.#env) },
        stderr: "pipe",
      });
      transport.stderr?.on("data", (chunk: Buffer) => {
        this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-10_000);
      });
      return transport;
    }
    const headers = interpolateRecord(this.config.headers, this.#env);
    this.#headers = headers;
    let authProvider: FileOAuthProvider | undefined;
    if (wantsOAuth(this.config, this.tokens)) {
      await refreshIfNeeded(this.tokens, this.#fetch);
      authProvider = new FileOAuthProvider(this.tokens);
      this.#oauth = authProvider;
    }
    return new StreamableHTTPClientTransport(new URL(interpolate(this.config.url!, this.#env)), {
      requestInit: { headers },
      authProvider,
      fetch: this.#fetch,
    });
  }

  async connect(): Promise<void> {
    if (this.#client) return;
    const client = new Client({ name: "nako-bun", version: "0.1.0" });
    const timeoutMs = (this.config.connect_timeout ?? 30) * 1000;
    const transport = await this.#transport();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.connect(transport, { timeout: timeoutMs }),
        new Promise((_r, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out connecting after ${timeoutMs / 1000}s`)), timeoutMs);
        }),
      ]);
    } catch (err) {
      await client.close().catch(() => undefined);
      const tail = this.kind === "stdio" && this.#stderr.trim() ? ` (stderr: ${this.#stderr.trim().slice(-500)})` : "";
      throw new Error(`${err instanceof Error ? err.message : String(err)}${tail}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
    // The SDK exposes close only as a callback property (it already owns transport.onclose).
    // oxlint-disable-next-line unicorn/prefer-add-event-listener
    client.onclose = () => {
      if (this.#client === client) this.#client = null;
    };
    this.#client = client;
  }

  /** True when `env` now fills this server's headers differently (a renewed token in .env). */
  headersChanged(env: Record<string, string | undefined>): boolean {
    const now = interpolateRecord(this.config.headers, env);
    return Object.keys({ ...now, ...this.#headers }).some((k) => now[k] !== this.#headers[k]);
  }

  async listTools(): Promise<McpToolInfo[]> {
    const client = this.#require();
    const out: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of page.tools) {
        out.push({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema as Record<string, unknown> });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const client = this.#require();
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: (this.config.timeout ?? 120) * 1000,
      signal,
    });
    return convertToolResult(result as { content?: unknown; isError?: boolean; structuredContent?: unknown });
  }

  #require(): Client {
    if (!this.#client) throw new Error(`MCP server "${this.name}" is not connected`);
    return this.#client;
  }

  async close(): Promise<void> {
    const client = this.#client;
    this.#client = null;
    await client?.close();
  }
}
