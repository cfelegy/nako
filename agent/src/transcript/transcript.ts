/** Pure transcript projections shared by the agent thread pager and portal server. */
import { MEDIA } from "./media.ts";
import { splitSignOff } from "./signoff.ts";

export { splitSignOff };

export type Row = Record<string, unknown>;

const isRecord = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
const squash = (text: string) => text.trim().replace(/\s+/g, " ");
const trimLines = (text: string) => (text ? text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : []);

export const PUBLISHED_KINDS = new Set<string | null | undefined>([null, undefined, "steer", "failed_turn"]);
export const SILENCE_MARKERS = new Set(["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY"]);
export const ANSWERABLE = new Set<string | null | undefined>(["approval", "clarify", "secret"]);
export const PREVIEW_CHARS = 280;
export const PAGE_MESSAGES = 30;
export const SHOWN_FIELDS = [
  "role", "text", "row_id", "timestamp", "reasoning", "label", "post", "ended", "steered",
  "sender", "origin", "name", "context", "tool_call_id",
] as const;

export const CRON_DELIVERY = /^\[Cron delivery: ([^\]\n]+)\]?\n?/;
export const STEER_ORIGIN = /^Gateway message origin \([^)\n]*\):\n\{[^\n]*\}\n(?:Do not guess[^\n]*\n)?\n*/gm;
export const RESTATED = /^\[STILL IN PROGRESS\b[^\]]*\]\s*/;
export const FROM_THREAD = /^\[From another thread, not typed by the user: "([^"\n]*)" \(session ([\w.-]{1,120})\)\]\n+/;
export const FROM_THREAD_PREVIEW = /^\[From another thread, not typed by the user: [^\]]*(?:\]\s*|$)/g;
export const SESSION_ID = /^[\w.-]{1,120}$/;
export const SECRET_LINE = /^[^\S\n]*SECRET:([A-Za-z_][A-Za-z0-9_]{0,63})[^\S\n]*$/gm;
export const SETUP_STEP = /^(\w+=\S*|cd\s|source\s|export\s|\.\s)/;

const rowField = (message: unknown, key: string): unknown => (isRecord(message) ? message[key] : undefined);
const roleOf = (message: unknown) => rowField(message, "role");
const textOf = (message: unknown) => {
  const v = rowField(message, "text");
  return typeof v === "string" ? v : "";
};

export function processLabel(command: unknown): string {
  const text = typeof command === "string" ? command : String(command ?? "");
  const steps = text.split(/;|&&|\n/).map((s) => s.trim()).filter(Boolean);
  const doing = steps.find((s) => !SETUP_STEP.test(s));
  return squash(doing ?? steps[0] ?? text);
}

export function page(
  messages: unknown,
  { before = null, since = null, limit = PAGE_MESSAGES }: { before?: number | null; since?: number | null; limit?: number } = {},
): [number, unknown[]] {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  const total = messages.length;
  if (since !== null) {
    const start = Math.min(Math.max(since, 0), total);
    return [start, messages.slice(start)];
  }
  const end = before === null ? total : Math.min(Math.max(before, 0), total);
  let start = end, seen = 0;
  while (start > 0 && seen < limit) {
    start -= 1;
    if (roleOf(messages[start]) !== "tool") seen += 1;
  }
  return [start, messages.slice(start, end)];
}

export function forApp(message: unknown): Row {
  if (!isRecord(message)) return {};
  // Project control changes as notices only after filtering private prompts and replies.
  if (message.display_kind === "dive_handoff") {
    return { role: "user", row_id: message.row_id, timestamp: message.timestamp, text: message.text, origin: { type: "dive_handoff", id: null } };
  }
  const out: Row = {};
  for (const key of SHOWN_FIELDS) {
    if (Object.hasOwn(message, key) && !(key === "timestamp" && message.role === "tool")) out[key] = message[key];
  }
  return out;
}

export const isSilenceMarker = (text: unknown) =>
  typeof text === "string" && SILENCE_MARKERS.has(splitSignOff(text)[0].toUpperCase().split(/\s+/).join(" "));

export function withoutQuietReplies(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  const out: unknown[] = [];
  let ownNotice = false;
  for (const message of messages) {
    const r = roleOf(message);
    if (r === "user") ownNotice = !PUBLISHED_KINDS.has(rowField(message, "display_kind") as string | null | undefined);
    else if (r === "assistant" && ownNotice && isSilenceMarker(textOf(message))) continue;
    out.push(message);
  }
  return out;
}

export function isShown(message: unknown): boolean {
  const r = roleOf(message);
  if (r === "tool" || (r === "assistant" && rowField(message, "display_kind") === "dive_handoff")) return true;
  if (r !== "user" && r !== "assistant") return false;
  if (!PUBLISHED_KINDS.has(rowField(message, "display_kind") as string | null | undefined)) return false;
  return textOf(message).trim() !== "" || r === "assistant";
}

export function requestView(request: unknown) {
  const r = isRecord(request) ? request : {};
  const method = r.method as string | null | undefined;
  return { id: r.id, method, params: r.params, answerable: ANSWERABLE.has(method) };
}

export function withoutSignOff(message: unknown): unknown {
  if (!isRecord(message) || message.role !== "assistant" || !message.text) return message;
  return { ...message, text: splitSignOff(message.text)[0] };
}

const HEADING = /^\s*#{1,6}\s+/;
const MARKS = /[`*_>|]+/g;
const BEFORE_PUNCT = /\s+([,.;:)])/g;
const LINK = /\[([^\]]*)\]\([^)]*\)/g;

export function preview(text: unknown, limit: number = PREVIEW_CHARS): string {
  const clean = splitSignOff(text)[0];
  const shared = Array.from(clean.matchAll(SECRET_LINE), (m) => m[1]!);
  const marked = clean.replace(MEDIA, "").replace(SECRET_LINE, "\0");
  const lines = trimLines(marked).map((line) => line.replace(HEADING, ""));
  let plain = lines.join(" ").replace(MARKS, "");
  for (const name of shared) plain = plain.replace("\0", () => name);
  plain = plain.replace(BEFORE_PUNCT, "$1").replace(LINK, "$1");
  plain = squash(plain);
  const chars = Array.from(plain);
  return chars.length <= limit ? plain : `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

export function withoutSteerOrigin(message: unknown): unknown {
  if (!isRecord(message) || message.role !== "user" || typeof message.text !== "string" || !message.text) return message;
  let row: Row = message;
  if (row.display_kind === "steer") row = { ...row, steered: true };
  let notes = 0;
  const text = (row.text as string).replace(STEER_ORIGIN, () => {
    notes++;
    return "";
  });
  return notes ? { ...row, text: text.trim() } : row;
}

export function withoutRestated(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  const out: unknown[] = [];
  for (let message of messages) {
    const text = textOf(message);
    const match = roleOf(message) === "user" ? RESTATED.exec(text) : null;
    if (match && isRecord(message)) {
      message = fromThread({ ...message, text: text.slice(match[0].length).trim() });
      const cleaned = textOf(message);
      const sent = out.findLast((m) => roleOf(m) === "user");
      if (sent !== undefined && textOf(sent).trim() === cleaned) continue;
    }
    out.push(message);
  }
  return out;
}

export function markTurnEnds(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  const out: unknown[] = [];
  let clear = true;
  for (let message of messages.toReversed()) {
    if (rowField(message, "display_kind") === "dive_handoff") {
      out.push(message);
      continue;
    }
    const r = roleOf(message);
    const text = textOf(message).trim();
    if (r === "assistant" && text && clear && isRecord(message)) message = { ...message, ended: true };
    if (r === "user") clear = true;
    else if (r === "tool" || text) clear = false;
    out.push(message);
  }
  return out.toReversed();
}

export function markPosts(messages: unknown, inTurn = false): unknown[] {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  const out: unknown[] = [];
  messages.forEach((original, i) => {
    let message = original;
    const r = roleOf(message);
    if (r === "user") inTurn = true;
    else if (r === "assistant") {
      if (!inTurn && textOf(message).trim() && isRecord(message)) message = { ...message, post: true };
      const following = i + 1 < messages.length ? messages[i + 1] : null;
      if (following === null || roleOf(following) !== "tool") inTurn = false;
    }
    out.push(message);
  });
  return out;
}

export function progressView(progress: unknown) {
  const values = (value: unknown) => {
    if (value instanceof Map) return [...value.values()];
    if (isRecord(value)) return Object.values(value);
    return [];
  };
  const p = isRecord(progress) ? progress : {};
  return { messages: values(p.messages), tools: values(p.tools) };
}

export function asNotification(message: unknown): unknown {
  const text = textOf(message);
  const match = roleOf(message) === "user" ? CRON_DELIVERY.exec(text) : null;
  if (!match || !isRecord(message)) return message;
  return { ...message, role: "assistant", label: match[1]!.trim(), text: text.slice(match[0].length).trim() };
}

export function fromThreadLine(session: unknown, title: unknown): string {
  const name = Array.from(squash(title ? String(title) : "").replaceAll('"', "'")).slice(0, 80).join("") || "untitled";
  return `[From another thread, not typed by the user: "${name}" (session ${String(session ?? "")})]\n\n`;
}

export function fromThread(message: unknown): unknown {
  const text = textOf(message);
  const match = roleOf(message) === "user" ? FROM_THREAD.exec(text) : null;
  if (!match || !isRecord(message)) return message;
  return { ...message, text: text.slice(match[0].length).trim(), sender: { session: match[2], title: match[1] } };
}

export function openedMessages(messages: unknown, { posts = false, results = false }: { posts?: boolean; results?: boolean } = {}) {
  if (!Array.isArray(messages)) throw new TypeError("messages must be an array");
  let rows: unknown[] = messages;
  if (!results) {
    rows = rows.map((m) => {
      if (!isRecord(m) || !Object.hasOwn(m, "result")) return m;
      const { result: _, ...rest } = m;
      return rest;
    });
  }
  if (posts) rows = markPosts(rows);
  rows = markTurnEnds(withoutQuietReplies(rows));
  return withoutRestated(rows.filter(isShown).map((m) => withoutSignOff(asNotification(fromThread(withoutSteerOrigin(m))))));
}
