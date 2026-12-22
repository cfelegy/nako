import { join } from "node:path";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { runDocSyncCycle } from "./sync.ts";
import type { SyncAlert } from "./sync-types.ts";

const children = new Set<Bun.Subprocess>();
const stopped = new WeakSet<Bun.Subprocess>();

/**
 * Runs a Drive sync cycle in its own process. Chunking, git and SQLite work on a large sheet is synchronous
 * and would freeze every running chat. A thread would share the gateway's pid, which the store lock goes by.
 */
export async function runDriveCycle(rootHome: string, store: DocStore): Promise<{ alert: SyncAlert | null }> {
  let result: { alert: SyncAlert | null } | undefined;
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "drive-cycle-main.ts"), rootHome], {
    env: { ...process.env, NAKO_DOC_STORE: store.root },
    stdio: ["ignore", "ignore", "pipe"],
    serialization: "json",
    ipc: (message) => { result = message; },
  });
  children.add(child);
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  children.delete(child);
  if (code === 0 && result) return result;
  if (stopped.has(child)) return { alert: null };
  // The child died before it could record the failure, so record it here for the health status and alerts.
  return runDocSyncCycle(store, {
    source: "gdrive", label: "Google Drive", configured: true,
    sync: async () => { throw new Error(`sync process exited (${child.signalCode ?? code}): ${err.trim().slice(-300)}`); },
  });
}

/** Stops running cycles and waits, because systemd kills what is left once the gateway exits. */
export async function stopDriveCycles(): Promise<void> {
  await Promise.all([...children].map((child) => {
    stopped.add(child);
    child.kill("SIGTERM");
    return child.exited;
  }));
}
