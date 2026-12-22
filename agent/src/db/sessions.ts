import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { sql } from "kysely";
import { FROM_THREAD_PREVIEW } from "../transcript/transcript.ts";
import { toolFailure } from "../tools/failure.ts";
import { GOOGLE_CHAT, GOOGLE_HISTORY, googleHistory } from "./work.ts";
import { MACHINE_CHAT_PREFIX } from "./machine-chat.ts";
import { storedToolCalls } from "./tool-calls.ts";
import { z } from "zod";
import { tally } from "../trace.ts";
import { type AppDatabase, queryRows } from "./database.ts";
import {
  type MessageRow,
  MessageRowSchema,
  type SessionRow,
  SessionRowSchema,
  type SessionUsageRow,
  SessionUsageRowSchema,
  type TurnSpanRow,
  TurnSpanRowSchema,
  type TurnTraceRow,
  TurnTraceRowSchema,
} from "./schemas.ts";

const SIX_HOURS = 6 * 60 * 60;

/** Settings saved per thread as `<key>:<session id>`. */
const THREAD_KEYS = [
  "session_effort", "session_speed", "session_preset", "handoff_from", "context_measured", "resume_turn", "task_origin",
  "portal:work-scope", "team-drive-reference", "member_personal_chat", "migrate:messages",
];

function isRoutineShellExit(toolName: string | null, value: unknown): boolean {
  if (toolName !== "terminal" || !value || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return typeof result.exit_code === "number" && result.exit_code !== 0 && !(typeof result.error === "string" && result.error.trim());
}

function fallbackToolDetail(content: string, value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.output === "string") {
      if (rec.output.trim()) return rec.output.trim();
      if (Object.keys(rec).length === 1) return "Tool failed with no output";
    }
    if (Object.keys(rec).length === 0) return "Tool failed with no output";
  }
  return content.trim() || "Tool failed";
}

function errorDetailForRow(
  row: { role: string; content: string | null; tool_name: string | null; finish_reason: string | null },
  includeShellExits: boolean,
): string | null {
  const content = row.content ?? "";
  if (row.role !== "tool") return content || null;
  let value: unknown = content;
  if (content.startsWith("{")) {
    try { value = JSON.parse(content); } catch { /* Older tools returned plain text. */ }
  }
  if (!includeShellExits && isRoutineShellExit(row.tool_name, value)) return null;
  return toolFailure(row.tool_name ?? "", value) ?? (row.finish_reason === "tool_error" ? fallbackToolDetail(content, value) : null);
}

export type CreateSessionInput = {
  id?: string;
  source: string;
  chatId?: string | null;
  chatType?: string | null;
  userId?: string | null;
  displayName?: string | null;
  title?: string | null;
  model?: string | null;
  provider?: string | null;
  cwd?: string | null;
  accountId?: string;
  archived?: boolean;
  hidden?: boolean;
  /** Only its own chat can search or read it, and it is deleted once idle. */
  temporary?: boolean;
  parentSessionId?: string | null;
};

/** Who sent a user-role message: the person, another thread, a cron job, a background process, or Nako herself. */
export type MessageSender = { type: "user" | "thread" | "cron" | "process" | "agent"; id: string | null };

export type AppendMessageInput = {
  sessionId: string;
  role: string;
  content?: string | null;
  toolCallId?: string | null;
  toolCalls?: string | null;
  toolName?: string | null;
  timestamp?: number;
  tokenCount?: number | null;
  finishReason?: string | null;
  reasoning?: string | null;
  reasoningSignature?: string | null;
  promptImages?: string | null;
  displayKind?: string | null;
  sender?: MessageSender;
  active?: boolean;
};

export type SearchHit = {
  sessionId: string;
  title: string | null;
  source: string;
  archived: boolean;
  role: string;
  snippet: string;
  timestamp: number;
};

const SearchHitRowSchema = z.object({
  session_id: z.string(),
  title: z.string().nullable(),
  source: z.string(),
  archived: z.coerce.number(),
  role: z.string(),
  content: z.string().nullable(),
  timestamp: z.coerce.number(),
});

/** What a chat with no name and no first message is called. */
export const UNTITLED = "Untitled";
type TitledRow = Pick<SessionRow, "id" | "title" | "parent_session_id" | "account_id" | "chat_id" | "source" | "user_id">;
/** The line Slack and Discord put above a message, and the thread Slack quotes under it. */
const TRANSPORT_HEADER = /^\[(?:Slack|Discord): from <@[^\n]*\]\n(?:\[Thread context: [^\n]*\]\n[\s\S]*?\n\[End of thread context\]\n+)?/;
const ATTACHED_PATH = /\[(?:Image attached at|attached): ([^\n\]]+)\]/g;
const ATTACHMENT_LINE = /^\[(?:Image attached at|attached): [^\n\]]*\]$/gm;

/** Up to 280 characters of `content`, starting just before the first query word when it sits further in. */
function excerpt(content: string, query: string): string {
  const lower = content.toLowerCase();
  const at = query.toLowerCase().split(/\s+/).filter(Boolean)
    .map((word) => lower.indexOf(word)).filter((i) => i >= 0).toSorted((a, b) => a - b)[0] ?? 0;
  if (at < 240) return content.slice(0, 280);
  const space = content.lastIndexOf(" ", at - 40);
  const start = space > at - 80 ? space + 1 : at - 40;
  return `…${content.slice(start, start + 280)}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function generateSessionId(now = new Date()): string {
  const stamp = [
    now.getUTCFullYear(),
    pad2(now.getUTCMonth() + 1),
    pad2(now.getUTCDate()),
    "_",
    pad2(now.getUTCHours()),
    pad2(now.getUTCMinutes()),
    pad2(now.getUTCSeconds()),
  ].join("");
  return `${stamp}_${randomBytes(4).toString("hex")}`;
}

/** A Portal chat needs both the account and its durable member marker. */
export function sessionAccount(accountId = "default", table = "sessions") {
  const account = sql.ref(`${table}.account_id`);
  const user = sql.ref(`${table}.user_id`);
  const source = sql.ref(`${table}.source`);
  if (!accountId) return sql<boolean>`false`;
  return accountId === "default"
    ? sql<boolean>`${account} = 'default' AND (${source} <> 'portal' OR coalesce(${user}, '') <> 'member')`
    : sql<boolean>`${account} = ${accountId} AND ${source} = 'portal' AND ${user} = 'member'`;
}

// Dive guides stay addressable from the viewer, but are not user-facing threads.
function listedSession(table = "sessions") {
  const hidden = sql.ref(`${table}.hidden`);
  const source = sql.ref(`${table}.source`);
  const chat = sql.ref(`${table}.chat_id`);
  return sql<boolean>`${hidden} = 0 AND (${source} <> 'portal' OR coalesce(${chat}, '') NOT LIKE 'skydive-%')`;
}

export type TranscriptRow = Pick<MessageRow, "id" | "role" | "content" | "tool_calls" | "tool_call_id" | "tool_name" | "display_kind" | "finish_reason" | "reasoning" | "timestamp" | "sender_type" | "sender_id">;
const transcriptFields = ["id", "role", "tool_calls", "tool_call_id", "tool_name", "display_kind", "finish_reason", "reasoning", "timestamp", "sender_type", "sender_id"] as const;

// The same whitespace as String.trim() in projectThread. Keep whitespace-only rows out
// of the boundary/lookaround queries without retrieving their contents.
const trimChars = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const nonblank = (column: string) => sql<boolean>`trim(${sql.ref(column)}, ${trimChars}) <> ''`;

export class SessionStore {
  readonly #appDb: AppDatabase;

  constructor(appDb: AppDatabase) {
    this.#appDb = appDb;
  }

  get db() {
    return this.#appDb.db;
  }

  get kind() {
    return this.#appDb.kind;
  }

  async createSession(input: CreateSessionInput): Promise<SessionRow> {
    const now = Date.now() / 1000;
    const row: SessionRow = {
      id: input.id ?? generateSessionId(),
      source: input.source,
      user_id: input.userId ?? null,
      chat_id: input.chatId ?? null,
      chat_type: input.chatType ?? "dm",
      thread_id: null,
      display_name: input.displayName ?? null,
      model: input.model ?? null,
      provider: input.provider ?? null,
      system_prompt: null,
      parent_session_id: input.parentSessionId ?? null,
      started_at: now,
      ended_at: null,
      end_reason: null,
      message_count: 0,
      tool_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cwd: input.cwd ?? null,
      title: input.title ?? null,
      last_activity_at: now,
      last_activity_description: null,
      git_branch: null,
      account_id: input.accountId ?? "default",
      archived: input.archived ? 1 : 0,
      auto_archived: 0,
      pinned: 0,
      hidden: input.hidden ? 1 : 0,
      temporary: input.temporary ? 1 : 0,
      snoozed_until: null,
      woke_at: null,
    };
    await this.db.insertInto("sessions").values({ ...row, profile_name: row.account_id }).execute();
    return row;
  }

  /**
   * Ends a chat's session and opens the one that continues it on the same chat: the same title,
   * model and settings, linked back through parent_session_id. Returns the new session, or null
   * when the session had already ended, so one thread is never continued twice.
   */
  async handOff(fromId: string, options?: { workScope: string | null }): Promise<SessionRow | null> {
    const from = await this.getSession(fromId);
    if (!from) throw new Error(`No session ${fromId}`);
    const next = await this.#appDb.db.transaction().execute(async (trx) => {
      const ended = await trx.updateTable("sessions").set({ ended_at: Date.now() / 1000, end_reason: "handoff" })
        .where("id", "=", fromId).where("ended_at", "is", null).executeTakeFirst();
      if (!ended.numUpdatedRows) return null;
      const store = new SessionStore({ ...this.#appDb, db: trx });
      const created = await store.createSession({
        source: from.source, chatId: from.chat_id, chatType: from.chat_type, userId: from.user_id, displayName: from.display_name,
        title: from.title, model: from.model, provider: from.provider, cwd: from.cwd, accountId: from.account_id,
        parentSessionId: fromId, archived: from.archived !== 0, hidden: !!from.hidden, temporary: !!from.temporary,
      });
      await trx.updateTable("sessions").set({ pinned: from.pinned, snoozed_until: from.snoozed_until, woke_at: from.woke_at }).where("id", "=", created.id).execute();
      const settings = ["session_effort", "session_speed", "session_preset"];
      if (!options) settings.push("task_origin", "portal:work-scope", "team-drive-reference");
      else if (options.workScope) await trx.insertInto("kv").values({ key: `portal:work-scope:${created.id}`, value: options.workScope }).execute();
      for (const key of settings) {
        const row = await trx.selectFrom("kv").select("value").where("key", "=", `${key}:${fromId}`).executeTakeFirst();
        if (row) await trx.insertInto("kv").values({ key: `${key}:${created.id}`, value: row.value }).onConflict((oc) => oc.column("key").doNothing()).execute();
      }
      return created;
    });
    return next && (await this.getSession(next.id))!;
  }

  async getSession(id: string): Promise<SessionRow | null> {
    const row = await this.#appDb.db
      .selectFrom("sessions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? SessionRowSchema.parse(row) : null;
  }

  async findByChatId(source: string, chatId: string, accountId = "default"): Promise<SessionRow | null> {
    const row = await this.#appDb.db
      .selectFrom("sessions")
      .selectAll()
      .where("source", "=", source)
      .where("chat_id", "=", chatId)
      .where(sessionAccount(accountId))
      .where("ended_at", "is", null)
      .orderBy("started_at", "desc")
      .executeTakeFirst();
    return row ? SessionRowSchema.parse(row) : null;
  }

  /** Follows a handed-off session to the live session continuing its chat. Zero extra queries when already live. */
  async liveSession(idOrRow: string | SessionRow): Promise<SessionRow | null> {
    const row = typeof idOrRow === "string" ? await this.getSession(idOrRow) : idOrRow;
    if (!row || row.ended_at === null) return row;
    if (row.end_reason !== "handoff" || !row.chat_id) return row;
    if (row.source === "portal" && (row.user_id === "member") !== (row.account_id !== "default")) return row;
    return (await this.findByChatId(row.source, row.chat_id, row.account_id)) ?? row;
  }

  /** Batch session id -> stable chat_id lookup. */
  async chatsOf(sessionIds: readonly string[], options?: { source?: string; accountId?: string }): Promise<Map<string, string>> {
    const unique = [...new Set(sessionIds.filter(Boolean))];
    const out = new Map<string, string>();
    for (let i = 0; i < unique.length; i += 500) {
      let q = this.#appDb.db
        .selectFrom("sessions")
        .select(["id", "chat_id"])
        .where("id", "in", unique.slice(i, i + 500))
        .where("chat_id", "is not", null);
      if (options?.source) q = q.where("source", "=", options.source);
      q = q.where(sessionAccount(options?.accountId));
      for (const row of await q.execute()) {
        if (row.chat_id) out.set(row.id, row.chat_id);
      }
    }
    return out;
  }

  /** Batch chat_id (or legacy session_id) -> current live session_id lookup. */
  async liveSessionsOf(
    refs: readonly string[],
    options?: { source?: string; accountId?: string },
  ): Promise<Map<string, string>> {
    const unique = [...new Set(refs.filter(Boolean))];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;
    const byChat = async (chatIds: string[]) => {
      const found = new Map<string, string>();
      for (let i = 0; i < chatIds.length; i += 500) {
        let q = this.#appDb.db
          .selectFrom("sessions")
          .select(["id", "chat_id"])
          .where("chat_id", "in", chatIds.slice(i, i + 500))
          .where("ended_at", "is", null);
        if (options?.source) q = q.where("source", "=", options.source);
        q = q.where(sessionAccount(options?.accountId));
        for (const row of await q.orderBy("started_at", "desc").execute()) {
          if (row.chat_id && !found.has(row.chat_id)) found.set(row.chat_id, row.id);
        }
      }
      return found;
    };
    for (const [chat, id] of await byChat(unique)) out.set(chat, id);
    const missing = unique.filter((ref) => !out.has(ref));
    if (missing.length === 0) return out;
    const handedOff = new Map<string, string>();
    for (let i = 0; i < missing.length; i += 500) {
      let q = this.#appDb.db
        .selectFrom("sessions")
        .select(["id", "chat_id", "ended_at", "end_reason"])
        .where("id", "in", missing.slice(i, i + 500));
      if (options?.source) q = q.where("source", "=", options.source);
      q = q.where(sessionAccount(options?.accountId));
      for (const row of await q.execute()) {
        if (row.ended_at === null) out.set(row.id, row.id);
        else if (row.end_reason === "handoff" && row.chat_id) handedOff.set(row.id, row.chat_id);
      }
    }
    const liveForLegacy = await byChat([...new Set(handedOff.values())]);
    for (const [sid, chat] of handedOff) {
      const live = liveForLegacy.get(chat);
      if (live) out.set(sid, live);
    }
    return out;
  }

  async listSessions(options?: {
    source?: string;
    archived?: boolean;
    includeArchived?: boolean;
    snoozed?: boolean;
    includeSnoozed?: boolean;
    accountId?: string;
    limit?: number;
  }): Promise<SessionRow[]> {
    let q = this.#appDb.db
      .selectFrom("sessions")
      .selectAll()
      .where("ended_at", "is", null)
      .where(listedSession());

    if (options?.source) {
      q = q.where("source", "=", options.source);
    }
    q = q.where(sessionAccount(options?.accountId));
    if (options?.archived === true) {
      q = q.where("archived", "=", 1);
    } else if (!options?.includeArchived) {
      q = q.where("archived", "=", 0);
    }
    if (options?.snoozed === true) {
      q = q.where("snoozed_until", "is not", null);
    } else if (!options?.includeSnoozed && options?.archived !== true) {
      q = q.where("snoozed_until", "is", null);
    }

    const ordered = options?.snoozed === true
      ? q.orderBy("snoozed_until", "asc").orderBy("started_at", "desc")
      : q.orderBy("pinned", "desc").orderBy("last_activity_at", "desc").orderBy("started_at", "desc");

    const rows = await ordered
      .limit(options?.limit ?? 200)
      .execute();

    return rows.map((r) => SessionRowSchema.parse(r));
  }

  async agentErrors(accountId: string, before: number | null = null, includeShellExits = true) {
    // Old transcripts predate tool_error. Inspect likely candidates and confirm the actual result.
    type PendingError = {
      id: number; session: string; title: string | null; source: string; at: number;
      tool: string | null; kind: string; detail: string; callId: string | null;
    };
    const pending: PendingError[] = [];
    let cursor = before;
    let nextBefore: number | null = null;
    for (;;) {
      let query = this.db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
        .select(["m.id", "m.timestamp", "m.session_id", "m.content", "m.tool_name", "m.tool_call_id", "m.role", "m.finish_reason", "s.title", "s.source"])
        .where(sessionAccount(accountId, "s"))
        .where("s.hidden", "=", 0)
        .where(eb => eb.or([
          eb.and([eb("m.role", "=", "system"), eb("m.finish_reason", "=", "provider_fallback")]),
          eb.and([eb("m.role", "=", "assistant"), eb("m.finish_reason", "in", ["failure", "error"])]),
          eb.and([eb("m.role", "=", "tool"), eb.or([
            eb("m.finish_reason", "=", "tool_error"),
            eb("m.content", "like", "Error: %"),
            eb("m.content", "like", '{"error":%'),
            eb.and([eb("m.tool_name", "=", "terminal"), eb("m.content", "like", '{"exit_code":%'), eb("m.content", "not like", '{"exit_code":0,%')]),
            eb.and([eb("m.tool_name", "=", "tool_call"), eb("m.content", "like", '%"error":%')]),
          ])]),
        ]));
      if (cursor !== null) query = query.where("m.id", "<", cursor);
      const rows = await query.orderBy("m.id", "desc").limit(64).execute();
      for (const row of rows) {
        cursor = Number(row.id);
        const detail = errorDetailForRow(row, includeShellExits);
        if (!detail) continue;
        if (pending.length === 50) {
          nextBefore = pending[49]!.id;
          break;
        }
        pending.push({
          id: Number(row.id), session: row.session_id, title: row.title, source: row.source,
          at: Number(row.timestamp), tool: row.tool_name, kind: row.role === "system" ? "Provider retry" : "Agent turn",
          detail, callId: row.tool_call_id,
        });
      }
      if (nextBefore !== null || rows.length < 64) break;
    }
    const commands = await this.#shellCommandsFor(pending);
    const errors = pending.map((item) => {
      const cmd = item.callId ? commands.get(item.callId) : undefined;
      const detail = cmd ? `$ ${cmd}\n${item.detail}` : item.detail;
      return {
        id: item.id,
        session: item.session,
        title: item.title,
        source: item.source,
        at: item.at,
        tool: item.tool,
        kind: item.kind,
        detail: detail.slice(0, 1200),
      };
    });
    return { errors, before: nextBefore };
  }

  async #shellCommandsFor(rows: Array<{ session: string; tool: string | null; callId: string | null }>): Promise<Map<string, string>> {
    const needed = new Set<string>();
    const sessions = new Set<string>();
    for (const row of rows) {
      if ((row.tool === "terminal" || row.tool === "agy_execute") && row.callId) {
        needed.add(row.callId);
        sessions.add(row.session);
      }
    }
    const out = new Map<string, string>();
    if (needed.size === 0) return out;
    const callers = await this.db.selectFrom("messages")
      .select(["tool_calls"])
      .where("session_id", "in", [...sessions])
      .where("role", "=", "assistant")
      .where("tool_calls", "is not", null)
      .execute();
    for (const caller of callers) {
      for (const call of storedToolCalls(caller.tool_calls)) {
        if (!needed.has(call.id)) continue;
        const raw = call.arguments.command ?? call.arguments.CommandLine ?? call.arguments.title;
        if (typeof raw !== "string" || !raw.trim()) continue;
        const first = raw.trim().split("\n")[0]!.trim();
        out.set(call.id, first.length > 140 ? `${first.slice(0, 139)}…` : first);
      }
    }
    return out;
  }

  async setTitle(id: string, title: string): Promise<void> {
    await this.#appDb.db.updateTable("sessions").set({ title }).where("id", "=", id).execute();
  }

  /** Names an unnamed chat on every thread it has run through, so a handoff meanwhile keeps the name. */
  async nameChat(session: SessionRow, title: string): Promise<void> {
    await this.#appDb.db.updateTable("sessions").set({ title })
      .where("source", "=", session.source).where("chat_id", "=", session.chat_id)
      .where(sessionAccount(session.account_id))
      .where(sql<string>`coalesce(title, '')`, "=", "")
      .execute();
  }

  /** Each chat's first message on one line, read from the thread the chat started in. */
  async firstMessages(rows: readonly TitledRow[]): Promise<Map<string, string>> {
    if (rows.length === 0) return new Map();
    const firsts = new Map(await Promise.all(rows.map(async (r) => [r.id, await this.#firstThread(r)] as const)));
    const ids = [...new Set(firsts.values())];
    const messages = await this.#appDb.db.selectFrom("messages").select(["session_id", "content"])
      .where("id", "in", this.#appDb.db.selectFrom("messages").select((eb) => eb.fn.min("id").as("id"))
        .where("session_id", "in", ids).where("role", "=", "user")
        .where(eb => eb.or([eb("display_kind", "is", null), eb("display_kind", "<>", "turn_context")]))
        .groupBy("session_id"))
      .execute();
    const text = new Map(messages.map((m) => [m.session_id, (m.content ?? "").replace(FROM_THREAD_PREVIEW, "").replace(TRANSPORT_HEADER, "")
      .replace(ATTACHMENT_LINE, "").replace(/\s+/g, " ").trim().slice(0, 120)]));
    return new Map(rows.map((r) => [r.id, text.get(firsts.get(r.id)!) ?? ""]));
  }

  /** What each chat is called: its name, else its first message. */
  async displayTitles(rows: readonly TitledRow[]): Promise<Map<string, string>> {
    const firsts = await this.firstMessages(rows.filter((r) => !r.title));
    return new Map(rows.map((r) => [r.id, r.title || firsts.get(r.id) || UNTITLED]));
  }

  async displayTitle(row: TitledRow): Promise<string> {
    return (await this.displayTitles([row])).get(row.id)!;
  }

  async #firstThread(row: TitledRow): Promise<string> {
    let current = row;
    for (let hops = 0; current.parent_session_id && hops < 100; hops++) {
      const parent = await this.getSession(current.parent_session_id);
      if (parent?.end_reason !== "handoff" || parent.account_id !== row.account_id || parent.chat_id !== row.chat_id) break;
      if (parent.source !== row.source || (parent.user_id === "member") !== (row.user_id === "member")) break;
      current = parent;
    }
    return current.id;
  }

  async setArchived(id: string, archived: boolean): Promise<void> {
    await this.#appDb.db
      .updateTable("sessions")
      .set(archived ? { archived: 1, snoozed_until: null } : { archived: 0 })
      .where("id", "=", id)
      .execute();
  }

  /** Every thread of a chat, including the ones handoffs ended. */
  async threadsOfChat(session: SessionRow): Promise<string[]> {
    if (!session.chat_id) return [session.id];
    const rows = await this.#appDb.db.selectFrom("sessions").select("id")
      .where("source", "=", session.source).where("chat_id", "=", session.chat_id)
      .where(sessionAccount(session.account_id)).execute();
    return rows.map((row) => row.id);
  }

  /** Temporary chats idle since `cutoff`. Pinned and snoozed ones are kept. */
  async idleTemporaryChats(cutoff: number): Promise<SessionRow[]> {
    const rows = await this.#appDb.db.selectFrom("sessions").selectAll()
      .where("temporary", "=", 1).where("ended_at", "is", null).where("pinned", "=", 0).where("snoozed_until", "is", null)
      .where("last_activity_at", "<", cutoff).execute();
    return rows.map((row) => SessionRowSchema.parse(row));
  }

  /** Permanently deletes a chat, all of its threads and everything saved for them. `files` are attachments nothing names anymore. */
  async deleteChat(session: SessionRow, rootHome: string): Promise<{ ids: string[]; files: string[] }> {
    const { account_id: account, chat_id: chat, source } = session;
    return this.#appDb.db.transaction().execute(async (trx) => {
      const store = new SessionStore({ ...this.#appDb, db: trx });
      const ids = await store.threadsOfChat(session);
      const attached = await store.#attachmentsIn(ids, join(rootHome, "attachments"));
      const keys = ids.flatMap((id) => [
        ...THREAD_KEYS.map((key) => `${key}:${id}`),
        ...["member_model", "nako_prompt"].map((key) => `${key}:${JSON.stringify([account, id])}`),
        ...["claude_cache", "claude_account"].map((key) => `${key}:${JSON.stringify([rootHome, id])}`),
      ]);
      if (chat) keys.push(`yolo:${source}:${account}:${chat}`, `worker-origin:${chat}`, googleHistory(account, chat));
      for (let i = 0; i < keys.length; i += 500) await trx.deleteFrom("kv").where("key", "in", keys.slice(i, i + 500)).execute();
      const refs = chat ? [...ids, chat] : ids;
      for (let i = 0; i < refs.length; i += 500) {
        const part = refs.slice(i, i + 500);
        await trx.deleteFrom("chat_group_members").where("chat", "in", part).execute();
        await trx.deleteFrom("chat_thread_meta").where("chat", "in", part).execute();
        await trx.deleteFrom("session_prs").where("session", "in", part).execute();
        await trx.updateTable("chat_groups").set({ lead_session: null }).where("lead_session", "in", part).execute();
        await trx.deleteFrom("turn_traces").where("session_id", "in", part).execute();
        await trx.deleteFrom("owner_requests").where("session_id", "in", part).execute();
        await trx.deleteFrom("reply_messages").where("session_id", "in", part).execute();
        await trx.deleteFrom("reply_votes").where((eb) => eb.or([
          eb("session_id", "in", part), eb.and([eb("platform", "=", "portal"), eb("channel", "in", part)]),
        ])).execute();
        // These log GitHub and Drive activity, so only the link to the chat goes.
        await trx.updateTable("platform_events").set({ session_id: null }).where("session_id", "in", part).execute();
        await trx.deleteFrom("sessions").where("id", "in", part).execute();
      }
      const files: string[] = [];
      for (const path of attached) if (!await store.#namesFile(path)) files.push(path);
      return { ids, files };
    });
  }

  async #attachmentsIn(ids: readonly string[], dir: string): Promise<Set<string>> {
    const paths = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const rows = await this.#appDb.db.selectFrom("messages").select("content")
        .where("session_id", "in", ids.slice(i, i + 500)).where("role", "=", "user").where("content", "like", "%attached%").execute();
      for (const { content } of rows) {
        for (const [, path] of (content ?? "").matchAll(ATTACHED_PATH)) {
          if (dirname(path!) === dir && /^[0-9a-f]{8}-/.test(basename(path!))) paths.add(path!);
        }
      }
    }
    return paths;
  }

  /** Whether any message still names an attachment. */
  async #namesFile(path: string): Promise<boolean> {
    const name = basename(path);
    // The random prefix is its own search token, so SQLite needn't scan every message.
    const token = `"${name.slice(0, 8)}"`;
    const found = await this.#appDb.db.selectFrom("messages").select("id")
      .$if(this.kind === "sqlite", (q) => q.where(sql<boolean>`id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${token})`))
      .where(sql<boolean>`${sql.ref("content")} LIKE ${`%${name.slice(0, 9)}%`}`).limit(1).executeTakeFirst();
    return found !== undefined;
  }

  async setSnoozedUntil(id: string, until: number | null): Promise<void> {
    await this.#appDb.db
      .updateTable("sessions")
      .set(until === null ? { snoozed_until: null } : { snoozed_until: until, archived: 0 })
      .where("id", "=", id)
      .execute();
  }

  async nextSnoozeAt(accountId = "default"): Promise<number | null> {
    let q = this.#appDb.db
      .selectFrom("sessions")
      .select((eb) => eb.fn.min("snoozed_until").as("next"))
      .where("source", "=", "portal")
      .where("ended_at", "is", null)
      .where("hidden", "=", 0)
      .where("archived", "=", 0)
      .where("snoozed_until", "is not", null);
    q = q.where(sessionAccount(accountId));
    const row = await q.executeTakeFirst();
    const raw = row?.next;
    return raw === null || raw === undefined ? null : Number(raw);
  }

  async wakeDueSnoozes(now: number, accountId = "default") {
    let q = this.#appDb.db
      .selectFrom("sessions")
      .select(["id", "title", "chat_id", "account_id", "parent_session_id", "source", "user_id"])
      .where("source", "=", "portal")
      .where("ended_at", "is", null)
      .where("hidden", "=", 0)
      .where("archived", "=", 0)
      .where("snoozed_until", "is not", null)
      .where("snoozed_until", "<=", now);
    q = q.where(sessionAccount(accountId));
    const due = await q.orderBy("snoozed_until", "asc").execute();
    if (!due.length) return [];
    const ids = due.map((r) => r.id);
    await this.#appDb.db
      .updateTable("sessions")
      .set({ snoozed_until: null, last_activity_at: now, woke_at: now })
      .where("id", "in", ids)
      .execute();
    return due;
  }

  async setPinned(id: string, pinned: boolean): Promise<void> {
    await this.#appDb.db
      .updateTable("sessions")
      .set({ pinned: pinned ? 1 : 0 })
      .where("id", "=", id)
      .execute();
  }

  async setSessionModel(id: string, model: string | null, provider: string | null): Promise<void> {
    await this.#appDb.db
      .updateTable("sessions")
      .set({ model, provider })
      .where("id", "=", id)
      .execute();
  }

  async appendMessage(input: AppendMessageInput): Promise<MessageRow> {
    const ts = input.timestamp ?? Date.now() / 1000;
    const isToolCall = input.role === "tool";

    const insert = async (trx: AppDatabase["db"]) => {
      const row = await trx
        .insertInto("messages")
        .values({
          session_id: input.sessionId,
          role: input.role,
          content: input.content ?? null,
          tool_call_id: input.toolCallId ?? null,
          tool_calls: input.toolCalls ?? null,
          tool_name: input.toolName ?? null,
          timestamp: ts,
          token_count: input.tokenCount ?? null,
          finish_reason: input.finishReason ?? null,
          reasoning: input.reasoning ?? null,
          reasoning_signature: input.reasoningSignature ?? null,
          prompt_images: input.promptImages ?? null,
          display_kind: input.displayKind ?? null,
          sender_type: input.sender?.type ?? null,
          sender_id: input.sender?.id ?? null,
          compacted: 0,
          active: input.active === false ? 0 : 1,
          observed: 0,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await trx
        .updateTable("sessions")
        .set({
          message_count: sql`message_count + 1`,
          tool_call_count: isToolCall ? sql`tool_call_count + 1` : sql`tool_call_count`,
          last_activity_at: ts,
        })
        .where("id", "=", input.sessionId)
        .execute();

      return MessageRowSchema.parse(row);
    };
    return tally("db write", () => this.db.isTransaction ? insert(this.db) : this.db.transaction().execute(insert));
  }

  async snapshotMessageImages(id: number, images: string): Promise<string> {
    await this.db.updateTable("messages").set({ prompt_images: images })
      .where("id", "=", id).where("prompt_images", "is", null).execute();
    const row = await this.db.selectFrom("messages").select("prompt_images").where("id", "=", id).executeTakeFirstOrThrow();
    return row.prompt_images ?? "[]";
  }

  async getMessages(sessionId: string, options?: { activeOnly?: boolean; limit?: number }): Promise<MessageRow[]> {
    let q = this.#appDb.db
      .selectFrom("messages")
      .selectAll()
      .where("session_id", "=", sessionId);
    if (options?.activeOnly) {
      q = q.where("active", "=", 1);
    }
    q = q.orderBy("id", "asc");
    if (options?.limit) {
      q = q.limit(options.limit);
    }
    const rows = await q.execute();
    return rows.map((r) => MessageRowSchema.parse(r));
  }

  /** Up to `limit` of a chat's rows by id: the last ones before `before` (the newest with none), or
   * the first ones from `after` on; oldest first. `more`: rows past the window remain that way. */
  async getMessageWindow(sessionId: string, window: { before: number | null; after: number | null; limit: number; kind?: "spoken" | "projected" | "prompt" | "publishedPrompt" }): Promise<{ rows: TranscriptRow[]; more: boolean }> {
    let q = this.db.selectFrom("messages").select(transcriptFields)
      .select(sql<string | null>`case when role = 'tool' then null else content end`.as("content"))
      .where("session_id", "=", sessionId).where("role", "in", ["assistant", "user", "tool"]);
    if (window.kind === "prompt" || window.kind === "publishedPrompt") q = q.where("role", "=", "user").where(nonblank("content"));
    if (window.kind === "prompt") q = q.where(eb => eb.or([eb("display_kind", "is", null), eb("display_kind", "<>", "turn_context")]));
    if (window.kind === "publishedPrompt" || window.kind === "spoken") q = q.where(eb => eb.or([eb("display_kind", "is", null), eb("display_kind", "in", ["", "steer", "failed_turn"])]));
    if (window.kind === "spoken") q = q.where("role", "!=", "tool").where(nonblank("content"));
    if (window.kind === "projected") q = q.where(eb => eb.or([eb("role", "=", "tool"), nonblank("content")]));
    if (window.after !== null) q = q.where("id", ">=", window.after).orderBy("id", "asc");
    else {
      if (window.before !== null) q = q.where("id", "<", window.before);
      q = q.orderBy("id", "desc");
    }
    const rows = (await q.limit(window.limit + 1).execute()).map(r => Object.assign(r, { id: Number(r.id), timestamp: Number(r.timestamp) }));
    const more = rows.length > window.limit;
    if (more) rows.pop();
    if (window.after === null) rows.reverse();
    return { rows, more };
  }

  async hasRowsBefore(session: string, before: number) {
    const row = await this.db.selectFrom("messages").select("id").where("session_id", "=", session)
      .where("role", "in", ["assistant", "user", "tool"]).where("id", "<", before).limit(1).executeTakeFirst();
    return Boolean(row);
  }

  async recentTools(session: string, from: number, limit: number): Promise<TranscriptRow[]> {
    const rows = await this.db.selectFrom("messages").select(transcriptFields)
      .select(sql<string>`substr(content, 1, 2000)`.as("content"))
      .where("session_id", "=", session).where("role", "=", "tool").where("id", ">=", from)
      .orderBy("id", "desc").limit(limit).execute();
    return rows.toReversed().map(r => Object.assign(r, { id: Number(r.id), timestamp: Number(r.timestamp) }));
  }

  /** markPosts leaves a Notifications prompt open until a reply whose next projected
   * row is not a tool. Only the roles on that boundary matter, including hidden rows. */
  async postTurnOpen(session: string, prompt: number, before: number) {
    const closed = await this.db.selectFrom("messages as a").select("a.id")
      .where("a.session_id", "=", session).where("a.role", "=", "assistant").where(nonblank("a.content"))
      .where("a.id", ">", prompt).where("a.id", "<", before)
      .where(sql<boolean>`coalesce((select n.role from messages n where n.session_id = a.session_id and n.id > a.id
        and (n.role = 'tool' or (n.role in ('user','assistant') and ${nonblank("n.content")})) order by n.id limit 1), '') <> 'tool'`)
      .limit(1).executeTakeFirst();
    return !closed;
  }

  async toolCallBefore(session: string, before: number, id: string) {
    let query = this.db.selectFrom("messages").select(["id", "tool_calls"]).where("session_id", "=", session)
      .where("role", "=", "assistant").where("tool_calls", "is not", null).orderBy("id", "desc");
    if (this.kind === "sqlite") {
      query = query.where(sql<boolean>`exists (select 1 from json_each(case when json_valid(tool_calls) then tool_calls else '[]' end) c
        where c.type = 'object' and coalesce(nullif(c.value ->> 'id', ''), c.value ->> 'call_id') = ${id})`);
    }
    // Imported Postgres rows can contain malformed JSON. Decode just the call column in batches.
    for (;;) {
      const limit = this.kind === "sqlite" ? 1 : 64;
      const rows = await query.where("id", "<", before).limit(limit).execute();
      for (const row of rows) if (storedToolCalls(row.tool_calls).some(c => c.id === id)) return row.tool_calls;
      if (rows.length < limit) return null;
      before = Number(rows.at(-1)!.id);
    }
  }

  /** The newest time among the rows a transcript shows: tool rows, and prompts or replies with text. */
  async lastShownTimestamp(sessionId: string): Promise<number | null> {
    const row = await this.db.selectFrom("messages").select("timestamp").where("session_id", "=", sessionId)
      .where("role", "in", ["user", "assistant", "tool"]).where(eb => eb.or([eb("role", "=", "tool"), nonblank("content")]))
      .orderBy("timestamp", "desc").limit(1).executeTakeFirst();
    return row ? Number(row.timestamp) : null;
  }

  async markMessagesCompacted(sessionId: string, upToMessageId: number, summaryContent: string, preserve: number[] = [], foldedSummaries: number[] = []): Promise<void> {
    const ts = Date.now() / 1000;
    await this.#appDb.db.transaction().execute(async (trx) => {
      let update = trx.updateTable("messages").set({ active: 0, compacted: 1 })
        .where("session_id", "=", sessionId).where("active", "=", 1)
        .where(eb => foldedSummaries.length
          ? eb.or([eb("id", "<=", upToMessageId), eb("id", "in", foldedSummaries)])
          : eb("id", "<=", upToMessageId));
      if (preserve.length) update = update.where("id", "not in", preserve);
      await update.execute();

      await trx
        .insertInto("messages")
        .values({
          session_id: sessionId,
          role: "system",
          content: `[Compacted conversation summary]\n${summaryContent}`,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: ts,
          token_count: null,
          finish_reason: "compaction",
          reasoning: null,
          compacted: 0,
          active: 1,
          observed: 0,
        })
        .execute();
    });
  }

  async recordUsage(input: {
    sessionId: string;
    model: string;
    provider: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    estimatedCostUsd?: number;
    /** False for a prompt no cache could hold, like a compaction summary; it stays out of the Portal cache rate. */
    cacheable?: boolean;
  }): Promise<void> {
    const now = Date.now() / 1000;
    const cacheRead = input.cacheReadTokens ?? 0;
    const cacheWrite = input.cacheWriteTokens ?? 0;
    const reasoning = input.reasoningTokens ?? 0;
    const cost = input.estimatedCostUsd ?? 0;

    await tally("db write", () => this.#appDb.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("sessions")
        .set({
          input_tokens: sql`input_tokens + ${input.inputTokens}`,
          output_tokens: sql`output_tokens + ${input.outputTokens}`,
          cache_read_tokens: sql`cache_read_tokens + ${cacheRead}`,
          cache_write_tokens: sql`cache_write_tokens + ${cacheWrite}`,
          reasoning_tokens: sql`reasoning_tokens + ${reasoning}`,
          last_activity_at: now,
        })
        .where("id", "=", input.sessionId)
        .execute();

      await trx.deleteFrom("portal_cache_usage").where("recorded_at", "<", now - SIX_HOURS).execute();
      if (input.inputTokens > 0 && input.cacheReadTokens !== undefined && input.cacheable !== false) {
        await sql`INSERT INTO portal_cache_usage (profile_name, provider, recorded_at, input_tokens, cache_read_tokens)
          SELECT account_id, ${input.provider}, ${now}, ${input.inputTokens}, ${cacheRead}
          FROM sessions WHERE id = ${input.sessionId} AND source = 'portal'`.execute(trx);
      }

      await trx
        .insertInto("session_model_usage")
        .values({
          session_id: input.sessionId,
          model: input.model,
          provider: input.provider,
          api_call_count: 1,
          input_tokens: input.inputTokens,
          output_tokens: input.outputTokens,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          reasoning_tokens: reasoning,
          estimated_cost_usd: cost,
          first_seen: now,
          last_seen: now,
        })
        .onConflict((oc) =>
          oc.columns(["session_id", "model", "provider"]).doUpdateSet({
            api_call_count: sql`session_model_usage.api_call_count + 1`,
            input_tokens: sql`session_model_usage.input_tokens + ${input.inputTokens}`,
            output_tokens: sql`session_model_usage.output_tokens + ${input.outputTokens}`,
            cache_read_tokens: sql`session_model_usage.cache_read_tokens + ${cacheRead}`,
            cache_write_tokens: sql`session_model_usage.cache_write_tokens + ${cacheWrite}`,
            reasoning_tokens: sql`session_model_usage.reasoning_tokens + ${reasoning}`,
            estimated_cost_usd: sql`session_model_usage.estimated_cost_usd + ${cost}`,
            last_seen: now,
          }),
        )
        .execute();
    }));
  }

  async portalCacheRates(accountId = "default") {
    const now = Date.now() / 1000;
    const rows = await this.#appDb.db.selectFrom("portal_cache_usage")
      .select(["provider", sql<number>`sum(cache_read_tokens)`.as("cached"), sql<number>`sum(input_tokens)`.as("inputs")])
      .where("profile_name", "=", accountId)
      .where("recorded_at", ">=", now - SIX_HOURS)
      .where("recorded_at", "<=", now)
      .groupBy("provider")
      .execute();
    return rows.map(row => ({ provider: row.provider, rate: Number(row.cached) / Number(row.inputs) }));
  }

  async getUsageSummary(): Promise<SessionUsageRow[]> {
    const rows = await this.#appDb.db
      .selectFrom("session_model_usage")
      .selectAll()
      .orderBy("last_seen", "desc")
      .execute();
    return rows.map((r) => SessionUsageRowSchema.parse(r));
  }

  /** Leaves out temporary chats, except `chatId` searching itself. */
  async searchMessages(query: string, options?: { limit?: number; includeArchived?: boolean; accountId?: string; source?: string; spokenOnly?: boolean; excludeMachines?: boolean; chatId?: string }): Promise<SearchHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = Math.min(Math.max(options?.limit ?? 20, 1), 100);
    const includeArchived = options?.includeArchived ?? true;
    const accountFilter = sessionAccount(options?.accountId, "s");
    const sourceFilter = options?.source ? sql`AND s.source = ${options.source}` : sql``;
    const privacyFilter = options?.excludeMachines ? sql`AND (s.source <> 'portal' OR coalesce(s.chat_id, '') NOT LIKE ${MACHINE_CHAT_PREFIX + "%"})` : sql``;
    const temporaryFilter = sql`AND (s.temporary = 0 OR s.chat_id = ${options?.chatId ?? ""})`;
    const googleFilter = sql`(s.source <> 'portal' OR (COALESCE(s.chat_id, '') NOT LIKE ${`${GOOGLE_CHAT}%`}
      AND NOT EXISTS (SELECT 1 FROM kv WHERE key = ${GOOGLE_HISTORY} || s.account_id || ':' || s.chat_id)))`;
    // Filter by role only. User rows can include injected turn context.
    const roleFilter = options?.spokenOnly ? sql`AND m.role IN ('user', 'assistant')` : sql``;

    let rows: z.infer<typeof SearchHitRowSchema>[];
    if (this.#appDb.kind === "sqlite") {
      // Escape FTS5 special operators by wrapping tokens in quotes.
      const ftsQuery = trimmed
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t.replaceAll('"', '""')}"`)
        .join(" ");
      rows = await queryRows(
        this.#appDb.db,
        sql`
          SELECT m.session_id, s.title, s.source, s.archived, m.role, m.content, m.timestamp
          FROM messages_fts f
          JOIN messages m ON m.id = f.rowid
          JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ${ftsQuery}
            AND ${listedSession("s")}
            AND ${googleFilter}
            AND (${includeArchived ? 1 : 0} = 1 OR s.archived = 0)
            AND ${accountFilter}
            ${sourceFilter}
            ${privacyFilter}
            ${temporaryFilter}
            ${roleFilter}
          ORDER BY m.timestamp DESC
          LIMIT ${limit}
        `,
        SearchHitRowSchema,
      );
    } else {
      rows = await queryRows(
        this.#appDb.db,
        sql`
          SELECT m.session_id, s.title, s.source, s.archived, m.role, m.content, m.timestamp
          FROM messages m
          JOIN sessions s ON s.id = m.session_id
          WHERE to_tsvector('english', COALESCE(m.content, '')) @@ websearch_to_tsquery('english', ${trimmed})
            AND ${listedSession("s")}
            AND ${googleFilter}
            AND (${includeArchived ? 1 : 0} = 1 OR s.archived = 0)
            AND ${accountFilter}
            ${sourceFilter}
            ${privacyFilter}
            ${temporaryFilter}
            ${roleFilter}
          ORDER BY m.timestamp DESC
          LIMIT ${limit}
        `,
        SearchHitRowSchema,
      );
    }

    return rows.map((r) => ({
      sessionId: r.session_id,
      title: r.title,
      source: r.source,
      archived: r.archived !== 0,
      role: r.role,
      snippet: excerpt(r.content ?? "", trimmed),
      timestamp: r.timestamp,
    }));
  }

  async sessionPrompt(sessionId: string, accountId: string, version: number, build?: () => string) {
    const key = `nako_prompt:${JSON.stringify([accountId, sessionId])}`;
    let saved = await this.getKv(key);
    if (saved === null && build) {
      // Freeze revision and text together. Only the successor gets a new snapshot.
      await this.db.insertInto("kv").values({ key, value: `nako-prompt:${version}\n${build()}` })
        .onConflict(oc => oc.column("key").doNothing()).execute();
      saved = (await this.db.selectFrom("kv").select("value").where("key", "=", key).executeTakeFirstOrThrow()).value;
    }
    if (saved === null) return { systemPrompt: "", stale: false };
    const header = /^nako-prompt:(\d+)\n/.exec(saved);
    const stale = Number(header?.[1] ?? 0) < version;
    return { systemPrompt: stale && build ? build() : saved.slice(header?.[0].length ?? 0), stale };
  }

  async claimClaudeAccount(key: string, first: string, eligible: string[]): Promise<string> {
    // Another gateway may have claimed this chat since the caller read its binding.
    const row = await this.db.insertInto("kv").values({ key, value: first })
      .onConflict(oc => oc.column("key").doUpdateSet({
        value: sql<string>`case when kv.value in (${sql.join(eligible)}) then kv.value else excluded.value end`,
      }))
      .returning("value").executeTakeFirstOrThrow();
    return row.value;
  }

  /** Saves a finished turn's timing with one row per step, and drops traces older than 30 days. */
  async saveTrace(turn: Omit<TurnTraceRow, "id">, spans: Array<Omit<TurnSpanRow, "turn_id">>): Promise<void> {
    await this.#appDb.db.transaction().execute(async (trx) => {
      const { account_id, ...fields } = turn;
      const { id } = await trx.insertInto("turn_traces").values({ ...fields, profile: account_id }).returning("id").executeTakeFirstOrThrow();
      // SQLite caps bound parameters per statement, so long turns go in chunks.
      for (let i = 0; i < spans.length; i += 100) {
        await trx.insertInto("turn_spans").values(spans.slice(i, i + 100).map((span) => Object.assign({ turn_id: Number(id) }, span))).execute();
      }
      const cutoff = turn.started_at - 30 * 86_400;
      await trx.deleteFrom("turn_spans").where("turn_id", "in", trx.selectFrom("turn_traces").select("id").where("started_at", "<", cutoff)).execute();
      await trx.deleteFrom("turn_traces").where("started_at", "<", cutoff).execute();
    });
  }

  async listTraces(options?: { sessionId?: string; limit?: number; since?: number; source?: string; accountId?: string; before?: number }): Promise<TurnTraceRow[]> {
    let q = this.#appDb.db.selectFrom("turn_traces").selectAll();
    if (options?.sessionId) q = q.where("session_id", "=", options.sessionId);
    q = q.where("profile", "=", options?.accountId ?? "default");
    if (options?.before) q = q.where("started_at", "<", options.before);
    if (options?.since) q = q.where("started_at", ">=", options.since);
    if (options?.source) q = q.where("source", "=", options.source);
    const rows = await q.orderBy("started_at", "desc").limit(options?.limit ?? 20).execute();
    return rows.map((r) => TurnTraceRowSchema.parse({ ...r, account_id: r.profile }));
  }

  async traceSpans(turnIds: number[]): Promise<TurnSpanRow[]> {
    if (turnIds.length === 0) return [];
    const rows: unknown[] = [];
    // SQLite caps bound parameters per statement, so many turns are read in chunks.
    for (let i = 0; i < turnIds.length; i += 500) {
      rows.push(...await this.#appDb.db.selectFrom("turn_spans").selectAll().where("turn_id", "in", turnIds.slice(i, i + 500)).orderBy("turn_id").orderBy("start_ms").execute());
    }
    return rows.map((r) => TurnSpanRowSchema.parse(r));
  }

  async getKv(key: string): Promise<string | null> {
    const row = await this.#appDb.db
      .selectFrom("kv")
      .select("value")
      .where("key", "=", key)
      .executeTakeFirst();
    return row ? row.value : null;
  }

  async kvWithPrefix(prefix: string): Promise<Array<{ key: string; value: string }>> {
    return this.#appDb.db.selectFrom("kv").select(["key", "value"]).where("key", "like", `${prefix}%`).execute();
  }

  async deleteKv(key: string): Promise<void> {
    await this.#appDb.db.deleteFrom("kv").where("key", "=", key).execute();
  }

  async setKv(key: string, value: string): Promise<void> {
    await this.#appDb.db
      .insertInto("kv")
      .values({ key, value })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
      .execute();
  }

  /** Full-text search over portal chats, collapsing handed-off lineage hits onto each chat's live session. */
  async searchPortalSessions(
    query: string,
    accountId = "default",
    limit = 20,
  ): Promise<Array<{ id: string; title: string; snippet: string; archived: boolean; snoozed_until: number | null; at: number }>> {
    const trimmed = String(query ?? "").trim();
    if (Array.from(trimmed).length < 2) return [];
    const portal = await this.searchMessages(trimmed, { limit: 100, accountId, source: "portal", spokenOnly: true });
    const ids = [...new Set(portal.map((h) => h.sessionId))];
    if (ids.length === 0) return [];
    const resolved = await this.liveSessionsOf(ids, {
      source: "portal",
      accountId,
    });
    if (resolved.size === 0) return [];
    const liveIds = [...new Set(resolved.values())];
    const liveRows = await this.#appDb.db
      .selectFrom("sessions")
      .select(["id", "title", "parent_session_id", "account_id", "chat_id", "source", "user_id", "archived", "snoozed_until"])
      .where("id", "in", liveIds)
      .execute();
    const liveById = new Map(liveRows.map((r) => [r.id, r]));
    const titles = await this.displayTitles(liveRows);
    const seen = new Set<string>();
    const out: Array<{ id: string; title: string; snippet: string; archived: boolean; snoozed_until: number | null; at: number }> = [];
    for (const hit of portal) {
      const liveId = resolved.get(hit.sessionId);
      if (!liveId || seen.has(liveId)) continue;
      const live = liveById.get(liveId);
      if (!live) continue;
      seen.add(liveId);
      out.push({
        id: liveId,
        title: titles.get(liveId)!,
        snippet: hit.snippet.replace(/\s+/g, " ").trim(),
        archived: live.archived !== 0,
        snoozed_until: live.snoozed_until ?? null,
        at: hit.timestamp,
      });
      if (out.length >= limit) break;
    }
    return out;
  }
}
