import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  readActiveDoc,
  readActiveDocs,
  readRemoteRefsByDoc,
  resolveDocStoreRoot,
  searchDocIndex,
  withDocIndex,
  type IndexedDocRow,
  type RemoteRefRow,
} from "./docs/index-reader.ts";
export { resolveDocStoreRoot } from "./docs/index-reader.ts";

export class DocNotFoundError extends Error {}

export type DocRemote = {
  kind: "gdrive" | "erp_context";
  label: string;
  url: string;
};

export type DocSummary = {
  doc_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  modified_time: string;
  last_synced_at: string;
  remotes: DocRemote[];
};

export type DocsListResult = {
  initialized: boolean;
  docs: DocSummary[];
  synced_at: string | null;
  healthy: boolean;
  sync_error: string;
};

export type DocSheetTab = {
  title: string;
  gid: string;
};

export type DocSlide = {
  index: number;
  title: string;
  asset: string;
  notes: string;
};

export type DocAssetRef = {
  path: string;
  content_type: string;
  filename: string;
};

export type DocReadResult =
  | { kind: "markdown"; doc: DocSummary; markdown: string }
  | {
      kind: "slides";
      doc: DocSummary;
      revision_key: string;
      pdf_available: boolean;
      slides: DocSlide[];
      markdown: string;
    }
  | {
      kind: "sheet";
      doc: DocSummary;
      tabs: DocSheetTab[];
      active_tab: string;
      rows: string[][];
      formulas: Record<string, string>;
      truncated: boolean;
    }
  | { kind: "text"; doc: DocSummary; text: string }
  | { kind: "unsupported"; doc: DocSummary };

export type DocSearchHit = {
  doc_id: string;
  name: string;
  doc_type: string;
  folder_path: string;
  location: string;
  heading: string;
  tab: string;
  row_start: number | null;
  row_end: number | null;
  snippet: string;
};

export type DocsSearchResult = {
  query: string;
  results: DocSearchHit[];
};

type SyncHealth = {
  consecutive_failures?: number;
  alerting?: boolean;
  last_error?: string;
};

type SheetTabMeta = {
  sheetId?: number | string;
  title?: string;
  csv_file?: string;
  formulas_file?: string;
};

const MAX_SHEET_ROWS = 5000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const SAFE_SLIDE_PNG = /^[A-Za-z0-9._-]+\.png$/;
const SAFE_SLIDE_PDF = /^[A-Za-z0-9._-]+\.pdf$/;
const SAFE_ASSET_NAME = /^[A-Za-z0-9._-]+$/;

type SlideManifestRaw = {
  doc_id?: unknown;
  revision_key?: unknown;
  pdf_file?: unknown;
  slides?: unknown;
};

type ValidSlidePreview = {
  dir: string;
  revision_key: string;
  pdf_file: string;
  pdf_available: boolean;
  slides: DocSlide[];
};

function sanitizeRefKey(docId: string): string {
  return docId.replace(/[^A-Za-z0-9._-]+/g, "_");
}

function sanitizeDownloadBase(name: string): string {
  const safeChars = Array.from(name, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 32 || "/\\:*?\"<>|".includes(ch) ? "_" : ch;
  }).join("");
  const cleaned = safeChars.replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 120) || "deck";
}

function parseManifestSlide(item: unknown, dir: string, fallbackIndex: number): DocSlide | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const asset = typeof rec.asset === "string" ? rec.asset : "";
  if (!SAFE_SLIDE_PNG.test(asset)) return null;
  const assetPath = safeInside(dir, asset);
  if (!assetPath || !existsSync(assetPath)) return null;
  const idx = typeof rec.index === "number" && Number.isInteger(rec.index) && rec.index > 0 ? rec.index : fallbackIndex;
  return {
    index: idx,
    title: typeof rec.title === "string" ? rec.title : "",
    asset,
    notes: typeof rec.notes === "string" ? rec.notes : "",
  };
}

function readSlidesPreview(storeRoot: string, docId: string): ValidSlidePreview | null {
  const dir = safeInside(join(storeRoot, "previews"), sanitizeRefKey(docId));
  if (!dir) return null;
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  let raw = "";
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch {
    return null;
  }
  const parsed = safeJsonParse<SlideManifestRaw>(raw);
  if (!parsed || parsed.doc_id !== docId || !Array.isArray(parsed.slides) || parsed.slides.length === 0) {
    return null;
  }
  const slides: DocSlide[] = [];
  for (const item of parsed.slides) {
    const slide = parseManifestSlide(item, dir, slides.length + 1);
    if (!slide) return null;
    slides.push(slide);
  }
  const rawPdf = typeof parsed.pdf_file === "string" ? parsed.pdf_file : "";
  const pdfPath = rawPdf && SAFE_SLIDE_PDF.test(rawPdf) ? safeInside(dir, rawPdf) : null;
  const pdfAvailable = Boolean(pdfPath && existsSync(pdfPath));
  return {
    dir,
    revision_key: typeof parsed.revision_key === "string" ? parsed.revision_key : "",
    pdf_file: pdfAvailable ? rawPdf : "",
    pdf_available: pdfAvailable,
    slides,
  };
}

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeInside(root: string, rel: string): string | null {
  if (!rel) return null;
  const base = resolve(root);
  const full = resolve(base, rel);
  const relBack = relative(base, full);
  if (!relBack || relBack.startsWith("..") || relBack.includes("/../")) return null;
  return full;
}

function readSyncHealth(storeRoot: string): { healthy: boolean; sync_error: string } {
  const path = join(storeRoot, "sync_health.json");
  if (!existsSync(path)) return { healthy: true, sync_error: "" };
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { healthy: true, sync_error: "" };
  }
  const parsed = safeJsonParse<SyncHealth>(raw);
  if (!parsed) return { healthy: true, sync_error: "" };
  const failing = Boolean(parsed.alerting) || Number(parsed.consecutive_failures ?? 0) > 0;
  return {
    healthy: !failing,
    sync_error: failing ? String(parsed.last_error ?? "") : "",
  };
}

function safeWebUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

function remotesForDoc(row: IndexedDocRow, refs: RemoteRefRow[]): DocRemote[] {
  const meta = safeJsonParse<{ remotes?: Record<string, Record<string, unknown>> }>(row.meta_json);
  const metaRemotes = meta?.remotes ?? {};
  const names = new Set<string>();
  if (row.source === "gdrive" || row.source === "erp_context") names.add(row.source);
  for (const ref of refs) names.add(ref.remote_name);
  for (const key of Object.keys(metaRemotes)) names.add(key);

  const remotes: DocRemote[] = [];
  if (names.has("gdrive")) {
    const url = safeWebUrl(metaRemotes.gdrive?.web_view_link) || safeWebUrl(row.web_view_link);
    remotes.push({ kind: "gdrive", label: "Drive", url });
  }
  if (names.has("erp_context")) {
    const url =
      safeWebUrl(metaRemotes.erp_context?.web_view_link) ||
      safeWebUrl(metaRemotes.erp_context?.url) ||
      (row.source === "erp_context" ? safeWebUrl(row.web_view_link) : "");
    remotes.push({ kind: "erp_context", label: "ERP", url });
  }
  return remotes;
}

function toDocSummary(row: IndexedDocRow, refs: RemoteRefRow[]): DocSummary {
  return {
    doc_id: row.doc_id,
    name: row.name,
    doc_type: row.doc_type,
    folder_path: row.folder_path,
    modified_time: row.modified_time,
    last_synced_at: row.last_synced_at,
    remotes: remotesForDoc(row, refs),
  };
}

export function listCachedDocs(rootHome: string, env?: Record<string, string | undefined>): DocsListResult {
  const storeRoot = resolveDocStoreRoot(rootHome, env);
  const { healthy, sync_error } = readSyncHealth(storeRoot);
  const loaded = withDocIndex(storeRoot, (db) => {
    const rows = readActiveDocs(db);
    const refsByDoc = readRemoteRefsByDoc(db);
    const docs = rows.map((row) => toDocSummary(row, refsByDoc.get(row.doc_id) ?? []));
    let syncedAt: string | null = null;
    for (const row of rows) {
      if (row.last_synced_at && (!syncedAt || row.last_synced_at > syncedAt)) {
        syncedAt = row.last_synced_at;
      }
    }
    return { docs, syncedAt };
  });
  if (!loaded) {
    return { initialized: false, docs: [], synced_at: null, healthy, sync_error };
  }
  return { initialized: true, docs: loaded.docs, synced_at: loaded.syncedAt, healthy, sync_error };
}

export function parseCsvRows(text: string, maxRows = MAX_SHEET_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= maxRows) return { rows, truncated: i + 1 < text.length };
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return { rows, truncated: false };
}

function readSheetFromDir(doc: DocSummary, dir: string, requestedTab?: string | null): DocReadResult {
  const metaPath = join(dir, "sheet_meta.json");
  const meta = safeJsonParse<{ tabs?: SheetTabMeta[] }>(readFileSync(metaPath, "utf8"));
  const tabList = (meta?.tabs ?? []).filter((t): t is SheetTabMeta & { title: string; csv_file: string } =>
    Boolean(t.title && t.csv_file),
  );
  if (tabList.length === 0) return { kind: "unsupported", doc };

  const picked =
    (requestedTab ? tabList.find((t) => t.title === requestedTab || String(t.sheetId ?? "") === requestedTab) : null) ??
    tabList[0]!;
  const csvPath = safeInside(dir, picked.csv_file);
  if (!csvPath || !existsSync(csvPath)) return { kind: "unsupported", doc };

  const { rows, truncated } = parseCsvRows(readFileSync(csvPath, "utf8"));
  let formulas: Record<string, string> = {};
  if (picked.formulas_file) {
    const formulasPath = safeInside(dir, picked.formulas_file);
    if (formulasPath && existsSync(formulasPath)) {
      const parsed = safeJsonParse<Record<string, unknown>>(readFileSync(formulasPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") clean[k] = v;
        }
        formulas = clean;
      }
    }
  }

  return {
    kind: "sheet",
    doc,
    tabs: tabList.map((t) => ({ title: t.title, gid: String(t.sheetId ?? "") })),
    active_tab: picked.title,
    rows,
    formulas,
    truncated,
  };
}

function readBoundedText(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(MAX_TEXT_BYTES + 1);
    const bytesRead = readSync(fd, buf, 0, MAX_TEXT_BYTES + 1, 0);
    if (bytesRead <= MAX_TEXT_BYTES) {
      return buf.subarray(0, bytesRead).toString("utf8");
    }
    return `${buf.subarray(0, MAX_TEXT_BYTES).toString("utf8")}\n\n…(truncated)`;
  } finally {
    closeSync(fd);
  }
}

export function readCachedDocContent(
  rootHome: string,
  docId: string,
  tab?: string | null,
  env?: Record<string, string | undefined>,
): DocReadResult {
  const storeRoot = resolveDocStoreRoot(rootHome, env);
  const result = withDocIndex(storeRoot, (db): DocReadResult => {
    const row = readActiveDoc(db, docId);
    if (!row) throw new DocNotFoundError("No cached document with that id");

    const refsByDoc = readRemoteRefsByDoc(db);
    const doc = toDocSummary(row, refsByDoc.get(row.doc_id) ?? []);
    const repoDir = join(storeRoot, "repo");
    const dir = safeInside(repoDir, row.local_path);
    if (!dir || !existsSync(dir)) return { kind: "unsupported", doc };

    if (existsSync(join(dir, "sheet_meta.json"))) {
      return readSheetFromDir(doc, dir, tab);
    }
    const mdPath = join(dir, "content.md");
    if (doc.doc_type === "slides") {
      const preview = readSlidesPreview(storeRoot, doc.doc_id);
      if (preview) {
        return {
          kind: "slides",
          doc,
          revision_key: preview.revision_key,
          pdf_available: preview.pdf_available,
          slides: preview.slides,
          markdown: existsSync(mdPath) ? readBoundedText(mdPath) : "",
        };
      }
    }
    if (existsSync(mdPath)) {
      return { kind: "markdown", doc, markdown: readBoundedText(mdPath) };
    }
    for (const candidate of ["content.csv", "data.csv"]) {
      const csvPath = join(dir, candidate);
      if (existsSync(csvPath)) {
        const { rows, truncated } = parseCsvRows(readFileSync(csvPath, "utf8"));
        return { kind: "sheet", doc, tabs: [{ title: doc.name, gid: "0" }], active_tab: doc.name, rows, formulas: {}, truncated };
      }
    }
    for (const candidate of ["content.txt", "extracted.txt"]) {
      const txtPath = join(dir, candidate);
      if (existsSync(txtPath)) {
        return { kind: "text", doc, text: readBoundedText(txtPath) };
      }
    }
    const fallbackCsv = readdirSync(dir).find((name) => name.endsWith(".csv"));
    if (fallbackCsv) {
      const { rows, truncated } = parseCsvRows(readFileSync(join(dir, fallbackCsv), "utf8"));
      return { kind: "sheet", doc, tabs: [{ title: doc.name, gid: "0" }], active_tab: doc.name, rows, formulas: {}, truncated };
    }
    return { kind: "unsupported", doc };
  });
  if (!result) throw new DocNotFoundError("Local document cache is not initialized");
  return result;
}

export function resolveCachedDocAsset(
  rootHome: string,
  docId: string,
  assetName: string,
  env?: Record<string, string | undefined>,
): DocAssetRef {
  if (!assetName || assetName === "." || assetName === ".." || !SAFE_ASSET_NAME.test(assetName)) {
    throw new DocNotFoundError("No cached document asset with that name");
  }
  const storeRoot = resolveDocStoreRoot(rootHome, env);
  const result = withDocIndex(storeRoot, (db): DocAssetRef => {
    const row = readActiveDoc(db, docId);
    if (!row || row.doc_type !== "slides") {
      throw new DocNotFoundError("No cached document asset with that id");
    }
    const preview = readSlidesPreview(storeRoot, row.doc_id);
    if (!preview) throw new DocNotFoundError("No preview assets cached for that document");

    if (preview.pdf_available && assetName === preview.pdf_file) {
      const fullPath = safeInside(preview.dir, preview.pdf_file);
      if (!fullPath || !existsSync(fullPath)) throw new DocNotFoundError("Cached PDF asset is missing");
      return {
        path: fullPath,
        content_type: "application/pdf",
        filename: `${sanitizeDownloadBase(row.name)}.pdf`,
      };
    }
    const slide = preview.slides.find((s) => s.asset === assetName);
    if (!slide) throw new DocNotFoundError("No cached slide asset with that name");
    const fullPath = safeInside(preview.dir, slide.asset);
    if (!fullPath || !existsSync(fullPath)) throw new DocNotFoundError("Cached slide asset is missing");
    return {
      path: fullPath,
      content_type: "image/png",
      filename: slide.asset,
    };
  });
  if (!result) throw new DocNotFoundError("Local document cache is not initialized");
  return result;
}

function unescapeLocationText(raw: string): string {
  return raw
    .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\s*\(part \d+\)\s*$/i, "")
    .trim();
}

function parseChunkLocation(raw: string): { location: string; heading: string; tab: string; row_start: number | null; row_end: number | null } {
  const trimmed = raw.trim();
  const tabMatch = /^Tab:\s*(.+?),\s*Rows?\s*(\d+)(?:\s*-\s*(\d+))?$/i.exec(trimmed);
  if (tabMatch) {
    const tab = tabMatch[1]!.trim();
    const rowStart = Number(tabMatch[2]);
    const rowEnd = tabMatch[3] ? Number(tabMatch[3]) : rowStart;
    return {
      location: `${tab} · rows ${rowStart}-${rowEnd}`,
      heading: "",
      tab,
      row_start: rowStart,
      row_end: rowEnd,
    };
  }
  const headingMatch = /^Heading:\s*(.+)$/i.exec(trimmed);
  if (headingMatch) {
    const heading = unescapeLocationText(headingMatch[1]!);
    return { location: heading, heading, tab: "", row_start: null, row_end: null };
  }
  const clean = unescapeLocationText(trimmed);
  return { location: clean, heading: "", tab: "", row_start: null, row_end: null };
}

function cleanSnippet(raw: string): string {
  return raw
    .replace(/\s*\[=[^\]]*\]/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!$])/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function searchCachedDocs(
  rootHome: string,
  query: string,
  limit = 30,
  env?: Record<string, string | undefined>,
): DocsSearchResult {
  const trimmed = query.trim();
  if (!trimmed) return { query: "", results: [] };

  const storeRoot = resolveDocStoreRoot(rootHome, env);
  const bounded = Math.max(1, Math.min(50, Math.floor(limit || 30)));
  const hits = withDocIndex(storeRoot, (db) => searchDocIndex(db, trimmed, bounded));
  if (!hits) return { query: trimmed, results: [] };

  const results: DocSearchHit[] = [];
  const matchedDocs = new Set<string>();
  for (const row of hits.ftsHits) {
    matchedDocs.add(row.doc_id);
    const loc = parseChunkLocation(row.location);
    results.push({
      doc_id: row.doc_id,
      name: row.name,
      doc_type: row.doc_type,
      folder_path: row.folder_path,
      location: loc.location,
      heading: loc.heading,
      tab: loc.tab,
      row_start: loc.row_start,
      row_end: loc.row_end,
      snippet: cleanSnippet(row.snippet),
    });
  }
  for (const row of hits.titleHits) {
    if (matchedDocs.has(row.doc_id) || results.length >= bounded) continue;
    matchedDocs.add(row.doc_id);
    results.push({
      doc_id: row.doc_id,
      name: row.name,
      doc_type: row.doc_type,
      folder_path: row.folder_path,
      location: "",
      heading: "",
      tab: "",
      row_start: null,
      row_end: null,
      snippet: "",
    });
  }
  return { query: trimmed, results };
}
