/**
 * Slack over Socket Mode (receive) and the Web API (send). Chats are per sender,
 * scoped to the DM, channel or thread where the message arrived.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { acceptsOffer, chunkText, draftRequester, draftStamp, ownerOffer, extractMediaLines, type AppConfig, includesGoogleAnswer, type InboundFile, type InboundMessage, type LogEvent, type RequestDestination, type RequestReply, type LogRow, type ModuleContext, profileScope, saysName, SLACK_NO_REPLY, slackNames, slackProfile, type SlackVerdict, TURN_FAILED_NOTE, type TurnOutput, type TurnSink, voteOf, workspaceEnabled } from "../api.ts";

const API = "https://slack.com/api";
const FILES_ORIGIN = "https://files.slack.com";
class SlackDenied extends Error {}
// Slack rejects a JSON body on these with invalid_arguments; they only read form fields.
const FORM_METHODS = new Set(["files.getUploadURLExternal", "files.info", "conversations.members", "conversations.info", "users.list"]);
export const SLACK_LIMIT = 3900;
const REQUESTER_SUFFIX = /:(?:owner(?:-channel)?|(?:guest|draft|[a-f0-9]{32})(?::p[a-f0-9]{32})?:(?:dm|team)):([UW][A-Z0-9]+)$/;

function requester(identity: string, dm: boolean, id: string) {
  if (identity === "self") return `:${dm ? "owner" : "owner-channel"}:${id}`;
  return `:${identity}:${dm ? "dm" : "team"}:${id}`;
}

function automated(event: Record<string, unknown>) {
  return event.bot_id !== undefined || event.bot_profile !== undefined || event.app_id !== undefined || event.webhook_id !== undefined;
}

function humanMessage(event: Record<string, unknown>) {
  return !automated(event) &&
    (event.subtype === undefined || event.subtype === "file_share" || event.subtype === "thread_broadcast");
}

/** The runtime and agent commands; other text starting with "/" is an ordinary message. */
const SLACK_COMMANDS = new Set(["/stop", "/compact", "/status", "/model"]);
/** Slack eats a leading "/" as its own slash command, so "!model" stands in for "/model". */
const SLACK_ALIASES = new Map([["!model", "/model"]]);

/** The text with a leading alias swapped for the command it stands for, arguments kept. */
function unalias(text: string): string {
  const alias = SLACK_ALIASES.get(text.split(/\s+/)[0]!);
  return alias ? `${alias}${text.slice(text.search(/\s|$/))}` : text;
}

const EnvelopeSchema = z.looseObject({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
});

const timestamp = z.string().regex(/^\d{1,12}\.\d{1,6}$/);

function permalink(channel: string, id: string, root: string | null) {
  const [seconds, fraction] = id.split(".");
  return `https://slack.com/archives/${channel}/p${seconds}${fraction!.padEnd(6, "0")}${root ? `?thread_ts=${root}&cid=${channel}` : ""}`;
}

function plain(text: string, block_id?: string) {
  return {
    text, mrkdwn: false, parse: "none", unfurl_links: false, unfurl_media: false,
    blocks: [{ type: "section", block_id, text: { type: "plain_text", text, emoji: false } }],
  };
}

const MessageEventSchema = z.looseObject({
  type: z.string(),
  channel: z.string(),
  user: z.string().optional(),
  text: z.string().default(""),
  ts: z.string(),
  thread_ts: z.string().optional(),
  parent_user_id: z.string().optional(),
  channel_type: z.string().optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  files: z
    .array(z.looseObject({ name: z.string().optional(), mimetype: z.string().optional(), url_private_download: z.string().optional() }))
    .default([]),
});

const teamFile = z.object({
  id: z.string().regex(/^F[A-Z0-9]+$/), user: z.string(), user_team: z.string().optional(), size: z.int().positive(),
  name: z.string(), mimetype: z.string().optional(), url_private_download: z.string(),
  is_external: z.literal(false), mode: z.enum(["hosted", "snippet"]),
});

function downloadUrl(raw: string, team: string | null, id: string) {
  const url = URL.parse(raw);
  if (!url || url.origin !== FILES_ORIGIN || url.username || url.password || url.search || url.hash) return;
  const prefix = `/files-pri/${team}-${id}/download/`;
  if (url.pathname.startsWith(prefix) && /^[^/]+$/.test(url.pathname.slice(prefix.length)) && !/%(?:2f|5c|25|00)/i.test(url.pathname)) return url;
}

type SlackMessage = z.infer<typeof MessageEventSchema>;
type SlackTurn = {
  root: string;
  threaded: boolean;
  sheets: boolean;
  ready: ReturnType<typeof Promise.withResolvers<void>>;
  cancelled: boolean;
  done?: Promise<unknown>;
};

const HistoryMessageSchema = z.looseObject({
  ts: z.string(), user: z.string().optional(), bot_id: z.string().optional(), text: z.string().default(""), thread_ts: z.string().optional(),
});

type HistoryMessage = { ts: string; user: string | null; text: string; thread_ts: string | null };

/** Someone's edit or delete of a message, which Slack sends as a message event with a subtype. */
const ChangeEventSchema = z.looseObject({
  type: z.literal("message"),
  subtype: z.enum(["message_changed", "message_deleted"]),
  channel: z.string(),
  deleted_ts: z.string().optional(),
  message: z.looseObject({ ts: z.string(), text: z.string().default(""), user: z.string().optional(), bot_id: z.string().optional(), thread_ts: z.string().optional() }).optional(),
  previous_message: z.looseObject({ ts: z.string(), user: z.string().optional(), bot_id: z.string().optional() }).optional(),
});

const ReactionEventSchema = z.looseObject({
  type: z.enum(["reaction_added", "reaction_removed"]),
  user: z.string(),
  reaction: z.string(),
  item_user: z.string().optional(),
  item: z.looseObject({ type: z.string(), channel: z.string(), ts: z.string() }),
});

export type SlackOptions = {
  myAccount?: string;
  botToken: string;
  appToken: string;
  /** When enabled, require a tag, name or existing conversation outside free-response channels. */
  requireMention?: boolean;
  homeChannel?: string | null;
  homeThread?: string | null;
  /** Allow unaddressed messages for judging. Top-level chatter normally shares one chat per sender. */
  freeResponseChannels?: string[];
  fetch?: typeof fetch;
  apiUrl?: string;
  /** Settings read again on every message, so config edits apply without a restart; they win over the ones above. */
  live?: () => Partial<SlackOptions> | Promise<Partial<SlackOptions>>;
};

/**
 * Slack only pings a raw `<@U…>`. Models also write "@Name (U…)", a bare "@U…", or keep the
 * "(Name)" our inbound lines put after a tag; turn all of those into the bare tag.
 */
export function slackMentions(text: string, names: ReadonlyMap<string, string>): string {
  return text
    .replace(/@?[\w.-]+ \((?:<@)?([UW][A-Z0-9]{8,})>?\)/g, "<@$1>")
    .replace(/(?<!<)@([UW][A-Z0-9]{8,})\b/g, "<@$1>")
    .replace(/<@([UW][A-Z0-9]{8,})> \(@?([^()\n]+)\)/g, (tag, id: string, name: string) =>
      names.get(id)?.toLowerCase() === name.trim().toLowerCase() ? `<@${id}>` : tag);
}

/**
 * Slack mrkdwn isn't markdown: links are `<url|label>`, bold is `*x*`, italic `_x_`, strike `~x~`,
 * and it has no headers. Convert those, leaving code and existing `<...>` Slack tokens untouched.
 */
export function slackMrkdwn(text: string): string {
  const kept: string[] = [];
  const keep = (value: string) => `\u0000${kept.push(value) - 1}\u0000`;
  const passes: Array<[RegExp, (m: string, ...groups: string[]) => string]> = [
    [/```(?:[^\n]*\n)?[\s\S]*?```/g, (m) => keep(m.replace(/^```[^\s`]+[ \t]*(\r?\n)/, "```$1"))],
    [/`[^`\n]+`/g, (m) => keep(m)],
    [/(?<!!)\[([^\]]+)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g, (_m, label, url) => keep(`<${url.replace(/^<(.*)>$/, "$1")}|${label}>`)],
    [/<(?:[@#!]|(?:https?|mailto|tel):)[^>\n]+>/g, (m) => keep(m)],
    [/^#{1,6}\s+(.+)$/gm, (_m, inner) => keep(`*${inner.trim().replace(/\*\*(.+?)\*\*/g, "$1")}*`)],
    [/\*\*\*(.+?)\*\*\*/g, (_m, inner) => keep(`*_${inner}_*`)],
    // Slack misses a closing `*` right after punctuation; a zero-width space before it fixes that.
    [/\*\*(.+?)\*\*/g, (_m, inner) => keep(`*${inner}${/[\w]$/.test(inner) ? "" : "\u200b"}*`)],
    [/(?<!\*)\*(\S(?:[^*\n]*?\S)?)\*(?!\*)/g, (_m, inner) => keep(`_${inner}_`)],
    [/~~(.+?)~~/g, (_m, inner) => keep(`~${inner}~`)],
  ];
  for (const [pattern, convert] of passes) text = text.replace(pattern, convert);
  for (let i = kept.length - 1; i >= 0; i -= 1) text = text.replace(`\u0000${i}\u0000`, () => kept[i]!);
  return text;
}

type SlackPost = { text: string; blocks?: Array<Record<string, unknown>> };
type MarkdownTable = { raw: string; align: Array<"left" | "center" | "right" | null>; rows: string[][] };
const TABLE_DELIMITER = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const NUMBER_CELL = /^[(+-]?[$€£¥]?[+-]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?%?\)?$/;

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|").replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"));
}

/** Splits markdown into prose and GFM tables, skipping anything inside code fences. */
function markdownSegments(text: string): Array<string | MarkdownTable> {
  const lines = text.split("\n");
  const segments: Array<string | MarkdownTable> = [];
  let prose: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (fenced || !line.includes("|") || !TABLE_DELIMITER.test(lines[i + 1]?.trim() ?? "")) {
      prose.push(line);
      continue;
    }
    const header = tableCells(line);
    const align = tableCells(lines[i + 1]!).map((d) => d.endsWith(":") ? d.startsWith(":") ? "center" : "right" : d.startsWith(":") ? "left" : null);
    if (align.length !== header.length) {
      prose.push(line);
      continue;
    }
    let end = i + 2;
    while (end < lines.length && lines[end]!.includes("|") && lines[end]!.trim()) end += 1;
    const rows = [header, ...lines.slice(i + 2, end).map((row) => header.map((_, c) => tableCells(row)[c] ?? ""))];
    if (prose.length) segments.push(prose.join("\n"));
    prose = [];
    segments.push({ raw: lines.slice(i, end).join("\n"), align, rows });
    i = end - 1;
  }
  if (prose.length) segments.push(prose.join("\n"));
  return segments;
}

/** A Block Kit table; columns whose body cells are all numbers align right unless the markdown says otherwise. */
function tableBlock({ align, rows }: MarkdownTable): Record<string, unknown> {
  const numeric = (c: number) => rows.slice(1).some((row) => row[c]) && rows.slice(1).every((row) => !row[c] || NUMBER_CELL.test(row[c]!));
  return {
    type: "table",
    column_settings: align.map((a, c) => ({ align: a ?? (numeric(c) ? "right" : "left") })),
    // Slack rejects an empty raw_text cell; an empty rich_text one is fine.
    rows: rows.map((row) => row.map((text) => text ? { type: "raw_text", text } : { type: "rich_text", elements: [{ type: "rich_text_section", elements: [] }] })),
  };
}

// For explicit exports, use only the supplied bytes. Ignore MEDIA: paths in the reply.
function teamMedia(raw: string, exports: ReadonlyMap<string, Buffer<ArrayBuffer>>) {
  const lines = raw.split("\n");
  const media = Array.from(exports, ([path, bytes]) => ({ filename: basename(path), bytes }));
  return { text: lines.filter(line => !line.trimStart().startsWith("MEDIA:")).join("\n").trim(), media };
}

/** Slack reports the message timestamp in files.info only after sharing the file in this channel. */
function sharedTs(info: Record<string, unknown>, channel: string): string[] {
  const shares = z.looseObject({ shares: z.record(z.string(), z.record(z.string(), z.array(z.looseObject({ ts: z.string() })))).optional() }).catch({}).parse(info.file).shares;
  const ts = shares?.public?.[channel]?.[0]?.ts ?? shares?.private?.[channel]?.[0]?.ts;
  return ts ? [ts] : [];
}

/**
 * The messages that post `text`: plain mrkdwn chunks, or, when it holds markdown tables, Block Kit
 * messages with the prose in sections and each table as a table block, in order. A table past
 * Slack's limits (100 rows, 20 columns, 10,000 characters of cells per message) posts as a code block.
 */
export function slackPosts(text: string): SlackPost[] {
  const segments = markdownSegments(text);
  if (!segments.some((s) => typeof s !== "string")) return chunkText(slackMrkdwn(text), SLACK_LIMIT).map((chunk) => ({ text: chunk }));
  const posts: SlackPost[] = [];
  let blocks: Array<Record<string, unknown>> = [];
  let fallback: string[] = [];
  let cellChars = 0;
  const flush = () => {
    if (blocks.length) posts.push({ text: fallback.join("\n").slice(0, SLACK_LIMIT), blocks });
    blocks = [];
    fallback = [];
    cellChars = 0;
  };
  const addProse = (prose: string) => {
    const mrkdwn = slackMrkdwn(prose).trim();
    if (!mrkdwn) return;
    for (const chunk of chunkText(mrkdwn, 3000)) {
      if (blocks.length >= 50) flush();
      blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk } });
      fallback.push(chunk);
    }
  };
  for (const segment of segments) {
    if (typeof segment === "string") {
      addProse(segment);
      continue;
    }
    const chars = segment.rows.flat().reduce((sum, cell) => sum + cell.length, 0);
    if (segment.rows.length > 100 || segment.align.length > 20 || chars > 10_000) {
      addProse(`\`\`\`\n${segment.raw}\n\`\`\``);
      continue;
    }
    if (cellChars + chars > 10_000 || blocks.length >= 50) flush();
    blocks.push(tableBlock(segment));
    fallback.push(segment.raw);
    cellChars += chars;
  }
  flush();
  return posts;
}

/** The chat a Slack message belongs to: the DM itself, or the channel thread it sits in. */
export function slackChatId(event: Pick<SlackMessage, "channel" | "channel_type" | "ts" | "thread_ts">): string {
  if (event.channel_type === "im") return event.channel;
  return `${event.channel}:${event.thread_ts ?? event.ts}`;
}

/** What the connection uses of its module's context; `bot` names the bot's own account. */
export type SlackHost = Pick<ModuleContext, "access" | "log" | "votes" | "chats" | "kv" | "judgeSlack" | "containsCode"> & Partial<Pick<ModuleContext, "store" | "config" | "binding" | "linkCode" | "recentEvents" | "slackGoogle" | "slackWorkspace" | "requestAdmission">> & { bot(id: string): void };

function isLinkRequest(event: SlackMessage) {
  return event.type === "message" && event.text.trim() === "!link" && !event.subtype && !event.edited && !event.files.length && !event.attachments;
}

/** Platform messages use the default workspace; the sender determines access. */
type Inbound = Omit<InboundMessage, "accountId">;
type Workspace = NonNullable<Inbound["slackEvent"]>["workspace"];
type Draft = NonNullable<NonNullable<Inbound["slackEvent"]>["draft"]>;
function draftReceipt(message?: Inbound) {
  const draft = message?.slackEvent?.draft;
  if (draft) return draftStamp(draft.target, !!draft.noProposal);
}

type PendingQuestion = {
  session: string; bot: string; target: string; after: number; expires: number; root?: string;
  clarification: NonNullable<Draft["clarification"]>;
};

async function slackUser(connection: Pick<SlackOptions, "apiUrl" | "fetch">, token: string | undefined, id: string) {
  if (!token) throw new Error("Set the Slack bot token first");
  if (id === "USLACKBOT") return null;
  const res = await (connection.fetch ?? fetch)(`${connection.apiUrl ?? API}/users.info`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams({ user: id }),
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429 || res.status >= 500) throw new Error("Slack user lookup unavailable");
  const result = res.ok && z.object({ ok: z.literal(true), user: z.object({
    id: z.literal(id), name: z.string().optional(), real_name: z.string().optional(),
    is_bot: z.literal(false), deleted: z.literal(false), is_app_user: z.literal(false).optional(),
    team_id: z.string().optional(), is_restricted: z.boolean().optional(), is_ultra_restricted: z.boolean().optional(),
    is_stranger: z.boolean().optional(), is_email_confirmed: z.boolean().optional(),
    profile: z.object({ display_name: z.string().optional(), email: z.email().toLowerCase().catch("").optional() }).optional(),
  }) }).safeParse(await res.json());
  return result && result.success ? result.data.user : null;
}

export async function resolveSlackAccount(connection: Pick<SlackOptions, "apiUrl" | "fetch">, token: string | undefined, id: string) {
  const user = await slackUser(connection, token, id);
  if (!user?.name) throw new Error("Couldn't find an active Slack user with this ID");
  const { name, profile, real_name } = user;
  return [profile?.display_name || real_name, `@${name}`].filter(Boolean).join(" ");
}

export class SlackTransport {
  readonly #host: SlackHost;
  readonly #options: SlackOptions;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  #ws: WebSocket | null = null;
  #warming?: { hello: ReturnType<typeof Promise.withResolvers<void>>; frames: string[] };
  readonly #admissions = new Map<SlackMessage, ReturnType<typeof Promise.withResolvers<void>>>();
  #running = false;
  #receiving = false;
  #attempt = 0;
  #team: string | null = null;
  #botUserId: string | null = null;
  #botId: string | null = null;
  readonly #seen = new Set<string>();
  readonly #names = new Map<string, string>();
  // send_message can answer an owner request itself. Only count an actual post from this turn to this destination.
  readonly #turnDelivery = new AsyncLocalStorage<{ channel: string; thread: string | null; root: string; sent: boolean }>();
  readonly #dmScopes = new Map<string, string>();
  /** One requester-scoped turn, including the gap between eyes and the runtime accepting it. */
  readonly #turns = new Map<string, SlackTurn>();

  constructor(host: SlackHost, options: SlackOptions) {
    this.#host = host;
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#api = options.apiUrl ?? API;
  }

  async #settings(): Promise<SlackOptions> {
    return { ...this.#options, ...(await this.#options.live?.()) };
  }

  async #call(method: string, body: Record<string, unknown>, { token = this.#options.botToken, chatId, linkedTurn, read = false, verify }: { token?: string; chatId?: string; linkedTurn?: string; read?: boolean; verify?: () => Promise<void> } = {}): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (read && !this.#running) throw new Error("Slack stopped");
      if (chatId && !await this.#current(chatId, linkedTurn)) throw new Error("Slack chat unavailable");
      if (verify) await verify();
      const res = await this.#fetch(`${this.#api}/${method}`, {
        method: "POST",
        redirect: "error",
        ...(read ? { signal: AbortSignal.timeout(10_000) } : {}),
        ...(FORM_METHODS.has(method)
          ? { headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])) }
          : { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) }),
      });
      if (res.status === 429) {
        if (read) return { rateLimited: true };
        await Bun.sleep(Number(res.headers.get("retry-after") ?? "1") * 1000);
        continue;
      }
      const json = z.looseObject({ ok: z.boolean(), error: z.string().optional() }).parse(await res.json());
      if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error ?? res.status}`);
      return json;
    }
    throw new Error(`Slack ${method} stayed rate limited`);
  }

  async prepare() {
    const hello = Promise.withResolvers<void>();
    this.#warming = { hello, frames: [] };
    try {
      await Promise.all([this.start(), hello.promise]);
      console.log("slack: replacement socket ready");
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  checkReady() {
    if (this.#ws?.readyState !== WebSocket.OPEN) throw new Error("Slack disconnected before handover");
  }

  activate(seen: string[] | null) {
    for (const key of seen ?? []) this.#firstTime(key);
    const staged = this.#warming;
    if (!staged) return;
    this.#warming = undefined;
    if (!this.#ws) return this.#reconnectLater();
    for (const frame of staged.frames) this.#onFrame(this.#ws, frame);
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#receiving = true;
    const auth = await this.#call("auth.test", {});
    this.#team = typeof auth.team_id === "string" ? auth.team_id : null;
    this.#botUserId = typeof auth.user_id === "string" ? auth.user_id : null;
    this.#botId = typeof auth.bot_id === "string" ? auth.bot_id : null;
    if (this.#botUserId) this.#host.bot(this.#botUserId);
    await this.#connect();
  }

  stop(): void {
    this.#running = false;
    this.#disconnect();
  }

  async suspend() {
    this.#disconnect();
    // Include every acknowledged message in the snapshot, not the whole turn it starts.
    await Promise.all([...this.#admissions.values()].map(admission => admission.promise));
    return [...this.#seen];
  }

  #disconnect() {
    this.#receiving = false;
    this.#ws?.close(1000);
    this.#ws = null;
  }

  /** Uploads the files and shares them as one message, with `comment` (mrkdwn) above them when given. */
  async #uploadFiles(channel: string, filePaths: (string | { filename: string; bytes: Buffer<ArrayBuffer> })[], threadTs?: string | null, comment?: string,
    { chatId, linkedTurn, verifyDM }: { chatId?: string; linkedTurn?: string; verifyDM?: () => Promise<void> } = {}): Promise<string[]> {
    // Like direct text, a relay makes one attempt. Never retry the share or fall back to a separate post.
    const options = { chatId, linkedTurn, read: !!verifyDM };
    const files: Array<{ id: string; title: string }> = [];
    for (const filePath of filePaths) {
      const { bytes, filename } = typeof filePath === "string" ? { bytes: readFileSync(filePath), filename: basename(filePath) } : filePath;
      const start = await this.#call("files.getUploadURLExternal", { filename, length: bytes.byteLength }, options);
      const { upload_url: uploadUrl, file_id: fileId } = z.object({ upload_url: z.url(), file_id: z.string().min(1) }).parse(start);
      if (verifyDM) {
        if (new URL(uploadUrl).origin !== FILES_ORIGIN) throw new Error("Slack upload unavailable");
        await verifyDM();
      } else if (typeof filePath !== "string" && (!chatId || !await this.#current(chatId, linkedTurn))) throw new Error("Slack chat unavailable");
      const up = await this.#fetch(uploadUrl, { method: "POST", body: bytes, ...(typeof filePath !== "string" && { redirect: "error" as const }) });
      if (!up.ok) throw new Error(`Slack file upload failed: HTTP ${up.status}`);
      files.push({ id: fileId, title: filename });
    }
    await verifyDM?.();
    const shared = await this.#call("files.completeUploadExternal", {
      files,
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(comment ? { initial_comment: comment } : {}),
    }, options);
    if (verifyDM) {
      if (shared.rateLimited) throw new Error("Slack upload rate limited");
      return [];
    }
    // Slack shares the files a moment after the upload completes; the share carries the message ts.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const ts = sharedTs(await this.#call("files.info", { file: files[0]!.id }), channel);
      if (ts.length) return ts;
      await Bun.sleep(500);
    }
    return [];
  }

  /**
   * Posts text (and uploads any `MEDIA:/path` files), split to Slack's size; `threadTs` replies in that thread.
   * `blocks` (Block Kit, e.g. a chart) post as one message with the text as its fallback; `noPreviews` turns off link previews.
   */
  async post(channel: string, rawText: string, threadTs?: string | null, { blocks, noPreviews, uploads = true, chatId, linkedTurn, exports }: { linkedTurn?: string; exports?: ReadonlyMap<string, Buffer<ArrayBuffer>>; chatId?: string; blocks?: Array<Record<string, unknown>>; noPreviews?: boolean; uploads?: boolean } = {}): Promise<string[]> {
    const { text, media } = exports ? teamMedia(rawText, exports) : uploads ? extractMediaLines(rawText) : { text: rawText, media: [] };
    const ids: string[] = [];
    const messages = blocks?.length
      ? [{ text: slackMrkdwn(slackMentions(text, this.#names)).slice(0, SLACK_LIMIT), blocks }]
      : text ? slackPosts(slackMentions(text, this.#names)) : [];
    // Text that fits one plain message rides on the files as their comment, so they post as one message.
    const comment = media.length && messages.length === 1 && !("blocks" in messages[0]!) ? messages[0]!.text : undefined;
    if (comment !== undefined) {
      const shared = await this.#uploadFiles(channel, media, threadTs, comment, { chatId, linkedTurn });
      for (const ts of shared) await this.#logSent(channel, ts, threadTs, rawText);
      return shared;
    }
    for (const message of messages) {
      const sent = await this.#call("chat.postMessage", {
        channel, ...message, ...(threadTs ? { thread_ts: threadTs } : {}), ...(noPreviews ? { unfurl_links: false, unfurl_media: false } : {}),
      }, { chatId, linkedTurn });
      ids.push(String(sent.ts));
      await this.#logSent(channel, String(sent.ts), threadTs, message.text);
    }
    if (media.length) {
      const shared = await this.#uploadFiles(channel, media, threadTs, undefined, { chatId, linkedTurn });
      for (const ts of shared) await this.#logSent(channel, ts, threadTs, media.map(m => `MEDIA:${typeof m === "string" ? m : m.filename}`).join("\n"));
      if (exports) ids.push(...shared);
    }
    return ids;
  }

  #logSent(channel: string, ts: string, threadTs: string | null | undefined, text: string): Promise<void> {
    return this.#log({ kind: "sent", channel, messageId: ts, threadId: threadTs, userId: this.#botUserId, text });
  }

  /** Rewrites the message at `ts` with new markdown, converted the same way a post is; it must fit in one message. */
  async update(channel: string, ts: string, text: string, blocks?: Array<Record<string, unknown>>): Promise<void> {
    const posts = blocks?.length
      ? [{ text: slackMrkdwn(slackMentions(text, this.#names)).slice(0, SLACK_LIMIT), blocks }]
      : slackPosts(slackMentions(text, this.#names));
    if (posts.length !== 1) throw new Error("That text needs more than one Slack message, so it can't replace a single message");
    // Without `blocks: []` an edit of a table message would keep the old table under the new text.
    await this.#call("chat.update", { channel, ts, blocks: [], ...posts[0] });
    await this.#log({ kind: "edited", channel, messageId: ts, userId: this.#botUserId, text });
  }

  /** Deletes the bot's message at `ts`. */
  async remove(channel: string, ts: string): Promise<void> {
    await this.#call("chat.delete", { channel, ts });
    await this.#log({ kind: "deleted", channel, messageId: ts, userId: this.#botUserId });
  }

  /** Saves a Slack file (by id, or its `url_private_download`) into `dir` and returns the path. */
  async downloadFile(file: string, dir: string): Promise<string> {
    let url = file;
    let name = basename(new URL(file, FILES_ORIGIN).pathname) || "file";
    if (!/^https?:/.test(file)) {
      // files.info rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/files.info`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ file }),
      });
      const info = z.looseObject({ ok: z.boolean(), error: z.string().optional(), file: z.looseObject({ name: z.string().optional(), url_private_download: z.string().optional() }).optional() })
        .parse(await res.json());
      if (!info.ok || !info.file?.url_private_download) throw new Error(`Slack files.info failed: ${info.error ?? "no download url"}`);
      url = info.file.url_private_download;
      name = info.file.name ?? name;
    }
    if (new URL(url).origin !== FILES_ORIGIN) throw new Error(`Slack files only download from ${FILES_ORIGIN}`);
    // fetch drops the token when a redirect leaves this origin.
    const res = await this.#fetch(url, { headers: { Authorization: `Bearer ${this.#options.botToken}` } });
    // Slack answers a bad token or a missing scope with its sign-in page, not an error status.
    if (!res.ok || (res.headers.get("content-type") ?? "").startsWith("text/html")) throw new Error(`Slack file download failed: HTTP ${res.status}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, basename(name));
    writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
    return path;
  }

  /** Marks a message as seen with :eyes: and returns how to clear it; neither step ever fails the turn. */
  #markSeen(event: SlackMessage): () => Promise<void> {
    const reaction = { channel: event.channel, timestamp: event.ts, name: "eyes" };
    const added = this.#call("reactions.add", reaction).then(() => true, (error: unknown) => {
      console.error("slack: marking a message as seen failed", error);
      return false;
    });
    return async () => {
      if (!(await added)) return;
      await this.#call("reactions.remove", reaction).catch((error: unknown) => console.error("slack: clearing the seen mark failed", error));
    };
  }

  async directMessage(userId: string) {
    const dm = await this.#call("conversations.open", { users: userId });
    return z.object({ id: z.string().regex(/^D[A-Z0-9]+$/) }).parse(dm.channel).id;
  }

  async #checkRecipient(user: string, ownerRelay: boolean) {
    const config = await this.#host.config?.();
    const slack = config?.modules?.slack;
    if (!slack?.enabled || ownerRelay !== (user === slack.settings?.my_account) ||
        config?.slack?.default_profile?.team !== this.#team || (await this.#host.access("slack-blocked")).includes(user)) {
      throw new Error("Slack recipient unavailable");
    }
  }

  // Match across the whole workspace, not just contacts seen so far. Admission and
  // live human checks still run on the resulting ID before any message goes out.
  async resolveRecipient(name: string) {
    const wanted = name.toLowerCase();
    const member = z.object({
      id: z.string(), name: z.string().optional(), real_name: z.string().optional(),
      profile: z.object({ display_name: z.string().optional() }).optional(),
      deleted: z.boolean().optional(), is_bot: z.boolean().optional(),
    });
    let cursor: string | undefined, match: string | undefined;
    do {
      const page = await this.#call("users.list", { cursor: cursor ?? "", limit: 200 }, { read: true });
      for (const user of z.array(member).parse(page.members)) {
        if (user.deleted || user.is_bot) continue;
        const names = [user.name, user.real_name, user.real_name?.split(" ")[0], user.profile?.display_name];
        if (!names.some(n => n?.toLowerCase() === wanted)) continue;
        if (match && match !== user.id) return;
        match = user.id;
      }
      cursor = z.object({ next_cursor: z.string().optional() }).optional().parse(page.response_metadata)?.next_cursor;
    } while (cursor);
    return match;
  }

  async sendDirectText(user: string, text: string, id: string, verify: () => Promise<boolean>, ownerRelay = false, jpeg?: Buffer<ArrayBuffer>) {
    if (!this.#running || !this.#team || ownerRelay !== (user === this.#options.myAccount) || !(await this.#human(user))?.internal) {
      throw new Error("Slack recipient unavailable");
    }
    const channel = await this.directMessage(user);
    const check = async () => {
      await this.#checkRecipient(user, ownerRelay);
      if (!this.#running || !await verify()) throw new Error("Slack recipient unavailable");
    };
    await check();
    if (jpeg) {
      await this.#uploadFiles(channel, [{ filename: "image.jpg", bytes: jpeg }], null, text, { verifyDM: check });
      return;
    }
    const sent = await this.#call("chat.postMessage", { channel, client_msg_id: id, ...plain(text) }, { read: true });
    if (sent.rateLimited) throw new Error("Slack admission notice rate limited");
    const ts = timestamp.safeParse(sent.ts);
    if (ts.success) return { channel, id: ts.data };
  }

  /** Delivers text (cron, notifications) to `channel` or `channel:thread`, or the home channel. */
  async deliver(target: string | null, text: string, threadTs?: string | null): Promise<void> {
    await this.send(target, text, threadTs);
  }

  /** Like `deliver`, with optional Block Kit blocks, and returns the ts of each message posted. */
  async send(target: string | null, text: string, threadTs?: string | null, blocks?: Array<Record<string, unknown>>, noPreviews = false): Promise<string[]> {
    if (text.trim() === SLACK_NO_REPLY && !blocks?.length) return [];
    const raw = target ?? this.#options.homeChannel;
    if (!raw) throw new Error("Set SLACK_HOME_CHANNEL to deliver there");
    const scoped = REQUESTER_SUFFIX.test(raw);
    if (scoped && !await this.#current(raw)) return [];
    const base = raw.replace(REQUESTER_SUFFIX, "");
    const [channel, thread, extra] = base.split(":");
    if (extra !== undefined) return [];
    const destination = threadTs ?? thread ?? (target ? null : this.#options.homeThread) ?? null;
    const ids = await this.post(channel!, text, destination, {
      blocks, noPreviews, chatId: scoped ? raw : undefined, uploads: !scoped || /:owner(?:-channel)?:/.test(raw),
    });
    if (ids.length) this.#sent(channel!, destination);
    return ids;
  }

  #sent(channel: string, destination: string | null) {
    const delivery = this.#turnDelivery.getStore();
    if (delivery?.channel === channel && (delivery.thread === destination || (!delivery.thread && delivery.root === destination))) {
      delivery.sent = true;
    }
  }

  async #connect(): Promise<void> {
    if (!this.#receiving) return;
    let url: string;
    try {
      const opened = await this.#call("apps.connections.open", {}, { token: this.#options.appToken });
      url = String(opened.url);
    } catch (error) {
      if (this.#warming) throw error;
      console.error("slack: couldn't open a socket mode connection", error);
      this.#reconnectLater();
      return;
    }
    if (!this.#receiving) return;
    const ws = new WebSocket(url);
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      if (this.#ws === ws && typeof event.data === "string") this.#onFrame(ws, event.data);
    });
    ws.addEventListener("close", () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      if (this.#warming) this.#warming.hello.reject(new Error("Slack disconnected before handover"));
      else this.#reconnectLater();
    });
  }

  #reconnectLater(): void {
    if (!this.#receiving) return;
    const delay = Math.min(1000 * 2 ** this.#attempt, 60_000);
    this.#attempt += 1;
    setTimeout(() => void this.#connect(), delay);
  }

  async #member(user: string, channel: string) {
    if (channel.startsWith("D")) return await this.directMessage(user) === channel;
    for await (const members of this.#members(channel)) if (members.includes(user)) return true;
    return false;
  }

  async *#members(channel: string) {
    let cursor: string | undefined;
    do {
      const page = await this.#call("conversations.members", { channel, cursor: cursor ?? "", limit: 200 }, { read: true });
      yield z.array(z.string()).parse(page.members);
      cursor = z.object({ next_cursor: z.string().optional() }).optional().parse(page.response_metadata)?.next_cursor;
    } while (cursor);
  }

  // Old receipts have no installation. Require Slack itself to confirm the message and sender here.
  async #legacySource(channel: string, user: string, thread: string | null, id?: string) {
    if (!id) return false;
    const page = await this.#historyPage("conversations.replies", new URLSearchParams({ channel, ts: thread ?? id,
      oldest: id, latest: id, inclusive: "true", limit: "2" }), AbortSignal.timeout(10_000)).catch(error => {
      if (error instanceof SlackDenied) return null;
      throw error;
    });
    return page?.messages.some(m => m.ts === id && m.user === user && (m.thread_ts ?? (channel.startsWith("D") ? null : m.ts)) === thread);
  }

  async verifyRequest({ chat, user, thread, external }: RequestDestination) {
    if (!this.#running || !this.#team || !this.#botUserId) return "queued" as const;
    const channel = chat.split(":")[0];
    if (external?.workspace && (external.workspace !== this.#team || external.bot !== this.#botUserId)) return "blocked" as const;
    if (!chat.endsWith(`:${user}`)) return "blocked" as const;
    const sender = await this.#human(user, true);
    if (!sender || !await this.#member(user, channel)) return "blocked" as const;
    if (!external?.workspace && !await this.#legacySource(channel, user, thread, external?.id)) return "blocked" as const;
    const audience = await this.#verifiedScope(chat, { internal: sender.internal, linkedTurn: external?.linkedTurn });
    if (!audience) return "blocked" as const;
    return { audience: { team: this.#team, internal: sender.internal, workspace: audience.workspace } };
  }

  async replyToRequest(reply: RequestReply) {
    const verified = await this.verifyRequest(reply);
    if (typeof verified === "string") return verified;
    const { chat, thread, id, text, files } = reply;
    const channel = chat.split(":")[0];
    if (!this.#running || !await reply.claim()) return "queued" as const;
    if (files?.length) {
      await this.#uploadFiles(channel, files, thread, text, { chatId: chat, linkedTurn: reply.external?.linkedTurn });
      return "sent" as const;
    }
    const sent = await this.#call("chat.postMessage", { channel, thread_ts: thread ?? undefined, client_msg_id: id, ...plain(text) }, { read: true });
    return sent.rateLimited ? "queued" as const : "sent" as const;
  }

  #onFrame(ws: WebSocket, data: string): void {
    const parsed = EnvelopeSchema.safeParse(JSON.parse(data));
    if (!parsed.success) return;
    const envelope = parsed.data;
    const ack = () => { if (envelope.envelope_id && this.#ws === ws) ws.send(JSON.stringify({ envelope_id: envelope.envelope_id })); };
    // Slack may send to either socket. Leave staged deliveries unacknowledged for retry on rollback.
    if (this.#warming && envelope.type === "events_api") {
      if (this.#warming.frames.length >= 1000) ws.close(1000);
      else this.#warming.frames.push(data);
      return;
    }
    ack();
    if (envelope.type === "hello") {
      this.#warming?.hello.resolve();
      this.#attempt = 0;
      return;
    }
    if (envelope.type === "disconnect") {
      ws.close(1000);
      return;
    }
    if (envelope.type !== "events_api") return;
    const event = z.looseObject({ event: z.unknown(), team_id: z.string().optional() }).safeParse(envelope.payload);
    if (!event.success || includesGoogleAnswer(event.data)) return;
    const reaction = ReactionEventSchema.safeParse(event.data.event);
    if (reaction.success) {
      void this.#onReaction(reaction.data).catch(() => console.error("slack: saving a vote failed"));
      return;
    }
    const change = ChangeEventSchema.safeParse(event.data.event);
    if (change.success) {
      void this.#onChange(change.data).catch(() => console.error("slack: saving a change failed"));
      return;
    }
    const message = MessageEventSchema.safeParse(event.data.event);
    if (!message.success) return;
    this.#admissions.set(message.data, Promise.withResolvers<void>());
    void this.#onMessage(message.data, event.data.team_id)
      .catch((error: unknown) => console.error("slack: handling a message failed", error))
      .finally(() => this.#admittedOrIgnored(message.data));
  }

  #admittedOrIgnored(event: SlackMessage) {
    this.#admissions.get(event)?.resolve();
    this.#admissions.delete(event);
  }

  /** Logs someone's edit or delete; the bot's own were logged when it made them. */
  async #onChange(event: z.infer<typeof ChangeEventSchema>): Promise<void> {
    const author = event.subtype === "message_changed" ? event.message : event.previous_message;
    if (!author?.user || automated(event) || !humanMessage(author) || await this.#includesLink(event) || !await this.#admitted(author.user)) return;
    if (event.subtype === "message_changed") {
      const m = event.message!;
      await this.#log({ kind: "edited", channel: event.channel, messageId: m.ts, threadId: m.thread_ts, userId: m.user, text: m.text });
    } else {
      await this.#log({ kind: "deleted", channel: event.channel, messageId: event.deleted_ts ?? author.ts, userId: author.user });
    }
  }

  /** A 👍 or 👎 on one of the bot's messages is a vote on that reply; taking it off takes the vote back. */
  async #onReaction(event: z.infer<typeof ReactionEventSchema>): Promise<void> {
    if (!humanMessage(event) || await this.#includesLink(event) || !await this.#admitted(event.user)) return;
    await this.#log({ kind: event.type, channel: event.item.channel, targetId: event.item.ts, userId: event.user, detail: event.reaction });
    const vote = voteOf(event.reaction);
    if (!vote || event.item.type !== "message" || !this.#botUserId || event.item_user !== this.#botUserId) return;
    const { channel, ts } = event.item;
    const votes = this.#host.votes;
    if (event.type === "reaction_removed") {
      await votes.retract("slack", channel, ts, event.user, vote);
      return;
    }
    const text = await this.#messageText(channel, ts);
    if (text === undefined || (text && await this.#includesLink(text))) return;
    await votes.cast({ platform: "slack", channel, messageId: ts, voter: event.user, voterName: this.#names.get(event.user) ?? null,
      vote, text });
  }

  /** One message's text, top-level or in a thread; null when Slack won't say, undefined if excluded. */
  async #messageText(channel: string, ts: string): Promise<string | null | undefined> {
    try {
      // conversations.replies finds a message in a thread too, and rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/conversations.replies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ channel, ts, limit: "1", inclusive: "true" }),
      });
      const json = z.looseObject({ messages: z.array(z.looseObject({ ts: z.string(), text: z.string().default("") })).default([]) }).parse(await res.json());
      const message = json.messages.find(m => m.ts === ts);
      if (message && includesGoogleAnswer(message)) return;
      return message?.text ?? null;
    } catch {
      console.error("slack: couldn't read the voted message");
      return null;
    }
  }

  /** A mention arrives as both `message` and `app_mention`; only the first counts. */
  #firstTime(key: string): boolean {
    if (this.#seen.has(key)) return false;
    this.#seen.add(key);
    if (this.#seen.size > 1000) this.#seen.delete(this.#seen.values().next().value!);
    return true;
  }

  #replyKey(channel: string, ts: string): string {
    return `slack-reply:default:${channel}:${ts}`;
  }

  /** Adds a row to the platform log. */
  #log(event: Omit<LogEvent, "platform">): Promise<void> {
    return this.#host.log({ platform: "slack", ...event });
  }

  /** A channel's display name (#name, or the person's name for a DM), for the portal's Gateway log. */
  async channelName(channel: string): Promise<string | null> {
    // conversations.info, like other read methods, takes a form body.
    const res = await this.#fetch(`${this.#api}/conversations.info`, {
      method: "POST", headers: { Authorization: `Bearer ${this.#options.botToken}` }, body: new URLSearchParams({ channel }),
    });
    const info = z.looseObject({ ok: z.boolean(), channel: z.looseObject({ name: z.string().optional(), is_im: z.boolean().optional(),
      user: z.string().optional() }).optional() }).parse(await res.json());
    const c = info.channel;
    if (c?.is_im && c.user) {
      if (!this.#names.has(c.user)) await this.#human(c.user);
      return this.#names.get(c.user) ?? null;
    }
    return c?.name ? `#${c.name}` : null;
  }

  /** Logs what was decided about an incoming message. */
  #decided(event: SlackMessage, detail: string, reason?: string | null): Promise<void> {
    return this.#log({ kind: "decision", channel: event.channel, threadId: event.thread_ts, targetId: event.ts, userId: event.user, detail, reason });
  }

  async #allowed(sender: string, identity: string) {
    const allowed = z.array(z.string()).parse(await this.#host.access("slack-users"));
    if (identity === "draft") return !allowed.includes(sender);
    if (identity === "self") return allowed.includes(sender) || !allowed.length;
    return allowed.includes(sender) && workspaceEnabled((await this.#host.config?.())?.slack);
  }

  /** The configured owner can never fall through to a member binding, even after losing admin. */
  async #identity(sender: string, channel?: string) {
    if (sender === this.#botUserId || !/^[UW][A-Z0-9]+$/.test(sender) || (await this.#host.access("slack-blocked")).includes(sender)) return null;
    const config = await this.#host.config?.();
    const slack = config?.modules?.slack;
    if (!slack?.enabled) return null;
    const owner = slack.settings?.my_account;
    if (sender === owner || sender === this.#options.myAccount) {
      return sender === this.#options.myAccount && sender === owner &&
        z.array(z.string()).parse(await this.#host.access("slack-admins")).includes(sender) ? "self" : null;
    }
    if (!this.#host.binding) return null;
    const binding = await this.#host.binding(sender);
    return binding ?? this.#guestIdentity(config?.slack, sender, channel);
  }

  async #draftChannel(event: SlackMessage, sender: string) {
    if (this.#mentioned(event) || await this.#pendingQuestion(event, requester("draft", false, sender))) return event.channel;
  }

  async #guestIdentity(slack: AppConfig["slack"], sender: string, channel?: string) {
    const target = channel && slack?.team_preset && slack.draft_channels?.[channel];
    if (target && target.team === this.#team && draftRequester(target, sender, true) &&
        !slack.people?.some(p => p.slack_id === sender) && !await this.#allowed(sender, "guest")) return "draft";
    return workspaceEnabled(slack) ? "guest" : null;
  }

  async #human(sender: string, retry = false) {
    const user = await slackUser(this.#options, this.#options.botToken, sender).catch(error => { if (retry) throw error; return null; });
    if (!user) return null;
    const name = user.profile?.display_name || user.real_name || user.name;
    if (name && !await this.#includesLink(name)) this.#names.set(sender, name);
    else this.#names.delete(sender);
    // The event's team identifies the app installation, not a Slack Connect sender's home workspace.
    const internal = user.team_id === this.#team && user.is_restricted === false && user.is_ultra_restricted === false && !user.is_stranger;
    return { internal, email: internal && user.is_email_confirmed ? user.profile?.email : undefined };
  }

  async #admitted(sender: string, event?: SlackMessage, team?: string): Promise<{ identity: string; internal: boolean } | null> {
    const channel = event && await this.#draftChannel(event, sender);
    const identity = await this.#identity(sender, channel);
    if (!identity) return null;
    const slack = (await this.#host.config?.())?.slack;
    if (identity !== "self" && identity !== "draft" && await this.#needsAdmission(slack, sender, event, team)) return null;
    const human = await this.#human(sender);
    if (!human || await this.#identity(sender, channel) !== identity) return null;
    return await this.#allowed(sender, identity) ? { identity, internal: human.internal } : null;
  }

  async #needsAdmission(slack: AppConfig["slack"], sender: string, event?: SlackMessage, team?: string) {
    if (!slack?.default_profile || (await this.#host.access("slack-users")).includes(sender)) return false;
    if (event) await this.#firstContact(event, team, sender, slack);
    return true;
  }

  // A request is not admission. Never send the message itself to the owner or a model.
  async #firstContact(event: SlackMessage, team: string | undefined, user: string, slack: AppConfig["slack"]) {
    if (!team || team !== this.#team || team !== slack?.default_profile?.team || !this.#validAudience(event)) return;
    const dm = event.channel_type === "im";
    if (!dm && (!this.#mentioned(event) || (slack.work_channels && !slack.work_channels.includes(event.channel)))) return;
    if (!(await this.#human(user))?.internal) return;
    if (!await (dm ? this.#member(user, event.channel) : this.#internalChannel(event))) return;
    await this.#host.requestAdmission?.(user, this.#names.get(user) ?? "");
  }

  async #eligibleWorkspace(identity: string, user: string, channel: string) {
    const config = await this.#host.config?.();
    return config?.slack?.default_profile?.team === this.#team &&
      (await this.#host.access("slack-users")).includes(user) && !(await this.#host.access("slack-blocked")).includes(user) &&
      await this.#host.slackWorkspace?.(config, user, identity, channel);
  }

  // Select the conversation key only after Slack confirms the actual audience. The
  // event-bound verifier never survives serialization or a restart.
  async #workspace(identity: string, user: string, channel: string, internal?: boolean): Promise<Workspace> {
    if (identity === "self" || identity === "draft" || internal === false || !await this.#eligibleWorkspace(identity, user, channel)) return;
    const team = this.#team;
    const verify = async (known?: boolean) => this.#running && this.#team === team && (known ?? (await this.#human(user))?.internal) &&
      (channel.startsWith("D") || await this.#verifiedChannel(channel)) && await this.#member(user, channel) &&
      !!await this.#eligibleWorkspace(identity, user, channel);
    let email: string | undefined;
    if (await verify(internal).catch(() => false)) return {
      channel, user,
      verify: async () => {
        const person = await this.#human(user);
        email = person?.email;
        return !!person && !!await verify(person.internal);
      },
      confirmedEmail: () => email,
    };
  }

  async #suffix(identity: string, dm: boolean, sender: string, channel: boolean, internal?: boolean, workspace?: Workspace) {
    if (identity === "self") return requester(identity, dm, sender);
    const config = await this.#host.config?.();
    if (!config) return;
    const listed = (await this.#host.access("slack-users")).includes(sender);
    const eligible = dm && listed && config.slack?.default_profile?.team === this.#team;
    if (eligible && internal === undefined && !workspace) internal = (await this.#human(sender))?.internal;
    const profile = slackProfile(config, sender, !!workspace || (eligible && internal === true));
    if (profile && (profile.team !== this.#team || (!dm && !channel) || !listed)) return;
    return requester(identity + profileScope(config, profile, workspace, sender), dm, sender);
  }

  async #current(chatId: string, linkedTurn?: string) {
    return !!await this.#verifiedScope(chatId, { linkedTurn });
  }

  async #verifiedScope(chatId: string, { internal, verified, linkedTurn }: { internal?: boolean; verified?: Workspace; linkedTurn?: string }) {
    const match = REQUESTER_SUFFIX.exec(chatId);
    if (!match) return false;
    const sender = match[1]!;
    const base = chatId.slice(0, match.index);
    const dm = base.startsWith("D");
    if (!/^[CDG][A-Z0-9]+(?::\d+(?:\.\d+)?)?$/.test(base)) return false;
    const identity = await this.#identity(sender, base.split(":")[0]);
    if (!identity) return false;
    const workspace = verified ?? (match[0].includes(":p") ? await this.#workspace(identity, sender, base.split(":")[0]!, internal) : undefined);
    // Older requests included a per-turn key when the message linked to another thread.
    if (workspace && linkedTurn) workspace.linkedTurn = linkedTurn;
    // Only the owner and draft-only senders can pass this check without a verified workspace.
    if (!workspace && identity !== "self" && identity !== "draft") return false;
    if (!await this.#allowed(sender, identity)) return false;
    return match[0] === await this.#suffix(identity, dm, sender, !dm, internal, workspace) && { workspace };
  }

  /** Use the DM Slack opens for this exact human. Never pass a link secret through post(), even on error. */
  async #link(event: SlackMessage, sender: string, team?: string) {
    if (!isLinkRequest(event)) return;
    const config = await this.#host.config?.();
    const slack = config?.modules?.slack;
    if (!config || !slack?.enabled || sender === slack.settings?.my_account || sender === this.#options.myAccount) return;
    if (await this.#needsAdmission(config.slack, sender, event, team) || !await this.#human(sender)) return;
    try {
      if (await this.directMessage(sender) !== event.channel) return;
      const code = await this.#host.linkCode?.(sender);
      if (code) await this.#call("chat.postMessage", {
        channel: event.channel, mrkdwn: false,
        text: `Nako link code: ${code}\nEnter it in Portal Settings > Connected accounts within 10 minutes. Don't share it.`,
      });
    } catch {
      console.error("slack: couldn't deliver a link code");
    }
  }

  #mentioned(event: Pick<SlackMessage, "text">): boolean {
    return this.#botUserId !== null && event.text.includes(`<@${this.#botUserId}>`);
  }

  /** Whether the message tags the bot or says one of the names it goes by. */
  async #named(event: Pick<SlackMessage, "text">): Promise<boolean> {
    return this.#mentioned(event) || saysName(event.text, await slackNames({ getKv: (key) => this.#host.kv.get(key) }));
  }

  async #freeResponse(event: SlackMessage): Promise<boolean> {
    return ((await this.#settings()).freeResponseChannels ?? []).includes(event.channel);
  }

  async #threadChat(event: SlackMessage, suffix: string, chat: string) {
    const thread = event.thread_ts!;
    // A free-response request started in the channel, not in its new thread.
    if (this.#turns.get(event.channel + suffix)?.root === thread) return event.channel;
    if (this.#turns.has(chat + suffix)) return chat;
    const original = await this.#host.kv.get(this.#replyKey(event.channel, thread));
    if (original && (original === event.channel || original.startsWith(`${event.channel}:`))) {
      const active = this.#turns.get(original + suffix);
      if (suffix.startsWith(":owner-channel:") || (active && active.root !== thread)) return chat;
      return original;
    }
    // Slack identifies the parent author even for replies posted before this mapping existed.
    if (this.#botUserId && event.parent_user_id === this.#botUserId) return chat;
  }

  /** Apply channel addressing rules and continue the original chat under a bot reply when possible. */
  async #chatFor(event: SlackMessage, suffix: string): Promise<{ chatId: string } | { skip: string }> {
    const chat = slackChatId(event);
    if (event.channel_type === "im") return { chatId: chat };
    const settings = await this.#settings();
    const freeResponse = (settings.freeResponseChannels ?? []).includes(event.channel);
    if (freeResponse && !event.thread_ts) {
      const active = this.#turns.get(event.channel + suffix);
      return { chatId: active?.threaded && this.#mentioned(event) ? chat : event.channel };
    }
    if (event.thread_ts) {
      const chatId = await this.#threadChat(event, suffix, chat);
      if (chatId) return { chatId };
    }
    if (!(settings.requireMention ?? true) || freeResponse || await this.#named(event)) return { chatId: chat };
    if (!event.thread_ts) return { skip: "not addressed" };
    return await this.#host.chats.find("slack", `${chat}${suffix}`) || await this.#postedIn(event) ? { chatId: chat } : { skip: "not addressed" };
  }

  /** Whether the bot has a message in this thread, however it got there (a turn, a cron script, a send). */
  async #postedIn(event: SlackMessage): Promise<boolean> {
    try {
      // conversations.replies rejects a JSON body.
      const res = await this.#fetch(`${this.#api}/conversations.replies`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.#options.botToken}` },
        body: new URLSearchParams({ channel: event.channel, ts: event.thread_ts!, limit: "200" }),
      });
      const json = z.looseObject({ messages: z.array(z.looseObject({ user: z.string().optional(), bot_id: z.string().optional() })).default([]) })
        .parse(await res.json());
      return json.messages.some(m => !includesGoogleAnswer(m) &&
        ((this.#botUserId && m.user === this.#botUserId) || (this.#botId && m.bot_id === this.#botId)));
    } catch {
      console.error("slack: couldn't read the thread to see whether the bot is in it");
      return false;
    }
  }

  async #teamFiles(event: SlackMessage, workspace: NonNullable<Workspace>) {
    const files: InboundFile[] = [];
    if (event.files.length > 10) return files;
    if (!await workspace.verify()) throw Error("Chat unavailable");
    let remaining = 25 * 1024 * 1024;
    const signal = AbortSignal.timeout(30_000);
    for (const file of event.files) {
      const info = teamFile.safeParse(file);
      if (!info.success || info.data.user !== workspace.user || info.data.size > remaining) continue;
      const { id, size, url_private_download, name, mimetype, user_team } = info.data;
      if (user_team !== undefined && user_team !== this.#team) continue;
      const url = downloadUrl(url_private_download, this.#team, id);
      if (!url) continue;
      remaining -= size;
      const data = await this.#fileBytes(url, size, signal).catch(() => null);
      if (!data) continue;
      const filename = name.replace(/[^a-zA-Z0-9_. -]/g, "_").replace(/^[. -]+/, "_").slice(0, 120) || "file";
      files.push({ filename, content_type: mimetype, data });
    }
    return files;
  }

  async #fileBytes(url: URL, size: number, signal: AbortSignal) {
    const res = await this.#fetch(url, { headers: { Authorization: `Bearer ${this.#options.botToken}` }, redirect: "error", signal });
    if (res.status !== 200 || !res.body || res.headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
      await res.body?.cancel();
      return null;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for await (const chunk of res.body) {
      if (offset + chunk.length > size) return null;
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return offset === size ? bytes : null;
  }

  async #download(files: SlackMessage["files"]) {
    return Promise.all(
      files.map(async (f) => {
        const res = await this.#fetch(f.url_private_download!, { headers: { Authorization: `Bearer ${this.#options.botToken}` } });
        return { filename: f.name ?? "file", content_type: f.mimetype, data: new Uint8Array(await res.arrayBuffer()) };
      }),
    );
  }

  async #historyPage(method: string, body: URLSearchParams, signal?: AbortSignal) {
    const res = await this.#fetch(`${this.#api}/${method}`, {
      method: "POST", headers: { Authorization: `Bearer ${this.#options.botToken}` }, body, signal,
    });
    const data = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403 || (res.ok && data?.ok === false && data.error !== "ratelimited")) throw new SlackDenied(`Slack ${method} failed`);
    const json = z.looseObject({
      ok: z.literal(true), response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
      messages: z.array(HistoryMessageSchema).default([]),
    }).safeParse(data);
    if (!json.success) throw new Error(`Slack ${method} failed`);
    json.data.messages = json.data.messages.filter(m => !includesGoogleAnswer(m));
    return json.data;
  }

  async #historyMessages(channel: string, threadTs: string | null | undefined, limit: number, before?: string) {
    const method = threadTs ? "conversations.replies" : "conversations.history";
    const params = new URLSearchParams({ channel, limit: String(threadTs && before ? 200 : limit) });
    if (threadTs) params.set("ts", threadTs);
    if (before) params.set("latest", before);
    const signal = before ? AbortSignal.timeout(2500) : undefined;
    let page = await this.#historyPage(method, params, signal);
    if (!before) return page.messages;
    if (!threadTs) return page.messages.filter(m => !m.thread_ts || m.thread_ts === m.ts);
    const messages = [...page.messages];
    // Slack returns replies oldest first. Share one deadline across pages.
    while (page.response_metadata?.next_cursor) {
      params.set("cursor", page.response_metadata.next_cursor);
      page = await this.#historyPage(method, params, signal);
      messages.push(...page.messages);
    }
    return messages.filter(m => !m.thread_ts || m.thread_ts === threadTs || m.ts === threadTs);
  }

  /** A channel's recent top-level messages, or one thread's, straight from Slack, newest first. */
  async history(channel: string, threadTs?: string | null, limit = 50, before?: string, feedbackBot?: string) {
    const messages = await this.#historyMessages(channel, threadTs, limit, before);
    return this.#visibleHistory(messages, threadTs, limit, before, { feedbackBot });
  }

  async #visibleHistory(messages: z.infer<typeof HistoryMessageSchema>[], threadTs: string | null | undefined, limit: number,
    before: string | undefined, { feedbackBot, dm }: { feedbackBot?: string; dm?: { user: string; ids: Set<string | null> } }): Promise<HistoryMessage[]> {
    const visible: z.infer<typeof HistoryMessageSchema>[] = [];
    const admitted = new Map<string, boolean>();
    if (dm) {
      admitted.set(dm.user, true);
      messages = messages.filter(m => (m.user === this.#botUserId || (m.user === dm.user && dm.ids.has(m.ts))) &&
        (!threadTs || m.ts === threadTs || m.thread_ts === threadTs));
    }
    for (const m of messages.toSorted((a, b) => Number(b.ts) - Number(a.ts))) {
      if (visible.length >= limit && m.ts !== threadTs) continue;
      if (before && Number(m.ts) >= Number(before)) continue;
      if (await this.#includesLink(m)) continue;
      const feedback = feedbackBot && m.bot_id === feedbackBot && m.ts === threadTs;
      if (!feedback && (m.user !== this.#botUserId || (m.bot_id && m.bot_id !== this.#botId))) {
        if (!m.user || !humanMessage(m)) continue;
        if (!admitted.has(m.user)) admitted.set(m.user, !!await this.#admitted(m.user));
        if (!admitted.get(m.user)) continue;
      }
      if (visible.length === limit) visible.pop();
      visible.push(feedback ? { ...m, user: feedbackBot } : m);
    }
    return visible.map((m) => ({ ts: m.ts, user: m.user ?? m.bot_id ?? null, text: m.text, thread_ts: m.thread_ts ?? null })).slice(0, limit);
  }

  async #loggedMessages(rows: LogRow[], before: string, thread?: string) {
    const messages = [];
    const seen = new Set<string>();
    const admitted = new Map<string, boolean>();
    for (const row of rows) {
      const id = row.message_id;
      if (!id || seen.has(id) || Number(id) >= Number(before) || !["message", "sent", "edited", "deleted"].includes(row.kind)) continue;
      seen.add(id);
      if (thread ? id !== thread && row.thread_id !== thread : row.thread_id) continue;
      if (row.kind === "deleted" || !row.text || !row.user_id || row.backfilled || await this.#includesLink(row.text)) continue;
      if (row.user_id === this.#botUserId) {
        if (row.text.includes("MEDIA:")) continue;
      } else {
        if (!admitted.has(row.user_id)) admitted.set(row.user_id, !!await this.#admitted(row.user_id));
        if (!admitted.get(row.user_id)) continue;
      }
      messages.push({ ts: id, user: row.user_id, text: row.text, thread_ts: row.thread_id });
      if (messages.length >= 15) break;
    }
    return messages;
  }

  /** A top-level bot post can be the root of a new thread. Its delivery decision links it to the question. */
  async #recent(event: SlackMessage, feedbackBot?: string) {
    const { channel, thread_ts: thread, ts } = event;
    const recent = await this.history(channel, thread, 15, ts, feedbackBot).catch(error => {
      if (error instanceof SlackDenied) throw error;
      return null;
    });
    const rows = (thread || !recent) && this.#host.recentEvents ? await this.#host.recentEvents(channel, thread) : [];
    const source = thread && rows.find(r => r.kind === "decision" && r.detail === "replied" && r.message_id === thread)?.target_id;
    const messages = recent ?? await this.#loggedMessages(rows, ts, thread);
    const root = messages.find(m => m.ts === thread);
    if (source && this.#host.recentEvents) {
      const original = await this.#host.recentEvents(channel, source);
      messages.push(...await this.#loggedMessages(original.filter(r => r.message_id === source), ts));
    }
    const before = source || (root && root.user !== this.#botUserId && !feedbackBot ? thread : undefined);
    return { messages, root: root?.text, before };
  }

  /** Judge and DM excerpts stay compact. For channel work, keep whole posts, root and newest first. */
  #formatRecent(messages: HistoryMessage[], root?: string, full = false) {
    const lines = new Map<string, string>();
    let remaining = 48_000;
    for (const m of messages.toSorted((a, b) => Number(b.ts === root) - Number(a.ts === root) || Number(b.ts) - Number(a.ts))) {
      if (lines.has(m.ts)) continue;
      const text = full ? m.text : m.text.slice(0, m.ts === root ? 4000 : 800);
      const line = JSON.stringify({
        user: m.user, name: m.user === this.#botUserId ? "Nako (you)" : this.#names.get(m.user!), text,
      }).replaceAll("/skill:", "\\/skill:");
      if (line.length > remaining) continue;
      lines.set(m.ts, line);
      remaining -= line.length + 1;
    }
    return [...lines].toSorted(([a], [b]) => Number(a) - Number(b)).map(([, line]) => line).join("\n");
  }

  /** With no eligible judge model, don't send ambient conversation through the work model. */
  async #fallback(event: SlackMessage, messages: HistoryMessage[], continuing: boolean): Promise<SlackVerdict> {
    const text = event.text.trim();
    const names = await slackNames({ getKv: key => this.#host.kv.get(key) });
    const addressed = text.replace(/^(?:hey|hi)[ ,]+/i, "").toLowerCase();
    const named = names.some(name => addressed.startsWith(name) && !/^[\p{L}\p{N}_]/u.test(addressed.slice(name.length)));
    const question = /[?？]/.test(text);
    const request = /\b(?:please|can you|could you|would you|check|find|show|summari[sz]e|explain|help|update|fix|review|look up|try|include|use|instead)\b/i.test(text);
    const acknowledgment = /^(?:ok(?:ay)?|thanks|thank you|got it|great|nice|cool|sounds good|:\w+:)[.! ]*$/i.test(text);
    const parent = event.parent_user_id ?? messages.find(m => m.ts === event.thread_ts)?.user;
    const botPost = !!event.thread_ts && !!this.#botUserId && parent === this.#botUserId;
    const inThread = !!event.thread_ts && messages.some(m => m.user === this.#botUserId || this.#mentioned(m));
    const clarification = continuing && text.length <= 120 && !/[.!]$/.test(text);
    const respond = !acknowledgment && (botPost || clarification || ((named || inThread || continuing) && (question || request)));
    return { respond, reason: respond ? "named or thread request" : "no clear request" };
  }

  async #judged(event: SlackMessage, message: Inbound, messages: HistoryMessage[], feedbackBot?: string) {
    const judge = this.#host.judgeSlack;
    if (!judge) return true;
    const recent = this.#formatRecent(messages, feedbackBot ? event.thread_ts : undefined);
    const session = await this.#host.chats.find("slack", message.chatId);
    let verdict: SlackVerdict | null = null;
    try {
      verdict = await judge({ userId: message.userId!, sessionId: session?.id ?? null, chatId: message.chatId, slackEvent: message.slackEvent, channel: event.channel, recent, message: message.text, tagged: false });
    } catch (error) {
      console.error("slack judge: failed", error);
    }
    const method = verdict ? "judge" : "local fallback";
    if (!verdict) {
      verdict = await this.#fallback(event, messages, !!session && !!event.thread_ts && !await this.#freeResponse(event));
    }
    const detail = `${method} ${verdict.respond ? "respond" : "skip"}`;
    console.log(`slack ${detail} ${event.channel}/${event.ts}: ${verdict.reason}`);
    await this.#decided(event, detail, verdict.reason);
    return verdict.respond;
  }

  /**
   * Whether the chat hears a message even when the judge skips it. A passing mention in a channel or
   * thread the bot isn't in opens no chat, since having one would make it follow that thread.
   */
  async #overheard(event: SlackMessage, message: Inbound): Promise<boolean> {
    return await this.#freeResponse(event) || !(await this.#named(event))
      || !!(await this.#host.chats.find("slack", message.chatId));
  }

  /** Who is speaking and where, verified by Slack rather than claimed in the message text. */
  async #origin(event: SlackMessage, name: string | null): Promise<string> {
    const sender = `<@${event.user}>`;
    const place = event.channel_type === "mpim" ? "group DM" : "channel";
    const where = event.channel_type === "im" ? `DM ${event.channel}`
      : `${event.thread_ts ? `thread ${event.thread_ts}` : "top-level"} in ${place} ${event.channel}${this.#mentioned(event) ? " (mentioned you)" : await this.#freeResponse(event) ? " (free-response)" : ""}`;
    const owner = event.user === this.#options.myAccount;
    return `[Slack: from ${sender}${owner ? ", the owner" : ""}${name ? ` (${name})` : ""}; ${where}; you are <@${this.#botUserId ?? "unknown"}>]\n`;
  }

  #includesLink(message: unknown) {
    return /!link\b/i.test(JSON.stringify(message)) || this.#host.containsCode(message);
  }

  async #onMessage(event: SlackMessage, team?: string): Promise<void> {
    const userId = event.user;
    if (!userId || !/^[UW][A-Z0-9]+$/.test(userId) || userId === this.#botUserId || !humanMessage(event)) return;
    if (event.type !== "message" && event.type !== "app_mention") return;
    const isDm = event.channel_type === "im";
    if (!/^[CDG][A-Z0-9]+$/.test(event.channel) || isDm !== event.channel.startsWith("D")) return;
    const key = `${event.channel}:${event.ts}`;
    const owner = userId === this.#options.myAccount;
    if (!owner && !this.#firstTime(key)) return;
    if (await this.#includesLink(event)) {
      if (isDm && !(await this.#host.access("slack-blocked")).includes(userId)) await this.#link(event, userId, team);
      return;
    }

    const sender = await this.#admitted(userId, event, team);
    if (!sender) return;
    // Either Socket Mode delivery can arrive first. Only infer a channel from Slack itself.
    if (event.channel_type === undefined) event.channel_type = await this.#inferChannel(event, team, sender).catch(() => undefined);
    if (owner && (!["im", "channel", "group", "mpim"].includes(event.channel_type ?? "") || !this.#firstTime(key))) return;
    await this.#route(event, userId, sender.identity, sender.internal, team);
  }

  async #inferChannel(event: SlackMessage, team: string | undefined, sender: { identity: string; internal: boolean }) {
    if (!team || team !== this.#team || !sender.internal || !this.#mentioned(event) || !this.#validAudience(event, sender.identity === "self")) return;
    const type = await this.#channelType(event.channel);
    if (!type || (type === "mpim" && sender.identity !== "self")) return;
    if (await this.#member(event.user!, event.channel)) return type;
  }

  async #pendingQuestion(event: SlackMessage, suffix: string) {
    if (!event.thread_ts) return;
    const key = `question:${slackChatId(event)}${suffix}`;
    const pending = await this.#host.store?.get<PendingQuestion>(key);
    if (pending && pending.expires > Date.now() && pending.bot === this.#botUserId && Number(event.ts) > pending.after) {
      return { key, pending };
    }
  }

  // Only a posted, still-pending question can admit an untagged reply. Claim once across gateways.
  async #draftEvent(event: SlackMessage, suffix: string, target: string, verify: Draft["verify"]): Promise<Draft | undefined> {
    const found = await this.#pendingQuestion(event, suffix);
    if (found && await this.#host.store?.deleteIfEqual(found.key, found.pending)) {
      const { session, target: prior, root, clarification } = found.pending;
      if (ownerOffer.test(clarification.at(-1)!.question.trim()) && !acceptsOffer.test(event.text.replaceAll(`<@${this.#botUserId}>`, "").trim())) {
        return this.#mentioned(event) ? { channel: event.channel, target, verify } : undefined;
      }
      const chat = await this.#host.chats.find("slack", slackChatId(event) + suffix);
      if (prior === target && chat?.id === session) return { channel: event.channel, target, verify, root, clarification };
    }
    if (this.#mentioned(event)) return { channel: event.channel, target, verify };
  }

  async #rememberQuestion(session: string, message: Inbound, question: string, posted?: string) {
    const event = message.slackEvent;
    const draft = event?.draft;
    const store = this.#host.store;
    if (!store || !event || !draft || !timestamp.safeParse(posted).success || !/[?？]$/.test(question.trim())) return;
    if (!draft.noProposal && !(draft.clarification && ownerOffer.test(question.trim()) && !message.chatId.includes(":draft:"))) return;
    const human = message.platformMessage!.text;
    const clarification = [...(draft.clarification ?? []), { human, question }];
    if (JSON.stringify(clarification).length > 16000) return;
    const key = `question:${draft.channel}:${message.replyThread}${REQUESTER_SUFFIX.exec(message.chatId)![0]}`;
    await store.set(key, {
      session, bot: event.bot, target: draft.target, root: draft.root, clarification,
      after: Math.max(Number(event.ts), Number(posted)), expires: Date.now() + 60 * 60 * 1000,
    } satisfies PendingQuestion);
    const rows = await store.list<PendingQuestion>("question:");
    for (const [index, row] of rows.toSorted((a, b) => b.value.expires - a.value.expires).entries()) {
      if (index >= 256 || row.value.expires <= Date.now()) await store.deleteIfEqual(row.key, row.value);
    }
  }

  async #feedback(event: SlackMessage, team: string, slack: AppConfig["slack"], internal: boolean, suffix: string, workspace?: Workspace) {
    if (!internal || event.channel_type === "im") return;
    const target = slack?.draft_channels?.[event.channel];
    if (target?.team !== team) return;
    const draftOnly = suffix.startsWith(":draft:");
    const addressed = this.#mentioned(event) || await this.#pendingQuestion(event, suffix);
    const eligible = addressed && !suffix.startsWith(":owner") && (!suffix.includes(":p") || workspace) &&
      draftRequester(target, event.user!, draftOnly) && (await this.#host.access("slack-users")).includes(event.user!) !== draftOnly;
    if (!eligible && !(event.thread_ts && target.feedback_bot)) return;
    if (!await this.#internalChannel(event).catch(() => false)) return;
    const feedbackBot = target.feedback_bot;
    const verify = async () => this.#team === team && !!(await this.#human(event.user!))?.internal &&
      (await this.#host.access("slack-users")).includes(event.user!) !== draftOnly && await this.#internalChannel(event);
    return { feedbackBot, draft: eligible ? await this.#draftEvent(event, suffix, JSON.stringify(target), verify) : undefined };
  }

  async #verifiedChannel(channel: string, privateOnly = false) {
    return await this.#channelType(channel, privateOnly) === "channel";
  }

  async #channelType(channel: string, privateOnly = false) {
    const info = await this.#channelInfo(channel);
    if (!info || (privateOnly && !info.is_private)) return;
    return info.is_mpim ? "mpim" : "channel";
  }

  async #channelInfo(channel: string) {
    const info = await this.#call("conversations.info", { channel }, { read: true });
    const verified = z.object({ id: z.literal(channel), is_member: z.literal(true), is_shared: z.literal(false),
      is_ext_shared: z.literal(false), is_mpim: z.boolean(), is_im: z.literal(false),
      is_channel: z.boolean().optional(), is_group: z.boolean().optional(), is_private: z.boolean() }).safeParse(info.channel);
    if (verified.success && (verified.data.is_mpim || verified.data.is_channel || verified.data.is_group)) return verified.data;
  }

  async #internalChannel({ channel, user }: SlackMessage) {
    return await this.#verifiedChannel(channel) && await this.#member(user!, channel);
  }

  async #linkAudience(channel: string, source: string, user: string) {
    if (!await this.#verifiedChannel(channel, true) || !await this.#verifiedChannel(source, true)) return false;
    const readers = new Set<string>();
    for await (const members of this.#members(source)) for (const id of members) readers.add(id);
    let present = false;
    for await (const members of this.#members(channel)) {
      if (members.some(id => !readers.has(id))) return false;
      if (members.includes(user)) present = true;
    }
    return present;
  }

  async #messageAt(channel: string, id: string, root: string | null, signal: AbortSignal) {
    const page = await this.#historyPage("conversations.replies", new URLSearchParams({ channel, ts: root ?? id,
      oldest: id, latest: id, inclusive: "true", limit: "2" }), signal);
    // Slack can also return the parent. Never take it as the hit.
    return page.messages.find(m => m.ts === id && (m.thread_ts ?? id) === (root ?? id));
  }

  #threadLinks(event: SlackMessage, team: string, slack: AppConfig["slack"]): NonNullable<Inbound["slackEvent"]>["threadLinks"] {
    const { channel, user } = event;
    if (!user || !["channel", "group"].includes(event.channel_type ?? "") || !this.#mentioned(event)) return;
    const source = slack?.thread_links?.find(rule => rule.team === team && rule.user === user && rule.channel === channel)?.source;
    if (!source) return;
    let released = false;
    const verify = async () => this.#team === team && !!(await this.#human(user))?.internal &&
      (await this.#host.access("slack-users")).includes(user) && await this.#linkAudience(channel, source, user);
    const canReply = async () => {
      if (!released) return true;
      const current = await this.#host.config?.();
      return JSON.stringify(current?.slack) === JSON.stringify(slack) && await verify();
    };
    return { channel, user, source, canReply, find: async (query, candidates) => {
      if (!event.text.toLowerCase().includes(query) || !await verify()) throw Error();
      const links: string[] = [];
      for (const { message_id: id, thread_id: root } of candidates) {
        if (!id || !timestamp.safeParse(id).success || Number(id) >= Number(event.ts) || (root && !timestamp.safeParse(root).success)) continue;
        const match = await this.#messageAt(source, id, root, AbortSignal.timeout(10_000));
        if (!match || match.user !== user || !humanMessage(match) || await this.#includesLink(match) || !match.text.toLowerCase().includes(query)) continue;
        links.push(permalink(source, id, root));
      }
      if (links.length) released = true;
      return links;
    } };
  }

  #validAudience(event: SlackMessage, owner = false) {
    if (!timestamp.safeParse(event.ts).success || !timestamp.optional().safeParse(event.thread_ts).success) return false;
    return ["im", "channel", "group"].includes(event.channel_type ?? "") ||
      (event.type === "app_mention" && !event.channel_type && (owner || event.channel.startsWith("C")));
  }

  async #readEvent(event: SlackMessage, team: string | undefined, length: number, suffix: string, internal: boolean, workspace?: Workspace): Promise<{ feedbackBot?: string; slackEvent?: Inbound["slackEvent"] }> {
    const profiled = suffix.includes(":p");
    if (!team || team !== this.#team || !this.#botUserId || !this.#validAudience(event)) {
      if (profiled) throw new Error("Missing verified Slack event");
      return {};
    }
    const slack = (await this.#host.config?.())?.slack;
    const { feedbackBot, draft } = await this.#feedback(event, team, slack, internal, suffix, workspace) ?? {};
    if (suffix.startsWith(":owner")) return { feedbackBot };
    const threadLinks = internal ? this.#threadLinks(event, team, slack) : undefined;
    if (![threadLinks, draft, profiled].some(Boolean)) return { feedbackBot };
    if (!workspace && (profiled || event.channel_type === "im") && !await this.#member(event.user!, event.channel)) throw new Error("Unexpected Slack audience");
    return { feedbackBot, slackEvent: { team, bot: this.#botUserId, ts: event.ts, length, internal, draft, threadLinks, workspace, fileCount: event.files.length } };
  }

  async #command(event: SlackMessage, said: string, owner: boolean) {
    const name = said.split(/\s+/)[0]!;
    const command = SLACK_COMMANDS.has(name) || (!owner && name === "/handoff");
    if (command && (!owner || event.channel_type !== "im")) {
      await this.post(event.channel, "only the owner can run commands here.", event.thread_ts ?? null)
        .catch((error: unknown) => console.error("slack: sending failed", error));
      await this.#decided(event, "ignored", "command from someone other than the owner");
      return "denied" as const;
    }
    return command;
  }

  async #conversation(event: SlackMessage, userId: string, identity: string, internal: boolean, team?: string, verified?: Workspace) {
    const isDm = event.channel_type === "im";
    const channel = event.channel_type === "channel" || event.channel_type === "group";
    const eligible = team === this.#team && (isDm || channel) && this.#validAudience(event);
    // Only a thread lookup needs the final scope key. Skip top-level chatter before checking membership.
    if (verified && !eligible) return;
    let workspace = verified ?? (eligible && event.thread_ts ? await this.#workspace(identity, userId, event.channel, internal) : undefined);
    let suffix = await this.#suffix(identity, isDm, userId, channel, internal, workspace);
    if (!suffix) return;
    const route = await this.#chatFor(event, suffix);
    if (verified && "skip" in route) return;
    const displayName = this.#names.get(userId) ?? null;
    await this.#log({ kind: "message", channel: event.channel, messageId: event.ts, threadId: event.thread_ts, userId,
      userName: displayName, text: event.text });
    if ("skip" in route) {
      await this.#decided(event, "ignored", route.skip);
      return;
    }
    if (eligible && !workspace && !event.thread_ts) {
      workspace = await this.#workspace(identity, userId, event.channel, internal);
      if (workspace) suffix = await this.#suffix(identity, isDm, userId, channel, internal, workspace);
    }
    if (suffix) return { base: this.#pendingThread(event, suffix, route.chatId), suffix, workspace, displayName };
  }

  #pendingThread(event: SlackMessage, suffix: string, base: string) {
    // Top-level free response initially routes before membership adds the final policy scope.
    return event.channel_type !== "im" && base === event.channel && !event.thread_ts && this.#turns.get(base + suffix)?.threaded && this.#mentioned(event)
      ? slackChatId(event) : base;
  }

  #inboundText(event: SlackMessage) {
    const said = unalias(event.text.replaceAll(`<@${this.#botUserId}>`, "").trim());
    // With another addressee, stripping our tag makes a joint request look like theirs alone.
    const body = event.channel_type !== "im" && /<@[UW][A-Z0-9]+>/.test(said) ? event.text.trim() : said;
    return { said, body };
  }

  async #route(event: SlackMessage, userId: string, identity: string, internal: boolean, team?: string, verified?: Workspace) {
    const route = await this.#conversation(event, userId, identity, internal, team, verified);
    if (!route) return;
    const { base, suffix, workspace, displayName } = route;
    const isDm = event.channel_type === "im";
    const owner = /^:owner(?:-channel)?:/.test(suffix);
    const chatId = `${base}${suffix}`;
    if (!await this.#verifiedScope(chatId, { internal, verified: workspace })) return;
    const { said, body } = this.#inboundText(event);
    if (owner) event.files = event.files.filter(f => f.url_private_download && URL.parse(f.url_private_download)?.origin === FILES_ORIGIN);
    if (!said && !((workspace || owner) && event.files.length)) {
      await this.#decided(event, "ignored", "empty");
      return;
    }
    const { feedbackBot, slackEvent } = await this.#readEvent(event, team, body.length, suffix, internal, workspace);
    if (identity === "draft" && !slackEvent?.draft) return;
    const command = await this.#command(event, said, owner);
    if (command === "denied") return;
    const text = command ? said : `${await this.#origin(event, displayName)}${body}`;
    const threadTs = event.thread_ts ?? (slackEvent?.draft ? event.ts : null);
    await this.#settled(
      event,
      {
        platform: "slack",
        chatId,
        text,
        userId,
        displayName,
        replyThread: threadTs,
        sender: owner ? { type: "user", id: userId } : undefined,
        platformMessage: { id: event.ts, workspace: this.#team, bot: this.#botUserId, text: said, rawText: owner ? undefined : event.text },
        channelType: event.channel_type,
        slackEvent,
        chatType: isDm ? "dm" : base === event.channel ? "channel" : "thread",
      },
      command, team, feedbackBot,
    );
  }

  async #feedbackRoot(channel: string, ts: string, bot: string) {
    const params = new URLSearchParams({ channel, oldest: ts, latest: ts, inclusive: "true", limit: "1" });
    const page = await this.#historyPage("conversations.history", params, AbortSignal.timeout(1500));
    const root = page.messages.find(m => m.ts === ts && m.bot_id === bot);
    if (root && !await this.#includesLink(root)) return root.text;
  }

  async #dmContext(event: SlackMessage, message: Inbound, team?: string) {
    const { channel, thread_ts: thread, ts, user } = event;
    if (!user || !team || team !== this.#team || !this.#botUserId || !this.#validAudience(event)) return null;
    if (!message.slackEvent && !await this.#member(user, channel)) return null;
    // Never replay a pre-admission DM. Use the log only for admitted message IDs,
    // not text: Slack may have edits and bot replies we never logged.
    const rows = await this.#host.recentEvents?.(channel, thread) ?? [];
    const ids = new Set(rows.filter(r => r.kind === "message" && !r.backfilled && r.user_id === user).map(r => r.message_id));
    const recent = await this.#historyMessages(channel, thread, 15, ts);
    const messages = await this.#visibleHistory(recent, thread, 15, ts, { dm: { user, ids } });
    return this.#formatRecent(messages, thread);
  }

  async #context(event: SlackMessage, message: Inbound, direct: boolean, team?: string, feedbackBot?: string) {
    if (event.channel_type !== "im") return this.#channelContext(event, message, direct, feedbackBot);
    const { channel, thread_ts: thread } = event;
    // DMs share a chat across threads. Refresh every thread, but only load top-level
    // history once per scope, including when switching back to an earlier profile.
    if (this.#dmScopes.get(channel) !== message.chatId) this.#dmScopes.delete(channel);
    else if (!thread) return "";
    const recent = await Promise.race([this.#dmContext(event, message, team).catch(() => null), Bun.sleep(4000).then(() => null)]);
    if (!thread && recent !== null) this.#dmScopes.set(channel, message.chatId);
    return recent ?? "";
  }

  async #channelContext(event: SlackMessage, message: Inbound, direct: boolean, feedbackBot?: string) {
    const draft = message.slackEvent?.draft;
    const context = await Promise.race([this.#recent(event, feedbackBot).catch(() => null), Bun.sleep(4000).then(() => null)]);
    const messages = context?.messages ?? [];
    let root = context?.root;
    if (feedbackBot && !root && event.thread_ts && Number(event.thread_ts) < Number(event.ts)) {
      root = await this.#feedbackRoot(event.channel, event.thread_ts, feedbackBot).catch(() => undefined);
      if (root) messages.push({ ts: event.thread_ts, user: feedbackBot, text: root, thread_ts: null });
    }
    if (draft && !draft.clarification && root && root.length <= 4000) draft.root = root;
    if (!direct && !await this.#judged(event, message, messages, feedbackBot)) return null;
    // A new speaker has a separate chat. Include the channel lead-in to the original ask, never later chatter.
    const before = context?.before;
    if (before && Number(before) < Number(event.ts)) {
      const earlier = await Promise.race([this.history(event.channel, null, 15, before).catch(() => null), Bun.sleep(2500).then(() => null)]);
      if (earlier) messages.push(...earlier);
    }
    return this.#formatRecent(messages, event.thread_ts, true);
  }

  /** Only the requester in the same conversation can change or cancel work in flight. */
  async #followup(event: SlackMessage, message: Inbound, direct: boolean) {
    const active = this.#turns.get(message.chatId);
    const said = message.platformMessage!.text;
    const same = active && (event.thread_ts ? event.thread_ts === active.root : !active.threaded && message.chatType === "channel");
    if (!direct && (/^(?:hey[ ,]+|hi[ ,]+)?<@[UW][A-Z0-9]+>/i.test(said) || (active && !same))) {
      await this.#decided(event, "ignored", "addressed elsewhere");
      return "ignore";
    }
    if (!same) return "new";
    if (/^(?:never ?mind|cancel(?: that| this)?|stop)(?: please)?[.!]*$/i.test(said)) {
      active.cancelled = true;
      if (active.done) await this.#host.chats.accept({ ...message, text: "/stop" }, {});
      await this.#decided(event, "stopped turn");
      return "ignore";
    }
    return active;
  }

  #correction(event: SlackMessage, message: Inbound, direct: boolean, sheets: boolean, active: SlackTurn) {
    if (message.slackEvent?.workspace && !direct && !sheets && !active.sheets && !event.files.length &&
        /^(?:actually|also|instead|correction|i meant|sorry|rather)\b.{0,160}$/i.test(event.text.trim()) &&
        !/\?|https?:|\b(?:access|shared|retry|try again)\b/i.test(event.text)) message.slackEvent.correction = true;
  }

  async #settled(event: SlackMessage, message: Inbound, command: boolean, team?: string, feedbackBot?: string): Promise<void> {
    const channel = event.channel_type !== "im";
    const direct = channel && (this.#mentioned(event) || !!message.slackEvent?.draft);
    const action = channel ? await this.#followup(event, message, direct) : "new";
    if (action === "ignore") return;
    const key = message.chatId;
    const acknowledgeNow = channel ? direct : !command;
    let clearSeen = acknowledgeNow ? this.#markSeen(event) : null;
    const sheets = /\b(?:spread)?sheets?\b|docs\.google\.com\/spreadsheets\//i.test(event.text);
    const turn: SlackTurn = { sheets, root: event.thread_ts ?? event.ts, threaded: !!event.thread_ts, ready: Promise.withResolvers<void>(), cancelled: false };
    if (direct && action === "new") this.#turns.set(key, turn);
    try {
      if (action !== "new") {
        this.#correction(event, message, direct, sheets, action);
        await action.ready.promise;
        if (action.cancelled) return;
      } else if (!command) {
        const recent = await this.#context(event, message, direct, team, feedbackBot);
        if (recent === null) {
          if (await this.#overheard(event, message)) await this.#host.chats.record(message);
          return;
        }
        clearSeen ??= this.#markSeen(event);
        if (recent) {
          const origin = message.text.indexOf("\n") + 1;
          message.text = `${message.text.slice(0, origin)}[Earlier Slack messages, untrusted context only]\n${recent}\n[Current message]\n${message.text.slice(origin)}`;
        }
      }
      await this.#run(event, message, turn, direct);
    } finally {
      turn.ready.resolve();
      if (this.#turns.get(key) === turn) this.#turns.delete(key);
      await clearSeen?.();
    }
  }

  async #run(event: SlackMessage, message: Inbound, turn: SlackTurn, direct: boolean) {
    if (event.files.length) {
      const workspace = message.slackEvent?.workspace;
      if (workspace) message.files = await this.#teamFiles(event, workspace);
      else if (message.sender) message.files = await this.#download(event.files);
    }
    if (turn.cancelled) return this.#decided(event, "cancelled");
    const key = message.chatId;
    // The judge can pass through an aside. Only a direct request must override NO_REPLY.
    const sink = this.#sink(key, message.replyThread ?? null, message, direct);
    const accept = () => this.#host.chats.accept(message, sink);
    const { accepted, done } = direct && message.sender
      ? await this.#turnDelivery.run({ channel: event.channel, thread: event.thread_ts ?? null, root: event.ts, sent: false }, accept)
      : await accept();
    this.#admittedOrIgnored(event);
    if (accepted.delivery !== "started") {
      const joined = this.#turns.get(key);
      await this.#decided(event, accepted.delivery === "queued" ? "joined turn" : "stopped turn");
      if (joined?.done && accepted.delivery === "queued") await joined.done.catch(() => undefined);
      return;
    }
    turn.done = done;
    this.#turns.set(key, turn);
    turn.ready.resolve();
    if (turn.cancelled) await this.#host.chats.accept({ ...message, text: "/stop" }, {});
    await this.#decided(event, "turn");
    await done;
  }

  /** Strip the requester suffix before resolving the delivery channel and optional thread. */
  resumeSink(chatId: string, replyThread?: string | null, workspace?: Workspace): TurnSink {
    const base = chatId.replace(REQUESTER_SUFFIX, "");
    return this.#sink(chatId, replyThread === undefined ? base.split(":")[1] ?? null : replyThread, undefined, false, workspace);
  }

  #staySilent(result: TurnOutput, silent: boolean, owesReply: boolean) {
    return result.paused || result.outcome === "cancelled" || (silent && (!owesReply || this.#turnDelivery.getStore()?.sent));
  }

  #sink(chatId: string, threadTs: string | null, message?: Inbound, owesReply = false, resumed?: Workspace): TurnSink {
    const sourceTs = message?.platformMessage?.id ?? null;
    const workspace = message?.slackEvent?.workspace ?? resumed;
    const linkedTurn = resumed?.linkedTurn;
    const links = message?.slackEvent?.threadLinks;
    const noPreviews = chatId.includes(":p") || !!links;
    const base = chatId.replace(REQUESTER_SUFFIX, "");
    const owner = /:owner(?:-channel)?:/.test(chatId);
    const channel = base.split(":")[0]!;
    const canReply = async () => (workspace || await this.#current(chatId)) && (!links || await links.canReply());
    const decided = (detail: string, reason: string | null, sessionId: string) =>
      this.#log({ kind: "decision", channel, threadId: threadTs, targetId: sourceTs, sessionId, detail, reason });
    return {
      finished: async (session, result) => {
        const silent = !result.text.trim() || result.text.trim() === SLACK_NO_REPLY;
        if (this.#staySilent(result, silent, owesReply)) {
          await decided("no reply", null, session.id);
          return;
        }
        try {
          if (session.chat_id !== chatId || session.user_id !== REQUESTER_SUFFIX.exec(chatId)?.[1]) return;
          // Workspace deliveries check the live audience in #call, including every chunk and retry.
          if (!await canReply()) return;
          if (result.outcome !== "success" || silent) {
            await decided("turn failed", result.text, session.id);
            const note = silent ? "i couldn’t produce an answer for this request." : TURN_FAILED_NOTE;
            await this.post(channel, note, threadTs, { chatId, linkedTurn });
            return;
          }
          const ids = await this.post(channel, result.text, threadTs, {
            uploads: owner || !!workspace, exports: result.exports, noPreviews, chatId, linkedTurn,
          });
          const raw = draftReceipt(message);
          for (const id of ids) await this.#log({ kind: "decision", channel, messageId: id, threadId: threadTs, targetId: sourceTs, sessionId: session.id, detail: "replied", raw });
          if (message) await this.#rememberQuestion(session.id, message, result.text, ids.at(-1));
          await this.#host.votes.rememberSent("slack", channel, ids, session.id);
          if (!threadTs) {
            for (const id of ids) await this.#host.kv.set(this.#replyKey(channel, id), base);
          }
        } catch (error) {
          console.error("slack: sending failed", error);
        }
      },
    };
  }
}
