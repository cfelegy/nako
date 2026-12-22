/** WebAuthn passkey verification (ES256 and RS256). */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { CborError, CborMap, decode, loads as loadsCbor } from "./cbor.ts";
import { BadRequestError, decodeBase64Url, isRecord } from "./errors.ts";

const ES256 = -7;
const RS256 = -257;
export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

const fail = (message: string): never => {
  throw new BadRequestError(message);
};

export const b64url = (data: Uint8Array) => Buffer.from(data).toString("base64url");

export function unb64url(text: unknown): Uint8Array {
  return decodeBase64Url(text, "malformed base64url");
}

export const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

function clientData(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return fail("client data is not JSON");
  }
}

export function checkClientData(raw: Uint8Array, ceremony: string, challenge: Uint8Array, origins: Set<string>) {
  const client = clientData(raw);
  if (!isRecord(client)) return fail("client data is not an object");
  if (client.type !== ceremony) fail("wrong ceremony type");
  if (!equal(unb64url(typeof client.challenge === "string" ? client.challenge : ""), challenge)) fail("challenge mismatch");
  const origin = client.origin;
  if (typeof origin !== "string" || !origins.has(origin)) fail("origin mismatch");
  if (client.crossOrigin) fail("cross-origin ceremony");
}

export function parseAuthData(raw: Uint8Array) {
  if (raw.length < 37) fail("authenticator data too short");
  const flags = raw[32]!;
  const signCount = new DataView(raw.buffer, raw.byteOffset + 33, 4).getUint32(0);
  if (flags & FLAG_AT) {
    if (raw.length < 55) fail("attested credential data too short");
    const length = (raw[53]! << 8) | raw[54]!;
    if (raw.length < 55 + length) fail("credential id truncated");
    let key;
    try {
      [key] = decode(raw, 55 + length);
    } catch (error) {
      if (error instanceof CborError) fail("malformed credential public key");
      throw error;
    }
    if (!(key instanceof CborMap)) fail("credential public key is not a COSE map");
  }
  return { rpIdHash: raw.slice(0, 32), flags, signCount };
}

const isNum = (value: unknown, want: number) =>
  (typeof value === "number" || typeof value === "bigint") && Number(value) === want;
const big = (bytes: Uint8Array) => (bytes.length ? BigInt(`0x${Buffer.from(bytes).toString("hex")}`) : 0n);
const P256 = { p: 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n, b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn };

export function publicKey(cose: CborMap): KeyObject {
  const bytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array;
  if (isNum(cose.get(3), ES256) && isNum(cose.get(1), 2) && isNum(cose.get(-1), 1)) {
    const x = cose.get(-2), y = cose.get(-3);
    if (!(bytes(x) && bytes(y) && x.length === 32 && y.length === 32)) return fail("bad EC2 key");
    const [px, py, { p, b }] = [big(x), big(y), P256];
    if (px >= p || py >= p || (py * py - (px * px * px - 3n * px + b)) % p !== 0n) {
      fail("Invalid EC key. Point is not on the curve specified.");
    }
    return createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: b64url(x), y: b64url(y) } });
  }
  if (isNum(cose.get(3), RS256) && isNum(cose.get(1), 3)) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!(bytes(n) && bytes(e))) return fail("bad RSA key");
    const [bn, be] = [big(n), big(e)];
    if (bn < 3n) fail("n must be >= 3.");
    if (be < 3n || be >= bn) fail("e must be >= 3 and < n.");
    if (be % 2n === 0n) fail("e must be odd.");
    return createPublicKey({ format: "jwk", key: { kty: "RSA", n: b64url(n), e: b64url(e) } });
  }
  return fail("unsupported key type");
}

export function verifyAssertion(input: {
  clientDataJSON: Uint8Array; authenticatorData: Uint8Array; signature: Uint8Array;
  challenge: Uint8Array; origins: Set<string>; rpId: string; coseKey: Uint8Array; storedSignCount: number;
}) {
  checkClientData(input.clientDataJSON, "webauthn.get", input.challenge, input.origins);
  const data = parseAuthData(input.authenticatorData);
  if (!equal(data.rpIdHash, createHash("sha256").update(input.rpId).digest())) fail("RP ID mismatch");
  if (!(data.flags & FLAG_UP)) fail("user not present");
  if (!(data.flags & FLAG_UV)) fail("user not verified");
  let cose;
  try {
    cose = loadsCbor(input.coseKey);
  } catch (error) {
    if (error instanceof CborError) fail("malformed stored key");
    throw error;
  }
  if (!(cose instanceof CborMap)) return fail("stored key is not a COSE map");
  const key = publicKey(cose);
  const signed = Buffer.concat([input.authenticatorData, createHash("sha256").update(input.clientDataJSON).digest()]);
  let valid = false;
  try {
    valid = key.asymmetricKeyType === "ec"
      ? verify("sha256", signed, { key, dsaEncoding: "der" }, input.signature)
      : verify("sha256", signed, key, input.signature);
  } catch {
    valid = false;
  }
  if (!valid) fail("bad signature");
  if ((data.signCount || input.storedSignCount) && data.signCount <= input.storedSignCount) fail("signature counter went backwards");
  return data.signCount;
}
