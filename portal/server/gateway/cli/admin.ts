/** Administrative CLI subcommands: sessions, config, access, desktop, slack, secret, status, auth, cron, and docs. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createAgentFacade } from "../facade.ts";
import { backfillSlack } from "../backfill/slack.ts";
import { getRootHome, loadEnv } from "../../../../agent/src/config/index.ts";
import { CronScheduler } from "../cron/scheduler.ts";
import { ACCESS_LISTS, type AccessList } from "../../../../agent/src/db/access.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { getConfigPath, setConfigPath, unsetConfigPath } from "../../../../agent/src/db/config.ts";
import { desktopManager } from "../desktops/reaper.ts";
import { runSetup } from "../desktops/setup.ts";
import { listCachedDocs, resolveDocStoreRoot } from "../../../../agent/src/docs-view.ts";
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { driveProvider } from "../docs/sync-drive.ts";
import { loadSyncHealth, runDocSyncCycle } from "../docs/sync.ts";
import type { NakoRuntime } from "../runtime.ts";
import { SkillsStore } from "../../../../agent/src/skills/store.ts";
import { secretError } from "../modules/host.ts";
import { MODULES, erpDocuments, type SlackHost, SlackTransport } from "../modules/index.ts";
import { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { databaseTarget, fail, pipedText, printTable, readSecretValue, when, withRuntime } from "./helpers.ts";

export async function sessionsCommand(argv: string[]): Promise<void> {
  const [sub = "list", ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      archived: { type: "boolean" },
      source: { type: "string" },
      limit: { type: "string" },
    },
  });
  await withRuntime(async (runtime) => {
    const store = runtime.store;
    if (sub === "list") {
      const rows = await store.listSessions({
        source: values.source,
        archived: values.archived ? true : undefined,
        limit: z.coerce.number().int().positive().parse(values.limit ?? "50"),
      });
      printTable([
        ["ID", "SOURCE", "LAST ACTIVE", "MSGS", "TITLE"],
        ...rows.map((r) => [r.id, r.source, when(r.last_activity_at), String(r.message_count), r.title ?? ""]),
      ]);
      return;
    }
    if (sub === "search") {
      const query = positionals.join(" ");
      if (!query) fail("sessions search <query>");
      const hits = await store.searchMessages(query, {
        limit: z.coerce.number().int().positive().parse(values.limit ?? "20"),
      });
      for (const hit of hits) {
        console.log(`${hit.sessionId}  ${when(hit.timestamp)}  ${hit.title ?? ""}\n  ${hit.role}: ${hit.snippet.replace(/\s+/g, " ")}`);
      }
      return;
    }
    const [id, ...titleParts] = positionals;
    if (!id) fail(`sessions ${sub} <id>`);
    const session = await store.getSession(id);
    if (session?.account_id !== "default" || session.user_id === "member") fail(`No session ${id}`);
    if (sub === "archive" || sub === "unarchive") {
      await store.setArchived(id, sub === "archive");
      console.log(`${sub}d ${id}`);
    } else if (sub === "rename") {
      const title = titleParts.join(" ").trim();
      if (!title) fail("sessions rename <id> <title>");
      await store.setTitle(id, title);
      console.log(`renamed ${id}: ${title}`);
    } else {
      fail(`Unknown sessions command "${sub}"`);
    }
  });
}

/** Rebuilds the gateway log from Slack history; progress goes to stderr, the totals to stdout. */
async function slackBackfill(runtime: NakoRuntime, botToken: string, values: { channel?: string[]; "dry-run"?: boolean; pace?: string }): Promise<void> {
  const dryRun = values["dry-run"] ?? false;
  const pace = values.pace === undefined ? undefined : Number(values.pace);
  if (pace !== undefined && !(pace >= 0)) fail("--pace takes seconds between calls, like 3");
  const counts = await backfillSlack({ store: runtime.store, botToken, channels: values.channel, dryRun, pace,
    progress: (line) => console.error(line) });
  console.log(JSON.stringify({ ok: true, dry_run: dryRun, ...counts }));
}

function parseConfigValue(raw: string, forceString: boolean): unknown {
  if (forceString) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Reads or edits settings stored in the runtime database. */
export async function configCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      string: { type: "boolean" },
    },
  });
  const [sub = "show", path, ...rest] = positionals;
  await withRuntime(async (runtime) => {
    if (sub === "show") {
      console.log(JSON.stringify(await runtime.config.get(), null, 2));
      return;
    }
    if (sub === "get") {
      if (!path) fail("config get <path>");
      const value = getConfigPath(await runtime.config.get(), path);
      if (value === undefined) fail(`Config path "${path}" is not set`);
      console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
      return;
    }
    if (sub === "set") {
      if (!path) fail("config set <path> [<value>]");
      const raw = rest.length > 0 ? rest.join(" ") : !process.stdin.isTTY ? await pipedText() : fail("config set <path> <value>");
      const value = parseConfigValue(raw, Boolean(values.string));
      await runtime.config.update((draft) => {
        const next = setConfigPath(draft, path, value);
        const [section, selected] = path.split(".");
        if (section === "modules") {
          for (const module of MODULES) {
            if (selected && selected !== module.name) continue;
            const settings = next.modules?.[module.name]?.settings;
            if (!settings) continue;
            const error = secretError(module, settings, () => runtime.vault());
            if (error) throw new Error(error);
          }
        }
        return next;
      });
      console.log(JSON.stringify({ ok: true, path, value }));
      return;
    }
    if (sub === "unset") {
      if (!path) fail("config unset <path>");
      let removed = false;
      await runtime.config.update((draft) => {
        const res = unsetConfigPath(draft, path);
        removed = res.removed;
        return res.config;
      });
      console.log(JSON.stringify({ ok: true, path, removed }));
      return;
    }
    fail(`Unknown config command "${sub}". Use show, get, set, or unset.`);
  });
}

/** Shows or changes who may talk to Nako; the running gateway sees it on the next message. */
export async function accessCommand(argv: string[]): Promise<void> {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true });
  const [sub = "list", list, ...ids] = positionals;
  await withRuntime(async (runtime) => {
    if (sub === "list") {
      printTable([["list", "ids"], ...await Promise.all((Object.keys(ACCESS_LISTS) as AccessList[]).map(async (l) => [l, (await runtime.access.get(l)).join(",") || "-"]))]);
      return;
    }
    if (sub !== "add" && sub !== "remove") fail(`Unknown access command "${sub}"`);
    if (!list || !(list in ACCESS_LISTS) || ids.length === 0) fail(`access ${sub} <${Object.keys(ACCESS_LISTS).join("|")}> <id>...`);
    const next = await runtime.access[sub](list as AccessList, ids);
    console.log(JSON.stringify({ ok: true, list, ids: next }));
  });
}

/** Virtual desktops: the clean-machine setup check, and listing, opening, stopping and purging them. */
export async function desktopCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { install: { type: "boolean" }, "no-test": { type: "boolean" } } });
  const [sub = "list", name] = positionals;
  const root = getRootHome();
  const cfg = await withRuntime((runtime) => runtime.config.get());
  if (!cfg.modules?.desktops?.enabled) fail("Desktops is off. Enable it with nako config set modules.desktops.enabled true");
  const manager = desktopManager(cfg, root);
  if (sub === "setup") {
    const report = await runSetup(manager, { install: Boolean(values.install), test: !values["no-test"], log: (line) => console.log(line) });
    if (report.checks.some((c) => !c.ok) || report.test?.ok === false) process.exitCode = 1;
    return;
  }
  if (sub === "list") {
    const rows = await manager.statuses();
    printTable([["name", "state", "owner", "since", "viewer", "cdp"], ...rows.map((d) => [d.name, d.state, d.owner ?? "-", when(d.since), d.viewer, d.cdp])]);
    return;
  }
  if (!name) fail(`desktop ${sub} <name>`);
  if (sub === "open") console.log(JSON.stringify(await manager.open(name, null), null, 2));
  else if (sub === "enable-private-sign-in") {
    const previous = await manager.enablePrivateSignIn(name);
    console.log(`Start ${name} to use a clean Chrome profile. Previous profile saved at ${previous}`);
  } else if (sub === "stop") await manager.stop(name);
  else if (sub === "purge") await manager.purge(name);
  else fail(`Unknown desktop command "${sub}"`);
}

const sendOnly = () => { throw new Error("nako slack only sends"); };

/** What the Slack connection needs when a script runs it outside the gateway: it posts, logs and edits, and never takes messages in. */
function slackHost(runtime: NakoRuntime): SlackHost {
  const bindings = new ChatBindings(runtime.store);
  return {
    containsCode: text => bindings.containsCode(text),
    access: (list) => runtime.access.get(list),
    log: (event) => runtime.platformLog.record(event),
    votes: {
      cast: (vote) => runtime.votes.cast(vote),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    chats: { accept: sendOnly, record: sendOnly, find: (platform, chatId) => runtime.findChat(platform, chatId), ensure: sendOnly },
    kv: { get: (key) => runtime.store.getKv(key), set: (key, value) => runtime.store.setKv(key, value) },
    bot: () => undefined,
  };
}

/** Posts, edits, deletes or downloads in Slack through the same connector the gateway uses, for scripts. */
export async function slackCommand(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { file: { type: "string", multiple: true }, blocks: { type: "string" }, dir: { type: "string" }, "no-previews": { type: "boolean" },
      channel: { type: "string", multiple: true }, "dry-run": { type: "boolean" }, pace: { type: "string" } },
  });
  const home = getRootHome();
  const env: Record<string, string | undefined> = { ...loadEnv(home), ...process.env };
  if (!env.SLACK_BOT_TOKEN) fail("SLACK_BOT_TOKEN isn't set");
  if (sub === "backfill") {
    await withRuntime((runtime) => slackBackfill(runtime, env.SLACK_BOT_TOKEN!, values));
    return;
  }
  const blocks = values.blocks ? z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(readFileSync(values.blocks, "utf8"))) : undefined;
  await withRuntime(async (runtime) => {
    const slack = new SlackTransport(slackHost(runtime), { botToken: env.SLACK_BOT_TOKEN!, appToken: env.SLACK_APP_TOKEN ?? "", homeChannel: env.SLACK_HOME_CHANNEL ?? null });
    const [target, ts] = positionals;
    if (sub === "post") {
      if (!target) fail("slack post <channel>[:<thread_ts>] [--file <path>]... [--blocks <json>] [--no-previews] < message");
      const message = [await pipedText(), ...(values.file ?? []).map((p) => `MEDIA:${resolve(p)}`)].filter(Boolean).join("\n");
      if (!message.trim() && !blocks?.length) fail("Nothing to post: pipe the message on stdin");
      console.log(JSON.stringify({ ok: true, ts: await slack.send(target, message, null, blocks, values["no-previews"] ?? false) }));
    } else if (sub === "edit") {
      if (!target || !ts) fail("slack edit <channel> <ts> [--blocks <json>] < message");
      await slack.update(target, ts, await pipedText(), blocks);
      console.log(JSON.stringify({ ok: true, ts }));
    } else if (sub === "delete") {
      if (!target || !ts) fail("slack delete <channel> <ts>");
      await slack.remove(target, ts);
      console.log(JSON.stringify({ ok: true, ts }));
    } else if (sub === "download") {
      if (!target) fail("slack download <file id or url> [--dir <dir>]");
      console.log(JSON.stringify({ ok: true, path: await slack.downloadFile(target, resolve(values.dir ?? ".")) }));
    } else {
      fail(`Unknown slack command "${sub ?? ""}"`);
    }
  });
}

export async function secretCommand(argv: string[]): Promise<void> {
  const split = argv.indexOf("--");
  const head = split === -1 ? argv : argv.slice(0, split);
  const command = split === -1 ? [] : argv.slice(split + 1);
  const [sub = "list", ...rest] = head;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { note: { type: "string" } },
  });
  const vault = new SecretsVault(getRootHome());
  try {
    const name = positionals[0];
    if (sub === "list") {
      printTable([["NAME", "ORIGIN", "UPDATED", "NOTE"], ...vault.list().map((s) => [s.name, s.origin, when(s.updated_at), s.note])]);
    } else if (!name) {
      fail(`secret ${sub} <name>`);
    } else if (sub === "set") {
      vault.put(name, await readSecretValue(), { note: values.note, origin: "you" });
      console.log(`stored ${name}`);
    } else if (sub === "get") {
      const value = vault.get(name);
      if (value === null) fail(`No secret ${name}`);
      process.stdout.write(`${value}\n`);
    } else if (sub === "remove") {
      if (!vault.remove(name)) fail(`No secret ${name}`);
      console.log(`removed ${name}`);
    } else if (sub === "run") {
      if (command.length === 0) fail("secret run <name> -- <command...>");
      const value = vault.get(name);
      if (value === null) fail(`No secret ${name}`);
      const proc = Bun.spawn(command, { env: { ...process.env, [name]: value }, stdio: ["inherit", "inherit", "inherit"] });
      process.exitCode = await proc.exited;
    } else {
      fail(`Unknown secret command "${sub}"`);
    }
  } finally {
    vault.close();
  }
}

function describeTarget(target: string): string {
  return target.replace(/\/\/([^:/@]+):[^@]*@/, "//$1:***@");
}

export async function statusCommand(): Promise<void> {
  const root = getRootHome();
  console.log(`home      ${root}`);
  console.log(`database  ${describeTarget(databaseTarget(root))}`);
  await withRuntime(async (runtime) => {
    const sessions = await runtime.store.listSessions({ includeArchived: true, limit: 100_000 });
    const env = loadEnv(root);
    const jobs = new CronScheduler({ rootHome: root, run: () => Promise.resolve({ text: "", ok: true }) }).listJobs();
    const chats = [env.DISCORD_BOT_TOKEN ? "discord" : null, env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN ? "slack" : null].filter(Boolean);
    console.log(
      `activity  ${sessions.length} open sessions, ${runtime.vault().list().length} secrets, ` +
        `${jobs.filter((j) => j.enabled !== false).length}/${jobs.length} cron jobs on, chat: ${chats.join(", ") || "none"}`,
    );
  });
  const portalDir = join(root, "nako-portal");
  console.log(`portal    ${existsSync(join(portalDir, "local-url")) ? `configured (${portalDir})` : "not configured"}`);
}

const AuthFileSchema = z.looseObject({
  providers: z.record(z.string(), z.unknown()).optional(),
  credential_pool: z.record(z.string(), z.unknown()).optional(),
  active_provider: z.string().nullish(),
});

/** Model credentials and .env keys, by name only. */
export function authCommand(): void {
  const root = getRootHome();
  const shared: string[] = [];
  const authPath = join(root, "auth.json");
  if (existsSync(authPath)) {
    const auth = AuthFileSchema.safeParse(JSON.parse(readFileSync(authPath, "utf8")));
    if (auth.success) {
      const names = [...new Set([...Object.keys(auth.data.providers ?? {}), ...Object.keys(auth.data.credential_pool ?? {})])].toSorted();
      shared.push(`signed in: ${names.join(", ") || "none"}${auth.data.active_provider ? ` (active: ${auth.data.active_provider})` : ""}`);
    }
  }
  const logins = join(root, "claude-logins");
  if (existsSync(logins)) shared.push(`claude logins: ${readdirSync(logins).length}`);
  console.log(shared.join("\n") || "no accounts");
  const keys = Object.keys(loadEnv(root)).filter((k) => /_(API_KEY|TOKEN)$/.test(k)).toSorted();
  console.log(keys.length > 0 ? `keys in .env: ${keys.join(", ")}` : "no keys in .env");
}

export async function cronCommand(argv: string[]): Promise<void> {
  const [sub = "list", ...rest] = argv;
  const { positionals } = parseArgs({ args: rest, allowPositionals: true });
  const home = getRootHome();
  if (sub === "list") {
    const scheduler = new CronScheduler({ rootHome: home, run: () => Promise.resolve({ text: "", ok: true }) });
    for (const job of scheduler.listJobs()) {
      const state = job.enabled === false || job.state === "paused" ? "paused" : (job.state ?? "on");
      const sched = job.schedule.kind === "cron" ? job.schedule.expr : job.schedule.kind === "interval" ? `every ${job.schedule.minutes}m` : job.schedule.run_at;
      console.log(`${job.id}  ${state.padEnd(9)} ${sched.padEnd(22)} ${job.name ?? ""}`);
    }
    return;
  }
  const target = positionals[0];
  if (!target) fail(`cron ${sub} <id-or-name>`);
  if (sub === "pause" || sub === "resume") {
    const scheduler = new CronScheduler({ rootHome: home, run: () => Promise.resolve({ text: "", ok: true }) });
    const updated = scheduler.setJobEnabled(target, sub === "resume");
    console.log(`${updated.id} (${updated.name ?? ""}) -> ${updated.state}`);
    return;
  }
  if (sub === "run") {
    await withRuntime(async (runtime) => {
      runtime.facade = createAgentFacade(runtime, { connectMcp: false });
      const skills = new SkillsStore(home);
      const scheduler = new CronScheduler({
        rootHome: home,
        loadSkill: (name) => skills.view(name)?.content ?? null,
        run: async (job, prompt) => {
          const out = await runtime.handleInbound({
            platform: "cron",
            chatId: `${job.id}:${Date.now()}`,
            sender: { type: "cron", id: job.id },
            title: job.name ?? job.id,
            text: prompt,
            workdir: job.workdir ?? undefined,
            preset: job.preset ?? undefined,
            model: job.model ?? undefined,
            provider: job.provider ?? undefined,
            enabledToolsets: job.enabled_toolsets ?? undefined,
            reasoningEffort: job.reasoning_effort ?? undefined,
          });
          return { text: out.text, ok: out.outcome === "success" };
        },
      });
      const job = scheduler.findJob(target);
      if (!job) fail(`No cron job "${target}"`);
      const res = await scheduler.runJob(job);
      console.log(res.text || (res.noChange ? "(no change)" : res.skipped ? "(skipped by wake gate)" : "(empty)"));
    });
    return;
  }
  fail(`Unknown cron command "${sub}"`);
}

export async function docsCommand(argv: string[]): Promise<void> {
  const [sub = "status", ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      bootstrap: { type: "boolean" },
      account: { type: "string" },
      "drive-only": { type: "boolean" },
      "erp-only": { type: "boolean" },
    },
  });
  const home = getRootHome();
  const env: Record<string, string | undefined> = { ...loadEnv(home), ...process.env };

  if (sub === "status") {
    const storeRoot = resolveDocStoreRoot(home, env);
    const listed = listCachedDocs(home, env);
    const health = loadSyncHealth(storeRoot);
    console.log(`store       ${storeRoot}`);
    console.log(`initialized ${listed.initialized ? "yes" : "no"}`);
    console.log(`docs        ${listed.docs.length}`);
    console.log(`synced_at   ${listed.synced_at ?? health.last_success_at ?? "never"}`);
    console.log(`healthy     ${listed.healthy ? "yes" : `no (${health.consecutive_failures} failure(s): ${health.last_error})`}`);
    return;
  }

  if (sub === "sync") {
    await syncDocuments(home, env, values);
    return;
  }

  fail(`Unknown docs command "${sub}". Use "docs sync" or "docs status".`);
}

async function syncDocuments(
  home: string,
  env: Record<string, string | undefined>,
  values: { account?: string; bootstrap?: boolean; "erp-only"?: boolean; "drive-only"?: boolean },
) {
  const store = DocStore.forRoot(home, env);
  const drive = values["erp-only"] ? null : await runDocSyncCycle(store, driveProvider(home, env, values));
  const erp = values["drive-only"] ? null : await withRuntime(async (runtime) => {
    const config = await runtime.config.get();
    return runDocSyncCycle(store, erpDocuments(config, home, env, (name) => runtime.vault().get(name)));
  });
  const runs = [drive, erp].filter((r) => r !== null);
  const errors = runs.flatMap((r) => r.errors);
  console.log(JSON.stringify({
    ts: runs.at(-1)?.ts,
    accounts: drive?.result ?? [],
    erp_context: erp?.result ?? null,
    warnings: runs.flatMap((r) => r.warnings),
    errors,
    health: loadSyncHealth(store.root),
    alert: runs.find((r) => r.alert)?.alert ?? null,
  }, null, 2));
  if (errors.length > 0) process.exitCode = 1;
}
