import { Database as BunSqlite } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "../src/errors.ts";
import { ChatBindings } from "../src/db/bindings.ts";
import { ConfigStore } from "../src/db/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { PortalStateStore, migratePortalStateFromSqlite } from "../src/db/portal-state.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { openState } from "../src/state.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

test("PortalStateStore persists and validates groups, thread metadata, model picks, and PR links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-state-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openDatabase(join(dir, "state.db"));
  cleanups.push(() => db.close());

  let now = 1_700_000_000;
  const state = new PortalStateStore(db, { clock: () => ++now });

  const g = await state.createGroup("Infra", null, "Keep deploys green");
  expect(g.name).toBe("Infra");
  await expect(state.createGroup("infra")).rejects.toThrow(BadRequestError);

  await state.setChatGroup("chat-1", g.id);
  expect(await state.groupChats(g.id)).toEqual(["chat-1"]);
  expect((await state.chatGroups()).get("chat-1")?.id).toBe(g.id);

  const meta = await state.setThreadMeta("chat-1", {
    task_state: "working",
    summary: "Deploying staging",
    links: [{ label: "PR #1", url: "https://github.com/org/repo/pull/1", kind: "pr" }],
  });
  expect(meta.task_state).toBe("working");
  expect((await state.threadMetaMap()).get("chat-1")?.summary).toBe("Deploying staging");
  await expect(state.setThreadMeta("chat-1", { task_state: "bogus" })).rejects.toThrow(BadRequestError);

  const picks = await state.putModelPreset({
    id: "fast",
    name: "Fast",
    icon: "zap",
    pick: { provider: "openai", model: "gpt-4o-mini", effort: "low", speed: "fast" },
  });
  expect(picks.presets).toHaveLength(1);
  expect((await state.findPreset("fast")).name).toBe("Fast");
  expect((await state.findPreset("FAST")).id).toBe("fast");

  const starred = await state.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" });
  expect(starred.favorites).toHaveLength(1);
  expect((await state.toggleModelFavorite({ provider: "openai", model: "gpt-4o-mini" })).favorites).toHaveLength(0);

  const pick = { provider: "openai-codex", model: "personal" };
  await state.putModelPreset({ id: "fast", name: "Private", pick }, "staff");
  const personal = await state.toggleModelFavorite(pick, "staff");
  expect(personal).toMatchObject({ presets: [{ name: "Private" }], favorites: [pick] });
  expect(await state.removeModelPreset("fast", "editor")).toEqual({ presets: [], favorites: [] });
  expect(await state.modelPicks("staff")).toEqual(personal);
  expect(await state.removeModelPreset("fast", "staff")).toEqual({ presets: [], favorites: [pick] });
  const disconnected = () => Promise.reject(new BadRequestError(`Sign in to ${pick.provider}`));
  await expect(state.toggleModelFavorite(pick, "editor", disconnected)).rejects.toThrow(BadRequestError);
  expect((await state.modelPicks("editor")).favorites).toEqual([]);
  expect((await state.toggleModelFavorite(pick, "staff", disconnected)).favorites).toEqual([]);
  expect(await state.modelPicks("default")).toEqual(picks);

  await state.deleteGroup(g.id);
  expect(await state.groups()).toHaveLength(0);
  expect((await state.chatGroups()).size).toBe(0);
});

test("migratePortalStateFromSqlite copies legacy portal.db rows once and is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-migrate-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const legacy = new BunSqlite(join(dir, "portal.db"), { create: true });
  cleanups.push(() => legacy.close());
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chat_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', lead_session TEXT, created_at REAL NOT NULL);
    CREATE TABLE chat_group_members (chat TEXT PRIMARY KEY, group_id TEXT NOT NULL);
    CREATE TABLE chat_thread_meta (chat TEXT PRIMARY KEY, task_state TEXT, summary TEXT NOT NULL DEFAULT '', links_json TEXT NOT NULL DEFAULT '[]', updated_at REAL NOT NULL);
    CREATE TABLE session_prs (session TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open', linked_at REAL NOT NULL, PRIMARY KEY (session, repo, number));
  `);
  legacy.run("INSERT INTO chat_groups VALUES ('g1', 'Ops', 'teal', 'Keep it up', 'chat-a', 100)");
  legacy.run("INSERT INTO chat_group_members VALUES ('chat-a', 'g1')");
  legacy.run("INSERT INTO chat_thread_meta VALUES ('chat-a', 'working', 'Checking logs', '[]', 101)");
  legacy.run("INSERT INTO session_prs VALUES ('chat-a', 'ExampleOrg/nako', 99, 'https://github.com/ExampleOrg/nako/pull/99', 'Cleanup', 'main', 'develop', 'open', 102)");
  legacy.run("INSERT INTO meta VALUES ('model_presets', ?)", [JSON.stringify([{ id: "p1", name: "Daily", icon: "", pick: { provider: "openai", model: "gpt-5", effort: "", speed: "" } }])]);
  legacy.run("INSERT INTO meta VALUES ('model_presets:work', ?)", [JSON.stringify([{ id: "p2", name: "Work", icon: "", pick: { provider: "anthropic", model: "claude", effort: "", speed: "" } }])]);
  legacy.run("INSERT INTO meta VALUES ('model_favorites', ?)", [JSON.stringify([{ provider: "openai", model: "gpt-5" }])]);

  const db = await openDatabase(join(dir, "state.db"));
  cleanups.push(() => db.close());
  const state = new PortalStateStore(db);

  const first = await migratePortalStateFromSqlite(legacy, state);
  expect(first).toEqual({ migrated: true, groups: 1, members: 1, meta: 1, prs: 1, picks: 3 });

  const second = await migratePortalStateFromSqlite(legacy, state);
  expect(second).toEqual({ migrated: false, groups: 0, members: 0, meta: 0, prs: 0, picks: 0 });

  expect((await state.groups()).map((g) => g.name)).toEqual(["Ops"]);
  expect(await state.groupChats("g1")).toEqual(["chat-a"]);
  expect((await state.threadMetaMap()).get("chat-a")?.summary).toBe("Checking logs");
  expect((await state.sessionPrs("chat-a"))[0]?.number).toBe(99);
  expect((await state.modelPicks()).presets).toMatchObject([{ name: "Daily" }]);
  expect((await state.modelPicks()).favorites).toHaveLength(1);
  expect((await state.modelPicks("work")).presets).toEqual([]);
});

async function chatAccounts() {
  const dir = mkdtempSync(join(tmpdir(), "chat-bindings-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.db");
  const db = await openDatabase(path);
  cleanups.push(() => db.close());
  const store = new SessionStore(db);
  const config = new ConfigStore(store);
  await config.set({ modules: { slack: { enabled: true }, discord: { enabled: true } } });
  await store.setKv("portal:role:staff", "user");
  await store.setKv("portal:role:editor", "admin");
  const portal = await openState(path);
  cleanups.push(() => portal.close());
  return { config, store, gateway: new ChatBindings(store), portal: portal.bindings };
}

test("one claimant wins across connections and re-linking gets a new history key", async () => {
  const { gateway, portal, store } = await chatAccounts();
  const issued = await Promise.all([gateway.issue("slack", "W2"), portal.issue("slack", "W2")]);
  expect(issued.filter(Boolean).length).toBe(1);
  const code = issued.find(Boolean);
  if (!code) throw new Error("Expected a DM code");
  const persisted = JSON.stringify(await store.kvWithPrefix(""));
  expect(persisted.includes(code) || persisted.includes(code.replace("-", ""))).toBe(false);
  const [staff, editor] = await Promise.all([portal.claim("staff", code), gateway.claim("editor", code)]);
  expect(staff).not.toBe(editor);
  const account = staff ? "staff" : "editor";
  const other = staff ? "editor" : "staff";
  expect(await gateway.issue("slack", "W2")).toBeNull();
  expect(await portal.list(other)).toEqual([]);
  expect(await portal.assign(account, "slack", "U3")).toBe(false);
  expect(await portal.assign(other, "slack", "W2")).toBe(false);
  expect(await portal.unlink(other, "slack", "W2")).toBe(false);
  expect(await portal.unlink(account, "slack", "U3")).toBe(false);
  expect(await portal.list()).toEqual([{ account_id: account, platform: "slack", user_id: "W2" }]);
  const first = await gateway.resolve("slack", "W2");
  expect(first?.accountId).toBe(account);
  expect(first?.token).toMatch(/^[0-9a-f]{32}$/);
  expect(await portal.unlink(account, "slack", "W2")).toBe(true);
  expect(await gateway.resolve("slack", "W2")).toBeNull();
  expect(await portal.claim(other, code)).toBe(false);
  expect(await portal.assign(account, "slack", "W2")).toBe(true);
  const next = await gateway.resolve("slack", "W2");
  expect(next?.accountId).toBe(account);
  expect(next?.token).not.toBe(first?.token);
  expect(await portal.assign(account, "discord", "123")).toBe(true);
  expect(await portal.assign(other, "slack", "U3")).toBe(true);
  await store.setKv(`portal:role:${account}`, "revoked");
  expect(await gateway.resolve("discord", "123")).toBeNull();
  await portal.clear(account);
  await store.setKv(`portal:role:${account}`, "user");
  expect(await portal.list()).toEqual([{ account_id: other, platform: "slack", user_id: "U3" }]);
});

test("disabled modules, owner IDs, bot IDs and nonmembers cannot be linked", async () => {
  const { portal, gateway, config, store } = await chatAccounts();
  await store.setKv("portal:role:default", "admin");
  await store.setKv("portal:role:former", "revoked");
  for (const account of ["default", "former", "unknown"]) {
    expect(await portal.assign(account, "discord", "123")).toBe(false);
  }
  const pending = await gateway.issue("slack", "U2");
  if (!pending) throw new Error("Expected a DM code");
  expect(await portal.claim("former", pending)).toBe(false);
  expect(await portal.assign("staff", "discord", "123456789012345678901")).toBe(false);
  expect(await portal.assign("editor", "discord", "321")).toBe(true);
  await config.set({ modules: { slack: { enabled: true, settings: { my_account: "U2" } }, discord: { enabled: false } } });
  expect(await gateway.resolve("discord", "321")).toBeNull();
  expect(await portal.unlink("editor", "discord", "321")).toBe(true);
  for (const [platform, id] of [["slack", "B1"], ["slack", "USLACKBOT"], ["slack", "U2"], ["discord", "123"]] as const) {
    expect(await gateway.issue(platform, id)).toBeNull();
    expect(await portal.assign("staff", platform, id)).toBe(false);
  }
  expect(await portal.claim("staff", pending)).toBe(false);
  expect(await portal.list()).toEqual([]);
});

test("DM codes expire after ten minutes, are throttled, and cannot survive manual linking", async () => {
  const { gateway, portal } = await chatAccounts();
  const now = Date.now();
  setSystemTime(now);
  cleanups.push(() => { setSystemTime(); });
  const first = await gateway.issue("discord", "123");
  if (!first) throw new Error("Expected a DM code");
  expect(await gateway.issue("discord", "123")).toBeNull();
  setSystemTime(now + 600_000);
  expect(await portal.claim("staff", first)).toBe(false);
  const second = await gateway.issue("discord", "123");
  if (!second) throw new Error("Expected a new code");
  setSystemTime(now + 660_000);
  const latest = await gateway.issue("discord", "123");
  if (!latest) throw new Error("Expected a replacement code");
  for (let i = 0; i < 5; i++) expect(await portal.claim("staff", second)).toBe(false);
  expect(await portal.claim("staff", latest)).toBe(false);
  expect(await portal.list()).toEqual([]);
  expect(await portal.assign("editor", "discord", "123")).toBe(true);
  expect(await portal.unlink("editor", "discord", "123")).toBe(true);
  expect(await portal.claim("editor", latest)).toBe(false);
  expect(await gateway.resolve("discord", "123")).toBeNull();
});
