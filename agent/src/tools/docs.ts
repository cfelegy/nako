import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { docIndexPath, readDocWithChunks, resolveDocStoreRoot, withDocIndex } from "../docs/index-reader.ts";
export { escapeDocFtsQuery } from "../docs/index-reader.ts";

export type DocSearchDeps = {
  rootHome: string;
  env?: Record<string, string | undefined>;
};

function readGitHeadCommit(repoDir: string): string {
  try {
    const headPath = join(repoDir, ".git", "HEAD");
    if (!existsSync(headPath)) return "";
    const head = readFileSync(headPath, "utf8").trim();
    if (!head.startsWith("ref:")) return head;
    const refRel = head.slice(4).trim();
    const refPath = join(repoDir, ".git", refRel);
    if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim();
    const packedPath = join(repoDir, ".git", "packed-refs");
    if (!existsSync(packedPath)) return "";
    for (const line of readFileSync(packedPath, "utf8").split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === refRel && sha) return sha;
    }
    return "";
  } catch {
    return "";
  }
}

function openSearchLog(storeRoot: string): Database {
  mkdirSync(storeRoot, { recursive: true });
  const db = new Database(join(storeRoot, "search_log.sqlite"));
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA busy_timeout=5000");
  db.run(`
    CREATE TABLE IF NOT EXISTS search_events (
      search_id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      query TEXT NOT NULL,
      filters_json TEXT NOT NULL,
      retriever TEXT NOT NULL,
      index_commit TEXT NOT NULL,
      latency_ms REAL NOT NULL,
      results_json TEXT NOT NULL,
      caller TEXT NOT NULL DEFAULT 'native_tool'
    );
    CREATE TABLE IF NOT EXISTS search_judgments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      search_id TEXT,
      timestamp TEXT NOT NULL,
      query TEXT NOT NULL,
      outcome TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      chunk_location TEXT NOT NULL DEFAULT '',
      how_found TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      index_commit TEXT NOT NULL DEFAULT ''
    );
  `);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(search_judgments)").all();
  if (!cols.some((c) => c.name === "index_commit")) {
    db.run("ALTER TABLE search_judgments ADD COLUMN index_commit TEXT NOT NULL DEFAULT ''");
  }
  return db;
}

export function resolveStoreRoot(deps: DocSearchDeps): string {
  return resolveDocStoreRoot(deps.rootHome, deps.env);
}

/** Records whether a doc search found the right doc, stamped with the store's commit so the search can be replayed. */
export function logDocOutcome(
  deps: DocSearchDeps,
  args: { outcome: "hit" | "miss"; doc_id: string; query?: string; how_found?: string; notes?: string },
) {
  const storeRoot = resolveStoreRoot(deps);
  const logDb = openSearchLog(storeRoot);
  try {
    const indexCommit = readGitHeadCommit(join(storeRoot, "repo"));
    const query = args.query?.trim() ?? "";
    const res = logDb
      .query(
        "INSERT INTO search_judgments(search_id, timestamp, query, outcome, doc_id, chunk_location, how_found, notes, index_commit) VALUES (NULL, ?, ?, ?, ?, '', ?, ?, ?)",
      )
      .run(new Date().toISOString(), query, args.outcome, args.doc_id, args.how_found ?? "", args.notes ?? "", indexCommit);
    return { recorded: true, id: Number(res.lastInsertRowid), query, outcome: args.outcome, doc_id: args.doc_id, index_commit: indexCommit };
  } finally {
    logDb.close();
  }
}

/** One cached doc with its metadata and first `limit` chunks. */
export function readDoc(deps: DocSearchDeps, docId: string, limit: number) {
  const storeRoot = resolveStoreRoot(deps);
  const loaded = withDocIndex(storeRoot, (db) => ({ found: readDocWithChunks(db, docId, limit) }));
  if (!loaded) {
    return { error: `Local document cache index not initialized at ${docIndexPath(storeRoot)}. Run nako docs sync first.` };
  }
  if (!loaded.found) return { error: `No cached document ${docId}` };
  const { doc, chunks, totalChunks } = loaded.found;
  return {
    doc: {
      doc_id: doc.doc_id,
      name: doc.name,
      source: doc.source,
      account: doc.account,
      remote_id: doc.remote_id,
      doc_type: doc.doc_type,
      folder_path: doc.folder_path,
      modified_time: doc.modified_time,
      version: doc.version,
      head_revision_id: doc.head_revision_id,
      base_commit: doc.base_commit,
      web_view_link: doc.web_view_link,
      local_path: join(storeRoot, "repo", String(doc.local_path ?? "")),
      trashed: Boolean(doc.trashed),
      last_synced_at: doc.last_synced_at,
    },
    chunks,
    total_chunks: totalChunks,
    has_more: chunks.length < totalChunks,
  };
}
