/** A provider writes to the shared store. Failure streaks and alerts belong to that provider alone. */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import {
  DEFAULT_ALERT_COOLDOWN_S,
  DEFAULT_ALERT_THRESHOLD,
  MAX_SYNC_LOG_BYTES,
  errorMessage,
  type DocumentProvider,
  type SyncAlert,
  type SyncReport,
} from "./sync-types.ts";

const Health = z.object({
  consecutive_failures: z.number().default(0),
  last_alert_ts: z.number().default(0),
  alerting: z.boolean().default(false),
  last_error: z.string().default(""),
  last_sync_at: z.string().optional(),
  last_success_at: z.string().optional(),
});
type SyncHealthState = z.output<typeof Health>;
const StoreHealth = Health.extend({ providers: z.record(z.string(), Health).default({}) });

export function loadSyncHealth(storeRoot: string) {
  try {
    return StoreHealth.parse(JSON.parse(readFileSync(join(storeRoot, "sync_health.json"), "utf8")));
  } catch {
    return StoreHealth.parse({});
  }
}

/** Keep the top level readable by the document browser and older status clients. */
function saveSyncHealth(storeRoot: string, providers: Record<string, SyncHealthState>): void {
  const states = Object.values(providers);
  const state = {
    providers,
    consecutive_failures: Math.max(...states.map((s) => s.consecutive_failures)),
    alerting: states.some((s) => s.alerting),
    last_alert_ts: Math.max(...states.map((s) => s.last_alert_ts)),
    last_error: states.map((s) => s.last_error).filter(Boolean).join("; "),
    last_sync_at: states.flatMap((s) => s.last_sync_at ?? []).toSorted().at(-1),
    last_success_at: states.flatMap((s) => s.last_success_at ?? []).toSorted().at(-1),
  };
  const path = join(storeRoot, "sync_health.json");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function appendSyncLog(storeRoot: string, entry: Record<string, unknown>): void {
  const logPath = join(storeRoot, "sync.log");
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_SYNC_LOG_BYTES) {
      renameSync(logPath, join(storeRoot, "sync.log.1"));
    }
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Logging failure never fails a sync cycle.
  }
}

function updateCycleHealth(
  health: SyncHealthState,
  label: string,
  errors: string[],
  ts: string,
  nowSec: number,
): SyncAlert | null {
  health.last_sync_at = ts;
  let alert: SyncAlert | null = null;

  if (errors.length > 0) {
    health.consecutive_failures += 1;
    health.last_error = errors.join("; ").slice(0, 400);
    if (health.consecutive_failures >= DEFAULT_ALERT_THRESHOLD && nowSec - health.last_alert_ts >= DEFAULT_ALERT_COOLDOWN_S) {
      health.last_alert_ts = nowSec;
      health.alerting = true;
      alert = {
        kind: "failed",
        message: `${label} doc sync failed ${health.consecutive_failures} times in a row: ${health.last_error}`,
      };
    }
  } else {
    const wasAlerting = health.alerting;
    health.consecutive_failures = 0;
    health.last_error = "";
    health.alerting = false;
    health.last_success_at = ts;
    if (wasAlerting) alert = { kind: "recovered", message: `${label} doc sync recovered and is healthy again.` };
  }
  return alert;
}

export async function runDocSyncCycle<T>(store: DocStore, provider: DocumentProvider<T>) {
  return store.withLock(async () => {
    store.ensureInitialized();
    const report: SyncReport = { warnings: [], errors: [] };
    let result: T | null = null;
    try {
      result = await provider.sync(store, report);
    } catch (err) {
      report.errors.push(`${provider.source}: ${errorMessage(err)}`);
    }
    const time = Date.now();
    const ts = new Date(time).toISOString();
    appendSyncLog(store.root, { ts, source: provider.source, result, ...report });
    const { providers } = loadSyncHealth(store.root);
    const health = providers[provider.source] ??= Health.parse({});
    const alert = updateCycleHealth(health, provider.label, report.errors, ts, time / 1000);
    saveSyncHealth(store.root, providers);
    return { ts, result, ...report, health, alert };
  });
}
