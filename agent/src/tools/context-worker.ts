/** Run each search in a worker so slow scans do not block turns in other chats. */
import { randomBytes } from "node:crypto";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { ContextReader, ContextSource } from "./context-core.ts";
import { GOOGLE_CHAT, GOOGLE_HISTORY } from "../db/work.ts";
import { MACHINE_CHAT_PREFIX } from "../db/machine-chat.ts";
import { escapeDocFtsQuery } from "../docs/index-reader.ts";

declare const self: Worker;

export type ContextJob = {
  /** The SQLite file chats and integration traffic are kept in; none means docs only. */
  path?: string;
  accountId: string;
  /** The searching chat, the only one that can find itself while temporary. */
  chatId?: string;
  /** The integration sources logged in platform_events that search reads; none means chats and docs only. */
  sources: ContextSource[];
  skipErp?: boolean;
  /** Path to the local doc index, omitted for participant-scoped searches. */
  docsPath?: string;
  onlyUser?: string;
  portal?: ContextReader["portal"];
  query?: string;
  channels: string[];
  after?: number;
  before?: number;
  sql?: string;
  params: SQLQueryBindings[];
  limit: number;
  maxCell: number;
};

export type ContextHit = {
  rank: number;
  channel: string;
  at: number | null;
  who: string | null;
  place: string | null;
  place_id: string;
  thread: string | null;
  snippet: string;
  link: string | null;
  id: string;
  detail: string | null;
};

export type ContextReply = { results: ContextHit[] } | { columns: string[]; rows: unknown[][]; truncated: boolean } | { error: string };

const COLUMNS = ["channel", "at", "who", "place", "place_id", "thread", "text", "link", "id", "detail"] as const;
const LIST = COLUMNS.join(", ");
const RESERVED_VIEWS = new Set(["sessions", "messages", "platform_events", "context", "context_chat", "context_event", "context_doc", "hits", "logged"]);

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Rejects statements that could attach another database, inspect schemas via PRAGMA, or address the hidden raw schema. */
function forbiddenSql(query: string, rawSchema: string | null, skipErp = false): boolean {
  const stripped = query.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g, " ");
  if (skipErp && /\b(?:docs|chunks|chunks_fts)\b/i.test(stripped)) return true;
  if (/\b(?:attach|pragma\w*)\b/i.test(stripped)) return true;
  return rawSchema !== null && stripped.toLowerCase().includes(rawSchema.toLowerCase());
}

// Private desktop chat replies can quote the screen. Keep them out of shared search,
// including the owner's raw SQL views and searches from the team workspace.
const SEARCHABLE = `(s.source <> 'portal' OR coalesce(s.chat_id, '') NOT GLOB '${MACHINE_CHAT_PREFIX}*')`;

function ownerChat(chatId = ""): string {
  return `s.account_id = 'default' AND (s.source <> 'portal' OR s.user_id IS NOT 'member') AND ${SEARCHABLE}
    AND (s.temporary = 0 OR s.chat_id = ${sqlString(chatId)})`;
}

/** Copy only the chats this participant opened or wrote in, so SQL can't reach anyone else's. */
function scopedCopy(source: Database, userId: string, sources: ContextSource[], chatId?: string): Database {
  const copy = new Database(":memory:");
  const tables = source.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('sessions', 'messages', 'platform_events', 'kv')").all() as { name: string; sql: string }[];
  for (const table of tables) copy.run(table.sql);
  // Imported chats belong to the owner, but sender IDs from another workspace can collide.
  const local = `${ownerChat(chatId)} AND coalesce(s.profile_name, 'default') = 'default'`;
  const ids = (source.query(
    `SELECT s.id FROM sessions s WHERE ${local} AND s.user_id = ?1
     UNION
     SELECT DISTINCT m.session_id FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE ${local} AND m.sender_type = 'user' AND m.sender_id = ?1`,
  ).all(userId) as { id: string }[]).map((r) => r.id);
  const marks = ids.map(() => "?").join(", ");
  const fill = (table: string, where: string, params: SQLQueryBindings[]) => {
    const rows = source.query(`SELECT * FROM ${table} WHERE ${where}`).all(...params) as Record<string, SQLQueryBindings>[];
    if (rows.length === 0) return;
    const columns = Object.keys(rows[0]!);
    const insert = copy.prepare(`INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
    copy.transaction(() => { for (const row of rows) insert.run(...columns.map((c) => row[c]!)); })();
  };
  if (ids.length > 0) {
    fill("sessions", `id IN (${marks})`, ids);
    fill("messages", `session_id IN (${marks})`, ids);
  }
  // Include their own events and matching threads. Only DM ids without a thread suffix include the whole channel.
  if (sources.length && tables.some((t) => t.name === "platform_events")) {
    const names = sources.map((s) => s.name);
    const chats = ids.length ? source.query(`SELECT source, chat_type, chat_id FROM sessions WHERE id IN (${marks}) AND source IN (${names.map(() => "?").join(", ")})`).all(...ids, ...names) as { source: string; chat_type: string | null; chat_id: string | null }[] : [];
    const clauses = ["user_id = ?"];
    const params: SQLQueryBindings[] = [...names, userId];
    for (const chat of chats) {
      const [channel, thread] = (chat.chat_id ?? "").split(":");
      if (!channel) continue;
      if (thread) {
        clauses.push("(platform = ? AND channel = ? AND (thread_id = ? OR message_id = ?))");
        params.push(chat.source, channel, thread, thread);
      } else if (chat.chat_type === "dm") {
        clauses.push("(platform = ? AND channel = ?)");
        params.push(chat.source, channel);
      }
    }
    fill("platform_events", `profile = 'default' AND platform IN (${names.map(() => "?").join(", ")}) AND (${clauses.join(" OR ")})`, params);
  }
  const channelPrefix = "gateway-channel:default:";
  if (tables.some((t) => t.name === "kv")) fill("kv", "substr(key, 1, length(?)) = ?", [channelPrefix, channelPrefix]);
  copy.run("CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id')");
  copy.run("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
  return copy;
}

/**
 * Portal can include spoken messages from member accounts in context_chat. Exclude private
 * desktop and Google chats, inboxes, tool calls and injected context from those results.
 */
function visibleChat(schema: string, portal: ContextJob["portal"], chatId?: string): string {
  if (!portal) return ownerChat(chatId);
  const member = `s.account_id NOT IN ('', 'default') AND s.user_id = 'member'
    AND EXISTS (SELECT 1 FROM ${schema}.kv WHERE key = 'portal:role:' || s.account_id)`;
  const spoken = `${SEARCHABLE} AND s.source = 'portal' AND s.hidden = 0 AND s.chat_id NOT IN ('', 'inbox') AND s.chat_id NOT LIKE 'legacy-inbox-%'
    AND s.chat_id NOT LIKE '${GOOGLE_CHAT}%'
    AND NOT EXISTS (SELECT 1 FROM ${schema}.kv WHERE key = '${GOOGLE_HISTORY}' || s.account_id || ':' || s.chat_id)
    AND (s.ended_at IS NULL OR s.end_reason = 'handoff') AND COALESCE(m.display_kind, '') IN ('', 'steer')
    AND (m.role = 'assistant' OR COALESCE(m.sender_type, 'user') = 'user') AND m.tool_calls IS NULL
    AND COALESCE(m.finish_reason, '') NOT IN ('failure', 'error', 'tool_calls')
    AND m.content NOT LIKE '%SECRET:%' AND m.content NOT LIKE '%MEDIA:%'
    AND m.content NOT LIKE '%[attached:%' AND m.content NOT LIKE '%[Image attached at:%'`;
  return `((${ownerChat(chatId)}) OR (${spoken} AND ${member}))`;
}

/** The one row shape every source is read through: the `context` view, plus one view per source keyed by its row id. */
function defineViews(db: Database, history: boolean, docs: boolean, schema: string, sources: ContextSource[], portal: ContextJob["portal"], skipErp = false, chatId?: string): void {
  const parts: string[] = [];
  if (history) {
    const names = sources.length ? sources.map((s) => sqlString(s.name)).join(", ") : "NULL";
    const urlLinked = sources.filter((s) => s.linkFromRawUrl).map((s) => sqlString(s.name)).join(", ") || "NULL";
    // Only local chats can duplicate the log. Imported conversations came from other workspaces.
    db.run(`CREATE TEMP TABLE logged AS SELECT platform, MIN(at) AS since FROM ${schema}.platform_events WHERE profile = 'default' AND platform IN (${names}) GROUP BY platform`);
    db.run(`CREATE TEMP VIEW context_chat AS
      SELECT m.id AS rid, 'chat' AS channel, m.timestamp AS at,
        CASE WHEN m.role = 'assistant' THEN 'nako' WHEN s.source = 'portal' AND s.user_id = 'member' THEN
          COALESCE((SELECT value FROM ${schema}.kv WHERE key = 'portal:name:' || s.account_id), 'member')
          ELSE COALESCE(m.sender_id, s.user_id, 'user') END AS who,
        COALESCE(NULLIF(s.title, ''), NULLIF(s.display_name, ''), s.chat_id, s.id) AS place, s.id AS place_id, NULL AS thread,
        m.content AS text, 'session:' || s.id AS link, 'chat:' || m.id AS id, s.source AS detail
      FROM ${schema}.messages m JOIN ${schema}.sessions s ON s.id = m.session_id
      WHERE ${visibleChat(schema, portal, chatId)}
        AND m.role IN ('user', 'assistant') AND COALESCE(m.content, '') <> '' AND COALESCE(m.display_kind, '') NOT IN ('handoff_hidden', 'turn_context')
        AND (coalesce(s.profile_name, 'default') <> 'default'
          OR m.timestamp < COALESCE((SELECT since FROM temp.logged l WHERE l.platform = s.source), 1e18))`);
    db.run(`CREATE TEMP VIEW context_event AS
      SELECT e.id AS rid, e.platform AS channel, e.at AS at,
        CASE WHEN e.kind = 'sent' THEN 'nako' ELSE COALESCE(e.user_name, e.user_id) END AS who,
        COALESCE('#' || ltrim(n.value, '#'), e.channel) AS place, e.channel AS place_id, e.thread_id AS thread, e.text AS text,
        CASE WHEN e.platform IN (${urlLinked}) THEN json_extract(e.raw, '$.url') ELSE e.platform || ':' || e.channel || COALESCE('/' || e.message_id, '') END AS link, e.platform || ':' || e.id AS id, e.kind AS detail
      FROM ${schema}.platform_events e LEFT JOIN ${schema}.kv n ON n.key = 'gateway-channel:' || e.profile || ':' || e.platform || ':' || e.channel
      WHERE e.profile = 'default' AND e.platform IN (${names}) AND e.kind IN ('message', 'sent', 'edited', 'context_item') AND COALESCE(e.text, '') <> ''`);
    parts.push(`SELECT ${LIST} FROM context_chat`, `SELECT ${LIST} FROM context_event`);
  }
  if (docs) {
    db.run(`CREATE TEMP VIEW context_doc AS
      SELECT c.id AS rid, 'doc' AS channel, CAST(unixepoch(d.modified_time) AS REAL) AS at, NULLIF(d.last_modifying_user, '') AS who,
        d.name AS place, d.doc_id AS place_id, c.location AS thread, c.content AS text,
        COALESCE(NULLIF(c.deep_link, ''), d.web_view_link) AS link, 'doc:' || c.id AS id,
        d.doc_type || ' in ' || COALESCE(NULLIF(d.folder_path, ''), d.source) AS detail
      FROM docs.chunks c JOIN docs.docs d ON d.doc_id = c.doc_id WHERE d.trashed = 0
        ${skipErp ? "AND d.source <> 'erp_context' AND d.doc_id NOT LIKE 'erp:%'" : ""}`);
    parts.push(`SELECT ${LIST} FROM context_doc`);
  }
  const empty = `SELECT ${COLUMNS.map((c) => `NULL AS ${c}`).join(", ")} WHERE 0`;
  db.run(`CREATE TEMP VIEW context AS ${parts.length ? parts.join(" UNION ALL ") : empty}`);
}

/**
 * Raw SQL views expose only searchable owner sessions, their messages and configured event sources.
 * Member messages admitted by visibleChat stay in the context views, not the raw history tables.
 */
function scopeRawTables(db: Database, schema: string, sources: ContextSource[], chatId?: string): void {
  const rows = db.query(`SELECT name FROM ${schema}.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
  const names = new Set(rows.map((r) => r.name));
  if (names.has("sessions")) {
    db.run(`CREATE TEMP VIEW sessions AS SELECT * FROM ${schema}.sessions s WHERE ${ownerChat(chatId)}`);
  }
  if (names.has("messages") && names.has("sessions")) {
    db.run(`CREATE TEMP VIEW messages AS SELECT m.* FROM ${schema}.messages m JOIN ${schema}.sessions s ON s.id = m.session_id WHERE ${ownerChat(chatId)}`);
  }
  if (names.has("platform_events")) {
    const allowed = sources.map(s => sqlString(s.name)).join(", ") || "NULL";
    db.run(`CREATE TEMP VIEW platform_events AS SELECT * FROM ${schema}.platform_events WHERE profile = 'default' AND platform IN (${allowed})`);
  }
  for (const name of names) {
    if (RESERVED_VIEWS.has(name)) continue;
    db.run(`CREATE TEMP VIEW "${name.replaceAll('"', '""')}" AS SELECT NULL AS hidden WHERE 0`);
  }
}

type Row = Omit<ContextHit, "rank">;

/** Merge chat, integration event and document results by reciprocal rank. All selected integrations rank together. */
function search(db: Database, job: ContextJob, history: boolean, docs: boolean, schema: string): ContextHit[] {
  const match = escapeDocFtsQuery(job.query ?? "");
  if (!match) return [];
  const per = job.limit;
  const time = "(?2 IS NULL OR v.at >= ?2) AND (?3 IS NULL OR v.at < ?3)";
  const bounds: SQLQueryBindings[] = [match, job.after ?? null, job.before ?? null, per];
  const lists: Row[][] = [];
  if (history && job.channels.includes("chat")) {
    lists.push(db.query(`SELECT v.*, snippet(messages_fts, 0, '<<', '>>', '...', 24) AS snippet
      FROM ${schema}.messages_fts JOIN context_chat v ON v.rid = messages_fts.rowid
      WHERE messages_fts MATCH ?1 AND ${time} ORDER BY bm25(messages_fts) LIMIT ?4`).all(...bounds) as Row[]);
  }
  const platforms = job.channels.filter((c) => job.sources.some((s) => s.name === c));
  if (history && platforms.length > 0) {
    db.run("CREATE VIRTUAL TABLE temp.event_fts USING fts5(text, tokenize='porter unicode61')");
    db.query(`INSERT INTO event_fts(rowid, text) SELECT rid, text FROM context_event WHERE channel IN (${platforms.map(() => "?").join(", ")})`).run(...platforms);
    lists.push(db.query(`SELECT v.*, snippet(event_fts, 0, '<<', '>>', '...', 24) AS snippet
      FROM event_fts JOIN context_event v ON v.rid = event_fts.rowid
      WHERE event_fts MATCH ?1 AND ${time} ORDER BY bm25(event_fts) LIMIT ?4`).all(...bounds) as Row[]);
  }
  if (docs && job.channels.includes("doc")) {
    lists.push(db.query(`SELECT v.*, snippet(chunks_fts, 3, '<<', '>>', '...', 24) AS snippet
      FROM docs.chunks_fts JOIN context_doc v ON v.rid = chunks_fts.rowid
      WHERE chunks_fts MATCH ?1 AND ${time} ORDER BY bm25(chunks_fts, 4.0, 2.0, 3.0, 1.0) LIMIT ?4`).all(...bounds) as Row[]);
  }
  const scored = lists.flatMap((list) => list.map((row, i) => ({ row, score: 1 / (60 + i) })));
  scored.sort((a, b) => b.score - a.score || (b.row.at ?? 0) - (a.row.at ?? 0));
  return scored.slice(0, job.limit).map(({ row }, i) => ({
    rank: i + 1, channel: row.channel, at: row.at, who: row.who, place: row.place, place_id: row.place_id, thread: row.thread,
    snippet: row.snippet, link: row.link, id: row.id, detail: row.detail,
  }));
}

function cell(value: unknown, max: number): unknown {
  if (typeof value !== "string" || value.length <= max) return value instanceof Uint8Array ? `[${value.length} bytes]` : value;
  const half = Math.floor(max / 2);
  return `${value.slice(0, half)}\n[... ${value.length - max} chars cut ...]\n${value.slice(-half)}`;
}

export function runContextJob(job: ContextJob): ContextReply {
  if (job.accountId !== "default") return { error: "Search unavailable" };
  let db: Database;
  let schema = "main";
  if (job.path && job.onlyUser !== undefined) {
    const source = new Database(job.path, { readonly: true });
    source.run("PRAGMA busy_timeout = 5000");
    try {
      db = scopedCopy(source, job.onlyUser, job.sources, job.chatId);
    } finally {
      source.close();
    }
  } else if (job.path) {
    db = new Database(":memory:");
    db.run("PRAGMA busy_timeout = 5000");
    schema = `h_${randomBytes(6).toString("hex")}`;
    db.query(`ATTACH DATABASE ? AS ${schema}`).run(job.path);
  } else {
    db = new Database(":memory:");
  }
  try {
    const history = Boolean(job.path) && db.query(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'platform_events'`).get() !== null;
    if (job.docsPath) db.query("ATTACH DATABASE ? AS docs").run(job.docsPath);
    defineViews(db, history, Boolean(job.docsPath), schema, job.sources, job.portal, job.skipErp, job.chatId);
    const hits = job.query?.trim() ? search(db, job, history, Boolean(job.docsPath), schema) : [];
    if (!job.sql) return { results: hits };
    if (forbiddenSql(job.sql, schema === "main" ? null : schema, job.skipErp)) return { error: "ATTACH, PRAGMA, and internal schemas are not allowed" };
    if (schema !== "main") scopeRawTables(db, schema, job.sources, job.chatId);

    db.run(`CREATE TEMP TABLE hits (rank, ${LIST.replace("text", "snippet")})`);
    const insert = db.prepare(`INSERT INTO hits VALUES (${Array(COLUMNS.length + 1).fill("?").join(", ")})`);
    for (const h of hits) insert.run(h.rank, h.channel, h.at, h.who, h.place, h.place_id, h.thread, h.snippet, h.link, h.id, h.detail);
    db.run("PRAGMA query_only = ON");
    const statement = db.prepare(job.sql);
    const rows: unknown[][] = [];
    let truncated = false;
    for (const row of statement.iterate(...job.params) as Iterable<Record<string, unknown>>) {
      if (rows.length === job.limit) {
        truncated = true;
        break;
      }
      rows.push(Object.values(row).map((v) => cell(v, job.maxCell)));
    }
    return { columns: statement.columnNames, rows, truncated };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    db.close();
  }
}

self.addEventListener("message", (event: MessageEvent<ContextJob>) => self.postMessage(runContextJob(event.data), []));
