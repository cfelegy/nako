import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocNotFoundError, listCachedDocs, parseCsvRows, readCachedDocContent, resolveCachedDocAsset, resolveDocStoreRoot, searchCachedDocs } from "../src/docs-view.ts";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeStore() {
  const home = mkdtempSync(join(tmpdir(), "nako-docs-view-"));
  temps.push(home);
  const storeRoot = join(home, "doc-store");
  const repoDir = join(storeRoot, "repo");
  mkdirSync(repoDir, { recursive: true });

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
    CREATE VIRTUAL TABLE chunks_fts USING fts5(title, folder_path, location, content, tokenize='porter unicode61');
    CREATE TABLE remote_refs (
      doc_id TEXT NOT NULL,
      remote_name TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      base_rel_dir TEXT NOT NULL,
      revision_id TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      modified_time TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (doc_id, remote_name)
    );
  `);

  const docRel = "drive/work/Finance/Vintage";
  mkdirSync(join(repoDir, docRel), { recursive: true });
  writeFileSync(join(repoDir, docRel, "content.md"), "# Vintage Method\n\n## 1. Refurb fill\n\nRefurb stock fills demand first.\n");

  const sheetRel = "drive/work/Finance/FY27";
  mkdirSync(join(repoDir, sheetRel, "tabs"), { recursive: true });
  writeFileSync(
    join(repoDir, sheetRel, "sheet_meta.json"),
    JSON.stringify({
      tabs: [
        { sheetId: 0, title: "Summary", csv_file: "tabs/01_Summary.csv", formulas_file: "tabs/01_Summary.formulas.json" },
        { sheetId: 42, title: "Detail", csv_file: "tabs/02_Detail.csv" },
      ],
    }),
  );
  writeFileSync(join(repoDir, sheetRel, "tabs/01_Summary.csv"), 'Merchant,Jan\n"NZXT, Inc.",1200\n');
  writeFileSync(join(repoDir, sheetRel, "tabs/01_Summary.formulas.json"), JSON.stringify({ B2: "=SUM(Detail!B2:B3)" }));
  writeFileSync(join(repoDir, sheetRel, "tabs/02_Detail.csv"), "Item,Cost\nRefurb shipping,35\n");

  db.query(
    `INSERT INTO docs(doc_id, source, account, remote_id, name, doc_type, folder_path, modified_time, web_view_link, local_path, trashed, last_synced_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "gdrive:work:doc1",
    "gdrive",
    "work",
    "doc1",
    "Vintage Method",
    "doc",
    "Finance/Docs",
    "2026-12-05T19:00:00Z",
    "https://docs.google.com/document/d/doc1/edit",
    docRel,
    0,
    "2026-12-05T21:00:00Z",
    JSON.stringify({ remotes: { gdrive: { web_view_link: "https://docs.google.com/document/d/doc1/edit" }, erp_context: { id: "erp-1" } } }),
  );
  db.query(
    `INSERT INTO remote_refs(doc_id, remote_name, remote_id, base_commit, base_rel_dir) VALUES (?, ?, ?, ?, ?)`,
  ).run("gdrive:work:doc1", "erp_context", "erp-1", "abc", docRel);

  db.query(
    `INSERT INTO docs(doc_id, source, account, remote_id, name, doc_type, folder_path, modified_time, web_view_link, local_path, trashed, last_synced_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "gdrive:work:sheet1",
    "gdrive",
    "work",
    "sheet1",
    "FY27 Cost Basis",
    "sheet",
    "Finance/Working Files",
    "2026-12-05T20:00:00Z",
    "https://docs.google.com/spreadsheets/d/sheet1/edit",
    sheetRel,
    0,
    "2026-12-05T21:05:00Z",
    "{}",
  );

  db.query(
    `INSERT INTO docs(doc_id, source, account, remote_id, name, doc_type, folder_path, modified_time, web_view_link, local_path, trashed, last_synced_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "local:escape",
    "local",
    "",
    "escape",
    "Escape Attempt",
    "doc",
    "",
    "2026-12-05T20:00:00Z",
    "",
    "../../outside",
    0,
    "2026-12-05T20:00:00Z",
    "{}",
  );

  const insertChunk = db.query("INSERT INTO chunks(doc_id, chunk_index, location, content) VALUES (?, ?, ?, ?)");
  const insertFts = db.query("INSERT INTO chunks_fts(rowid, title, folder_path, location, content) VALUES (?, ?, ?, ?, ?)");
  const r1 = insertChunk.run("gdrive:work:doc1", 0, "Heading: 1\\. Refurb fill (part 1)", "> Refurb stock fills demand first.");
  insertFts.run(Number(r1.lastInsertRowid), "Vintage Method", "Finance/Docs", "Heading: 1\\. Refurb fill (part 1)", "> Refurb stock fills demand first.");
  const r2 = insertChunk.run("gdrive:work:sheet1", 0, "Tab: Detail, Rows 1-2", "Refurb shipping [=30+5] 35");
  insertFts.run(Number(r2.lastInsertRowid), "FY27 Cost Basis", "Finance/Working Files", "Tab: Detail, Rows 1-2", "Refurb shipping [=30+5] 35");

  db.close();
  writeFileSync(join(storeRoot, "sync_health.json"), JSON.stringify({ consecutive_failures: 0, alerting: false, last_error: "" }));
  return { home, storeRoot };
}

describe("docs-view", () => {
  test("uninitialized store reports initialized false without throwing", () => {
    const home = mkdtempSync(join(tmpdir(), "nako-docs-empty-"));
    temps.push(home);
    const listed = listCachedDocs(home, {});
    expect(listed.initialized).toBe(false);
    expect(listed.docs).toEqual([]);
    expect(searchCachedDocs(home, "refurb", 10, {}).results).toEqual([]);
  });

  test("lists docs with unified remotes and reads markdown, sheet tabs, and rejects traversal", () => {
    const { home } = makeStore();
    const listed = listCachedDocs(home, {});
    expect(listed.initialized).toBe(true);
    expect(listed.healthy).toBe(true);
    expect(listed.synced_at).toBe("2026-12-05T21:05:00Z");

    const doc1 = listed.docs.find((d) => d.doc_id === "gdrive:work:doc1")!;
    expect(doc1.remotes).toEqual([
      { kind: "gdrive", label: "Drive", url: "https://docs.google.com/document/d/doc1/edit" },
      { kind: "erp_context", label: "ERP", url: "" },
    ]);

    const md = readCachedDocContent(home, "gdrive:work:doc1", null, {});
    expect(md.kind).toBe("markdown");
    if (md.kind === "markdown") expect(md.markdown).toContain("Refurb stock fills demand first.");

    const sheet = readCachedDocContent(home, "gdrive:work:sheet1", null, {});
    expect(sheet.kind).toBe("sheet");
    if (sheet.kind === "sheet") {
      expect(sheet.active_tab).toBe("Summary");
      expect(sheet.tabs.map((t) => t.title)).toEqual(["Summary", "Detail"]);
      expect(sheet.rows).toEqual([["Merchant", "Jan"], ["NZXT, Inc.", "1200"]]);
      expect(sheet.formulas).toEqual({ B2: "=SUM(Detail!B2:B3)" });
    }

    const detail = readCachedDocContent(home, "gdrive:work:sheet1", "Detail", {});
    expect(detail.kind).toBe("sheet");
    if (detail.kind === "sheet") {
      expect(detail.active_tab).toBe("Detail");
      expect(detail.rows[1]).toEqual(["Refurb shipping", "35"]);
    }

    const escape = readCachedDocContent(home, "local:escape", null, {});
    expect(escape.kind).toBe("unsupported");
    expect(() => readCachedDocContent(home, "missing", null, {})).toThrow();
  });

  test("searches FTS chunks with cleaned snippets and parsed heading/tab locations", () => {
    const { home } = makeStore();
    const res = searchCachedDocs(home, "refurb", 20, {});
    expect(res.results.length).toBe(2);

    const docHit = res.results.find((r) => r.doc_id === "gdrive:work:doc1")!;
    expect(docHit.heading).toBe("1. Refurb fill");
    expect(docHit.snippet).toContain("<<Refurb>>");
    expect(docHit.snippet.startsWith(">")).toBe(false);

    const sheetHit = res.results.find((r) => r.doc_id === "gdrive:work:sheet1")!;
    expect(sheetHit.tab).toBe("Detail");
    expect(sheetHit.row_start).toBe(1);
    expect(sheetHit.row_end).toBe(2);
    expect(sheetHit.snippet).not.toContain("[=30+5]");
    expect(sheetHit.snippet).toContain("<<Refurb>>");
  });

  test("handles unquoted inch marks in CSV, LIKE wildcards, env override isolation, and DocNotFoundError", () => {
    const parsed = parseCsvRows('Item,Cost\nRefurb 24" box,35\nQA labor,18\n');
    expect(parsed.truncated).toBe(false);
    expect(parsed.rows).toEqual([
      ["Item", "Cost"],
      ['Refurb 24" box', "35"],
      ["QA labor", "18"],
    ]);

    const prev = process.env.NAKO_DOC_STORE;
    process.env.NAKO_DOC_STORE = "/tmp/override-should-not-leak";
    try {
      expect(resolveDocStoreRoot("/tmp/nako", {})).toBe("/tmp/nako/doc-store");
      expect(resolveDocStoreRoot("/tmp/nako", { NAKO_DOC_STORE: "/tmp/custom" })).toBe("/tmp/custom");
    } finally {
      if (prev === undefined) delete process.env.NAKO_DOC_STORE;
      else process.env.NAKO_DOC_STORE = prev;
    }

    const { home } = makeStore();
    expect(searchCachedDocs(home, "%", 10, {}).results).toEqual([]);
    expect(() => readCachedDocContent(home, "missing", null, {})).toThrow(DocNotFoundError);
  });

  test("reads cached slide previews, resolves slide/PDF assets, rejects unmanifested files, and falls back to markdown", () => {
    const { home, storeRoot } = makeStore();
    const db = new Database(join(storeRoot, "index.sqlite"));
    const deckDir = join(storeRoot, "repo", "drive/work/Finance/Deck__deck1");
    const rawPptxDir = join(storeRoot, "repo", "drive/work/Finance/Raw__deck2");
    mkdirSync(deckDir, { recursive: true });
    mkdirSync(rawPptxDir, { recursive: true });
    writeFileSync(join(deckDir, "content.md"), "## Slide 1: Cover\n\nHello\n");
    writeFileSync(join(rawPptxDir, "content.md"), "## Slide 1: Plain\n\nFallback\n");

    const previewDir = join(storeRoot, "previews", "gdrive_work_deck1");
    mkdirSync(previewDir, { recursive: true });
    writeFileSync(join(previewDir, "deck.pdf"), "%PDF-1.4\n");
    writeFileSync(join(previewDir, "slide-001.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(
      join(previewDir, "manifest.json"),
      JSON.stringify({
        doc_id: "gdrive:work:deck1",
        revision_key: "v=11|m=2026-12-05T22:47:02Z",
        pdf_file: "deck.pdf",
        slide_count: 1,
        slides: [{ index: 1, title: "Cover", asset: "slide-001.png", notes: "Speak slowly" }],
      }),
    );

    db.run(
      `INSERT INTO docs (doc_id, source, account, remote_id, name, doc_type, folder_path, local_path, trashed)
       VALUES (?, 'gdrive', 'work', ?, ?, 'slides', 'Finance', ?, 0)`,
      ["gdrive:work:deck1", "deck1", "Board Deck", "drive/work/Finance/Deck__deck1"],
    );
    db.run(
      `INSERT INTO docs (doc_id, source, account, remote_id, name, doc_type, folder_path, local_path, trashed)
       VALUES (?, 'gdrive', 'work', ?, ?, 'slides', 'Finance', ?, 0)`,
      ["gdrive:work:deck2", "deck2", "Raw PPTX", "drive/work/Finance/Raw__deck2"],
    );
    db.close();

    const slidesDoc = readCachedDocContent(home, "gdrive:work:deck1", null, {});
    expect(slidesDoc.kind).toBe("slides");
    if (slidesDoc.kind === "slides") {
      expect(slidesDoc.revision_key).toBe("v=11|m=2026-12-05T22:47:02Z");
      expect(slidesDoc.pdf_available).toBe(true);
      expect(slidesDoc.slides).toEqual([{ index: 1, title: "Cover", asset: "slide-001.png", notes: "Speak slowly" }]);
      expect(slidesDoc.markdown).toContain("## Slide 1: Cover");
    }

    const fallbackDoc = readCachedDocContent(home, "gdrive:work:deck2", null, {});
    expect(fallbackDoc.kind).toBe("markdown");

    const pngRef = resolveCachedDocAsset(home, "gdrive:work:deck1", "slide-001.png", {});
    expect(pngRef.content_type).toBe("image/png");
    expect(pngRef.path).toBe(join(previewDir, "slide-001.png"));

    const pdfRef = resolveCachedDocAsset(home, "gdrive:work:deck1", "deck.pdf", {});
    expect(pdfRef.content_type).toBe("application/pdf");
    expect(pdfRef.filename).toBe("Board Deck.pdf");

    expect(() => resolveCachedDocAsset(home, "gdrive:work:deck1", "manifest.json", {})).toThrow(DocNotFoundError);
    expect(() => resolveCachedDocAsset(home, "gdrive:work:deck1", "../index.sqlite", {})).toThrow(DocNotFoundError);
    expect(() => resolveCachedDocAsset(home, "gdrive:work:deck2", "slide-001.png", {})).toThrow(DocNotFoundError);
  });
});
