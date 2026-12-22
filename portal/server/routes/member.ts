/** Dedicated member handlers. Never expand linked resources. */
import { constants } from "node:fs";
import { open, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import { MEMBER_COMMAND, TEAM_SKILL } from "../../protocol/rpc.ts";
import { GOOGLE_CHAT } from "../../../agent/src/db/work.ts";
import { googleGrant } from "../../../agent/src/providers/work.ts";
import { TEAM_EXPORT } from "../../../agent/src/transcript/media.ts";
import { progressView } from "../../../agent/src/transcript/transcript.ts";
import { ArchivedSession, ArchiveSession, Delivery, OpenSession, PinSession, SessionRow } from "../contracts.ts";
import { FileQuery } from "../contracts/chat.ts";
import { DefaultModel, ModelOptionsQuery, ModelSelection, SessionModel } from "../contracts/models.ts";
import { UsageData, UsageQuery } from "../contracts/operations.ts";
import { BadRequestError } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { memberProviderRoutes } from "./providers.ts";
import { MAX_FILE, readInitialModel, readMessageForm } from "./messages.ts";
import { expandedPath, pageBounds, readable, readTitle, shownFileResponse } from "./sessions.ts";
import { memberChat } from "./users.ts";

async function readExport(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 8 * 1024 ** 2) return null;
    if (await readlink(`/proc/self/fd/${file.fd}`) !== path) return null;
    const data = Buffer.alloc(stat.size);
    return (await file.read(data)).bytesRead === stat.size ? data : null;
  } finally {
    await file.close();
  }
}

export function memberRoutes(store: Store, origin: Origin, hub: Hub, stateDb: StateDbPool, activeHome: () => string): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const accountOf = (request: Request) => store.account(requireLogin(store, request, cookie)).account_id;

  async function model(request: Request, session?: string, refresh = false) {
    const update = request.method === "POST" && !refresh;
    const current = update
      ? await hub.backend("member_set_model", accountOf(request), session, await readBody(request, ModelSelection))
      : await hub.backend("member_model", accountOf(request), session, refresh);
    if (update && session) await hub.broadcast({ kind: "model.changed", session });
    const schema = session ? SessionModel : DefaultModel;
    return json(schema.parse(current));
  }

  async function privateGoogleChat(account: string, session: string | null) {
    if (session === null) return false;
    const row = await (await stateDb.sessions()).getSession(session);
    if (!memberChat(row, account)) throw httpError(404);
    return !!row?.chat_id?.startsWith(GOOGLE_CHAT);
  }

  async function send(request: Request, session: string | null) {
    const { text, clientId, modelRaw, files } = await readMessageForm(request);
    const account = accountOf(request);
    const body = text.trim();
    if (!body && !files.length) throw new BadRequestError("Write something first");
    const skill = TEAM_SKILL.test(body);
    const privateGoogle = await privateGoogleChat(account, session);
    if (privateGoogle && (files.length || skill)) throw httpError(403, "Send text only");
    if ((session && modelRaw !== null) || (MEMBER_COMMAND.test(body) && !skill)) throw httpError(403, "Send text only");
    if ((files.length || skill) && await hub.backend("member_team_workspace", account).catch(() => false) !== true) throw httpError(403, "Send text only");
    if (files.length > 10 || files.reduce((sum, file) => sum + file.data.length, 0) > MAX_FILE) throw new BadRequestError("Send up to 10 files totaling 25 MiB");
    const sent = await hub.memberSend(account, session, text, clientId, readInitialModel(text, modelRaw), files, privateGoogle);
    return json(session ? Delivery.parse(sent) : sent);
  }

  async function edit(request: Request, session: string, key: "archive" | "pin" | "title", value: string | boolean) {
    const id = await hub.backend("member_edit", accountOf(request), session, key, value);
    if (typeof id !== "string") throw httpError(404);
    if (key === "title") hub.titles.set(id, String(value));
    if (key === "archive" && value) hub.unread.delete(id);
    await hub.broadcast({ kind: "sessions.changed" });
    return json({ ok: true });
  }

  return {
    ...memberProviderRoutes(hub, accountOf),
    "GET /api/file": async request => {
      const { session, path, row, download, thumbnail } = readQuery(request, FileQuery, () => httpError(403));
      const match = TEAM_EXPORT.exec(path);
      if (row !== undefined && (!/^[1-9]\d*$/.test(row) || !Number.isSafeInteger(Number(row)))) throw httpError(403);
      if (match && (session !== match[1] || download !== "1" || thumbnail !== undefined)) throw httpError(403);
      if (!match && !path.startsWith("/") && !path.startsWith("~/")) throw httpError(403);
      const account = accountOf(request);
      const home = activeHome();
      const db = await stateDb.sessions();
      const chat = await db.getSession(session);
      if (!chat || !memberChat(chat, account) || chat.archived || chat.ended_at !== null) throw httpError(404);
      if (!await db.hasExport(session, path, row === undefined ? undefined : Number(row))) throw httpError(404);
      if (await hub.backend("member_team_workspace", account).catch(() => false) !== true || activeHome() !== home || accountOf(request) !== account) throw httpError(403);
      if (match) {
        const data = await readExport(resolve(home, `.${path}`)).catch(() => null);
        if (!data) throw httpError(404);
        return new Response(request.method === "HEAD" ? null : data, { headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.length),
          "Content-Disposition": `attachment; filename="${match[3]}"`,
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "Cache-Control": "private, no-store",
        } });
      }
      const resolved = expandedPath(path);
      const asDownload = download === "1";
      if (!readable(resolved, asDownload)) throw httpError(404);
      return shownFileResponse(request, resolved, path, asDownload, !asDownload && thumbnail === "1");
    },
    "GET /api/usage": async request => {
      const { provider } = readQuery(request, UsageQuery);
      const providers = await hub.backend("member_usage", accountOf(request), provider);
      return json(UsageData.parse({ providers }));
    },
    "GET /api/model": request => model(request),
    "POST /api/model": request => model(request),
    "POST /api/model/refresh": request => model(request, undefined, true),
    "GET /api/model/options": async request => {
      const { provider, model: name } = readQuery(request, ModelOptionsQuery);
      if (!provider || !name) throw httpError(400, "Pick a provider and model");
      return json(await hub.backend("member_model_options", accountOf(request), provider, name));
    },
    "POST /api/sessions/{session}/model": (request, { session }) => model(request, session),
    "GET /api/sessions/{session}/model": (request, { session }) => model(request, session),
    "GET /api/sessions": async request => {
      const accountId = accountOf(request);
      const query = new URL(request.url).searchParams;
      if (query.get("archived") === "only") return json(ArchivedSession.array().parse(await hub.archived(accountId)));
      if (query.get("snoozed") === "only") return json([]);
      const rows = await hub.sessions(accountId);
      return json(SessionRow.array().parse(rows.map(row => ({ ...row, group: null, unread: false }))));
    },
    "GET /api/sessions/{session}": async (request, { session }) => {
      const accountId = accountOf(request);
      const db = await stateDb.sessions();
      const row = await db.getSession(session!);
      if (!row || !memberChat(row, accountId)) throw httpError(404);
      const { before, since } = pageBounds(request);
      const page = await db.threadPage(row, before, since);
      if (row.chat_id?.startsWith(GOOGLE_CHAT)) {
        page.source = await googleGrant(activeHome(), db, accountId, row.chat_id) ? "google-private-active" : "google-private";
      }
      const id = page.moved_to ?? row.id;
      const running = hub.running.has(id);
      const progress = hub.progress.get(id);
      return json(OpenSession.parse({
        ...page, session: id, start: 0, requests: [], gateway: hub.connected, running,
        status: hub.status.get(id) ?? null, queued: hub.queued.get(id) ?? [],
        live: running && progress ? progressView(progress) : undefined,
      }));
    },
    "POST /api/sessions": request => send(request, null),
    "POST /api/sessions/{session}/messages": (request, { session }) => send(request, session!),
    "POST /api/sessions/{session}/stop": async (request, { session }) => {
      await hub.backend("member_inbound", accountOf(request), session, "/stop");
      return json({ ok: true });
    },
    "POST /api/sessions/{session}/archive": async (request, { session }) =>
      edit(request, session!, "archive", (await readBody(request, ArchiveSession)).archived),
    "POST /api/sessions/{session}/delete": async (request, { session }) => {
      await hub.forget(await hub.backend("member_delete_chat", accountOf(request), session));
      return json({ ok: true });
    },
    "POST /api/sessions/{session}/pin": async (request, { session }) =>
      edit(request, session!, "pin", (await readBody(request, PinSession)).pinned),
    "POST /api/sessions/{session}/title": async (request, { session }) =>
      edit(request, session!, "title", await readTitle(request)),
  };
}
