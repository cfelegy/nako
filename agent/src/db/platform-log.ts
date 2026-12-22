/**
 * Integration events recorded for search and analysis. Transport events append as they arrive,
 * including late backfills. Integrations can also maintain searchable items through putItem.
 */
import { sql } from "kysely";
import type { Database } from "./schemas.ts";
import type { SessionStore } from "./sessions.ts";

/**
 * `message`, `edited` and `deleted` are other people's messages; `sent`, `edited` and `deleted` with
 * the bot as the user are its own, whatever posted them (a reply, cron, send_message, a note).
 */
export type PlatformEventKind = "message" | "edited" | "deleted" | "decision" | "sent" | "reaction_added" | "reaction_removed";

export type PlatformEvent = {
  platform: string;
  kind: PlatformEventKind;
  channel: string;
  /** The platform's id for the message this row is about: the incoming message, or the one Nako sent. */
  messageId?: string | null;
  threadId?: string | null;
  userId?: string | null;
  userName?: string | null;
  text?: string | null;
  /** A decision's outcome, or a reaction's emoji. */
  detail?: string | null;
  reason?: string | null;
  /** The message a decision or reaction is about, or that a reply answered. */
  targetId?: string | null;
  sessionId?: string | null;
  raw?: unknown;
};

export class PlatformLog {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  /** Adds one row; a failed write is logged and never fails the message it describes. */
  async record(event: PlatformEvent): Promise<void> {
    try {
      await this.#store.db.insertInto("platform_events").values({
        at: Date.now() / 1000, profile: "default", platform: event.platform, kind: event.kind, channel: event.channel,
        message_id: event.messageId ?? null, thread_id: event.threadId ?? null, user_id: event.userId ?? null,
        user_name: event.userName ?? null, text: event.text ?? null, detail: event.detail ?? null, reason: event.reason ?? null,
        target_id: event.targetId ?? null, session_id: event.sessionId ?? null,
        raw: event.raw === undefined ? null : JSON.stringify(event.raw),
      }).execute();
    } catch (error) {
      console.error(`${event.platform}: saving a ${event.kind} to the platform log failed`, error);
    }
  }

  /** Adds or replaces one item an integration keeps searchable; only items added this way are ever replaced. */
  async putItem(item: ContextItem): Promise<void> {
    const values = {
      user_id: item.userId ?? null, user_name: item.userName ?? null, text: item.text, thread_id: item.thread ?? null,
      session_id: item.sessionId ?? null, raw: item.raw === undefined ? null : JSON.stringify(item.raw),
    };
    const key = { profile: "default", platform: item.source, channel: item.channel, message_id: item.id, kind: "context_item" };
    await this.#store.db.transaction().execute(async trx => {
      // SQLite serializes writers. On Postgres also serialize the first two puts of a new key.
      if (this.#store.kind === "postgres") await sql`SELECT pg_advisory_xact_lock(hashtext(${JSON.stringify(key)}))`.execute(trx);
      const updated = await trx.updateTable("platform_events").set(values).where(eb => eb.and(key)).executeTakeFirst();
      if (updated.numUpdatedRows) return;
      await trx.insertInto("platform_events").values({
        ...key, ...values, at: Date.now() / 1000, detail: null, reason: null, target_id: null,
      }).execute();
    });
  }

  /** Takes an item added with putItem out of search; transport history is never removed. */
  async removeItem(source: string, channel: string, id: string): Promise<void> {
    await this.#store.db.deleteFrom("platform_events").where(eb => eb.and({
      profile: "default", platform: source, channel, message_id: id, kind: "context_item",
    })).execute();
  }

  /** Rows matching every filter given, newest first by when they happened; `before` pages back from a row id. */
  async query(filters: LogFilters = {}): Promise<LogRow[]> {
    let q = this.#store.db.selectFrom("platform_events").selectAll().where("profile", "=", "default");
    if (filters.platform) q = q.where("platform", "in", [filters.platform].flat());
    if (filters.channel) q = q.where("channel", "=", filters.channel);
    if (filters.thread) q = q.where((eb) => eb.or([eb("thread_id", "=", filters.thread!), eb("message_id", "=", filters.thread!)]));
    if (filters.user) q = q.where("user_id", "=", filters.user);
    if (filters.kinds?.length) q = q.where("kind", "in", filters.kinds);
    if (filters.text) q = q.where(sql<boolean>`lower(text) like ${`%${filters.text.toLowerCase()}%`}`);
    if (filters.since !== undefined) q = q.where("at", ">=", filters.since);
    if (filters.until !== undefined) q = q.where("at", "<", filters.until);
    if (filters.before !== undefined) {
      // Backfilled rows arrive after newer live ones, so paging follows time, with the id breaking ties.
      const mark = await this.#store.db.selectFrom("platform_events").select(["at", "id"]).where("id", "=", filters.before).executeTakeFirst();
      if (mark) q = q.where((eb) => eb.or([eb("at", "<", mark.at), eb.and([eb("at", "=", mark.at), eb("id", "<", mark.id)])]));
    }
    const rows = await q.orderBy("at", "desc").orderBy("id", "desc").limit(filters.limit ?? 50).execute();
    return rows.map(logRow);
  }

  /** Up to 500 logged events for or targeting this message, oldest first. */
  async message(platform: string, channel: string, messageId: string): Promise<LogRow[]> {
    const rows = await this.#store.db.selectFrom("platform_events").selectAll()
      .where("profile", "=", "default").where("platform", "=", platform).where("channel", "=", channel)
      .where((eb) => eb.or([eb("message_id", "=", messageId), eb("target_id", "=", messageId)]))
      .orderBy("at", "asc").orderBy("id", "asc").limit(500).execute();
    return rows.map(logRow);
  }
}

/** One item an integration keeps searchable, addressed by source, channel and its id there. */
export type ContextItem = {
  source: string;
  channel: string;
  id: string;
  text: string;
  thread?: string | null;
  userId?: string | null;
  userName?: string | null;
  sessionId?: string | null;
  raw?: unknown;
};

/** A stored row without its raw event, with numbers as numbers whichever database it came from. */
function logRow(row: Omit<Database["platform_events"], "id" | "backfilled"> & { id: unknown; backfilled: unknown }): LogRow {
  return {
    id: Number(row.id), at: Number(row.at), platform: row.platform, kind: row.kind, channel: row.channel,
    message_id: row.message_id, thread_id: row.thread_id, user_id: row.user_id, user_name: row.user_name, text: row.text,
    detail: row.detail, reason: row.reason, target_id: row.target_id, session_id: row.session_id, backfilled: Number(row.backfilled) === 1,
  };
}

export type LogFilters = {
  platform?: string | string[]; channel?: string; thread?: string; user?: string; kinds?: PlatformEventKind[]; text?: string;
  since?: number; until?: number; before?: number; limit?: number;
};

export type LogRow = {
  id: number; at: number; platform: string; kind: string; channel: string; message_id: string | null;
  thread_id: string | null; user_id: string | null; user_name: string | null; text: string | null; detail: string | null;
  reason: string | null; target_id: string | null; session_id: string | null; backfilled: boolean;
};
