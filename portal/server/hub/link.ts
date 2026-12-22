/**
 * The hub accepts a WebSocket RPC connection from the gateway worker or its router at `/gateway`.
 * While no agent is connected, calls fail with LinkConnectionError except reads served from `offline`.
 */
import type { Server, ServerWebSocket } from "bun";
import { timingSafeEqual } from "node:crypto";
import { LinkConnectionError, Peer, ValueError, type ErrorKind } from "../../protocol/portal-peer.ts";
import { HUB_EVENT_CALLS, OFFLINE_READS, type OfflineReadMethod } from "../../protocol/rpc.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { json } from "../reply.ts";
import { AgentBuild } from "../contracts.ts";
import type { Hub, HubCall } from "./api.ts";

export { OFFLINE_READS } from "../../protocol/rpc.ts";
export const HUB_CALLS = HUB_EVENT_CALLS;
export const GATEWAY_PATH = "/gateway";
export const MAX_FRAME = 80 * 1024 * 1024;
export const CALL_TIMEOUT_MS = 180_000;
export const IDLE_TIMEOUT_S = 30;

type Fn = (...args: unknown[]) => unknown;
export type Build = NonNullable<Hub["hermesBuild"]>;

export type LinkHub = Pick<Hub, "broadcast" | "turnStarted" | "turnFinished" | "outgoing" | "ask" | "tool" | "messageSteered" | "syncTurns" | "snoozeWoke" | "forget" | "secretsChanged" | "providersChanged" | "mcpChanged"> & {
  hermesBuild: Build | null;
  inboxes: Set<string> | null;
  connected: boolean;
};

const HUB_METHODS = {
  turn_started: "turnStarted",
  turn_finished: "turnFinished",
  outgoing: "outgoing",
  ask: "ask",
  tool: "tool",
  message_steered: "messageSteered",
  sync_turns: "syncTurns",
  snooze_woke: "snoozeWoke",
  chat_deleted: "forget",
  secrets_changed: "secretsChanged",
  providers_changed: "providersChanged",
  mcp_changed: "mcpChanged",
} as const satisfies Record<Exclude<HubCall, "sessions_changed">, keyof LinkHub>;

export type OfflineReader = Partial<Record<OfflineReadMethod, Fn>>;

export class LinkTimeoutError extends Error {
  override name = "TimeoutError";
}

function classifyError(error: unknown): ErrorKind {
  if (error instanceof ValueError || error instanceof BadRequestError) return "value";
  return error instanceof LinkConnectionError ? "connection" : "other";
}

function normalizePosixPath(raw: string) {
  const root = raw.startsWith("//") && !raw.startsWith("///") ? "//" : raw.startsWith("/") ? "/" : "";
  return root + raw.split("/").filter((part) => part && part !== ".").join("/") || root || ".";
}

export function localTokenOk(request: Request, token: string) {
  const got = Buffer.from(request.headers.get("Authorization") ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
export const badToken = () => json({ error: "bad token" }, 401);

export function handshakeRefusal(request: Request): Response | null {
  const text = (body: string) => new Response(body, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const upgrade = request.headers.get("Upgrade");
  if ((upgrade ?? "").trim().toLowerCase() !== "websocket") return text("Missing WebSocket Upgrade header");
  const connection = request.headers.get("Connection");
  if (!(connection ?? "").split(",").some((token) => token.trim().toLowerCase() === "upgrade")) return text("Missing Connection: Upgrade header");
  const version = request.headers.get("Sec-WebSocket-Version") ?? "";
  if (!["13", "8", "7"].includes(version)) return text(`Unsupported WebSocket version: ${version}`);
  const key = request.headers.get("Sec-WebSocket-Key");
  const bytes = key ? Buffer.from(key, "base64") : null;
  if (!key || bytes?.length !== 16) return text("Invalid Sec-WebSocket-Key");
  return null;
}

export type GatewaySocket = {
  kind: "gateway";
  params: URLSearchParams;
  peer?: Peer;
  held?: string[];
  closed: Promise<void>;
  markClosed: () => void;
};

type Entry = { ws: ServerWebSocket<GatewaySocket>; peer: Peer };

export type GatewayLinkOptions = {
  defaultHome?: string | null;
  onChange?: ((connected: boolean) => Promise<void> | void) | null;
  callTimeoutMs?: number;
  maxFrame?: number;
  newId?: () => string;
  timedOut?: (method: string) => Error;
};

export class GatewayLink {
  readonly defaultHome: string | null;
  onChange: GatewayLinkOptions["onChange"];
  offline: OfflineReader | null = null;
  hub: LinkHub | null = null;
  #current: Entry | null = null;
  #build: Build | null = null;
  #home: string | null = null;
  readonly #callTimeoutMs: number;
  readonly #maxFrame: number;
  readonly #newId: (() => string) | undefined;
  readonly #timedOut: (method: string) => Error;

  constructor(options: GatewayLinkOptions = {}) {
    this.defaultHome = options.defaultHome ?? null;
    this.onChange = options.onChange ?? null;
    this.#callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.#maxFrame = options.maxFrame ?? MAX_FRAME;
    this.#newId = options.newId;
    this.#timedOut = options.timedOut ?? (() => new LinkTimeoutError(""));
  }

  get activeHome(): string | null {
    return this.#home ?? this.defaultHome;
  }

  get build(): Build | null {
    return this.#build;
  }

  serve(hub: LinkHub & { backend?: unknown }) {
    this.hub = hub;
    hub.backend = (method: string, ...args: unknown[]) =>
      method === "inbound" ? this.inbound(...(args as Parameters<GatewayLink["inbound"]>)) : this.call(method, ...args);
    hub.connected = false;
    return this;
  }

  get connected() {
    return this.#current !== null;
  }

  async #notifyChange(connected: boolean) {
    const hub = this.#hub();
    hub.hermesBuild = connected ? this.#build : null;
    if (connected) hub.inboxes = null;
    if (this.onChange) {
      try {
        await this.onChange(connected);
      } catch (error) {
        console.error(`portal: handling the gateway ${connected ? "connecting" : "leaving"} failed`, error);
      }
    }
    if (connected) await hub.broadcast({ kind: "sessions.changed" });
  }

  #hub(): LinkHub {
    if (!this.hub) throw new Error("GatewayLink.serve(hub) first");
    return this.hub;
  }

  handle(request: Request, server: Server<GatewaySocket>): Response | undefined {
    const params = new URL(request.url).searchParams;
    const refused = handshakeRefusal(request);
    if (refused) return refused;
    let markClosed = () => {};
    const closed = new Promise<void>((resolve) => (markClosed = resolve));
    const data: GatewaySocket = { kind: "gateway", params, closed, markClosed };
    if (server.upgrade(request, { data })) return undefined;
    return new Response("Handshake error", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  readonly websocket = {
    maxPayloadLength: Math.max(MAX_FRAME, 128 * 1024 * 1024),
    idleTimeout: IDLE_TIMEOUT_S,
    open: (ws: ServerWebSocket<GatewaySocket>) => void this.#open(ws),
    message: (ws: ServerWebSocket<GatewaySocket>, message: string | Buffer) => this.#message(ws, message),
    close: (ws: ServerWebSocket<GatewaySocket>) => void this.#close(ws),
  };

  async #open(ws: ServerWebSocket<GatewaySocket>) {
    const { params } = ws.data;
    ws.data.held = [];
    let entry: Entry;
    const releaseQueued = async (version: unknown) => {
      if (this.#current !== entry || !this.#build) return null;
      if (typeof version === "string" && version) {
        this.#build.queued = version;
      } else if (isRecord(version) && Array.isArray(version.retiring)) {
        if (!Object.hasOwn(version, "version") || !Object.hasOwn(version, "build")) throw new BadRequestError("missing version or build");
        Object.assign(this.#build, AgentBuild.parse(version));
        delete this.#build.queued;
      } else {
        return null;
      }
      this.#hub().hermesBuild = this.#build;
      await this.#hub().broadcast({ kind: "agent.build", hermes: this.#build });
      return null;
    };
    const peer = new Peer((frame) => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("closed");
      ws.send(frame);
    }, { ...this.#methods(), release_queued: releaseQueued }, this.#callTimeoutMs, {
      errorKind: classifyError,
      newId: this.#newId,
      timedOut: this.#timedOut,
      onBroken: () => ws.terminate(),
    });
    entry = { ws, peer };
    ws.data.peer = peer;
    const old = this.#current;
    this.#current = entry;
    const version = params.get("hermes_version"), build = params.get("hermes_build");
    this.#build = version && build ? { version, build } : null;
    const home = (params.get("home") ?? "").trim();
    if (home) this.#home = normalizePosixPath(home);
    if (old) {
      old.ws.close(1000);
      await Promise.race([old.ws.data.closed, Bun.sleep(10_000)]);
    }
    console.info("portal: agent connected");
    void this.#notifyChange(true);
    const held = ws.data.held;
    ws.data.held = undefined;
    for (const text of held) peer.receive(text);
  }

  #message(ws: ServerWebSocket<GatewaySocket>, message: string | Buffer) {
    if (Buffer.byteLength(message) >= this.#maxFrame) {
      ws.close(1009);
      return;
    }
    if (typeof message !== "string") return;
    if (ws.data.held) ws.data.held.push(message);
    else ws.data.peer?.receive(message);
  }

  async #close(ws: ServerWebSocket<GatewaySocket>) {
    const { peer } = ws.data;
    ws.data.markClosed();
    peer?.close();
    if (!this.#current || this.#current.ws !== ws) return;
    this.#current = null;
    this.#build = null;
    console.info("portal: agent went away");
    await this.#notifyChange(false);
  }

  #methods(): Record<string, Fn> {
    const hub = this.#hub();
    const methods: Record<string, Fn> = {};
    for (const [name, method] of Object.entries(HUB_METHODS)) methods[name] = (...args) => (hub[method] as Fn)(...args);
    methods.sessions_changed = () => hub.broadcast({ kind: "sessions.changed" });
    return methods;
  }

  async call(method: string, ...args: unknown[]): Promise<unknown> {
    const entry = this.#current;
    if (!entry) {
      const read = this.offline && (OFFLINE_READS as readonly string[]).includes(method) ? this.offline[method as (typeof OFFLINE_READS)[number]] : undefined;
      if (read) return read(...args);
      throw new LinkConnectionError("Nako is offline");
    }
    try {
      return await entry.peer.call(method, ...args);
    } catch (error) {
      if (error instanceof ValueError) throw new BadRequestError(error.message);
      throw error;
    }
  }

  inbound(chat: unknown, text: unknown, files: Array<Record<string, unknown>>, clientId: unknown = null, sender: unknown = null) {
    const encoded = files.map((file) => ({
      ...file,
      data: Buffer.from(file.data as Uint8Array).toString("base64"),
    }));
    if (sender !== null) return this.call("inbound", chat, text, encoded, clientId, sender);
    if (clientId !== null) return this.call("inbound", chat, text, encoded, clientId);
    return this.call("inbound", chat, text, encoded);
  }
}
