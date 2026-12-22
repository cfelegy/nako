import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { parseEnvFile } from "../src/config/index.ts";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { SkillsStore } from "../src/skills/store.ts";
import { Fernet, generateFernetKey } from "../src/vault/fernet.ts";
import { SecretsVault } from "../src/vault/vault.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionStore on Kysely (SQLite)", () => {
  test("an upgrade keeps colliding owner chats and handoffs separate from member history", async () => {
    const path = join(makeTempDir("nako-state-"), "state.db");
    const legacy = await openDatabase(path);
    try {
      await sql`INSERT INTO sessions (id, source, profile_name, user_id, chat_id, started_at, parent_session_id, ended_at, end_reason) VALUES
        ('main', 'portal', 'default', 'owner', 'topic', 1, NULL, NULL, NULL),
        ('old', 'portal', 'work', 'owner', 'topic', 2, NULL, 3, 'handoff'),
        ('next', 'portal', 'work', 'owner', 'topic', 3, 'old', NULL, NULL),
        ('guest', 'portal', 'reader', 'member', 'topic', 4, NULL, NULL, NULL),
        ('orphan', 'portal', 'unknown', 'member', 'topic', 5, NULL, NULL, NULL),
        ('untagged', 'portal', 'unknown', NULL, 'prior', 5, NULL, NULL, NULL),
        ('reserved', 'portal', 'former', NULL, 'other', 6, NULL, NULL, NULL),
        ('home', 'portal', 'default', NULL, 'inbox', 7, NULL, NULL, NULL),
        ('notes', 'portal', 'work', NULL, 'inbox', 8, NULL, NULL, NULL),
        ('external', 'slack', 'work', 'U1', 'C1', 9, NULL, NULL, NULL)`.execute(legacy.db);
      const store = new SessionStore(legacy);
      await store.setKv("portal:role:reader", "user");
      await store.setKv("portal:role:former", "revoked");
      for (const sessionId of ["old", "guest", "orphan", "reserved"]) {
        await store.appendMessage({ sessionId, role: "user", content: "marmalade" });
      }
    } finally {
      await legacy.close();
    }
    for (let i = 0; i < 2; i++) {
      const db = await openDatabase(path);
      try {
        const store = new SessionStore(db);
        expect((await store.listSessions()).map(row => row.id).toSorted()).toEqual(["external", "home", "main", "next", "notes"]);
        expect(await store.findByChatId("slack", "C1")).toBeNull();
        expect((await store.liveSession("old"))?.id).toBe("next");
        expect((await store.findByChatId("portal", "topic"))?.id).toBe("main");
        expect((await store.findByChatId("portal", "inbox"))?.id).toBe("home");
        expect((await store.searchPortalSessions("marmalade")).map(hit => hit.id)).toEqual(["next"]);
        expect((await store.searchPortalSessions("marmalade", "reader")).map(hit => hit.id)).toEqual(["guest"]);
        expect((await store.getSession("orphan"))?.account_id).toBe("unknown");
      } finally {
        await db.close();
      }
    }
  });

  test("creates sessions, appends messages, searches via FTS5, and records usage", async () => {
    const appDb = await openDatabase(":memory:");
    try {
      const store = new SessionStore(appDb);
      const sess = await store.createSession({
        source: "portal",
        chatId: "chat-abc",
        title: "Build bun backend",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "user",
        content: "Let us migrate everything to Kysely and Zod",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "assistant",
        content: "Kysely works across SQLite and Postgres cleanly.",
      });
      await store.recordUsage({
        sessionId: sess.id,
        model: "claude-opus-4-6",
        provider: "anthropic",
        inputTokens: 1200,
        outputTokens: 350,
        cacheReadTokens: 800,
      });

      const found = await store.findByChatId("portal", "chat-abc");
      expect(found?.id).toBe(sess.id);
      expect(found?.message_count).toBe(2);
      expect(found?.input_tokens).toBe(1200);

      const hits = await store.searchMessages("Kysely Postgres");
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]?.sessionId).toBe(sess.id);

      await store.setArchived(sess.id, true);
      expect((await store.listSessions({ source: "portal" })).length).toBe(0);
      expect((await store.listSessions({ source: "portal", archived: true })).length).toBe(1);
    } finally {
      await appDb.close();
    }
  });
});

const pgTestUrl = process.env.NAKO_TEST_POSTGRES_URL;
for (const [engine, url] of [["SQLite", ":memory:"], ["Postgres", pgTestUrl]] as const) {
  test.skipIf(!url)(`concurrent Claude account claims on ${engine} preserve an eligible winner`, async () => {
    const db = await openDatabase(url!);
    try {
      const store = new SessionStore(db);
      const key = `claude_account:${crypto.randomUUID()}`;
      const [a, b] = await Promise.all([
        store.claimClaudeAccount(key, "A", ["A", "B"]), store.claimClaudeAccount(key, "B", ["B", "A"]),
      ]);
      expect(a).toBe(b);
      expect(await store.claimClaudeAccount(key, "C", ["C"])).toBe("C");
    } finally {
      await db.close();
    }
  });

  test.skipIf(!url)(`rolling Portal cache rates on ${engine}`, async () => {
    const db = await openDatabase(url!);
    try {
      const store = new SessionStore(db);
      const accountId = `cache-${crypto.randomUUID()}`;
      const first = await store.createSession({ source: "portal", userId: "member", accountId });
      const second = await store.createSession({ source: "portal", userId: "member", accountId });
      const slack = await store.createSession({ source: "slack", accountId });
      const other = await store.createSession({ source: "portal", userId: "member", accountId: accountId + "-other" });
      const record = (sessionId: string, provider: string, inputTokens: number, cacheReadTokens?: number) =>
        store.recordUsage({ sessionId, provider, model: "test", inputTokens, cacheReadTokens, outputTokens: 0 });
      await record(first.id, "cold", 20, 0);
      await record(first.id, "mixed", 100, 100);
      await record(second.id, "mixed", 300, 0);
      await record(slack.id, "mixed", 300, 300);
      await record(other.id, "mixed", 300, 300);
      await record(first.id, "unreported", 40);
      await record(first.id, "empty", 0, 0);
      await record(first.id, "expired", 300, 300);
      await db.db.updateTable("portal_cache_usage").set({ recorded_at: Date.now() / 1000 - 21601 })
        .where("profile_name", "=", accountId).where("provider", "=", "expired").execute();
      expect((await store.portalCacheRates(accountId)).toSorted((a, b) => a.provider.localeCompare(b.provider)))
        .toEqual([{ provider: "cold", rate: 0 }, { provider: "mixed", rate: 0.25 }]);
      expect(await store.portalCacheRates(accountId + "-other")).toEqual([{ provider: "mixed", rate: 1 }]);
    } finally {
      await db.close();
    }
  });
}

describe.skipIf(!pgTestUrl)("SessionStore on Kysely (Postgres)", () => {
  test("runs session CRUD, usage, and full-text search on Postgres", async () => {
    const appDb = await openDatabase(pgTestUrl!);
    try {
      const store = new SessionStore(appDb);
      const sess = await store.createSession({
        source: "portal",
        chatId: `pg-${Date.now()}`,
        title: "Postgres smoke test",
      });
      await store.appendMessage({
        sessionId: sess.id,
        role: "user",
        content: "Verifying Postgres tsvector search works natively",
      });
      const hits = await store.searchMessages("tsvector natively");
      expect(hits.some((h) => h.sessionId === sess.id)).toBe(true);
    } finally {
      await appDb.close();
    }
  });
});

describe("Fernet + SecretsVault", () => {
  test("encrypts, decrypts, rejects tampered tokens, and redacts secret values", () => {
    const key = generateFernetKey();
    const f = new Fernet(key);
    const token = f.encrypt("super-secret-api-token-123");
    expect(f.decrypt(token).toString("utf8")).toBe("super-secret-api-token-123");

    const tampered = Buffer.from(token);
    tampered[tampered.length - 5] = tampered[tampered.length - 5]! ^ 0x01;
    expect(() => f.decrypt(tampered)).toThrow();

    const home = makeTempDir("nako-vault-");
    const vault = new SecretsVault(home);
    try {
      vault.put("STRIPE_KEY", "sk_live_abc123456789", { note: "test key", origin: "you" });
      expect(vault.get("STRIPE_KEY")).toBe("sk_live_abc123456789");
      expect(vault.list().map((s) => s.name)).toEqual(["STRIPE_KEY"]);
      expect(vault.redact("curl -H sk_live_abc123456789")).toBe("curl -H [REDACTED:STRIPE_KEY]");
      expect(vault.remove("STRIPE_KEY")).toBe(true);
      expect(vault.get("STRIPE_KEY")).toBeNull();
    } finally {
      vault.close();
    }
  });
});

describe("SkillsStore and environment", () => {
  test("discovers, views, and patches skills", () => {
    const home = makeTempDir("nako-skills-");
    const skills = new SkillsStore(home);
    skills.create(
      "demo-skill",
      `---\nname: demo-skill\ndescription: "Use when testing skills."\n---\n\n# Demo\nHello\n`,
      "software-development",
    );
    expect(skills.list().map((s) => s.name)).toEqual(["demo-skill"]);
    skills.writeLinkedFile("demo-skill", "references/guide.md", "Guide body");
    expect(skills.view("demo-skill", "references/guide.md").content).toBe("Guide body");
    skills.patch("demo-skill", "Hello", "Updated");
    expect(skills.view("demo-skill").content).toContain("Updated");
  });

  test("parses .env files", () => {
    expect(parseEnvFile('FOO="bar"\nexport BAZ=123\n# comment\n')).toEqual({
      FOO: "bar",
      BAZ: "123",
    });
  });
});
