/** Zero-dependency shared error and string/object helpers across agent and portal. */

/** Invalid user or request input; mapped to HTTP 400 `{ error }`. */
export class BadRequestError extends Error {
  override name = "BadRequestError";
}

export type JsonObject = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

export function squash(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function trimLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
}
