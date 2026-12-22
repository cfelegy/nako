import { type DriveChange, type DriveFileMeta, inaccessibleDriveItem, type ModuleActions } from "../api.ts";
import type { CommentBackend } from "./watch.ts";

export type Discovery = { userOnly?: boolean; changed: (file?: DriveFileMeta) => void };

function discoverChange(change: DriveChange, discovery: Discovery) {
  if (change.changeType === "drive" || change.removed || change.file?.trashed) discovery.changed();
  else if (change.file?.sharedWithMeTime || change.file?.parents?.length) discovery.changed(change.file);
}

/** Changes missed by the user feed can appear only in a shared drive's own feed. Never advance
 * doc sync's cursor, or advance ours past a file that still needs delivery. */
export async function pollChanges(ctx: ModuleActions, drive: CommentBackend, check?: (file: DriveFileMeta) => Promise<void>, discovery?: Discovery) {
  async function poll(driveId?: string) {
    const key = `changes:${driveId ?? ""}`;
    let token = await ctx.store.get<string>(key);
    if (!token) {
      token = await drive.getStartPageToken(driveId);
      await ctx.store.set(key, token);
    }
    if (!check) return;
    for (;;) {
      const page = await drive.listChanges(token, driveId);
      let failed: unknown;
      for (const change of page.changes ?? []) {
        if (!driveId && discovery) discoverChange(change, discovery);
        if (change.removed || !change.file) continue;
        try {
          await check(change.file);
        } catch (error) {
          if (!inaccessibleDriveItem(error)) failed = error;
        }
      }
      if (failed) throw failed;
      const next = page.nextPageToken ?? page.newStartPageToken;
      if (next) await ctx.store.set(key, next);
      if (!page.nextPageToken) return;
      token = page.nextPageToken;
    }
  }
  if (discovery?.userOnly) return poll();
  let failure: unknown;
  await poll().catch((error) => { failure = error; });
  for (const id of await drive.sharedDriveIds()) {
    await poll(id).catch((error) => { failure = error; });
  }
  if (failure) throw failure;
}
