/**
 * The gateway worker answers backend calls and sends thread events over one WebSocket.
 * It connects to the Portal hub at `/gateway` directly or through the stable router.
 * Both hops use the RPC protocol in `portal/protocol/portal-peer.ts`.
 */
import { readThreadPage, readThreadStatus } from "../../../../agent/src/transcript/thread-page.ts";
export { projectThread } from "../../../../agent/src/transcript/thread-page.ts";
import { randomUUID } from "node:crypto";
import { GOOGLE_CHAT, workRevision } from "../../../../agent/src/db/work.ts";
import { googleGrant } from "../../../../agent/src/providers/work.ts";
import { activeMemberHome, memberProviders, removeMemberAccount, removeMemberKey, setMemberKey } from "../../../../agent/src/providers/member.ts";
import { BadRequestError } from "../../../../agent/src/errors.ts";
import { readBuildInfo } from "../../../../agent/src/build-info.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { SessionRow } from "../../../../agent/src/db/schemas.ts";
import { UNTITLED } from "../../../../agent/src/db/sessions.ts";
import type { MessageSender } from "../../../../agent/src/db/sessions.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, prepareTeamUploads } from "../../../../agent/src/agent/team-uploads.ts";
import { PasskeyStore } from "../auth/passkeys-store.ts";
import { portalTeamWorkspace } from "../delegation/policy.ts";
import { SkydiveCommand } from "../desktops/request.ts";
import { machineControl, type Display } from "../machine-dive.ts";
import { machineChat, type Machines } from "../machines.ts";
import { activeMember, memberChat } from "../policy.ts";
import { assertTrustedOrigin } from "../task-origin.ts";
import type { GatewayState } from "../handover.ts";
import { portalGoogle } from "../runtime.ts";
import type { ActiveTurnSnapshot, InboundMessage, InboundFile, NakoRuntime, RuntimeEvent, TurnSink } from "../runtime.ts";
import type { DesktopStatus } from "../desktops/manager.ts";
import { DocNotFoundError, listCachedDocs, readCachedDocContent, resolveCachedDocAsset, searchCachedDocs } from "../../../../agent/src/docs-view.ts";
import { startTally } from "../../../../agent/src/trace.ts";
import { groupBy, phasesOf, timedTurns, turnSteps } from "../../../../agent/src/trace-report.ts";

import { LinkConnectionError, Peer, ValueError } from "../../../protocol/portal-peer.ts";
import { requestMethods } from "../delegation/requests.ts";
import type { ModuleHost } from "../modules/host.ts";
export { CALL_TIMEOUT_MS, LinkConnectionError, Peer, ValueError } from "../../../protocol/portal-peer.ts";
import { MEMBER_COMMAND, TEAM_SKILL, type BackendMethod, type HubCall, type HubCallArgs } from "../../../protocol/rpc.ts";
export { BACKEND_ASYNC, BACKEND_SYNC, HUB_CALLS, type BackendMethod, type HubCall } from "../../../protocol/rpc.ts";
export const HOME_CHANNEL = "inbox";
export const NEW_THREAD = "new";
export const CHANNELS: Record<string, string> = { inbox: "Notifications" };

/** A filter value from the portal: a non-empty string, else none. */
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
/** A filter that takes one value or several: the non-empty strings given. */
const strs = (v: unknown) => (Array.isArray(v) ? v : [v]).map(str).filter((x): x is string => x !== null);

/** Turns sent per page of timings. */
const TIMINGS_PAGE = 50;

type Method = (...args: never[]) => unknown;

/** Bun's client takes headers; the DOM lib's constructor type doesn't know that. */
export const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

export type PortalLinkOptions = {
  /** Portal data directory containing `local-url` and `local-token`. */
  portalDir?: string;
  /** The loopback base URL (`http://127.0.0.1:<port+1>`); read from `<portalDir>/local-url` by default. */
  localUrl?: string;
  token?: string;
  /** The server's code; read from `<portalDir>/server.json`, else "auto". */
  code?: string;
  version?: string;
  build?: string;
  gatewayState?: () => GatewayState;
  activeTurns?: () => ActiveTurnSnapshot[] | Promise<ActiveTurnSnapshot[]>;
  handoff?: () => Promise<GatewayState>;
  modules?: ModuleHost;
  retryMs?: number;
  maxRetryMs?: number;
  callTimeoutMs?: number;
};

export type PortalFile = { filename: string; content_type?: string; data: string };

function ownerSession(row: SessionRow | null): row is SessionRow {
  return row?.account_id === "default" && row.user_id !== "member";
}

// The hub keys live events by chat, not session (a handoff changes the session).
// Namespace member streams so a duplicate chat id can never redirect their text.
function streamKey(chat: string, accountId: string) {
  return accountId === "default" ? chat : `\0${accountId}:${chat}`;
}

function memberThread(row: SessionRow) {
  return row.source === "portal" && !!row.account_id && row.account_id !== "default" && row.user_id === "member" && !!row.chat_id
    && row.chat_id !== HOME_CHANNEL && !row.hidden && row.ended_at === null;
}

function readTrimmed(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").trim() || null : null;
}

function readServerCode(portalDir: string): string | null {
  const path = join(portalDir, "server.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = z.object({ code: z.string() }).safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data.code : null;
  } catch {
    return null;
  }
}

export function portalTarget(portalDir: string, home: string, booted: { version: string; build: string }, options: PortalLinkOptions = {}) {
  const base = options.localUrl ?? readTrimmed(join(portalDir, "local-url"));
  const token = options.token ?? readTrimmed(join(portalDir, "local-token"));
  if (!base || !token) return null;
  const url = new URL("/gateway", base.replace(/^http/, "ws"));
  url.searchParams.set("code", options.code ?? readServerCode(portalDir) ?? "auto");
  url.searchParams.set("backend", "bun");
  url.searchParams.set("home", home);
  url.searchParams.set("hermes_version", options.version ?? booted.version);
  url.searchParams.set("hermes_build", options.build ?? booted.build);
  return { url: url.toString(), token };
}

/** Turns a link error into a refusal the portal shows as-is. */
async function refusing<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ValueError) throw error;
    throw new ValueError(error instanceof Error ? error.message : String(error));
  }
}

/** A query value the portal passed through, or null when it was missing or blank. */
function queryValue(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

const ModuleChangeSchema = z.object({ enabled: z.boolean().optional(), settings: z.record(z.string(), z.unknown()).optional() });

function unsupported(what: string): () => never {
  return () => {
    throw new ValueError(`${what} isn't available in nako-bun yet`);
  };
}

const TEMPORARY_IDLE_S = 24 * 60 * 60;
const TEMPORARY_CHECK_MS = 10 * 60 * 1000;

/** Dials the portal server, answers its backend calls, and tells its hub what portal threads do. */
export class PortalLink {
  readonly runtime: NakoRuntime;
  readonly #options: PortalLinkOptions;
  readonly #portalDir: string;
  #ws: WebSocket | null = null;
  #peer: Peer | null = null;
  #running = false;
  #attempt = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #snoozeTimer: ReturnType<typeof setTimeout> | null = null;
  #temporaryTimer: ReturnType<typeof setInterval> | null = null;
  #connectedWaiters: Array<() => void> = [];
  readonly #chatQueues = new Map<string, Promise<unknown>>();
  #unsubscribe: (() => void) | null = null;
  readonly #booted = readBuildInfo();
  #queued: string | null = null;
  #relay: { hub: (method: string, args: unknown[]) => Promise<unknown>; backend: (method: string, args: unknown[]) => Promise<unknown> } | null = null;

  get relay() {
    return this.#relay;
  }

  gatewayChanged(state: GatewayState): void {
    if (this.connected) this.tell("release_queued", state);
  }

  queueRelease(version: string | null): void {
    if (!version || version === (this.#options.version ?? this.#booted.version)) return;
    this.#queued = version;
    if (this.connected) this.tell("release_queued", version);
  }

  constructor(runtime: NakoRuntime, options: PortalLinkOptions = {}) {
    this.runtime = runtime;
    this.#options = options;
    this.#portalDir = options.portalDir ?? join(runtime.rootHome, "nako-portal");
  }

  get connected(): boolean {
    return this.#peer !== null;
  }

  /** Where this link dials, with the token it sends, or null while the portal isn't set up. */
  target(): { url: string; token: string } | null {
    return portalTarget(this.#portalDir, this.runtime.rootHome, this.#options.gatewayState?.() ?? this.#booted, this.#options);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.runtime.portalSink = chat => this.sinkFor(chat);
    this.runtime.memberReply = (account, chat, text) => this.tell("outgoing", streamKey(chat, account), randomUUID(), text);
    this.#unsubscribe = this.runtime.on((event: RuntimeEvent) => this.tell(event));
    this.#temporaryTimer = setInterval(() => void this.#deleteIdleTemporaryChats(), TEMPORARY_CHECK_MS);
    this.#dial();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.runtime.portalSink = undefined;
    this.runtime.memberReply = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    if (this.#temporaryTimer) clearInterval(this.#temporaryTimer);
    this.#temporaryTimer = null;
    if (this.#snoozeTimer) clearTimeout(this.#snoozeTimer);
    this.#snoozeTimer = null;
    const ws = this.#ws;
    this.#drop();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      const closed = new Promise<void>((done) => ws.addEventListener("close", () => done(), { once: true }));
      ws.close();
      await Promise.race([closed, Bun.sleep(1000)]);
    }
  }

  /**
   * Direct handover only. Forward incoming calls to the successor and use its hub connection
   * once this socket closes. Passing null restores direct dialing if the takeover fails.
   */
  relayTo(relay: PortalLink["relay"]): void {
    this.#relay = relay;
    this.#running = relay === null;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    if (relay && this.#snoozeTimer) {
      clearTimeout(this.#snoozeTimer);
      this.#snoozeTimer = null;
    }
    // Keep the old socket open until the hub accepts its replacement.
    if (!relay && !this.#ws) this.#dial();
  }

  /** Resolves once the link is up. */
  waitConnected(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return new Promise((done) => this.#connectedWaiters.push(done));
  }

  #dial(): void {
    if (!this.#running) return;
    const target = this.target();
    if (!target) {
      this.#retry();
      return;
    }
    let ws: WebSocket;
    try {
      ws = new BunWebSocket(target.url, { headers: { Authorization: `Bearer ${target.token}` } });
    } catch {
      this.#retry();
      return;
    }
    this.#ws = ws;
    ws.addEventListener("open", () => {
      if (this.#ws !== ws) return;
      this.#attempt = 0;
      const methods = this.methods();
      // Check the relay on each call: a direct handover can start while this peer is connected.
      const routed = Object.fromEntries(Object.entries(methods).map(([name, method]) =>
        [name, (...args: unknown[]) => this.#relay ? this.#relay.backend(name, args) : (method as (...a: unknown[]) => unknown)(...args)]));
      this.#peer = new Peer(
        (frame) => ws.send(frame),
        { ...routed, router_disconnected: () => this.runtime.machines.disconnect() },
        this.#options.callTimeoutMs,
      );
      if (this.#options.gatewayState) this.gatewayChanged(this.#options.gatewayState());
      if (this.#queued) this.tell("release_queued", this.#queued);
      void this.#syncActiveTurns();
      for (const waiter of this.#connectedWaiters.splice(0)) waiter();
      void this.#openHomeChannels();
      void this.#checkSnoozes();
      void this.#deleteIdleTemporaryChats();
    });
    ws.addEventListener("message", (event) => {
      if (this.#ws === ws && typeof event.data === "string") this.#peer?.receive(event.data);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#drop();
      this.#retry();
    });
    ws.addEventListener("error", () => {
      // A close event follows and schedules the retry.
    });
  }

  #drop(): void {
    this.runtime.machines.disconnect();
    if (this.#snoozeTimer) clearTimeout(this.#snoozeTimer);
    this.#snoozeTimer = null;
    this.#peer?.close();
    this.#peer = null;
    this.#ws = null;
  }

  async #checkSnoozes(): Promise<void> {
    if (this.#snoozeTimer) {
      clearTimeout(this.#snoozeTimer);
      this.#snoozeTimer = null;
    }
    if (!this.connected || this.#relay) return;
    try {
      const woken = await this.runtime.store.wakeDueSnoozes(Date.now() / 1000);
      if (woken.length) {
        const titles = await this.runtime.store.displayTitles(woken);
        for (const row of woken) {
          this.tell("snooze_woke", row.id, titles.get(row.id)!);
        }
      }
      const next = await this.runtime.store.nextSnoozeAt();
      if (next !== null && this.connected && !this.#relay) {
        const delayMs = Math.min(Math.max(Math.ceil((next - Date.now() / 1000) * 1000), 250), 30_000);
        this.#snoozeTimer = setTimeout(() => {
          this.#snoozeTimer = null;
          void this.#checkSnoozes();
        }, delayMs);
      }
    } catch (error) {
      console.warn("portal: checking snoozed threads failed:", error);
    }
  }

  async #deleteIdleTemporaryChats(): Promise<void> {
    if (!this.connected || this.#relay) return;
    try {
      const idle = await this.runtime.store.idleTemporaryChats(Date.now() / 1000 - TEMPORARY_IDLE_S);
      for (const chat of idle) {
        if (this.runtime.turns().some((turn) => turn.session === chat.id)) continue;
        this.tell("chat_deleted", await this.runtime.deleteChat(chat));
      }
    } catch (error) {
      console.warn("portal: deleting idle temporary chats failed:", error);
    }
  }

  #retry(): void {
    if (!this.#running || this.#retryTimer) return;
    const base = this.#options.retryMs ?? 1000;
    const delay = Math.min(base * 2 ** this.#attempt, this.#options.maxRetryMs ?? 30_000);
    this.#attempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#dial();
    }, delay);
  }

  async #activeTurns(): Promise<ActiveTurnSnapshot[]> {
    const turns = this.#options.activeTurns ? await this.#options.activeTurns() : this.runtime.activePortalTurns();
    const active: ActiveTurnSnapshot[] = [];
    for (const turn of turns) {
      const row = await this.runtime.store.getSession(turn.session);
      if (!row?.chat_id || row.source !== "portal") continue;
      if (!ownerSession(row) && !memberThread(row)) continue;
      active.push({ ...turn, chat: streamKey(row.chat_id, row.account_id) });
    }
    return active;
  }

  async #syncActiveTurns(): Promise<void> {
    try {
      const active = await this.#activeTurns();
      if (active.length) this.tell("sync_turns", active);
    } catch (error) {
      console.warn("portal: syncing active turns failed:", error);
    }
  }

  async #openHomeChannels(): Promise<void> {
    try {
      await this.runtime.ensureChat("portal", HOME_CHANNEL, { title: CHANNELS[HOME_CHANNEL] });
    } catch (error) {
      console.error("portal: couldn't open the Notifications thread", error);
    }
  }

  call(method: HubCall | "router_prepare" | "router_commit", ...args: unknown[]): Promise<unknown> {
    if (this.#relay && !this.#peer) return this.#relay.hub(method, args);
    const peer = this.#peer;
    if (!peer) return Promise.reject(new LinkConnectionError("the portal server isn't connected"));
    return peer.call(method, ...args);
  }

  /** Tells the hub something and moves on; nothing waits for the answer. */
  tell<M extends HubCall>(method: M, ...args: HubCallArgs[M]): void {
    this.call(method, ...args).catch((error: unknown) => {
      if (!(error instanceof LinkConnectionError)) console.warn(`portal: telling the hub ${method} failed:`, error);
    });
  }

  /** Hub calls about one chat, one after another, so a reply never lands before its turn starts. */
  #inOrder<M extends HubCall>(chat: string, method: M, ...args: HubCallArgs[M]): Promise<void> {
    const previous = this.#chatQueues.get(chat) ?? Promise.resolve();
    const sent = startTally("portal frame");
    const next = previous.then(() =>
      this.call(method, ...args).finally(sent).then(
        () => undefined,
        (error: unknown) => {
          if (!(error instanceof LinkConnectionError)) console.warn(`portal: hub ${method} failed:`, error);
        },
      ),
    );
    this.#chatQueues.set(chat, next);
    void next.finally(() => {
      if (this.#chatQueues.get(chat) === next) this.#chatQueues.delete(chat);
    });
    return next;
  }

  /** What a turn in a portal thread tells the hub. */
  sinkFor(chatId: string, accountId = "default"): TurnSink {
    const chat = streamKey(chatId, accountId);
    let messageId = randomUUID().replaceAll("-", "");
    return {
      started: () => this.#inOrder(chat, "turn_started", chat),
      text: (text) => void this.#inOrder(chat, "outgoing", chat, messageId, text),
      tool: (session, event) => {
        if (event.state === "done" || event.state === "failed") {
          messageId = randomUUID().replaceAll("-", "");
        }
        void this.#inOrder(chat, "tool", session.id, event.callId, event.name, event.context, event.state);
      },
      steered: (_session, event) => void this.#inOrder(chat, "message_steered", chat, event.id ?? "", event.rowId ?? null),
      ask: (_session, request) =>
        this.#inOrder(chat, "ask", chat, { id: request.id, method: request.method, params: request.params, private: request.private ?? {} }),
      finished: (_session, result) => this.#inOrder(chat, "turn_finished", chat, result.outcome),
    };
  }

  /** Posts into the owner's Portal outside a turn (cron, another platform). */
  async post(chat: string, text: string, options?: { displayOnly?: boolean }): Promise<string> {
    const target = chat || HOME_CHANNEL;
    let session: SessionRow | null;
    if (target === NEW_THREAD) {
      const chatId = randomUUID().replaceAll("-", "").slice(0, 16);
      const title = (text.trim().split("\n")[0] || "new thread").slice(0, 80);
      session = await this.runtime.ensureChat("portal", chatId, { title });
    } else if (target === HOME_CHANNEL) {
      session = await this.runtime.ensureChat("portal", target, { title: CHANNELS[target] });
    } else {
      const row = await this.runtime.store.getSession(target);
      if (row) {
        if (!ownerSession(row) || row.source !== "portal") throw new ValueError(`Portal thread not found: ${target}`);
        const live = await this.runtime.store.liveSession(row);
        if (!live || live.ended_at !== null) throw new ValueError(`Portal thread not found: ${target}`);
        session = live;
      } else {
        session = await this.runtime.findChat("portal", target);
      }
    }
    if (!ownerSession(session) || !session.chat_id || machineChat(session.chat_id)) throw new ValueError(`Portal thread not found: ${target}`);
    await this.runtime.store.appendMessage({ sessionId: session.id, role: "assistant", content: text, active: !options?.displayOnly });
    this.tell("outgoing", session.chat_id, randomUUID().replaceAll("-", ""), text);
    this.tell("sessions_changed");
    return session.chat_id;
  }

  async #portalSession(id: string): Promise<SessionRow | null> {
    const row = await this.runtime.store.getSession(id);
    return ownerSession(row) ? row : null;
  }

  async #livePortalSession(id: string): Promise<SessionRow | null> {
    const row = await this.#portalSession(id);
    const live = row && await this.runtime.store.liveSession(row);
    return ownerSession(live) ? live : null;
  }

  async #requireOwnerSession(id: string) {
    const session = await this.#livePortalSession(id);
    if (!session) throw new ValueError("No chat with that id");
    return session;
  }

  async #listRows(rows: readonly SessionRow[]): Promise<Record<string, unknown>[]> {
    const previews = await this.runtime.store.firstMessages(rows);
    return rows.map((r) => ({
      id: r.id,
      chat_id: r.chat_id,
      title: r.title || previews.get(r.id) || UNTITLED,
      preview: previews.get(r.id) ?? "",
      source: r.source,
      started_at: Math.max(r.started_at, r.woke_at ?? 0),
      last_active: r.last_activity_at ?? r.started_at,
      message_count: r.message_count,
      pinned: r.pinned !== 0,
      temporary: r.temporary !== 0,
      archived: r.archived !== 0,
      snoozed_until: r.snoozed_until ?? null,
    }));
  }

  async #startTurn(source: "portal" | "relay", chat: string, text: string, files: InboundFile[], id?: string, sender?: MessageSender, accountId = "default"): Promise<Record<string, unknown>> {
    const existing = await this.runtime.findChat("portal", chat, accountId);
    if (existing?.snoozed_until != null) {
      await this.runtime.store.setSnoozedUntil(existing.id, null);
      this.tell("sessions_changed");
      void this.#checkSnoozes();
    }
    const message: InboundMessage = { platform: "portal", chatId: chat, text, id, files, accountId, userId: accountId === "default" ? "owner" : "member", displayName: "you", sender };
    if (source === "portal" && accountId !== "default" && !sender && /^[a-f0-9]{32}$/.test(chat)) {
      message[portalGoogle] = await workRevision(this.runtime.store, accountId, "google").catch(() => null) ?? undefined;
    }
    if (source === "portal" && machineChat(chat) && (accountId === "default" ? sender?.type === "user" && sender.id === "owner" : !sender)) {
      this.runtime.machines.direct(message);
    }
    const { accepted, done } = await this.runtime.acceptInbound(message, this.sinkFor(chat, accountId));
    void done.catch((error: unknown) => console.error(`portal: the turn in ${chat} failed`, error));
    return {
      delivery: accepted.delivery,
      ...(accepted.sessionId ? { session: accepted.sessionId } : {}),
      id: accepted.id,
      timestamp: accepted.timestamp,
      ...(accepted.rowId !== undefined ? { row_id: accepted.rowId } : {}),
      ...(accepted.text !== undefined ? { text: accepted.text } : {}),
    };
  }

  #machineMethods() {
    const rt = this.runtime;
    return {
      machine_poll: (...args: Parameters<Machines["poll"]>) => rt.machines.poll(...args),
      machine_states: async (account: string) => {
        const localDive = !!await machineControl(rt, account);
        return rt.machines.states(account, localDive);
      },
      machine_stop: (account: string, id: string) => rt.machines.stop(account, id),
      machine_forget: (account: string, id: string) => rt.machines.stop(account, id, true),
      machine_release: (...args: Parameters<Machines["release"]>) => rt.machines.release(...args),
      machine_cancel: (account: string, id: string, lease: string) => rt.machines.cancelChat(account, id, lease),
      machine_dive: async (account: string, id: string, nonce: string, lease: string, display: Display, raw: unknown) => {
        const command = SkydiveCommand.parse(raw);
        if (command.kind !== "call" && command.kind !== "audio" && command.kind !== "direct" && command.kind !== "cancel_task") throw new ValueError("Invalid Dive command");
        return rt.machines.dive(account, id, nonce, lease, display, command, () => machineControl(rt, account));
      },
      machine_frame: async (account: string, id: string, lease: string, image: string, receipt?: boolean) => {
        if (!await machineControl(rt, account)) {
          rt.machines.release(account, id, lease);
          throw new ValueError("Dive unavailable");
        }
        return rt.machines.frame(account, id, lease, image, receipt ?? undefined);
      },
      machine_chat: async (accountId: string, id: string, nonce: string, lease: string, text: string) => {
        const body = text.trim();
        if (!body || MEMBER_COMMAND.test(body)) throw new ValueError("Send text only");
        const userId = accountId === "default" ? "owner" : "member";
        const sender = userId === "owner" ? { type: "user" as const, id: userId } : undefined;
        const row = await rt.machines.bind(accountId, id, nonce, lease, async chat => {
          await memberChat(rt, accountId, "portal", userId, chat);
          return rt.ensureChat("portal", chat, { accountId, userId, title: "Private desktop" });
        }, chat => {
          void this.#startTurn("portal", chat, "/stop", [], undefined, sender, accountId).catch(() => {});
        });
        await this.#startTurn("portal", row.chat_id!, body, [], undefined, sender, accountId);
        return { session: row.id };
      },
      machine_status: async (account: string, id: string, lease: string) => {
        const session = rt.machines.session(account, id, lease);
        const running = rt.turns().some(turn => turn.session === session);
        const last = running ? undefined : (await rt.store.getMessages(session)).at(-1);
        const pt = rt.machines.pointer(account, id);
        return {
          active: true,
          session,
          message: running ? "Nako is working…" : last?.role === "assistant" ? last.content : "Ready",
          cursor: pt ? { driver: "nako" as const, x: pt.x, y: pt.y, width: pt.width, height: pt.height } : undefined,
          activity: [{ label: "Private desktop", state: running ? "running" : "recent", session }],
        };
      },
    };
  }

  async relayBackend(method: BackendMethod, args: unknown[]) {
    if (typeof method !== "string" || method.startsWith("machine_")) throw new ValueError("Portal connection required");
    return (this.methods("relay")[method] as (...a: unknown[]) => unknown)(...args);
  }

  /** The backend the hub calls: every name in BACKEND_SYNC and BACKEND_ASYNC. */
  methods(source: "portal" | "relay" = "portal"): Record<BackendMethod, Method> {
    const rt = this.runtime;
    const store = rt.store;
    const db = store.db;

    const methods: Record<BackendMethod, Method> = {
      ...requestMethods(rt, this.#options.modules),
      ...this.#machineMethods(),
      agent_errors: async (before?: number, includeShell?: boolean) => store.agentErrors("default", before ?? null, includeShell ?? true),
      // Recent turns of one chat, or of all owner chats, each with where its time went.
      turn_timings: async (session?: string | null, before?: number | null) => {
        const page = await store.listTraces({ accountId: "default", sessionId: session || undefined, before: before ?? undefined, limit: TIMINGS_PAGE });
        const turns = timedTurns(page);
        const spans = groupBy(await store.traceSpans(turns.map((t) => t.id)), (s) => s.turn_id);
        const ids = [...new Set(turns.map((t) => t.session_id))];
        const titles = new Map((ids.length ? await db.selectFrom("sessions").select(["id", "title"]).where("id", "in", ids).execute() : []).map((r) => [r.id, r.title]));
        return {
          turns: turns.map((t) => ({ id: t.id, session: t.session_id, title: titles.get(t.session_id) ?? null, source: t.source, at: t.started_at, ms: t.duration_ms,
            model: t.model, rounds: t.rounds, outcome: t.outcome, phases: phasesOf(t, spans.get(t.id) ?? []) })),
          before: page.length === TIMINGS_PAGE ? page.at(-1)!.started_at : null,
        };
      },
      turn_timeline: async (id: number) => {
        const turn = await db.selectFrom("turn_traces").selectAll().where("id", "=", Number(id)).where("profile", "=", "default").executeTakeFirst();
        if (!turn) return null;
        const session = await this.#portalSession(turn.session_id);
        if (!session) return null;
        return { id: Number(turn.id), session: turn.session_id, title: session?.title ?? null, at: Number(turn.started_at), ms: Number(turn.duration_ms),
          model: turn.model, rounds: Number(turn.rounds), outcome: turn.outcome, error: turn.error, steps: turnSteps(await store.traceSpans([Number(turn.id)])) };
      },
      search_sessions: async (query: string) => store.searchPortalSessions(String(query ?? "")),
      sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", limit: 300 })),
      archived_sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", archived: true, limit: 300 })),
      snoozed_sessions: async () =>
        this.#listRows(await store.listSessions({ source: "portal", snoozed: true, limit: 300 })),
      thread_page: async (session: string, before: number | null, since: number | null) => {
        const row = await this.#portalSession(String(session));
        if (!row || row.source === "tool") return null;
        // A link to a thread that was handed off opens the chat where it continues.
        const live = await store.liveSession(row);
        if (!ownerSession(live)) return null;
        if (live.id !== row.id) return { ...(await readThreadPage(store, live, before, since)), moved_to: live.id };
        return readThreadPage(store, row, before, since);
      },
      thread_status: async (session: string, last: number, tools: number) => {
        const row = await this.#livePortalSession(String(session));
        return row && row.source !== "tool" && !row.temporary ? readThreadStatus(store, row, Math.min(50, Math.max(1, last)), Math.min(50, Math.max(0, tools))) : null;
      },
      chat_of: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row?.source === "portal" ? row.chat_id : null;
      },
      chats_of: async (sessions: unknown) => Object.fromEntries(await store.chatsOf(strs(sessions), { source: "portal" })),
      title_of: async (session: string) => {
        const row = await this.#livePortalSession(String(session));
        return row ? store.displayTitle(row) : null;
      },
      session_of: async (chat: string) => {
        if (chat.startsWith("\0")) {
          const split = chat.indexOf(":");
          const accountId = chat.slice(1, split);
          if (split < 2 || !activeMember(accountId, await store.getKv(`portal:role:${accountId}`))) return null;
          const row = await rt.findChat("portal", chat.slice(split + 1), accountId);
          return row && memberThread(row) ? row.id : null;
        }
        const row = await rt.findChat("portal", chat);
        return ownerSession(row) ? row.id : null;
      },
      sessions_of: async (chats: unknown) => Object.fromEntries(await store.liveSessionsOf(strs(chats), { source: "portal" })),
      set_title: async (session: string, title: string) => {
        const live = await this.#requireOwnerSession(String(session));
        await store.setTitle(live.id, String(title));
      },
      set_archived: async (session: string, archived: boolean) => {
        const live = await this.#requireOwnerSession(String(session));
        await store.setArchived(live.id, Boolean(archived));
        if (archived) rt.emitThread({ event: "session_archived", accountId: live.account_id, session: live.id });
      },
      delete_chat: async (session: string) => rt.deleteChat(await this.#requireOwnerSession(String(session))),
      // The hub checks these flags before notifying either an owner or a member.
      is_archived: async (session: string) => {
        const row = await store.liveSession(String(session));
        return row?.source === "portal" && row.archived !== 0;
      },
      set_pinned: async (session: string, pinned: boolean) => {
        const live = await this.#requireOwnerSession(String(session));
        await store.setPinned(live.id, Boolean(pinned));
      },
      set_snooze: async (session: string, until: number | null) => {
        const live = await this.#requireOwnerSession(String(session));
        await store.setSnoozedUntil(live.id, until === null || until === undefined ? null : Number(until));
        void this.#checkSnoozes();
      },
      is_snoozed: async (session: string) => {
        const row = await store.liveSession(String(session));
        return row?.source === "portal" && row.snoozed_until !== null && row.snoozed_until !== undefined;
      },
      set_yolo: async (chat: string) => {
        await store.setKv(`yolo:portal:default:${String(chat)}`, "1");
      },
      commands: () => rt.facade.commands(),
      processes: async (session: string) => rt.facade.processes?.((await this.#requireOwnerSession(session)).id) ?? [],
      process_log: async (session: string, procId: string, lines?: number) =>
        rt.facade.processLog?.((await this.#requireOwnerSession(session)).id, String(procId), Number(lines) || 200) ?? null,
      ...this.#settingsMethods(),
      restart_work: () => {
        const state = this.#options.gatewayState?.();
        return { instance: state?.instance ?? String(process.pid), rolling: Boolean(state), work: state?.retiring.flatMap(slot =>
          slot.threads.map(thread => ({ title: thread.title, tool: thread.tools.join(", "), status: "Finishing on " + slot.version }))) ?? [] };
      },
      gateway_handoff: () => {
        if (!this.#options.handoff) throw new ValueError("Gateway handoff is unavailable");
        return this.#options.handoff();
      },
      restart_thread: () => "Needs review",
      new_thread: async (chat: string, title?: string | null, cwd?: string | null, temporary?: boolean, ...extra: unknown[]) => {
        if (extra.length) throw new ValueError("Unexpected thread options");
        let directory: string | null = null;
        if (cwd) {
          directory = resolve(String(cwd).replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
          if (!existsSync(directory) || !statSync(directory).isDirectory()) {
            throw new ValueError("Working directory does not exist");
          }
        }
        const session = await rt.ensureChat("portal", String(chat), { title: title ?? null, cwd: directory, temporary: temporary === true });
        return session.id;
      },
      adopt: async (chat: string, session: string) => {
        const row = await this.#portalSession(String(session));
        if (!row) throw new ValueError("No chat with that id");
        if (row.source === "portal") throw new ValueError("That chat is already in the portal");
        if (row.source !== "cli") throw new ValueError("Only a local chat can move into the portal");
        await refusing(() => assertTrustedOrigin(store, row.id));
        if (row.archived) throw new ValueError("That chat is archived");
        await db.updateTable("sessions").set({ source: "portal", chat_id: String(chat) }).where("id", "=", row.id).execute();
        return row.id;
      },
      inbound: async (chat: string, text: string, files?: PortalFile[] | null, clientId?: string | null, sender?: { type?: unknown; id?: unknown } | null) => {
        let from: MessageSender | undefined;
        if (sender?.type === "user" && sender.id === "owner") {
          from = { type: "user", id: "owner" };
        } else if (sender != null) {
          if (sender.type !== "thread" || typeof sender.id !== "string" || !sender.id) throw new ValueError("Unknown thread");
          const id = sender.id;
          await refusing(() => assertTrustedOrigin(store, id));
          from = { type: "thread", id };
        }
        const decoded = (files ?? []).map((f) => ({
          filename: String(f.filename),
          content_type: f.content_type,
          data: Buffer.from(String(f.data), "base64"),
        }));
        // Accepted here; reports started vs queued immediately while the turn runs on through hub calls.
        return this.#startTurn(source, String(chat), String(text ?? ""), decoded, clientId ? String(clientId) : undefined, from);
      },
      send_now: async (session: string, id: string, timestamp: number) => {
        const row = await this.#portalSession(session);
        if (!row || row.source !== "portal" || (row.user_id !== null && row.user_id !== "owner")) return false;
        return rt.sendNow(row.id, id, timestamp);
      },
      resolve: async (request: { id?: unknown }, result: unknown) => {
        const id = typeof request?.id === "string" ? request.id : "";
        if (!(await rt.answerAsk(id, result))) throw new ValueError("That request is no longer open");
        return null;
      },
      set_session_model: (session: string, body: unknown) =>
        refusing(async () => rt.facade.setSessionModel((await this.#requireOwnerSession(session)).id, body)),
      active_turns: () => this.#activeTurns(),
      ...this.#voteMethods(),
      ...this.#memberMethods(source),
    };
    return methods;
  }

  // Separate calls keep older gateways from silently accepting member input as the owner.
  #memberMethods(source: "portal" | "relay") {
    const rt = this.runtime;
    const check = async (accountId: string) => {
      const role = await rt.store.getKv(`portal:role:${accountId}`);
      if (!activeMember(accountId, role)) {
        throw new ValueError("Member account unavailable");
      }
    };
    const thread = async (accountId: string, id: string) => {
      const row = await rt.store.liveSession(id);
      if (!row || row.account_id !== accountId || !memberThread(row)) {
        throw new ValueError("No such chat");
      }
      return row;
    };
    const homeFor = async (accountId: string) => {
      await check(accountId);
      return activeMemberHome(rt.rootHome, rt.store, accountId);
    };
    // A failed CLI or filesystem operation can include host paths or credentials.
    const personal = async (accountId: string, work: (home: string) => unknown) => {
      const home = await homeFor(accountId);
      try {
        return await work(home);
      } catch (error) {
        throw new ValueError(error instanceof BadRequestError ? error.message : "Couldn't update this provider. Try again.");
      }
    };
    const models = async (accountId: string, session: string | null, selection?: unknown, refresh = false) => {
      await check(accountId);
      const id = session == null ? undefined : (await thread(accountId, session)).id;
      if (selection && id && rt.turns().some(turn => turn.session === id)) throw new ValueError("Wait for this turn to finish");
      if (!rt.facade.memberModels) throw new ValueError("Model selection is unavailable");
      try {
        return await rt.facade.memberModels(accountId, id, selection, refresh);
      } catch (error) {
        throw new ValueError(error instanceof BadRequestError ? error.message : "Model unavailable");
      }
    };
    const teamMember = async (accountId: string) => {
      await check(accountId);
      return portalTeamWorkspace(await new ConfigStore(rt.store).get(), accountId);
    };
    const inbound = async (accountId: string, session: string | null, text: string, clientId?: string, model?: unknown, files: InboundFile[] = [], privateGoogle = false) => {
      await check(accountId);
      const body = text.trim();
      const stop = session && !files.length && body === "/stop";
      if ((!body && !files.length) || (session !== null && model !== undefined) ||
          (MEMBER_COMMAND.test(body) && !stop && !(TEAM_SKILL.test(body) && await teamMember(accountId)))) throw new ValueError("Send text only");
      const row = session === null
        ? await rt.ensureChat("portal", randomUUID().replaceAll("-", ""), { accountId, userId: "member" })
        : await thread(accountId, session);
      if (!stop && privateGoogle !== row.chat_id!.startsWith(GOOGLE_CHAT)) throw new ValueError("No such chat");
      if (model !== undefined) {
        try {
          await models(accountId, row.id, model);
        } catch (error) {
          await rt.store.setArchived(row.id, true);
          throw error;
        }
      }
      return this.#startTurn(source, row.chat_id!, body, files, clientId, undefined, accountId);
    };
    return {
      member_google_chat: async (accountId: string) => {
        await check(accountId);
        const grant = await googleGrant(rt.rootHome, rt.store, accountId);
        if (!grant) throw new ValueError("Connect Google first");
        const chat = `${GOOGLE_CHAT}${grant.revision}-${randomUUID()}`;
        const session = await rt.ensureChat("portal", chat, { accountId, userId: "member", title: "Private Google chat" });
        return session.id;
      },
      member_sessions: async (accountId: string, archived = false) => {
        await check(accountId);
        const rows = await rt.store.listSessions({ source: "portal", accountId, archived, limit: 300 });
        return this.#listRows(rows.filter(memberThread));
      },
      member_usage: (accountId: string, provider?: string) => personal(accountId, () => {
        if (!rt.facade.memberUsage) throw new BadRequestError("Usage unavailable");
        return rt.facade.memberUsage(accountId, provider);
      }),
      member_providers: (accountId: string) => personal(accountId, memberProviders),
      member_set_provider_key: (accountId: string, slug: string, value: string) =>
        personal(accountId, home => setMemberKey(home, slug, value)),
      member_remove_provider_key: (accountId: string, slug: string) =>
        personal(accountId, home => removeMemberKey(home, slug)),
      member_set_custom_provider: (accountId: string, body: unknown) => personal(accountId, () => {
        if (!rt.facade.setMemberCustomProvider) throw new BadRequestError("Custom providers unavailable");
        return rt.facade.setMemberCustomProvider(accountId, body);
      }),
      member_start_signin: (accountId: string, slug: string) => personal(accountId, home =>
        this.#signIns().startMember(home, slug, async () => await homeFor(accountId) === home)),
      member_signin: (accountId: string, slug: string, attempt: string) =>
        personal(accountId, home => this.#signIns().poll(home, slug, attempt)),
      member_finish_signin: (accountId: string, slug: string, attempt: string, code: string) =>
        personal(accountId, home => this.#signIns().finish(home, slug, attempt, code)),
      member_cancel_signin: (accountId: string, slug: string, attempt: string) =>
        personal(accountId, home => this.#signIns().cancel(home, slug, attempt)),
      member_remove_account: (accountId: string, slug: string, id: string) =>
        personal(accountId, home => removeMemberAccount(home, slug, id)),
      member_model: (accountId: string, session: string | null, refresh = false) => models(accountId, session, undefined, refresh),
      member_set_model: (accountId: string, session: string | null, selection: unknown) => models(accountId, session, selection),
      member_model_options: async (accountId: string, provider: string, model: string) => {
        await check(accountId);
        if (!rt.facade.memberOptions) throw new ValueError("Model selection is unavailable");
        try {
          return await rt.facade.memberOptions(accountId, provider, model);
        } catch {
          throw new ValueError("Model unavailable");
        }
      },
      member_edit: async (accountId: string, session: string, key: string, value: unknown) => {
        await check(accountId);
        const { id } = await thread(accountId, session);
        if (key === "title" && typeof value === "string") await rt.store.setTitle(id, value);
        else if (key === "pin" && typeof value === "boolean") await rt.store.setPinned(id, value);
        else if (key === "archive" && typeof value === "boolean") {
          await rt.store.setArchived(id, value);
          if (value) rt.emitThread({ event: "session_archived", accountId, session: id });
        } else throw new ValueError("Invalid chat update");
        return id;
      },
      member_delete_chat: async (accountId: string, session: string) => {
        await check(accountId);
        return rt.deleteChat(await thread(accountId, session));
      },
      member_team_workspace: teamMember,
      member_upload: async (accountId: string, session: string | null, text: string, clientId: string | null, model: unknown, files: PortalFile[]) => {
        if (!await teamMember(accountId)) throw new ValueError("Send text only");
        if (!Array.isArray(files) || !files.length || files.length > MAX_UPLOAD_FILES) throw new ValueError("Invalid uploads");
        try {
          let remaining = MAX_UPLOAD_BYTES;
          const decoded = files.map(({ filename, content_type, data }) => {
            if (typeof data !== "string" || data.length > 4 * Math.ceil(remaining / 3)) throw new ValueError("Invalid upload");
            const bytes = Buffer.from(data, "base64");
            if (bytes.toString("base64") !== data) throw new ValueError("Invalid upload");
            remaining -= bytes.length;
            return { filename, content_type, data: bytes };
          });
          await prepareTeamUploads(decoded);
          return await inbound(accountId, session, text, clientId ?? undefined, model ?? undefined, decoded);
        } catch (error) {
          throw error instanceof ValueError ? error : new ValueError("Couldn't attach these files. Check the file types and sizes.");
        }
      },
      member_google_inbound: (accountId: string, session: string, text: string, clientId?: string) =>
        inbound(accountId, session, text, clientId, undefined, [], true),
      member_inbound: (accountId: string, session: string | null, text: string, clientId?: string) =>
        inbound(accountId, session, text, clientId),
      member_create_with_model: (accountId: string, text: string, clientId: string, model: unknown) =>
        inbound(accountId, null, text, clientId, model),
    };
  }

  /** The gateway log and the owner's own thumbs in a portal chat. */
  #voteMethods() {
    const rt = this.runtime;
    const db = rt.store.db;
    return {
      gateway_log: async (filters?: Record<string, unknown> | null) => {
        const f = filters ?? {};
        const page = await rt.gatewayView.stream({ platform: strs(f.platform), channel: str(f.channel), user: strs(f.user), kind: str(f.kind),
          text: str(f.text), to: f.to === true, before: typeof f.before === "number" ? f.before : null });
        return { ...page, sources: this.#options.modules?.logSources() ?? [] };
      },
      gateway_filters: () => rt.gatewayView.filters(),
      gateway_message: async (platform: string, channel: string, messageId: string) => {
        const found = await rt.gatewayView.message(String(platform), String(channel), String(messageId));
        if (!found) throw new ValueError("No message with that id");
        return found;
      },
      gateway_context: async (platform: string, channel: string, messageId: string, dir?: string | null) => {
        const direction = dir === "older" || dir === "newer" ? dir : "around";
        const found = await rt.gatewayView.context(String(platform), String(channel), String(messageId), direction);
        if (!found) throw new ValueError("No message with that id");
        return found;
      },
      docs_list: () => listCachedDocs(rt.rootHome),
      docs_read: (docId: string, tab?: string | null) => {
        try {
          return readCachedDocContent(rt.rootHome, String(docId ?? ""), str(tab));
        } catch (error) {
          if (error instanceof DocNotFoundError) throw new ValueError(error.message);
          throw error;
        }
      },
      docs_search: (query: string, limit?: number | null) =>
        searchCachedDocs(rt.rootHome, String(query ?? ""), typeof limit === "number" ? limit : 30),
      docs_asset: (docId: string, name: string) => {
        try {
          return resolveCachedDocAsset(rt.rootHome, String(docId ?? ""), String(name ?? ""));
        } catch (error) {
          if (error instanceof DocNotFoundError) throw new ValueError(error.message);
          throw error;
        }
      },
      desktops: () => this.#listDesktops(),
      chat_desktops: async (session: string, preview: boolean) => {
        const chat = await this.#requireOwnerSession(session);
        const { rows, active, preview: frame } = await this.#desktop("chat", chat.source, chat.chat_id ?? chat.id, chat.id, preview) as {
          rows: DesktopStatus[]; active: string | null; preview: string | null;
        };
        return { rows: await this.#listDesktops(rows, active, frame), active };
      },
      desktop_open: async (name: string, createOnly?: boolean) => {
        const { state, since, viewer, cdp, owner } = await this.#desktop("open", name, Boolean(createOnly)) as DesktopStatus;
        return { name, state, since, viewer, cdp, owner };
      },
      desktop_view: (name: string, request: unknown) => this.#desktop("view", name, request),
      desktop_stop: (name: string) => this.#desktop("stop", name),
      desktop_purge: (name: string) => this.#desktop("purge", name),
      desktop_vault_check: (token: string) => this.#desktop("vault_check", String(token)),
      chat_votes: async (session: string) => {
        const row = await this.#portalSession(String(session));
        return row ? rt.votes.portalVotes(row.id) : {};
      },
      // The owner's thumbs on a reply in a portal chat; 0 takes it back.
      set_vote: async (session: string, rowId: number, vote: number) => {
        const row = await this.#portalSession(String(session));
        if (!row) throw new ValueError("No chat with that id");
        const reply = await db.selectFrom("messages").select(["id", "content"]).where("id", "=", Number(rowId))
          .where("session_id", "=", row.id).where("role", "=", "assistant").executeTakeFirst();
        if (!reply) throw new ValueError("No reply with that id in this chat");
        if (vote === 1 || vote === -1) {
          await rt.votes.cast({ platform: "portal", channel: row.id, messageId: String(reply.id), voter: "owner", voterName: "You",
            vote, text: reply.content, reply: { sessionId: row.id, rowId: Number(reply.id) } });
        } else {
          await rt.votes.retract("portal", row.id, String(reply.id), "owner");
        }
        return null;
      },
    };
  }

  #desktop(method: string, ...args: unknown[]) {
    return refusing(() => {
      if (!this.#options.modules) throw new ValueError("Modules aren't available here");
      return this.#options.modules.call("desktops", method, ...args);
    });
  }

  async #listDesktops(scoped?: DesktopStatus[], active?: string | null, frame?: string | null) {
    const rows = scoped ?? await this.#desktop("list") as DesktopStatus[];
    const result = [];
    // Limit simultaneous screen captures. A missing screenshot must not hide the desktop controls.
    for (let i = 0; i < rows.length; i += 4) {
      const batch = rows.slice(i, i + 4);
      result.push(...await Promise.all(batch.map(async ({ name, instance, state, since, viewer, cdp, owner, task, stack }) => {
        const live = owner ? await this.#livePortalSession(owner) : null;
        const preview = scoped ? (active === name ? frame : null)
          : state === "running" ? await this.#desktop("preview", name).catch(() => null) : null;
        return { name, instance, state, since, viewer, cdp, owner, owner_chat: live?.source === "portal" ? live.id : null,
          task: task ?? undefined, stack: stack ?? undefined, preview: preview ?? undefined };
      })));
    }
    return result;
  }

  #signIns() {
    if (!this.runtime.facade.signIns) throw new ValueError("Provider sign-in is unavailable");
    return this.runtime.facade.signIns;
  }

  #settingsMethods() {
    const rt = this.runtime;
    return {
      models: (forceRefresh?: boolean) => rt.facade.models(forceRefresh === true),
      model: () => rt.facade.model(),
      usage: (provider?: string) => rt.facade.usage?.(provider) ?? null,
      use_reset: (provider: string, account = "", force = false, grant = "") =>
        refusing(() => rt.facade.useReset?.(provider, account, force === true, grant) ?? null),
      secrets: () => rt.vault().list(),
      secret: (name: string) => refusing(() => rt.vault().get(String(name))),
      set_secret: (name: string, value: string, note?: string | null) =>
        refusing(() => {
          rt.vault().put(String(name), String(value ?? ""), { note: note ?? undefined, origin: "you" });
        }),
      create_secret: (name: string, value: string, note?: string | null) =>
        refusing(() => rt.vault().put(String(name), String(value ?? ""), { note: note ?? undefined, origin: "you", createOnly: true }) !== null),
      remove_secret: (name: string) => refusing(() => rt.vault().remove(String(name))),
      agent_passkeys: () => new PasskeyStore(rt.vault()).list(),
      save_agent_passkey: (input: unknown) => refusing(() => new PasskeyStore(rt.vault()).saveFromApi(input)),
      assert_agent_passkey: (input: unknown, verified = false) => refusing(() => new PasskeyStore(rt.vault()).assertFromApi(input, verified === true)),
      remove_agent_passkey: (name: string) => refusing(() => new PasskeyStore(rt.vault()).remove(String(name))),
      vault_logins: () => rt.logins().list(),
      save_vault_login: (input: unknown) => refusing(() => rt.logins().saveFromApi(input)),
      vault_login_secret: (id: string) => refusing(() => rt.logins().revealSecret(String(id))),
      vault_login_totp: (id: string) => refusing(() => rt.logins().totpCode(String(id))),
      remove_vault_login: (id: string) => refusing(() => rt.logins().remove(String(id))),
      import_bitwarden: (rawJson: string) => refusing(() => rt.logins().importBitwarden(String(rawJson ?? ""), new PasskeyStore(rt.vault()))),
      providers: () => rt.facade.providers(),
      set_custom_provider: (body: unknown) => refusing(() => {
        if (!rt.facade.setCustomProvider) throw new ValueError("Saving custom providers isn't available here");
        return rt.facade.setCustomProvider(body);
      }),
      set_provider_key: (slug: string, value: string) =>
        refusing(() => {
          if (!rt.facade.setProviderKey) throw new ValueError("Saving provider keys isn't available here");
          return rt.facade.setProviderKey(String(slug), String(value ?? ""));
        }),
      remove_provider_key: (slug: string) =>
        refusing(() => {
          if (!rt.facade.removeProviderKey) throw new ValueError("Removing provider keys isn't available here");
          return rt.facade.removeProviderKey(String(slug));
        }),
      start_provider_signin: (slug: string) => refusing(async () => {
        if (slug !== "openai-codex") throw new ValueError("Open the provider's account panel to sign in");
        const prompt = await this.#signIns().start(rt.rootHome, slug);
        if (prompt.mode !== "code") throw new ValueError("This provider requires an account sign-in");
        return { session_id: prompt.attempt, verification_url: prompt.verification_url, user_code: prompt.user_code,
          poll_interval: prompt.poll_interval, expires_in: 900 };
      }),
      provider_signin: (slug: string, attempt: string) => refusing(() => {
        const state = this.#signIns().poll(rt.rootHome, slug, attempt);
        return { status: state.status === "done" ? "approved" : state.status, error: state.status === "error" ? state.error : null };
      }),
      start_account_signin: (slug: string) => refusing(() => this.#signIns().start(rt.rootHome, slug)),
      finish_account_signin: (slug: string, attempt: string, code: string) =>
        refusing(() => this.#signIns().finish(rt.rootHome, slug, attempt, String(code ?? ""))),
      account_signin: (slug: string, attempt: string) => refusing(() => this.#signIns().poll(rt.rootHome, slug, attempt)),
      cancel_account_signin: (slug: string, attempt: string) => refusing(() => this.#signIns().cancel(rt.rootHome, slug, attempt)),
      remove_account: unsupported("Removing accounts"),
      mcp_servers: () => rt.facade.mcpServers(),
      mcp_catalog: () => [],
      mcp_install: unsupported("Installing MCP servers"),
      mcp_add: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.mcpAdd) throw new ValueError("Adding MCP servers isn't available here");
          return rt.facade.mcpAdd(body);
        }),
      mcp_set_enabled: (name: string, enabled: boolean) =>
        refusing(() => {
          if (!rt.facade.mcpSetEnabled) throw new ValueError("Turning MCP servers on and off isn't available here");
          return rt.facade.mcpSetEnabled(String(name), Boolean(enabled));
        }),
      mcp_remove: (name: string) =>
        refusing(() => {
          if (!rt.facade.mcpRemove) throw new ValueError("Removing MCP servers isn't available here");
          return rt.facade.mcpRemove(String(name));
        }),
      mcp_test: (name: string) =>
        refusing(() => {
          if (!rt.facade.mcpTest) throw new ValueError("Testing MCP servers isn't available here");
          return rt.facade.mcpTest(String(name));
        }),
      mcp_set_tools: (name: string, tools: string[], on: string[]) =>
        refusing(() => {
          if (!rt.facade.mcpSetTools) throw new ValueError("Choosing MCP tools isn't available here");
          return rt.facade.mcpSetTools(String(name), Array.isArray(tools) ? tools.map(String) : [], Array.isArray(on) ? on.map(String) : []);
        }),
      mcp_start_signin: (name: string, redirectUri: string) =>
        refusing(() => {
          if (!rt.facade.mcpStartSignin) throw new ValueError("MCP sign-in isn't available here");
          return rt.facade.mcpStartSignin(String(name), String(redirectUri));
        }),
      mcp_signin: (flow: string) =>
        refusing(() => {
          if (!rt.facade.mcpSignin) throw new ValueError("MCP sign-in isn't available here");
          return rt.facade.mcpSignin(String(flow));
        }),
      mcp_cancel_signin: (flow: string) =>
        refusing(() => {
          if (!rt.facade.mcpCancelSignin) throw new ValueError("MCP sign-in isn't available here");
          rt.facade.mcpCancelSignin(String(flow));
        }),
      mcp_oauth_callback: (name: string, code: unknown, state: unknown, error: unknown, iss: unknown) =>
        refusing(() => {
          if (!rt.facade.mcpOauthCallback) return "expired";
          return rt.facade.mcpOauthCallback(String(name), queryValue(code), queryValue(state), queryValue(error), queryValue(iss));
        }),
      model_options: (provider: string, model: string) =>
        refusing(() => {
          if (!rt.facade.modelOptions) throw new ValueError("Model options aren't available here");
          return rt.facade.modelOptions(String(provider), String(model));
        }),
      set_model_options: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setModelOptions) throw new ValueError("Model options aren't available here");
          return rt.facade.setModelOptions(body);
        }),
      session_model: async (session: string) => rt.facade.sessionModel((await this.#requireOwnerSession(session)).id),
      slack_judge: () => rt.facade.slackJudge?.() ?? null,
      set_slack_judge: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setSlackJudge) throw new ValueError("The Slack judge isn't available here");
          return rt.facade.setSlackJudge(body);
        }),
      comment_judge: () => rt.facade.commentJudge?.() ?? null,
      set_comment_judge: (body: unknown) =>
        refusing(() => {
          if (!rt.facade.setCommentJudge) throw new ValueError("The comment judge isn't available here");
          return rt.facade.setCommentJudge(body);
        }),
      modules: () => this.#options.modules?.view() ?? null,
      module_account: (name: string, id: string) => refusing(() => {
        if (!this.#options.modules) throw new ValueError("Modules aren't available here");
        return this.#options.modules.account(name, id);
      }),
      set_module: (name: string, change: unknown) =>
        refusing(() => {
          if (!this.#options.modules) throw new ValueError("Modules aren't available here");
          return this.#options.modules.set(String(name), ModuleChangeSchema.parse(change));
        }),
      comment_watch_list: () => this.#driveComments("list"),
      comment_watch_add: (file: unknown, home: unknown) => this.#driveComments("add", file, home),
      comment_watch_remove: (id: unknown) => this.#driveComments("remove", id),
    };
  }

  #driveComments(method: string, ...args: unknown[]) {
    return refusing(() => {
      if (!this.#options.modules) throw new ValueError("Modules aren't available here");
      return this.#options.modules.call("drive_comments", method, ...args);
    });
  }
}
