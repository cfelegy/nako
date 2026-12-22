import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { loadEnv } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { NakoRuntime } from "../runtime.ts";
import { upgrade, upgradeDriveOutbox } from "../upgrades.ts";

const CLI = resolve(import.meta.dir, "../../../../agent/bin/nako-bun.ts");

/** Run the checkout's CLI against an isolated home. */
function nako(home: string, ...args: string[]): string {
  const run = Bun.spawnSync([process.execPath, CLI, ...args], { env: { HOME: home, PATH: process.env.PATH, NAKO_BUN_HOME: home } });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString();
}
const config = (home: string) => JSON.parse(nako(home, "config", "show")) as Record<string, unknown>;

/** A home as 0.3.12 left it: settings in config.yaml, its database where the root config.yaml says, tokens in .env. */
async function home0312() {
  const home = mkdtempSync(join(tmpdir(), "nako-0312-"));
  const db = join(home, "elsewhere", "nako.db");
  mkdirSync(join(home, "elsewhere"));
  mkdirSync(join(home, "profiles", "work"), { recursive: true });
  writeFileSync(join(home, "config.yaml"), `database:\n  url: ${db}\nmodel:\n  provider: anthropic\n  default: claude-sonnet-5-5\nplatforms:\n  slack:\n    extra:\n      allow_admin_from: UADMIN\nimage_gen:\n  provider: antigravity\n`);
  writeFileSync(join(home, ".env"), "SLACK_BOT_TOKEN=xoxb\nSLACK_APP_TOKEN=xapp\nSLACK_ALLOWED_USERS=UQ,UK\nDISCORD_BOT_TOKEN=d\n");
  writeFileSync(join(home, "profiles", "work", "config.yaml"), "model:\n  provider: openai\n  default: gpt-6\n");
  writeFileSync(join(home, "profiles", "work", ".env"), "SLACK_BOT_TOKEN=xoxb-work\nSLACK_APP_TOKEN=xapp-work\n");
  const old = await openDatabase(db);
  await new SessionStore(old).setKv("slack-reply:default:C1:9.0", "C1:8.0");
  await old.close();
  // An empty state.db 0.3.12 left beside it, from before database.url was set.
  const leftover = new Database(join(home, "state.db"));
  leftover.run("CREATE TABLE sessions (id TEXT PRIMARY KEY)");
  leftover.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  leftover.close();
  return { home, db };
}

test("a 0.3.12 home updated straight to this release keeps its database, settings, access and chat platforms, and a second start changes nothing", async () => {
  const { home, db } = await home0312();

  expect(nako(home, "status")).toContain(db);
  // What `serve` does on start.
  const start = async () => {
    const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(db) });
    await upgrade(runtime, loadEnv(home));
    await runtime.close();
  };
  await start();
  expect(config(home)).toEqual({
    model: { provider: "anthropic", default: "claude-sonnet-5-5" },
    platforms: { slack: { extra: { allow_admin_from: "UADMIN" } } },
    modules: { slack: { enabled: true }, discord: { enabled: true }, image: { enabled: true, settings: { providers: ["antigravity"] } } },
  });
  expect(nako(home, "access", "list")).toMatch(/slack-users\s+UQ,UK\n.*slack-admins\s+UADMIN/s);

  // What the user changes after the update sticks across starts, even where the old file still says otherwise.
  nako(home, "config", "set", "modules.slack.enabled", "false");
  nako(home, "config", "unset", "model.default");
  nako(home, "access", "remove", "slack-users", "UK");
  expect(config(home)).toEqual({
    model: { provider: "anthropic" },
    platforms: { slack: { extra: { allow_admin_from: "UADMIN" } } },
    modules: { slack: { enabled: false }, discord: { enabled: true }, image: { enabled: true, settings: { providers: ["antigravity"] } } },
  });
  expect(nako(home, "access", "list")).toMatch(/slack-users\s+UQ\n/);
  await start();
  expect((config(home).modules as Record<string, unknown>).slack).toEqual({ enabled: false });
  expect((config(home).model as Record<string, unknown>).default).toBeUndefined();
  expect(nako(home, "access", "list")).toMatch(/slack-users\s+UQ\n/);

  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(db) });
  expect(await runtime.store.getKv("slack-reply:default:C1:9.0")).toBe("C1:8.0");
  await runtime.close();

  // The database it moved to stays put once the old config.yaml is broken or gone, and .env keeps only what the user wrote.
  writeFileSync(join(home, "config.yaml"), "model: [unclosed\n");
  expect(nako(home, "status")).toContain(db);
  rmSync(join(home, "config.yaml"));
  expect(nako(home, "status")).toContain(db);
  expect(readFileSync(join(home, ".env"), "utf8")).not.toContain("NAKO_DATABASE_URL");
  expect((config(home).modules as Record<string, unknown>).slack).toEqual({ enabled: false });
}, 30_000);

test("a database that already held settings keeps them over any old config.yaml, explicit offs stay off, and new homes turn nothing on", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-upgraded-"));
  mkdirSync(join(home, "desktops", "main"), { recursive: true });
  writeFileSync(join(home, "desktops", "main", "env"), "PINNED=1\n");
  mkdirSync(join(home, "profiles", "work"), { recursive: true });
  writeFileSync(join(home, "config.yaml"), `database:\n  url: ${join(home, "gone.db")}\nmodel:\n  provider: anthropic\n  default: stale\n`);
  writeFileSync(join(home, "profiles", "work", "config.yaml"), "model:\n  default: stale\n");
  const db = await openDatabase(join(home, "state.db"));
  // A release between 0.3.12 and this one moved the settings; since then the user cleared the
  // model, turned Slack off, and never set anything for work.
  await new ConfigStore(new SessionStore(db)).set({ terminal: { cwd: "/w" }, modules: { slack: { enabled: false } } });
  await db.close();
  const start = async () => {
    const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(join(home, "state.db")) });
    await upgrade(runtime, { SLACK_BOT_TOKEN: "xoxb", SLACK_APP_TOKEN: "xapp", DISCORD_BOT_TOKEN: "d" });
    await runtime.close();
  };

  expect(nako(home, "status")).toContain(join(home, "state.db"));
  await start();
  expect(config(home)).toEqual({ terminal: { cwd: "/w" }, modules: { slack: { enabled: false }, discord: { enabled: true }, desktops: { enabled: true }, image: { enabled: true } } });

  // A module the user removes after the upgrade isn't turned back on by the next start.
  nako(home, "config", "unset", "modules.discord");
  nako(home, "config", "unset", "modules.desktops");
  nako(home, "config", "unset", "modules.image");
  await start();
  expect(config(home)).toEqual({ terminal: { cwd: "/w" }, modules: { slack: { enabled: false } } });

  // An old config.yaml broken after the upgrade is never read again.
  writeFileSync(join(home, "config.yaml"), "model: [unclosed\n");
  expect(config(home)).toEqual({ terminal: { cwd: "/w" }, modules: { slack: { enabled: false } } });

  const fresh = mkdtempSync(join(tmpdir(), "nako-new-"));
  expect(config(fresh)).toEqual({});
  expect(nako(fresh, "status")).toContain(join(fresh, "state.db"));
}, 30_000);

test("a failed upgrade blocks startup until fixed without losing earlier settings", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-retry-"));
  writeFileSync(join(home, "config.yaml"), "model:\n  default: kept\n");
  // A review script watch missing the fields the review module needs.
  const watch = { repo: "acme/app", pr: 9, session: "s9", ask: "wait", head: "h", draft: false, added: 1, since: "t" };
  mkdirSync(join(home, "state", "review-followups"), { recursive: true });
  const followups = join(home, "state", "review-followups", "state.json");
  writeFileSync(followups, JSON.stringify({ open: [{ repo: "acme/app", pr: 9 }] }));
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(join(home, "state.db")) });

  await expect(upgrade(runtime, {})).rejects.toThrow();
  expect(await runtime.config.get()).toEqual({ model: { default: "kept" } });
  expect(await runtime.store.getKv("module:review:default:watch:acme/app#9")).toBeNull();

  writeFileSync(followups, JSON.stringify({ open: [watch] }));
  await upgrade(runtime, {});
  expect(JSON.parse((await runtime.store.getKv("module:review:default:watch:acme/app#9"))!)).toMatchObject(watch);
  await runtime.close();
});

test("a Drive comment message a release before modules saved but didn't send is queued once, and counts its comments as seen", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-outbox-"));
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  const thread = await runtime.store.createSession({ source: "portal", chatId: "home", title: "home" });
  const old = { home: thread.id, text: "new comment activity\n\n(comment-watch:abc)", marker: "comment-watch:abc", ids: ["c1", "r1"] };
  await runtime.store.setKv("comment_watch:default:outbox:F1", JSON.stringify(old));
  await runtime.store.setKv("comment_watch:default:seen:F1", JSON.stringify(["c0"]));

  await upgradeDriveOutbox(runtime);
  await upgradeDriveOutbox(runtime);

  const queued = await runtime.store.kvWithPrefix("module-outbox:");
  expect(queued.map((row) => JSON.parse(row.value) as { session: string; text: string })).toMatchObject([{ session: thread.id, text: old.text }]);
  expect(JSON.parse((await runtime.store.getKv("comment_watch:default:seen:F1"))!)).toEqual(["c0", "c1", "r1"]);
  expect(await runtime.store.getKv("comment_watch:default:outbox:F1")).toBeNull();
  await runtime.close();
});

test("upgrading merges only the owner's vaults once without replacing secrets or importing member keys", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-vault-"));
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  try {
    const root = runtime.vault();
    root.put("TOKEN", "original");
    const other = new SecretsVault(join(home, "profiles", "work"));
    other.put("TOKEN", "different");
    other.put("FRESH", "added", { note: "keep this" });
    other.close();
    const member = new SecretsVault(join(home, "profiles", "guest"));
    member.put("PRIVATE", "not shared");
    member.close();
    await runtime.store.setKv("portal:role:guest", "revoked");
    const orphan = new SecretsVault(join(home, "profiles", "orphan"));
    orphan.put("OTHER", "not shared");
    orphan.close();
    await runtime.store.createSession({ source: "portal", accountId: "orphan", userId: "member" });
    await upgrade(runtime, {});
    expect(root.get("FRESH")).toBe("added");
    expect(root.about("FRESH")?.note).toBe("keep this");
    expect(root.get("TOKEN")).toBe("original");
    expect(root.allValues().map(row => row.value).toSorted()).toEqual(["added", "different", "original"]);
    root.remove("FRESH");
    await upgrade(runtime, {});
    expect(root.list()).toHaveLength(2);
    expect(root.get("FRESH")).toBeNull();
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("upgrading moves teammate prompts from the earlier settings into the people list once, keeping people already listed", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-people-"));
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  try {
    const earlier = {
      profiles: { ULEAD: { team: "T1", portal_account: "lead", permissions: "approve orders", context: "runs the floor" } },
      team_profiles: { UPACK: { team: "T1", permissions: "pack orders" }, UKEPT: { team: "T1", permissions: "stale" }, UELSE: { team: "T2", permissions: "other workspace" } },
      portal_profiles: { solo: { permissions: "read receipts" }, lead: { permissions: "stale" } },
    };
    await runtime.config.set({
      modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } },
      slack: { default_profile: { team: "T1", permissions: "read docs" },
        people: [{ slack_id: "UKEPT", permissions: "count stock" }], ...earlier },
    });
    await upgrade(runtime, {});
    const slack = (await runtime.config.get()).slack as Record<string, unknown>;
    expect(slack.people).toEqual([
      { slack_id: "UKEPT", permissions: "count stock" },
      { slack_id: "UPACK", permissions: "pack orders" },
      { slack_id: "ULEAD", portal_account: "lead", permissions: "approve orders", context: "runs the floor" },
      { portal_account: "solo", permissions: "read receipts" },
    ]);
    for (const key of Object.keys(earlier)) expect(slack[key]).toBeUndefined();
    await runtime.config.update(saved => { saved.slack!.people = []; });
    await upgrade(runtime, {});
    expect((await runtime.config.get()).slack!.people).toEqual([]);
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("upgrading keeps the teammate model under the one setting and drops the earlier three", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-preset-"));
  const runtime = new NakoRuntime({ rootHome: home, database: await openDatabase(":memory:") });
  try {
    await runtime.config.set({ slack: { guest_preset: "staff", shared_preset: "channel", shared_preset_include_linked: true } as Record<string, unknown> });
    await upgrade(runtime, {});
    expect((await runtime.config.get()).slack).toEqual({ team_preset: "staff" });
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});
