import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { createDesktopTools } from "../tools/desktop.ts";
import { DesktopManager, reapDesktops } from "../desktops/manager.ts";
import { viewDesktop } from "../desktops/viewer.ts";
import { chatLiveness } from "../desktops/reaper.ts";
import { checkDesktopVaultToken, desktopVaultToken } from "../desktops/nakopass.ts";

const root = mkdtempSync(join(tmpdir(), "nako-desktops-test-"));
const service = `test-${crypto.randomUUID()}`;
const manager = new DesktopManager({ root, wayland_service: service, port_base: 27000, max_slots: 10, idle_minutes: 30 }, root);
const systemctl = (...args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args]).exitCode === 0;
const ready = Boolean(Bun.which("systemctl") && systemctl("show", "-p", "Version"));
// Exercise real unit lifecycle without requiring a compositor or starting a user's browser.
if (ready) {
  const unit = join(root, `${service}@.service`);
  writeFileSync(join(root, "session.ts"), `
    for (const port of [process.env.CDP_PORT, process.env.VIEWER_PORT]) {
      Bun.serve({
        hostname: "127.0.0.1", port: Number(port),
        fetch: (request, server) => server.upgrade(request, { data: new URL(request.url).pathname }) ? undefined : new Response("ok"),
        websocket: {
          open(socket) {
            if (socket.data !== "/stream") return;
            socket.send(JSON.stringify({ type: "video-config", codec: "avc1.42E034", version: 2 }));
            for (const flag of [0, 1, 0]) {
              const frame = Buffer.alloc(45);
              frame.set([2, 1, flag]);
              frame.set([0, 0, 0, 1, flag ? 101 : 65], 40);
              socket.send(frame);
            }
          },
          message(socket, text) {
            if (text === "acquire") socket.send(JSON.stringify({ type: "control-state", state: "active" }));
          },
        },
      });
    }
  `);
  writeFileSync(unit, `[Service]\nEnvironmentFile=${root}/%i/env\nExecStart=${process.execPath} ${root}/session.ts\n`);
  if (!systemctl("link", "--runtime", unit)) throw new Error("Couldn't link test desktop service");
}
const cdpUp = (port: number) => fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false);

const tools = new ToolRegistry();
tools.registerAll(createDesktopTools({ rootHome: root, config: () => ({ desktops: manager.config }) }));
const desktop = (sessionId: string, name: string, action: string, labels = {}, signal?: AbortSignal) =>
  tools.call("desktop", { action, name, ...labels }, { sessionId, signal, rootHome: root, accountId: "default", cwd: root });

const coworker = (sessionId: string, name: string, action: string, labels = {}) =>
  tools.call("desktop", { action, name, ...labels }, { sessionId, rootHome: root, accountId: "default", cwd: root, coworkerAccess: true });

afterAll(async () => {
  for (const d of manager.list()) {
    await manager.purge(d.name).catch(() => undefined);
  }
  if (ready) systemctl("disable", "--runtime", `${service}@.service`);
  rmSync(root, { recursive: true, force: true });
});

test("retired desktops cannot be opened or replaced with a new desktop of the same name", async () => {
  const dir = join(root, "retired");
  mkdirSync(dir);
  const env = join(dir, "env");
  const original = "KIND=x11\nCDP_PORT=12345\n";
  writeFileSync(env, original);
  expect(manager.list().map((d) => d.name)).not.toContain("retired");
  await expect(manager.open("retired", "new-chat")).rejects.toThrow();
  expect(readFileSync(env, "utf8")).toBe(original);
});

describe.if(ready)("desktops", () => {
  test("a chat's desktop is stopped when idle and purged when its chat is archived", async () => {
    const db = await openDatabase(":memory:");
    const store = new SessionStore(db);
    const chat = await store.createSession({ source: "portal", chatId: "c1", accountId: "default" });

    const desk = await manager.open("work", chat.id);
    expect(desk.kind).toBe("wayland");
    expect(desk.state).toBe("running");
    expect(await cdpUp(desk.cdpPort)).toBe(true);
    expect((await fetch(`http://127.0.0.1:${desk.viewerPort}/`)).ok).toBe(true);
    expect(await desktop("other", "work", "release")).toMatchObject({ error: expect.stringContaining("another chat") });
    expect(await desktop(chat.id, "work", "open", { task: "Recurring" })).toHaveProperty("error");
    expect(manager.read("work")?.owner).toBe(chat.id);

    const chats = chatLiveness(store);
    // Recently used: nothing happens.
    expect(await reapDesktops(manager, chats)).toEqual({ stopped: [], purged: [] });
    // An hour later with no use, past the 30 minute limit: stopped, profile kept.
    expect(await reapDesktops(manager, chats, Date.now() / 1000 + 3600)).toEqual({ stopped: ["work"], purged: [] });
    expect((await manager.status(manager.read("work")!)).state).toBe("stopped");
    expect(await cdpUp(desk.cdpPort)).toBe(false);
    expect(existsSync(join(root, "work"))).toBe(true);

    // The chat is archived: the desktop is deleted.
    await store.setArchived(chat.id, true);
    expect(await reapDesktops(manager, chats)).toEqual({ stopped: [], purged: ["work"] });
    expect(manager.read("work")).toBeNull();

    // Non-owner member chats also link and reap cleanly.
    const member = await store.createSession({ source: "portal", chatId: "m1", accountId: "member-1", userId: "member" });
    await manager.open("member-desk", member.id, { use: { sessionId: member.id, chatId: "m1", accountId: "member-1", platform: "portal" } });
    expect((await manager.forChat("portal", "m1", member.id, false, chats)).active).toBe("member-desk");
    await store.setArchived(member.id, true);
    expect(await reapDesktops(manager, chats)).toEqual({ stopped: [], purged: ["member-desk"] });
    expect(manager.read("member-desk")).toBeNull();
    await db.close();
  }, 90_000);

  test("a recurring task keeps its desktop and stack across runs, even after the first chat is gone", async () => {
    const labels = { task: "Weekly reports", stack: "shop-pr-42" };
    const turn = new AbortController();
    const first = () => manager.forChat("portal", "first", "after-handoff");
    expect(await desktop("first", "reports", "open", labels, turn.signal)).toMatchObject({ state: "running", owner: null, ...labels });
    // After the turn the desktop stays active for this chat, but isn't listed for an unrelated chat.
    turn.abort();
    expect((await first()).active).toBe("reports");
    expect(await manager.forChat("portal", "other", "other")).toEqual({ rows: [], active: null, preview: null });
    expect(await desktop("first", "reports", "release")).toHaveProperty("error");
    expect(await desktop("first", "reports", "stop")).toEqual({ stopped: "reports" });
    expect(await first()).toMatchObject({ active: null, rows: [{ name: "reports", state: "stopped" }] });
    await reapDesktops(manager, { live: async () => null, lastActivity: async () => null });

    expect(await desktop("next", "reports", "open", { task: "Other" })).toHaveProperty("error");
    expect(await desktop("next", "reports", "open", { stack: "other" })).toHaveProperty("error");
    expect(await desktop("next", "reports", "info")).toMatchObject({ state: "stopped", ...labels });
    expect(await desktop("next", "reports", "open")).toMatchObject({ state: "running", owner: null, ...labels });
    expect(await first()).toMatchObject({ active: null, rows: [{ name: "reports", state: "running" }] });
    await manager.purge("reports");
    await manager.open("reports", "unrelated");
    expect((await first()).rows).toEqual([]);
    await manager.purge("reports");
  }, 90_000);

  test("a viewer only controls the desktop it opened, not a later one with the same name", async () => {
    const first = await manager.open("shared", null);
    const { ticket } = await viewDesktop(manager, "shared", { action: "open", instance: first.instance });
    const click = { action: "input", ticket, events: [{ kind: "button", right: false, down: true }] };
    expect(await viewDesktop(manager, "shared", click)).toEqual({ ticket });
    await expect(viewDesktop(manager, "work", click)).rejects.toThrow("expired");

    const video = { action: "video", ticket };
    await expect(viewDesktop(manager, "work", video)).rejects.toThrow("expired");
    const next = async () => Buffer.from((await viewDesktop(manager, "shared", video)).video!, "base64");
    expect(await next()).toEqual(Buffer.from([0, 0, 0, 1, 101]));
    await viewDesktop(manager, "shared", { action: "input", ticket, events: [{ kind: "release" }], hidden: true });
    await viewDesktop(manager, "shared", { action: "input", ticket, events: [] });
    expect(await next()).toEqual(Buffer.from([0, 0, 0, 1, 101]));
    expect(await next()).toEqual(Buffer.from([0, 0, 0, 1, 65]));
    await manager.purge("shared");
    const second = await manager.open("shared", null);
    expect(second.instance).not.toBe(first.instance);
    await expect(next()).rejects.toThrow();
    await expect(viewDesktop(manager, "shared", click)).rejects.toThrow();
    await expect(viewDesktop(manager, "shared", { action: "open", instance: first.instance })).rejects.toThrow("changed");
    await manager.purge("shared");
  });

  test("only a desktop an owner opened holds a vault token, coworkers can't use it, and stopping it ends the token", async () => {
    const labels = { task: "Vault reports" };

    // A coworker's desktop never gets a working token, even if one were written for it.
    expect(await coworker("cw", "cw-desk", "open", labels)).toMatchObject({ state: "running" });
    expect(await checkDesktopVaultToken(manager, desktopVaultToken(manager, manager.read("cw-desk")!))).toBe(false);
    await manager.purge("cw-desk");

    // An owner's desktop does, and from then on a coworker can't open, list, screenshot or drive it.
    expect(await desktop("owner", "vault-desk", "open", labels)).toMatchObject({ state: "running" });
    const token = desktopVaultToken(manager, manager.read("vault-desk")!);
    expect(await checkDesktopVaultToken(manager, token)).toBe(true);
    for (const action of ["open", "info", "screenshot", "stop"]) {
      expect(await coworker("cw", "vault-desk", action, action === "open" ? labels : {})).toMatchObject({ error: expect.stringContaining("owner") });
    }
    expect(JSON.stringify(await coworker("cw", "", "list"))).not.toContain("vault-desk");
    expect(await checkDesktopVaultToken(manager, token)).toBe(true);

    await desktop("owner", "vault-desk", "stop");
    expect(await checkDesktopVaultToken(manager, token)).toBe(false);
    await desktop("owner", "vault-desk", "open", labels);
    expect(await checkDesktopVaultToken(manager, token)).toBe(false);
    await manager.purge("vault-desk");
  }, 90_000);

  test("a pinned desktop an owner opens holds a vault token too, and coworkers can't use it", async () => {
    expect(await desktop("owner", "pinned-desk", "open", { task: "Pinned" })).toMatchObject({ state: "running" });
    const env = join(root, "pinned-desk", "env");
    const unpinned = readFileSync(env, "utf8");
    rmSync(join(root, "pinned-desk", "nakopass-owner"));
    writeFileSync(env, `${unpinned.trimEnd()}\nPINNED=1\n`);
    try {
      const token = desktopVaultToken(manager, manager.read("pinned-desk")!);
      expect(await checkDesktopVaultToken(manager, token)).toBe(false);
      expect(await desktop("owner", "pinned-desk", "open")).toMatchObject({ state: "running" });
      expect(await checkDesktopVaultToken(manager, token)).toBe(true);
      expect(await coworker("cw", "pinned-desk", "screenshot")).toMatchObject({ error: expect.stringContaining("owner") });
    } finally {
      writeFileSync(env, unpinned);
      await manager.purge("pinned-desk");
    }
  }, 90_000);

  test("desktops nobody owns are never reaped, and can still be purged explicitly", async () => {
    const db = await openDatabase(":memory:");
    const store = new SessionStore(db);
    await manager.open("loose", null);

    expect(await reapDesktops(manager, chatLiveness(store), Date.now() / 1000 + 86_400)).toEqual({ stopped: [], purged: [] });
    expect((await manager.status(manager.read("loose")!)).state).toBe("running");
    await manager.purge("loose");
    expect(manager.read("loose")).toBeNull();
    await db.close();
  }, 90_000);
});
