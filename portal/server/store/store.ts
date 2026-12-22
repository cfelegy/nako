// The portal's local auth and device state: passkeys, sign-in sessions, setup links, push subscriptions, settings, and inbox.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { MemberRole, PortalUser, SetConnection } from "../contracts/identity.ts";
import { LocalMachine } from "../contracts/machines.ts";
import { BadRequestError, squash } from "../errors.ts";

export const LOGIN_TTL = 30 * 24 * 3600;
export const LOGIN_RENEW_INTERVAL = 5 * 60;
export const SETUP_TTL = 3600;

const credentialColumns = `
    id BLOB PRIMARY KEY,
    cose_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at REAL NOT NULL,
    last_used_at REAL`;

// Keep the legacy `profile` column as the account ID so passkeys and setup links survive upgrades.
// Pre-account Portal servers must not see member passkeys or invites as owner credentials.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS credentials (${credentialColumns});
CREATE TABLE IF NOT EXISTS members (
    profile TEXT PRIMARY KEY CHECK (profile <> 'default' AND profile <> ''),
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','user')),
    status TEXT NOT NULL CHECK (status IN ('active','invited','revoked')),
    invite_hash TEXT UNIQUE,
    expires_at REAL
);
CREATE TABLE IF NOT EXISTS member_credentials (${credentialColumns},
    profile TEXT NOT NULL REFERENCES members(profile)
);
CREATE VIEW IF NOT EXISTS portal_credentials AS
    SELECT id, cose_key, sign_count, label, created_at, last_used_at, 'default' AS profile FROM credentials
    UNION ALL
    SELECT id, cose_key, sign_count, label, created_at, last_used_at, profile FROM member_credentials
    JOIN members USING(profile) WHERE status='active';
CREATE TABLE IF NOT EXISTS logins (
    token_hash TEXT PRIMARY KEY,
    credential_id BLOB NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS local_machines (
    id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    name TEXT,
    platform TEXT NOT NULL,
    UNIQUE(profile, key_hash)
);
CREATE TABLE IF NOT EXISTS setup_links (
    token_hash TEXT PRIMARY KEY,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    keys_json TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logins_credential ON logins(credential_id);
`;

export type InboxRow = { id: number; chat: string; text: string; created_at: number };
const Account = PortalUser.omit({ status: true });
const Member = Account.extend({ role: MemberRole });
const Credential = z.object({ id: z.instanceof(Uint8Array), cose_key: z.instanceof(Uint8Array), sign_count: z.number(), label: z.string() });
export type Credential = z.infer<typeof Credential>;
const CredentialRow = Credential.pick({ id: true, label: true }).extend({ created_at: z.number(), last_used_at: z.number().nullable() });
export type CredentialRow = z.infer<typeof CredentialRow>;

export type StoreOptions = {
  clock?: () => number;
  tokenUrlsafe?: (nbytes: number) => string;
  tokenHex?: (nbytes: number) => string;
};

type Row = unknown[];

export const sha256 = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const inboxRow = (r: Row): InboxRow => ({ id: r[0] as number, chat: r[1] as string, text: r[2] as string, created_at: r[3] as number });

export class Store {
  readonly db: Database;
  readonly clock: () => number;
  private readonly tokenUrlsafe: (nbytes: number) => string;

  constructor(readonly path: string, options: StoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.tokenUrlsafe = options.tokenUrlsafe ?? ((n) => randomBytes(n).toString("base64url"));
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o700);
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);
    this.db.run("PRAGMA busy_timeout=10000");
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private run(sql: string, args: SQLQueryBindings[] = []): Row[] {
    return this.db.query(sql).values(...args) as Row[];
  }

  private changes(sql: string, args: SQLQueryBindings[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.run(sql, args);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

  transaction<T>(body: () => T): T {
    return this.db.transaction(body).immediate();
  }

  // Accounts

  private owner() {
    return { account_id: "default", role: "owner" as const, name: z.string().parse(this.meta("name", "")) };
  }

  account(credentialId: Uint8Array): z.infer<typeof Account> {
    if (this.run("SELECT 1 FROM credentials WHERE id=?", [credentialId]).length) return this.owner();
    const member = this.db.query(`SELECT profile AS account_id, name, role FROM members JOIN member_credentials USING(profile)
      WHERE id=? AND status='active'`).get(credentialId);
    if (!member) throw new BadRequestError("Unknown passkey");
    return Member.parse(member);
  }

  accounts(): z.infer<typeof PortalUser>[] {
    // Management labels come from the owner, never from a member's editable greeting.
    const members = this.db.query(`SELECT profile AS account_id, coalesce(json_extract(value, '$'), profile) AS name, role, status
      FROM members LEFT JOIN meta ON meta.key='invite-name:' || profile ORDER BY name`).all();
    return [{ ...this.owner(), status: "active" }, ...PortalUser.array().parse(members)];
  }

  setName(accountId: string, name: string) {
    if (accountId === "default") this.setMeta("name", name);
    else this.run("UPDATE members SET name=? WHERE profile=? AND status='active'", [name, accountId]);
  }

  inviteConnection(accountId: string) {
    return SetConnection.nullable().parse(this.meta(`invite-connection:${accountId}`));
  }

  invite(name: string, role: z.infer<typeof MemberRole>, existingId?: string, connection?: z.infer<typeof SetConnection>) {
    return this.transaction(() => {
      const token = this.tokenUrlsafe(32);
      const expires = this.clock() + SETUP_TTL;
      const accounts = this.accounts();
      if (existingId !== undefined) {
        const member = accounts.find(user => user.account_id === existingId);
        if (!member || member.name !== name || member.status === "active") throw new BadRequestError("Cannot re-invite this account");
        this.run(`UPDATE members SET role=?, status='invited', invite_hash=?, expires_at=? WHERE profile=?`,
          [role, sha256(token), expires, existingId]);
        return { accountId: existingId, token, label: name };
      }
      const label = squash(name);
      if (!label || Array.from(label).length > 40) throw new BadRequestError("Use a name between 1 and 40 characters");
      if (label.toLowerCase() === "owner" || accounts.some(user => user.name.toLowerCase() === label.toLowerCase())) {
        throw new BadRequestError("That name is already in use");
      }
      const accountId = randomUUID();
      this.run(`INSERT INTO members (profile, name, role, status, invite_hash, expires_at) VALUES (?, ?, ?, 'invited', ?, ?)`,
        [accountId, label, role, sha256(token), expires]);
      this.setMeta(`invite-name:${accountId}`, label);
      if (connection) this.setMeta(`invite-connection:${accountId}`, connection);
      return { accountId, token, label };
    });
  }

  setRole(accountId: string, role: z.infer<typeof MemberRole>): boolean {
    return this.changes("UPDATE members SET role=? WHERE profile=? AND status='active'", [role, accountId]).changes === 1;
  }

  revokeAccount(accountId: string): boolean {
    return this.transaction(() => {
      this.run("DELETE FROM logins WHERE credential_id IN (SELECT id FROM member_credentials WHERE profile=?)", [accountId]);
      this.run("DELETE FROM member_credentials WHERE profile=?", [accountId]);
      this.run("DELETE FROM local_machines WHERE profile=?", [accountId]);
      this.setMeta(`invite-connection:${accountId}`, null);
      return this.changes("UPDATE members SET status='revoked', invite_hash=NULL, expires_at=NULL WHERE profile=?", [accountId]).changes === 1;
    });
  }

  // Local desktops. A null name marks a forgotten key: a retry after a lost
  // pairing response must never silently re-register a removed machine.
  pairMachine(profile: string, key: string, name: string, platform: string): string | null {
    return this.transaction(() => {
      const hash = sha256(key);
      const [previous] = this.run("SELECT id, name FROM local_machines WHERE profile=? AND key_hash=?", [profile, hash]);
      if (previous) return previous[1] === null ? null : String(previous[0]);
      const [count] = this.run("SELECT count(*) FROM local_machines WHERE profile=? AND name IS NOT NULL", [profile]);
      if (Number(count[0]) >= 32) throw new BadRequestError("Forget an old desktop before pairing another");
      const id = randomUUID();
      this.run("INSERT INTO local_machines(id,profile,key_hash,name,platform) VALUES (?,?,?,?,?)", [id, profile, hash, name, platform]);
      return id;
    });
  }

  machines(profile: string) {
    const query = this.db.query("SELECT id, name, platform FROM local_machines WHERE profile=? AND name IS NOT NULL ORDER BY name, id");
    return LocalMachine.pick({ id: true, name: true, platform: true }).array().parse(query.all(profile));
  }

  hasMachine(profile: string, id: string, key?: string): boolean {
    const [row] = this.run("SELECT key_hash FROM local_machines WHERE profile=? AND id=? AND name IS NOT NULL", [profile, id]);
    return !!row && (key === undefined || row[0] === sha256(key));
  }

  forgetMachine(profile: string, id: string): boolean {
    return this.changes("UPDATE local_machines SET name=NULL WHERE profile=? AND id=? AND name IS NOT NULL", [profile, id]).changes === 1;
  }

  machineLoginActive(profile: string, login: string): boolean {
    return this.run(`SELECT 1 FROM logins l JOIN portal_credentials c ON c.id=l.credential_id
      WHERE c.profile=? AND l.token_hash=? AND l.expires_at>=?`, [profile, login, this.clock()]).length > 0;
  }

  // Passkeys

  hasCredentials(): boolean {
    return this.run("SELECT 1 FROM credentials LIMIT 1").length > 0;
  }

  addCredential(credentialId: Uint8Array, coseKey: Uint8Array, signCount: number, label: string, accountId = "default"): void {
    this.transaction(() => {
      if (!credentialId.length || this.credential(credentialId)) throw new BadRequestError("Invalid or duplicate passkey");
      const args = [credentialId, coseKey, signCount, label, this.clock()];
      if (accountId === "default") {
        this.run("INSERT INTO credentials (id, cose_key, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?)", args);
        return;
      }
      const updated = this.changes(`UPDATE members SET status='active', invite_hash=NULL, expires_at=NULL
        WHERE profile=? AND status!='revoked'`, [accountId]);
      if (!updated.changes) throw new BadRequestError("Unknown account");
      this.setMeta(`invite-connection:${accountId}`, null);
      this.run("INSERT INTO member_credentials (id, cose_key, sign_count, label, created_at, profile) VALUES (?, ?, ?, ?, ?, ?)", [...args, accountId]);
    });
  }

  credential(credentialId: Uint8Array): Credential | null {
    const row = this.db.query("SELECT id, cose_key, sign_count, label FROM portal_credentials WHERE id=?").get(credentialId);
    return row ? Credential.parse(row) : null;
  }

  credentials(accountId = "default"): CredentialRow[] {
    const rows = this.db.query("SELECT id, label, created_at, last_used_at FROM portal_credentials WHERE profile=? ORDER BY created_at");
    return CredentialRow.array().parse(rows.all(accountId));
  }

  usedCredential(credentialId: Uint8Array, signCount: number): void {
    const args = [signCount, this.clock(), credentialId];
    this.run("UPDATE credentials SET sign_count=?, last_used_at=? WHERE id=?", args);
    this.run("UPDATE member_credentials SET sign_count=?, last_used_at=? WHERE id=?", args);
  }

  removeCredential(credentialId: Uint8Array, accountId = "default"): boolean {
    return this.transaction(() => {
      const removed = accountId === "default"
        ? this.changes("DELETE FROM credentials WHERE id=?", [credentialId])
        : this.changes("DELETE FROM member_credentials WHERE id=? AND profile=?", [credentialId, accountId]);
      if (!removed.changes) return false;
      this.run("DELETE FROM logins WHERE credential_id=?", [credentialId]);
      return true;
    });
  }

  // Sign-in sessions

  startLogin(credentialId: Uint8Array): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.transaction(() => {
      this.run("DELETE FROM logins WHERE expires_at<?", [now]);
      this.run("INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
        sha256(token), credentialId, now, now + LOGIN_TTL,
      ]);
    });
    return token;
  }

  login(token: string | null | undefined): Uint8Array | null {
    if (!token) return null;
    const now = this.clock();
    const rows = this.run(
      "SELECT l.credential_id, l.expires_at FROM logins l JOIN portal_credentials c ON c.id=l.credential_id WHERE l.token_hash=?",
      [sha256(token)],
    );
    if (!rows.length || (rows[0]![1] as number) < now) return null;
    const credentialId = rows[0]![0] as Uint8Array;
    if ((rows[0]![1] as number) <= now + LOGIN_TTL - LOGIN_RENEW_INTERVAL) {
      this.run("UPDATE logins SET expires_at=? WHERE token_hash=?", [now + LOGIN_TTL, sha256(token)]);
    }
    return credentialId;
  }

  endLogin(token: string | null | undefined): void {
    if (token) this.run("DELETE FROM logins WHERE token_hash=?", [sha256(token)]);
  }

  // Setup links

  newSetupLink(): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.transaction(() => {
      this.run("DELETE FROM setup_links WHERE expires_at<?", [now]);
      this.run("INSERT INTO setup_links (token_hash, expires_at) VALUES (?, ?)", [sha256(token), now + SETUP_TTL]);
    });
    return token;
  }

  setupAccountId(token: string): string | null {
    const args = [sha256(token), this.clock()];
    if (this.run("SELECT 1 FROM setup_links WHERE token_hash=? AND expires_at>=?", args).length) return "default";
    const invite = this.run("SELECT profile FROM members WHERE invite_hash=? AND expires_at>=? AND status='invited'", args);
    return z.string().nullable().parse(invite[0]?.[0] ?? null);
  }

  useSetupLink(token: string, accountId = "default"): boolean {
    const args = [sha256(token), this.clock()];
    if (accountId === "default") return this.changes("DELETE FROM setup_links WHERE token_hash=? AND expires_at>=?", args).changes === 1;
    return this.changes(`UPDATE members SET invite_hash=NULL, expires_at=NULL
      WHERE invite_hash=? AND expires_at>=? AND profile=? AND status='invited'`, [...args, accountId]).changes === 1;
  }

  // Small settings

  meta(key: string, fallback: unknown = null): unknown {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    return rows.length ? JSON.parse(rows[0]![0] as string) : fallback;
  }

  setMeta(key: string, value: unknown): void {
    this.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
  }

  // Push subscriptions

  addPush(endpoint: string, keys: unknown): void {
    this.run("INSERT OR REPLACE INTO push_subscriptions (endpoint, keys_json, created_at) VALUES (?, ?, ?)", [
      endpoint, JSON.stringify(keys), this.clock(),
    ]);
  }

  pushes(): Array<{ endpoint: string; keys: unknown }> {
    return this.run("SELECT endpoint, keys_json FROM push_subscriptions").map((r) => ({
      endpoint: r[0] as string, keys: JSON.parse(r[1] as string),
    }));
  }

  removePush(endpoint: string): void {
    this.run("DELETE FROM push_subscriptions WHERE endpoint=?", [endpoint]);
  }

  // Inbox

  deliver(chat: string, text: string): number {
    return this.changes("INSERT INTO inbox (chat, text, created_at) VALUES (?, ?, ?)", [chat, text, this.clock()]).lastInsertRowid;
  }

  inbox(limit = 200): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox ORDER BY id DESC LIMIT ?", [limit]).map(inboxRow);
  }

  inboxAfter(cursor = 0, limit = 50): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox WHERE id>? ORDER BY id ASC LIMIT ?", [cursor, limit]).map(inboxRow);
  }
}
