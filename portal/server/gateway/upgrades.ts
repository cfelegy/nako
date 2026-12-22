/**
 * Run one-time data upgrades in order, recording completed steps. The oldest supported
 * starting release is 0.3.12. Rollback compatibility depends on the individual migration.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { databaseTargetPath, loadEnv, oldDatabaseTarget, pickActiveConfig, readOldConfig, slackSettings } from "../../../agent/src/config/index.ts";
import { legacyHomes, migrateVault } from "../../../agent/src/vault/upgrade.ts";
import { docIndexPath, resolveDocStoreRoot } from "../../../agent/src/docs/index-reader.ts";
import { desktopManager } from "./desktops/reaper.ts";
import { prefixedStore, queueMarked } from "./modules/host.ts";
import { legacyErp, WatchSchema } from "./modules/index.ts";
import type { NakoRuntime } from "./runtime.ts";

type Env = Record<string, string | undefined>;

/**
 * Records the database a 0.3.12 home used, before anything opens it, so a later edit or removal of
 * the old config.yaml can't move Nako to another database. Kept out of .env, where tools would see
 * a Postgres password, and written whole or not at all.
 */
export function recordDatabaseTarget(root: string, env: Env = process.env): void {
  if (env.NAKO_DATABASE_URL?.trim() || loadEnv(root).NAKO_DATABASE_URL?.trim() || existsSync(databaseTargetPath(root))) return;
  const target = oldDatabaseTarget(root);
  if (!target) return;
  const temp = `${databaseTargetPath(root)}.${process.pid}.tmp`;
  writeFileSync(temp, `${target}\n`, { mode: 0o600 });
  renameSync(temp, databaseTargetPath(root));
}

const envList = (value: string | undefined) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

type Step = {
  done: string;
  serving?: boolean;
  run: (runtime: NakoRuntime, env: Env) => Promise<void>;
};

/** The doc settings from before doc sync was a module. */
const OldDocsSchema = z.object({
  sync_enabled: z.boolean().optional(),
  sync_interval_seconds: z.number().positive().optional(),
  comment_watch_interval_seconds: z.number().positive().optional(),
  erp_server: z.string().optional(),
  erp_api_url: z.string().optional(),
  alert_target: z.string().optional(),
}).catch({});

/** Where a teammate's prompt was kept before the people list. */
const OldPrompt = z.object({ team: z.string().optional(), portal_account: z.string().optional(), permissions: z.string(), context: z.string().optional() });
const OldPeopleSchema = z.object({
  profiles: z.record(z.string(), OldPrompt).default({}),
  team_profiles: z.record(z.string(), OldPrompt).default({}),
  portal_profiles: z.record(z.string(), OldPrompt).default({}),
});

/** The model settings teammates had before there was one. */
const OldPresetSchema = z.object({ guest_preset: z.string().optional(), shared_preset: z.string().optional(), shared_preset_include_linked: z.boolean().optional() });

/** The image settings from before image generation was a module. */
const OldImageSchema = z.object({ provider: z.enum(["openai-codex", "antigravity"]) });

const atLeast = (least: number, seconds: number | undefined) => (seconds === undefined ? {} : { interval_seconds: Math.max(least, seconds) });

/** Where profile settings were when upgrades first ran on this database: "yaml" or "database". */
const CONFIG_SOURCE = "upgrade:config-source";

/** In order; a step's "done" key never changes once released, so a finished step never runs again. */
const STEPS: Step[] = [
  {
    // Up to 0.3.12 each profile kept its settings in config.yaml. A database that held any profile's
    // settings before the first upgrade moved already, and its config.yaml files are stale even
    // where the user cleared a setting since.
    done: "upgrade:config-yaml:default",
    run: async (runtime) => {
      if (await runtime.store.getKv(CONFIG_SOURCE) !== "yaml" || await runtime.config.has()) return;
      const raw = readOldConfig(runtime.rootHome);
      if (raw && typeof raw === "object") await runtime.config.set(pickActiveConfig(raw));
    },
  },
  {
    // Who may talk to Nako came from .env and the Slack config before it was in the database.
    done: "upgrade:access:default",
    serving: true,
    run: async (runtime, env) => runtime.access.seed({
      "slack-users": envList(env.SLACK_ALLOWED_USERS),
      "slack-admins": slackSettings(await runtime.config.get()).adminUsers,
      "discord-users": envList(env.DISCORD_ALLOWED_USERS),
      "discord-owners": envList(env.DISCORD_OWNER_USERS),
    }),
  },
  {
    // The review scripts' open watches and first reviews, which the review module took over.
    done: "module:review:default:imported",
    run: async (runtime) => {
      const read = (dir: string): unknown => {
        const file = join(runtime.rootHome, "state", dir, "state.json");
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      };
      const { open } = z.object({ open: z.array(WatchSchema).default([]) }).parse(read("review-followups"));
      const { reviewed } = z.object({ reviewed: z.record(z.string(), z.object({ head: z.string(), at: z.number(), session: z.string().nullable() })).default({}) }).parse(read("github-webhook"));
      // The review module's own rows: `watch:<repo>#<pr>` and `reviewed:<repo>#<pr>`.
      const store = prefixedStore(runtime.store, "module:review:default:");
      const missing = async (key: string, value: unknown) => { if (!(await store.get(key))) await store.set(key, value); };
      for (const watch of open) await missing(`watch:${watch.repo}#${watch.pr}`, watch);
      for (const [key, value] of Object.entries(reviewed)) await missing(`reviewed:${key}`, value);
    },
  },
  {
    // Enable both Drive modules once for homes that previously used Drive.
    done: "drive-modules-seeded:default",
    run: async (runtime) => {
      const config = await runtime.config.get();
      const docs = OldDocsSchema.parse(config.docs ?? {});
      const home = runtime.rootHome;
      const env: Env = { ...loadEnv(home), ...process.env };
      const watched = z.array(z.unknown()).parse(JSON.parse((await runtime.store.getKv("comment_watch:default:files")) ?? "[]"));
      const syncOff = docs.sync_enabled === false || env.NAKO_DOC_SYNC === "0" || env.NAKO_DOC_SYNC === "false";
      const seeds: NonNullable<typeof config.modules> = {};
      if (!config.modules?.drive_comments && watched.length > 0) {
        seeds.drive_comments = { enabled: true, settings: atLeast(30, docs.comment_watch_interval_seconds) };
      }
      if (!config.modules?.drive_sync && !syncOff && existsSync(docIndexPath(resolveDocStoreRoot(home, env)))) {
        seeds.drive_sync = {
          enabled: true,
          settings: {
            ...atLeast(15, docs.sync_interval_seconds),
            ...(docs.erp_server ? { erp_server: docs.erp_server } : {}),
            ...(docs.erp_api_url ? { erp_api_url: docs.erp_api_url } : {}),
            ...(docs.alert_target?.trim() ? { alert_target: docs.alert_target.trim() } : {}),
          },
        };
      }
      if (Object.keys(seeds).length > 0) await runtime.config.update((draft) => { draft.modules = { ...seeds, ...draft.modules }; });
    },
  },
  {
    // The old Drive timer also pulled ERP documents. Keep both original entries for rollback.
    done: "upgrade:erp-module:default",
    run: async (runtime, env) => {
      const config = await runtime.config.get();
      if (config.modules?.erp) return;
      const drive = config.modules?.drive_sync;
      const { server, docs, apiUrl } = legacyErp(config, runtime.rootHome, env);
      if (!server?.url && !(drive && docs)) return;
      const sync_enabled = Boolean(docs && drive?.enabled);
      const mcp_enabled = Boolean(server?.url && server.enabled !== false);
      const { interval_seconds, alert_target } = drive?.settings ?? {};
      await runtime.config.update((draft) => {
        draft.modules ??= {};
        draft.modules.erp ??= {
          enabled: sync_enabled || mcp_enabled,
          settings: { api_url: apiUrl, mcp_enabled, sync_enabled, interval_seconds, alert_target },
        };
      });
    },
  },
  {
    // Releases before modules ran Slack whenever tokens were present.
    done: "slack-module-seeded:default",
    serving: true,
    run: async (runtime, env) => {
      if (!env.SLACK_BOT_TOKEN || !env.SLACK_APP_TOKEN) return;
      await runtime.config.update((draft) => { draft.modules = { slack: { enabled: true }, ...draft.modules }; });
    },
  },
  {
    // The same for Discord.
    done: "discord-module-seeded:default",
    serving: true,
    run: async (runtime, env) => {
      if (!env.DISCORD_BOT_TOKEN) return;
      await runtime.config.update((draft) => { draft.modules = { discord: { enabled: true }, ...draft.modules }; });
    },
  },
  {
    done: "upgrade:desktops-module:default",
    run: async (runtime) => {
      const config = await runtime.config.get();
      if (config.modules?.desktops) return;
      if (!config.desktops && !desktopManager(config, runtime.rootHome).names().length) return;
      await runtime.config.update((draft) => { draft.modules = { desktops: { enabled: true }, ...draft.modules }; });
    },
  },
  {
    done: "upgrade:owner-vaults",
    run: async (runtime) => {
      const marked = await runtime.store.db.selectFrom("sessions").select("profile_name").distinct()
        .where("source", "=", "portal").where("user_id", "=", "member").execute();
      for (const { name, home } of legacyHomes(runtime.rootHome)) {
        if (name === "default" || marked.some(row => row.profile_name === name) || await runtime.store.getKv(`portal:role:${name}`) !== null) continue;
        migrateVault(home, runtime.rootHome, name);
      }
    },
  },
  {
    // Teammate prompts move from the three earlier settings into the people list.
    done: "upgrade:people:default",
    run: async (runtime) => {
      await runtime.config.update((config) => {
        const slack = config.slack;
        if (!slack) return;
        // Without a default team, skip workspace filtering.
        const team = slack.default_profile?.team;
        const old = OldPeopleSchema.parse(slack);
        const people = [...slack.people ?? []];
        const known = (key: "slack_id" | "portal_account", id: string) => people.some(person => person[key] === id);
        for (const [slack_id, prompt] of Object.entries({ ...old.team_profiles, ...old.profiles })) {
          if ((team && prompt.team !== team) || known("slack_id", slack_id) || slack_id === config.modules?.slack?.settings?.my_account) continue;
          const { portal_account, permissions, context } = prompt;
          people.push({ slack_id, permissions, context, portal_account: portal_account && !known("portal_account", portal_account) ? portal_account : undefined });
        }
        for (const [portal_account, { permissions, context }] of Object.entries(old.portal_profiles)) {
          if (!known("portal_account", portal_account)) people.push({ portal_account, permissions, context });
        }
        if (people.length) slack.people = people;
        for (const key of Object.keys(OldPeopleSchema.shape)) delete (slack as Record<string, unknown>)[key];
      });
    },
  },
  {
    // The guest and shared channel models become the one teammate model.
    done: "upgrade:team-preset:default",
    run: async (runtime) => {
      await runtime.config.update((config) => {
        const slack = config.slack;
        if (!slack) return;
        const old = OldPresetSchema.parse(slack);
        slack.team_preset ??= old.guest_preset ?? old.shared_preset;
        for (const key of Object.keys(OldPresetSchema.shape)) delete (slack as Record<string, unknown>)[key];
      });
    },
  },
  {
    // Every home had the image tool before it was a module. A new home turns nothing on.
    done: "upgrade:image-module:default",
    run: async (runtime) => {
      await runtime.config.update((config) => {
        if (!Object.keys(config).length) return;
        const old = OldImageSchema.safeParse(config.image_gen).data;
        config.modules = { image: { enabled: true, ...(old ? { settings: { providers: [old.provider] } } : {}) }, ...config.modules };
        delete config.image_gen;
      });
    },
  },
];

/** Service-only steps need the gateway's environment. Failed steps retry on next start. */
export async function upgrade(runtime: NakoRuntime, env?: Env): Promise<void> {
  if (!(await runtime.store.getKv(CONFIG_SOURCE))) {
    const moved = (await runtime.store.kvWithPrefix("config:")).some((row) => row.key.startsWith("config:"));
    await runtime.store.setKv(CONFIG_SOURCE, moved ? "database" : "yaml");
  }
  for (const step of STEPS) {
    if (step.serving && !env) continue;
    if (await runtime.store.getKv(step.done)) continue;
    await step.run(runtime, env ?? loadEnv(runtime.rootHome));
    await runtime.store.setKv(step.done, String(Date.now()));
  }
}

const OldOutboxSchema = z.object({ home: z.string(), text: z.string(), marker: z.string(), ids: z.array(z.string()) });

/**
 * Drive comment messages a release before modules saved but hadn't sent yet go to the module's
 * outbox under their old marker, so each one reaches its thread once. Runs once the older release
 * stopped writing them: after a handover took ingress, before the modules start.
 */
export async function upgradeDriveOutbox(runtime: NakoRuntime): Promise<void> {
  const prefix = "comment_watch:default:outbox:";
  for (const row of (await runtime.store.kvWithPrefix(prefix)).filter((r) => r.key.startsWith(prefix))) {
    const file = row.key.slice(prefix.length);
    const entry = OldOutboxSchema.parse(JSON.parse(row.value));
    await queueMarked(runtime.store, { module: "drive_comments", session: entry.home, text: entry.text, marker: entry.marker, since: Date.now() });
    const seenKey = `comment_watch:default:seen:${file}`;
    const seen = z.array(z.string()).parse(JSON.parse((await runtime.store.getKv(seenKey)) ?? "[]"));
    await runtime.store.setKv(seenKey, JSON.stringify([...new Set([...seen, ...entry.ids])].toSorted()));
    await runtime.store.deleteKv(row.key);
  }
}
