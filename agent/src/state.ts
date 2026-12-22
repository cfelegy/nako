/**
 * Public storage API for the Portal application layer: chat groups, thread meta, PR links, model picks,
 * and the session reads Portal serves while no gateway is connected. Opens the agent's unified database
 * directly (SQLite or Postgres), so offline reads need no network hop.
 */
import type { Database as BunSqlite } from "bun:sqlite";
import { join } from "node:path";
import { resolveDatabaseTarget } from "./config/index.ts";
import { ChatBindings } from "./db/bindings.ts";
import { openDatabase, type AppDatabase } from "./db/database.ts";
import { migratePortalStateFromSqlite, PortalStateStore, type PortalStateOptions } from "./db/portal-state.ts";
import type { SessionRow } from "./db/schemas.ts";
import { sql } from "kysely";
import { GOOGLE_CHAT, GOOGLE_HISTORY } from "./db/work.ts";
import { SessionStore } from "./db/sessions.ts";
import { hasMediaLine } from "./transcript/media.ts";
import { readThreadPage, readThreadStatus } from "./transcript/thread-page.ts";

export type { AppDatabase } from "./db/database.ts";
export type { Group, ModelPreset, PortalStateOptions, SessionPr, ThreadMeta } from "./db/portal-state.ts";
export type { SessionRow } from "./db/schemas.ts";

/** Portal-owned rows in the agent database, without the raw query handle. */
export type PortalState = Omit<PortalStateStore, "db">;

/** Portal can read sessions, update metadata and hide Google chats. */
export type SessionReads = Pick<
  SessionStore,
  "kvWithPrefix" | "getKv" | "setKv" | "getSession" | "liveSession" | "chatsOf" | "liveSessionsOf" | "displayTitle" | "displayTitles" | "searchPortalSessions"
> & {
  hideGoogleChats(accountId: string): Promise<void>;
  hasExport(session: string, path: string, row?: number): Promise<boolean>;
  legacyUploads(id: string, rootHome: string): Promise<string | null>;
  /** A transcript page of the chat's live session, with `moved_to` when the session was handed off. */
  threadPage(row: SessionRow, before: number | null, since: number | null): Promise<Awaited<ReturnType<typeof readThreadPage>> & { moved_to?: string }>;
  /** Live turn status of the chat's live session. */
  threadStatus(row: SessionRow, last: number, tools: number): ReturnType<typeof readThreadStatus>;
};

export type AgentState = {
  readonly bindings: ChatBindings;
  readonly portalState: PortalState;
  readonly sessions: SessionReads;
  close(): Promise<void>;
};

export type OpenStateOptions = PortalStateOptions & {
  /** Legacy portal.db whose groups, thread meta, PR links and model picks are copied in once. */
  portalDb?: BunSqlite;
};

/** Resolve the same database target as the agent for this root home. */
export function stateTarget(rootHome: string): string {
  return resolveDatabaseTarget(rootHome);
}

export function attachmentsDir(rootHome: string): string {
  return join(rootHome, "attachments");
}

function sessionReads(store: SessionStore): SessionReads {
  return {
    hideGoogleChats: async accountId => {
      await store.db.updateTable("sessions").set({ hidden: 1 }).where("account_id", "=", accountId)
        .where("source", "=", "portal").where(eb => eb.or([
          eb("chat_id", "like", `${GOOGLE_CHAT}%`),
          eb.exists(eb.selectFrom("kv").select("key").where("key", "=", sql<string>`${GOOGLE_HISTORY} || sessions.account_id || ':' || sessions.chat_id`)),
        ])).execute();
    },
    hasExport: async (session, path, row) => {
      let query = store.db.selectFrom("messages").select("content").where("session_id", "=", session)
        .where("role", "=", "assistant").where("display_kind", "is", null);
      query = row === undefined ? query.where("content", "like", `%MEDIA:${path}%`) : query.where("id", "=", row);
      const messages = await query.orderBy("id", "desc").limit(10).execute();
      return messages.some(({ content }) => content && hasMediaLine(content, path));
    },
    legacyUploads: async (id, rootHome) => {
      // Old upload markers still name files under the original home. Never take that home from the message.
      const row = await store.db.selectFrom("sessions").select("profile_name").where("id", "=", id)
        .where("account_id", "=", "default").where("source", "=", "portal")
        .where(eb => eb.or([eb("user_id", "is", null), eb("user_id", "!=", "member")])).executeTakeFirst();
      const name = row?.profile_name;
      if (!name || name === "default" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) return null;
      return join(rootHome, "profiles", name, "attachments");
    },
    kvWithPrefix: prefix => store.kvWithPrefix(prefix),
    getKv: (key) => store.getKv(key),
    setKv: (key, value) => store.setKv(key, value),
    getSession: (id) => store.getSession(id),
    liveSession: (idOrRow) => store.liveSession(idOrRow),
    chatsOf: (ids, options) => store.chatsOf(ids, options),
    liveSessionsOf: (refs, options) => store.liveSessionsOf(refs, options),
    displayTitle: (row) => store.displayTitle(row),
    displayTitles: (rows) => store.displayTitles(rows),
    searchPortalSessions: (query, accountId, limit) => store.searchPortalSessions(query, accountId, limit),
    threadPage: async (row, before, since) => {
      const target = (await store.liveSession(row)) ?? row;
      const page = await readThreadPage(store, target, before, since);
      return target.id !== row.id ? { ...page, moved_to: target.id } : page;
    },
    threadStatus: async (row, last, tools) => readThreadStatus(store, (await store.liveSession(row)) ?? row, last, tools),
  };
}

/** Opens the agent database at `target` and runs the one-time idempotent portal.db migration. */
export async function openState(target: string, options: OpenStateOptions = {}): Promise<AgentState> {
  const appDb = await openDatabase(target);
  const portalState = new PortalStateStore(appDb, options);
  if (options.portalDb) {
    try {
      await migratePortalStateFromSqlite(options.portalDb, portalState);
    } catch (error) {
      console.warn("portal: migrating legacy portal.db state failed:", error);
    }
  }
  return { ...stateStores(appDb, portalState), close: () => appDb.close() };
}

/** State over a database the caller already opened and keeps owning (test fixtures). */
export function stateForDatabase(appDb: AppDatabase, options: PortalStateOptions = {}): AgentState {
  return { ...stateStores(appDb, new PortalStateStore(appDb, options)), close: async () => {} };
}

function stateStores(appDb: AppDatabase, portalState: PortalStateStore) {
  const store = new SessionStore(appDb);
  return {
    portalState,
    bindings: new ChatBindings(store), sessions: sessionReads(store),
  };
}
