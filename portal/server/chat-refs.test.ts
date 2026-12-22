import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../agent/src/db/database.ts";
import { NakoRuntime } from "./gateway/runtime.ts";
import { PortalLink } from "./gateway/transports/portal-link.ts";
import { chatRefsForHub } from "./chat-refs.ts";
import type { Hub as HubApi } from "./hub/api.ts";
import { Hub } from "./hub/hub.ts";
import { GroupInspector } from "./overview/overview.ts";
import { portal, portalOrigin, requireLogin } from "./reply.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { ShownFiles, sessionsRoutes } from "./routes/sessions.ts";
import { StateDbPool } from "./state-db.ts";
import { Store } from "./store/store.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "nako-chat-refs-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const statePath = join(root, "state.db");
  const db = await openDatabase(statePath);
  const runtime = new NakoRuntime({ rootHome: root, database: db });
  cleanups.push(() => runtime.close());
  const link = new PortalLink(runtime, { portalDir: root });
  const rpc = link.methods() as Record<string, (...args: unknown[]) => unknown>;

  let now = 1764633600;
  const clock = () => ++now;
  const store = new Store(join(root, "portal.db"), { clock });
  cleanups.push(() => store.close());
  const passkey = new TextEncoder().encode("pk");
  store.addCredential(passkey, new TextEncoder().encode("key"), 0, "dev");
  const cookie = store.startLogin(passkey);

  const hub = new Hub((async (method: string, ...args: unknown[]) => {
    const fn = rpc[method];
    if (!fn) throw new Error(`no such call: ${method}`);
    return fn(...args);
  }) as never, { warn: () => {} });
  hub.connected = true;
  const api = hub as unknown as HubApi;
  const chatRefs = chatRefsForHub(api);
  const stateDb = StateDbPool.forDatabase(db, { clock });
  const portalState = await stateDb.portalState();
  const inspector = new GroupInspector(stateDb);
  const origin = portalOrigin("https://portal.example.test");
  const groups = groupHandlers({ stateDb, hub: api, inspector, chatRefs, readOnly: false, clock });
  const shown = new ShownFiles(clock);
  const pubApp = portal(origin, {
    ...sessionsRoutes(store, origin, hub, shown, { stateDb, inspector, chatRefs }),
    ...groupRoutes(groups, (req) => requireLogin(store, req, "__Host-portal")),
  });
  const locApp = localApp("tok", { stateDb, hub: api, groups, chatRefs });

  const pub = async (method: string, path: string, body?: unknown) => {
    const res = await pubApp(new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        Host: "portal.example.test",
        Origin: "https://portal.example.test",
        Cookie: `__Host-portal=${cookie}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    return { status: res.status, data: await res.json() as Record<string, unknown> };
  };
  const loc = async (method: string, path: string, body?: unknown) => {
    const res = await locApp(new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        Authorization: "Bearer tok",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    return { status: res.status, data: await res.json() as unknown };
  };

  return { root, statePath, runtime, store, portalState, chatRefs, pub, loc };
}

test("group lead, overview, archive-idle and PR links stay intact after thread handoffs", async () => {
  const { runtime, portalState, pub, loc } = await harness();

  const lead1 = await runtime.ensureChat("portal", "leadchat00000001", { title: "WMS Lead" });
  await runtime.store.appendMessage({ sessionId: lead1.id, role: "user", content: "tracking https://github.com/ExampleOrg/nako/pull/101" });
  await runtime.store.appendMessage({ sessionId: lead1.id, role: "assistant", content: "on it" });

  const child = await runtime.ensureChat("portal", "childchat0000001", { title: "WMS Worker" });
  await runtime.store.appendMessage({ sessionId: child.id, role: "user", content: "worker task" });
  await runtime.store.appendMessage({ sessionId: child.id, role: "assistant", content: "done" });

  const created = await pub("POST", "/api/groups", { name: "WMS History", lead_session: lead1.id });
  expect(created.status).toBe(200);
  expect(created.data.lead_session).toBe(lead1.id);
  const groupId = created.data.id as string;
  // Persisted under the stable chat id, not the volatile session id.
  expect((await portalState.group(groupId)).lead_session).toBe("leadchat00000001");

  await pub("POST", `/api/sessions/${child.id}/group`, { group: groupId });
  const attached = await loc("POST", `/sessions/${lead1.id}/prs`, { pr: "ExampleOrg/nako#202", title: "Fix handoff" });
  expect(attached.status).toBe(200);
  expect((attached.data as { session: string }).session).toBe(lead1.id);

  // Hand off the lead chat twice.
  const lead2 = await runtime.store.handOff(lead1.id);
  if (!lead2) throw new Error("expected first lead handoff");
  const lead3 = await runtime.store.handOff(lead2.id);
  if (!lead3) throw new Error("expected second lead handoff");
  await runtime.store.appendMessage({ sessionId: lead3.id, role: "user", content: "keep going" });
  await runtime.store.appendMessage({ sessionId: lead3.id, role: "assistant", content: "continuing" });

  // Sidebar chat list resolves group.lead_session to the live session.
  const sessions = (await pub("GET", "/api/sessions")).data as unknown as Array<{ id: string; group?: { lead_session?: string } }>;
  expect(sessions.find((r) => r.id === lead3.id)?.group?.lead_session).toBe(lead3.id);

  // Groups list resolves lead_session and marks the live session as lead.
  const groups = (await pub("GET", "/api/groups")).data as unknown as Array<{ id: string; lead_session: string; chats: Array<{ session: string; is_lead: boolean }> }>;
  const grp = groups.find((g) => g.id === groupId)!;
  expect(grp.lead_session).toBe(lead3.id);
  expect(grp.chats.find((c) => c.session === lead3.id)?.is_lead).toBe(true);

  // Group overview shows the live lead, no dead handoff ghosts, and keeps pre-handoff PR links.
  const overview = (await pub("GET", `/api/groups/${groupId}`)).data as {
    lead_session: string;
    lead: { id: string; prs: Array<{ key: string }> } | null;
    threads: Array<{ id: string }>;
  };
  expect(overview.lead_session).toBe(lead3.id);
  expect(overview.lead?.id).toBe(lead3.id);
  expect(overview.lead?.prs.map((p) => p.key)).toContain("ExampleOrg/nako#101");
  expect(overview.threads.map((t) => t.id).sort()).toEqual([child.id, lead3.id].sort());

  // Archive-idle spares the live lead after handoff and only targets the idle child.
  const archiveDry = (await pub("POST", `/api/groups/${groupId}/archive-idle`, { dry_run: true })).data as {
    targets: Array<{ id: string }>;
  };
  expect(archiveDry.targets.map((t) => t.id)).toEqual([child.id]);

  // Opening the live session (or the stale old session) keeps both explicit and transcript PR links.
  const opened = (await pub("GET", `/api/sessions/${lead3.id}`)).data as { prs?: Array<{ key: string }> };
  expect(opened.prs?.map((p) => p.key)).toEqual(["ExampleOrg/nako#202", "ExampleOrg/nako#101"]);
  const openedOld = (await pub("GET", `/api/sessions/${lead1.id}`)).data as { moved_to?: string; prs?: Array<{ key: string }> };
  expect(openedOld.moved_to).toBe(lead3.id);
  expect(openedOld.prs?.map((p) => p.key)).toEqual(["ExampleOrg/nako#202", "ExampleOrg/nako#101"]);

  const localPrs = (await loc("GET", `/sessions/${lead3.id}/prs`)).data as Array<{ session: string; repo: string; number: number }>;
  expect(localPrs).toMatchObject([{ session: lead3.id, repo: "ExampleOrg/nako", number: 202 }]);

  // Moving the live lead out of the group clears lead_session cleanly.
  await pub("POST", `/api/sessions/${lead3.id}/group`, { group: null });
  expect((await portalState.group(groupId)).lead_session).toBeNull();
});

test("migrating legacy session ids to chat ids is idempotent, merges duplicate PRs, and resolves archived leads", async () => {
  const { runtime, portalState, chatRefs, pub } = await harness();

  const lead1 = await runtime.ensureChat("portal", "activelead000001", { title: "Active Lead" });
  const lead2 = await runtime.store.handOff(lead1.id);
  if (!lead2) throw new Error("expected active lead handoff");

  const arch1 = await runtime.ensureChat("portal", "archivedlead0001", { title: "Archived Lead" });
  const arch2 = await runtime.store.handOff(arch1.id);
  if (!arch2) throw new Error("expected archived lead handoff");
  await runtime.store.setArchived(arch2.id, true);

  // Seed legacy rows stored under session ids (including duplicate PR rows across a handoff).
  const activeGroup = await portalState.createGroup("Active Group", "blue", "", lead1.id);
  await portalState.setChatGroup("activelead000001", activeGroup.id);
  const archivedGroup = await portalState.createGroup("Archived Group", "green", "", arch1.id);
  await portalState.setChatGroup("archivedlead0001", archivedGroup.id);

  await portalState.attachSessionPr(lead1.id, { repo: "ExampleOrg/nako", number: 50, url: "https://github.com/ExampleOrg/nako/pull/50", title: "Old title", state: "open" });
  await portalState.attachSessionPr(lead2.id, { repo: "ExampleOrg/nako", number: 50, url: "https://github.com/ExampleOrg/nako/pull/50", title: "New title", state: "merged" });
  await portalState.attachSessionPr(lead1.id, { repo: "ExampleOrg/nako", number: 51, url: "https://github.com/ExampleOrg/nako/pull/51", title: "Earlier PR", state: "open" });

  // First migration converts both groups and all PR rows; repeating it is a no-op.
  expect(await chatRefs.migrate(portalState)).toEqual({ groups: 2, prs: 3 });
  expect(await chatRefs.migrate(portalState)).toEqual({ groups: 0, prs: 0 });
  expect((await portalState.group(activeGroup.id)).lead_session).toBe("activelead000001");
  expect((await portalState.group(archivedGroup.id)).lead_session).toBe("archivedlead0001");
  expect((await portalState.sessionPrs("activelead000001")).map((p) => ({ number: p.number, state: p.state, title: p.title }))).toEqual([
    { number: 51, state: "open", title: "Earlier PR" },
    { number: 50, state: "merged", title: "New title" },
  ]);

  // Groups list resolves both active and archived leads to their live session ids.
  const groups = (await pub("GET", "/api/groups")).data as unknown as Array<{ id: string; lead_session: string }>;
  expect(groups.find((g) => g.id === activeGroup.id)?.lead_session).toBe(lead2.id);
  expect(groups.find((g) => g.id === archivedGroup.id)?.lead_session).toBe(arch2.id);
});

test("opening a chat names the archived chats its messages tag, which the chat list leaves out", async () => {
  const { runtime, pub } = await harness();
  const named = await runtime.ensureChat("portal", "archivednamed001", { title: "Gateway logs" });
  const unnamed = await runtime.ensureChat("portal", "archivedunnamed1");
  await runtime.store.appendMessage({ sessionId: unnamed.id, role: "user", content: "why is the label blank" });
  for (const chat of [named, unnamed]) await runtime.store.setArchived(chat.id, true);
  const reader = await runtime.ensureChat("portal", "readerchat000001", { title: "Reader" });
  await runtime.store.appendMessage({ sessionId: reader.id, role: "user", content: "find those chats" });
  await runtime.store.appendMessage({ sessionId: reader.id, role: "assistant", content: `it's @session:${named.id}. also @session:default/${unnamed.id}, not @session:missing` });

  const listed = (await pub("GET", "/api/sessions")).data as unknown as Array<{ id: string }>;
  expect(listed.map((row) => row.id)).toEqual([reader.id]);
  const opened = (await pub("GET", `/api/sessions/${reader.id}`)).data;
  expect(opened.chat_titles).toEqual({ [named.id]: "Gateway logs", [unnamed.id]: "why is the label blank" });
});
