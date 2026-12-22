/** Encrypted Nako login vault (passwords + TOTP) and Bitwarden JSON importer. */
import { Database } from "bun:sqlite";
import { createPrivateKey, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Fernet, generateFernetKey } from "../../../../agent/src/vault/fernet.ts";
import { isAllowedPasskeyUrl, rpIdMatchesHost, type PasskeyStore } from "./passkeys-store.ts";
import { filterLogins, sanitizeUri, type LoginMethod, type LoginSecret, type LoginSummary, type ProviderListResult } from "./providers.ts";
import { generateTotp } from "./totp.ts";

export const NAKOPASS_PROVIDER_ID = "nakopass";
export const NAKOPASS_PROVIDER_TITLE = "Nakopass";

const LOGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64_STD_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const StoredLoginSchema = z.object({
  v: z.literal(1),
  kind: z.literal("nakopass_login"),
  label: z.string().min(1).max(200),
  username: z.string().max(300).nullable(),
  password: z.string().max(16_384).nullable(),
  totpSecret: z.string().max(2048).nullable(),
  uris: z.array(z.string().max(1024)).max(64),
  folder: z.string().max(200).nullable(),
  notes: z.string().max(32_768).nullable(),
  sourceId: z.string().max(128).nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type StoredLogin = z.infer<typeof StoredLoginSchema>;

export type VaultLoginSummary = {
  id: string;
  label: string;
  username: string | null;
  uris: string[];
  folder: string | null;
  has_password: boolean;
  has_totp: boolean;
  has_notes: boolean;
  created_at: number;
  updated_at: number;
};

export type VaultTotpCode = {
  code: string;
  remaining_ms: number;
  period_ms: number;
};

export type VaultLoginSecretReply = {
  id: string;
  username: string | null;
  password: string | null;
  notes: string | null;
  has_totp: boolean;
  totp: VaultTotpCode | null;
};

export type BitwardenImportSummary = {
  logins_imported: number;
  logins_updated: number;
  passkeys_imported: number;
  passkeys_updated: number;
  skipped_other: number;
};

export const VaultLoginInputSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  label: z.string().max(200).optional(),
  username: z.string().max(300).nullish(),
  password: z.string().max(16_384).nullish(),
  totp_secret: z.string().max(2048).nullish(),
  uris: z.array(z.string().max(1024)).max(64).optional(),
  folder: z.string().max(200).nullish(),
  notes: z.string().max(32_768).nullish(),
});

const BitwardenFolderSchema = z.object({
  id: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
});

const BitwardenUriSchema = z.object({
  uri: z.string().nullable().optional(),
});

const BitwardenFido2Schema = z.object({
  credentialId: z.string().min(1),
  keyValue: z.string().min(1),
  rpId: z.string().min(1),
  rpName: z.string().nullable().optional(),
  userHandle: z.string().nullable().optional(),
  userName: z.string().nullable().optional(),
  userDisplayName: z.string().nullable().optional(),
  counter: z.union([z.string(), z.number()]).nullable().optional(),
  discoverable: z.union([z.boolean(), z.string()]).nullable().optional(),
});

const BitwardenItemSchema = z.object({
  id: z.string().nullable().optional(),
  folderId: z.string().nullable().optional(),
  type: z.number(),
  name: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  login: z.object({
    username: z.string().nullable().optional(),
    password: z.string().nullable().optional(),
    totp: z.string().nullable().optional(),
    uris: z.array(BitwardenUriSchema).nullable().optional(),
    fido2Credentials: z.array(BitwardenFido2Schema).nullable().optional(),
  }).nullable().optional(),
});

const BitwardenExportSchema = z.object({
  encrypted: z.boolean().optional(),
  folders: z.array(BitwardenFolderSchema).nullable().optional(),
  items: z.array(BitwardenItemSchema),
});

function checkLoginId(id: string): string {
  const clean = id.trim();
  if (!LOGIN_ID_RE.test(clean)) throw new Error("Invalid login ID");
  return clean;
}

function decodeBase64Any(raw: string): Buffer | null {
  const compact = raw.trim().replaceAll("-", "+").replaceAll("_", "/");
  if (!compact || compact.length % 4 === 1) return null;
  const padded = compact + "=".repeat((4 - (compact.length % 4)) % 4);
  if (!B64_STD_RE.test(padded)) return null;
  const buf = Buffer.from(padded, "base64");
  return buf.length > 0 ? buf : null;
}

/** Decode Bitwarden fido2 credentialId (UUID -> 16 big-endian bytes, or `b64.` base64url). */
function decodeBitwardenCredentialId(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;
  if (clean.startsWith("b64.")) {
    const bytes = decodeBase64Any(clean.slice(4));
    return bytes ? bytes.toString("base64") : null;
  }
  if (UUID_RE.test(clean)) {
    const hex = clean.replaceAll("-", "");
    return Buffer.from(hex, "hex").toString("base64");
  }
  const bytes = decodeBase64Any(clean);
  return bytes ? bytes.toString("base64") : null;
}

function decodeBitwardenPrivateKey(raw: string): string | null {
  const der = decodeBase64Any(raw);
  if (!der) return null;
  try {
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ec" && key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "ed25519") {
      return null;
    }
    return der.toString("base64");
  } catch {
    return null;
  }
}

function normalizeUris(rawUris: readonly (string | null | undefined)[] | undefined): string[] {
  if (!rawUris?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawUris) {
    if (!raw) continue;
    const clean = sanitizeUri(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

function pickPasskeyOrigin(rpId: string, uris: readonly string[]): string {
  for (const raw of uris) {
    const allowed = isAllowedPasskeyUrl(raw);
    if (allowed.ok && rpIdMatchesHost(rpId, allowed.url.hostname)) {
      return allowed.url.origin;
    }
  }
  return `https://${rpId}`;
}

function buildStoredLogin(
  input: {
    sourceId?: string | null;
    label: string;
    username: string | null;
    password: string | null;
    totpSecret: string | null;
    uris: string[];
    folder: string | null;
    notes: string | null;
  },
  createdAt: number,
  updatedAt: number,
): StoredLogin {
  return StoredLoginSchema.parse({
    v: 1,
    kind: "nakopass_login",
    label: input.label.trim().slice(0, 200) || "Untitled login",
    username: input.username?.trim() || null,
    password: input.password || null,
    totpSecret: input.totpSecret?.trim() || null,
    uris: normalizeUris(input.uris),
    folder: input.folder?.trim() || null,
    notes: input.notes?.trim() || null,
    sourceId: input.sourceId?.trim() || null,
    createdAt,
    updatedAt,
  });
}

function trimOrNull(value: string | null | undefined): string | null {
  const clean = value?.trim();
  return clean ? clean : null;
}

function importBitwardenPasskey(
  pk: z.infer<typeof BitwardenFido2Schema>,
  itemName: string | null,
  username: string | null,
  uris: readonly string[],
  passkeys: PasskeyStore,
): "imported" | "updated" {
  const credentialId = decodeBitwardenCredentialId(pk.credentialId);
  const privateKey = decodeBitwardenPrivateKey(pk.keyValue);
  if (!credentialId || !privateKey) {
    throw new Error(`Could not decode passkey for ${pk.rpId}`);
  }
  const rpId = pk.rpId.trim().toLowerCase();
  const rawHandle = trimOrNull(pk.userHandle);
  const userHandle = rawHandle ? (decodeBase64Any(rawHandle)?.toString("base64") ?? null) : null;
  const existingPk = passkeys.findByCredentialId(rpId, credentialId);
  const signCount = Math.max(0, Number.parseInt(String(pk.counter ?? "0"), 10) || 0);
  const userName = trimOrNull(pk.userName) ?? undefined;
  const displayName = trimOrNull(pk.userDisplayName) ?? undefined;

  passkeys.save({
    name: existingPk?.name,
    rpId,
    origin: pickPasskeyOrigin(rpId, uris),
    account: userName ?? username,
    label: itemName ?? trimOrNull(pk.rpName) ?? rpId,
    credentialId,
    privateKey,
    userHandle,
    isResidentCredential: pk.discoverable === true || pk.discoverable === "true",
    signCount: Math.max(existingPk?.record.signCount ?? 0, signCount),
    userName,
    userDisplayName: displayName,
  });
  return existingPk ? "updated" : "imported";
}

function toSummary(id: string, record: StoredLogin): VaultLoginSummary {
  return {
    id,
    label: record.label,
    username: record.username,
    uris: record.uris,
    folder: record.folder,
    has_password: Boolean(record.password),
    has_totp: Boolean(record.totpSecret),
    has_notes: Boolean(record.notes),
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function toProviderSummary(id: string, record: StoredLogin): LoginSummary {
  const methods: LoginMethod[] = [];
  if (record.password) methods.push("password");
  if (record.totpSecret) methods.push("totp");
  return {
    provider: NAKOPASS_PROVIDER_ID,
    id,
    name: record.label,
    username: record.username,
    uris: record.uris,
    methods,
  };
}

type DbRow = { id: string; source_id: string | null; value: Uint8Array; created_at: number; updated_at: number };

export class LoginStore {
  readonly id = NAKOPASS_PROVIDER_ID;
  readonly title = NAKOPASS_PROVIDER_TITLE;
  readonly dir: string;
  readonly dbPath: string;
  readonly keyPath: string;
  #fernet: Fernet | null = null;
  #db: Database | null = null;

  constructor(rootHome: string) {
    this.dir = join(rootHome, "nakopass");
    this.dbPath = join(this.dir, "vault.db");
    this.keyPath = join(this.dir, "vault.key");
  }

  exists(): boolean {
    return existsSync(this.dbPath) && existsSync(this.keyPath);
  }

  #loadOrCreateKey(): Buffer {
    if (existsSync(this.keyPath)) return readFileSync(this.keyPath);
    const key = generateFernetKey();
    try {
      const fd = openSync(this.keyPath, "wx", 0o600);
      try {
        writeFileSync(fd, Buffer.concat([key, Buffer.from("\n")]));
      } finally {
        closeSync(fd);
      }
      return key;
    } catch {
      return readFileSync(this.keyPath);
    }
  }

  #open(create: boolean): { db: Database; fernet: Fernet } | null {
    if (this.#db && this.#fernet) return { db: this.#db, fernet: this.#fernet };
    if (!create && !this.exists()) return null;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const fernet = new Fernet(this.#loadOrCreateKey());
    const db = new Database(this.dbPath, { create: true });
    chmodSync(this.dbPath, 0o600);
    db.run("PRAGMA journal_mode = WAL");
    db.run(`
      CREATE TABLE IF NOT EXISTS logins (
        id TEXT PRIMARY KEY,
        source_id TEXT UNIQUE,
        value BLOB NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      )
    `);
    this.#db = db;
    this.#fernet = fernet;
    return { db, fernet };
  }

  #decodeRow(fernet: Fernet, row: DbRow): { id: string; record: StoredLogin } | null {
    try {
      const raw = fernet.decrypt(Buffer.from(row.value)).toString("utf8");
      const parsed = StoredLoginSchema.safeParse(JSON.parse(raw));
      return parsed.success ? { id: row.id, record: parsed.data } : null;
    } catch {
      return null;
    }
  }

  #allEntries(): Array<{ id: string; record: StoredLogin }> {
    const opened = this.#open(false);
    if (!opened) return [];
    const rows = opened.db
      .query<DbRow, []>("SELECT id, source_id, value, created_at, updated_at FROM logins ORDER BY updated_at DESC")
      .all();
    const out: Array<{ id: string; record: StoredLogin }> = [];
    for (const row of rows) {
      const entry = this.#decodeRow(opened.fernet, row);
      if (entry) out.push(entry);
    }
    return out;
  }

  list(query?: string): VaultLoginSummary[] {
    const q = query?.trim().toLowerCase();
    return this.#allEntries()
      .map(({ id, record }) => toSummary(id, record))
      .filter((item) => {
        if (!q) return true;
        return [item.label, item.username ?? "", item.folder ?? "", ...item.uris]
          .some((field) => field.toLowerCase().includes(q));
      })
      .toSorted((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
  }

  get(id: string): { id: string; record: StoredLogin } | null {
    const valid = checkLoginId(id);
    const opened = this.#open(false);
    if (!opened) return null;
    const row = opened.db
      .query<DbRow, [string]>("SELECT id, source_id, value, created_at, updated_at FROM logins WHERE id = ?")
      .get(valid);
    return row ? this.#decodeRow(opened.fernet, row) : null;
  }

  #findExisting(db: Database, id?: string, sourceId?: string | null): DbRow | null {
    if (id) {
      return db
        .query<DbRow, [string]>("SELECT id, source_id, value, created_at, updated_at FROM logins WHERE id = ?")
        .get(checkLoginId(id));
    }
    if (sourceId) {
      return db
        .query<DbRow, [string]>("SELECT id, source_id, value, created_at, updated_at FROM logins WHERE source_id = ?")
        .get(sourceId);
    }
    return null;
  }

  #upsert(input: {
    id?: string;
    sourceId?: string | null;
    label: string;
    username: string | null;
    password: string | null;
    totpSecret: string | null;
    uris: string[];
    folder: string | null;
    notes: string | null;
  }): { summary: VaultLoginSummary; updated: boolean } {
    const opened = this.#open(true)!;
    const now = Date.now();
    const existing = this.#findExisting(opened.db, input.id, input.sourceId);
    const id = existing?.id ?? (input.id ? checkLoginId(input.id) : randomUUID());
    const createdAt = existing?.created_at ?? now;
    const record = buildStoredLogin(input, createdAt, now);
    const encrypted = opened.fernet.encrypt(JSON.stringify(record));
    if (existing) {
      opened.db
        .query("UPDATE logins SET source_id = ?, value = ?, updated_at = ? WHERE id = ?")
        .run(record.sourceId, encrypted, now, id);
      return { summary: toSummary(id, record), updated: true };
    }
    opened.db
      .query("INSERT INTO logins (id, source_id, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, record.sourceId, encrypted, createdAt, now);
    return { summary: toSummary(id, record), updated: false };
  }

  saveFromApi(raw: unknown): VaultLoginSummary {
    const parsed = VaultLoginInputSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Invalid login payload");
    const d = parsed.data;
    const uris = normalizeUris(d.uris);
    const label = d.label?.trim() || uris[0] || d.username?.trim() || "Untitled login";
    if (!d.password && !d.totp_secret?.trim() && !d.username?.trim() && !d.notes?.trim()) {
      throw new Error("Login must include a username, password, OTP secret, or note");
    }
    return this.#upsert({
      id: d.id,
      sourceId: null,
      label,
      username: d.username ?? null,
      password: d.password ?? null,
      totpSecret: d.totp_secret ?? null,
      uris,
      folder: d.folder ?? null,
      notes: d.notes ?? null,
    }).summary;
  }

  revealSecret(id: string): VaultLoginSecretReply | null {
    const entry = this.get(id);
    if (!entry) return null;
    const { record } = entry;
    const totp = record.totpSecret ? generateTotp(record.totpSecret) : null;
    return {
      id: entry.id,
      username: record.username,
      password: record.password,
      notes: record.notes,
      has_totp: Boolean(record.totpSecret),
      totp: totp ? { code: totp.code, remaining_ms: totp.remainingMs, period_ms: totp.periodMs } : null,
    };
  }

  totpCode(id: string): VaultTotpCode | null {
    const entry = this.get(id);
    if (!entry || !entry.record.totpSecret) return null;
    const totp = generateTotp(entry.record.totpSecret);
    if (!totp) throw new Error("Unsupported OTP secret format");
    return { code: totp.code, remaining_ms: totp.remainingMs, period_ms: totp.periodMs };
  }

  remove(id: string): boolean {
    const valid = checkLoginId(id);
    const opened = this.#open(false);
    if (!opened) return false;
    return opened.db.query("DELETE FROM logins WHERE id = ?").run(valid).changes > 0;
  }

  #importBitwardenItem(
    item: z.infer<typeof BitwardenItemSchema>,
    folders: Map<string, string>,
    passkeys: PasskeyStore,
    summary: BitwardenImportSummary,
  ): void {
    const login = item.type === 1 ? item.login : null;
    if (!login) {
      summary.skipped_other += 1;
      return;
    }
    const uris = normalizeUris(login.uris?.map((u) => u.uri));
    const itemName = trimOrNull(item.name);
    const username = trimOrNull(login.username);
    const password = login.password || null;
    const totpSecret = trimOrNull(login.totp);
    const notes = trimOrNull(item.notes);
    const fido2 = login.fido2Credentials ?? [];

    for (const pk of fido2) {
      const outcome = importBitwardenPasskey(pk, itemName, username, uris, passkeys);
      summary[outcome === "updated" ? "passkeys_updated" : "passkeys_imported"] += 1;
    }

    const shouldStoreLogin = Boolean(password || totpSecret || notes || (fido2.length === 0 && username));
    if (!shouldStoreLogin) return;
    const rawId = trimOrNull(item.id);
    const res = this.#upsert({
      sourceId: rawId ? `bw:${rawId}` : null,
      label: itemName ?? uris[0] ?? username ?? "Untitled login",
      username,
      password,
      totpSecret,
      uris,
      folder: item.folderId ? (folders.get(item.folderId) ?? null) : null,
      notes,
    });
    summary[res.updated ? "logins_updated" : "logins_imported"] += 1;
  }

  importBitwarden(rawJson: string, passkeys: PasskeyStore): BitwardenImportSummary {
    let raw: unknown;
    try {
      raw = JSON.parse(rawJson);
    } catch {
      throw new Error("Invalid Bitwarden JSON export");
    }
    const parsed = BitwardenExportSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Unsupported Bitwarden JSON format");
    if (parsed.data.encrypted) {
      throw new Error("Encrypted Bitwarden exports are not supported; export as unencrypted JSON");
    }

    const folders = new Map<string, string>();
    for (const f of parsed.data.folders ?? []) {
      const fid = f.id?.trim();
      const name = f.name?.trim();
      if (fid && name) folders.set(fid, name);
    }

    const summary: BitwardenImportSummary = {
      logins_imported: 0,
      logins_updated: 0,
      passkeys_imported: 0,
      passkeys_updated: 0,
      skipped_other: 0,
    };

    for (const item of parsed.data.items) {
      this.#importBitwardenItem(item, folders, passkeys, summary);
    }
    return summary;
  }

  signInCandidates(): LoginSummary[] {
    return this.#allEntries()
      .filter(({ record }) => Boolean(record.password || record.totpSecret))
      .map(({ id, record }) => toProviderSummary(id, record));
  }

  async listLogins(options: { query?: string } = {}): Promise<ProviderListResult> {
    const { logins, total } = filterLogins(this.signInCandidates(), options.query);
    return { logins, total, cached: true, synced_at: Date.now() };
  }

  async getLoginSecret(itemId: string): Promise<LoginSecret> {
    const entry = this.get(itemId);
    if (!entry) throw new Error(`No Nako password stored as ${itemId}`);
    return {
      provider: this.id,
      id: entry.id,
      name: entry.record.label,
      username: entry.record.username,
      password: entry.record.password,
      totpSecret: entry.record.totpSecret,
      uris: entry.record.uris,
    };
  }

  async getTotpCode(itemId: string, totpSecret?: string | null): Promise<string | null> {
    const secret = totpSecret ?? this.get(itemId)?.record.totpSecret ?? null;
    if (!secret) return null;
    const local = generateTotp(secret);
    if (!local) return null;
    if (local.remainingMs < 2000 && local.remainingMs > 0) {
      await Bun.sleep(local.remainingMs + 100);
      return generateTotp(secret)?.code ?? null;
    }
    return local.code;
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
    this.#fernet = null;
  }
}
