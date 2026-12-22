/** Route Drive comments to an assigned thread or start a chat per file. Nako's replies appear in the inbox. */
import { z } from "zod";
import { defineModule, googleBackendFor } from "../api.ts";
import { watchShares } from "./changes.ts";
import { listen } from "./events.ts";
import { commentTools } from "./tools.ts";
import { checkFiles, type CommentSource, resumeDeliveries, seedChanges, watchFile, WatchedFiles } from "./watch.ts";

const topicSetup = `Help me set up instant comment and reply notifications in Nako’s Google Drive Comment Channel. Check the Drive sign-in and Cloud project first. Ask before making changes. Keep secrets out of chat.

Check the Drive, Workspace Events and Pub/Sub APIs. Create or reuse a dedicated topic and a same-named pull subscription. Grant Google’s Drive event publisher access to publish to that topic. Use a separate OAuth sign-in named drive-events for Pub/Sub with subscriber access to that subscription.

Save the full topic name (projects/PROJECT/topics/TOPIC) as events_topic in the drive_comments settings. Verify pull access and the module’s Drive event subscriptions.`;

const webhookSetup = `Help me set up instant notifications for new shares in Nako’s Google Drive Comment Channel. Check the Drive sign-in and existing HTTPS routes first. Ask before making changes. Keep secrets out of chat and logs.

Forward only POST requests at one public HTTPS URL to /modules/drive_comments/changes on the local gateway. Preserve the X-Goog headers. Keep Portal and the rest of the API private. The module registers with Drive and validates the channel token.

Save the public HTTPS URL as changes_url in the drive_comments settings. Verify that Drive confirmed the channel and a POST without a token returns 401.`;

const Settings = z.object({
  agent_name: z.string().trim().transform((s) => s.replace(/^@/, "").trim())
    .pipe(z.string().min(1).max(40).regex(/^[^@\r\n\u2028\u2029]+$/)).default("nako").meta({ label: "Agent name for mentions across Drive", kind: "text" }),
  events_topic: z.string().trim().regex(/^$|^projects\/[a-z0-9-]+\/topics\/[a-zA-Z][a-zA-Z0-9._~-]{2,254}$/).default("").meta({ label: "Dedicated Pub/Sub topic (projects/…/topics/…)", kind: "text", setupPrompt: topicSetup }),
  changes_url: z.string().trim().pipe(z.union([z.literal(""), z.url({ protocol: /^https$/ })])).default("").meta({ label: "Drive changes webhook (HTTPS, optional)", kind: "text", setupPrompt: webhookSetup }),
  interval_seconds: z.number().min(30).default(120).meta({ label: "Backup check every (seconds)", kind: "number" }),
});

export function createDriveComments(source: CommentSource) {
  return defineModule({
    name: "drive_comments",
    logSource: { id: "drive", label: "Google Drive" },
    title: "Google Drive Comment Channel",
    settings: Settings,
    storePrefix: "comment_watch:",
    tools: (ctx) => commentTools(ctx, source),
    methods: (ctx) => ({
      list: () => new WatchedFiles(ctx).list(),
      add: async (file, home) => {
        const session = String(home ?? "");
        if (!(await ctx.isThread(session))) throw new Error("Pick a portal chat as the home thread");
        return watchFile(ctx, source, String(file ?? ""), session);
      },
      remove: (id) => new WatchedFiles(ctx).remove(String(id ?? "")),
    }),
    start: async (ctx) => {
      const name = ctx.settings.agent_name.toLowerCase();
      if (await ctx.store.get("listeningFor") !== name) {
        await ctx.store.set("listeningSince", Date.now());
        await ctx.store.set("listeningFor", name);
      }
      const events = ctx.settings.events_topic ? listen(ctx, source, ctx.settings.events_topic) : null;
      const seeded = seedChanges(ctx, source).catch((error) => console.error("comment watch: couldn't start change feeds", error));
      void resumeDeliveries(ctx).catch((error) => console.error("comment watch: resuming deliveries failed", error));
      const changed = events?.changed ?? (() => {});
      const stopShares = ctx.settings.changes_url ? watchShares(ctx, source, ctx.settings.changes_url, seeded,
        () => checkFiles(ctx, source, undefined, { changed, userOnly: true })) : null;
      ctx.every(ctx.settings.interval_seconds * 1000, () => checkFiles(ctx, source, undefined, { changed }));
      return { stop: () => { stopShares?.(); events?.stop(); } };
    },
  });
}

export const driveComments = createDriveComments(googleBackendFor);
