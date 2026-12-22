import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Peer } from "../../protocol/portal-peer.ts";
import { createPortal } from "../app.ts";
import { Store } from "../store/store.ts";
import type { Frame } from "./api.ts";
import { DONE, Hub, NEEDS_YOU, WORKING } from "./hub.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

test("reconcileTurns clears finished turns, restores active turns and requests, and spares turns started mid-sync", async () => {
  const sessionsOf: Record<string, string> = { c1: "s1", c2: "s2", c3: "s3", c4: "s4" };
  const hub = new Hub(async (method, ...args) => {
    if (method === "session_of") return sessionsOf[String(args[0])] ?? null;
    if (method === "is_archived") return false;
    return null;
  });
  const frames: Frame[] = [];
  const client = { sendText: async (raw: string) => { frames.push(JSON.parse(raw) as Frame); } };
  hub.join(client);
  hub.watch(client, "s1");

  // s1 was running and waiting on an approval, s2 was working; both finished while disconnected.
  await hub.turnStarted("c1");
  await hub.ask("c1", { id: "r-stale", method: "approval", params: { choices: ["once"] } });
  await hub.turnStarted("c2");
  frames.length = 0;

  const before = hub.turnEpoch;
  // s4 starts while active_turns is in flight and is therefore absent from the snapshot.
  await hub.turnStarted("c4");

  await hub.reconcileTurns([
    {
      session: "s3",
      chat: "c3",
      tools: [{ callId: "t1", name: "terminal", context: "ls", state: "running" }],
      queued: [],
      requests: [{ id: "r-live", method: "approval", params: { choices: ["once"] } }],
    },
  ], before);

  // Stale turns and requests are gone; open watchers hear message.complete and status clear.
  expect(hub.running.has("s1")).toBe(false);
  expect(hub.running.has("s2")).toBe(false);
  expect(hub.status.has("s1")).toBe(false);
  expect(hub.status.has("s2")).toBe(false);
  expect(hub.requests.has("r-stale")).toBe(false);
  expect(frames.some((f) => f.kind === "status" && f.session === "s1" && f.status === null)).toBe(true);
  expect(frames.some((f) => f.kind === "event" && f.session === "s1" && f.type === "message.complete")).toBe(true);

  // Active turn + request restored, and s4 started mid-sync was preserved.
  expect(hub.running.has("s3")).toBe(true);
  expect(hub.status.get("s3")).toBe(NEEDS_YOU);
  expect(hub.requests.get("r-live")?.session).toBe("s3");
  expect(hub.running.has("s4")).toBe(true);
  expect(hub.status.get("s4")).toBe(WORKING);
});

test("handoff after syncTurns clears the old thread and moves viewers to the new thread", async () => {
  let activeSession = "s-old";
  const hub = new Hub(async (method) => {
    if (method === "session_of") return activeSession;
    if (method === "is_archived") return false;
    return null;
  });
  const frames: Frame[] = [];
  const client = { sendText: async (raw: string) => { frames.push(JSON.parse(raw) as Frame); } };
  hub.join(client);
  hub.watch(client, "s-old");

  await hub.syncTurns([{ session: "s-old", chat: "c1", tools: [], queued: [] }]);
  activeSession = "s-new";
  await hub.turnStarted("c1");

  expect(hub.running.has("s-old")).toBe(false);
  expect(hub.status.has("s-old")).toBe(false);
  expect(hub.running.has("s-new")).toBe(true);
  expect(hub.status.get("s-new")).toBe(WORKING);
  expect(hub.viewing.get(client)).toBe("s-new");
  expect(frames.some((f) => f.kind === "session.moved" && f.from === "s-old" && f.to === "s-new")).toBe(true);
});

test("turnFinished clears the previous session status after a /command rotation and /stop when idle stays idle", async () => {
  let activeSession = "s1";
  const hub = new Hub(async (method, ...args) => {
    if (method === "chat_of") return "c1";
    if (method === "session_of") return activeSession;
    if (method === "is_archived") return false;
    if (method === "inbound" && args[1] === "/stop") return { delivery: "stopped", id: "", timestamp: 1 };
    return null;
  });

  // A thread cannot send a command as though the owner had typed it.
  await expect(hub.send("s1", " /stop", [], "worker")).rejects.toThrow();
  expect(hub.running.has("s1")).toBe(false);

  // Typing /stop when idle must not leave the chat stuck working.
  const cmd = await hub.command("s1", "/stop");
  expect(cmd.sent).toBe(false);
  expect(hub.running.has("s1")).toBe(false);
  expect(hub.status.has("s1")).toBe(false);

  // A /command turn that rotates to s2 clears s1's running and working status when it ends.
  await hub.command("s1", "/new");
  await hub.turnStarted("c1");
  activeSession = "s2";
  await hub.turnFinished("c1", "success");

  expect(hub.running.has("s1")).toBe(false);
  expect(hub.status.has("s1")).toBe(false);
  expect(hub.status.get("s2")).toBe(DONE);
  expect(hub.sticker().working).toBe(0);
});

test("portal pulls active_turns on connect even when the agent does not push sync_turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-flip-sync-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "local-token"), "secret-token\n");
  const store = new Store(join(dir, "portal.db"));
  cleanups.push(() => store.close());

  const app = createPortal({ data: dir, origin: "http://127.0.0.1:8797", contact: "mailto:test@example.test", home: dir, webRoot: dir }, store);
  cleanups.push(() => app.close());
  const local = app.serveLocal(0);
  cleanups.push(() => local.stop(true));

  // Seed a stale running turn from before a silent reconnect.
  app.hub.running.add("s-stale");
  await app.hub.setStatus("s-stale", WORKING);

  // Connect a silent backend (like an older router that only sends release_queued, never sync_turns).
  const ws = new (WebSocket as unknown as new (url: string, opts: Bun.WebSocketOptions) => WebSocket)(
    `ws://127.0.0.1:${local.port}/gateway?backend=bun&hermes_version=1.0&hermes_build=1.0`,
    { headers: { Authorization: "Bearer secret-token" } },
  );
  cleanups.push(() => ws.close());
  let peer: Peer | null = null;
  ws.addEventListener("open", () => {
    peer = new Peer((frame) => ws.send(frame), {
      active_turns: () => [
        { session: "s-retiring", chat: "c-retiring", tools: [{ callId: "t1", name: "terminal", context: "sleep 10", state: "running" }], queued: [] },
      ],
    });
  });
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") peer?.receive(event.data);
  });

  await until(() => app.hub.connected && app.hub.running.has("s-retiring"));
  expect(app.hub.status.get("s-retiring")).toBe(WORKING);
  expect(app.hub.running.has("s-stale")).toBe(false);
  expect(app.hub.status.has("s-stale")).toBe(false);
});

test("snooze refuses inbox and past times, stays quiet while snoozed, and notifies with an unread dot on wake", async () => {
  const state: { snoozedUntil: number | null } = { snoozedUntil: null };
  let now = 1_800_000_000;
  const alerts: Array<{ session: string; title: string; text: string }> = [];
  const frames: Frame[] = [];

  const hub = new Hub(
    async (method, ...args) => {
      if (method === "chat_of") return args[0] === "s-inbox" ? "inbox" : args[0] === "s1" ? "c1" : null;
      if (method === "session_of") return args[0] === "c1" ? "s1" : null;
      if (method === "set_snooze") {
        state.snoozedUntil = (args[1] as number | null) ?? null;
        return null;
      }
      if (method === "is_archived") return false;
      if (method === "is_snoozed") return state.snoozedUntil !== null;
      if (method === "sessions") {
        return state.snoozedUntil === null
          ? [{ id: "s1", chat_id: "c1", title: "Follow up on billing", started_at: now, message_count: 2, pinned: false }]
          : [];
      }
      if (method === "snoozed_sessions") {
        return state.snoozedUntil !== null
          ? [{ id: "s1", chat_id: "c1", title: "Follow up on billing", started_at: now - 3600, snoozed_until: state.snoozedUntil }]
          : [];
      }
      return null;
    },
    {
      now: () => now,
      alert: (session, title, text) => alerts.push({ session, title, text }),
    },
  );

  const client = { sendText: async (raw: string) => { frames.push(JSON.parse(raw) as Frame); } };
  hub.join(client);

  await expect(hub.snooze("s-inbox", now + 3600)).rejects.toThrow("Notifications");
  await expect(hub.snooze("s1", now - 60)).rejects.toThrow("future");

  // Snooze clears any prior unread dot and hides the session.
  hub.unread.add("s1");
  hub.status.set("s1", DONE);
  await hub.snooze("s1", now + 3600);
  expect(state.snoozedUntil).toBe(now + 3600);
  expect(hub.unread.has("s1")).toBe(false);
  expect(await hub.snoozed()).toEqual([{ id: "s1", title: "Follow up on billing", started_at: now - 3600, snoozed_until: now + 3600 }]);

  // A background turn finishing while snoozed stays quiet (no unread dot, no push alert).
  await hub.turnStarted("c1");
  await hub.turnFinished("c1", "success");
  expect(hub.unread.has("s1")).toBe(false);
  expect(alerts).toEqual([]);

  // When the wake timer fires, the thread returns with an unread dot and sends a push + live alert.
  state.snoozedUntil = null;
  now += 3600;
  frames.length = 0;
  await hub.snoozeWoke("s1", "Follow up on billing");
  expect(hub.unread.has("s1")).toBe(true);
  expect((await hub.sessions())[0]?.finished).toBe(true);
  expect(alerts).toEqual([{ session: "s1", title: "Follow up on billing", text: "Snooze ended" }]);
  expect(frames.some((f) => f.kind === "status" && f.session === "s1" && f.unread === true)).toBe(true);
  expect(frames.some((f) => f.kind === "sessions.changed")).toBe(true);

  // Opening and viewing the woken chat clears the unread dot.
  hub.watch(client, "s1");
  hub.look(client, true);
  expect(hub.unread.has("s1")).toBe(false);
});
