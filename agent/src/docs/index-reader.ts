/**
 * Resolve the same local index path for Portal sync and agent search. The read-only
 * SQLite helpers and FTS5 escaping here work without a live connection to the source.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

export type IndexedDocRow = {
  doc_id: string;
  source: string;
  account: string;
  remote_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  modified_time: string;
  web_view_link: string;
  local_path: string;
  last_synced_at: string;
  meta_json: string;
};

export type FullIndexedDocRow = IndexedDocRow & {
  mime_type?: string;
  version?: string;
  head_revision_id?: string;
  base_commit?: string;
  trashed?: number;
};

export type RemoteRefRow = {
  doc_id: string;
  remote_name: string;
  remote_id: string;
};

export type DocChunkRow = {
  chunk_index: number;
  location: string;
  deep_link: string;
  content: string;
};

export type DocSearchMatchRow = {
  doc_id: string;
  location: string;
  name: string;
  doc_type: string;
  folder_path: string;
  bm25_score: number;
  snippet: string;
};

export type DocTitleMatchRow = Pick<IndexedDocRow, "doc_id" | "name" | "doc_type" | "folder_path">;

const FTS_OPERATORS = new Set(["OR", "AND", "NOT"]);

/** Resolves the doc-store root directory for Nako, honoring NAKO_DOC_STORE when set. */
export function resolveDocStoreRoot(rootHome: string, env?: Record<string, string | undefined>): string {
  const source = env ?? process.env;
  const override = source.NAKO_DOC_STORE;
  return override?.trim() ? override.trim() : join(rootHome, "doc-store");
}

export function docIndexPath(storeRoot: string): string {
  return join(storeRoot, "index.sqlite");
}

/** Turn user text into a safe SQLite FTS5 MATCH expression (only uppercase AND/OR/NOT act as operators). */
export function escapeDocFtsQuery(query: string): string {
  const parts = query.trim().match(/"[^"]+"|\S+/g) ?? [];
  const tokens: string[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx]!;
    const quoted = part.startsWith('"') && part.endsWith('"') && part.length >= 2;
    const raw = (quoted ? part.slice(1, -1) : part.replace(/^"+|"+$/g, "")).trim();
    if (!raw) continue;
    if (!quoted && FTS_OPERATORS.has(raw)) {
      if (tokens.length > 0 && idx + 1 < parts.length && !FTS_OPERATORS.has(tokens.at(-1)!)) {
        tokens.push(raw);
      }
      continue;
    }
    tokens.push(`"${raw.replaceAll('"', '""')}"`);
  }
  while (tokens.length > 0 && FTS_OPERATORS.has(tokens[0]!)) tokens.shift();
  while (tokens.length > 0 && FTS_OPERATORS.has(tokens.at(-1)!)) tokens.pop();
  return tokens.join(" ");
}

/** Opens `index.sqlite` read-only with busy_timeout and closes it automatically; returns null if uninitialized. */
export function withDocIndex<T>(storeRoot: string, fn: (db: Database) => T): T | null {
  const indexPath = docIndexPath(storeRoot);
  if (!existsSync(indexPath)) return null;
  const db = new Database(indexPath, { readonly: true });
  db.run("PRAGMA busy_timeout=5000");
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function readRemoteRefsByDoc(db: Database): Map<string, RemoteRefRow[]> {
  const byDoc = new Map<string, RemoteRefRow[]>();
  const hasTable = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'remote_refs'")
    .get();
  if (!hasTable) return byDoc;
  const rows = db.query<RemoteRefRow, []>("SELECT doc_id, remote_name, remote_id FROM remote_refs").all();
  for (const row of rows) {
    const existing = byDoc.get(row.doc_id);
    if (existing) existing.push(row);
    else byDoc.set(row.doc_id, [row]);
  }
  return byDoc;
}

const ACTIVE_DOC_COLUMNS = `doc_id, source, account, remote_id, name, doc_type, folder_path,
  modified_time, web_view_link, local_path, last_synced_at, meta_json`;

export function readActiveDocs(db: Database): IndexedDocRow[] {
  return db
    .query<IndexedDocRow, []>(`SELECT ${ACTIVE_DOC_COLUMNS} FROM docs WHERE trashed = 0 ORDER BY folder_path ASC, name ASC`)
    .all();
}

export function readActiveDoc(db: Database, docId: string): IndexedDocRow | null {
  return db
    .query<IndexedDocRow, [string]>(`SELECT ${ACTIVE_DOC_COLUMNS} FROM docs WHERE doc_id = ? AND trashed = 0`)
    .get(docId) ?? null;
}

export function readDocWithChunks(
  db: Database,
  docId: string,
  limit: number,
): { doc: FullIndexedDocRow; chunks: DocChunkRow[]; totalChunks: number } | null {
  const doc = db.query<FullIndexedDocRow, [string]>("SELECT * FROM docs WHERE doc_id = ?").get(docId);
  if (!doc) return null;
  const totalRow = db.query<{ total: number }, [string]>("SELECT COUNT(*) AS total FROM chunks WHERE doc_id = ?").get(docId);
  const totalChunks = Number(totalRow?.total ?? 0);
  const chunks = db
    .query<DocChunkRow, [string, number]>(
      "SELECT chunk_index, location, deep_link, content FROM chunks WHERE doc_id = ? ORDER BY chunk_index ASC LIMIT ?",
    )
    .all(docId, limit);
  return { doc, chunks, totalChunks };
}

export function searchDocIndex(
  db: Database,
  query: string,
  limit: number,
): { ftsHits: DocSearchMatchRow[]; titleHits: DocTitleMatchRow[] } {
  const ftsQuery = escapeDocFtsQuery(query);
  const ftsHits = ftsQuery
    ? db
        .query<DocSearchMatchRow, [string, number]>(
          `SELECT
             c.doc_id, c.location,
             d.name, d.doc_type, d.folder_path,
             bm25(chunks_fts, 4.0, 2.0, 3.0, 1.0) AS bm25_score,
             snippet(chunks_fts, 3, '<<', '>>', '...', 24) AS snippet
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           JOIN docs d ON d.doc_id = c.doc_id
           WHERE chunks_fts MATCH ? AND d.trashed = 0
           ORDER BY bm25_score ASC
           LIMIT ?`,
        )
        .all(ftsQuery, limit)
    : [];

  let titleHits: DocTitleMatchRow[] = [];
  if (ftsHits.length < limit) {
    const escaped = query.toLowerCase().replace(/[\\%_]/g, "\\$&");
    titleHits = db
      .query<DocTitleMatchRow, [string, number]>(
        `SELECT doc_id, name, doc_type, folder_path
         FROM docs
         WHERE trashed = 0 AND lower(name) LIKE ? ESCAPE '\\'
         ORDER BY name ASC
         LIMIT ?`,
      )
      .all(`%${escaped}%`, limit);
  }
  return { ftsHits, titleHits };
}
