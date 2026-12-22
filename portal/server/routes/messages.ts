/** Sending messages and creating threads (`POST /api/sessions`, `POST /api/sessions/{session}/messages`). */
import { basename } from "node:path";
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { CreateChat, CreateMessage, SendMessage, endpoints } from "../contracts/chat.ts";
import { BadRequestError } from "../errors.ts";
import type { Hub, Upload } from "../hub/api.ts";
import { HttpError, MAX_BODY, json, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { SESSION_ID } from "../../../agent/src/transcript/transcript.ts";
import { guessType } from "./static.ts";

export const MAX_FILE = 25 * 1024 * 1024;
const fields = { ...CreateChat.keyof().enum, ...SendMessage.keyof().enum };
const TEXT_TYPE = "text/plain; charset=utf-8";

const tooLarge = (text: string) => new HttpError(new Response(text, { status: 413, headers: { "Content-Type": TEXT_TYPE } }));

export async function readMessageForm(request: Request): Promise<{ text: string; files: Upload[]; clientId: string | null; modelRaw: string | null; temporary: boolean }> {
  const ct = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (ct !== "multipart/form-data" && ct !== "application/x-www-form-urlencoded") {
    return { text: "", files: [], clientId: null, modelRaw: null, temporary: false };
  }
  const len = Number(request.headers.get("Content-Length") ?? 0);
  if (len > MAX_BODY) throw tooLarge(`Maximum request body size ${MAX_BODY} exceeded.`);
  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    throw new BadRequestError(error instanceof Error ? error.message : "Invalid form body");
  }
  const rawText = form.get(fields.text);
  const text = (typeof rawText === "string" ? rawText : "").replaceAll("\r\n", "\n");
  const rawId = form.get(fields.id);
  const clientId = typeof rawId === "string" ? rawId.trim() || null : null;
  const rawModel = form.get(fields.model);
  const modelRaw = typeof rawModel === "string" ? rawModel : null;
  const files: Upload[] = [];
  let totalBytes = Buffer.byteLength(text);
  for (const entry of form.getAll(endpoints["POST /api/sessions"].body.file)) {
    if (typeof entry === "string" || !entry.name) continue;
    const data = new Uint8Array(await entry.arrayBuffer());
    totalBytes += data.length;
    if (totalBytes > MAX_BODY) throw tooLarge(`Maximum request body size ${MAX_BODY} exceeded.`);
    if (data.length > MAX_FILE) throw new BadRequestError("Files must be under 25 MiB");
    files.push({
      filename: basename(entry.name),
      content_type: entry.type || guessType(entry.name) || "application/octet-stream",
      data,
    });
  }
  return { text, files, clientId, modelRaw, temporary: form.get(fields.temporary) === "true" };
}

export function readInitialModel(text: string, modelRaw: string | null) {
  let model: unknown = null;
  if (modelRaw !== null) {
    try {
      model = JSON.parse(modelRaw);
    } catch {
      throw new BadRequestError("Invalid model JSON");
    }
  }
  const parsed = CreateMessage.safeParse({ text, model: model ?? undefined });
  if (!parsed.success) throw new BadRequestError("Pick model settings");
  return parsed.data.model ?? null;
}

export type MessagesHub = Pick<Hub, "connected" | "create" | "send">;

export function messageRoutes(store: Store, origin: Origin, hub: MessagesHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const online = () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
  };

  return {
    "POST /api/sessions": async (request) => {
      signedIn(request);
      online();
      const { text, files, modelRaw, temporary } = await readMessageForm(request);
      if (!text.trim() && !files.length) throw new BadRequestError("Write something first");
      const model = readInitialModel(text, modelRaw);
      const created = await hub.create(text, files, null, null, false, false, null, model, "owner", temporary);
      return json(created);
    },
    "POST /api/sessions/{session}/messages": async (request, params) => {
      signedIn(request);
      const session = params.session!;
      if (!SESSION_ID.test(session)) throw new BadRequestError("bad session id");
      online();
      const { text, files, clientId } = await readMessageForm(request);
      const body = SendMessage.safeParse({ text, id: clientId ?? undefined });
      if (!body.success) throw new BadRequestError("Invalid message");
      const sent = await hub.send(session, body.data.text, files, null, body.data.id, "owner");
      return json(sent);
    },
  };
}
