import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSessionAccounts, openDatabase } from "../../../../agent/src/db/database.ts";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { PlatformLog } from "../../../../agent/src/db/platform-log.ts";
import { googleHistory } from "../../../../agent/src/db/work.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { createContextTools } from "../context.ts";
import { createBuiltinTools } from "../tools/index.ts";
import { createCoreTools } from "../../../../agent/src/tools/core.ts";

const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function seedDocStore(rootHome: string) {
  const storeRoot = join(rootHome, "doc-store");
  const repoGit = join(storeRoot, "repo", ".git", "refs", "heads");
  mkdirSync(repoGit, { recursive: true });
  writeFileSync(join(storeRoot, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repoGit, "main"), "abc123def4567890abc123def4567890abc123de\n");

  const db = new Database(join(storeRoot, "index.sqlite"));
  db.run(`
    CREATE TABLE docs (
      doc_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      remote_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT '',
      doc_type TEXT NOT NULL DEFAULT 'other',
      folder_path TEXT NOT NULL DEFAULT '',
      parents_json TEXT NOT NULL DEFAULT '[]',
      owners_json TEXT NOT NULL DEFAULT '[]',
      last_modifying_user TEXT NOT NULL DEFAULT '',
      modified_time TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      head_revision_id TEXT NOT NULL DEFAULT '',
      md5_checksum TEXT NOT NULL DEFAULT '',
      size_bytes INTEGER,
      web_view_link TEXT NOT NULL DEFAULT '',
      local_path TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL DEFAULT '',
      trashed INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      location TEXT NOT NULL,
      deep_link TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      line_start INTEGER,
      line_end INTEGER
    );
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      title, folder_path, location, content, tokenize='porter unicode61'
    );
  `);

  const insertDoc = db.query(`
    INSERT INTO docs(doc_id, source, account, remote_id, name, mime_type, doc_type, folder_path, modified_time, version, head_revision_id, web_view_link, local_path, trashed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChunk = db.query(`
    INSERT INTO chunks(doc_id, chunk_index, location, deep_link, content) VALUES (?, ?, ?, ?, ?)
  `);
  const insertFts = db.query(`
    INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)
  `);

  insertDoc.run(
    "gdrive:work:doc1",
    "gdrive",
    "work",
    "doc1",
    "Op Model Logic",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Operating Model Forecast",
    "2026-12-04T12:00:00Z",
    "5",
    "rev_5",
    "https://docs.google.com/document/d/doc1/edit",
    "drive/work/Finance x Nako/Operating Model Forecast/Op Model Logic__doc1",
    0,
  );
  const c1 = insertChunk.run(
    "gdrive:work:doc1",
    0,
    "Heading: Monthly Vintages",
    "https://docs.google.com/document/d/doc1/edit#heading=h.vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  insertFts.run(
    Number(c1.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Monthly Vintages",
    "Decide whether or not to capitalize monthly vintage scrap-rate curves for credit loss reserves.",
  );
  const c1b = insertChunk.run(
    "gdrive:work:doc1",
    1,
    "Heading: Loss Reserves",
    "https://docs.google.com/document/d/doc1/edit#heading=h.reserves",
    "Revenue not recognized until delivery completes.",
  );
  insertFts.run(
    Number(c1b.lastInsertRowid),
    "Op Model Logic",
    "Finance x Nako/Operating Model Forecast",
    "Heading: Loss Reserves",
    "Revenue not recognized until delivery completes.",
  );

  insertDoc.run(
    "gdrive:work:sheet1",
    "gdrive",
    "work",
    "sheet1",
    "Close Schedule",
    "application/vnd.google-apps.spreadsheet",
    "sheet",
    "Finance x Nako/Month End Close",
    "2026-11-15T08:00:00Z",
    "2",
    "",
    "https://docs.google.com/spreadsheets/d/sheet1/edit",
    "drive/work/Finance x Nako/Month End Close/Close Schedule__sheet1",
    0,
  );
  const c2 = insertChunk.run(
    "gdrive:work:sheet1",
    0,
    "Tab: Summary, Rows 1-25",
    "https://docs.google.com/spreadsheets/d/sheet1/edit#gid=0&range=A1:D25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );
  insertFts.run(
    Number(c2.lastInsertRowid),
    "Close Schedule",
    "Finance x Nako/Month End Close",
    "Tab: Summary, Rows 1-25",
    "R2: November | vintage cohort | 12500 [=SUM(C2:C10)]",
  );

  insertDoc.run(
    "gdrive:work:trashed1",
    "gdrive",
    "work",
    "trashed1",
    "Old Vintage Draft",
    "application/vnd.google-apps.document",
    "doc",
    "Finance x Nako/Archive",
    "2026-12-05T00:00:00Z",
    "1",
    "rev_1",
    "https://docs.google.com/document/d/trashed1/edit",
    "drive/work/Finance x Nako/Archive/Old Vintage Draft__trashed1",
    1,
  );
  const c3 = insertChunk.run(
    "gdrive:work:trashed1",
    0,
    "Heading: Deleted",
    "https://docs.google.com/document/d/trashed1/edit#heading=h.del",
    "Old vintage numbers should not appear in active search.",
  );
  insertFts.run(
    Number(c3.lastInsertRowid),
    "Old Vintage Draft",
    "Finance x Nako/Archive",
    "Heading: Deleted",
    "Old vintage numbers should not appear in active search.",
  );

  db.close();
  return storeRoot;
}

const texts = (rows: unknown[][]) => rows.map(([text]) => text).toSorted();

describe("search_context", () => {
  test("connected services don't mix shared GitHub and ERP caches into Drive results", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-context-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const docs = new Database(join(seedDocStore(home), "index.sqlite"));
    docs.run("UPDATE docs SET source='erp_context',doc_id='erp:one' WHERE doc_id='gdrive:work:sheet1'");
    docs.run("UPDATE chunks SET doc_id='erp:one' WHERE doc_id='gdrive:work:sheet1'");
    docs.close();
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    await new PlatformLog(store).putItem({ source: "github", channel: "example/project", id: "42", text: "vintage" });
    const built = createBuiltinTools({ rootHome: home, sessions: store, historyPath: path });
    cleanups.push(() => built.shutdown());
    const ctx = { accountId: "default", sessionId: "one", rootHome: home, cwd: home };
    const member = { ...ctx, work: { accounts: { github: "a", erp: "b", google: null }, scope: "test", sources: new Set<string>() } };
    const search = (c: ToolContext) => built.registry.call("search_context", { query: "vintage", sql: "select channel, place from hits order by channel, place" }, c);
    expect(await search(ctx)).toMatchObject({ rows: [["doc", "Close Schedule"], ["doc", "Op Model Logic"], ["github", "example/project"]] });
    expect(await search(member)).toMatchObject({ rows: [["doc", "Op Model Logic"]] });
    expect(await built.registry.call("search_context", { doc_id: "erp:one" }, member)).toMatchObject({ error: expect.stringContaining("ERP") });
  });

  test("searches chats, Slack and docs in one ranked list of same-shaped rows, with filters, sql and doc reads", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-context-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const storeRoot = seedDocStore(home);
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const access = new AccessStore(store);

    // A portal chat from before Slack logging began, and a Slack chat whose messages are also in the platform log.
    const portal = await store.createSession({ source: "portal", chatId: "p1" });
    await store.appendMessage({ sessionId: portal.id, role: "user", content: "what did we decide on the vintage curve", timestamp: 1_000 });
    const slackChat = await store.createSession({ source: "slack", userId: "U1", chatId: "C1:1.0" });
    const log = new PlatformLog(store);
    await log.record({ platform: "slack", kind: "message", channel: "C1", messageId: "1.0", userId: "U1", userName: "robin", text: "vintage curve looks off" });
    await store.appendMessage({ sessionId: slackChat.id, role: "user", content: "vintage curve looks off", sender: { type: "user", id: "U1" } });
    await store.setKv("gateway-channel:default:slack:C1", "demo-project");

    const built = createBuiltinTools({ rootHome: home, sessions: store, access, historyPath: path });
    cleanups.push(() => built.shutdown());
    const as = (sessionId: string, platform: string): ToolContext => ({ sessionId, platform, accountId: "default", rootHome: home, cwd: home });
    const call = async (args: unknown, ctx = as(portal.id, "portal")) => (await built.registry.call("search_context", args, ctx)) as Record<string, any>;

    // One query reaches every channel; the Slack message shows once, and the trashed doc not at all.
    const all = await call({ query: "vintage" });
    expect(all.results.map((r: any) => [r.channel, r.place]).toSorted()).toEqual([
      ["chat", "p1"],
      ["doc", "Close Schedule"],
      ["doc", "Op Model Logic"],
      ["slack", "#demo-project"],
    ]);
    const slack = all.results.find((r: any) => r.channel === "slack");
    expect(slack).toMatchObject({ who: "robin", place_id: "C1", link: "slack:C1/1.0" });
    expect(all.results.find((r: any) => r.place === "Op Model Logic").link).toBe("https://docs.google.com/document/d/doc1/edit#heading=h.vintages");

    // Channel and date filters narrow it.
    expect((await call({ query: "vintage", channels: ["doc"] })).results.map((r: any) => r.place_id).toSorted()).toEqual(["gdrive:work:doc1", "gdrive:work:sheet1"]);
    expect((await call({ query: "vintage", channels: ["chat", "slack"], before: "1970-01-02" })).results.map((r: any) => r.channel)).toEqual(["chat"]);

    // Freeform sql reads every source through the same view, and refuses writes.
    const bySource = await call({ sql: "SELECT channel, COUNT(*) FROM context WHERE text LIKE '%vintage%' GROUP BY channel ORDER BY channel" });
    expect(bySource.rows).toEqual([["chat", 1], ["doc", 2], ["slack", 1]]);
    const hits = await call({ query: "vintage", sql: "SELECT channel FROM hits WHERE channel = 'slack'" });
    expect(hits.rows).toEqual([["slack"]]);
    expect(await call({ sql: "DELETE FROM messages" })).toMatchObject({ error: expect.any(String) });
    expect(await store.getMessages(portal.id)).toHaveLength(1);
    // Without a local chat file (Postgres), docs are still searched and still can't be written.
    const docsOnly = createContextTools({ rootHome: home, env: {} }).find((t) => t.name === "search_context")!;
    const bare = { channels: ["doc"], params: [], limit: 30, max_cell: 4000 };
    expect(await docsOnly.execute({ ...bare, sql: "DELETE FROM docs.chunks" } as never, as(portal.id, "portal"))).toMatchObject({ error: expect.any(String) });
    expect(((await docsOnly.execute({ ...bare, query: "vintage" } as never, as(portal.id, "portal"))) as { results: unknown[] }).results).toHaveLength(2);

    // Read one chunk by id and record a judgment against the index commit.
    const single = await call({ doc_id: "gdrive:work:doc1", limit: 1 });
    expect(single).toMatchObject({ doc: { name: "Op Model Logic" }, total_chunks: 2, has_more: true });
    expect(await call({ log_outcome: "miss", query: "bad debt", doc_id: "gdrive:work:doc1", how_found: "rg" })).toMatchObject({ recorded: true, index_commit: "abc123def4567890abc123def4567890abc123de" });
    const logDb = new Database(join(storeRoot, "search_log.sqlite"), { readonly: true });
    expect(logDb.query("SELECT outcome, doc_id, how_found FROM search_judgments").all()).toEqual([{ outcome: "miss", doc_id: "gdrive:work:doc1", how_found: "rg" }]);
    logDb.close();

    // Without shared workspace access, this Slack reader gets scoped results and no docs.
    const theirs = await store.createSession({ source: "slack", userId: "U2", chatId: "C2:2.0" });
    await store.appendMessage({ sessionId: theirs.id, role: "user", content: "vintage from two", sender: { type: "user", id: "U2" } });
    await access.add("slack-admins", ["U1"]);
    const coworker = await call({ query: "vintage" }, as(slackChat.id, "slack"));
    expect(coworker.results.map((r: any) => r.channel)).toEqual(["slack"]);
    expect(coworker.scope).toBeTruthy();
    expect(await call({ doc_id: "gdrive:work:doc1" }, as(slackChat.id, "slack"))).toMatchObject({ error: expect.any(String) });
  });

  test("a Slack participant cannot read member chats or imported chats from a different workspace with the same sender id", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-accounts-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const owner = await store.createSession({ source: "portal", chatId: "notes" });
    await store.appendMessage({ sessionId: owner.id, role: "user", content: "owner lantern" });
    await store.setKv("portal:role:reader", "user");
    const member = await store.createSession({ source: "portal", chatId: "notes", accountId: "reader", userId: "member" });
    await store.appendMessage({ sessionId: member.id, role: "user", content: "reader lantern", sender: { type: "user", id: "U1" } });
    await new PlatformLog(store).record({ platform: "slack", kind: "message", channel: "C1", messageId: "1.0", text: "Slack lantern" });
    const slack = await store.createSession({ source: "slack", userId: "U1", chatId: "C1:1.0" });
    await store.appendMessage({ sessionId: slack.id, role: "user", content: "Slack lantern" });
    const imported = await store.createSession({ source: "slack", userId: "U1", chatId: "C2:2.0" });
    await store.appendMessage({ sessionId: imported.id, role: "user", content: "Imported lantern" });
    await store.db.updateTable("sessions").set({ profile_name: "work", account_id: "" }).where("id", "=", imported.id).execute();
    await migrateSessionAccounts(store.db, store.kind);

    const built = createBuiltinTools({ rootHome: home, sessions: store, access: new AccessStore(store), historyPath: path });
    cleanups.push(() => built.shutdown());
    const ctx = { sessionId: owner.id, platform: "portal", accountId: "default", rootHome: home, cwd: home };
    const call = async (sql: string, c = ctx) => await built.registry.call("search_context", { sql }, c) as Record<string, any>;
    expect((await call("SELECT text FROM context WHERE detail = 'slack'")).rows).toEqual([["Imported lantern"]]);
    expect((await call("SELECT id FROM sessions")).rows.flat().toSorted()).toEqual([owner.id, slack.id, imported.id].toSorted());
    expect((await call("SELECT content FROM messages ORDER BY content")).rows).toEqual([["Imported lantern"], ["Slack lantern"], ["owner lantern"]]);
    expect((await call("SELECT content FROM messages", { ...ctx, sessionId: slack.id, platform: "slack" })).rows).toEqual([["Slack lantern"]]);

    // Attempts to reach hidden tables or attach another database are blocked or empty.
    expect((await call("SELECT * FROM messages_fts")).rows).toEqual([]);
    expect(await call("SELECT * FROM main.sessions")).toMatchObject({ error: expect.any(String) });
    expect(await call(`ATTACH DATABASE '${path}' AS leaked`)).toMatchObject({ error: expect.any(String) });
    expect(await call("SELECT * FROM pragma_database_list")).toMatchObject({ error: expect.any(String) });
  });

  test("core searches chats with no integrations, and items an integration adds, edits and removes", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-core-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const log = new PlatformLog(store);
    const chat = await store.createSession({ source: "cli", chatId: "c1" });
    await store.appendMessage({ sessionId: chat.id, role: "user", content: "the heron plan", timestamp: 1_000 });
    await log.record({ platform: "slack", kind: "message", channel: "C1", messageId: "1.0", text: "heron in slack" });

    const ctx: ToolContext = { sessionId: chat.id, platform: "cli", accountId: "default", rootHome: home, cwd: home };
    const deps = { rootHome: home, env: {}, historyPath: path, sessions: store };
    const core = createCoreTools(deps);
    const notes = createCoreTools({ ...deps, contextPolicy: {
      sources: [{ name: "notes" }], description: "notes", reader: async () => ({ all: true }),
    } });
    cleanups.push(core.shutdown, notes.shutdown);
    const search = async (tools: typeof core, args: Record<string, unknown>) =>
      await tools.registry.call("search_context", args, ctx) as { results: { channel: string; snippet: string }[]; rows: unknown[][] };

    expect((await search(core, { query: "heron" })).results.map(r => r.channel)).toEqual(["chat"]);
    expect((await search(core, { sql: "SELECT COUNT(*) FROM platform_events" })).rows).toEqual([[0]]);

    const item = { source: "notes", channel: "inbox", id: "n1", text: "heron sighting", userName: "robin" };
    await Promise.all([log.putItem(item), log.putItem(item)]);
    const found = await search(notes, { query: "heron" });
    expect(found.results.map(r => [r.channel, r.snippet.replaceAll(/<<|>>/g, "")]).toSorted()).toEqual([["chat", "the heron plan"], ["notes", "heron sighting"]]);
    expect(found.results.find(r => r.channel === "notes")).toMatchObject({ who: "robin", place_id: "inbox", link: "notes:inbox/n1" });
    expect((await search(notes, { sql: "SELECT channel, COUNT(*) FROM context GROUP BY channel ORDER BY channel" })).rows).toEqual([["chat", 1], ["notes", 1]]);

    // Putting it again replaces it; removing it takes it out, and it can come back.
    await log.putItem({ ...item, text: "nest confirmed" });
    expect((await search(notes, { sql: "SELECT text FROM context WHERE channel = 'notes'" })).rows).toEqual([["nest confirmed"]]);
    await log.removeItem("notes", "inbox", "n1");
    expect((await search(notes, { sql: "SELECT COUNT(*) FROM context WHERE channel = 'notes'" })).rows).toEqual([[0]]);
    await log.putItem(item);
    expect((await search(notes, { sql: "SELECT text FROM context WHERE channel = 'notes'" })).rows).toEqual([["heron sighting"]]);

    // Removing never touches what a transport logged under the same address.
    await log.removeItem("slack", "C1", "1.0");
    expect((await log.query({ platform: "slack" })).map((r) => r.text)).toEqual(["heron in slack"]);
  });
});

test("Portal admin status alone grants no host search; owner search includes spoken member messages across handoffs", async () => {
  const home = mkdtempSync(join(tmpdir(), "nako-search-portal-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "state.db");
  const db = await openDatabase(path);
  cleanups.push(() => db.close());
  const store = new SessionStore(db);
  const built = createBuiltinTools({ rootHome: home, sessions: store, access: new AccessStore(store), historyPath: path });
  cleanups.push(built.shutdown);
  const owner = await store.createSession({ accountId: "default", chatId: "private", source: "portal" });
  await store.appendMessage({ sessionId: owner.id, role: "user", content: "private notes" });
  await store.setKv("portal:role:research", "admin");
  await store.setKv("portal:name:research", "Editor");
  const member = await store.createSession({ accountId: "research", chatId: "mine", source: "portal", userId: "member" });
  await store.appendMessage({ sessionId: member.id, role: "user", content: "vintage notes" });
  const google = await store.createSession({ accountId: "research", chatId: `google-private-${crypto.randomUUID()}-${crypto.randomUUID()}`, source: "portal", userId: "member" });
  await store.appendMessage({ sessionId: google.id, role: "assistant", content: "vintage private mail" });
  const mixed = await store.createSession({ accountId: "research", chatId: "mixed", source: "portal", userId: "member" });
  await store.appendMessage({ sessionId: mixed.id, role: "assistant", content: "vintage regular mail", active: false });
  await store.setKv(googleHistory("research", "mixed"), "1");
  const later = (await store.handOff(mixed.id))!;
  await store.appendMessage({ sessionId: later.id, role: "user", content: "vintage followup" });
  for (const accountId of ["default", "research"]) {
    const desktop = await store.createSession({ source: "portal", accountId, userId: accountId === "default" ? "owner" : "member", chatId: `machine-${crypto.randomUUID()}` });
    await store.appendMessage({ sessionId: desktop.id, role: "assistant", content: "vintage screen text" });
  }
  const next = (await store.handOff(member.id))!;
  await store.appendMessage({ sessionId: next.id, role: "assistant", content: "vintage continuation" });
  await store.appendMessage({ sessionId: next.id, role: "tool", content: "vintage output" });
  await store.appendMessage({ sessionId: next.id, role: "user", content: "vintage process", sender: { type: "process", id: null } });
  await store.appendMessage({ sessionId: next.id, role: "user", content: "vintage hidden", displayKind: "handoff_hidden" });
  const ctx = { sessionId: next.id, accountId: "research", restricted: true, platform: "portal", rootHome: home, cwd: home };
  const call = async (args: unknown, c: ToolContext = ctx) => await built.registry.call("search_context", args, c) as Record<string, any>;
  expect(await call({ query: "private" })).toMatchObject({ error: expect.any(String) });
  expect(await call({ sql: "SELECT * FROM messages" })).toMatchObject({ error: expect.any(String) });
  expect(await call({ doc_id: "gdrive:work:doc1" })).toMatchObject({ error: expect.any(String) });
  const ownerCtx = { ...ctx, sessionId: owner.id, accountId: "default", restricted: false };
  const { results } = await call({ query: "vintage" }, ownerCtx);
  expect(results).toHaveLength(2);
  expect(results).toContainEqual(expect.objectContaining({ place_id: member.id, who: "Editor" }));
  expect(results).toContainEqual(expect.objectContaining({ place_id: next.id, who: "nako" }));
});

describe("temporary chats", () => {
  test("a temporary chat is found only from inside itself, including after a handoff", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-search-temporary-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const path = join(home, "state.db");
    const db = await openDatabase(path);
    cleanups.push(() => db.close());
    const store = new SessionStore(db);
    const normal = await store.createSession({ source: "portal", chatId: "normal" });
    await store.appendMessage({ sessionId: normal.id, role: "user", content: "normal lantern" });
    const first = await store.createSession({ source: "portal", chatId: "quick", temporary: true });
    await store.appendMessage({ sessionId: first.id, role: "user", content: "quick lantern" });
    const live = (await store.handOff(first.id))!;
    await store.appendMessage({ sessionId: live.id, role: "user", content: "later lantern" });
    const built = createBuiltinTools({ rootHome: home, sessions: store, historyPath: path });
    cleanups.push(() => built.shutdown());

    const found = async (sessionId: string, chatId: string) => {
      const ctx: ToolContext = { sessionId, chatId, platform: "portal", accountId: "default", rootHome: home, cwd: home };
      const call = async (name: string, args: unknown) => await built.registry.call(name, args, ctx) as Record<string, any>;
      return {
        ranked: texts((await call("search_context", { query: "lantern", sql: "SELECT m.content FROM hits h JOIN messages m ON 'chat:' || m.id = h.id" })).rows),
        view: texts((await call("search_context", { sql: "SELECT text FROM context" })).rows),
        raw: texts((await call("search_context", { sql: "SELECT content FROM messages" })).rows),
        sessions: (await call("search_context", { sql: "SELECT id FROM sessions" })).rows.length,
        find: (await store.searchPortalSessions("lantern")).map((hit) => hit.id),
        opened: (await call("session_search", { session_id: first.id })).total ?? null,
        old: (await call("session_search", { query: "lantern" })).results.map((hit: any) => hit.snippet).toSorted(),
      };
    };
    const only = ["normal lantern"];
    expect(await found(normal.id, "normal")).toEqual({ ranked: only, view: only, raw: only, sessions: 1, find: [normal.id], opened: null, old: only });
    const all = ["later lantern", "normal lantern", "quick lantern"];
    expect(await found(live.id, "quick")).toEqual({ ranked: all, view: all, raw: all, sessions: 3, find: [normal.id], opened: 1, old: all });
  });
});
