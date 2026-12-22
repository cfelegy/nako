/** Shared error types and small runtime guards for the portal server. */
import { BadRequestError, isRecord, squash, trimLines, type JsonObject } from "../../agent/src/errors.ts";

export { BadRequestError, isRecord, squash, trimLines, type JsonObject };

/** An agent RPC exceeded its timeout; mapped to HTTP 504. */
export class GatewayTimeoutError extends Error {
  override name = "GatewayTimeoutError";
}

export function asRecord(value: unknown, message = "body is not an object"): JsonObject {
  if (!isRecord(value)) throw new BadRequestError(message);
  return value;
}

const B64_STD = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeBase64(text: unknown, message = "malformed base64"): Uint8Array {
  if (typeof text !== "string") throw new BadRequestError(message);
  const compact = text.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !B64_STD.test(compact)) throw new BadRequestError(message);
  return new Uint8Array(Buffer.from(compact, "base64"));
}

export function decodeBase64Url(text: unknown, message = "malformed base64url"): Uint8Array {
  if (typeof text !== "string") throw new BadRequestError(message);
  const compact = text.replace(/\s+/g, "").replaceAll("-", "+").replaceAll("_", "/");
  if (compact.length % 4 === 1) throw new BadRequestError(message);
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  if (!B64_STD.test(padded)) throw new BadRequestError(message);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

/** Scrub sensitive values before a backend error reaches HTTP responses or logs. */
export function scrubSecretMessage(message: string, values: unknown[]): string {
  const needles = new Set<string>();
  function collect(value: unknown) {
    if (value == null) return;
    if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
    else {
      const text = String(value);
      if (text) needles.add(text);
      if (typeof value === "string" && text) {
        if (text.trim()) needles.add(text.trim());
        needles.add(JSON.stringify(text).slice(1, -1));
      }
    }
  }
  values.forEach(collect);
  if (!needles.size) return message;
  const pattern = [...needles].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return message.replace(new RegExp(pattern, "g"), "[redacted]");
}

export async function privateWrite<T>(work: () => Promise<T>, ...values: unknown[]): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BadRequestError) throw new BadRequestError(scrubSecretMessage(error.message, values));
    throw error;
  }
}
