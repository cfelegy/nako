/**
 * Store group leads and PR links in agent state by stable chat id so they survive handoffs.
 * HTTP callers use session ids. A session's chat is fixed, but the live session for a chat can
 * change. Prefer rows from this request, then ask the gateway for any missing sessions. Use the
 * last known session only for unresolved refs, including when the gateway is offline.
 */
import type { Group, PortalState, SessionPr } from "../../agent/src/state.ts";
import { LinkConnectionError } from "../protocol/portal-peer.ts";
import type { BackendMethod } from "./hub/api.ts";
import { BadRequestError } from "./errors.ts";

export type ChatRefMethod = Extract<BackendMethod, "chat_of" | "chats_of" | "session_of" | "sessions_of">;

export type ChatRefSource = {
  call: (method: ChatRefMethod, ...args: unknown[]) => Promise<unknown>;
  isConnected?: () => boolean;
};

function isMissingMethod(error: unknown): boolean {
  return (error instanceof BadRequestError && error.message.startsWith("no such call:"))
    || (error instanceof Error && /^no (?:such call|backend)/.test(error.message));
}

function entriesOf(raw: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (raw instanceof Map) {
    for (const [k, v] of raw) if (typeof k === "string" && typeof v === "string" && k && v) out.push([k, v]);
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string" && k && v) out.push([k, v]);
  }
  return out;
}

function fieldOf(row: unknown, key: string): unknown {
  if (row instanceof Map) return row.get(key);
  if (row && typeof row === "object") return (row as Record<string, unknown>)[key];
  return undefined;
}

export class ChatRefs {
  readonly #source: ChatRefSource;
  readonly #sessionToChat = new Map<string, string>();
  readonly #chatToSession = new Map<string, string>();
  readonly #knownChats = new Set<string>();
  #batchChats: boolean | null = null;
  #batchSessions: boolean | null = null;

  constructor(source: ChatRefSource) {
    this.#source = source;
  }

  /** Forget cached mappings (called on reconnect or backend switch). */
  clear(): void {
    this.#sessionToChat.clear();
    this.#chatToSession.clear();
    this.#knownChats.clear();
    this.#batchChats = null;
    this.#batchSessions = null;
  }

  /** Cache the session's chat and the last session seen for that chat. */
  remember(session: string, chat: string): void {
    if (!session || !chat) return;
    this.#sessionToChat.set(session, chat);
    this.#chatToSession.set(chat, session);
    this.#knownChats.add(chat);
  }

  /**
   * Cache both directions and return the first session seen for each chat in these rows.
   */
  observe(rows: Iterable<unknown>): Map<string, string> {
    const known = new Map<string, string>();
    for (const row of rows) {
      const id = fieldOf(row, "id");
      const chat = fieldOf(row, "chat") ?? fieldOf(row, "chat_id");
      if (typeof id === "string" && id && typeof chat === "string" && chat) {
        this.remember(id, chat);
        if (!known.has(chat)) known.set(chat, id);
      }
    }
    return known;
  }

  #online(): boolean {
    return this.#source.isConnected ? this.#source.isConnected() : true;
  }

  /** Convert a portal session id (or already-canonical chat id) to its stable `chat_id`. */
  async toChat(ref: string): Promise<string | null> {
    if (!ref) return null;
    const cached = this.#sessionToChat.get(ref);
    if (cached !== undefined) return cached;
    if (this.#knownChats.has(ref)) return ref;
    if (!this.#online()) return null;
    try {
      const chat = await this.#source.call("chat_of", ref);
      if (typeof chat === "string" && chat) {
        this.remember(ref, chat);
        return chat;
      }
      return null;
    } catch (error) {
      if (error instanceof LinkConnectionError || isMissingMethod(error)) return null;
      throw error;
    }
  }

  /** Batch uncached lookups when supported, otherwise resolve sessions individually. */
  async toChats(refs: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const missing: string[] = [];
    for (const ref of new Set(refs.filter(Boolean))) {
      const cached = this.#sessionToChat.get(ref);
      if (cached !== undefined) out.set(ref, cached);
      else if (!this.#knownChats.has(ref)) missing.push(ref);
    }
    if (missing.length === 0 || !this.#online()) return out;

    if (this.#batchChats !== false) {
      try {
        const mapped = await this.#source.call("chats_of", missing);
        this.#batchChats = true;
        for (const [sid, chat] of entriesOf(mapped)) {
          this.remember(sid, chat);
          out.set(sid, chat);
        }
        return out;
      } catch (error) {
        if (error instanceof LinkConnectionError) return out;
        if (!isMissingMethod(error)) throw error;
        this.#batchChats = false;
      }
    }

    await Promise.all(missing.map(async (sid) => {
      const chat = await this.toChat(sid);
      if (chat) out.set(sid, chat);
    }));
    return out;
  }

  /**
   * Resolve stable chat ids or legacy session ids. Entries in `known` need no gateway call.
   */
  async toSessions(
    refs: readonly (string | null | undefined)[],
    known?: ReadonlyMap<string, string>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const knownSessions = known && known.size > 0 ? new Set(known.values()) : null;
    const missing: string[] = [];
    for (const ref of new Set(refs.filter((r): r is string => typeof r === "string" && r.length > 0))) {
      const direct = known?.get(ref);
      if (direct !== undefined) out.set(ref, direct);
      else if (knownSessions?.has(ref)) out.set(ref, ref);
      else missing.push(ref);
    }
    if (missing.length === 0) return out;
    const fillFallback = () => {
      for (const ref of missing) {
        if (out.has(ref)) continue;
        const last = this.#chatToSession.get(ref);
        if (last !== undefined) out.set(ref, last);
      }
      return out;
    };
    if (!this.#online()) return fillFallback();

    if (this.#batchSessions !== false) {
      try {
        const mapped = await this.#source.call("sessions_of", missing);
        this.#batchSessions = true;
        for (const [ref, sid] of entriesOf(mapped)) {
          out.set(ref, sid);
          this.#chatToSession.set(ref, sid);
        }
        return fillFallback();
      } catch (error) {
        if (error instanceof LinkConnectionError) return fillFallback();
        if (!isMissingMethod(error)) throw error;
        this.#batchSessions = false;
      }
    }

    await Promise.all(missing.map(async (ref) => {
      try {
        const sid = await this.#source.call("session_of", ref);
        if (typeof sid === "string" && sid) {
          out.set(ref, sid);
          this.#chatToSession.set(ref, sid);
        }
      } catch (error) {
        if (!(error instanceof LinkConnectionError) && !isMissingMethod(error)) throw error;
      }
    }));
    return fillFallback();
  }

  async toSession(ref: string | null | undefined, known?: ReadonlyMap<string, string>): Promise<string | null> {
    if (!ref) return null;
    const direct = known?.get(ref);
    if (direct !== undefined) return direct;
    const resolved = await this.toSessions([ref], known);
    return resolved.get(ref) ?? ref;
  }

  async resolveGroup(group: Group, known?: ReadonlyMap<string, string>): Promise<Group> {
    if (!group.lead_session) return group;
    const lead = await this.toSession(group.lead_session, known);
    return lead === group.lead_session ? group : { ...group, lead_session: lead };
  }

  async resolveGroups(groups: readonly Group[], known?: ReadonlyMap<string, string>): Promise<Group[]> {
    const refs = groups.map((g) => g.lead_session).filter((r): r is string => Boolean(r));
    if (refs.length === 0) return [...groups];
    const resolved = await this.toSessions(refs, known);
    return groups.map((g) => {
      if (!g.lead_session) return g;
      const live = resolved.get(g.lead_session) ?? g.lead_session;
      return live === g.lead_session ? g : { ...g, lead_session: live };
    });
  }

  async resolveChatGroups(member: ReadonlyMap<string, Group>, known?: ReadonlyMap<string, string>): Promise<Map<string, Group>> {
    if (member.size === 0) return new Map();
    const refs: string[] = [];
    for (const g of member.values()) if (g.lead_session) refs.push(g.lead_session);
    if (refs.length === 0) return new Map(member);
    const resolved = await this.toSessions(refs, known);
    const byGroup = new Map<string, Group>();
    const out = new Map<string, Group>();
    for (const [chat, group] of member) {
      let mapped = byGroup.get(group.id);
      if (!mapped) {
        const live = group.lead_session ? (resolved.get(group.lead_session) ?? group.lead_session) : null;
        mapped = live === group.lead_session ? group : { ...group, lead_session: live };
        byGroup.set(group.id, mapped);
      }
      out.set(chat, mapped);
    }
    return out;
  }

  /** Explicit PR links attached to a chat, accepting either a live or handed-off session id. */
  async prsForSession(portalState: PortalState, session: string, known?: ReadonlyMap<string, string>): Promise<SessionPr[]> {
    if (!(await portalState.hasSessionPrs())) return [];
    const chat = await this.toChat(session);
    const keys = chat && chat !== session ? [chat, session] : [session];
    const rows = await portalState.sessionPrsForKeys(keys);
    if (rows.length === 0) return [];
    const live = chat ? ((await this.toSession(chat, known)) ?? session) : session;
    return rows.map((row) => (row.session === live ? row : { ...row, session: live }));
  }

  /** Idempotently rewrite legacy session-id rows in `chat_groups` and `session_prs` to stable `chat_id`s. */
  async migrate(portalState: PortalState): Promise<{ groups: number; prs: number }> {
    const refs = await portalState.storedChatRefs();
    if (refs.length === 0) return { groups: 0, prs: 0 };
    const mapped = await this.toChats(refs);
    if (mapped.size === 0) return { groups: 0, prs: 0 };
    return portalState.migrateChatRefs(mapped);
  }
}

export function chatRefsForHub(hub: { connected: boolean; backend: (method: BackendMethod, ...args: unknown[]) => Promise<unknown> }): ChatRefs {
  return new ChatRefs({
    call: (method, ...args) => hub.backend(method, ...args),
    isConnected: () => hub.connected,
  });
}
