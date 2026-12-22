/** ERP context doc sync: pull, diff, trash detection, and retry tracking. */
import type { FetchLike } from "./http.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildErpBackend, DEFAULT_ERP_SERVER_NAME, type ErpContextBackend } from "./erp.ts";
import {
  chunkMarkdownDoc,
  DirtyDocError,
  DocStore,
  makeErpDocId,
  utcNowIso,
  type SavedDocumentResult,
} from "../../../../agent/src/docs/store.ts";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  errorMessage,
  loadJsonState,
  saveJsonState,
  type DocumentProvider,
  type ErpSyncStats,
  type QueuedDirty,
  type QueuedFailure,
} from "./sync-types.ts";

export async function pullErpDoc(
  store: DocStore,
  erpBackend: ErpContextBackend,
  erpId: string,
  options: { docId?: string; commitReason?: string; allowDirty?: boolean } = {},
): Promise<SavedDocumentResult> {
  store.ensureInitialized();
  const doc = await erpBackend.getDoc(erpId);
  const targetDocId = options.docId || makeErpDocId(erpId);
  const title = doc.title || erpId;
  const body = doc.body ?? "";
  const revision = String(doc.revision ?? 1);
  const updatedAt = doc.updatedAt ?? "";
  const owner = doc.owner?.name ?? "";
  const updatedBy = doc.updatedBy?.name ?? "";
  const webLink = `https://erp.fragile.co/context/${erpId}`;

  const chunks = chunkMarkdownDoc(body, { webViewLink: webLink, erpId });
  return store.saveDocument({
    docId: targetDocId,
    source: "erp_context",
    account: "erp",
    remoteId: erpId,
    name: title,
    mimeType: "text/markdown",
    folderPath: "ERP Context",
    parents: [],
    owners: owner ? [owner] : [],
    lastModifyingUser: updatedBy,
    modifiedTime: updatedAt,
    version: revision,
    headRevisionId: revision,
    md5Checksum: "",
    sizeBytes: Buffer.byteLength(body, "utf8"),
    webViewLink: webLink,
    files: { "content.md": body.endsWith("\n") ? body : `${body}\n` },
    chunks,
    syncRemote: "erp_context",
    commitReason: options.commitReason ?? "Sync",
    allowDirty: options.allowDirty,
  });
}

function recordDirtyErp(
  err: DirtyDocError,
  erpId: string,
  dirtyDocs: Record<string, QueuedDirty>,
  stats: ErpSyncStats,
): void {
  const entry: QueuedDirty = { doc_id: err.docId, rel_dir: err.relDir, dirty_files: err.dirtyFiles, flagged_at: utcNowIso() };
  dirtyDocs[erpId] = entry;
  stats.dirty_skipped.push({ erp_id: erpId, ...entry });
}

async function syncErpItem(
  store: DocStore,
  erpBackend: ErpContextBackend,
  item: { id?: string; revision?: number | string; updatedAt?: string; title?: string },
  stats: ErpSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const erpId = String(item.id ?? "");
  const linked = store.findDocByErpId(erpId);
  if (linked && linked.source !== "erp_context") {
    stats.skipped += 1;
    delete failedPulls[erpId];
    delete dirtyDocs[erpId];
    return;
  }

  const docId = makeErpDocId(erpId);
  const existing = store.getDoc(docId);
  const itemRev = item.revision !== undefined && item.revision !== null ? String(item.revision) : "";
  const itemUpdated = item.updatedAt ?? "";
  const itemTitle = item.title ?? "";

  const unchanged =
    existing &&
    !existing.trashed &&
    !(erpId in failedPulls) &&
    !(erpId in dirtyDocs) &&
    existing.version === itemRev &&
    existing.modified_time === itemUpdated &&
    existing.name === itemTitle;
  if (unchanged) {
    stats.skipped += 1;
    return;
  }

  try {
    await pullErpDoc(store, erpBackend, erpId, { docId, commitReason: "Sync" });
    stats.pulled += 1;
    delete failedPulls[erpId];
    delete dirtyDocs[erpId];
  } catch (err) {
    if (err instanceof DirtyDocError) {
      recordDirtyErp(err, erpId, dirtyDocs, stats);
    } else {
      const msg = errorMessage(err);
      const prev = failedPulls[erpId];
      failedPulls[erpId] = { name: itemTitle, error: msg, failed_at: utcNowIso(), attempts: (prev?.attempts ?? 0) + 1 };
      stats.errors.push({ erp_id: erpId, name: itemTitle, error: msg });
    }
  }
}

export async function syncErpContext(
  store: DocStore,
  erpBackend: ErpContextBackend,
  options: { lockTimeoutMs?: number } = {},
): Promise<ErpSyncStats> {
  store.ensureInitialized();
  const t0 = performance.now();
  const failedKey = "failed_pulls:erp_context";
  const dirtyKey = "dirty_docs:erp_context";
  const stats: ErpSyncStats = {
    source: "erp_context",
    listed: 0,
    pulled: 0,
    removed: 0,
    skipped: 0,
    dirty_skipped: [],
    pending_retries: 0,
    errors: [],
    duration_ms: 0,
  };

  await store.withLock(
    async () => {
      const failedPulls = loadJsonState<QueuedFailure>(store, failedKey);
      const dirtyDocs = loadJsonState<QueuedDirty>(store, dirtyKey);

      const summaries = [];
      let page = 1;
      while (true) {
        const res = await erpBackend.listDocs({ page, limit: 100 });
        summaries.push(...(res.data ?? []));
        if (!res.pageInfo?.hasNextPage) break;
        page += 1;
      }
      stats.listed = summaries.length;

      const seenErpIds = new Set<string>();
      for (const item of summaries) {
        const erpId = String(item.id ?? "");
        if (!erpId) continue;
        seenErpIds.add(erpId);
        await syncErpItem(store, erpBackend, item, stats, failedPulls, dirtyDocs);
      }

      for (const row of store.listActiveErpDocs()) {
        if (seenErpIds.has(row.remote_id)) continue;
        try {
          store.markTrashed(row.doc_id, { reason: "Removed from ERP Context" });
          stats.removed += 1;
          delete failedPulls[row.remote_id];
          delete dirtyDocs[row.remote_id];
        } catch (err) {
          if (err instanceof DirtyDocError) recordDirtyErp(err, row.remote_id, dirtyDocs, stats);
          else throw err;
        }
      }

      saveJsonState(store, failedKey, failedPulls);
      saveJsonState(store, dirtyKey, dirtyDocs);
      stats.pending_retries = Object.keys(failedPulls).length;
    },
    { timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS },
  );

  stats.duration_ms = Number((performance.now() - t0).toFixed(2));
  return stats;
}

export function erpConfigured(rootHome: string, env: Record<string, string | undefined>, server?: string): boolean {
  return Boolean(env.NAKO_ERP_TOKEN?.trim()) || existsSync(join(rootHome, "mcp-tokens", `${server || DEFAULT_ERP_SERVER_NAME}.json`));
}

export function erpProvider(
  rootHome: string,
  env: Record<string, string | undefined>,
  options: { serverName?: string; apiUrl?: string; application?: FetchLike },
): DocumentProvider<ErpSyncStats | null> {
  return {
    source: "erp_context",
    label: "ERP",
    configured: Boolean(options.application) || erpConfigured(rootHome, env, options.serverName),
    async sync(store, { warnings, errors }) {
      const { backend, reason } = buildErpBackend(rootHome, { env, ...options });
      if (!backend) {
        warnings.push(`erp_context: skipped (${reason})`);
        return null;
      }
      const res = await syncErpContext(store, backend);
      if (res.dirty_skipped.length) warnings.push(`erp_context: ${res.dirty_skipped.length} dirty doc(s) skipped`);
      if (res.errors.length) errors.push(`erp_context: ${res.errors.length} error(s), first=${res.errors[0]?.error.slice(0, 120)}`);
      return res;
    },
  };
}
