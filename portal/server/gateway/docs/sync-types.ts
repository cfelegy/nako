/** Shared constants, types, and sync-state helpers for Google Drive and ERP doc sync. */
import type { DocStore } from "../../../../agent/src/docs/store.ts";

export const SHEET_PAGE_ROWS = 2000;
export const SHEET_FORMULA_CELL_CAP = 200_000;
export const DEFAULT_ALERT_THRESHOLD = 3;
export const DEFAULT_ALERT_COOLDOWN_S = 1800;
export const MAX_SYNC_LOG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

export type DirtySkippedItem = {
  file_id?: string;
  erp_id?: string;
  doc_id: string;
  rel_dir: string;
  dirty_files: string[];
  flagged_at: string;
};

export type SyncItemError = {
  file_id?: string;
  erp_id?: string;
  name?: string;
  error: string;
  retry?: boolean;
};

export type DriveSyncStats = {
  account: string;
  mode: "bootstrap" | "incremental";
  changes_seen: number;
  pulled: number;
  moved: number;
  removed: number;
  skipped: number;
  dirty_skipped: DirtySkippedItem[];
  pending_retries: number;
  errors: SyncItemError[];
  api_calls: number;
  duration_ms: number;
  start_page_token?: string;
};

export type ErpSyncStats = {
  source: "erp_context";
  listed: number;
  pulled: number;
  removed: number;
  skipped: number;
  dirty_skipped: DirtySkippedItem[];
  pending_retries: number;
  errors: SyncItemError[];
  duration_ms: number;
};

export type SyncAlert = {
  kind: "failed" | "recovered";
  message: string;
};

export type DocumentProvider<T> = {
  source: string;
  label: string;
  configured: boolean;
  sync(store: DocStore, report: SyncReport): Promise<T>;
};

export type SyncReport = { warnings: string[]; errors: string[] };

export type QueuedFailure = {
  name?: string;
  error: string;
  failed_at: string;
  attempts: number;
};

export type QueuedDirty = {
  doc_id: string;
  rel_dir: string;
  dirty_files: string[];
  flagged_at: string;
};

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function loadJsonState<T>(store: DocStore, key: string): Record<string, T> {
  const raw = store.getSyncState(key);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

export function saveJsonState(store: DocStore, key: string, data: Record<string, unknown>): void {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(data).toSorted()) sorted[k] = data[k];
  store.setSyncState(key, JSON.stringify(sorted));
}
