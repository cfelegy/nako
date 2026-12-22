import { constants as sqliteFlags, Database as BunSqlite } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Fernet } from "./fernet.ts";
import { SecretsVault } from "./vault.ts";

const LEGACY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function legacyHomes(from: string): Array<{ name: string; home: string }> {
  const out = [{ name: "default", home: from }];
  const dir = join(from, "profiles");
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && LEGACY_NAME_RE.test(entry.name) && entry.name !== "default") {
      out.push({ name: entry.name, home: join(dir, entry.name) });
    }
  }
  return out;
}

/** Opens a source SQLite file so reading it can't write to, lock out, or add files beside it. */
function openSourceSqlite(path: string): BunSqlite {
  const uri = `file:${path.replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
  // A live writer keeps its -wal and -shm; read through them. With none, the file is the whole
  // database, and `immutable` reads it without creating either.
  const mode = existsSync(`${path}-wal`) ? "mode=ro" : "immutable=1";
  const db = new BunSqlite(`${uri}?${mode}`, sqliteFlags.SQLITE_OPEN_READONLY | sqliteFlags.SQLITE_OPEN_URI);
  db.run("PRAGMA query_only = ON");
  return db;
}

type SecretRow = { name: string; value: Uint8Array; note: string; origin: string; created_at: number; updated_at: number };

export function migrateVault(srcHome: string, dstHome: string, legacy: string): void {
  const srcDir = join(srcHome, "agent-secrets");
  const srcDb = join(srcDir, "vault.db");
  const srcKeyPath = join(srcDir, "vault.key");
  if (!existsSync(srcDb)) return;
  const dstDir = join(dstHome, "agent-secrets");
  const dstKeyPath = join(dstDir, "vault.key");
  const srcKey = readFileSync(srcKeyPath);
  if (!existsSync(dstKeyPath) && existsSync(join(dstDir, "vault.db"))) throw new Error("Existing vault is missing its key");
  // Creates the target vault (schema, modes) the way the runtime opens it.
  new SecretsVault(dstHome).close();
  const dstKey = readFileSync(dstKeyPath);
  const sameKey = srcKey.toString("ascii").trim() === dstKey.toString("ascii").trim();
  const srcFernet = new Fernet(srcKey);
  const dstFernet = new Fernet(dstKey);

  const source = openSourceSqlite(srcDb);
  const target = new BunSqlite(join(dstDir, "vault.db"));
  let written = 0;
  try {
    const rows = source.query<SecretRow, []>("SELECT name, value, note, origin, created_at, updated_at FROM secrets").all();
    const lookup = target.query<{ value: Uint8Array }, [string]>("SELECT value FROM secrets WHERE name = ?");
    const insert = target.query(
      `INSERT INTO secrets (name, value, note, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    target.transaction(() => {
      for (const row of rows) {
        let name = row.name;
        const plain = srcFernet.decrypt(Buffer.from(row.value));
        // Keep both on a name collision. Stable suffixes make a retry safe, even with long names.
        let n = 0;
        let existing = lookup.get(name);
        while (existing && !dstFernet.decrypt(Buffer.from(existing.value)).equals(plain)) {
          const suffix = createHash("sha256").update(`${legacy}:${row.name}:${n++}`).digest("hex").slice(0, 12);
          name = `${row.name.slice(0, 51)}_${suffix}`;
          existing = lookup.get(name);
        }
        if (existing) continue;
        const value = sameKey ? row.value : dstFernet.encrypt(plain);
        written += insert.run(name, value, row.note, row.origin, row.created_at, row.updated_at).changes;
      }
    }).immediate();
  } finally {
    source.close();
    target.close();
  }
  chmodSync(join(dstDir, "vault.db"), 0o600);
  if (written > 0) {
    const revision = join(dstDir, "revision");
    const tmp = `${revision}.migrate-tmp`;
    writeFileSync(tmp, `${Date.now() / 1000}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, revision);
  }
}
