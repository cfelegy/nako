import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { resolveDocStoreRoot } from "./index-reader.ts";
import {
  classifyDocType,
  sanitizeRefKey,
  sanitizeSegment,
  utcNowIso,
  type DocChunkInput,
} from "./chunking.ts";

export {
  MAX_CHUNK_CHARS,
  SHEET_ROWS_PER_CHUNK,
  chunkCsvText,
  chunkMarkdownDoc,
  chunkPdfPages,
  chunkPlainText,
  chunkSheetTabs,
  classifyDocType,
  colToA1,
  erpDeepLink,
  extractDocsStructure,
  makeErpDocId,
  makeGdriveDocId,
  sanitizeRefKey,
  sanitizeSegment,
  utcNowIso,
  type DocChunkInput,
  type DocsStructure,
  type SheetTabData,
} from "./chunking.ts";

export const DEFAULT_WORK_FOLDER_ID = "1OFzanD-HGP-1lnUY1w75iyAi4H61p7JG";
export const DEFAULT_WORK_FOLDER_NAME = "Finance x Nako";

export class DirtyDocError extends Error {
  readonly docId: string;
  readonly relDir: string;
  readonly dirtyFiles: string[];

  constructor(docId: string, relDir: string, dirtyFiles: string[]) {
    super(`Refusing to overwrite dirty local files in ${relDir} for ${docId}: ${dirtyFiles.join(", ")}`);
    this.name = "DirtyDocError";
    this.docId = docId;
    this.relDir = relDir;
    this.dirtyFiles = dirtyFiles;
  }
}

export type DocRecord = {
  doc_id: string;
  source: string;
  account: string;
  remote_id: string;
  name: string;
  mime_type: string;
  doc_type: string;
  folder_path: string;
  parents_json: string;
  owners_json: string;
  last_modifying_user: string;
  modified_time: string;
  version: string;
  head_revision_id: string;
  md5_checksum: string;
  size_bytes: number | null;
  web_view_link: string;
  local_path: string;
  base_commit: string;
  trashed: number;
  last_synced_at: string;
  meta_json: string;
};

export type FolderRecord = {
  id: string;
  name: string;
  parents: string[];
  trashed: boolean;
};

export type AccountConfig = {
  folders: Array<{ id: string; name?: string }>;
  tracked_file_ids: string[];
};

export type DocStoreConfig = {
  accounts: Record<string, AccountConfig>;
};

export type SaveDocumentInput = {
  docId: string;
  source: string;
  account: string;
  remoteId: string;
  name: string;
  mimeType: string;
  folderPath: string;
  parents: string[];
  owners: string[];
  lastModifyingUser: string;
  modifiedTime: string;
  version: string;
  headRevisionId: string;
  md5Checksum: string;
  sizeBytes: number | null;
  webViewLink: string;
  files: Record<string, string>;
  chunks: DocChunkInput[];
  syncRemote?: string;
  commitReason?: string;
  extraMeta?: Record<string, unknown>;
  allowDirty?: boolean;
};

export type SavedDocumentResult = {
  doc_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  local_path: string;
  rel_path: string;
  commit: string;
  base_commit: string;
  chunks: number;
  version: string;
  head_revision_id: string;
  modified_time: string;
};

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const gitBinary = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

export class DocStore {
  readonly root: string;
  readonly repoDir: string;
  readonly previewsDir: string;
  readonly indexDbPath: string;
  readonly searchLogDbPath: string;
  readonly configPath: string;
  readonly lockFilePath: string;
  #lockDepth = 0;

  constructor(root: string) {
    this.root = resolve(root);
    this.repoDir = join(this.root, "repo");
    this.previewsDir = join(this.root, "previews");
    this.indexDbPath = join(this.root, "index.sqlite");
    this.searchLogDbPath = join(this.root, "search_log.sqlite");
    this.configPath = join(this.root, "config.json");
    this.lockFilePath = join(this.root, "sync.lock.active");
  }

  static forRoot(rootHome: string, env?: Record<string, string | undefined>): DocStore {
    return new DocStore(resolveDocStoreRoot(rootHome, env));
  }

  async withLock<T>(fn: () => Promise<T> | T, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.#lockDepth > 0) {
      this.#lockDepth += 1;
      try {
        return await fn();
      } finally {
        this.#lockDepth -= 1;
      }
    }

    mkdirSync(this.root, { recursive: true });
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + Math.max(0, timeoutMs);

    while (true) {
      try {
        const fd = openSync(this.lockFilePath, "wx", 0o600);
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: utcNowIso() }) + "\n", "utf8");
        } finally {
          closeSync(fd);
        }
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw error;
        if (this.#clearStaleLock()) continue;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for doc-store lock after ${(timeoutMs / 1000).toFixed(1)}s`, { cause: error });
        }
        await Bun.sleep(50);
      }
    }

    this.#lockDepth = 1;
    try {
      return await fn();
    } finally {
      this.#lockDepth = 0;
      try {
        unlinkSync(this.lockFilePath);
      } catch {
        // Lock already cleaned up.
      }
    }
  }

  #clearStaleLock(): boolean {
    try {
      const raw = readFileSync(this.lockFilePath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: number };
      if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
        unlinkSync(this.lockFilePath);
        return true;
      }
    } catch {
      try {
        const st = statSync(this.lockFilePath);
        if (Date.now() - st.mtimeMs > 10 * 60_000) {
          unlinkSync(this.lockFilePath);
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  ensureInitialized(): void {
    mkdirSync(this.root, { recursive: true });
    mkdirSync(this.repoDir, { recursive: true });
    if (!existsSync(join(this.repoDir, ".git"))) {
      this.git(["init", "-b", "main"]);
      this.git(["config", "user.name", "Nako Doc Sync"]);
      this.git(["config", "user.email", "doc-sync@nako.invalid"]);
      this.git(["config", "commit.gpgsign", "false"]);
      writeFileSync(
        join(this.repoDir, "README.md"),
        "# Nako Local Document Store\n\nGit-backed local mirror of Google Drive and ERP context documents.\n",
        "utf8",
      );
      this.git(["add", "README.md"]);
      this.git(["commit", "-m", "Initialize local document store"]);
    }
    this.#initIndexDb();
    if (!existsSync(this.configPath)) {
      const defaultCfg: DocStoreConfig = {
        accounts: {
          work: {
            folders: [{ id: DEFAULT_WORK_FOLDER_ID, name: DEFAULT_WORK_FOLDER_NAME }],
            tracked_file_ids: [],
          },
        },
      };
      this.saveConfig(defaultCfg);
    }
  }

  git(args: string[], options: { check?: boolean } = {}): { exitCode: number; stdout: string; stderr: string } {
    const check = options.check ?? true;
    const proc = Bun.spawnSync([gitBinary, "-C", this.repoDir, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = Buffer.from(proc.stdout).toString("utf8");
    const stderr = Buffer.from(proc.stderr).toString("utf8");
    if (check && proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${stderr.trim() || stdout.trim()}`);
    }
    return { exitCode: proc.exitCode, stdout, stderr };
  }

  headCommit(): string {
    const res = this.git(["rev-parse", "HEAD"], { check: false });
    return res.exitCode === 0 ? res.stdout.trim() : "";
  }

  #withIndex<T>(fn: (db: Database) => T): T {
    const db = new Database(this.indexDbPath);
    // Set the timeout first: switching to WAL also needs the lock, which a closing reader can hold.
    db.run("PRAGMA busy_timeout=30000");
    db.run("PRAGMA journal_mode=WAL");
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  #initIndexDb(): void {
    this.#withIndex((db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS docs (
          doc_id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          account TEXT NOT NULL DEFAULT '',
          remote_id TEXT NOT NULL,
          name TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT '',
          doc_type TEXT NOT NULL DEFAULT 'other',
          folder_path TEXT NOT NULL DEFAULT '',
          parents_json TEXT NOT NULL DEFAULT '[]',
          owners_json TEXT NOT NULL DEFAULT '[]',
          last_modifying_user TEXT NOT NULL DEFAULT '',
          modified_time TEXT NOT NULL DEFAULT '',
          version TEXT NOT NULL DEFAULT '',
          head_revision_id TEXT NOT NULL DEFAULT '',
          md5_checksum TEXT NOT NULL DEFAULT '',
          size_bytes INTEGER,
          web_view_link TEXT NOT NULL DEFAULT '',
          local_path TEXT NOT NULL DEFAULT '',
          base_commit TEXT NOT NULL DEFAULT '',
          trashed INTEGER NOT NULL DEFAULT 0,
          last_synced_at TEXT NOT NULL DEFAULT '',
          meta_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_docs_folder ON docs(folder_path);
        CREATE INDEX IF NOT EXISTS idx_docs_type ON docs(doc_type);
        CREATE INDEX IF NOT EXISTS idx_docs_source ON docs(source);
        CREATE INDEX IF NOT EXISTS idx_docs_modified ON docs(modified_time);
        CREATE INDEX IF NOT EXISTS idx_docs_remote ON docs(account, remote_id);

        CREATE TABLE IF NOT EXISTS chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          location TEXT NOT NULL,
          deep_link TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL,
          line_start INTEGER,
          line_end INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
          title,
          folder_path,
          location,
          content,
          tokenize='porter unicode61'
        );

        CREATE TABLE IF NOT EXISTS folder_tree (
          account TEXT NOT NULL,
          folder_id TEXT NOT NULL,
          name TEXT NOT NULL,
          parents_json TEXT NOT NULL DEFAULT '[]',
          trashed INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (account, folder_id)
        );

        CREATE TABLE IF NOT EXISTS sync_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS remote_refs (
          doc_id TEXT NOT NULL,
          remote_name TEXT NOT NULL,
          remote_id TEXT NOT NULL,
          base_commit TEXT NOT NULL,
          base_rel_dir TEXT NOT NULL,
          revision_id TEXT NOT NULL DEFAULT '',
          version TEXT NOT NULL DEFAULT '',
          modified_time TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (doc_id, remote_name)
        );
      `);
    });
  }

  loadConfig(): DocStoreConfig {
    this.ensureInitialized();
    const raw = JSON.parse(readFileSync(this.configPath, "utf8")) as Partial<DocStoreConfig>;
    return { accounts: raw.accounts ?? {} };
  }

  saveConfig(cfg: DocStoreConfig): void {
    mkdirSync(this.root, { recursive: true });
    const tmp = `${this.configPath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    renameSync(tmp, this.configPath);
  }

  watchedFolderIds(account: string | null | undefined): Set<string> {
    const cfg = this.loadConfig();
    const ac = cfg.accounts[account || "default"];
    return new Set((ac?.folders ?? []).map((f) => f.id).filter(Boolean));
  }

  trackedFileIds(account: string | null | undefined): Set<string> {
    const cfg = this.loadConfig();
    const ac = cfg.accounts[account || "default"];
    return new Set((ac?.tracked_file_ids ?? []).filter(Boolean));
  }

  addTrackedFile(account: string | null | undefined, fileId: string): void {
    const acct = account || "default";
    const cfg = this.loadConfig();
    const ac = cfg.accounts[acct] ?? (cfg.accounts[acct] = { folders: [], tracked_file_ids: [] });
    if (!ac.tracked_file_ids.includes(fileId)) {
      ac.tracked_file_ids.push(fileId);
      this.saveConfig(cfg);
    }
  }

  getSyncState(key: string, defaultValue = ""): string {
    return this.#withIndex((db) => {
      const row = db.query<{ value: string }, [string]>("SELECT value FROM sync_state WHERE key = ?").get(key);
      return row ? row.value : defaultValue;
    });
  }

  setSyncState(key: string, value: string): void {
    this.#withIndex((db) => {
      db.query("INSERT INTO sync_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
    });
  }

  upsertFolder(account: string | null | undefined, folderId: string, name: string, parents: string[] = [], trashed = false): void {
    const acct = account || "default";
    this.#withIndex((db) => {
      db.query(
        `INSERT INTO folder_tree(account, folder_id, name, parents_json, trashed)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account, folder_id) DO UPDATE SET
           name=excluded.name,
           parents_json=excluded.parents_json,
           trashed=excluded.trashed`,
      ).run(acct, folderId, name, JSON.stringify(parents), trashed ? 1 : 0);
    });
  }

  getFolder(account: string | null | undefined, folderId: string): FolderRecord | null {
    const acct = account || "default";
    return this.#withIndex((db) => {
      const row = db
        .query<{ folder_id: string; name: string; parents_json: string; trashed: number }, [string, string]>(
          "SELECT folder_id, name, parents_json, trashed FROM folder_tree WHERE account = ? AND folder_id = ?",
        )
        .get(acct, folderId);
      if (!row) return null;
      return {
        id: row.folder_id,
        name: row.name,
        parents: JSON.parse(row.parents_json || "[]") as string[],
        trashed: Boolean(row.trashed),
      };
    });
  }

  resolveFolderPath(account: string | null | undefined, parents: string[] | null | undefined): string {
    if (!parents || parents.length === 0) return "";
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = parents[0] ?? "";
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const folder = this.getFolder(account, cur);
      if (!folder) break;
      parts.push(folder.name);
      cur = folder.parents[0] ?? "";
    }
    return parts.toReversed().join("/");
  }

  isUnderWatchedFolder(account: string | null | undefined, parents: string[] | null | undefined): boolean {
    const watched = this.watchedFolderIds(account);
    if (watched.size === 0 || !parents || parents.length === 0) return false;
    const stack = [...parents];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const fid = stack.pop()!;
      if (seen.has(fid)) continue;
      seen.add(fid);
      if (watched.has(fid)) return true;
      const folder = this.getFolder(account, fid);
      if (folder && !folder.trashed) stack.push(...folder.parents);
    }
    return false;
  }

  isInScope(account: string | null | undefined, fileId: string, parents: string[] | null | undefined): boolean {
    if (this.trackedFileIds(account).has(fileId)) return true;
    return this.isUnderWatchedFolder(account, parents);
  }

  computeRelDir(input: { source: string; account: string; folderPath: string; name: string; remoteId: string }): string {
    const leaf = `${sanitizeSegment(input.name)}__${sanitizeSegment(input.remoteId, 64)}`;
    if (input.source === "erp_context") return `erp/${leaf}`;
    const parts = ["drive", sanitizeSegment(input.account || "default")];
    if (input.folderPath) {
      for (const seg of input.folderPath.split("/")) {
        if (seg.trim()) parts.push(sanitizeSegment(seg));
      }
    }
    parts.push(leaf);
    return parts.join("/");
  }

  getDoc(docId: string): DocRecord | null {
    return this.#withIndex((db) => db.query<DocRecord, [string]>("SELECT * FROM docs WHERE doc_id = ?").get(docId) ?? null);
  }

  listActiveDriveDocs(account: string): Array<{ doc_id: string; remote_id: string; parents_json: string; folder_path: string }> {
    return this.#withIndex((db) =>
      db
        .query<{ doc_id: string; remote_id: string; parents_json: string; folder_path: string }, [string]>(
          "SELECT doc_id, remote_id, parents_json, folder_path FROM docs WHERE account = ? AND source = 'gdrive' AND trashed = 0",
        )
        .all(account),
    );
  }

  listActiveErpDocs(): Array<{ doc_id: string; remote_id: string }> {
    return this.#withIndex((db) =>
      db
        .query<{ doc_id: string; remote_id: string }, []>(
          "SELECT doc_id, remote_id FROM docs WHERE source = 'erp_context' AND trashed = 0",
        )
        .all(),
    );
  }

  findDocByErpId(erpId: string): DocRecord | null {
    return this.#withIndex((db) => {
      const viaRef = db
        .query<DocRecord, [string]>(
          `SELECT d.* FROM docs d
           JOIN remote_refs r ON r.doc_id = d.doc_id
           WHERE r.remote_name = 'erp_context' AND r.remote_id = ?
           LIMIT 1`,
        )
        .get(erpId);
      if (viaRef) return viaRef;
      return db.query<DocRecord, [string]>("SELECT * FROM docs WHERE source = 'erp_context' AND remote_id = ? LIMIT 1").get(erpId) ?? null;
    });
  }

  isDocDirDirty(relDir: string): string[] {
    if (!relDir) return [];
    const absDir = join(this.repoDir, relDir);
    if (!existsSync(absDir)) return [];
    const res = this.git(["status", "--porcelain", "-z", "-uall", "--", relDir], { check: false });
    if (res.exitCode !== 0) return [];
    const dirty: string[] = [];
    const entries = res.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      if (path) dirty.push(path);
      if (/[RC]/.test(xy)) i += 1;
    }
    return dirty;
  }

  #buildDocMeta(input: SaveDocumentInput, existing: DocRecord | null, docType: string, syncRemote: string): Record<string, unknown> {
    let prevMeta: Record<string, unknown> = {};
    if (existing?.meta_json) {
      try {
        prevMeta = JSON.parse(existing.meta_json) as Record<string, unknown>;
      } catch {
        prevMeta = {};
      }
    }
    const prevRemotes = (prevMeta.remotes as Record<string, unknown> | undefined) ?? undefined;
    const remotes: Record<string, unknown> = {
      ...prevRemotes,
      [syncRemote]: {
        account: input.account,
        id: input.remoteId,
        revision_id: input.headRevisionId,
        version: String(input.version || ""),
        modified_time: input.modifiedTime,
        web_view_link: input.webViewLink,
      },
    };
    return {
      doc_id: input.docId,
      source: input.source,
      account: input.account,
      id: input.remoteId,
      name: input.name,
      mimeType: input.mimeType,
      docType,
      parents: input.parents,
      folderPath: input.folderPath,
      owners: input.owners,
      lastModifyingUser: input.lastModifyingUser,
      modifiedTime: input.modifiedTime,
      version: String(input.version || ""),
      headRevisionId: input.headRevisionId,
      md5Checksum: input.md5Checksum,
      size: input.sizeBytes,
      webViewLink: input.webViewLink,
      trashed: false,
      remotes,
      ...input.extraMeta,
    };
  }

  #writeAndCommitDocDir(
    input: SaveDocumentInput,
    oldRelDir: string,
    newRelDir: string,
    meta: Record<string, unknown>,
    syncRemote: string,
    commitReason: string,
  ): string {
    const newAbsDir = join(this.repoDir, newRelDir);
    const oldAbsDir = oldRelDir ? join(this.repoDir, oldRelDir) : "";

    if (oldAbsDir && oldRelDir !== newRelDir && existsSync(oldAbsDir)) {
      mkdirSync(dirname(newAbsDir), { recursive: true });
      if (existsSync(newAbsDir)) rmSync(newAbsDir, { recursive: true, force: true });
      const mv = this.git(["mv", oldRelDir, newRelDir], { check: false });
      if (mv.exitCode !== 0) renameSync(oldAbsDir, newAbsDir);
    }

    mkdirSync(newAbsDir, { recursive: true });

    const expectedRelFiles = new Set([...Object.keys(input.files), "meta.json", "erp_base.md"]);
    for (const filePath of walkFiles(newAbsDir)) {
      const rel = relative(newAbsDir, filePath).replaceAll("\\", "/");
      if (!expectedRelFiles.has(rel)) unlinkSync(filePath);
    }

    for (const [relFile, content] of Object.entries(input.files)) {
      const dest = join(newAbsDir, relFile);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
    }

    writeFileSync(join(newAbsDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    if (oldRelDir && oldRelDir !== newRelDir) {
      this.git(["add", "-A", "--", oldRelDir], { check: false });
    }
    this.git(["add", "-A", "--", newRelDir]);

    const diffRes = this.git(["diff", "--cached", "--quiet"], { check: false });
    let commitSha = this.headCommit();
    if (diffRes.exitCode !== 0) {
      const msg = [
        `${commitReason} ${input.docId} (${input.name})`,
        "",
        `Doc-Id: ${input.docId}`,
        `Remote: ${syncRemote}:${input.remoteId}`,
        `Upstream-Revision: ${input.headRevisionId || ""}`,
        `Upstream-Version: ${input.version || ""}`,
        `Upstream-Modified: ${input.modifiedTime || ""}`,
      ].join("\n");
      this.git(["commit", "-m", msg]);
      commitSha = this.headCommit();
    }

    if (commitSha) {
      const refName = `refs/doc-remotes/${sanitizeRefKey(syncRemote)}/${sanitizeRefKey(input.docId)}`;
      this.git(["update-ref", refName, commitSha], { check: false });
    }
    return commitSha;
  }

  #upsertDocIndex(
    input: SaveDocumentInput,
    existing: DocRecord | null,
    docType: string,
    newRelDir: string,
    commitSha: string,
    now: string,
    meta: Record<string, unknown>,
    syncRemote: string,
  ): void {
    this.#withIndex((db) => {
      db.transaction(() => {
        db.query(
          `INSERT INTO docs (
            doc_id, source, account, remote_id, name, mime_type, doc_type,
            folder_path, parents_json, owners_json, last_modifying_user,
            modified_time, version, head_revision_id, md5_checksum, size_bytes,
            web_view_link, local_path, base_commit, trashed, last_synced_at, meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
          ON CONFLICT(doc_id) DO UPDATE SET
            source=excluded.source,
            account=excluded.account,
            remote_id=excluded.remote_id,
            name=excluded.name,
            mime_type=excluded.mime_type,
            doc_type=excluded.doc_type,
            folder_path=excluded.folder_path,
            parents_json=excluded.parents_json,
            owners_json=excluded.owners_json,
            last_modifying_user=excluded.last_modifying_user,
            modified_time=excluded.modified_time,
            version=excluded.version,
            head_revision_id=excluded.head_revision_id,
            md5_checksum=excluded.md5_checksum,
            size_bytes=excluded.size_bytes,
            web_view_link=excluded.web_view_link,
            local_path=excluded.local_path,
            base_commit=excluded.base_commit,
            trashed=0,
            last_synced_at=excluded.last_synced_at,
            meta_json=excluded.meta_json`,
        ).run(
          input.docId,
          input.source,
          input.account,
          input.remoteId,
          input.name,
          input.mimeType,
          docType,
          input.folderPath,
          JSON.stringify(input.parents),
          JSON.stringify(input.owners),
          input.lastModifyingUser,
          input.modifiedTime,
          String(input.version || ""),
          input.headRevisionId || "",
          input.md5Checksum || "",
          input.sizeBytes,
          input.webViewLink || "",
          newRelDir,
          commitSha,
          now,
          JSON.stringify(meta),
        );

        db.query(
          `INSERT INTO remote_refs (
            doc_id, remote_name, remote_id, base_commit, base_rel_dir,
            revision_id, version, modified_time
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(doc_id, remote_name) DO UPDATE SET
            remote_id=excluded.remote_id,
            base_commit=excluded.base_commit,
            base_rel_dir=excluded.base_rel_dir,
            revision_id=excluded.revision_id,
            version=excluded.version,
            modified_time=excluded.modified_time`,
        ).run(
          input.docId,
          syncRemote,
          input.remoteId,
          commitSha,
          newRelDir,
          input.headRevisionId || "",
          String(input.version || ""),
          input.modifiedTime || "",
        );

        this.#replaceDocChunks(db, existing, input);
      })();
    });
  }

  saveDocument(input: SaveDocumentInput): SavedDocumentResult {
    this.ensureInitialized();
    const docType = classifyDocType(input.mimeType, input.name, input.source);
    const now = utcNowIso();
    const syncRemote = input.syncRemote ?? "gdrive";
    const commitReason = input.commitReason ?? "Sync";

    const existing = this.getDoc(input.docId);
    const oldRelDir = existing?.local_path ?? "";
    const newRelDir = this.computeRelDir({
      source: input.source,
      account: input.account,
      folderPath: input.folderPath,
      name: input.name,
      remoteId: input.remoteId,
    });

    if (!input.allowDirty) {
      for (const checkDir of new Set([oldRelDir, newRelDir])) {
        if (!checkDir) continue;
        const dirty = this.isDocDirDirty(checkDir);
        if (dirty.length > 0) throw new DirtyDocError(input.docId, checkDir, dirty);
      }
    }

    const meta = this.#buildDocMeta(input, existing, docType, syncRemote);
    const commitSha = this.#writeAndCommitDocDir(input, oldRelDir, newRelDir, meta, syncRemote, commitReason);
    this.#upsertDocIndex(input, existing, docType, newRelDir, commitSha, now, meta, syncRemote);

    return {
      doc_id: input.docId,
      name: input.name,
      doc_type: docType,
      folder_path: input.folderPath,
      local_path: join(this.repoDir, newRelDir),
      rel_path: newRelDir,
      commit: commitSha,
      base_commit: commitSha,
      chunks: input.chunks.length,
      version: String(input.version || ""),
      head_revision_id: input.headRevisionId || "",
      modified_time: input.modifiedTime || "",
    };
  }

  /** Rewrites only the chunks that changed. Search rows also hold the title and folder, so a rename or move rewrites them all. */
  #replaceDocChunks(db: Database, existing: DocRecord | null, input: SaveDocumentInput): void {
    const { docId, name, folderPath, chunks } = input;
    const oldRows = db
      .query<DocChunkInput & { id: number; chunk_index: number }, [string]>(
        "SELECT id, chunk_index, location, deep_link, content, line_start, line_end FROM chunks WHERE doc_id = ? ORDER BY chunk_index, id",
      )
      .all(docId);
    const sameHeading = existing?.name === name && existing.folder_path === folderPath;
    const delFts = db.query("DELETE FROM chunks_fts WHERE rowid = ?");
    const insFts = db.query("INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)");
    const delChunk = db.query("DELETE FROM chunks WHERE id = ?");
    const updChunk = db.query(
      "UPDATE chunks SET chunk_index = ?, location = ?, deep_link = ?, content = ?, line_start = ?, line_end = ? WHERE id = ?",
    );
    const insChunk = db.query(
      "INSERT INTO chunks(doc_id, chunk_index, location, deep_link, content, line_start, line_end) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (let idx = 0; idx < chunks.length; idx++) {
      const ch = chunks[idx]!;
      const old = oldRows[idx];
      if (!old) {
        const res = insChunk.run(docId, idx, ch.location, ch.deep_link, ch.content, ch.line_start, ch.line_end);
        insFts.run(Number(res.lastInsertRowid), name, folderPath, ch.location, ch.content);
        continue;
      }
      const sameText = old.location === ch.location && old.content === ch.content;
      if (!sameText || old.chunk_index !== idx || old.deep_link !== ch.deep_link || old.line_start !== ch.line_start || old.line_end !== ch.line_end) {
        updChunk.run(idx, ch.location, ch.deep_link, ch.content, ch.line_start, ch.line_end, old.id);
      }
      if (!sameText || !sameHeading) {
        delFts.run(old.id);
        insFts.run(old.id, name, folderPath, ch.location, ch.content);
      }
    }
    for (const old of oldRows.slice(chunks.length)) {
      delFts.run(old.id);
      delChunk.run(old.id);
    }
  }

  markTrashed(docId: string, options: { reason?: string; allowDirty?: boolean } = {}): boolean {
    const existing = this.getDoc(docId);
    if (!existing) return false;
    const relDir = existing.local_path || "";
    if (relDir && !options.allowDirty) {
      const dirty = this.isDocDirDirty(relDir);
      if (dirty.length > 0) throw new DirtyDocError(docId, relDir, dirty);
    }
    const absDir = relDir ? join(this.repoDir, relDir) : "";
    if (absDir && existsSync(absDir)) {
      const rmRes = this.git(["rm", "-rf", "--", relDir], { check: false });
      if (rmRes.exitCode !== 0) {
        rmSync(absDir, { recursive: true, force: true });
        this.git(["add", "-A", "--", relDir], { check: false });
      }
      if (this.git(["diff", "--cached", "--quiet"], { check: false }).exitCode !== 0) {
        this.git(["commit", "-m", `${options.reason ?? "Trash/delete"} ${docId} (${existing.name})\n\nDoc-Id: ${docId}\nTrashed: true`]);
      }
    }

    this.#withIndex((db) => {
      db.transaction(() => {
        const oldRows = db.query<{ id: number }, [string]>("SELECT id FROM chunks WHERE doc_id = ?").all(docId);
        const delFts = db.query("DELETE FROM chunks_fts WHERE rowid = ?");
        for (const r of oldRows) delFts.run(r.id);
        db.query("DELETE FROM chunks WHERE doc_id = ?").run(docId);
        db.query("UPDATE docs SET trashed = 1, last_synced_at = ? WHERE doc_id = ?").run(utcNowIso(), docId);
      })();
    });
    this.removeDocPreviews(docId);
    return true;
  }

  previewDirFor(docId: string): string {
    return join(this.previewsDir, sanitizeRefKey(docId));
  }

  hasFreshSlidePreview(docId: string, revisionKey: string): boolean {
    if (!revisionKey) return false;
    const dir = this.previewDirFor(docId);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object") return false;
    const rec = parsed as Record<string, unknown>;
    if (rec.doc_id !== docId || rec.revision_key !== revisionKey) return false;
    const pdfFile = typeof rec.pdf_file === "string" ? rec.pdf_file : "";
    if (pdfFile && !existsSync(join(dir, pdfFile))) return false;
    if (!Array.isArray(rec.slides) || rec.slides.length === 0) return false;
    return rec.slides.every((item) => {
      if (!item || typeof item !== "object") return false;
      const asset = (item as Record<string, unknown>).asset;
      return typeof asset === "string" && asset.length > 0 && !asset.includes("/") && !asset.includes("\\") && existsSync(join(dir, asset));
    });
  }

  readCachedSlidePdf(docId: string, revisionKey: string): Uint8Array | null {
    if (!this.hasFreshSlidePreview(docId, revisionKey)) return null;
    const dir = this.previewDirFor(docId);
    try {
      const parsed = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
      const pdfFile = typeof parsed.pdf_file === "string" ? parsed.pdf_file : "";
      if (!pdfFile || pdfFile.includes("/") || pdfFile.includes("\\")) return null;
      const pdfPath = join(dir, pdfFile);
      return existsSync(pdfPath) ? new Uint8Array(readFileSync(pdfPath)) : null;
    } catch {
      return null;
    }
  }

  saveSlidePreviews(input: {
    docId: string;
    revisionKey: string;
    pdfBytes: Uint8Array;
    slidePngs: Uint8Array[];
    slidesMeta?: Array<{ index: number; title: string; notes: string }>;
  }): { slide_count: number; revision_key: string } {
    if (input.slidePngs.length === 0) throw new Error("slidePngs must not be empty");
    mkdirSync(this.previewsDir, { recursive: true });
    const staging = join(this.previewsDir, `.staging-${randomUUID()}`);
    mkdirSync(staging, { recursive: true });
    const metaByIndex = new Map((input.slidesMeta ?? []).map((m) => [m.index, m]));
    try {
      const pdfFile = input.pdfBytes.length > 0 ? "deck.pdf" : "";
      if (pdfFile) writeFileSync(join(staging, pdfFile), input.pdfBytes);
      const slides = input.slidePngs.map((png, idx) => {
        const slideIndex = idx + 1;
        const asset = `slide-${String(slideIndex).padStart(3, "0")}.png`;
        writeFileSync(join(staging, asset), png);
        const meta = metaByIndex.get(slideIndex);
        return { index: slideIndex, title: meta?.title ?? "", asset, notes: meta?.notes ?? "" };
      });
      const manifest = {
        doc_id: input.docId,
        revision_key: input.revisionKey,
        pdf_file: pdfFile,
        slide_count: slides.length,
        updated_at: utcNowIso(),
        slides,
      };
      writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      const target = this.previewDirFor(input.docId);
      const backup = existsSync(target) ? join(this.previewsDir, `.old-${randomUUID()}`) : null;
      if (backup) renameSync(target, backup);
      try {
        renameSync(staging, target);
      } catch (err) {
        if (backup && existsSync(backup) && !existsSync(target)) renameSync(backup, target);
        throw err;
      }
      if (backup && existsSync(backup)) rmSync(backup, { recursive: true, force: true });
      return { slide_count: slides.length, revision_key: input.revisionKey };
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  removeDocPreviews(docId: string): void {
    const dir = this.previewDirFor(docId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }

  updateDocFolderPath(docId: string, newFolderPath: string, parents?: string[], options: { allowDirty?: boolean } = {}): boolean {
    const existing = this.getDoc(docId);
    if (!existing || existing.trashed) return false;
    if (existing.folder_path === newFolderPath) return false;

    const oldRelDir = existing.local_path;
    if (oldRelDir && !options.allowDirty) {
      const dirty = this.isDocDirDirty(oldRelDir);
      if (dirty.length > 0) throw new DirtyDocError(docId, oldRelDir, dirty);
    }
    const newRelDir = this.computeRelDir({
      source: existing.source,
      account: existing.account,
      folderPath: newFolderPath,
      name: existing.name,
      remoteId: existing.remote_id,
    });
    const oldAbs = join(this.repoDir, oldRelDir);
    const newAbs = join(this.repoDir, newRelDir);
    if (existsSync(oldAbs) && oldRelDir !== newRelDir) {
      mkdirSync(dirname(newAbs), { recursive: true });
      if (existsSync(newAbs)) rmSync(newAbs, { recursive: true, force: true });
      const mv = this.git(["mv", oldRelDir, newRelDir], { check: false });
      if (mv.exitCode !== 0) {
        renameSync(oldAbs, newAbs);
        this.git(["add", "-A", "--", oldRelDir, newRelDir]);
      }
    }

    const metaPath = join(newAbs, "meta.json");
    const meta: Record<string, unknown> = existsSync(metaPath) ? (JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>) : {};
    meta.folderPath = newFolderPath;
    if (parents !== undefined) meta.parents = parents;
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    this.git(["add", "-A", "--", newRelDir]);
    if (this.git(["diff", "--cached", "--quiet"], { check: false }).exitCode !== 0) {
      this.git(["commit", "-m", `Move ${docId} to ${newFolderPath}\n\nDoc-Id: ${docId}`]);
    }

    this.#withIndex((db) => {
      db.transaction(() => {
        db.query("UPDATE docs SET folder_path=?, local_path=?, parents_json=?, meta_json=? WHERE doc_id=?").run(
          newFolderPath,
          newRelDir,
          JSON.stringify(parents ?? (JSON.parse(existing.parents_json || "[]") as string[])),
          JSON.stringify(meta),
          docId,
        );
        const rows = db.query<{ id: number; location: string; content: string }, [string]>("SELECT id, location, content FROM chunks WHERE doc_id = ?").all(docId);
        const delFts = db.query("DELETE FROM chunks_fts WHERE rowid = ?");
        const insFts = db.query("INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)");
        for (const r of rows) {
          delFts.run(r.id);
          insFts.run(r.id, existing.name, newFolderPath, r.location, r.content);
        }
      })();
    });
    return true;
  }
}
