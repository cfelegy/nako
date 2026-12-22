import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Fernet, generateFernetKey } from "./fernet.ts";

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_NOTE_CHARS = 500;

export const SecretMetaSchema = z.object({
  name: z.string(),
  note: z.string(),
  origin: z.string(),
  created_at: z.coerce.number(),
  updated_at: z.coerce.number(),
});

export type SecretMeta = z.infer<typeof SecretMetaSchema>;
type PutOptions = { note?: string; origin?: "you" | "agent" };

export function checkSecretName(name: string): string {
  const trimmed = name.trim();
  if (!SECRET_NAME_RE.test(trimmed)) {
    throw new Error("A secret's name is letters, digits and _ (like STRIPE_KEY), up to 64 characters");
  }
  return trimmed;
}

/**
 * 100% file-format compatible with agent-secrets (`agent-secrets/vault.db` + `vault.key` + `revision`).
 */
export class SecretsVault {
  readonly dir: string;
  readonly dbPath: string;
  readonly keyPath: string;
  readonly revisionPath: string;
  readonly #fernet: Fernet;
  readonly #db: Database;

  constructor(rootHome: string) {
    this.dir = join(rootHome, "agent-secrets");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    this.dbPath = join(this.dir, "vault.db");
    this.keyPath = join(this.dir, "vault.key");
    this.revisionPath = join(this.dir, "revision");
    this.#fernet = new Fernet(this.#loadOrCreateKey());
    this.#db = new Database(this.dbPath, { create: true });
    chmodSync(this.dbPath, 0o600);
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS secrets (
        name TEXT PRIMARY KEY,
        value BLOB NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      )
    `);
  }

  #loadOrCreateKey(): Buffer {
    if (existsSync(this.keyPath)) {
      return readFileSync(this.keyPath);
    }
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

  #touchRevision(): void {
    writeFileSync(this.revisionPath, `${Date.now() / 1000}\n`, "utf8");
  }

  list(): SecretMeta[] {
    const rows = this.#db
      .query("SELECT name, note, origin, created_at, updated_at FROM secrets ORDER BY name COLLATE NOCASE")
      .all();
    return rows.map((r) => SecretMetaSchema.parse(r));
  }

  about(name: string): SecretMeta | null {
    const valid = checkSecretName(name);
    const row = this.#db
      .query("SELECT name, note, origin, created_at, updated_at FROM secrets WHERE name = ?")
      .get(valid);
    return row ? SecretMetaSchema.parse(row) : null;
  }

  get(name: string): string | null {
    const valid = checkSecretName(name);
    const row = this.#db.query<{ value: Uint8Array }, [string]>("SELECT value FROM secrets WHERE name = ?").get(valid);
    if (!row) return null;
    return this.#fernet.decrypt(Buffer.from(row.value)).toString("utf8");
  }

  allValues(): Array<{ name: string; value: string }> {
    const rows = this.#db.query<{ name: string; value: Uint8Array }, []>("SELECT name, value FROM secrets").all();
    return rows.map((r) => ({
      name: r.name,
      value: this.#fernet.decrypt(Buffer.from(r.value)).toString("utf8"),
    }));
  }

  put(name: string, value: string, options: PutOptions & { createOnly: true }): SecretMeta | null;
  put(name: string, value: string, options?: PutOptions): SecretMeta;
  put(name: string, value: string, options?: PutOptions & { createOnly?: true }): SecretMeta | null {
    const valid = checkSecretName(name);
    if (!value) {
      throw new Error("The secret is empty");
    }
    if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
      throw new Error("Secrets must be under 64 KiB");
    }
    const origin = options?.origin ?? "you";
    const now = Date.now() / 1000;
    const encrypted = this.#fernet.encrypt(value);
    const existing = options?.createOnly ? null : this.about(valid);
    const note =
      options?.note === undefined
        ? (existing?.note ?? "")
        : options.note.trim().slice(0, MAX_NOTE_CHARS);

    if (existing) {
      this.#db
        .query("UPDATE secrets SET value = ?, note = ?, origin = ?, updated_at = ? WHERE name = ?")
        .run(encrypted, note, origin, now, valid);
    } else {
      const conflict = options?.createOnly ? " ON CONFLICT(name) DO NOTHING" : "";
      const result = this.#db
        .query(`INSERT INTO secrets (name, value, note, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)${conflict}`)
        .run(valid, encrypted, note, origin, now, now);
      if (result.changes === 0) return null;
    }
    this.#touchRevision();
    return this.about(valid)!;
  }

  remove(name: string): boolean {
    const valid = checkSecretName(name);
    const res = this.#db.query("DELETE FROM secrets WHERE name = ?").run(valid);
    if (res.changes > 0) {
      this.#touchRevision();
      return true;
    }
    return false;
  }

  redact(text: string): string {
    let out = text;
    for (const { name, value } of this.allValues()) {
      if (value.length >= 6 && out.includes(value)) {
        out = out.replaceAll(value, `[REDACTED:${name}]`);
      }
      if (name.startsWith("PASSKEY_") && value.includes('"nako_passkey"')) {
        try {
          const parsed = z.object({ privateKey: z.string().min(6) }).safeParse(JSON.parse(value));
          if (parsed.success && out.includes(parsed.data.privateKey)) {
            out = out.replaceAll(parsed.data.privateKey, `[REDACTED:${name}]`);
          }
        } catch {
          /* ignore malformed entry */
        }
      }
    }
    return out;
  }

  close(): void {
    this.#db.close();
  }
}
