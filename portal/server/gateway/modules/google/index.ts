import { defineModule, googleClient, googleSettings } from "../api.ts";

export const google = defineModule({
  name: "google",
  title: "Google",
  settings: googleSettings,
  validate(ctx) {
    const { client, workspace_domains } = ctx.settings;
    if (!workspace_domains.length) return "Enter at least one Workspace domain";
    try { googleClient(ctx.settings, client && ctx.secret(client)); }
    catch { return "Select a Google Web OAuth client JSON secret with a redirect URI"; }
    return null;
  },
  start: async () => ({}),
});
