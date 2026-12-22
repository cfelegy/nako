import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCachedDocs, readCachedDocContent, searchCachedDocs } from "../../../../agent/src/docs-view.ts";
import { HttpStatusError } from "../docs/http.ts";
import { buildErpBackend, RealErpContextBackend, type ErpContextBackend, type ErpContextDoc } from "../docs/erp.ts";
import {
  DOC_MIME,
  FOLDER_MIME,
  PPTX_MIME,
  RealGoogleBackend,
  retryGoogleCall,
  SHEET_MIME,
  SLIDES_MIME,
  type DriveChange,
  type DriveChangesPage,
  type DriveFileMeta,
  type GoogleBackend,
  type SpreadsheetMeta,
  type ValueRange,
} from "../docs/google.ts";
import { colToA1, DEFAULT_WORK_FOLDER_ID, DocStore } from "../../../../agent/src/docs/store.ts";
import { runDriveCycle } from "../docs/drive-cycle.ts";
import { loadSyncHealth, runDocSyncCycle } from "../docs/sync.ts";
import { driveProvider, pullDriveFile, syncGoogleAccount } from "../docs/sync-drive.ts";
import { syncErpContext } from "../docs/sync-erp.ts";
import { scheduleDocuments } from "../modules/documents.ts";
import { McpTokenStore } from "../../../../agent/src/mcp/oauth.ts";
import { createContextTools } from "../context.ts";

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "nako-doc-sync-"));
  temps.push(dir);
  return dir;
}

/** Deterministic stored-method ZIP builder for PPTX test fixtures (fixed DOS timestamp). */
function buildStoredZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (data: Uint8Array): number => {
    let c = 0xffffffff;
    for (const b of data) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const crc = crc32(dataBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x5421, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, dataBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0x5421, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralBuf, eocd]));
}

function makeSamplePptx(): Uint8Array {
  return buildStoredZip({
    "ppt/presentation.xml":
      '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<p:sldIdLst><p:sldId id="257" r:id="rId2"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
      "</p:presentation>",
    "ppt/_rels/presentation.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
      "</Relationships>",
    "ppt/slides/slide2.xml":
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="100" y="100"/></a:xfrm></p:spPr>' +
      "<p:txBody><a:p><a:r><a:t>Executive Summary</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="100" y="500"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>Rentals ahead of plan</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Num"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>' +
      "<p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:sld>",
    "ppt/slides/slide1.xml":
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Foot"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="100" y="4000"/></a:xfrm></p:spPr>' +
      "<p:txBody><a:p><a:r><a:t>Preliminary close figures</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="100" y="100"/></a:xfrm></p:spPr>' +
      "<p:txBody><a:p><a:r><a:t>Subscription P&amp;L</a:t></a:r></a:p></p:txBody></p:sp>" +
      '<p:graphicFrame><p:xfrm><a:off x="100" y="600"/></p:xfrm>' +
      "<a:graphic><a:graphicData><a:tbl>" +
      "<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Line</a:t></a:r></a:p></a:txBody></a:tc>" +
      "<a:tc><a:txBody><a:p><a:r><a:t>Actual</a:t></a:r></a:p></a:txBody></a:tc></a:tr>" +
      "<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Net rentals | total</a:t></a:r></a:p></a:txBody></a:tc>" +
      "<a:tc><a:txBody><a:p><a:r><a:t>2,928.8</a:t></a:r></a:p></a:txBody></a:tc></a:tr>" +
      "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>" +
      "</p:spTree></p:cSld></p:sld>",
    "ppt/slides/_rels/slide1.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>' +
      "</Relationships>",
    "ppt/notesSlides/notesSlide1.xml":
      '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="N"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>' +
      "<p:txBody><a:p><a:r><a:t>Call out NZXT DTC split</a:t></a:r></a:p></p:txBody></p:sp>" +
      "</p:spTree></p:cSld></p:notes>",
  });
}

type FakeSheetTab = { sheetId: number; title: string; values: unknown[][]; formulas?: Record<string, string> };

class FakeGoogleBackend implements GoogleBackend {
  apiCalls = 0;
  files = new Map<string, DriveFileMeta>();
  docMarkdown = new Map<string, string>();
  docs = new Map<string, Record<string, unknown>>();
  sheets = new Map<string, { title: string; tabs: FakeSheetTab[] }>();
  blobs = new Map<string, Uint8Array>();
  slidePdfs = new Map<string, Uint8Array>();
  pdfExportCalls = 0;
  pptxExportCalls = 0;
  lastPdfExportUrl: string | undefined;
  changes: DriveChange[] = [];
  exportOverride: ((fileId: string) => Promise<string>) | null = null;

  addFolder(id: string, name: string, parents: string[] = []): void {
    this.files.set(id, {
      id,
      name,
      mimeType: FOLDER_MIME,
      parents: [...parents],
      modifiedTime: "2026-12-05T10:00:00Z",
      version: "1",
      webViewLink: `https://drive.google.com/drive/folders/${id}`,
      trashed: false,
    });
  }

  addDoc(
    id: string,
    name: string,
    markdown: string,
    opts: { parents: string[]; rev?: string; modified?: string; recordChange?: boolean; headingIds?: Record<string, string> },
  ): void {
    const rev = opts.rev ?? "rev_1";
    const ver = rev.replace("rev_", "") || "1";
    const meta: DriveFileMeta = {
      id,
      name,
      mimeType: DOC_MIME,
      parents: [...opts.parents],
      owners: [{ emailAddress: "alex@example.com" }],
      lastModifyingUser: { emailAddress: "alex@example.com", displayName: "Alex" },
      modifiedTime: opts.modified ?? "2026-12-05T10:00:00Z",
      version: ver,
      headRevisionId: rev,
      webViewLink: `https://docs.google.com/document/d/${id}/edit`,
      trashed: false,
    };
    this.files.set(id, meta);
    this.docMarkdown.set(id, markdown);
    const content = Object.entries(opts.headingIds ?? {}).map(([text, hid]) => ({
      paragraph: {
        paragraphStyle: { headingId: hid },
        elements: [{ textRun: { content: `${text}\n` } }],
      },
    }));
    this.docs.set(id, {
      documentId: id,
      title: name,
      revisionId: rev,
      tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1" }, documentTab: { body: { content } } }],
    });
    if (opts.recordChange) this.changes.push({ fileId: id, removed: false, file: { ...meta } });
  }

  addSheet(id: string, name: string, tabs: FakeSheetTab[], opts: { parents: string[]; version?: string; modified?: string }): void {
    const version = opts.version ?? "1";
    this.files.set(id, {
      id,
      name,
      mimeType: SHEET_MIME,
      parents: [...opts.parents],
      modifiedTime: opts.modified ?? "2026-12-05T10:00:00Z",
      version,
      headRevisionId: `srev_${version}`,
      webViewLink: `https://docs.google.com/spreadsheets/d/${id}/edit`,
      trashed: false,
    });
    this.sheets.set(id, { title: name, tabs });
  }

  addBlob(id: string, name: string, mimeType: string, bytes: Uint8Array, opts: { parents: string[] }): void {
    this.files.set(id, {
      id,
      name,
      mimeType,
      parents: [...opts.parents],
      modifiedTime: "2026-12-05T10:00:00Z",
      version: "1",
      md5Checksum: "deadbeef",
      size: String(bytes.length),
      webViewLink: `https://drive.google.com/file/d/${id}/view`,
      trashed: false,
    });
    this.blobs.set(id, bytes);
  }

  addSlides(
    id: string,
    name: string,
    pptxBytes: Uint8Array,
    opts: { parents: string[]; version?: string; modified?: string; pdfBytes?: Uint8Array },
  ): void {
    this.files.set(id, {
      id,
      name,
      mimeType: SLIDES_MIME,
      parents: [...opts.parents],
      modifiedTime: opts.modified ?? "2026-12-05T10:00:00Z",
      version: opts.version ?? "1",
      webViewLink: `https://docs.google.com/presentation/d/${id}/edit`,
      trashed: false,
    });
    this.blobs.set(id, pptxBytes);
    if (opts.pdfBytes) this.slidePdfs.set(id, opts.pdfBytes);
  }

  moveFile(id: string, newParents: string[]): void {
    const f = this.files.get(id)!;
    f.parents = [...newParents];
    this.changes.push({ fileId: id, removed: false, file: { ...f } });
  }

  trashFile(id: string): void {
    const f = this.files.get(id)!;
    f.trashed = true;
    this.changes.push({ fileId: id, removed: false, file: { ...f } });
  }

  async getFileMeta(fileId: string): Promise<DriveFileMeta> {
    this.apiCalls += 1;
    const f = this.files.get(fileId);
    if (!f) throw new Error(`Missing fake file ${fileId}`);
    return { ...f };
  }

  async listFolderChildren(folderId: string): Promise<DriveFileMeta[]> {
    this.apiCalls += 1;
    const out: DriveFileMeta[] = [];
    for (const f of this.files.values()) {
      if (!f.trashed && (f.parents ?? []).includes(folderId)) out.push({ ...f });
    }
    return out;
  }

  async getStartPageToken(): Promise<string> {
    this.apiCalls += 1;
    return String(this.changes.length);
  }

  async listChanges(pageToken: string): Promise<DriveChangesPage> {
    this.apiCalls += 1;
    const idx = Number(pageToken);
    return { changes: this.changes.slice(idx), newStartPageToken: String(this.changes.length) };
  }

  async getDocument(docId: string): Promise<Record<string, unknown>> {
    this.apiCalls += 1;
    return structuredClone(this.docs.get(docId)!);
  }

  async exportDocMarkdown(fileId: string): Promise<string> {
    this.apiCalls += 1;
    if (this.exportOverride) return this.exportOverride(fileId);
    return this.docMarkdown.get(fileId)!;
  }

  async exportPresentationPptx(fileId: string): Promise<Uint8Array> {
    this.apiCalls += 1;
    this.pptxExportCalls += 1;
    return this.blobs.get(fileId)!;
  }

  async exportPresentationPdf(fileId: string, exportUrl?: string): Promise<Uint8Array> {
    this.apiCalls += 1;
    this.pdfExportCalls += 1;
    this.lastPdfExportUrl = exportUrl;
    const pdf = this.slidePdfs.get(fileId);
    if (!pdf) throw new Error(`No PDF fixture for ${fileId}`);
    return pdf;
  }

  async getSpreadsheetMeta(sheetId: string): Promise<SpreadsheetMeta> {
    this.apiCalls += 1;
    const sh = this.sheets.get(sheetId)!;
    return {
      spreadsheetId: sheetId,
      properties: { title: sh.title },
      sheets: sh.tabs.map((t) => ({
        properties: {
          sheetId: t.sheetId,
          title: t.title,
          gridProperties: {
            rowCount: Math.max(t.values.length, 10),
            columnCount: Math.max(4, ...t.values.map((r) => r.length)),
          },
        },
      })),
    };
  }

  async batchGetSheetValues(sheetId: string, ranges: string[], valueRenderOption: "FORMATTED_VALUE" | "FORMULA" = "FORMATTED_VALUE"): Promise<ValueRange[]> {
    this.apiCalls += 1;
    const sh = this.sheets.get(sheetId)!;
    const out: ValueRange[] = [];
    for (const rng of ranges) {
      const m = /^'?([^'!]+)'?!A(\d+):[A-Z]+(\d+)$/.exec(rng);
      if (!m) throw new Error(`Unexpected fake sheet range: ${rng}`);
      const tabName = m[1]!.replaceAll("''", "'");
      const r1 = Number(m[2]);
      const r2 = Number(m[3]);
      const tab = sh.tabs.find((t) => t.title === tabName)!;
      const pageRows: unknown[][] = [];
      for (let r = r1; r <= Math.min(r2, tab.values.length); r++) {
        const row = [...tab.values[r - 1]!];
        if (valueRenderOption === "FORMULA" && tab.formulas) {
          for (let c = 0; c < row.length; c++) {
            const a1 = `${colToA1(c + 1)}${r}`;
            if (a1 in tab.formulas) row[c] = tab.formulas[a1];
          }
        }
        pageRows.push(row);
      }
      // Mimic real Google Sheets API trimming trailing blank rows per range.
      while (pageRows.length > 0 && pageRows.at(-1)!.every((c) => String(c ?? "") === "")) pageRows.pop();
      out.push({ range: rng, values: pageRows });
    }
    return out;
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    this.apiCalls += 1;
    return this.blobs.get(fileId)!;
  }
}

describe("native doc sync: Google Drive", () => {
  test("bootstraps Drive docs, paged sheets, slides, and CSV into docs-view and search_context without spurious commits", async () => {
    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();

    const backend = new FakeGoogleBackend();
    backend.addFolder(DEFAULT_WORK_FOLDER_ID, "Finance x Nako");
    backend.addFolder("fld_close", "Month End Close", [DEFAULT_WORK_FOLDER_ID]);
    backend.addFolder("fld_op", "Operating Model Forecast", [DEFAULT_WORK_FOLDER_ID]);
    backend.addFolder("fld_outside", "Random Unwatched");

    const imgRef = "[image1]: <data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk>";
    backend.addDoc(
      "doc_vint",
      "Op Model Logic",
      `# Monthly Vintages\n\nScrap rate assumptions per **monthly vintage** cohort.\n\n- Top bullet\n  - Nested bullet\n\n## Loss Reserves\n\nBad debt reserve is calibrated quarterly.![][image1]\n\n${imgRef}\n`,
      { parents: ["fld_op"], rev: "rev_1", headingIds: { "Monthly Vintages": "h.vintages", "Loss Reserves": "h.reserves" } },
    );

    // 3000 rows with a blank stretch spanning rows 1901..2099 across the 2000-row page boundary.
    const bigRows = Array.from({ length: 3000 }, (_, i) => {
      const n = i + 1;
      return n <= 1900 || n >= 2100 ? [`Row ${n}`, String(n)] : [];
    });
    backend.addSheet(
      "sh_close",
      "November Close",
      [
        {
          sheetId: 42,
          title: "Summary",
          values: [
            ["Line", "Amount", "Notes"],
            ["Deferred Revenue", "12500", "Vintage deferral"],
          ],
          formulas: { B2: "=SUM(Detail!B2:B20)" },
        },
        {
          sheetId: 7,
          title: "Entries",
          values: bigRows,
          formulas: { B2500: "=SUM(B1:B1900)" },
        },
      ],
      { parents: ["fld_close"], version: "3" },
    );

    const pptx = makeSamplePptx();
    backend.addSlides("deck_1", "Monthly Deck", pptx, { parents: ["fld_close"] });
    backend.addBlob("deck_2", "Uploaded.pptx", PPTX_MIME, pptx, { parents: ["fld_close"] });
    backend.addBlob("csv_1", "scrap_rates.csv", "text/csv", Buffer.from("vintage,scrap_pct\n2026-01,0.042\n"), {
      parents: ["fld_outside"],
    });

    const boot = await syncGoogleAccount(store, backend, "work", { bootstrap: true });
    expect(boot.mode).toBe("bootstrap");
    expect(boot.pulled).toBe(4);
    expect(boot.errors).toEqual([]);
    expect(store.getDoc("gdrive:work:csv_1")).toBeNull();

    await pullDriveFile(store, backend, "work", "csv_1", { track: true });
    expect(store.trackedFileIds("work").has("csv_1")).toBe(true);

    // Re-pulling an unchanged doc creates zero new git commits.
    const headBefore = store.headCommit();
    await pullDriveFile(store, backend, "work", "doc_vint", { track: false });
    expect(store.headCommit()).toBe(headBefore);

    // Verify through real public readers (docs-view + search_context tool).
    const listed = listCachedDocs(home, {});
    expect(listed.initialized).toBe(true);
    expect(listed.docs.length).toBe(5);

    const mdRead = readCachedDocContent(home, "gdrive:work:doc_vint", null, {});
    expect(mdRead.kind).toBe("markdown");
    if (mdRead.kind === "markdown") {
      expect(mdRead.markdown).toContain("**monthly vintage**");
      expect(mdRead.markdown).toContain(imgRef);
    }
    // Base64 image blobs stay in content.md for fidelity but are excluded from FTS5.
    expect(searchCachedDocs(home, "iVBORw0KGgo", 10, {}).results).toEqual([]);

    const sheetRead = readCachedDocContent(home, "gdrive:work:sh_close", "Entries", {});
    expect(sheetRead.kind).toBe("sheet");
    if (sheetRead.kind === "sheet") {
      expect(sheetRead.rows.length).toBe(3000);
      expect(sheetRead.rows[2999]).toEqual(["Row 3000", "3000"]);
      expect(sheetRead.formulas.B2500).toBe("=SUM(B1:B1900)");
    }

    const slideRead = readCachedDocContent(home, "gdrive:work:deck_1", null, {});
    expect(slideRead.kind).toBe("markdown");
    if (slideRead.kind === "markdown") {
      expect(slideRead.markdown).toContain("## Slide 1: Executive Summary");
      expect(slideRead.markdown).toContain("- Rentals ahead of plan");
      expect(slideRead.markdown).toContain("## Slide 2: Subscription P&L");
      expect(slideRead.markdown).toContain("| Net rentals \\| total | 2,928.8 |");
      expect(slideRead.markdown).toContain("Call out NZXT DTC split");
      expect(slideRead.markdown.indexOf("| Line | Actual |")).toBeLessThan(slideRead.markdown.indexOf("Preliminary close figures"));
    }

    const docSearch = createContextTools({ rootHome: home, env: {} }).find((t) => t.name === "search_context")!;
    const toolCtx = { sessionId: "test", accountId: "default", rootHome: home, cwd: home, signal: new AbortController().signal };
    const vintHits = (await docSearch.execute({ query: "vintage", channels: ["doc"], params: [], limit: 20, max_cell: 4000 }, toolCtx)) as {
      results: Array<{ place_id: string; link: string }>;
    };
    const byId = new Map(vintHits.results.map((r) => [r.place_id, r]));
    expect(byId.get("gdrive:work:doc_vint")?.link).toBe("https://docs.google.com/document/d/doc_vint/edit?tab=t.0#heading=h.vintages");
    expect(byId.get("gdrive:work:sh_close")?.link).toBe("https://docs.google.com/spreadsheets/d/sh_close/edit#gid=42&range=A1:C2");

    const slideHits = (await docSearch.execute(
      { query: "NZXT DTC split", channels: ["doc"], sql: "SELECT place_id, thread FROM hits WHERE detail LIKE 'slides %' ORDER BY rank", params: [], limit: 20, max_cell: 4000 },
      toolCtx,
    )) as { rows: Array<[string, string]> };
    expect(new Set(slideHits.rows.map((r) => r[0]))).toEqual(new Set(["gdrive:work:deck_1", "gdrive:work:deck_2"]));
    expect(slideHits.rows[0]?.[1]).toBe("Heading: Slide 2: Subscription P&L");
  });

  test("handles incremental change feed idle poll, retry queue, dirty-file protection, move, and trash", async () => {
    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();

    const backend = new FakeGoogleBackend();
    backend.addFolder(DEFAULT_WORK_FOLDER_ID, "Finance x Nako");
    backend.addFolder("fld_close", "Month End Close", [DEFAULT_WORK_FOLDER_ID]);
    backend.addFolder("fld_op", "Operating Model Forecast", [DEFAULT_WORK_FOLDER_ID]);
    backend.addDoc("doc_1", "Close Checklist", "# Step One\n\nReconcile bank feeds.\n", { parents: ["fld_close"], rev: "rev_1" });

    await syncGoogleAccount(store, backend, "work", { bootstrap: true });

    // Idle poll makes exactly 1 API call.
    const idle = await syncGoogleAccount(store, backend, "work");
    expect(idle.mode).toBe("incremental");
    expect(idle.api_calls).toBe(1);
    expect(idle.pulled).toBe(0);

    // Transient failure stays queued and keeps failing on idle runs until upstream recovers.
    backend.addDoc("doc_1", "Close Checklist", "# Step One\n\nReconcile Stripe payout batch.\n", {
      parents: ["fld_close"],
      rev: "rev_2",
      modified: "2026-12-05T11:00:00Z",
      recordChange: true,
    });
    let remainingFailures = 2;
    backend.exportOverride = async (fid) => {
      if (fid === "doc_1" && remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error("transient upstream 500");
      }
      return backend.docMarkdown.get(fid)!;
    };

    const run1 = await syncGoogleAccount(store, backend, "work");
    expect(run1.errors.length).toBe(1);
    expect(run1.pending_retries).toBe(1);
    expect(store.getDoc("gdrive:work:doc_1")?.head_revision_id).toBe("rev_1");

    const run2 = await syncGoogleAccount(store, backend, "work");
    expect(run2.changes_seen).toBe(0);
    expect(run2.errors.length).toBe(1);
    expect(run2.pending_retries).toBe(1);

    const run3 = await syncGoogleAccount(store, backend, "work");
    expect(run3.errors).toEqual([]);
    expect(run3.pending_retries).toBe(0);
    expect(run3.pulled).toBe(1);
    expect(store.getDoc("gdrive:work:doc_1")?.head_revision_id).toBe("rev_2");
    backend.exportOverride = null;

    // Dirty local file in repo/ is never overwritten; once cleaned, next sync catches up.
    const docPath = join(store.repoDir, store.getDoc("gdrive:work:doc_1")!.local_path, "content.md");
    writeFileSync(docPath, "# Step One\n\nUNPUSHED LOCAL WORK\n", "utf8");
    backend.addDoc("doc_1", "Close Checklist", "# Step One\n\nUpstream change v3.\n", {
      parents: ["fld_close"],
      rev: "rev_3",
      modified: "2026-12-05T12:00:00Z",
      recordChange: true,
    });
    const dirtyRun = await syncGoogleAccount(store, backend, "work");
    expect(dirtyRun.dirty_skipped.length).toBe(1);
    expect(dirtyRun.dirty_skipped[0]?.file_id).toBe("doc_1");
    expect(readFileSync(docPath, "utf8")).toContain("UNPUSHED LOCAL WORK");

    store.git(["checkout", "--", store.getDoc("gdrive:work:doc_1")!.local_path]);
    const catchup = await syncGoogleAccount(store, backend, "work");
    expect(catchup.dirty_skipped).toEqual([]);
    expect(catchup.pulled).toBe(1);
    expect(readFileSync(docPath, "utf8")).toContain("Upstream change v3.");

    // Move updates folder_path in FTS, trash removes from active reads and search.
    backend.moveFile("doc_1", ["fld_op"]);
    const moved = await syncGoogleAccount(store, backend, "work");
    expect(moved.moved).toBe(1);
    expect(store.getDoc("gdrive:work:doc_1")?.folder_path).toBe("Finance x Nako/Operating Model Forecast");

    backend.trashFile("doc_1");
    const trashed = await syncGoogleAccount(store, backend, "work");
    expect(trashed.removed).toBe(1);
    expect(listCachedDocs(home, {}).docs).toEqual([]);
    expect(searchCachedDocs(home, "Upstream change", 10, {}).results).toEqual([]);
  });
});

const partRows = (n: number) => Array.from({ length: n }, (_, i) => i === 0 ? ["Part", "Note"] : [`part${i + 1}`, `note${i + 1}`]);
const openSheetStore = () => {
  const home = makeTempHome();
  const store = DocStore.forRoot(home, {});
  store.ensureInitialized();
  const backend = new FakeGoogleBackend();
  backend.addFolder(DEFAULT_WORK_FOLDER_ID, "Finance x Nako");
  let version = 0;
  const pull = async (name: string, values: unknown[][]) => {
    backend.addSheet("sh", name, [{ sheetId: 1, title: "Parts", values }], { parents: [DEFAULT_WORK_FOLDER_ID], version: String(++version) });
    await pullDriveFile(store, backend, "work", "sh", { track: true });
  };
  const chunks = () => {
    const db = new Database(store.indexDbPath, { readonly: true });
    try {
      return db.query<{ id: number; chunk_index: number; location: string; deep_link: string; content: string; line_start: number; line_end: number }, []>(
        "SELECT id, chunk_index, location, deep_link, content, line_start, line_end FROM chunks ORDER BY chunk_index",
      ).all();
    } finally { db.close(); }
  };
  const find = (query: string) => searchCachedDocs(home, query, 50, {}).results;
  return { pull, chunks, find };
};

describe("native doc sync: re-indexing an edited sheet", () => {
  test("leaves the same chunks and search results as indexing the final sheet from scratch, and keeps untouched chunks", async () => {
    const edited = openSheetStore();
    await edited.pull("Parts list", partRows(101));
    const before = edited.chunks();
    expect(before.length).toBe(4);

    const oneCell = partRows(101);
    oneCell[39] = ["part40", "replacedword"];
    const grown = [...oneCell, ...partRows(130).slice(101)];
    const inserted = [...grown.slice(0, 1), ["insertedpart", "insertednote"], ...grown.slice(1)];
    const steps: Array<[string, unknown[][]]> = [
      ["Parts list", oneCell], ["Parts list", grown], ["Parts list", inserted], ["Renamed ledger", inserted], ["Renamed ledger", partRows(30)],
    ];
    for (const [name, values] of steps) {
      await edited.pull(name, values);
      const scratch = openSheetStore();
      await scratch.pull(name, values);
      const plain = (list: ReturnType<typeof edited.chunks>) => list.map((row) => ({ ...row, id: 0 }));
      expect(plain(edited.chunks())).toEqual(plain(scratch.chunks()));
      for (const query of ["note40", "replacedword", "note120", "insertednote", "part3", "Renamed", "Parts", "Part"]) {
        expect(edited.find(query)).toEqual(scratch.find(query));
      }
      if (values === oneCell) expect(edited.chunks().map((c) => c.id)).toEqual(before.map((c) => c.id));
    }
    expect(edited.find("replacedword")).toEqual([]);
    expect(edited.find("note20")).toHaveLength(1);
  }, 30_000);
});

describe("native doc sync: Google OAuth and backoff", () => {

  test("refreshes expired Google OAuth tokens, backs off on rate limits, and fails fast on forbidden 403", async () => {
    const home = makeTempHome();
    mkdirSync(join(home, "google_tokens"), { recursive: true });
    const tokenPath = join(home, "google_tokens", "work.json");
    writeFileSync(
      tokenPath,
      JSON.stringify({
        token: "stale-access",
        refresh_token: "google-refresh-1",
        token_uri: "https://oauth2.googleapis.com/token",
        client_id: "cid-1",
        client_secret: "csec-1",
        scopes: ["https://www.googleapis.com/auth/drive"],
        expiry: "2026-12-05T00:00:00Z",
        type: "authorized_user",
      }),
      "utf8",
    );

    const seenAuth: string[] = [];
    const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const body = String(init?.body ?? "");
        expect(body).toContain("grant_type=refresh_token");
        expect(body).toContain("refresh_token=google-refresh-1");
        return new Response(JSON.stringify({ access_token: "fresh-access", expires_in: 3600 }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get("authorization") ?? "");
      return new Response(JSON.stringify({ startPageToken: "99" }), { status: 200 });
    };

    const nowMs = Date.parse("2026-12-06T00:00:00Z");
    const backend = new RealGoogleBackend(home, "work", { fetch: fakeFetch, now: () => nowMs });
    expect(await backend.getStartPageToken()).toBe("99");
    expect(seenAuth).toEqual(["Bearer fresh-access"]);

    const persisted = JSON.parse(readFileSync(tokenPath, "utf8")) as Record<string, unknown>;
    expect(persisted.token).toBe("fresh-access");
    expect(persisted.refresh_token).toBe("google-refresh-1");
    expect(persisted.scopes).toEqual(["https://www.googleapis.com/auth/drive"]);

    // Rate-limit backoff vs fail-fast 403.
    const sleeps: number[] = [];
    let attempts = 0;
    const out = await retryGoogleCall(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new HttpStatusError("rate limit", { status: 403, body: '{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}' });
        if (attempts === 2) throw new HttpStatusError("too many", { status: 429, body: "rateLimitExceeded" });
        return "ok";
      },
      { baseDelayMs: 1000, sleepFn: async (ms) => { sleeps.push(ms); }, jitterFn: () => 1 },
    );
    expect(out).toBe("ok");
    expect(sleeps).toEqual([1000, 2000]);

    const forbiddenSleeps: number[] = [];
    await expect(
      retryGoogleCall(
        async () => {
          throw new HttpStatusError("forbidden", { status: 403, body: '{"error":{"errors":[{"reason":"forbidden"}]}}' });
        },
        { sleepFn: async (ms) => { forbiddenSleeps.push(ms); } },
      ),
    ).rejects.toThrow("forbidden");
    expect(forbiddenSleeps).toEqual([]);
  });
});

describe("native doc sync: ERP context", () => {
  test("authenticates ERP context with session cookie, rotates & refreshes tokens, paginates, dedupes linked docs, and trashes deleted docs", async () => {
    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();

    // Seed a Drive doc linked to erp-linked so syncErpContext skips creating a duplicate erp:erp-linked doc.
    store.saveDocument({
      docId: "gdrive:work:doc_linked",
      source: "gdrive",
      account: "work",
      remoteId: "doc_linked",
      name: "Shared Runbook",
      mimeType: DOC_MIME,
      folderPath: "Finance x Nako",
      parents: [DEFAULT_WORK_FOLDER_ID],
      owners: [],
      lastModifyingUser: "",
      modifiedTime: "2026-12-05T10:00:00Z",
      version: "1",
      headRevisionId: "rev_1",
      md5Checksum: "",
      sizeBytes: 10,
      webViewLink: "https://docs.google.com/document/d/doc_linked/edit",
      files: { "content.md": "# Shared Runbook\n" },
      chunks: [{ location: "Heading: Shared Runbook", deep_link: "", content: "Shared Runbook", line_start: null, line_end: null }],
    });
    const db = new Database(store.indexDbPath);
    db.query(
      "INSERT INTO remote_refs(doc_id, remote_name, remote_id, base_commit, base_rel_dir) VALUES (?, 'erp_context', ?, ?, ?)",
    ).run("gdrive:work:doc_linked", "erp-linked", store.headCommit(), store.getDoc("gdrive:work:doc_linked")!.local_path);
    db.close();

    // Seed MCP token files mimicking live whim-erp with expires_in: 0 (no expires_at).
    const tokenStore = new McpTokenStore(join(home, "mcp-tokens"), "whim-erp");
    tokenStore.saveMetadata({
      issuer: "https://fms-api.fragile.co",
      authorization_endpoint: "https://fms-api.fragile.co/erp-gpt/mcp/oauth/authorize",
      token_endpoint: "https://fms-api.fragile.co/erp-gpt/mcp/oauth/token",
      response_types_supported: ["code"],
    });
    tokenStore.saveClientInformation({ client_id: "erp-client-1", token_endpoint_auth_method: "none" });
    tokenStore.saveTokens({ access_token: "initial-tok", refresh_token: "initial-tok", token_type: "Bearer", expires_in: 0 });

    const erpDocs = new Map<string, ErpContextDoc>([
      [
        "erp-1",
        {
          id: "erp-1",
          title: "Close Runbook",
          body: "# Close Runbook\n\nVerify cash before accruals.\n",
          revision: 1,
          updatedAt: "2026-12-05T10:01:00Z",
          owner: { name: "Alex" },
          updatedBy: { name: "Alex" },
        },
      ],
      [
        "erp-2",
        {
          id: "erp-2",
          title: "FX Policy",
          body: "# FX Policy\n\nTranslate monthly at spot rate.\n",
          revision: 1,
          updatedAt: "2026-12-05T10:02:00Z",
          owner: { name: "Alex" },
          updatedBy: { name: "Alex" },
        },
      ],
      [
        "erp-linked",
        {
          id: "erp-linked",
          title: "Shared Runbook",
          body: "# Shared Runbook\n",
          revision: 1,
          updatedAt: "2026-12-05T10:00:00Z",
        },
      ],
    ]);

    let activeToken = "refreshed-tok-1";
    let rotateNext = true;
    const observedCookies: string[] = [];
    const observedAuthHeaders: Array<string | null> = [];

    const fakeFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === "/erp-gpt/mcp/oauth/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        expect(params.get("grant_type")).toBe("refresh_token");
        expect(params.get("client_id")).toBe("erp-client-1");
        return new Response(
          JSON.stringify({ access_token: activeToken, refresh_token: activeToken, token_type: "Bearer", expires_in: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const headers = new Headers(init?.headers);
      const cookie = headers.get("cookie") ?? "";
      observedCookies.push(cookie);
      observedAuthHeaders.push(headers.get("authorization"));
      if (cookie !== `fragile-fms-session=${activeToken}`) {
        return new Response(JSON.stringify({ error: "auth.invalidAuthToken" }), { status: 401 });
      }
      const respHeaders = new Headers({ "Content-Type": "application/json" });
      if (rotateNext) {
        rotateNext = false;
        activeToken = "rotated-cookie-tok-2";
        respHeaders.append("Set-Cookie", `fragile-fms-session=${activeToken}; Path=/; Max-Age=3600; HttpOnly`);
      }

      if (url.pathname === "/erp-context") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const items = [...erpDocs.values()];
        const pageSize = 2; // force multi-page pagination
        const slice = items.slice((page - 1) * pageSize, page * pageSize);
        return new Response(
          JSON.stringify({
            success: true,
            data: slice,
            pageInfo: { total: items.length, page, limit: pageSize, hasNextPage: page * pageSize < items.length },
          }),
          { status: 200, headers: respHeaders },
        );
      }
      const erpId = url.pathname.slice("/erp-context/".length);
      return new Response(JSON.stringify({ success: true, data: erpDocs.get(erpId) }), { status: 200, headers: respHeaders });
    };

    const built = buildErpBackend(home, { env: {}, fetch: fakeFetch });
    expect(built.backend).toBeInstanceOf(RealErpContextBackend);
    const first = await syncErpContext(store, built.backend!);
    expect(first.listed).toBe(3);
    expect(first.pulled).toBe(2);
    expect(first.skipped).toBe(1); // erp-linked skipped because linked to Drive doc
    expect(first.errors).toEqual([]);
    expect(observedAuthHeaders.every((h) => h === null)).toBe(true);
    expect(observedCookies[0]).toBe("fragile-fms-session=refreshed-tok-1");
    expect(observedCookies[1]).toBe("fragile-fms-session=rotated-cookie-tok-2");
    expect(tokenStore.tokens()?.access_token).toBe("rotated-cookie-tok-2");
    expect(store.getDoc("erp:erp-linked")).toBeNull();
    expect(searchCachedDocs(home, "spot rate", 10, {}).results.map((r) => r.doc_id)).toEqual(["erp:erp-2"]);

    // Second run with 401 on current token forces refresh + retries once, and trashes deleted erp-2.
    erpDocs.delete("erp-2");
    activeToken = "refreshed-after-401-tok-3";
    const second = await syncErpContext(store, built.backend!);
    expect(second.pulled).toBe(0);
    expect(second.removed).toBe(1);
    expect(second.errors).toEqual([]);
    expect(tokenStore.tokens()?.access_token).toBe("refreshed-after-401-tok-3");
    expect(searchCachedDocs(home, "spot rate", 10, {}).results).toEqual([]);
  });
});

describe("native doc sync: health and service", () => {
  test("tracks sync health, alerts after 3 failures with cooldown, emits recovery, and skips unconfigured providers", async () => {
    const emptyHome = makeTempHome();
    const delivered: string[] = [];
    const moduleAt = (rootHome: string) => ({
      rootHome, env: () => undefined, post: async (target: string, text: string) => void delivered.push(`${target} ${text}`),
      settings: { interval_seconds: 120, alert_target: "slack:D123" },
      every: (_ms: number, handler: () => Promise<void>) => { tick = handler; },
    });
    let tick!: () => Promise<void>;
    scheduleDocuments(moduleAt(emptyHome), (env) => driveProvider(emptyHome, env));
    await tick();
    expect(existsSync(join(emptyHome, "doc-store"))).toBe(false);

    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();
    store.saveConfig({ accounts: {} });

    let failErp = true;
    const flakyErp: ErpContextBackend = {
      listDocs: async () => {
        if (failErp) throw new Error("ERP 401 Unauthorized");
        return { data: [], pageInfo: { hasNextPage: false } };
      },
      getDoc: async () => {
        throw new Error("unexpected");
      },
    };

    const erp = {
      source: "erp_context", label: "ERP", configured: true,
      sync: (target: DocStore) => syncErpContext(target, flakyErp),
    };
    const run = () => runDocSyncCycle(store, erp);

    const f1 = await run();
    expect(f1.errors.length).toBe(1);
    expect(f1.alert).toBeNull();
    expect(listCachedDocs(home, {}).healthy).toBe(false);

    const f2 = await run();
    expect(f2.alert).toBeNull();

    const f3 = await run();
    expect(f3.alert?.kind).toBe("failed");
    expect(f3.alert?.message).toContain("3 times in a row");
    expect(loadSyncHealth(store.root).alerting).toBe(true);

    // A healthy Drive cycle cannot clear the ERP alert or reset its cooldown.
    const drive = await runDocSyncCycle(store, driveProvider(home, {}));
    expect(drive.alert).toBeNull();
    expect(listCachedDocs(home, {}).healthy).toBe(false);

    // 4th failure within 30m cooldown does not re-alert.
    const f4 = await run();
    expect(f4.alert).toBeNull();

    // Recovery goes to the configured alert target and marks the store healthy.
    failErp = false;
    scheduleDocuments(moduleAt(home), () => erp);
    await tick();
    expect(delivered).toEqual(["slack:D123 ERP doc sync recovered and is healthy again."]);
    expect(listCachedDocs(home, {}).healthy).toBe(true);
  });

  test("a sync write waits while another process has the index locked", async () => {
    const store = DocStore.forRoot(makeTempHome(), {});
    store.ensureInitialized();
    const holder = Bun.spawn([process.execPath, "-e", `
      const db = new (require("bun:sqlite").Database)(process.argv[1]);
      db.run("PRAGMA locking_mode=EXCLUSIVE");
      db.run("INSERT INTO sync_state VALUES ('holder', '1')");
      console.log("locked");
      await Bun.sleep(500);
      db.close();
    `, store.indexDbPath], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    store.setSyncState("writer", "2");
    expect([store.getSyncState("holder"), store.getSyncState("writer")]).toEqual(["1", "2"]);
    expect(await holder.exited).toBe(0);
  }, 30_000);

  test("syncs Drive outside the gateway process, and a sync process that dies counts as a failed sync", async () => {
    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();
    store.saveConfig({ accounts: { work: { folders: [], tracked_file_ids: [] } } });
    // A token file that can't be read fails the cycle without touching Google.
    mkdirSync(join(home, "google_tokens"), { recursive: true });
    writeFileSync(join(home, "google_tokens", "work.json"), "not json");

    expect((await runDriveCycle(home, store)).alert).toBeNull();
    expect(loadSyncHealth(store.root).providers.gdrive?.last_error).toContain("work:");
    expect((await runDriveCycle(home, store)).alert).toBeNull();
    const third = await runDriveCycle(home, store);
    expect(third.alert?.message).toContain("Google Drive doc sync failed 3 times in a row");

    const broken = makeTempHome();
    const brokenStore = DocStore.forRoot(broken, {});
    brokenStore.ensureInitialized();
    const bunOptions = process.env.BUN_OPTIONS;
    process.env.BUN_OPTIONS = `--preload=${join(broken, "missing.ts")}`;
    try {
      for (let i = 0; i < 2; i++) expect((await runDriveCycle(broken, brokenStore)).alert).toBeNull();
      expect((await runDriveCycle(broken, brokenStore)).alert?.message).toContain("sync process exited");
    } finally {
      if (bunOptions === undefined) delete process.env.BUN_OPTIONS;
      else process.env.BUN_OPTIONS = bunOptions;
    }
    expect(listCachedDocs(broken, {}).healthy).toBe(false);
  }, 60_000);

  test("caches slide PDF + PNG previews outside git, skips PDF re-export on unchanged revision, and cleans up on shrink/trash", async () => {
    const gs = Bun.which("gs");
    if (!gs) return;

    const home = makeTempHome();
    const store = DocStore.forRoot(home, {});
    store.ensureInitialized();
    const makePdf = (labels: string[]): Uint8Array => {
      const dir = mkdtempSync(join(tmpdir(), "nako-test-slide-pdf-"));
      try {
        const psPath = join(dir, "in.ps");
        const pdfPath = join(dir, "out.pdf");
        const ps = ["%!PS-Adobe-3.0", "/Helvetica findfont 24 scalefont setfont", ...labels.map((l) => `72 500 moveto (${l}) show showpage`)].join("\n");
        writeFileSync(psPath, `${ps}\n`, "utf8");
        const proc = Bun.spawnSync([gs, "-q", "-dNOPAUSE", "-dBATCH", "-sDEVICE=pdfwrite", `-sOutputFile=${pdfPath}`, psPath]);
        if (proc.exitCode !== 0) throw new Error("Failed to build test PDF");
        return new Uint8Array(readFileSync(pdfPath));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const backend = new FakeGoogleBackend();
    backend.addFolder(DEFAULT_WORK_FOLDER_ID, "Finance x Nako");
    const pptx = makeSamplePptx();
    backend.addSlides("deck_vis", "Board Deck", pptx, {
      parents: [DEFAULT_WORK_FOLDER_ID],
      version: "1",
      modified: "2026-12-05T10:00:00Z",
      pdfBytes: makePdf(["Slide 1 Summary", "Slide 2 Forecast"]),
    });
    const deckMeta = backend.files.get("deck_vis")!;
    deckMeta.exportLinks = {
      "application/pdf": "https://docs.google.com/feeds/download/presentations/Export?id=deck_vis&exportFormat=pdf",
    };

    await pullDriveFile(store, backend, "work", "deck_vis", { track: true });
    expect(backend.pdfExportCalls).toBe(1);
    expect(backend.pptxExportCalls).toBe(0);
    expect(backend.lastPdfExportUrl).toBe(
      "https://docs.google.com/feeds/download/presentations/Export?id=deck_vis&exportFormat=pdf",
    );

    const docId = "gdrive:work:deck_vis";
    const pdir = store.previewDirFor(docId);
    expect(existsSync(join(pdir, "deck.pdf"))).toBe(true);
    expect(existsSync(join(pdir, "slide-001.png"))).toBe(true);
    expect(existsSync(join(pdir, "slide-002.png"))).toBe(true);
    const view = readCachedDocContent(home, docId, null, {});
    expect(view.kind).toBe("slides");
    if (view.kind === "slides") {
      expect(view.pdf_available).toBe(true);
      expect(view.slides.length).toBe(2);
      expect(view.slides[0]?.title).toBe("Slide 1 Summary");
      expect(view.slides[1]?.title).toBe("Slide 2 Forecast");
      expect(view.markdown).toContain("## Slide 2: Slide 2 Forecast");
    }
    const hits = searchCachedDocs(home, "Forecast", 10, {}).results;
    expect(hits.some((h) => h.doc_id === docId)).toBe(true);

    // Re-pulling the exact same revision must reuse cached PDF and make zero export calls.
    await pullDriveFile(store, backend, "work", "deck_vis", { track: true });
    expect(backend.pdfExportCalls).toBe(1);
    expect(backend.pptxExportCalls).toBe(0);

    // Updating to a 1-slide deck re-exports once and removes stale slide-002.png.
    backend.addSlides("deck_vis", "Board Deck", pptx, {
      parents: [DEFAULT_WORK_FOLDER_ID],
      version: "2",
      modified: "2026-12-05T11:00:00Z",
      pdfBytes: makePdf(["Slide 1 Only"]),
    });
    await pullDriveFile(store, backend, "work", "deck_vis", { track: true });
    expect(backend.pdfExportCalls).toBe(2);
    expect(backend.pptxExportCalls).toBe(0);
    expect(existsSync(join(pdir, "slide-001.png"))).toBe(true);
    expect(existsSync(join(pdir, "slide-002.png"))).toBe(false);

    // Trashing removes preview assets.
    store.markTrashed(docId);
    expect(existsSync(pdir)).toBe(false);
  });
});
