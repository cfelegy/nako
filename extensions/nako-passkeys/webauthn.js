/** Pure WebAuthn ES256 passkey generation, CBOR encoding, and origin/RP validation. */

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const RP_ID_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export function isValidRpId(rpId) {
  const clean = String(rpId || "").trim().toLowerCase();
  if (!clean || clean.length > 255 || clean.includes(":") || IPV4_RE.test(clean)) return false;
  return RP_ID_RE.test(clean);
}

/** WebAuthn effective domain match: exact host or subdomain of rpId; localhost matches exact only. */
export function rpIdMatchesHost(rpId, hostname) {
  const rp = String(rpId || "").trim().toLowerCase().replace(/\.$/, "");
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!isValidRpId(rp) || !host) return false;
  if (rp === "localhost") return host === "localhost";
  return host === rp || host.endsWith(`.${rp}`);
}

export function isAllowedPasskeyUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid page URL" };
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalhost = parsed.protocol === "http:" && host === "localhost";
  if (parsed.protocol !== "https:" && !isLocalhost) {
    return { ok: false, reason: "Passkeys require an HTTPS page (or http://localhost)" };
  }
  return { ok: true, url: parsed };
}

export function normalizePortalOrigin(rawUrl) {
  let text = String(rawUrl || "").trim();
  if (!text) return { ok: false, reason: "Enter your Nako Portal URL" };
  if (!/^https?:\/\//i.test(text)) {
    const isLocal = /^(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(text);
    text = `${isLocal ? "http" : "https"}://${text}`;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: "Invalid Portal URL" };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, reason: "Portal URL must use https:// (or http://127.0.0.1 / localhost)" };
  }
  return { ok: true, origin: parsed.origin, isLoopback };
}

export function toBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text) {
  const padded = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const bin = atob(mod ? padded + "=".repeat(4 - mod) : padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pad32(bytes) {
  if (bytes.length === 32) return bytes;
  if (bytes.length > 32) return bytes.slice(bytes.length - 32);
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

function cborHeader(major, value) {
  const m = major << 5;
  if (value < 24) return [m | value];
  if (value < 256) return [m | 24, value];
  if (value < 65536) return [m | 25, (value >> 8) & 0xff, value & 0xff];
  return [m | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function cborInt(n) {
  return n >= 0 ? cborHeader(0, n) : cborHeader(1, -1 - n);
}

function cborBytes(bytes) {
  return [...cborHeader(2, bytes.length), ...bytes];
}

function cborText(str) {
  const encoded = new TextEncoder().encode(str);
  return [...cborHeader(3, encoded.length), ...encoded];
}

function cborMap(entries) {
  const out = [...cborHeader(5, entries.length)];
  for (const [k, v] of entries) out.push(...k, ...v);
  return new Uint8Array(out);
}

function supportsEs256(pubKeyCredParams) {
  if (!Array.isArray(pubKeyCredParams) || pubKeyCredParams.length === 0) return true;
  return pubKeyCredParams.some((p) => p && p.type === "public-key" && Number(p.alg) === -7);
}

function trimField(value, maxLen) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function validateCreateRequest({ origin, hostname, publicKey }) {
  const allowed = isAllowedPasskeyUrl(origin);
  if (!allowed.ok) throw new Error(allowed.reason);

  const rpId = String(publicKey?.rp?.id || hostname || allowed.url.hostname).trim().toLowerCase();
  if (!isValidRpId(rpId) || !rpIdMatchesHost(rpId, allowed.url.hostname)) {
    throw new Error(`RP ID "${rpId}" does not match page host "${allowed.url.hostname}"`);
  }
  if (!supportsEs256(publicKey?.pubKeyCredParams)) {
    throw new Error("This site does not accept ES256 (-7) passkeys");
  }

  const challengeBytes = fromBase64Url(publicKey?.challenge || "");
  if (challengeBytes.length === 0) throw new Error("Missing WebAuthn challenge");

  const userIdBytes = publicKey?.user?.id ? fromBase64Url(publicKey.user.id) : new Uint8Array(0);
  if (userIdBytes.length === 0 || userIdBytes.length > 64) {
    throw new Error("Invalid WebAuthn user.id");
  }
  return { origin: allowed.url.origin, rpId, challengeBytes, userIdBytes };
}

async function buildAttestationBytes(rpId, credentialId, jwk) {
  const x = pad32(fromBase64Url(jwk.x));
  const y = pad32(fromBase64Url(jwk.y));

  // COSE_Key EC2 P-256 in CTAP2 canonical CBOR order: 1, 3, -1, -2, -3.
  const coseKey = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);

  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));
  const flags = 0x59; // UP | BE | BS | AT. A click establishes presence, not verification.
  const credIdLen = new Uint8Array([(credentialId.length >> 8) & 0xff, credentialId.length & 0xff]);
  const parts = [rpIdHash, new Uint8Array([flags]), new Uint8Array(4), new Uint8Array(16), credIdLen, credentialId, coseKey];

  const authData = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    authData.set(part, offset);
    offset += part.length;
  }

  // Attestation object in CTAP2 canonical CBOR order: "fmt" (3), "attStmt" (7), "authData" (8).
  const attestationObject = cborMap([
    [cborText("fmt"), cborText("none")],
    [cborText("attStmt"), Array.from(cborMap([]))],
    [cborText("authData"), cborBytes(authData)],
  ]);
  return { authData, attestationObject };
}

/**
 * Generates an exportable ES256 (P-256) WebAuthn passkey in the extension service worker.
 * Returns `vaultPayload` (for POST /api/agent-passkeys) and `publicResponse` (safe to return
 * to the page to resolve navigator.credentials.create; never includes the private key).
 */
export async function createPasskeyCredential({ origin, hostname, publicKey, crossOrigin, label }) {
  const req = validateCreateRequest({ origin, hostname, publicKey });
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const [pkcs8Buf, spkiBuf, jwk] = await Promise.all([
    crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
    crypto.subtle.exportKey("spki", keyPair.publicKey),
    crypto.subtle.exportKey("jwk", keyPair.publicKey),
  ]);

  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  const { authData, attestationObject } = await buildAttestationBytes(req.rpId, credentialId, jwk);
  const clientDataJSON = new TextEncoder().encode(JSON.stringify({
    type: "webauthn.create",
    challenge: toBase64Url(req.challengeBytes),
    origin: req.origin,
    crossOrigin: Boolean(crossOrigin),
  }));

  const authSel = publicKey?.authenticatorSelection || {};
  const isResidentCredential = authSel.requireResidentKey === true || authSel.residentKey !== "discouraged";
  const attachment = authSel.authenticatorAttachment === "cross-platform" ? "cross-platform" : "platform";
  const transports = attachment === "cross-platform" ? ["hybrid", "internal"] : ["internal", "hybrid"];
  const userName = trimField(publicKey?.user?.name, 200);
  const userDisplayName = trimField(publicKey?.user?.displayName, 200);

  const vaultPayload = {
    rp_id: req.rpId,
    origin: req.origin,
    account: userName ?? null,
    label: trimField(label, 100) || "nako agent",
    credential_id: toBase64(credentialId),
    private_key: toBase64(pkcs8Buf),
    user_handle: toBase64(req.userIdBytes),
    is_resident_credential: isResidentCredential,
    sign_count: 0,
    backup_eligibility: true,
    backup_state: true,
    ...(userName ? { user_name: userName } : {}),
    ...(userDisplayName ? { user_display_name: userDisplayName } : {}),
  };

  const clientExtensionResults = publicKey?.extensions?.credProps ? { credProps: { rk: isResidentCredential } } : {};
  const publicResponse = {
    id: toBase64Url(credentialId),
    rawId: toBase64Url(credentialId),
    authenticatorAttachment: attachment,
    clientDataJSON: toBase64Url(clientDataJSON),
    attestationObject: toBase64Url(attestationObject),
    authenticatorData: toBase64Url(authData),
    publicKey: toBase64Url(spkiBuf),
    publicKeyAlgorithm: -7,
    transports,
    clientExtensionResults,
  };

  return { vaultPayload, publicResponse };
}
