import { defineModule, documentSettings, driveProvider, runDriveCycle, scheduleDocuments } from "../api.ts";

export const driveSync = defineModule({
  name: "drive_sync",
  title: "Google Drive Document Sync",
  settings: documentSettings,
  start: async (ctx) => {
    scheduleDocuments(ctx, (env) => driveProvider(ctx.rootHome, env), (store) => runDriveCycle(ctx.rootHome, store));
    return {};
  },
});
