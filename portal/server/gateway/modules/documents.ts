import { z } from "zod";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { runDocSyncCycle } from "../docs/sync.ts";
import type { DocumentProvider, SyncAlert } from "../docs/sync-types.ts";
import type { ModuleContext } from "./api.ts";

export const documentSettings = z.object({
  interval_seconds: z.number().min(15).default(120).meta({ label: "Check every (seconds)", kind: "number" }),
  alert_target: z.string().default("portal:inbox").meta({ label: "Send alerts to", kind: "text", destinations: true }),
});

type Context = Pick<ModuleContext<z.output<typeof documentSettings>>, "rootHome" | "settings" | "env" | "post" | "every" | "noDocSync">;

// Two timers can fire together. Queue behind the other provider instead of timing out on its file lock.
const running = new Map<string, Promise<void>>();

type Cycle = (store: DocStore, provider: DocumentProvider<unknown>) => Promise<{ alert: SyncAlert | null }>;

export function scheduleDocuments(
  ctx: Context,
  provider: (env: Record<string, string | undefined>) => DocumentProvider<unknown>,
  runCycle: Cycle = runDocSyncCycle,
): void {
  if (ctx.noDocSync) return;
  ctx.every(ctx.settings.interval_seconds * 1000, async () => {
    const env = { NAKO_DOC_STORE: ctx.env("NAKO_DOC_STORE") };
    const source = provider(env);
    if (!source.configured) return;
    const store = DocStore.forRoot(ctx.rootHome, env);
    const previous = running.get(store.root) ?? Promise.resolve();
    const cycle = previous.then(() => runCycle(store, source));
    const done = cycle.then(() => undefined, () => undefined);
    running.set(store.root, done);
    try {
      const { alert } = await cycle;
      if (alert) await ctx.post(ctx.settings.alert_target.trim() || "portal:inbox", alert.message);
    } finally {
      if (running.get(store.root) === done) running.delete(store.root);
    }
  });
}
