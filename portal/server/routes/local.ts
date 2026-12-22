/** Loopback API (port+1): agent gateway link, thread spawning/steering, group tools, and presets. */
import { z } from "zod";
import { LinkConnectionError, ValueError } from "../../protocol/portal-peer.ts";
import { ChatRefs, chatRefsForHub } from "../chat-refs.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import type { LocationTracker } from "../location.ts";
import { parsePrRef } from "../pr-ref.ts";
import { HttpError, compile, find, json, jsonObject as object, readBody, readJson, serverError, unquotePath, unrouted, type Handler } from "../reply.ts";
import type { transcriptionQueue } from "./voice.ts";
import type { Store } from "../store/store.ts";
import type { StateDbPool } from "../state-db.ts";
import { ringFrom, type WakeAlarm } from "../wake.ts";
import { connected, sessionParam, type GroupHandlers } from "./groups.ts";

const TOOL_RESULT_CHARS = 600;

export type LocalDeps = { stateDb: StateDbPool; hub: Hub; groups: GroupHandlers; chatRefs?: ChatRefs; gateway?: Handler; transcribe?: ReturnType<typeof transcriptionQueue>; location?: LocationTracker; wake?: WakeAlarm; accounts?: Store["accounts"] };

const Spawn = z.strictObject({
  text: z.string(), preset: z.string(), title: z.string().nullish(), cwd: z.string().nullish(),
  yolo: z.boolean().optional(), archived: z.boolean().optional(), from: z.string().nullish(),
});

async function brief(request: Request) {
  const body = object(await readJson(request));
  const text = typeof body.text === "string" ? body.text : body.text ? String(body.text) : "";
  if (!text.trim()) throw new BadRequestError("Write something first");
  return { body, text };
}

function bounded(raw: string | null, fallback: number, low: number, high: number) {
  const parsed = raw ? Number(raw) : fallback;
  if (!Number.isInteger(parsed)) throw new BadRequestError("Invalid integer query parameter");
  return Math.max(low, Math.min(parsed, high));
}

function cut(value: unknown, n: number) {
  if (typeof value === "string") return Array.from(value).slice(0, n).join("");
  if (Array.isArray(value)) return value.slice(0, n);
  return "";
}

function sessionRoutes({ stateDb, hub, groups, chatRefs, location }: LocalDeps): Record<string, Handler> {
  const refs = chatRefs ?? chatRefsForHub(hub);
  return {
    "GET /presets": async () => json((await (await stateDb.portalState()).modelPicks()).presets),
    "POST /presets": async (request) => {
      const portalState = await stateDb.portalState();
      const body = object(await readJson(request));
      const action = body.action;
      let value: Record<string, unknown>;
      if (action === "create") value = { id: portalState.newPresetId(), name: body.name, pick: body.pick };
      else if (action === "edit" || action === "remove") {
        const preset = await portalState.findPreset(body.preset);
        if (action === "remove") return json((await portalState.removeModelPreset(preset.id)).presets);
        value = { ...preset };
        if (Object.hasOwn(body, "pick") && isRecord(body.pick)) value.pick = { ...preset.pick, ...body.pick };
      } else {
        throw new BadRequestError("Choose create, edit or remove");
      }
      for (const key of ["name", "icon", "instructions"]) if (Object.hasOwn(body, key)) value[key] = body[key];
      return json((await portalState.putModelPreset(value)).presets);
    },
    "POST /sessions": async (request) => {
      const portalState = await stateDb.portalState();
      const body = await readBody(request, Spawn);
      if (!body.text.trim()) throw new BadRequestError("Write something first");
      const live = connected(hub);
      const { pick } = await portalState.spawnPick(body);
      return json(await live.create(
        body.text, [], body.title || null, body.cwd || null, body.yolo, body.archived, body.from || null, pick,
      ));
    },
    "GET /sessions/{session}": async (request, params) => {
      const session = sessionParam(params);
      const query = new URL(request.url).searchParams;
      const last = bounded(query.get("last"), 4, 1, 50);
      const tools = bounded(query.get("tools"), 0, 0, 50);
      const opened = await hub.threadStatus(session, last, tools);
      const rows = Array.isArray(opened.messages) ? opened.messages : [];
      const said = rows.flatMap((m, i) => ((m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim() ? [i] : []));
      const window = said.slice(-last);
      const calls = tools ? rows.slice(window.length ? window[0] : 0).filter((m) => m.role === "tool").slice(-tools) : [];
      const read: Record<string, unknown> = {
        session: params.session,
        title: opened.title ?? null,
        running: Boolean(opened.running),
        status: opened.status ?? null,
        requests: opened.requests ?? [],
        gateway: Object.hasOwn(opened, "gateway") ? opened.gateway : true,
        last_active: opened.last_active ?? null,
        messages: window.map((i) => ({ role: rows[i]!.role, text: rows[i]!.text })),
      };
      if (tools) read.tools = calls.map((m) => ({ name: m.name ?? null, context: m.context || "", result: cut(m.result, TOOL_RESULT_CHARS) }));
      return json(read);
    },
    "POST /sessions/{session}/messages": async (request, params) => {
      const { body, text } = await brief(request);
      const session = sessionParam(params);
      return json(await connected(hub).send(session, text, [], body.from || null));
    },
    "POST /sessions/{session}/stop": async (_request, params) => {
      const session = sessionParam(params);
      return json(await connected(hub).interrupt(session));
    },
    "POST /sessions/{session}/handoff": async (_request, params) => {
      const live = connected(hub);
      return json(await live.adopt(sessionParam(params)));
    },
    "POST /sessions/{session}/group": groups.setGroup,
    "POST /sessions/{session}/meta": groups.setThreadMeta,
    "GET /sessions/{session}/prs": async (_request, params) => json(await refs.prsForSession(await stateDb.portalState(), sessionParam(params))),
    "POST /sessions/{session}/prs": async (request, params) => {
      const portalState = await stateDb.portalState();
      const session = sessionParam(params);
      const raw = await readJson(request);
      const [repo, number, url] = parsePrRef(raw);
      const body = object(raw);
      const clean = (key: string, fallback = "") => (typeof body[key] === "string" ? body[key] : fallback).trim();
      const chat = await refs.toChat(session);
      const attached = await portalState.attachSessionPr(chat ?? session, {
        repo, number, url, title: clean("title"), branch: clean("branch"), base: clean("base"), state: clean("state", "open").toLowerCase(),
      });
      await hub.broadcast({ kind: "prs.changed" });
      const live = chat ? ((await refs.toSession(chat)) ?? session) : session;
      return json(attached.session === live ? attached : { ...attached, session: live });
    },
    "DELETE /sessions/{session}/prs/{owner}/{repo}/{number}": async (_request, params) => {
      const portalState = await stateDb.portalState();
      const session = sessionParam(params);
      const [repo, number] = parsePrRef({ repo: `${params.owner}/${params.repo}`, number: params.number });
      const chat = await refs.toChat(session);
      const removedChat = chat ? await portalState.detachSessionPr(chat, repo, number) : false;
      const removedLegacy = !chat || chat !== session ? await portalState.detachSessionPr(session, repo, number) : false;
      const removed = removedChat || removedLegacy;
      if (removed) await hub.broadcast({ kind: "prs.changed" });
      return json({ removed, session, pr: `${repo}#${number}` });
    },
    "GET /groups": groups.groups,
    "POST /groups": groups.createGroup,
    "GET /groups/{group}": groups.groupOverview,
    "GET /groups/{group}/overview": groups.groupOverview,
    "POST /groups/{group}/spawn": groups.groupSpawn,
    "POST /groups/{group}/broadcast": groups.groupBroadcast,
    "POST /groups/{group}/archive-idle": groups.groupArchiveIdle,
    "POST /groups/{group}": groups.updateGroup,
    "POST /groups/{group}/remove": groups.deleteGroup,
    "GET /location": async (request) => {
      if (!location) return json({ location: null, age_seconds: null, refreshed: false });
      const query = new URL(request.url).searchParams;
      const wantRefresh = query.get("refresh") !== "0" && query.get("refresh") !== "false";
      if (!wantRefresh) return json({ ...location.read(), refreshed: false });
      const timeoutMs = query.has("timeout_ms") ? bounded(query.get("timeout_ms"), 4000, 100, 10000) : undefined;
      return json(await location.refresh(timeoutMs));
    },
  };
}

export function localApp(token: string, deps: LocalDeps) {
  const routes = sessionRoutes(deps);
  const { accounts } = deps;
  if (accounts) routes["GET /team-members"] = () => json(accounts()
    .filter(user => user.status === "active" && user.role !== "owner")
    .map(({ account_id, name, role }) => ({ account_id, name, role })));
  if (deps.gateway) routes["GET /gateway"] = deps.gateway;
  const { transcribe } = deps;
  if (transcribe) routes["POST /dictation/transcribe"] = async request => {
    const { wav } = await readBody(request, z.object({ wav: z.string().max(1_000_000).base64() }));
    return json(await transcribe(Buffer.from(wav, "base64"), () => request.signal.throwIfAborted()));
  };
  const { wake } = deps;
  if (wake) {
    routes["GET /wake"] = () => json(wake.status());
    routes["POST /wake"] = async (request) => json(await wake.answered(ringFrom(wake, await readJson(request)).id));
  }
  const table = compile(routes);
  const expected = `Bearer ${token}`;
  return async (request: Request) => {
    if ((request.headers.get("Authorization") ?? "") !== expected) return json({ error: "bad token" }, 401);
    const safePath = unquotePath(new URL(request.url).pathname, true);
    const route = find(table, request.method, safePath);
    if (!route) {
      const answer = unrouted(table, safePath);
      if (request.method === "HEAD") answer.headers.set("Date", new Date().toUTCString());
      return answer;
    }
    try {
      return await route.handler(request, route.params);
    } catch (error) {
      if (error instanceof HttpError) return error.response;
      if (error instanceof BadRequestError || error instanceof ValueError) return json({ error: error.message }, 400);
      if (error instanceof LinkConnectionError) return json({ error: "Nako is offline right now" }, 503);
      return serverError(request);
    }
  };
}
