/** Chat group handlers, shared by the public `/api` routes and loopback API. */
import type { Group, PortalState } from "../../../agent/src/state.ts";
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { ChatRefs, chatRefsForHub } from "../chat-refs.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { CreateGroup, GroupArchiveIdle, GroupBroadcast, GroupSpawn, SetSessionGroup, ThreadMetaUpdate, UpdateGroup } from "../contracts/threads.ts";
import type { Hub } from "../hub/api.ts";
import { STATUS_DONE, STATUS_IDLE, STATUS_NEEDS_YOU, STATUS_WAITING, STATUS_WORKING, cleanSnippet, fallbackThreadStatus, isBackgroundThread, sortThreads, summarizeCounts, type GroupInspector } from "../overview/overview.ts";
import { json, readBody, readJson, type Handler } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import { SESSION_ID } from "../../../agent/src/transcript/transcript.ts";

export type GroupDeps = {
  stateDb: StateDbPool;
  hub: Hub;
  inspector: GroupInspector | null;
  chatRefs?: ChatRefs;
  readOnly: boolean;
  clock: () => number;
};

type Thread = Record<string, unknown>;

export function sessionParam(params: Record<string, string>) {
  const session = params.session!;
  if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
  return session;
}

export function connected<T extends Pick<Hub, "connected">>(hub: T) {
  if (!hub.connected) throw new LinkConnectionError("offline");
  return hub;
}

export function groupHandlers({ stateDb, hub, inspector, chatRefs, readOnly, clock }: GroupDeps) {
  const refs = chatRefs ?? chatRefsForHub(hub);
  const requestSessions = () => new Set([...hub.requests.values()].map((r) => r.session).filter(Boolean));

  function fallbackStatus(row: Record<string, unknown>, explicit: unknown = null, archived = false) {
    const sid = String(row.id ?? "");
    return fallbackThreadStatus({
      hasRequest: requestSessions().has(sid),
      running: hub.running.has(sid),
      hubStatus: hub.status.get(sid),
      explicitState: explicit,
      archived,
    });
  }

  async function inspectChats(chats: Set<string>, portalState: PortalState): Promise<Map<string, Thread>> {
    if (!chats.size || inspector === null || !inspector.available) return new Map();
    try {
      return await inspector.inspectChats([...chats], {
        hub_status: new Map(hub.status),
        request_sessions: [...requestSessions()],
        thread_meta: await portalState.threadMetaMap(),
      });
    } catch (error) {
      console.warn(`portal: group inspector read failed: ${error instanceof Error ? error.message : String(error)}`);
      return new Map();
    }
  }

  async function groupThreads(group: Group, portalState: PortalState): Promise<Thread[]> {
    const chats = new Set<string>(await portalState.groupChats(group.id));
    if (!chats.size) return [];
    const metaMap = await portalState.threadMetaMap();
    const inspected = await inspectChats(chats, portalState);
    if (inspected.size) return sortThreads([...inspected.values()]);

    const live = connected(hub);
    const [activeRows, archivedRaw] = await Promise.all([live.sessions(), live.backend("archived_sessions")]);
    const threads: Thread[] = [];
    const seen = new Set<unknown>();
    const requests = requestSessions();
    for (const row of activeRows) {
      const chat = typeof row.chat === "string" ? row.chat : "";
      if (!chats.has(chat)) continue;
      seen.add(row.id);
      const meta = metaMap.get(chat);
      const status = fallbackStatus(row as unknown as Record<string, unknown>, meta?.task_state ?? null, false);
      threads.push({
        id: row.id, chat, title: row.title, status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_NEEDS_YOU && requests.has(row.id) ? "Needs approval" : "", activity: "",
        summary: meta?.summary || cleanSnippet(row.preview || ""),
        last_active: row.started_at || 0, started_at: row.started_at || 0,
        message_count: row.message_count || 0, pinned: Boolean(row.pinned), archived: false,
        background: isBackgroundThread({ archived: false, title: row.title, parent: null, chat_id: chat }),
        prs: [], previews: [], branch: null, links: meta?.links ?? [], parent: null,
      });
    }
    for (const row of Array.isArray(archivedRaw) ? archivedRaw : []) {
      if (!isRecord(row)) continue;
      const chat = typeof row.chat_id === "string" ? row.chat_id : "";
      if (!chats.has(chat) || seen.has(row.id)) continue;
      const meta = metaMap.get(chat);
      const status = fallbackStatus(row, meta?.task_state ?? null, true);
      threads.push({
        id: row.id, chat, title: row.title || row.preview || "Untitled", status, task_state: meta?.task_state ?? null,
        reason: status === STATUS_DONE ? "Archived" : "", activity: "",
        summary: meta?.summary || cleanSnippet(row.preview || ""),
        last_active: row.started_at || 0, started_at: row.started_at || 0,
        message_count: row.message_count || 0, pinned: Boolean(row.pinned), archived: true, background: true,
        prs: [], previews: [], branch: null, links: meta?.links ?? [], parent: null,
      });
    }
    return sortThreads(threads);
  }

  const changed = () => hub.broadcast({ kind: "sessions.changed" });

  async function ensureLeadMember(group: Group, portalState: PortalState): Promise<Group> {
    const lead = group.lead_session;
    if (!lead || !hub.connected) return group;
    const chat = await refs.toChat(lead);
    if (chat) {
      if (chat !== lead) group = await portalState.updateGroup(group.id, { lead_session: chat });
      await portalState.setChatGroup(chat, group.id);
      await portalState.clearLeadSession(chat, group.id);
      if (chat !== lead) await portalState.clearLeadSession(lead, group.id);
    }
    return refs.resolveGroup(group);
  }

  const active = async (group: Group, portalState: PortalState) => (await groupThreads(group, portalState)).filter((t) => !t.archived);
  const summary = (targets: Thread[]) => targets.map((t) => ({ id: t.id, title: t.title, status: t.status }));
  const SESSIONS_LIST = "sessions must be a list of session ids";
  const selection = (body: { sessions?: string[] | null }) => (body.sessions ? new Set(body.sessions) : null);

  const groups: Handler = async () => {
    const portalState = await stateDb.portalState();
    let rows: Awaited<ReturnType<Hub["sessions"]>> = [], member = new Map<string, Group>();
    try {
      rows = await connected(hub).sessions();
      member = await portalState.chatGroups();
    } catch (error) {
      if (!(error instanceof LinkConnectionError)) throw error;
    }
    const known = refs.observe(rows);
    const groupedChats = new Set<string>(
      rows.map((row) => row.chat).filter((chat): chat is string => typeof chat === "string" && member.has(chat)),
    );
    const inspected = groupedChats.size ? await inspectChats(groupedChats, portalState) : new Map<string, Thread>();
    const metaMap = groupedChats.size ? await portalState.threadMetaMap() : new Map();
    const resolved = await refs.resolveGroups(await portalState.groups(), known);
    const out = resolved.map((group) => ({
      ...group,
      chats: [] as unknown[],
      counts: { total: 0, [STATUS_WORKING]: 0, [STATUS_NEEDS_YOU]: 0, [STATUS_WAITING]: 0, [STATUS_IDLE]: 0, [STATUS_DONE]: 0 } as Record<string, number>,
    }));
    const byId = new Map(out.map((group) => [group.id, group]));
    for (const row of rows) {
      const chat = typeof row.chat === "string" ? row.chat : "";
      const group = member.get(chat);
      if (!group) continue;
      const info = inspected.get(row.id);
      const meta = metaMap.get(chat);
      const status = info ? info.status : fallbackStatus(row as unknown as Record<string, unknown>, meta?.task_state ?? null);
      const entry = byId.get(group.id)!;
      entry.chats.push({
        session: row.id, title: row.title, status, task_state: meta?.task_state ?? null,
        summary: info ? info.summary : (meta?.summary ?? ""), is_lead: row.id === entry.lead_session,
      });
      entry.counts.total!++;
      if (typeof status === "string" && Object.hasOwn(entry.counts, status)) entry.counts[status]!++;
    }
    return json(out);
  };

  const createGroup: Handler = async (request) => {
    const portalState = await stateDb.portalState();
    const body = await readBody(request, CreateGroup, "Give the group a name");
    let group = await portalState.createGroup(body.name, body.color || null, body.goal || "", body.lead_session);
    group = await ensureLeadMember(group, portalState);
    await changed();
    return json(group);
  };

  const updateGroup: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const body = await readBody(request, UpdateGroup);
    const changes: Parameters<PortalState["updateGroup"]>[1] = { name: body.name, color: body.color || null };
    if (Object.hasOwn(body, "goal")) changes.goal = body.goal;
    if (Object.hasOwn(body, "lead_session")) changes.lead_session = body.lead_session;
    let group = await portalState.updateGroup(params.group, changes);
    if (Object.hasOwn(body, "lead_session") && group.lead_session) group = await ensureLeadMember(group, portalState);
    else group = await refs.resolveGroup(group);
    await changed();
    return json(group);
  };

  const deleteGroup: Handler = async (_request, params) => {
    const portalState = await stateDb.portalState();
    const group = await refs.resolveGroup(await portalState.deleteGroup(params.group));
    await changed();
    return json(group);
  };

  const setGroup: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const session = sessionParam(params);
    const body = await readBody(request, SetSessionGroup, "Pick a group");
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (typeof chat !== "string" || !chat) throw new BadRequestError("Only portal chats can be grouped");
    refs.remember(session, chat);
    const group = await portalState.setChatGroup(chat, body.group || null);
    await portalState.clearLeadSession(chat, group ? group.id : null);
    if (chat !== session) await portalState.clearLeadSession(session, group ? group.id : null);
    await changed();
    return json({ session, group: group ? await refs.resolveGroup(group) : null });
  };

  const setThreadMeta: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const session = sessionParam(params);
    const body = await readBody(request, ThreadMetaUpdate, "Send a JSON object");
    const live = connected(hub);
    const chat = await live.backend("chat_of", session);
    if (typeof chat !== "string" || !chat) throw new BadRequestError("Only portal chats support group thread metadata");
    const changes: Parameters<PortalState["setThreadMeta"]>[1] = {};
    for (const key of ["task_state", "summary", "links"] as const) if (Object.hasOwn(body, key)) changes[key] = body[key];
    const saved = await portalState.setThreadMeta(chat, changes);
    await changed();
    return json({ session, ...saved });
  };

  const groupOverview: Handler = async (_request, params) => {
    const portalState = await stateDb.portalState();
    const raw = await portalState.group(params.group);
    const threads = await groupThreads(raw, portalState);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const lead = group.lead_session;
    const shown = threads.map(({ chat: _chat, ...rest }) => ({ ...rest, is_lead: rest.id === lead }));
    const children = shown.filter((t) => !t.is_lead);
    return json({
      group, lead_session: lead, lead: shown.find((t) => t.is_lead) ?? null, children, now: clock(), read_only: readOnly,
      counts: summarizeCounts(threads), child_counts: summarizeCounts(children), threads: shown,
    });
  };

  const groupSpawn: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const raw = await portalState.group(params.group);
    const body = await readBody(request, GroupSpawn, "Write a prompt first");
    const text = body.text.trim();
    if (!text) throw new BadRequestError("Write a prompt first");
    const title = Array.from((body.title ?? "").trim()).slice(0, 200).join("") || null;
    const inheritGoal = body.inherit_goal !== false;
    const dryRun = Boolean(body.dry_run) || readOnly;
    const composed = inheritGoal && raw.goal ? `[Group goal: ${raw.name}]\n${raw.goal}\n\n${text}` : text;
    if (dryRun) return json({ dry_run: true, read_only: readOnly, group: await refs.resolveGroup(raw), title, composed_text: composed });
    const live = connected(hub);
    const spawn = !new URL(request.url).pathname.startsWith("/api/") || body.preset ? await portalState.spawnPick(body) : null;
    const created = await live.create(composed, [], title, null, false, false, body.from || null, spawn?.pick ?? null);
    const chat = await live.backend("chat_of", created.session);
    if (typeof chat === "string" && chat) await portalState.setChatGroup(chat, raw.id);
    await changed();
    return json({ dry_run: false, read_only: false, group: await refs.resolveGroup(raw), ...created });
  };

  const groupBroadcast: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const raw = await portalState.group(params.group);
    const input = await readJson(request);
    const parsed = GroupBroadcast.safeParse(input);
    if (!parsed.success) {
      const sessions = isRecord(input) ? input.sessions ?? null : null;
      throw new BadRequestError(sessions !== null && !Array.isArray(sessions) ? SESSIONS_LIST : "Write a follow-up message first");
    }
    const body = parsed.data;
    const text = body.text.trim();
    if (!text) throw new BadRequestError("Write a follow-up message first");
    const scope = body.scope || "active";
    const wanted = selection(body);
    const threads = await active(raw, portalState);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    let targets: Thread[];
    if (wanted !== null) targets = threads.filter((t) => wanted.has(t.id as string));
    else if (scope === STATUS_NEEDS_YOU) targets = threads.filter((t) => t.status === STATUS_NEEDS_YOU);
    else if (scope === STATUS_WORKING) targets = threads.filter((t) => t.status === STATUS_WORKING);
    else if (scope === "active") targets = threads.filter((t) => !t.background);
    else throw new BadRequestError("Pick a scope from active, needs_you, working, or pass sessions");
    const dryRun = Boolean(body.dry_run) || readOnly;
    if (dryRun) return json({ dry_run: true, read_only: readOnly, group, text, targets: summary(targets), sent: [], failed: [] });
    const live = connected(hub);
    const sender = body.from || null;
    const sent: unknown[] = [], failed: unknown[] = [];
    for (const target of targets) {
      try {
        await live.send(target.id as string, text, [], sender);
        sent.push(target.id);
      } catch (error) {
        failed.push({ id: target.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    await changed();
    return json({ dry_run: false, read_only: false, group, text, targets: summary(targets), sent, failed });
  };

  const groupArchiveIdle: Handler = async (request, params) => {
    const portalState = await stateDb.portalState();
    const raw = await portalState.group(params.group);
    const empty = (await request.clone().arrayBuffer()).byteLength === 0;
    const body = empty ? {} : await readBody(request, GroupArchiveIdle, SESSIONS_LIST);
    const wanted = selection(body);
    const threads = await active(raw, portalState);
    const group = await refs.resolveGroup(raw, refs.observe(threads));
    const targets = wanted !== null
      ? threads.filter((t) => wanted.has(t.id as string))
      : threads.filter((t) => t.id !== group.lead_session && !t.pinned && (t.status === STATUS_IDLE || t.status === STATUS_DONE));
    if (body.dry_run || readOnly) return json({ dry_run: true, read_only: readOnly, group, targets: summary(targets), archived: [] });
    const live = connected(hub);
    const archived: unknown[] = [];
    for (const target of targets) {
      await live.archive(target.id as string, true);
      archived.push(target.id);
    }
    await changed();
    return json({ dry_run: false, read_only: readOnly, group, targets: summary(targets), archived });
  };

  return { groups, createGroup, updateGroup, deleteGroup, setGroup, setThreadMeta, groupOverview, groupSpawn, groupBroadcast, groupArchiveIdle };
}

export type GroupHandlers = ReturnType<typeof groupHandlers>;

export function groupRoutes(handlers: GroupHandlers, signedIn: (request: Request) => unknown): Record<string, Handler> {
  const auth = (handler: Handler): Handler => (request, params) => {
    signedIn(request);
    return handler(request, params);
  };
  return {
    "POST /api/sessions/{session}/group": auth(handlers.setGroup),
    "GET /api/groups": auth(handlers.groups),
    "POST /api/groups": auth(handlers.createGroup),
    "GET /api/groups/{group}": auth(handlers.groupOverview),
    "GET /api/groups/{group}/overview": auth(handlers.groupOverview),
    "POST /api/groups/{group}/spawn": auth(handlers.groupSpawn),
    "POST /api/groups/{group}/broadcast": auth(handlers.groupBroadcast),
    "POST /api/groups/{group}/archive-idle": auth(handlers.groupArchiveIdle),
    "POST /api/groups/{group}": auth(handlers.updateGroup),
    "POST /api/groups/{group}/remove": auth(handlers.deleteGroup),
  };
}
