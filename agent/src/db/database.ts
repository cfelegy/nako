import { Database as BunSqlite, type SQLQueryBindings } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresDialect,
  type QueryResult,
  type RawBuilder,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
} from "kysely";
import { Pool } from "pg";
import type { z } from "zod";
import type { Database } from "./schemas.ts";
import { backfillMessageSenders } from "./message-senders.ts";

export type DbDialectKind = "sqlite" | "postgres";

export type AppDatabase = {
  readonly kind: DbDialectKind;
  readonly db: Kysely<Database>;
  close: () => Promise<void>;
};

class BunSqliteConnection implements DatabaseConnection {
  readonly #db: BunSqlite;

  constructor(db: BunSqlite) {
    this.#db = db;
  }

  executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const stmt = this.#db.query(compiledQuery.sql);
    const params = compiledQuery.parameters as SQLQueryBindings[];
    if (stmt.columnNames.length > 0) {
      const rows = stmt.all(...params) as R[];
      return Promise.resolve({ rows });
    }
    const result = stmt.run(...params);
    return Promise.resolve({
      numAffectedRows: BigInt(result.changes),
      insertId: BigInt(result.lastInsertRowid),
      rows: [],
    });
  }

  async *streamQuery<R>(compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    const stmt = this.#db.query(compiledQuery.sql);
    const params = compiledQuery.parameters as SQLQueryBindings[];
    for (const row of stmt.iterate(...params)) {
      yield { rows: [row as R] };
    }
  }
}

class BunSqliteDriver implements Driver {
  readonly #db: BunSqlite;
  readonly #connection: BunSqliteConnection;
  #lock: Promise<void> = Promise.resolve();
  #releaseLock: (() => void) | null = null;

  constructor(path: string, readonly = false) {
    if (readonly) {
      this.#db = new BunSqlite(path, { readonly: true });
      this.#db.run("PRAGMA busy_timeout = 10000");
      this.#connection = new BunSqliteConnection(this.#db);
      return;
    }
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.#db = new BunSqlite(path, { create: true });
    if (path !== ":memory:" && existsSync(path)) {
      chmodSync(path, 0o600);
    }
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA synchronous = NORMAL");
    this.#db.run("PRAGMA busy_timeout = 10000");
    this.#db.run("PRAGMA foreign_keys = ON");
    this.#connection = new BunSqliteConnection(this.#db);
  }

  init(): Promise<void> {
    return Promise.resolve();
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    const previous = this.#lock;
    let release!: () => void;
    this.#lock = new Promise<void>((res) => {
      release = res;
    });
    await previous;
    this.#releaseLock = release;
    return this.#connection;
  }

  async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("begin"));
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("commit"));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("rollback"));
  }

  releaseConnection(): Promise<void> {
    const release = this.#releaseLock;
    this.#releaseLock = null;
    release?.();
    return Promise.resolve();
  }

  destroy(): Promise<void> {
    this.#db.close();
    return Promise.resolve();
  }
}

// A short-lived sample per reported Portal request. Both engines support these types.
const PORTAL_CACHE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS portal_cache_usage (
    profile_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    recorded_at DOUBLE PRECISION NOT NULL,
    input_tokens BIGINT NOT NULL,
    cache_read_tokens BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_portal_cache_window ON portal_cache_usage(profile_name, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_portal_cache_expiry ON portal_cache_usage(recorded_at)`,
];

// Agent-owned chat groups, thread metadata, and PR links shared with Portal (SQLite + Postgres).
const PORTAL_STATE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS owner_requests (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin TEXT NOT NULL,
    requester TEXT NOT NULL, place TEXT NOT NULL, ask TEXT NOT NULL,
    created DOUBLE PRECISION NOT NULL, expires DOUBLE PRECISION,
    decision TEXT, response TEXT, answered DOUBLE PRECISION,
    delivery TEXT, attempt DOUBLE PRECISION, handback TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS owner_requests_pending ON owner_requests(decision, expires)`,
  `CREATE INDEX IF NOT EXISTS owner_requests_outbox ON owner_requests(delivery, attempt)`,
  `CREATE TABLE IF NOT EXISTS chat_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    lead_session TEXT,
    created_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_group_members (
    chat TEXT PRIMARY KEY,
    group_id TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_thread_meta (
    chat TEXT PRIMARY KEY,
    task_state TEXT,
    summary TEXT NOT NULL DEFAULT '',
    links_json TEXT NOT NULL DEFAULT '[]',
    updated_at DOUBLE PRECISION NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS session_prs (
    session TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    base TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'open',
    linked_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (session, repo, number)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chat_group_members_group ON chat_group_members(group_id)`,
  `CREATE INDEX IF NOT EXISTS idx_session_prs_pr ON session_prs(repo, number)`,
];

const SQLITE_SCHEMA_STATEMENTS = [
  ...PORTAL_CACHE_SCHEMA,
  ...PORTAL_STATE_SCHEMA,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    user_id TEXT,
    chat_id TEXT,
    chat_type TEXT,
    thread_id TEXT,
    display_name TEXT,
    model TEXT,
    provider TEXT,
    system_prompt TEXT,
    parent_session_id TEXT,
    started_at REAL NOT NULL,
    ended_at REAL,
    end_reason TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    cwd TEXT,
    title TEXT,
    last_activity_at REAL,
    last_activity_description TEXT,
    git_branch TEXT,
    profile_name TEXT DEFAULT 'default',
    archived INTEGER NOT NULL DEFAULT 0,
    auto_archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    temporary INTEGER NOT NULL DEFAULT 0,
    snoozed_until REAL,
    woke_at REAL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_source_activity ON sessions(source, archived, last_activity_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_chat_id ON sessions(source, chat_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    timestamp REAL NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_signature TEXT,
    prompt_images TEXT,
    display_kind TEXT,
    sender_type TEXT,
    sender_id TEXT,
    compacted INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    observed INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session_time ON messages(session_id, timestamp)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content, content='messages', content_rowid='id')`,
  `CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, ''));
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, COALESCE(old.content, ''));
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, COALESCE(old.content, ''));
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, COALESCE(new.content, ''));
  END`,
  `CREATE TABLE IF NOT EXISTS session_model_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    first_seen REAL,
    last_seen REAL,
    PRIMARY KEY (session_id, model, provider)
  )`,
  `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS turn_traces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at REAL NOT NULL,
    duration_ms REAL NOT NULL,
    outcome TEXT NOT NULL,
    status TEXT,
    provider TEXT,
    model TEXT,
    rounds INTEGER NOT NULL DEFAULT 0,
    history_messages INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    max_loop_lag_ms REAL NOT NULL DEFAULT 0,
    version TEXT,
    error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_turn_traces_started ON turn_traces(started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_turn_traces_session ON turn_traces(session_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS turn_spans (
    turn_id INTEGER NOT NULL REFERENCES turn_traces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    round INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_ms REAL NOT NULL,
    duration_ms REAL NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    max_ms REAL,
    attrs TEXT,
    PRIMARY KEY (turn_id, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_turn_spans_name ON turn_spans(name)`,
  `CREATE TABLE IF NOT EXISTS reply_messages (
    platform TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    row_id INTEGER,
    PRIMARY KEY (platform, channel, message_id)
  )`,
  `CREATE TABLE IF NOT EXISTS reply_votes (
    platform TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    voter TEXT NOT NULL,
    voter_name TEXT,
    profile TEXT NOT NULL,
    vote INTEGER NOT NULL,
    session_id TEXT,
    row_id INTEGER,
    text TEXT,
    voted_at REAL NOT NULL,
    PRIMARY KEY (platform, channel, message_id, voter)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reply_votes_at ON reply_votes(voted_at)`,
  `CREATE TABLE IF NOT EXISTS platform_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at REAL NOT NULL,
    profile TEXT NOT NULL,
    platform TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT,
    thread_id TEXT,
    user_id TEXT,
    user_name TEXT,
    text TEXT,
    detail TEXT,
    reason TEXT,
    target_id TEXT,
    session_id TEXT,
    raw TEXT,
    backfilled INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_events_at ON platform_events(at)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_events_message ON platform_events(platform, channel, message_id)`,
];

const POSTGRES_SCHEMA_STATEMENTS = [
  ...PORTAL_CACHE_SCHEMA,
  ...PORTAL_STATE_SCHEMA,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    user_id TEXT,
    chat_id TEXT,
    chat_type TEXT,
    thread_id TEXT,
    display_name TEXT,
    model TEXT,
    provider TEXT,
    system_prompt TEXT,
    parent_session_id TEXT,
    started_at DOUBLE PRECISION NOT NULL,
    ended_at DOUBLE PRECISION,
    end_reason TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    reasoning_tokens BIGINT NOT NULL DEFAULT 0,
    cwd TEXT,
    title TEXT,
    last_activity_at DOUBLE PRECISION,
    last_activity_description TEXT,
    git_branch TEXT,
    profile_name TEXT DEFAULT 'default',
    archived INTEGER NOT NULL DEFAULT 0,
    auto_archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    temporary INTEGER NOT NULL DEFAULT 0,
    snoozed_until DOUBLE PRECISION,
    woke_at DOUBLE PRECISION
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_source_activity ON sessions(source, archived, last_activity_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_chat_id ON sessions(source, chat_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    timestamp DOUBLE PRECISION NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_signature TEXT,
    prompt_images TEXT,
    display_kind TEXT,
    sender_type TEXT,
    sender_id TEXT,
    compacted INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    observed INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session_time ON messages(session_id, timestamp)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_fts ON messages USING GIN (to_tsvector('english', COALESCE(content, '')))`,
  `CREATE TABLE IF NOT EXISTS session_model_usage (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    reasoning_tokens BIGINT NOT NULL DEFAULT 0,
    estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
    first_seen DOUBLE PRECISION,
    last_seen DOUBLE PRECISION,
    PRIMARY KEY (session_id, model, provider)
  )`,
  `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS turn_traces (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at DOUBLE PRECISION NOT NULL,
    duration_ms DOUBLE PRECISION NOT NULL,
    outcome TEXT NOT NULL,
    status TEXT,
    provider TEXT,
    model TEXT,
    rounds INTEGER NOT NULL DEFAULT 0,
    history_messages INTEGER NOT NULL DEFAULT 0,
    input_tokens BIGINT NOT NULL DEFAULT 0,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0,
    cache_write_tokens BIGINT NOT NULL DEFAULT 0,
    max_loop_lag_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
    version TEXT,
    error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_turn_traces_started ON turn_traces(started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_turn_traces_session ON turn_traces(session_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS turn_spans (
    turn_id BIGINT NOT NULL REFERENCES turn_traces(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    round INTEGER NOT NULL,
    name TEXT NOT NULL,
    start_ms DOUBLE PRECISION NOT NULL,
    duration_ms DOUBLE PRECISION NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    max_ms DOUBLE PRECISION,
    attrs TEXT,
    PRIMARY KEY (turn_id, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_turn_spans_name ON turn_spans(name)`,
  `CREATE TABLE IF NOT EXISTS reply_messages (
    platform TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    row_id BIGINT,
    PRIMARY KEY (platform, channel, message_id)
  )`,
  `CREATE TABLE IF NOT EXISTS reply_votes (
    platform TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT NOT NULL,
    voter TEXT NOT NULL,
    voter_name TEXT,
    profile TEXT NOT NULL,
    vote INTEGER NOT NULL,
    session_id TEXT,
    row_id BIGINT,
    text TEXT,
    voted_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (platform, channel, message_id, voter)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reply_votes_at ON reply_votes(voted_at)`,
  `CREATE TABLE IF NOT EXISTS platform_events (
    id BIGSERIAL PRIMARY KEY,
    at DOUBLE PRECISION NOT NULL,
    profile TEXT NOT NULL,
    platform TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_id TEXT,
    thread_id TEXT,
    user_id TEXT,
    user_name TEXT,
    text TEXT,
    detail TEXT,
    reason TEXT,
    target_id TEXT,
    session_id TEXT,
    raw TEXT,
    backfilled INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_events_at ON platform_events(at)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_events_message ON platform_events(platform, channel, message_id)`,
];

export function isPostgresUrl(target: string): boolean {
  return target.startsWith("postgres://") || target.startsWith("postgresql://");
}

const SQLITE_MIGRATIONS: Array<{ table: string; column: string; ddl: string }> = [
  { table: "owner_requests", column: "handback", ddl: "ALTER TABLE owner_requests ADD COLUMN handback TEXT" },
  { table: "sessions", column: "account_id", ddl: "ALTER TABLE sessions ADD COLUMN account_id TEXT NOT NULL DEFAULT ''" },
  { table: "sessions", column: "auto_archived", ddl: "ALTER TABLE sessions ADD COLUMN auto_archived INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "temporary", ddl: "ALTER TABLE sessions ADD COLUMN temporary INTEGER NOT NULL DEFAULT 0" },
  { table: "sessions", column: "snoozed_until", ddl: "ALTER TABLE sessions ADD COLUMN snoozed_until REAL" },
  { table: "sessions", column: "woke_at", ddl: "ALTER TABLE sessions ADD COLUMN woke_at REAL" },
  { table: "sessions", column: "last_activity_description", ddl: "ALTER TABLE sessions ADD COLUMN last_activity_description TEXT" },
  { table: "sessions", column: "git_branch", ddl: "ALTER TABLE sessions ADD COLUMN git_branch TEXT" },
  { table: "messages", column: "observed", ddl: "ALTER TABLE messages ADD COLUMN observed INTEGER NOT NULL DEFAULT 0" },
  { table: "messages", column: "reasoning_signature", ddl: "ALTER TABLE messages ADD COLUMN reasoning_signature TEXT" },
  { table: "messages", column: "prompt_images", ddl: "ALTER TABLE messages ADD COLUMN prompt_images TEXT" },
  { table: "messages", column: "display_kind", ddl: "ALTER TABLE messages ADD COLUMN display_kind TEXT" },
  { table: "messages", column: "sender_type", ddl: "ALTER TABLE messages ADD COLUMN sender_type TEXT" },
  { table: "messages", column: "sender_id", ddl: "ALTER TABLE messages ADD COLUMN sender_id TEXT" },
  { table: "turn_traces", column: "started_by", ddl: "ALTER TABLE turn_traces ADD COLUMN started_by TEXT" },
  { table: "platform_events", column: "backfilled", ddl: "ALTER TABLE platform_events ADD COLUMN backfilled INTEGER NOT NULL DEFAULT 0" },
];

const POSTGRES_MIGRATIONS = [
  "ALTER TABLE owner_requests ADD COLUMN IF NOT EXISTS handback TEXT",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS account_id TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auto_archived INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS temporary INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS snoozed_until DOUBLE PRECISION",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS woke_at DOUBLE PRECISION",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_activity_description TEXT",
  "ALTER TABLE sessions ADD COLUMN IF NOT EXISTS git_branch TEXT",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS observed INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS reasoning_signature TEXT",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS prompt_images TEXT",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS display_kind TEXT",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_type TEXT",
  "ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_id TEXT",
  "ALTER TABLE turn_traces ADD COLUMN IF NOT EXISTS started_by TEXT",
  "ALTER TABLE platform_events ADD COLUMN IF NOT EXISTS backfilled INTEGER NOT NULL DEFAULT 0",
];

// The previous gateway can still hand off a turn after takeover. Only the root
// and explicitly marked Portal members have an unambiguous address at insert.
const LEGACY_INSERT = `NEW.account_id = '' AND (
  (NEW.profile_name = 'default' AND (NEW.source <> 'portal' OR coalesce(NEW.user_id, '') <> 'member'))
  OR (NEW.profile_name <> 'default' AND NEW.source = 'portal' AND NEW.user_id = 'member')
)`;

/** Sweep inserts from the old release on open and again once it stops taking new work. */
export async function migrateSessionAccounts(db: Kysely<Database>, kind: DbDialectKind) {
  if (!await db.selectFrom("sessions").select("id").where("account_id", "=", "").limit(1).executeTakeFirst()) return;
  await db.transaction().execute(async trx => {
    // Serialize concurrent opens before reading the old chat keys.
    if (kind === "postgres") await sql`LOCK TABLE sessions IN SHARE ROW EXCLUSIVE MODE`.execute(trx);
    else await sql`UPDATE sessions SET account_id = '' WHERE false`.execute(trx);

    // Any role (even revoked) reserves the whole account. A missing role must not
    // turn a member's old chats into owner data, nor grant access to unmarked rows.
    const members = await sql<{ name: string | null }>`
      SELECT substr(key, length('portal:role:') + 1) AS name FROM kv WHERE key LIKE 'portal:role:%'
      UNION SELECT profile_name FROM sessions WHERE source = 'portal' AND user_id = 'member'
    `.execute(trx);
    for (const { name } of members.rows) {
      if (!name || name === "default") throw new Error("Cannot identify a separate account for Portal member history");
      await trx.updateTable("sessions").set({ account_id: name }).where("account_id", "=", "").where("profile_name", "=", name).execute();
    }
    await sql`UPDATE sessions SET account_id = 'default'
      WHERE account_id = '' AND coalesce(profile_name, 'default') = 'default'`.execute(trx);

    // Keep a handoff chain together. The root chat keeps its address. Old Slack
    // and Discord addresses must never resume on a different workspace.
    const chats = await trx.selectFrom("sessions").select(["source", "chat_id", "profile_name"]).distinct()
      .where("account_id", "=", "").where("chat_id", "is not", null).orderBy("profile_name").execute();
    for (const { source, chat_id: chat, profile_name: name } of chats) {
      if (!chat || !name) continue;
      const existing = await trx.selectFrom("sessions").select("profile_name").where("account_id", "=", "default")
        .where("source", "=", source).where("chat_id", "=", chat).executeTakeFirst();
      // An old writer can hand off a chat we already moved. Its continuation
      // inherits the new address.
      if (existing?.profile_name === name) continue;
      const inbox = source === "portal" && chat === "inbox";
      let next = chat;
      if (inbox) next = `legacy-inbox-${crypto.randomUUID()}`;
      else if (source === "slack" || source === "discord" || existing) next = `legacy-${crypto.randomUUID()}`;
      await trx.updateTable("sessions").set({ account_id: "default", chat_id: next }).where("account_id", "=", "")
        .where("source", "=", source).where("profile_name", "=", name).where("chat_id", "=", chat).execute();
    }
    await trx.updateTable("sessions").set({ account_id: "default" }).where("account_id", "=", "").execute();
  });
}

function sqliteDatabase(target: string, readonly: boolean) {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new BunSqliteDriver(target, readonly),
      createIntrospector: (instance) => new SqliteIntrospector(instance),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    },
  });
}

export function readOnlyDatabase(path: string): AppDatabase {
  const db = sqliteDatabase(path, true);
  return { kind: "sqlite", db, close: () => db.destroy() };
}

// SQLite waits synchronously for writers. A second open in this process must
// yield to the first migration so its transaction can commit.
const opening = new Map<string, Promise<AppDatabase>>();

export async function openDatabase(target: string): Promise<AppDatabase> {
  if (target === ":memory:" || isPostgresUrl(target)) return openAndMigrate(target);
  const previous = opening.get(target);
  const next = previous ? previous.then(() => openAndMigrate(target)) : openAndMigrate(target);
  opening.set(target, next);
  try {
    return await next;
  } finally {
    if (opening.get(target) === next) opening.delete(target);
  }
}

async function openAndMigrate(target: string): Promise<AppDatabase> {
  if (isPostgresUrl(target)) {
    const pool = new Pool({ connectionString: target });
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
    });
    for (const stmt of POSTGRES_SCHEMA_STATEMENTS) {
      await sql.raw(stmt).execute(db);
    }
    for (const stmt of POSTGRES_MIGRATIONS) {
      await sql.raw(stmt).execute(db);
    }
    await sql.raw(`DO $$ BEGIN
      LOCK TABLE sessions IN SHARE ROW EXCLUSIVE MODE;
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'sessions'::regclass AND tgname = 'legacy_session_account') THEN
        CREATE FUNCTION legacy_session_account() RETURNS trigger LANGUAGE plpgsql AS $fn$
          BEGIN
            NEW.account_id := NEW.profile_name;
            RETURN NEW;
          END $fn$;
        CREATE TRIGGER legacy_session_account BEFORE INSERT ON sessions
          FOR EACH ROW WHEN (${LEGACY_INSERT}) EXECUTE FUNCTION legacy_session_account();
      END IF;
    END $$`).execute(db);
    await migrateSessionAccounts(db, "postgres");
    await backfillMessageSenders(db);
    return {
      kind: "postgres",
      db,
      close: async () => {
        await db.destroy();
      },
    };
  }

  const db = sqliteDatabase(target, false);
  for (const stmt of SQLITE_SCHEMA_STATEMENTS) {
    await sql.raw(stmt).execute(db);
  }
  const colsByTable = new Map<string, Set<string>>();
  for (const mig of SQLITE_MIGRATIONS) {
    let cols = colsByTable.get(mig.table);
    if (!cols) {
      const res = await sql.raw(`PRAGMA table_info(${mig.table})`).execute(db);
      cols = new Set((res.rows as Array<{ name?: string }>).map((r) => String(r.name ?? "")));
      colsByTable.set(mig.table, cols);
    }
    if (!cols.has(mig.column)) {
      try {
        await sql.raw(mig.ddl).execute(db);
      } catch (error) {
        // Another process can add the column after our table_info check.
        if (!(error instanceof Error) || error.message !== `duplicate column name: ${mig.column}`) throw error;
      }
      cols.add(mig.column);
    }
  }
  await sql.raw(`CREATE TRIGGER IF NOT EXISTS legacy_session_account AFTER INSERT ON sessions WHEN ${LEGACY_INSERT}
    BEGIN UPDATE sessions SET account_id = NEW.profile_name WHERE id = NEW.id; END`).execute(db);
  await migrateSessionAccounts(db, "sqlite");
  await backfillMessageSenders(db);
  return {
    kind: "sqlite",
    db,
    close: async () => {
      await db.destroy();
    },
  };
}

export async function queryRows<T extends z.ZodType>(
  db: Kysely<Database>,
  query: RawBuilder<unknown>,
  schema: T,
): Promise<z.infer<T>[]> {
  const { rows } = await query.execute(db);
  return rows.map((row) => schema.parse(row));
}

export async function queryOne<T extends z.ZodType>(
  db: Kysely<Database>,
  query: RawBuilder<unknown>,
  schema: T,
): Promise<z.infer<T> | null> {
  const { rows } = await query.execute(db);
  const first = rows[0];
  return first === undefined ? null : schema.parse(first);
}
