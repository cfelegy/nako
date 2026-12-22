/** Encrypted Nako passkey storage layered on SecretsVault under the PASSKEY_ prefix. */
import { createHash, createPrivateKey, sign } from "node:crypto";
import { z } from "zod";
import { checkSecretName, type SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { filterLogins, type LoginSummary, type ProviderListResult } from "./providers.ts";

export const PASSKEY_PREFIX = "PASSKEY_";
export const NAKO_PROVIDER_ID = "nako";
export const NAKO_PROVIDER_TITLE = "Nako Passkeys";

export const StoredPasskeySchema = z.object({
  v: z.literal(1),
  kind: z.literal("nako_passkey"),
  rpId: z.string().min(1).max(255),
  origin: z.string().min(1).max(512),
  account: z.string().min(1).max(200).nullable(),
  label: z.string().min(1).max(100),
  credentialId: z.string().min(1),
  privateKey: z.string().min(1),
  userHandle: z.string().nullable(),
  isResidentCredential: z.boolean(),
  signCount: z.number().int().min(0),
  backupEligibility: z.boolean().optional(),
  backupState: z.boolean().optional(),
  userName: z.string().max(200).optional(),
  userDisplayName: z.string().max(200).optional(),
  createdAt: z.number(),
  lastUsedAt: z.number().optional(),
  verifiedAt: z.record(z.string(), z.number()).optional(),
});

export type StoredPasskey = z.infer<typeof StoredPasskeySchema>;

export type PasskeyEntry = {
  name: string;
  note: string;
  record: StoredPasskey;
};

export type PasskeySummary = {
  name: string;
  rp_id: string;
  origin: string;
  account: string | null;
  label: string;
  sign_count: number;
  is_resident: boolean;
  credential_digest: string;
  created_at: number;
  last_used_at: number | null;
  note: string;
};

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function assertBase64(value: string, field: string): string {
  const clean = value.trim();
  if (!clean || clean.length % 4 !== 0 || !BASE64_RE.test(clean)) {
    throw new Error(`Invalid base64 ${field}`);
  }
  return clean;
}

export const AgentPasskeyInputSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  rp_id: z.string().min(1).max(255),
  origin: z.string().min(1).max(512),
  account: z.string().max(200).nullish(),
  label: z.string().max(100).optional(),
  credential_id: z.string().min(1).max(2048),
  private_key: z.string().min(1).max(16_384),
  user_handle: z.string().max(2048).nullish(),
  is_resident_credential: z.boolean().optional(),
  sign_count: z.number().int().min(0).optional(),
  backup_eligibility: z.boolean().optional(),
  backup_state: z.boolean().optional(),
  user_name: z.string().max(200).optional(),
  user_display_name: z.string().max(200).optional(),
});

export const AgentPasskeyAssertSchema = z.object({
  name: z.string().min(1).max(64),
  origin: z.string().min(1).max(512),
  rp_id: z.string().min(1).max(255).optional(),
  challenge: z.string().min(1).max(65536),
  cross_origin: z.boolean().optional(),
  allow_credentials: z.array(z.string().min(1).max(2048)).max(64).optional(),
});

export type PasskeyAssertion = {
  passkey: PasskeySummary;
  credential_id: string;
  client_data_json: string;
  authenticator_data: string;
  signature: string;
  user_handle: string | null;
  authenticator_attachment: string;
};

export function isValidRpId(rpId: string): boolean {
  const clean = rpId.trim().toLowerCase();
  if (!clean || clean.length > 255) return false;
  if (clean.includes(":") || IPV4_RE.test(clean)) return false;
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(clean);
}

/** WebAuthn effective domain match: exact host or subdomain of rpId; localhost matches exact only. */
export function rpIdMatchesHost(rpId: string, hostname: string): boolean {
  const rp = rpId.trim().toLowerCase().replace(/\.$/, "");
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!isValidRpId(rp) || !host) return false;
  if (rp === "localhost") return host === "localhost";
  return host === rp || host.endsWith(`.${rp}`);
}

export function isAllowedPasskeyUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return { ok: false, reason: "Invalid page URL" };
  const host = parsed.hostname.toLowerCase();
  const isLocalhost = parsed.protocol === "http:" && host === "localhost";
  if (parsed.protocol !== "https:" && !isLocalhost) {
    return { ok: false, reason: "Passkeys require an HTTPS page (or http://localhost for local testing)" };
  }
  return { ok: true, url: parsed };
}

function slugify(text: string): string {
  return text
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]+/g, "_")
    .replaceAll(/^_+|_+$/g, "");
}

function normalizePasskeyName(name: string): string {
  const valid = checkSecretName(name);
  if (!valid.startsWith(PASSKEY_PREFIX) || valid.length <= PASSKEY_PREFIX.length) {
    throw new Error(`Passkey secret names must start with ${PASSKEY_PREFIX}`);
  }
  return valid;
}

export function toPasskeySummary(name: string, note: string, record: StoredPasskey): PasskeySummary {
  return {
    name,
    rp_id: record.rpId,
    origin: record.origin,
    account: record.account ?? record.userName ?? null,
    label: record.label,
    sign_count: record.signCount,
    is_resident: record.isResidentCredential,
    credential_digest: createHash("sha256").update(Buffer.from(record.credentialId, "base64")).digest("base64url"),
    created_at: record.createdAt,
    last_used_at: record.lastUsedAt ?? null,
    note,
  };
}

export function toLoginSummary(entry: PasskeyEntry): LoginSummary {
  const { record } = entry;
  const account = record.account ?? record.userName ?? null;
  return {
    provider: NAKO_PROVIDER_ID,
    id: entry.name,
    name: `${record.rpId} (${record.label})`,
    username: account,
    uris: [record.origin],
    methods: ["passkey"],
    passkey_rp_ids: [record.rpId],
  };
}

function parseEntry(name: string, note: string, raw: string | null): PasskeyEntry | null {
  if (!raw || !name.startsWith(PASSKEY_PREFIX)) return null;
  try {
    const parsed = StoredPasskeySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return { name, note, record: parsed.data };
  } catch {
    return null;
  }
}

function formatNote(rpId: string, account: string | null, label: string): string {
  const who = account ? ` (${account})` : "";
  return `Passkey for ${rpId}${who} - ${label}`.slice(0, 500);
}

function signAssertionBytes(privateKeyBase64: string, authData: Buffer, clientDataJSON: Buffer): Buffer {
  try {
    const key = createPrivateKey({
      key: Buffer.from(privateKeyBase64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const signed = Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]);
    if (key.asymmetricKeyType === "ec") return sign("sha256", signed, { key, dsaEncoding: "der" });
    if (key.asymmetricKeyType === "rsa") return sign("sha256", signed, key);
    if (key.asymmetricKeyType === "ed25519") return sign(null, signed, key);
    throw new Error("Unsupported passkey algorithm");
  } catch (err) {
    if (err instanceof Error && err.message === "Unsupported passkey algorithm") throw err;
    throw new Error("Could not sign passkey assertion", { cause: err });
  }
}

function buildAssertionAuthData(rpId: string, record: StoredPasskey, nextSignCount: number, verified: boolean): Buffer {
  const be = record.backupEligibility === true;
  const bs = be && record.backupState === true;
  // The Portal session permits use of the vault, not a claim of WebAuthn user verification.
  const flags = 0x01 | (verified ? 0x04 : 0) | (be ? 0x08 : 0) | (bs ? 0x10 : 0);
  const authData = Buffer.alloc(37);
  createHash("sha256").update(rpId).digest().copy(authData, 0);
  authData[32] = flags;
  authData.writeUInt32BE(nextSignCount, 33);
  return authData;
}

export class PasskeyStore {
  readonly id = NAKO_PROVIDER_ID;
  readonly title = NAKO_PROVIDER_TITLE;
  readonly #vault: SecretsVault;

  constructor(vault: SecretsVault) {
    this.#vault = vault;
  }

  #allEntries(): PasskeyEntry[] {
    const out: PasskeyEntry[] = [];
    for (const meta of this.#vault.list()) {
      if (!meta.name.startsWith(PASSKEY_PREFIX)) continue;
      const entry = parseEntry(meta.name, meta.note, this.#vault.get(meta.name));
      if (entry) out.push(entry);
    }
    return out;
  }

  list(query?: string): PasskeySummary[] {
    const q = query?.trim().toLowerCase();
    return this.#allEntries()
      .map((e) => toPasskeySummary(e.name, e.note, e.record))
      .filter((s) => {
        if (!q) return true;
        return [s.name, s.rp_id, s.origin, s.account ?? "", s.label, s.note]
          .some((field) => field.toLowerCase().includes(q));
      });
  }

  async listLogins(options: { query?: string } = {}): Promise<ProviderListResult> {
    const items = this.#allEntries().map(toLoginSummary);
    const { logins, total } = filterLogins(items, options.query);
    return { logins, total, cached: true, synced_at: Date.now() };
  }

  get(name: string): PasskeyEntry | null {
    const valid = normalizePasskeyName(name);
    const meta = this.#vault.about(valid);
    if (!meta) return null;
    return parseEntry(valid, meta.note, this.#vault.get(valid));
  }

  signInCandidates(site: string): LoginSummary[] {
    // Assertion counters and lastUsedAt advance even if the site rejects the login.
    return this.#allEntries()
      .toSorted(({ record: a }, { record: b }) =>
        (b.verifiedAt?.[site] ?? 0) - (a.verifiedAt?.[site] ?? 0) || b.createdAt - a.createdAt)
      .map(toLoginSummary);
  }

  markVerified(entry: PasskeyEntry, site: string): void {
    const current = this.get(entry.name);
    if (!current || current.record.credentialId !== entry.record.credentialId || current.record.rpId !== entry.record.rpId ||
      current.record.account !== entry.record.account || current.record.userName !== entry.record.userName) return;
    const next = { ...current.record, verifiedAt: { ...current.record.verifiedAt, [site]: Date.now() } };
    this.#vault.put(current.name, JSON.stringify(next), { origin: "agent", note: current.note });
  }

  findByCredentialId(rpId: string, credentialId: string): PasskeyEntry | null {
    const cleanRp = rpId.trim().toLowerCase();
    const cleanCred = credentialId.trim();
    return this.#allEntries().find((e) => e.record.rpId === cleanRp && e.record.credentialId === cleanCred) ?? null;
  }

  #chooseName(rpId: string, account: string | null, credentialId: string, requested?: string): string {
    if (requested) {
      const valid = normalizePasskeyName(requested);
      const existing = this.#vault.about(valid);
      if (existing) {
        const parsed = parseEntry(valid, existing.note, this.#vault.get(valid));
        if (!parsed) throw new Error(`Secret ${valid} already exists and is not a Nako passkey`);
        if (parsed.record.credentialId !== credentialId) {
          throw new Error(`Passkey ${valid} already exists for another credential; omit name or pick a new one`);
        }
      }
      return valid;
    }

    const rpSlug = slugify(rpId).slice(0, 32) || "SITE";
    const acctSlug = account ? slugify(account).slice(0, 20) : "";
    const base = `${PASSKEY_PREFIX}${rpSlug}${acctSlug ? `_${acctSlug}` : ""}`.slice(0, 60);

    for (let i = 1; i < 100; i++) {
      const candidate = i === 1 ? base : `${base.slice(0, 63 - String(i).length)}_${i}`;
      const existing = this.#vault.about(candidate);
      if (!existing) return candidate;
      const parsed = parseEntry(candidate, existing.note, this.#vault.get(candidate));
      if (parsed?.record.credentialId === credentialId) return candidate;
    }
    throw new Error("Could not allocate a unique passkey secret name");
  }

  save(input: {
    name?: string;
    rpId: string;
    origin: string;
    account: string | null;
    label: string;
    credentialId: string;
    privateKey: string;
    userHandle: string | null;
    isResidentCredential: boolean;
    signCount: number;
    backupEligibility?: boolean;
    backupState?: boolean;
    userName?: string;
    userDisplayName?: string;
  }): PasskeySummary {
    if (!isValidRpId(input.rpId)) throw new Error(`Invalid WebAuthn RP ID: ${input.rpId}`);
    const allowed = isAllowedPasskeyUrl(input.origin);
    if (!allowed.ok) throw new Error(allowed.reason);
    const rpId = input.rpId.trim().toLowerCase();
    if (!rpIdMatchesHost(rpId, allowed.url.hostname)) {
      throw new Error(`RP ID "${rpId}" does not match origin host "${allowed.url.hostname}"`);
    }
    const credentialId = assertBase64(input.credentialId, "credentialId");
    const privateKey = assertBase64(input.privateKey, "privateKey");
    const userHandle = input.userHandle ? assertBase64(input.userHandle, "userHandle") : null;
    const now = Date.now();
    const record: StoredPasskey = StoredPasskeySchema.parse({
      v: 1,
      kind: "nako_passkey",
      rpId,
      origin: allowed.url.origin,
      account: input.account?.trim() || input.userName?.trim() || null,
      label: input.label.trim() || "nako agent",
      credentialId,
      privateKey,
      userHandle,
      isResidentCredential: input.isResidentCredential,
      signCount: Math.max(0, Math.trunc(input.signCount)),
      ...(input.backupEligibility !== undefined ? { backupEligibility: input.backupEligibility } : {}),
      ...(input.backupState !== undefined ? { backupState: input.backupState } : {}),
      ...(input.userName ? { userName: input.userName } : {}),
      ...(input.userDisplayName ? { userDisplayName: input.userDisplayName } : {}),
      createdAt: now,
    });
    const secretName = this.#chooseName(record.rpId, record.account, record.credentialId, input.name);
    const note = formatNote(record.rpId, record.account, record.label);
    this.#vault.put(secretName, JSON.stringify(record), { origin: "agent", note });
    return toPasskeySummary(secretName, note, record);
  }

  saveFromApi(raw: unknown): PasskeySummary {
    const parsed = AgentPasskeyInputSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Invalid passkey payload");
    const d = parsed.data;
    return this.save({
      name: d.name,
      rpId: d.rp_id,
      origin: d.origin,
      account: d.account ?? null,
      label: d.label ?? "nako agent",
      credentialId: d.credential_id,
      privateKey: d.private_key,
      userHandle: d.user_handle ?? null,
      isResidentCredential: d.is_resident_credential ?? true,
      signCount: d.sign_count ?? 0,
      backupEligibility: d.backup_eligibility,
      backupState: d.backup_state,
      userName: d.user_name,
      userDisplayName: d.user_display_name,
    });
  }

  updateSignCount(name: string, signCount: number, backupState?: boolean): PasskeySummary | null {
    const entry = this.get(name);
    if (!entry) return null;
    const next: StoredPasskey = {
      ...entry.record,
      signCount: Math.max(entry.record.signCount, Math.trunc(signCount)),
      ...(backupState !== undefined ? { backupState } : {}),
      lastUsedAt: Date.now(),
    };
    this.#vault.put(entry.name, JSON.stringify(next), { origin: "agent", note: entry.note });
    return toPasskeySummary(entry.name, entry.note, next);
  }

  remove(name: string): boolean {
    const entry = this.get(name);
    if (!entry) return false;
    return this.#vault.remove(entry.name);
  }

  assertFromApi(raw: unknown, verified = false): PasskeyAssertion {
    const parsed = AgentPasskeyAssertSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Invalid passkey assertion request");
    const d = parsed.data;

    const allowed = isAllowedPasskeyUrl(d.origin);
    if (!allowed.ok) throw new Error(allowed.reason);

    const entry = this.get(d.name);
    if (!entry) throw new Error(`No Nako passkey stored as ${d.name}`);

    const rpId = (d.rp_id ?? allowed.url.hostname).trim().toLowerCase();
    if (!isValidRpId(rpId) || !rpIdMatchesHost(rpId, allowed.url.hostname)) {
      throw new Error(`RP ID "${rpId}" does not match page host "${allowed.url.hostname}"`);
    }
    if (entry.record.rpId !== rpId) {
      throw new Error(`Passkey RP ID "${entry.record.rpId}" does not match "${rpId}"`);
    }

    const challengeBytes = Buffer.from(d.challenge, "base64url");
    if (challengeBytes.length === 0 || challengeBytes.toString("base64url") !== d.challenge) {
      throw new Error("Invalid WebAuthn challenge");
    }

    const credentialId = Buffer.from(entry.record.credentialId, "base64").toString("base64url");
    if (d.allow_credentials?.length && !d.allow_credentials.includes(credentialId)) {
      throw new Error("This passkey does not match what the site requested");
    }

    const clientDataJSON = Buffer.from(JSON.stringify({
      type: "webauthn.get",
      challenge: d.challenge,
      origin: allowed.url.origin,
      crossOrigin: Boolean(d.cross_origin),
    }), "utf8");

    const nextSignCount = entry.record.signCount + 1;
    const authData = buildAssertionAuthData(rpId, entry.record, nextSignCount, verified);
    const signature = signAssertionBytes(entry.record.privateKey, authData, clientDataJSON);
    const updated = this.updateSignCount(entry.name, nextSignCount) ?? toPasskeySummary(entry.name, entry.note, entry.record);

    return {
      passkey: updated,
      credential_id: credentialId,
      client_data_json: clientDataJSON.toString("base64url"),
      authenticator_data: authData.toString("base64url"),
      signature: signature.toString("base64url"),
      user_handle: entry.record.userHandle ? Buffer.from(entry.record.userHandle, "base64").toString("base64url") : null,
      authenticator_attachment: "platform",
    };
  }
}
