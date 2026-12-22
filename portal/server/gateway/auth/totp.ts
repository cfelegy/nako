import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer | null {
  const clean = input.replace(/[\s=-]+/g, "").toUpperCase();
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return out.length > 0 ? Buffer.from(out) : null;
}

type TotpParams = {
  secret: Buffer;
  algorithm: "sha1" | "sha256" | "sha512";
  digits: number;
  period: number;
};

const ALGORITHMS: Record<string, TotpParams["algorithm"]> = {
  sha1: "sha1",
  sha256: "sha256",
  sha512: "sha512",
};

function parseOtpAuthUri(raw: string): TotpParams | null {
  const url = URL.parse(raw);
  if (!url || url.hostname.toLowerCase() !== "totp") return null;
  const secret = decodeBase32(url.searchParams.get("secret") ?? "");
  const algorithm = ALGORITHMS[(url.searchParams.get("algorithm") ?? "sha1").toLowerCase()];
  const digits = Number(url.searchParams.get("digits") ?? "6");
  const period = Number(url.searchParams.get("period") ?? "30");
  if (!secret || !algorithm) return null;
  if (!Number.isInteger(digits) || digits < 4 || digits > 10) return null;
  if (!Number.isInteger(period) || period < 1 || period > 300) return null;
  return { secret, algorithm, digits, period };
}

function parseTotpSpec(spec: string): TotpParams | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  if (/^otpauth:\/\//i.test(trimmed)) return parseOtpAuthUri(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  const secret = decodeBase32(trimmed);
  return secret ? { secret, algorithm: "sha1", digits: 6, period: 30 } : null;
}

/** Generate a standard RFC 6238 TOTP code in memory, or null for unsupported formats (e.g. steam://). */
export function generateTotp(spec: string, nowMs = Date.now()): { code: string; remainingMs: number; periodMs: number } | null {
  const params = parseTotpSpec(spec);
  if (!params) return null;
  const periodMs = params.period * 1000;
  const counter = Math.floor(nowMs / periodMs);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac(params.algorithm, params.secret).update(buf).digest();
  const lastByte = hmac[hmac.length - 1];
  if (lastByte === undefined) return null;
  const offset = lastByte & 0x0f;
  const b0 = hmac[offset];
  const b1 = hmac[offset + 1];
  const b2 = hmac[offset + 2];
  const b3 = hmac[offset + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return null;
  const binary =
    ((b0 & 0x7f) << 24) |
    ((b1 & 0xff) << 16) |
    ((b2 & 0xff) << 8) |
    (b3 & 0xff);
  const code = String(binary % 10 ** params.digits).padStart(params.digits, "0");
  const remainingMs = periodMs - (nowMs % periodMs);
  return { code, remainingMs, periodMs };
}
