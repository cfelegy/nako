/** Outgoing chat text as the Slack and Discord connections split and attach it. */
import { existsSync, statSync } from "node:fs";
import { unquoteMediaPath } from "../../../../agent/src/transcript/media.ts";

/** Generic failure notice for a shared chat, without the underlying error details. */
export const TURN_FAILED_NOTE = "something went wrong on my end, try again in a minute.";
const MEDIA_LINE_RE = /^\s*MEDIA:\s*(.+?)\s*$/;

/** Splits `MEDIA:/path/to/file` lines out of outgoing chat text so transports can upload them as attachments. */
export function extractMediaLines(text: string): { text: string; media: string[] } {
  const kept: string[] = [];
  const media: string[] = [];
  for (const line of text.split("\n")) {
    const match = MEDIA_LINE_RE.exec(line);
    if (match) {
      const raw = unquoteMediaPath(match[1]!);
      if (raw && existsSync(raw) && statSync(raw).isFile()) {
        media.push(raw);
        continue;
      }
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), media };
}

/** Splits text into pieces of at most `limit` characters, preferring line, then word, breaks. */
export function chunkText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.trim() || chunks.length === 0) chunks.push(rest);
  return chunks;
}
