import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { publishTeamFiles } from "../../../../agent/src/tools/team-workspace.ts";
import { EXTS, mediaPaths } from "../../../../agent/src/transcript/media.ts";
import { storedToolCalls } from "../../../../agent/src/db/tool-calls.ts";
import { parseJsonObject } from "../../../../agent/src/providers/http.ts";
import { assertTrustedOrigin } from "../task-origin.ts";
import { isOwnerChat } from "./policy.ts";
import type { TurnRequest } from "../runtime.ts";
import type { Origin } from "./request-source.ts";

const inputs = z.array(z.object({ name: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,119}$/), data: z.base64() })).max(10);

// Never resolve an attachment hint from chat text. Inputs came from the verified upload.
export async function workerInputs(store: SessionStore, home: string, session: string, origin: Origin, raw?: string) {
  const row = await store.db.selectFrom("messages").select("prompt_images").where("session_id", "=", session)
    .where("id", "=", origin.message).where("role", "=", "user").where("sender_type", "=", "user").where("sender_id", "=", origin.user).executeTakeFirstOrThrow();
  const paths: string[] = [];
  if (raw) {
    const root = join(home, "attachments");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const { name, data } of inputs.parse(JSON.parse(raw))) {
      const path = join(root, `${randomUUID()}-${name}`);
      writeFileSync(path, Buffer.from(data, "base64"), { flag: "wx", mode: 0o600 });
      paths.push(path);
    }
  }
  return { promptImages: row.prompt_images ?? "[]", paths };
}

// Only explicit bytes, never host paths. Keep them outside the model prompt and the public response.
const attachments = z.array(z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/),
  data: z.string().min(1).max(350_000).describe("UTF-8 file contents. For binary files return a shareable link instead."),
})).max(5);
export const handback = z.strictObject({ message: z.string().trim().min(1).max(12_000), files: attachments.optional() });
export function resultFiles(raw: string | null) {
  if (!raw) return [];
  return (handback.parse(JSON.parse(raw)).files ?? []).map(file => ({
    filename: file.name, bytes: Buffer.from(file.data),
  }));
}

export function memberFiles(request: TurnRequest, raw: string, text: string) {
  const files = new Map<string, Buffer<ArrayBuffer>>();
  for (const { filename, bytes } of resultFiles(raw)) {
    const path = `/team-exports/${request.session.id}/${randomUUID()}/${filename}`;
    files.set(path, bytes);
    text += `\nMEDIA:${path}`;
  }
  publishTeamFiles(request, files, text);
  return text;
}

export const requesterMessage = z.strictObject({
  message: z.string().trim().min(1).max(1800),
  files: z.array(z.string().min(1).max(1024)).max(5).optional(),
});
const direct = z.object({ message: z.string(), files: z.array(z.object({ path: z.string(), sha256: z.string() })) });

async function privateOwnerChat(store: SessionStore, id: string) {
  const session = await store.getSession(id);
  if (!session || session.hidden || (session.source !== "portal" && !(session.source === "slack" && session.chat_type === "dm"))) return false;
  try { await assertTrustedOrigin(store, id); return true; } catch { return false; }
}

const upload = z.object({ name: z.literal("send_message"), arguments: z.object({ target: z.string(), media_files: z.array(z.string()) }) });
const receipt = z.object({ ok: z.literal(true), platform: z.literal("slack"), chat_id: z.string(), ts: z.array(z.string()) });

// A post to somebody else's DM needs both sides of the receipt: the connector's
// upload and the successful send from a trusted owner chat, for the same file.
async function ownerUpload(store: SessionStore, path: string, channel: string, ts: string, at: number, before: number) {
  const results = await store.db.selectFrom("messages").select(["session_id", "id", "tool_call_id", "tool_name", "content"])
    .where("role", "=", "tool").where("tool_name", "in", ["send_message", "tool_call"]).where("finish_reason", "is", null)
    .where("timestamp", ">=", at).where("timestamp", "<", before).where("content", "like", `%${ts}%`).limit(20).execute();
  for (const row of results) {
    if (!row.tool_call_id || !row.content) continue;
    const raw = await store.toolCallBefore(row.session_id, Number(row.id), row.tool_call_id);
    const call = storedToolCalls(raw).findLast(c => c.id === row.tool_call_id);
    if (!call || call.name !== row.tool_name) continue;
    const result = parseJsonObject(row.content);
    const calls = call.name === "tool_call" ? call.arguments.calls : [call];
    const outputs = call.name === "tool_call" ? result.results : [result];
    if (!Array.isArray(calls) || !Array.isArray(outputs)) continue;
    for (const [i, entry] of calls.entries()) {
      const sent = upload.safeParse(entry), ack = receipt.safeParse(outputs[i]);
      if (!sent.success || !ack.success || ack.data.chat_id !== channel || !ack.data.ts.includes(ts)) continue;
      if (sent.data.arguments.target === `slack:${channel}` && sent.data.arguments.media_files.includes(path) &&
          await privateOwnerChat(store, row.session_id)) return true;
    }
  }
  return false;
}

// Return the time of the grant. A path supplied by a requester isn't one.
async function ownerFile(store: SessionStore, text: string, path: string, before: number) {
  if (text.split(/[\s`"']+/).includes(path) || text.includes(`"${path}"`) || text.includes(`\`${path}\``)) return before;
  // send_message uploads are recorded by the connector, not in the final assistant text.
  const sent = await store.db.selectFrom("platform_events").select(["channel", "text", "message_id", "at"])
    .where("profile", "=", "default").where("platform", "=", "slack").where("kind", "=", "sent").where("backfilled", "=", 0)
    .where("channel", "like", "D%").where("at", "<", before).where("text", "like", `%${path}%`).orderBy("at", "desc").limit(20).execute();
  let grant = 0;
  for (const { channel, text: message, message_id, at } of sent) {
    if (!message_id || !/^D[A-Z0-9]+$/.test(channel) || !mediaPaths(message).includes(path)) continue;
    const owner = await store.db.selectFrom("sessions").select("id").where("source", "=", "slack").where("account_id", "=", "default")
      .where("chat_type", "=", "dm").where("chat_id", "like", `${channel}:owner:%`).where("hidden", "=", 0).executeTakeFirst();
    const session = owner && await store.getSession(owner.id);
    if ((session && session.chat_id?.split(":")[0] === channel && await isOwnerChat(store, session)) ||
        await ownerUpload(store, path, channel, message_id, at, before)) {
      grant = at;
      break;
    }
  }
  const rows = await store.db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
    .select(["m.content", "m.timestamp", "s.id"]).where("m.role", "=", "assistant")
    .where("m.timestamp", ">", grant).where("m.timestamp", "<", before)
    .where("m.tool_calls", "is", null).where("m.content", "like", `%${path}%`)
    .where("s.account_id", "=", "default").where("s.hidden", "=", 0)
    .where("s.source", "=", "portal").where(eb => eb.or([eb("s.user_id", "=", "owner"), eb("s.user_id", "is", null)])).orderBy("m.timestamp", "desc").limit(20).execute();
  for (const row of rows) {
    if (mediaPaths(row.content).includes(path) && await privateOwnerChat(store, row.id)) return row.timestamp;
  }
  if (!grant) throw Error("Attachment not verified");
  return grant;
}

function readFiles(paths: string[], grants?: number[]) {
  let remaining = 100_000_000;
  if (new Set(paths).size !== paths.length) throw Error("Duplicate attachment");
  return paths.map((path, index) => {
    const filename = basename(path);
    if (!isAbsolute(path) || path.split("/").some(part => part.startsWith(".")) || realpathSync(path) !== path ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,119}$/.test(filename) || !EXTS.includes(extname(path).slice(1).toLowerCase())) throw Error("Invalid attachment");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (process.platform === "linux" && realpathSync(`/proc/self/fd/${fd}`) !== path) throw Error("Invalid attachment");
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > remaining) throw Error("Invalid attachment");
      if (grants && Math.floor(Math.max(stat.ctimeMs, stat.mtimeMs)) > Math.round(grants[index]! * 1000)) throw Error("Attachment changed");
      const bytes = readFileSync(fd);
      if (bytes.length !== stat.size || fstatSync(fd).ctimeMs !== stat.ctimeMs) throw Error("Attachment changed");
      remaining -= bytes.length;
      return { filename, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    } finally { closeSync(fd); }
  });
}

export async function directReply(store: SessionStore, instruction: string, answered: number, { message, files = [] }: z.infer<typeof requesterMessage>) {
  const grants = await Promise.all(files.map(path => ownerFile(store, instruction, path, answered)));
  return JSON.stringify({ message, files: readFiles(files, grants).map(({ sha256 }, i) => ({ path: files[i], sha256 })) });
}

export function directPayload(raw: string) {
  const { message, files } = direct.parse(JSON.parse(raw));
  const verified = readFiles(files.map(file => file.path));
  if (verified.some((file, i) => file.sha256 !== files[i]!.sha256)) throw Error("Attachment changed");
  return { message, files: verified };
}
