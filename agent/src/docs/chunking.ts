/** Pure document IDs, classification, deep links, markdown/sheet/PDF/CSV chunkers, and Docs structure extraction. */
import { parseCsvRows } from "../docs-view.ts";

export const MAX_CHUNK_CHARS = 1800;
export const SHEET_ROWS_PER_CHUNK = 25;

export type DocChunkInput = {
  location: string;
  deep_link: string;
  content: string;
  line_start: number | null;
  line_end: number | null;
};

export type SheetTabData = {
  sheetId: number | string;
  title: string;
  values: unknown[][];
  formulas: Record<string, string>;
  csv_file?: string;
  formulas_file?: string;
};

export type DocsStructure = {
  revisionId: string;
  tabCount: number;
  primaryTabId: string;
  headingIds: Record<string, string>;
  tabs: Array<{ tabId: string; title: string; headings: Array<{ text: string; headingId: string }> }>;
};

type DocBlock = {
  kind: "heading" | "list_item" | "image_ref" | "table" | "code" | "blockquote" | "paragraph";
  text: string;
  level: number;
  plainText: string;
};

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const LIST_ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/;
const IMAGE_REF_RE = /^\[[^\]]+\]:\s*<?data:image\/[^>]+>?\s*$/;
const TABLE_SEP_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function sanitizeSegment(name: string, maxLen = 80): string {
  let cleaned = (name || "").trim().replaceAll(/[/\\\0:*?"<>|]+/g, "_");
  cleaned = cleaned.replaceAll(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") cleaned = "untitled";
  if (cleaned.length > maxLen) cleaned = cleaned.slice(0, maxLen).replace(/[ ._-]+$/g, "");
  return cleaned || "untitled";
}

export function sanitizeRefKey(docId: string): string {
  return docId.replaceAll(/[^A-Za-z0-9._-]+/g, "_");
}

export function makeGdriveDocId(account: string | null | undefined, fileId: string): string {
  return `gdrive:${account || "default"}:${fileId}`;
}

export function makeErpDocId(erpId: string): string {
  return `erp:${erpId}`;
}

export function colToA1(colIndex: number): string {
  let n = Math.max(1, Math.floor(colIndex));
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function classifyDocType(mimeType: string, name = "", source = "gdrive"): string {
  if (source === "erp_context") return "erp_context";
  const m = (mimeType || "").toLowerCase();
  const lower = (name || "").toLowerCase();
  if (m === "application/vnd.google-apps.document") return "doc";
  if (m === "application/vnd.google-apps.spreadsheet") return "sheet";
  if (
    m === "application/vnd.google-apps.presentation" ||
    m === "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    lower.endsWith(".pptx")
  ) {
    return "slides";
  }
  if (m === "application/pdf" || lower.endsWith(".pdf")) return "pdf";
  if (m === "text/csv" || m === "application/csv" || lower.endsWith(".csv")) return "csv";
  if (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/xml" ||
    [".md", ".txt", ".json", ".yaml", ".yml", ".tsv"].some((ext) => lower.endsWith(ext))
  ) {
    return "text";
  }
  return "other";
}

function stripMdInline(text: string): string {
  return text
    .replaceAll(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replaceAll(/!\[[^\]]*\]\[[^\]]*\]/g, "")
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replaceAll(/[*_~`]+/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function classifyBlockText(text: string): DocBlock["kind"] {
  const lines = text.split("\n");
  const first = lines[0] ?? "";
  if (HEADING_RE.test(first) && lines.length === 1) return "heading";
  if (IMAGE_REF_RE.test(first) && lines.length === 1) return "image_ref";
  if (LIST_ITEM_RE.test(first) && lines.length === 1) return "list_item";
  if (first.trim().startsWith("```")) return "code";
  if (first.includes("|") && lines.length >= 2 && TABLE_SEP_RE.test(lines[1] ?? "")) return "table";
  if (first.trimStart().startsWith(">")) return "blockquote";
  return "paragraph";
}

function parseMarkdownBlocks(markdown: string): DocBlock[] {
  const lines = (markdown || "").replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const blocks: DocBlock[] = [];
  let buf: string[] = [];
  let bufKind: DocBlock["kind"] | "" = "";
  let inCode = false;

  const flushBuf = () => {
    if (buf.length === 0) return;
    const chunk = buf.join("\n").replace(/^\n+|\n+$/g, "");
    const kind = bufKind;
    buf = [];
    bufKind = "";
    if (!chunk.trim()) return;
    blocks.push({ kind: kind || classifyBlockText(chunk), text: chunk, level: 0, plainText: chunk });
  };

  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.startsWith("```")) {
      if (inCode) {
        buf.push(line);
        inCode = false;
        flushBuf();
      } else {
        flushBuf();
        inCode = true;
        bufKind = "code";
        buf.push(line);
      }
      continue;
    }
    if (inCode) {
      buf.push(line);
      continue;
    }
    if (!stripped) {
      flushBuf();
      continue;
    }
    const hm = HEADING_RE.exec(line);
    if (hm) {
      flushBuf();
      blocks.push({
        kind: "heading",
        text: line.trimEnd(),
        level: hm[1]!.length,
        plainText: stripMdInline(hm[2]!.trim()),
      });
      continue;
    }
    if (IMAGE_REF_RE.test(line)) {
      flushBuf();
      blocks.push({ kind: "image_ref", text: line.trim(), level: 0, plainText: "" });
      continue;
    }
    const lm = LIST_ITEM_RE.exec(line);
    if (lm) {
      flushBuf();
      blocks.push({
        kind: "list_item",
        text: line,
        level: Math.floor(lm[1]!.length / 2),
        plainText: lm[2]!.trim(),
      });
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      if (bufKind && bufKind !== "table") flushBuf();
      bufKind = "table";
      buf.push(line);
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      if (bufKind && bufKind !== "blockquote") flushBuf();
      bufKind = "blockquote";
      buf.push(line);
      continue;
    }
    if (bufKind && bufKind !== "paragraph") flushBuf();
    bufKind = "paragraph";
    buf.push(line);
  }
  flushBuf();
  return blocks;
}

function splitLongText(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  for (const para of text.split("\n\n")) {
    if (cur.length > 0 && curLen + para.length + 2 > maxChars) {
      parts.push(cur.join("\n\n"));
      cur = [];
      curLen = 0;
    }
    if (para.length > maxChars) {
      for (let start = 0; start < para.length; start += maxChars) {
        parts.push(para.slice(start, start + maxChars));
      }
    } else {
      cur.push(para);
      curLen += para.length + 2;
    }
  }
  if (cur.length > 0) parts.push(cur.join("\n\n"));
  return parts;
}

function docDeepLink(fileId: string, webViewLink: string, tabId = "", headingId = ""): string {
  const base = fileId ? `https://docs.google.com/document/d/${fileId}/edit` : webViewLink || "";
  if (!base) return "";
  let url = base;
  if (tabId) url = `${url}${url.includes("?") ? "&" : "?"}tab=${tabId}`;
  if (headingId) url = `${url}#heading=${headingId}`;
  return url;
}

function sheetDeepLink(fileId: string, webViewLink: string, sheetId: number | string, startRow: number, endRow: number, maxCol: number): string {
  const base = fileId ? `https://docs.google.com/spreadsheets/d/${fileId}/edit` : webViewLink || "";
  if (!base) return "";
  return `${base}#gid=${sheetId}&range=A${startRow}:${colToA1(Math.max(maxCol, 1))}${endRow}`;
}

function pdfDeepLink(fileId: string, webViewLink: string, pageNum: number): string {
  if (fileId) return `https://drive.google.com/file/d/${fileId}/view#page=${pageNum}`;
  return webViewLink ? `${webViewLink}#page=${pageNum}` : "";
}

export function erpDeepLink(erpId: string, heading = ""): string {
  const base = `https://erp.fragile.co/context/${erpId}`;
  if (!heading) return base;
  const slug = heading.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug ? `${base}#${slug}` : base;
}

export function chunkMarkdownDoc(
  markdown: string,
  options: { fileId?: string; webViewLink?: string; tabId?: string; headingIds?: Record<string, string>; erpId?: string } = {},
): DocChunkInput[] {
  const blocks = parseMarkdownBlocks(markdown);
  const hmap = options.headingIds ?? {};
  const chunks: DocChunkInput[] = [];
  let curHeading = "";
  let curHeadingId = "";
  let curLines: string[] = [];

  const flushSection = () => {
    if (curLines.length === 0) return;
    const body = curLines.join("\n\n").trim();
    curLines = [];
    if (!body) return;
    const location = curHeading ? `Heading: ${curHeading}` : "Section: Top";
    const link = options.erpId
      ? erpDeepLink(options.erpId, curHeading)
      : options.fileId
        ? docDeepLink(options.fileId, options.webViewLink ?? "", options.tabId ?? "", curHeadingId)
        : (options.webViewLink ?? "");
    const parts = splitLongText(body);
    for (let idx = 0; idx < parts.length; idx++) {
      chunks.push({
        location: idx === 0 ? location : `${location} (part ${idx + 1})`,
        deep_link: link,
        content: parts[idx]!,
        line_start: null,
        line_end: null,
      });
    }
  };

  for (const blk of blocks) {
    if (blk.kind === "image_ref") continue;
    if (blk.kind === "heading") {
      flushSection();
      curHeading = blk.plainText || blk.text.replace(/^#+\s*/, "").trim();
      curHeadingId = hmap[curHeading.toLowerCase()] ?? "";
      curLines.push(blk.text);
    } else {
      curLines.push(blk.text);
    }
  }
  flushSection();

  if (chunks.length === 0 && (options.fileId || options.erpId)) {
    const link = options.erpId
      ? erpDeepLink(options.erpId)
      : docDeepLink(options.fileId ?? "", options.webViewLink ?? "", options.tabId ?? "");
    chunks.push({ location: "Document (empty)", deep_link: link, content: "", line_start: null, line_end: null });
  }
  return chunks;
}

export function chunkSheetTabs(tabsData: SheetTabData[], options: { fileId: string; webViewLink: string }): DocChunkInput[] {
  const chunks: DocChunkInput[] = [];
  for (const tab of tabsData) {
    const title = tab.title || "Sheet1";
    const sheetId = tab.sheetId ?? 0;
    const rows = tab.values ?? [];
    const formulas = tab.formulas ?? {};
    if (rows.length === 0) continue;

    let maxCol = 1;
    for (const row of rows) if (row.length > maxCol) maxCol = row.length;

    const formatRow = (rowNum: number, row: unknown[]): string => {
      const cells: string[] = [];
      for (let c = 0; c < row.length; c++) {
        const a1 = `${colToA1(c + 1)}${rowNum}`;
        const sval = row[c] === null || row[c] === undefined ? "" : String(row[c]);
        const form = formulas[a1];
        if (form && form !== sval) {
          cells.push(sval ? `${sval} [${form}]` : `[${form}]`);
        } else {
          cells.push(sval);
        }
      }
      return `R${rowNum}: ${cells.join(" | ")}`;
    };

    const headerLine = rows[0] ? formatRow(1, rows[0]) : "";
    const totalRows = rows.length;
    if (totalRows === 1) {
      chunks.push({
        location: `Tab: ${title}, Rows 1-1`,
        deep_link: sheetDeepLink(options.fileId, options.webViewLink, sheetId, 1, 1, maxCol),
        content: headerLine,
        line_start: 1,
        line_end: 1,
      });
      continue;
    }

    let start = 2;
    while (start <= totalRows) {
      const end = Math.min(start + SHEET_ROWS_PER_CHUNK - 1, totalRows);
      const lines = headerLine ? [headerLine] : [];
      for (let r = start; r <= end; r++) lines.push(formatRow(r, rows[r - 1]!));
      const linkStart = start === 2 ? 1 : start;
      chunks.push({
        location: `Tab: ${title}, Rows ${linkStart}-${end}`,
        deep_link: sheetDeepLink(options.fileId, options.webViewLink, sheetId, linkStart, end, maxCol),
        content: lines.join("\n"),
        line_start: linkStart,
        line_end: end,
      });
      start = end + 1;
    }
  }
  return chunks;
}

export function chunkPdfPages(pages: Array<[number, string]>, options: { fileId: string; webViewLink: string }): DocChunkInput[] {
  const chunks: DocChunkInput[] = [];
  for (const [pageNum, text] of pages) {
    const cleaned = (text || "").trim();
    if (!cleaned) continue;
    const link = pdfDeepLink(options.fileId, options.webViewLink, pageNum);
    const parts = splitLongText(cleaned);
    for (let idx = 0; idx < parts.length; idx++) {
      chunks.push({
        location: idx === 0 ? `Page ${pageNum}` : `Page ${pageNum} (part ${idx + 1})`,
        deep_link: link,
        content: parts[idx]!,
        line_start: pageNum,
        line_end: pageNum,
      });
    }
  }
  return chunks;
}

export function chunkCsvText(csvText: string, options: { webViewLink: string }): DocChunkInput[] {
  const { rows } = parseCsvRows(csvText, 1_000_000);
  if (rows.length === 0) return [];
  const header = rows[0]!.join(" | ");
  if (rows.length === 1) {
    return [{ location: "Rows 1-1", deep_link: options.webViewLink, content: `R1: ${header}`, line_start: 1, line_end: 1 }];
  }
  const chunks: DocChunkInput[] = [];
  let start = 2;
  while (start <= rows.length) {
    const end = Math.min(start + SHEET_ROWS_PER_CHUNK - 1, rows.length);
    const lines = [`R1: ${header}`];
    for (let r = start; r <= end; r++) lines.push(`R${r}: ${rows[r - 1]!.join(" | ")}`);
    const linkStart = start === 2 ? 1 : start;
    chunks.push({
      location: `Rows ${linkStart}-${end}`,
      deep_link: options.webViewLink,
      content: lines.join("\n"),
      line_start: linkStart,
      line_end: end,
    });
    start = end + 1;
  }
  return chunks;
}

export function chunkPlainText(text: string, options: { webViewLink: string }): DocChunkInput[] {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0) return [];
  const chunks: DocChunkInput[] = [];
  const window = 40;
  for (let start = 0; start < lines.length; start += window) {
    const end = Math.min(start + window, lines.length);
    const body = lines.slice(start, end).join("\n").trim();
    if (!body) continue;
    chunks.push({
      location: `Lines ${start + 1}-${end}`,
      deep_link: options.webViewLink,
      content: body,
      line_start: start + 1,
      line_end: end,
    });
  }
  return chunks;
}

type RawDocTab = {
  tabProperties?: { tabId?: string; title?: string };
  documentTab?: { body?: { content?: RawDocElement[] } };
  childTabs?: RawDocTab[];
};

type RawDocElement = {
  paragraph?: {
    paragraphStyle?: { headingId?: string };
    elements?: Array<{ textRun?: { content?: string } }>;
  };
};

function flattenDocTabs(tabs: RawDocTab[] | undefined): RawDocTab[] {
  const out: RawDocTab[] = [];
  const visit = (list: RawDocTab[] | undefined) => {
    for (const tab of list ?? []) {
      out.push(tab);
      visit(tab.childTabs);
    }
  };
  visit(tabs);
  return out;
}

function collectTabHeadings(
  content: RawDocElement[],
  headingIds: Record<string, string>,
): Array<{ text: string; headingId: string }> {
  const tabHeadings: Array<{ text: string; headingId: string }> = [];
  for (const el of content) {
    const para = el.paragraph;
    const hid = para?.paragraphStyle?.headingId ? String(para.paragraphStyle.headingId) : "";
    if (!para || !hid) continue;
    const raw = (para.elements ?? []).map((pe) => pe.textRun?.content ?? "").join("").trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (!(key in headingIds)) headingIds[key] = hid;
    tabHeadings.push({ text: raw, headingId: hid });
  }
  return tabHeadings;
}

export function extractDocsStructure(docJson: Record<string, unknown>): DocsStructure {
  const tabs = flattenDocTabs(docJson.tabs as RawDocTab[] | undefined);
  const headingIds: Record<string, string> = {};
  const sources: Array<[string, string, RawDocElement[]]> =
    tabs.length > 0
      ? tabs.map((t) => [
          String(t.tabProperties?.tabId ?? ""),
          String(t.tabProperties?.title ?? "") || "Tab",
          t.documentTab?.body?.content ?? [],
        ])
      : [["", String(docJson.title ?? "") || "Document", (docJson.body as { content?: RawDocElement[] } | undefined)?.content ?? []]];

  const tabSummaries = sources.map(([tabId, title, content]) => ({
    tabId,
    title,
    headings: collectTabHeadings(content, headingIds),
  }));

  return {
    revisionId: String(docJson.revisionId ?? ""),
    tabCount: Math.max(tabs.length, 1),
    primaryTabId: tabs.length > 0 ? String(tabs[0]?.tabProperties?.tabId ?? "") : "",
    headingIds,
    tabs: tabSummaries,
  };
}
