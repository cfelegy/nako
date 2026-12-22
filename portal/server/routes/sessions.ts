/** Public chat routes: session list, paged transcripts, chat edits, and transcript-shown files. */
import type { z } from "zod";
import { AnswerRequest, ReplyVote, SessionCommand } from "../contracts/threads.ts";
import { Acknowledged, ArchiveSession, ArchivedSession, OpenSession, PinSession, RenameSession, SessionRow, SnoozeSession, SnoozedSession } from "../contracts.ts";
import { FileQuery, PageQuery, SendNow } from "../contracts/chat.ts";
import { ModelSelection } from "../contracts/models.ts";
import { realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { PortalState } from "../../../agent/src/state.ts";
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { ChatRefs } from "../chat-refs.ts";
import { BadRequestError } from "../errors.ts";
import type { Hub, ListedSession, SessionPage } from "../hub/api.ts";
import { fallbackThreadStatus, type GroupInspector, type Thread } from "../overview/overview.ts";
import { httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { shownFiles } from "../../../agent/src/transcript/media.ts";
import { SESSION_ID } from "../../../agent/src/transcript/transcript.ts";
import { fileResponse, guessType } from "./static.ts";
import { imageThumbnail } from "./image-thumbnail.ts";

export type SessionsHub = Pick<Hub, "connected" | "inboxes" | "requests" | "status" | "running"> & {
  backend?: Hub["backend"];
  sessions(): Promise<ListedSession[]>;
  archived(): Promise<unknown>;
  snoozed(): Promise<unknown>;
  openPage: Hub["openPage"];
};
export type Inspector = Pick<GroupInspector, "available" | "inspectChats" | "sessionPullLinks">;
export type SessionsOptions = { stateDb: StateDbPool; inspector?: Inspector | null; chatRefs?: ChatRefs | null; clock?: () => number };

export const SHOWN_FILES_TTL = 30;

function parseIndex(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new BadRequestError("bad transcript position");
  return Math.min(Number.MAX_SAFE_INTEGER, Number(raw));
}

export function pageBounds(request: Request) {
  const query = readQuery(request, PageQuery);
  const before = query.before === undefined ? null : parseIndex(query.before);
  const since = query.since === undefined ? null : parseIndex(query.since);
  return { before: since === null ? before : null, since: since || null };
}

// User text alone cannot authorize a path. Only accept the agent's upload markers,
// and check the file against the attachments directory again on each read, even on cache hits.
function uploadedFiles(text: unknown): string[] {
  if (typeof text !== "string" || !text.includes("[attached: ")) return [];
  const uploads: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced) continue;
    const path = /^\[attached: (\/.*\/attachments\/[a-f0-9]{8}-[^/]+)\]$/.exec(line)?.[1];
    if (path) uploads.push(path);
  }
  return uploads;
}

export class ShownFiles {
  #shown = new Map<string, Map<number, { files: Set<string>; uploads: Set<string>; until: number }>>();
  constructor(private readonly clock: () => number, private readonly uploadDir?: () => string, private readonly legacyUploads?: (id: string) => Promise<string | null>) {}

  async page<T extends FilePage>(hub: FileHub<T>, session: string, before: number | null, since: number | null) {
    const cache = this.#shown;
    const page = await hub.openPage(session, before, since);
    if (cache !== this.#shown) throw new LinkConnectionError("Chat source changed");
    const target = typeof page.moved_to === "string" ? page.moved_to : session;
    const now = this.clock();
    const from = since ?? Number(page.cursor ?? 0), to = before ?? Number(page.next ?? Infinity);
    for (const [chat, grants] of cache) {
      for (const [row, grant] of grants) {
        if (grant.until < now || (chat === target && (row === 0 || (row >= from && row < to)))) grants.delete(row);
      }
      if (!grants.size) cache.delete(chat);
    }
    const grants = cache.get(target) ?? new Map();
    for (const message of page.messages) {
      const files = shownFiles([message]);
      const uploads = message.role === "user" ? uploadedFiles(message.text) : [];
      if (!files.size && !uploads.length) continue;
      const row = Number(message.row_id ?? 0);
      const grant = grants.get(row) ?? { files: new Set<string>(), uploads: new Set<string>(), until: now + SHOWN_FILES_TTL };
      for (const path of files) grant.files.add(path);
      for (const path of uploads) grant.uploads.add(path);
      grants.set(row, grant);
    }
    if (grants.size) cache.set(target, grants);
    return page;
  }

  async has(session: string, path: string) {
    const now = this.clock();
    for (const grant of this.#shown.get(session)?.values() ?? []) {
      if (grant.until < now) continue;
      if (grant.files.has(path)) return true;
      if (grant.uploads.has(path) && this.uploadDir) {
        if (dirname(path) !== this.uploadDir() && dirname(path) !== await this.legacyUploads?.(session)) continue;
        try {
          if (realpathSync(path) === path) return true;
        } catch {
          // Deleted or inaccessible upload.
        }
      }
    }
    return false;
  }

  clear() {
    this.#shown = new Map();
  }
}

export function sessionsRoutes(store: Store, origin: Origin, hub: SessionsHub, shown: ShownFiles, { stateDb, inspector = null, chatRefs = null }: SessionsOptions): Record<string, Handler> {
  const refs = chatRefs ?? new ChatRefs({
    call: (m, ...a) => (hub.backend ? hub.backend(m, ...a) : Promise.resolve(null)),
    isConnected: () => Boolean(hub.backend && hub.connected),
  });
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  function online() {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub;
  }

  const requestSessions = () => new Set([...hub.requests.values()].map((r) => r.session).filter(Boolean));

  function fallbackStatus(id: string, explicit: unknown) {
    return fallbackThreadStatus({
      hasRequest: requestSessions().has(id),
      running: hub.running.has(id),
      hubStatus: hub.status.get(id),
      explicitState: explicit,
    });
  }

  async function inspect(chats: Set<string>, portalState: PortalState) {
    if (!chats.size || inspector === null || !inspector.available) return new Map<string, Thread>();
    try {
      return await inspector.inspectChats([...chats], { statusOnly: true, hub_status: new Map(hub.status), request_sessions: [...requestSessions()], thread_meta: await portalState.threadMetaMap() });
    } catch {
      return new Map<string, Thread>();
    }
  }

  return {
    "GET /api/sessions": async (request) => {
      signedIn(request);
      const live = online();
      const query = new URL(request.url).searchParams;
      if (query.get("archived") === "only") return json(ArchivedSession.array().parse(await live.archived()));
      if (query.get("snoozed") === "only") return json(SnoozedSession.array().parse(await live.snoozed()));
      const portalState = await stateDb.portalState();
      const rows = await live.sessions();
      const known = refs.observe(rows);
      const member = await refs.resolveChatGroups(await portalState.chatGroups(), known);
      const grouped = new Set(rows.map((row) => row.chat).filter((chat): chat is string => typeof chat === "string" && member.has(chat)));
      const inspected = grouped.size ? await inspect(grouped, portalState) : new Map<string, Thread>();
      const threadMeta = grouped.size ? await portalState.threadMetaMap() : new Map();
      const sessions = rows.map(({ chat, ...row }): z.infer<typeof SessionRow> => {
        const group = typeof chat === "string" ? member.get(chat) ?? null : null;
        const unread = row.notifications && row.message_count > Number(store.meta(`seen:${row.id}`, 0));
        if (!group) return Object.assign(row, { group, unread });
        const info = inspected.get(row.id);
        const status = info ? info.status : fallbackStatus(row.id, threadMeta.get(chat)?.task_state);
        return Object.assign(row, { group, unread, group_status: SessionRow.shape.group_status.parse(status) });
      });
      return json(SessionRow.array().parse(sessions));
    },
    "GET /api/sessions/{session}": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
      const { before, since } = pageBounds(request);
      const page = await shown.page(hub, session, before, since);
      const liveSession = page.moved_to ?? session;
      if (hub.connected && (hub.inboxes === null || hub.inboxes.has(liveSession))) {
        const listed = (await hub.sessions()).find((row) => row.id === liveSession);
        if (listed && listed.notifications) store.setMeta(`seen:${liveSession}`, listed.message_count);
      }
      const portalState = await stateDb.portalState();
      const prs = (await refs.prsForSession(portalState, liveSession)).map(({ repo, number, url }) => ({ key: `${repo}#${number}`, url }));
      try {
        if (inspector) prs.push(...await inspector.sessionPullLinks(liveSession));
      } catch {
        // Ignore inspector fallback errors so the thread still opens.
      }
      if (!prs.length) return json(page);
      const links = [...new Map(prs.map((pr) => [pr.key, pr])).values()];
      return json({ ...page, prs: OpenSession.shape.prs.parse(links) });
    },
  };
}

export type WritesHub = Pick<Hub, "connected" | "running" | "backend" | "interrupt" | "archive" | "deleteChat" | "snooze" | "pin" | "rename"> & {
  sessionModel(session: string): Promise<unknown>;
  setSessionModel(session: string, body: unknown): Promise<unknown>;
  processes(session: string): Promise<unknown>;
  processLog(session: string, procId: string, lines: number): Promise<unknown>;
  command(session: string, text: string): Promise<unknown>;
  answer(requestId: string, result: unknown): Promise<unknown>;
};

const PROCESS_ID = /^proc_[0-9a-f]{1,32}$/;
const TITLE_MAX = 200;

export async function readTitle(request: Request) {
  const body = await readBody(request, RenameSession, "Invalid session update");
  const title = Array.from(body.title.trim()).slice(0, TITLE_MAX).join("");
  if (!title) throw new BadRequestError("Give it a title");
  return title;
}

export function sessionWriteRoutes(store: Store, origin: Origin, hub: WritesHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  function target(params: Record<string, string>) {
    const session = params.session!;
    if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
    if (!hub.connected) throw new LinkConnectionError("offline");
    return session;
  }

  async function sessionModel(session: string) {
    try {
      return await hub.sessionModel(session);
    } catch (error) {
      if (error instanceof BadRequestError) throw httpError(404);
      throw error;
    }
  }

  function votes(method: string, ...args: unknown[]) {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub.backend(method as never, ...args);
  }

  return {
    "GET /api/sessions/{session}/model": async (request, params) => {
      signedIn(request);
      return json(await sessionModel(target(params)));
    },
    "POST /api/sessions/{session}/model": async (request, params) => {
      signedIn(request);
      const session = target(params);
      await sessionModel(session);
      if (hub.running.has(session)) throw httpError(409, "Wait for this turn to finish");
      return json(await hub.setSessionModel(session, await readBody(request, ModelSelection)));
    },
    "GET /api/sessions/{session}/processes": async (request, params) => {
      signedIn(request);
      return json(await hub.processes(target(params)));
    },
    "GET /api/sessions/{session}/processes/{process}/log": async (request, params) => {
      signedIn(request);
      const session = target(params);
      if (!PROCESS_ID.test(params.process!)) throw new BadRequestError("bad process id");
      const log = await hub.processLog(session, params.process!, 200);
      if (log === null || log === undefined) throw httpError(404);
      return json(log);
    },
    "POST /api/sessions/{session}/command": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const { text } = await readBody(request, SessionCommand, "Write a command");
      return json(await hub.command(session, text));
    },
    "POST /api/sessions/{session}/send-now": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const { id, timestamp } = await readBody(request, SendNow, "Invalid queued message");
      if (await hub.backend("send_now", session, id, timestamp) !== true) {
        throw httpError(409, "Can't send now. Check the queue and any pending approvals.");
      }
      return json({ ok: true });
    },
    "POST /api/sessions/{session}/stop": async (request, params) => {
      signedIn(request);
      return json(Acknowledged.parse(await hub.interrupt(target(params), "owner")));
    },
    "POST /api/sessions/{session}/archive": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const { archived } = await readBody(request, ArchiveSession, "Invalid session update");
      return json(Acknowledged.parse(await hub.archive(session, archived)));
    },
    "POST /api/sessions/{session}/delete": async (request, params) => {
      signedIn(request);
      return json(Acknowledged.parse(await hub.deleteChat(target(params))));
    },
    "POST /api/sessions/{session}/snooze": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const { until } = await readBody(request, SnoozeSession, "Invalid session update");
      return json(Acknowledged.parse(await hub.snooze(session, until)));
    },
    "POST /api/sessions/{session}/pin": async (request, params) => {
      signedIn(request);
      const session = target(params);
      const { pinned } = await readBody(request, PinSession, "Invalid session update");
      await hub.pin(session, pinned);
      return json(Acknowledged.parse({ ok: true }));
    },
    "POST /api/sessions/{session}/title": async (request, params) => {
      signedIn(request);
      const session = target(params);
      return json(Acknowledged.parse(await hub.rename(session, await readTitle(request))));
    },
    "GET /api/sessions/{session}/votes": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
      return json(await votes("chat_votes", session));
    },
    "POST /api/sessions/{session}/votes": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
      const { row_id: row, vote } = await readBody(request, ReplyVote, "Give a reply and a vote");
      if (vote !== 1 && vote !== -1 && vote !== 0) throw new BadRequestError("Give a reply and a vote");
      await votes("set_vote", session, row, vote);
      return json({ ok: true });
    },
    "POST /api/requests/{request}": async (request, params) => {
      signedIn(request);
      const { result } = await readBody(request, AnswerRequest, "Answer the request first");
      if (!hub.connected) throw new LinkConnectionError("offline");
      return json(await hub.answer(params.request!, result));
    },
  };
}

const MAX_PREVIEW_SIZE = 25 * 1024 * 1024;
const SHOWN_FILE_CACHE = "private, max-age=86400";

export function windowsName(raw: string) {
  const norm = raw.replaceAll("/", "\\");
  let tail = norm;
  if (norm.startsWith("\\\\")) {
    const start = norm.slice(0, 8).toUpperCase() === "\\\\?\\UNC\\" ? 8 : 2;
    const index = norm.indexOf("\\", start);
    const index2 = index < 0 ? -1 : norm.indexOf("\\", index + 1);
    if (index2 < 0) return "";
    tail = norm.slice(index2 + 1);
  } else if (norm.startsWith("\\")) tail = norm.slice(1);
  else if (norm[1] === ":") tail = norm.slice(norm[2] === "\\" ? 3 : 2);
  const parts = tail.split("\\").filter((part) => part !== "" && part !== ".");
  return parts.at(-1) ?? "";
}

export function expandedPath(raw: string) {
  const home = process.env.HOME ?? "";
  const text = raw.startsWith("~/") ? home.replace(/\/+$/, "") + raw.slice(1) : raw;
  const root = /^\/\/(?!\/)/.test(text) ? "//" : text.startsWith("/") ? "/" : "";
  const parts = text.split("/").filter((part) => part !== "" && part !== ".");
  return root + parts.join("/") || ".";
}

const quoteAll = (name: string) =>
  Array.from(Buffer.from(name, "utf8"), (byte) =>
    /[A-Za-z0-9_.\-~]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");

const HTML_THUMBNAIL_CSP = "sandbox allow-scripts; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

export function shownFileResponse(request: Request, path: string, raw: string, download: boolean, thumbnail: boolean) {
  const name = windowsName(raw);
  const kind = guessType(name) ?? "application/octet-stream";
  if (thumbnail && /^image\/(png|jpeg|webp|bmp)$/.test(kind)) return imageThumbnail(request, path, MAX_PREVIEW_SIZE);
  if (thumbnail && kind.startsWith("audio/")) return audioThumbnail(path);
  if (thumbnail && kind !== "text/html") return videoThumbnail(path);
  if (thumbnail && statSync(path).size > 8 * 1024 * 1024) throw httpError(404);
  const inline = /^(image|audio|video)\//.test(kind) || kind === "application/pdf" || kind === "text/html";
  const disposition = inline && !download ? "inline" : "attachment";
  const plain = Array.from(name, (c) => (c.codePointAt(0)! >= 32 && c.codePointAt(0)! < 127 && c !== '"' && c !== "\\" ? c : "_")).join("");
  return fileResponse(request, path, {
    "Content-Type": kind === "text/html" ? "text/html; charset=utf-8" : kind,
    "Content-Disposition": `${disposition}; filename="${plain}"; filename*=UTF-8''${quoteAll(name)}`,
    "Cache-Control": kind === "video/mp4" || kind === "video/quicktime" ? "private, no-store" : SHOWN_FILE_CACHE,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": thumbnail ? HTML_THUMBNAIL_CSP : kind === "text/html" && !download ? "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'" : "sandbox",
  }, download);
}

async function audioThumbnail(path: string) {
  try {
    // Take the magnitude before downsampling so high notes don't disappear.
    // Bound the output and skip incomplete previews rather than misaligning seeks.
    const limit = 1024 * 1024;
    const process = Bun.spawn([
      "ffmpeg", "-nostdin", "-protocol_whitelist", "fd", "-format_whitelist", "mp3,wav,mov,flac,aac,ogg,aiff",
      "-threads", "1", "-i", "fd:", "-map", "0:a:0", "-filter_threads", "1",
      "-af", "aeval=abs(val(ch)):c=same,aformat=channel_layouts=mono,aresample=100",
      "-fs", String(limit), "-f", "s16le", "pipe:1",
    ], { stdin: Bun.file(path), stdout: "pipe", stderr: "ignore", timeout: 5000, killSignal: "SIGKILL" });
    const data = await new Response(process.stdout).arrayBuffer();
    if (await process.exited === 0 && data.byteLength && data.byteLength < limit) {
      const samples = new Int16Array(data);
      const levels = new Float32Array(256);
      for (let i = 0; i < levels.length; i++) {
        const start = Math.floor(i * samples.length / levels.length);
        const end = Math.max(start + 1, Math.floor((i + 1) * samples.length / levels.length));
        let energy = 0;
        for (let j = start; j < end; j++) energy += samples[j] ** 2;
        levels[i] = Math.sqrt(energy / (end - start));
      }
      const peak = Math.max(1, ...levels);
      const bars = Uint8Array.from(levels, level => Math.round(255 * level / peak));
      return new Response(bars, { headers: {
        "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      } });
    }
  } catch {
    // Without ffmpeg the client uses a regular seek bar.
  }
  throw httpError(404);
}

async function videoThumbnail(path: string) {
  const kind = guessType(path);
  if (kind !== "video/mp4" && kind !== "video/quicktime") throw httpError(404);
  try {
    // A seekable descriptor handles clips with a trailing index without letting
    // the demuxer open other files or network URLs referenced by the movie.
    const process = Bun.spawn([
      "ffmpeg", "-nostdin", "-protocol_whitelist", "fd", "-f", "mov", "-threads", "1",
      "-max_pixels", "33554432", "-i", "fd:", "-map", "0:v:0", "-frames:v", "1",
      "-vf", "scale=440:300:force_original_aspect_ratio=decrease", "-threads", "1", "-f", "mjpeg", "pipe:1",
    ], { stdin: Bun.file(path), stdout: "pipe", stderr: "ignore", timeout: 5000, killSignal: "SIGKILL" });
    const jpeg = await new Response(process.stdout).bytes();
    if (await process.exited === 0 && jpeg.length) {
      return new Response(jpeg, { headers: {
        "Content-Type": "image/jpeg", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      } });
    }
  } catch {
    // ffmpeg is optional. The original video remains playable and downloadable.
  }
  throw httpError(404);
}

export function readable(path: string, download: boolean) {
  try {
    const st = statSync(path);
    return st.isFile() && (download || st.size <= MAX_PREVIEW_SIZE);
  } catch {
    return false;
  }
}

type FilePage = Pick<SessionPage, "cursor" | "next" | "moved_to"> & { messages: Record<string, unknown>[] };
export type FileHub<T extends FilePage = FilePage> = {
  connected: boolean;
  openPage(session: string, before: number | null, since: number | null): Promise<T>;
};

export function fileRoutes(store: Store, origin: Origin, hub: FileHub, shown: ShownFiles): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  return {
    "GET /api/file": async (request) => {
      requireLogin(store, request, cookie);
      const query = readQuery(request, FileQuery, () => httpError(404));
      const { session, path: raw } = query;
      if (!SESSION_ID.test(session)) throw httpError(404);
      if (!hub.connected) throw new LinkConnectionError("offline");
      if (!raw.startsWith("/") && !raw.startsWith("~/")) throw httpError(404);
      const path = expandedPath(raw);
      const row = query.row ?? null;
      const before = row === null ? null : Math.min(Number.MAX_SAFE_INTEGER, parseIndex(row) + 1);
      if (!await shown.has(session, raw)) {
        await shown.page(hub, session, before, null);
        if (!await shown.has(session, raw)) throw httpError(404);
      }
      const download = query.download === "1";
      if (!readable(path, download)) throw httpError(404);
      return shownFileResponse(request, path, raw, download, !download && query.thumbnail === "1");
    },
  };
}
