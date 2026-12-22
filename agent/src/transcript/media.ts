/** MEDIA:/path and attached-image parsing for agent transports and the Portal server. */

export const EXTS = [
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "svg", "mp4", "mov", "avi", "mkv", "webm", "3gp",
  "mp3", "m2a", "wav", "ogg", "opus", "m4a", "flac", "pdf", "docx", "doc", "odt", "rtf", "txt", "md",
  "epub", "xlsx", "xls", "ods", "csv", "tsv", "json", "xml", "yaml", "yml", "kmz", "kml", "geojson", "gpx",
  "pptx", "ppt", "odp", "key", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "apk", "ipa", "html", "htm",
].toSorted((a, b) => b.length - a.length);

export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);

const QUOTED = "`[^`\\n]+`|\"[^\"\\n]+\"|'[^'\\n]+'";
const ROOT = "(?:~\\/|\\/|[A-Za-z]:[\\\\/])";

/** A MEDIA: tag anywhere in a line ending at a known extension, or a whole line holding just the tag. */
export const MEDIA = new RegExp(
  `MEDIA:[^\\S\\n]*(?<path>${QUOTED}|${ROOT}[^\\n]*?\\.(?:${EXTS.join("|")}))`
    + `(?=(?:\\s|[\`"'*_,;:)\\]}\\[])|MEDIA:|\\.(?:\\s|$)|$)`
    + `|^MEDIA:(?<line>${ROOT}[^\\n]+?)[^\\S\\n]*$`,
  "gim",
);

/** Attached image markers written into user turns. */
export const USER_IMAGE = new RegExp(`\\[Image attached at: (?<hint>[^\\n\\]]+)\\]|^@image:(?<ref>${QUOTED}|\\S+)[^\\S\\n]*$`, "gm");

/** Fenced blocks and inline code hold examples, never deliveries. */
const CODE = /```[\s\S]*?(?:```|$)|(?<!MEDIA:)(?<!@image:)`[^`\n]*`/g;
const PLACEHOLDER = /^\[(?:screenshot|image)\][^\S\n]*$/gm;
const HAS_MEDIA = /media:/i;

export function unquoteMediaPath(value: string): string {
  const trimmed = value.trim();
  const first = trimmed[0];
  return trimmed.length > 1 && first !== undefined && "`\"'".includes(first) && trimmed.at(-1) === first
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

const masked = (text: string) => text.replace(CODE, (m) => " ".repeat(m.length));

export function isImage(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && IMAGE_EXTS.has(path.slice(dot + 1).toLowerCase());
}

export const isHtml = (path: string): boolean => /\.html?$/i.test(path);

type Found = { start: number; end: number; path: string };

function find(text: string, pattern: RegExp, group: (g: Record<string, string | undefined>) => string | undefined): Found[] {
  return [...masked(text).matchAll(pattern)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    path: unquoteMediaPath(group(m.groups ?? {}) ?? ""),
  }));
}

function cut(text: string, found: Found[]): string {
  let out = text;
  for (const f of found.toReversed()) {
    const after = out.slice(f.end);
    const before = /^[,.;:)]/.test(after) ? out.slice(0, f.start).replace(/[^\S\n]+$/, "") : out.slice(0, f.start);
    out = before + after;
  }
  return out.replace(/[^\S\n]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

export const TEAM_EXPORT = /^\/team-exports\/([a-zA-Z0-9_-]{1,120})\/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,119})$/;

export function hasMediaLine(text: string, path: string): boolean {
  return masked(text).split(/\r?\n/).includes(`MEDIA:${path}`);
}

export function mediaPaths(text: unknown): string[] {
  if (typeof text !== "string" || !text) return [];
  return Array.from(masked(text).matchAll(MEDIA), (m) => unquoteMediaPath(m.groups!.path ?? m.groups!.line!));
}

export function userImagePaths(text: unknown): string[] {
  if (typeof text !== "string" || !text) return [];
  return Array.from(masked(text).matchAll(USER_IMAGE), (m) => unquoteMediaPath(m.groups!.hint ?? m.groups!.ref!));
}

/** Every path a transcript shows: anything a reply delivered, and images a user attached. */
export function shownFiles(messages: unknown): Set<string> {
  const paths = new Set<string>();
  if (!Array.isArray(messages)) return paths;
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const row = message as Record<string, unknown>;
    if (row.role === "assistant") for (const p of mediaPaths(row.text)) paths.add(p);
    else if (row.role === "user") for (const p of userImagePaths(row.text)) if (isImage(p)) paths.add(p);
  }
  return paths;
}

/** A reply without its MEDIA: tags, and the unique files they deliver. */
export function splitReply(text: string): { body: string; files: string[] } {
  if (!HAS_MEDIA.test(text)) return { body: text.replace(/[^\S\n]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim(), files: [] };
  const found = find(text, MEDIA, (g) => g.path || g.line);
  return { body: cut(text, found), files: [...new Set(found.map((f) => f.path))] };
}

/** Clipboard text never contains secret placeholders or media control lines, even in code. */
export function copyReplyText(text: string): string {
  const clean = text.replace(/^[^\S\n]*(?:SECRET|MEDIA):[^\n]*(?:\n|$)/gim, "");
  return splitReply(clean).body.replace(/\n{3,}/g, "\n\n").trim();
}

function withoutTurnContext(text: string): string {
  const placeholders = [...text.matchAll(PLACEHOLDER)];
  const last = placeholders.at(-1);
  return last ? text.slice(0, last.index + last[0].length) : text;
}

/** A user turn without attached-image hints and placeholders, plus the images they name. */
export function splitUserTurn(text: string): { body: string; images: string[] } {
  const found = find(text, USER_IMAGE, (g) => g.hint || g.ref).filter((f) => isImage(f.path));
  if (!found.length) return { body: text, images: [] };
  const typed = withoutTurnContext(text);
  const body = cut(typed, found.filter((f) => f.end <= typed.length)).replace(PLACEHOLDER, "").replace(/\n{3,}/g, "\n\n").trim();
  return { body, images: [...new Set(found.map((f) => f.path))] };
}
