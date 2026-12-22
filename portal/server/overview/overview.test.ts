import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../agent/src/db/database.ts";
import { SessionStore } from "../../../agent/src/db/sessions.ts";
import type { Hub as HubApi } from "../hub/api.ts";
import { Hub, WORKING } from "../hub/hub.ts";
import { portal, portalOrigin, requireLogin } from "../reply.ts";
import { groupHandlers, groupRoutes } from "../routes/groups.ts";
import { ShownFiles, sessionsRoutes } from "../routes/sessions.ts";
import { StateDbPool } from "../state-db.ts";
import { Store } from "../store/store.ts";
import { GroupInspector, classifyThread } from "./overview.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

test("classifyThread ignores stale explicit working on idle threads while keeping live working and sticky states", () => {
  const base = {
    archived: false,
    busy: false,
    queued: false,
    paused: false,
    activity_at: 1_700_000_000,
    now: 1_700_000_100,
    last_role: "assistant",
    last_at: 1_700_000_000,
    last_text: "Finished the step.",
    open_tool: null,
    hub_status: undefined,
    has_request: false,
  };

  // Stale explicit "working" falls through to inferred status when no turn is live.
  expect(classifyThread({ ...base, explicit_state: "working" })).toEqual(["idle", ""]);
  expect(classifyThread({ ...base, explicit_state: "working", last_text: "Should I merge it?" })).toEqual(["needs_you", "Asked you"]);
  expect(classifyThread({ ...base, explicit_state: "working", last_text: "Waiting for CI to finish." })).toEqual(["waiting", "Waiting on CI"]);
  expect(classifyThread({ ...base, explicit_state: "working", archived: true })).toEqual(["done", "Archived"]);

  // Live turns still show working.
  expect(classifyThread({ ...base, explicit_state: "working", hub_status: WORKING })).toEqual(["working", ""]);
  expect(classifyThread({ ...base, explicit_state: null, busy: true })).toEqual(["working", ""]);

  // Sticky handoff states stay sticky when idle.
  for (const state of ["waiting", "needs_you", "done", "idle"] as const) {
    expect(classifyThread({ ...base, explicit_state: state })).toEqual([state, ""]);
  }
});

test("group overview, group list, and sessions ignore stale saved working in both inspector and fallback paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-overview-status-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const appDb = await openDatabase(join(dir, "state.db"));
  cleanups.push(() => appDb.close());
  const stateDb = StateDbPool.forDatabase(appDb);
  const { portalState } = await stateDb.get();
  const sessions = new SessionStore(appDb);

  const store = new Store(join(dir, "portal.db"));
  cleanups.push(() => store.close());
  const passkey = new Uint8Array([1, 2, 3]);
  store.addCredential(passkey, new Uint8Array([4, 5]), 0, "dev");
  const token = store.startLogin(passkey);

  const now = 1_700_000_100;
  const group = await portalState.createGroup("WMS", null, "");

  const createThread = async (id: string, chat: string, opts: { title: string; taskState: string; lastReply: string; archived?: boolean }) => {
    await sessions.createSession({ id, source: "portal", chatId: chat, title: opts.title });
    if (opts.archived) await sessions.setArchived(id, true);
    await sessions.appendMessage({ sessionId: id, role: "assistant", content: opts.lastReply });
    await portalState.setChatGroup(chat, group.id);
    await portalState.setThreadMeta(chat, { task_state: opts.taskState, summary: opts.title });
  };

  await createThread("s_stale_idle", "c_stale_idle", { title: "Stale idle", taskState: "working", lastReply: "All set." });
  await createThread("s_stale_asked", "c_stale_asked", { title: "Stale asked", taskState: "working", lastReply: "Want me to push?" });
  await createThread("s_stale_arch", "c_stale_arch", { title: "Stale archived", taskState: "working", lastReply: "Done.", archived: true });
  await createThread("s_live", "c_live", { title: "Live worker", taskState: "working", lastReply: "Running." });
  await createThread("s_waiting", "c_waiting", { title: "Waiting CI", taskState: "waiting", lastReply: "Pushed." });
  await createThread("s_done", "c_done", { title: "Finished", taskState: "done", lastReply: "Merged." });

  const activeRows = [
    { id: "s_stale_idle", chat_id: "c_stale_idle", title: "Stale idle", started_at: now - 100, message_count: 1 },
    { id: "s_stale_asked", chat_id: "c_stale_asked", title: "Stale asked", started_at: now - 100, message_count: 1 },
    { id: "s_live", chat_id: "c_live", title: "Live worker", started_at: now - 100, message_count: 1 },
    { id: "s_waiting", chat_id: "c_waiting", title: "Waiting CI", started_at: now - 100, message_count: 1 },
    { id: "s_done", chat_id: "c_done", title: "Finished", started_at: now - 100, message_count: 1 },
  ];
  const archivedRows = [
    { id: "s_stale_arch", chat_id: "c_stale_arch", title: "Stale archived", started_at: now - 100, message_count: 1 },
  ];

  const hub = new Hub(async (method) => {
    if (method === "sessions") return activeRows.map((row) => ({ ...row }));
    if (method === "archived_sessions") return archivedRows.map((row) => ({ ...row }));
    return null;
  });
  hub.running.add("s_live");
  await hub.setStatus("s_live", WORKING);

  const origin = portalOrigin("https://portal.example.test");
  const signedIn = (request: Request) => requireLogin(store, request, "__Host-portal");
  const get = (app: ReturnType<typeof portal>, path: string) =>
    app(new Request(`http://127.0.0.1${path}`, {
      headers: { Host: "portal.example.test", Cookie: `__Host-portal=${token}` },
    }));

  const hubApi = hub as unknown as HubApi;

  // 1. Inspector path (normal operation reading state.db messages).
  const inspector = new GroupInspector(stateDb, { clock: () => now });
  const appWithInspector = portal(origin, {
    ...groupRoutes(groupHandlers({ stateDb, hub: hubApi, inspector, readOnly: false, clock: () => now }), signedIn),
    ...sessionsRoutes(store, origin, hub, new ShownFiles(() => now), { stateDb, inspector }),
  });

  const overview = await (await get(appWithInspector, `/api/groups/${group.id}`)).json() as {
    threads: Array<{ id: string; status: string }>;
    counts: Record<string, number>;
  };
  const overviewStatus = Object.fromEntries(overview.threads.map((t) => [t.id, t.status]));
  expect(overviewStatus).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "needs_you",
    s_stale_arch: "done",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });
  expect(overview.counts.working).toBe(1);

  const groupsRes = await (await get(appWithInspector, "/api/groups")).json() as Array<{
    id: string;
    counts: Record<string, number>;
    chats: Array<{ session: string; status: string }>;
  }>;
  expect(groupsRes[0]?.counts.working).toBe(1);
  expect(Object.fromEntries((groupsRes[0]?.chats ?? []).map((c) => [c.session, c.status]))).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "needs_you",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });

  const sessionsRes = await (await get(appWithInspector, "/api/sessions")).json() as Array<{ id: string; group_status?: string }>;
  expect(Object.fromEntries(sessionsRes.map((s) => [s.id, s.group_status]))).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "needs_you",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });

  // 2. Fallback path (when inspector is unavailable).
  const appFallback = portal(origin, {
    ...groupRoutes(groupHandlers({ stateDb, hub: hubApi, inspector: null, readOnly: false, clock: () => now }), signedIn),
    ...sessionsRoutes(store, origin, hub, new ShownFiles(() => now), { stateDb, inspector: null }),
  });

  const fbOverview = await (await get(appFallback, `/api/groups/${group.id}`)).json() as {
    threads: Array<{ id: string; status: string }>;
    counts: Record<string, number>;
  };
  expect(Object.fromEntries(fbOverview.threads.map((t) => [t.id, t.status]))).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "idle",
    s_stale_arch: "done",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });
  expect(fbOverview.counts.working).toBe(1);

  const fbGroups = await (await get(appFallback, "/api/groups")).json() as Array<{
    counts: Record<string, number>;
    chats: Array<{ session: string; status: string }>;
  }>;
  expect(fbGroups[0]?.counts.working).toBe(1);
  expect(Object.fromEntries((fbGroups[0]?.chats ?? []).map((c) => [c.session, c.status]))).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "idle",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });

  const fbSessions = await (await get(appFallback, "/api/sessions")).json() as Array<{ id: string; group_status?: string }>;
  expect(Object.fromEntries(fbSessions.map((s) => [s.id, s.group_status]))).toEqual({
    s_stale_idle: "idle",
    s_stale_asked: "idle",
    s_live: "working",
    s_waiting: "waiting",
    s_done: "done",
  });
});
