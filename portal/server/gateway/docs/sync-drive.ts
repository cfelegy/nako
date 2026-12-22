/** Google Drive doc sync: folder tree walk, bootstrap, incremental change feed, retry queue, and slide preview cache. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveDocStoreRoot } from "../../../../agent/src/docs/index-reader.ts";
import { extractPdfPages, extractPdfSlides, extractPptxSlides, renderPdfToPngs, type SlideMeta } from "../../../../agent/src/docs/extract.ts";
import {
  googleTokenPath,
  RealGoogleBackend,
  DOC_MIME,
  FOLDER_MIME,
  PDF_MIME,
  PPTX_MIME,
  SHEET_MIME,
  SLIDES_MIME,
  type DriveChange,
  type DriveFileMeta,
  type GoogleBackend,
} from "./google.ts";
import {
  chunkCsvText,
  chunkMarkdownDoc,
  chunkPdfPages,
  chunkPlainText,
  chunkSheetTabs,
  colToA1,
  DirtyDocError,
  DocStore,
  extractDocsStructure,
  makeGdriveDocId,
  sanitizeSegment,
  utcNowIso,
  type DocChunkInput,
  type DocsStructure,
  type SavedDocumentResult,
  type SheetTabData,
} from "../../../../agent/src/docs/store.ts";
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  SHEET_FORMULA_CELL_CAP,
  SHEET_PAGE_ROWS,
  errorMessage,
  loadJsonState,
  saveJsonState,
  type DocumentProvider,
  type DriveSyncStats,
  type QueuedDirty,
  type QueuedFailure,
} from "./sync-types.ts";

function escapeCsvCell(raw: unknown): string {
  const s = raw === null || raw === undefined ? "" : String(raw);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function serializeCsv(rows: unknown[][]): string {
  let out = "";
  for (const row of rows) {
    out += `${row.map(escapeCsvCell).join(",")}\n`;
  }
  return out;
}

function ownersList(meta: DriveFileMeta): string[] {
  const out: string[] = [];
  for (const o of meta.owners ?? []) {
    const val = o.emailAddress || o.displayName || "";
    if (val) out.push(val);
  }
  return out;
}

function lastModifier(meta: DriveFileMeta): string {
  const lmu = meta.lastModifyingUser;
  if (!lmu) return "";
  if (lmu.displayName && lmu.emailAddress) return `${lmu.displayName} <${lmu.emailAddress}>`;
  return lmu.emailAddress || lmu.displayName || "";
}

async function ensureFolderAncestors(
  store: DocStore,
  backend: GoogleBackend,
  account: string,
  parents: string[],
  maxDepth = 12,
): Promise<string> {
  if (parents.length === 0) return "";
  let cur = parents[0] ?? "";
  const seen = new Set<string>();
  let depth = 0;
  while (cur && !seen.has(cur) && depth < maxDepth) {
    seen.add(cur);
    depth += 1;
    const existing = store.getFolder(account, cur);
    if (existing) {
      cur = existing.parents[0] ?? "";
      continue;
    }
    let fmeta: DriveFileMeta;
    try {
      fmeta = await backend.getFileMeta(cur);
    } catch {
      break;
    }
    if (fmeta.mimeType !== FOLDER_MIME) break;
    const fparents = [...(fmeta.parents ?? [])];
    store.upsertFolder(account, cur, fmeta.name || cur, fparents, Boolean(fmeta.trashed));
    cur = fparents[0] ?? "";
  }
  return store.resolveFolderPath(account, parents);
}

async function fetchTabValues(
  backend: GoogleBackend,
  fileId: string,
  escapedTitle: string,
  rowCount: number,
  colCount: number,
): Promise<unknown[][]> {
  const lastCol = colToA1(Math.min(Math.max(colCount, 1), 18_278));
  const ranges: string[] = [];
  for (let rStart = 1; rStart <= rowCount; rStart += SHEET_PAGE_ROWS) {
    const rEnd = Math.min(rStart + SHEET_PAGE_ROWS - 1, rowCount);
    ranges.push(`'${escapedTitle}'!A${rStart}:${lastCol}${rEnd}`);
  }
  const allRows: unknown[][] = [];
  for (let bStart = 0; bStart < ranges.length; bStart += 10) {
    const vrs = await backend.batchGetSheetValues(fileId, ranges.slice(bStart, bStart + 10), "FORMATTED_VALUE");
    for (let offset = 0; offset < vrs.length; offset++) {
      const pageRows = vrs[offset]?.values ?? [];
      if (pageRows.length === 0) continue;
      const expectedStartRow = (bStart + offset) * SHEET_PAGE_ROWS;
      while (allRows.length < expectedStartRow) allRows.push([]);
      allRows.push(...pageRows);
    }
  }
  while (allRows.length > 0 && allRows.at(-1)!.every((c) => String(c ?? "").trim() === "")) {
    allRows.pop();
  }
  return allRows;
}

async function fetchTabFormulas(
  backend: GoogleBackend,
  fileId: string,
  escapedTitle: string,
  populatedRows: number,
  populatedCols: number,
): Promise<Record<string, string>> {
  const formulas: Record<string, string> = {};
  if (populatedRows <= 0 || populatedRows * Math.max(populatedCols, 1) > SHEET_FORMULA_CELL_CAP) {
    return formulas;
  }
  const fLastCol = colToA1(Math.max(populatedCols, 1));
  const fRanges: string[] = [];
  for (let rs = 1; rs <= populatedRows; rs += SHEET_PAGE_ROWS) {
    const re = Math.min(rs + SHEET_PAGE_ROWS - 1, populatedRows);
    fRanges.push(`'${escapedTitle}'!A${rs}:${fLastCol}${re}`);
  }
  for (let fbStart = 0; fbStart < fRanges.length; fbStart += 10) {
    const fVrs = await backend.batchGetSheetValues(fileId, fRanges.slice(fbStart, fbStart + 10), "FORMULA");
    for (let offset = 0; offset < fVrs.length; offset++) {
      const baseRow = (fbStart + offset) * SHEET_PAGE_ROWS;
      const rows = fVrs[offset]?.values ?? [];
      for (let rOff = 0; rOff < rows.length; rOff++) {
        const row = rows[rOff]!;
        for (let cIdx = 0; cIdx < row.length; cIdx++) {
          const val = row[cIdx];
          if (typeof val === "string" && val.startsWith("=")) {
            formulas[`${colToA1(cIdx + 1)}${baseRow + rOff + 1}`] = val;
          }
        }
      }
    }
  }
  return formulas;
}

async function pullSheetTabs(
  backend: GoogleBackend,
  fileId: string,
): Promise<{ tabsData: SheetTabData[]; files: Record<string, string> }> {
  const smeta = await backend.getSpreadsheetMeta(fileId);
  const sheets = smeta.sheets ?? [];
  const tabsData: SheetTabData[] = [];
  const files: Record<string, string> = {};
  const sheetMetaTabs: Array<Record<string, unknown>> = [];

  for (let i = 0; i < sheets.length; i++) {
    const idx = i + 1;
    const props = sheets[i]?.properties ?? {};
    const title = props.title || `Sheet${idx}`;
    const sheetId = props.sheetId ?? idx - 1;
    const gp = props.gridProperties ?? {};
    const escapedTitle = title.replaceAll("'", "''");

    const allRows = await fetchTabValues(backend, fileId, escapedTitle, Number(gp.rowCount || 1000), Number(gp.columnCount || 26));
    const populatedRows = allRows.length;
    const populatedCols = allRows.reduce((max, row) => Math.max(max, row.length), 0);
    const formulas = await fetchTabFormulas(backend, fileId, escapedTitle, populatedRows, populatedCols);

    const slug = `${String(idx).padStart(2, "0")}_${sanitizeSegment(title, 50)}__gid${sheetId}`;
    const csvRel = `tabs/${slug}.csv`;
    const formulasRel = `tabs/${slug}.formulas.json`;
    files[csvRel] = serializeCsv(allRows);
    const formulaKeys = Object.keys(formulas).toSorted();
    if (formulaKeys.length > 0) {
      const sortedFormulas: Record<string, string> = {};
      for (const k of formulaKeys) sortedFormulas[k] = formulas[k]!;
      files[formulasRel] = `${JSON.stringify(sortedFormulas, null, 2)}\n`;
    }

    tabsData.push({
      sheetId,
      title,
      values: allRows,
      formulas,
      csv_file: csvRel,
      formulas_file: formulaKeys.length > 0 ? formulasRel : "",
    });
    sheetMetaTabs.push({
      sheetId,
      title,
      rowCount: populatedRows,
      columnCount: populatedCols,
      csv_file: csvRel,
      formulas_file: formulaKeys.length > 0 ? formulasRel : "",
    });
  }

  files["sheet_meta.json"] = `${JSON.stringify({ tabs: sheetMetaTabs }, null, 2)}\n`;
  return { tabsData, files };
}

type PulledDriveContent = {
  files: Record<string, string>;
  chunks: DocChunkInput[];
  extraMeta: Record<string, unknown>;
  headRev: string;
  slidesMeta?: SlideMeta[];
  pdfBytes?: Uint8Array;
};

async function pullGoogleDocContent(
  backend: GoogleBackend,
  fileId: string,
  webLink: string,
  headRev: string,
  docJson?: Record<string, unknown>,
): Promise<PulledDriveContent> {
  let mdText = await backend.exportDocMarkdown(fileId);
  if (mdText && !mdText.endsWith("\n")) mdText += "\n";
  let docStruct: DocsStructure = { revisionId: headRev, tabCount: 1, primaryTabId: "", headingIds: {}, tabs: [] };
  try {
    docStruct = extractDocsStructure(docJson ?? (await backend.getDocument(fileId)));
  } catch {
    // Export succeeded even if Docs API metadata failed.
  }
  const docRev = docStruct.revisionId || headRev;
  return {
    files: { "content.md": mdText, "structure.json": `${JSON.stringify(docStruct, null, 2)}\n` },
    chunks: chunkMarkdownDoc(mdText, {
      fileId,
      webViewLink: webLink,
      tabId: docStruct.primaryTabId,
      headingIds: docStruct.headingIds,
    }),
    extraMeta: { docsRevisionId: docRev, tabCount: docStruct.tabCount },
    headRev: docRev,
  };
}

async function pullGoogleSlidesContent(
  store: DocStore,
  backend: GoogleBackend,
  docId: string,
  fileId: string,
  fileMeta: DriveFileMeta,
  webLink: string,
  headRev: string,
): Promise<PulledDriveContent> {
  const revisionKey = slidePreviewRevisionKey(fileMeta, headRev);
  let pdfBytes = revisionKey ? store.readCachedSlidePdf(docId, revisionKey) : null;
  if (!pdfBytes && backend.exportPresentationPdf) {
    try {
      pdfBytes = await backend.exportPresentationPdf(fileId, fileMeta.exportLinks?.["application/pdf"]);
    } catch {
      pdfBytes = null;
    }
  }
  const extracted =
    pdfBytes && pdfBytes.length > 0
      ? extractPdfSlides(pdfBytes)
      : extractPptxSlides(await backend.exportPresentationPptx(fileId));
  let mdText = extracted.markdown;
  if (mdText && !mdText.endsWith("\n")) mdText += "\n";
  return {
    files: { "content.md": mdText },
    chunks: chunkMarkdownDoc(mdText, { webViewLink: webLink }),
    extraMeta: {},
    headRev,
    slidesMeta: extracted.slidesMeta,
    ...(pdfBytes && pdfBytes.length > 0 ? { pdfBytes } : {}),
  };
}

function isPlainTextFile(mime: string, lowerName: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    [".md", ".txt", ".json", ".yaml", ".yml", ".tsv"].some((ext) => lowerName.endsWith(ext))
  );
}

async function extractDriveContent(
  store: DocStore,
  backend: GoogleBackend,
  docId: string,
  fileId: string,
  fileMeta: DriveFileMeta,
  name: string,
  mime: string,
  webLink: string,
  headRev: string,
  docJson?: Record<string, unknown>,
): Promise<PulledDriveContent> {
  const lowerName = name.toLowerCase();
  if (mime === DOC_MIME) return pullGoogleDocContent(backend, fileId, webLink, headRev, docJson);
  if (mime === SHEET_MIME) {
    const pulled = await pullSheetTabs(backend, fileId);
    return { files: pulled.files, chunks: chunkSheetTabs(pulled.tabsData, { fileId, webViewLink: webLink }), extraMeta: {}, headRev };
  }
  if (mime === SLIDES_MIME) {
    return pullGoogleSlidesContent(store, backend, docId, fileId, fileMeta, webLink, headRev);
  }
  if (mime === PPTX_MIME || lowerName.endsWith(".pptx")) {
    const extracted = extractPptxSlides(await backend.downloadFileBytes(fileId));
    let mdText = extracted.markdown;
    if (mdText && !mdText.endsWith("\n")) mdText += "\n";
    return {
      files: { "content.md": mdText },
      chunks: chunkMarkdownDoc(mdText, { webViewLink: webLink }),
      extraMeta: {},
      headRev,
      slidesMeta: extracted.slidesMeta,
    };
  }
  if (mime === PDF_MIME || lowerName.endsWith(".pdf")) {
    const pages = extractPdfPages(await backend.downloadFileBytes(fileId));
    const blocks = pages.map(([pnum, ptext]) => `--- Page ${pnum} ---\n${ptext}`);
    return {
      files: { "content.txt": blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "" },
      chunks: chunkPdfPages(pages, { fileId, webViewLink: webLink }),
      extraMeta: {},
      headRev,
    };
  }
  if (mime === "text/csv" || mime === "application/csv" || lowerName.endsWith(".csv")) {
    const text = Buffer.from(await backend.downloadFileBytes(fileId)).toString("utf8");
    return { files: { "content.csv": text }, chunks: chunkCsvText(text, { webViewLink: webLink }), extraMeta: {}, headRev };
  }
  if (isPlainTextFile(mime, lowerName)) {
    const text = Buffer.from(await backend.downloadFileBytes(fileId)).toString("utf8");
    const isMd = lowerName.endsWith(".md") || mime === "text/markdown";
    return {
      files: { [isMd ? "content.md" : "content.txt"]: text },
      chunks: isMd ? chunkMarkdownDoc(text, { webViewLink: webLink }) : chunkPlainText(text, { webViewLink: webLink }),
      extraMeta: {},
      headRev,
    };
  }
  return {
    files: {},
    chunks: [{ location: "Metadata", deep_link: webLink, content: `${name} (${mime})`, line_start: null, line_end: null }],
    extraMeta: {},
    headRev,
  };
}

function parseSizeBytes(rawSize: string | number | undefined): number | null {
  if (rawSize === undefined || rawSize === null) return null;
  const s = String(rawSize);
  return /^\d+$/.test(s) ? Number(s) : null;
}

export async function pullDriveFile(
  store: DocStore,
  backend: GoogleBackend,
  account: string | null | undefined,
  fileId: string,
  options: {
    meta?: DriveFileMeta;
    docJson?: Record<string, unknown>;
    track?: boolean;
    commitReason?: string;
    allowDirty?: boolean;
  } = {},
): Promise<SavedDocumentResult | { doc_id: string; status: "trashed" | "folder" }> {
  store.ensureInitialized();
  const acct = account || "default";
  const fileMeta = options.meta ?? (await backend.getFileMeta(fileId));
  const docId = makeGdriveDocId(acct, fileId);

  if (fileMeta.trashed) {
    store.markTrashed(docId, { reason: "Trashed in Drive", allowDirty: options.allowDirty });
    return { doc_id: docId, status: "trashed" };
  }

  const mime = fileMeta.mimeType ?? "";
  const name = fileMeta.name || fileId;
  const parents = [...(fileMeta.parents ?? [])];
  if (mime === FOLDER_MIME) {
    store.upsertFolder(acct, fileId, name, parents, false);
    return { doc_id: docId, status: "folder" };
  }

  const folderPath = await ensureFolderAncestors(store, backend, acct, parents);
  const webLink = fileMeta.webViewLink ?? "";
  const headRev = fileMeta.headRevisionId ?? "";
  const pulled = await extractDriveContent(store, backend, docId, fileId, fileMeta, name, mime, webLink, headRev, options.docJson);

  const saved = store.saveDocument({
    docId,
    source: "gdrive",
    account: acct,
    remoteId: fileId,
    name,
    mimeType: mime,
    folderPath,
    parents,
    owners: ownersList(fileMeta),
    lastModifyingUser: lastModifier(fileMeta),
    modifiedTime: fileMeta.modifiedTime ?? "",
    version: fileMeta.version != null ? String(fileMeta.version) : "",
    headRevisionId: pulled.headRev,
    md5Checksum: fileMeta.md5Checksum ?? "",
    sizeBytes: parseSizeBytes(fileMeta.size),
    webViewLink: webLink,
    files: pulled.files,
    chunks: pulled.chunks,
    syncRemote: "gdrive",
    commitReason: options.commitReason ?? "Sync",
    extraMeta: pulled.extraMeta,
    allowDirty: options.allowDirty,
  });
  if (mime === SLIDES_MIME && pulled.pdfBytes) {
    syncSlidePreviews(store, docId, fileMeta, pulled.headRev, saved.commit, pulled.pdfBytes, pulled.slidesMeta ?? []);
  }
  if (options.track ?? true) store.addTrackedFile(acct, fileId);
  return saved;
}

function slidePreviewRevisionKey(fileMeta: DriveFileMeta, headRev: string): string {
  const version = fileMeta.version != null ? String(fileMeta.version) : "";
  const modifiedTime = fileMeta.modifiedTime ?? "";
  const revParts = [
    version ? `v=${version}` : "",
    modifiedTime ? `m=${modifiedTime}` : "",
    headRev ? `r=${headRev}` : "",
  ].filter(Boolean);
  return revParts.join("|");
}

function syncSlidePreviews(
  store: DocStore,
  docId: string,
  fileMeta: DriveFileMeta,
  headRev: string,
  commit: string,
  pdfBytes: Uint8Array,
  slidesMeta: SlideMeta[],
): void {
  const revisionKey = slidePreviewRevisionKey(fileMeta, headRev) || `c=${commit}`;
  if (store.hasFreshSlidePreview(docId, revisionKey)) return;
  try {
    const slidePngs = renderPdfToPngs(pdfBytes);
    store.saveSlidePreviews({ docId, revisionKey, pdfBytes, slidePngs, slidesMeta });
  } catch {
    // Fail-soft: keep markdown/FTS5 sync healthy when gs is absent or rendering fails.
  }
}

function recordDirtyDrive(
  derr: DirtyDocError,
  fid: string,
  dirtyDocs: Record<string, QueuedDirty>,
  stats: DriveSyncStats,
): void {
  const entry: QueuedDirty = {
    doc_id: derr.docId,
    rel_dir: derr.relDir,
    dirty_files: derr.dirtyFiles,
    flagged_at: utcNowIso(),
  };
  dirtyDocs[fid] = entry;
  stats.dirty_skipped.push({ file_id: fid, ...entry });
}

function recordFailedDrive(
  err: unknown,
  fid: string,
  name: string,
  failedPulls: Record<string, QueuedFailure>,
  stats: DriveSyncStats,
  retry = false,
): void {
  const msg = errorMessage(err);
  const prev = failedPulls[fid];
  const resolvedName = name || prev?.name || "";
  failedPulls[fid] = {
    name: resolvedName,
    error: msg,
    failed_at: utcNowIso(),
    attempts: (prev?.attempts ?? 0) + 1,
  };
  stats.errors.push({ file_id: fid, name: resolvedName, error: msg, ...(retry ? { retry: true } : {}) });
}

async function walkFolderTree(
  store: DocStore,
  backend: GoogleBackend,
  account: string,
  folderId: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const fmeta = await backend.getFileMeta(folderId);
  store.upsertFolder(account, folderId, fmeta.name || folderId, [...(fmeta.parents ?? [])], Boolean(fmeta.trashed));
  if (fmeta.trashed) return;

  const queue = [folderId];
  const seenFolders = new Set([folderId]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = await backend.listFolderChildren(cur);
    for (const child of children) {
      const cid = child.id;
      const cmime = child.mimeType ?? "";
      const cparents = child.parents && child.parents.length > 0 ? [...child.parents] : [cur];
      if (cmime === FOLDER_MIME) {
        store.upsertFolder(account, cid, child.name || cid, cparents, Boolean(child.trashed));
        if (!seenFolders.has(cid) && !child.trashed) {
          seenFolders.add(cid);
          queue.push(cid);
        }
      } else {
        try {
          await pullDriveFile(store, backend, account, cid, { meta: child, track: false, commitReason: "Bootstrap" });
          stats.pulled += 1;
          delete failedPulls[cid];
          delete dirtyDocs[cid];
        } catch (err) {
          if (err instanceof DirtyDocError) recordDirtyDrive(err, cid, dirtyDocs, stats);
          else recordFailedDrive(err, cid, child.name ?? "", failedPulls, stats);
        }
      }
    }
  }
}

async function refreshDescendantsAfterFolderChange(
  store: DocStore,
  backend: GoogleBackend,
  account: string,
  changedFolderId: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const folder = store.getFolder(account, changedFolderId);
  const folderTrashed = Boolean(folder?.trashed);
  const tracked = store.trackedFileIds(account);
  const rows = store.listActiveDriveDocs(account);

  for (const row of rows) {
    const parents = JSON.parse(row.parents_json || "[]") as string[];
    const newPath = store.resolveFolderPath(account, parents);
    const inScope = store.isInScope(account, row.remote_id, parents);

    try {
      if (!inScope && !tracked.has(row.remote_id)) {
        store.markTrashed(row.doc_id, { reason: "Parent folder moved out of scope or trashed" });
        stats.removed += 1;
      } else if (folderTrashed && parents.includes(changedFolderId) && !tracked.has(row.remote_id)) {
        store.markTrashed(row.doc_id, { reason: "Parent folder trashed" });
        stats.removed += 1;
      } else if (newPath !== row.folder_path) {
        if (store.updateDocFolderPath(row.doc_id, newPath, parents)) stats.moved += 1;
      }
    } catch (err) {
      if (err instanceof DirtyDocError) recordDirtyDrive(err, row.remote_id, dirtyDocs, stats);
      else throw err;
    }
  }

  if (folder && !folderTrashed && store.isUnderWatchedFolder(account, [changedFolderId])) {
    await walkFolderTree(store, backend, account, changedFolderId, stats, failedPulls, dirtyDocs);
  }
}

async function retryQueuedDriveFile(
  store: DocStore,
  backend: GoogleBackend,
  acct: string,
  fid: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const docId = makeGdriveDocId(acct, fid);
  const existing = store.getDoc(docId);
  let fobj: DriveFileMeta;
  try {
    fobj = await backend.getFileMeta(fid);
  } catch (err) {
    recordFailedDrive(err, fid, "", failedPulls, stats, true);
    return;
  }

  if (fobj.trashed) {
    try {
      if (existing && !existing.trashed) {
        store.markTrashed(docId, { reason: "Removed/trashed in Drive" });
        stats.removed += 1;
      }
      delete failedPulls[fid];
      delete dirtyDocs[fid];
    } catch (err) {
      if (err instanceof DirtyDocError) recordDirtyDrive(err, fid, dirtyDocs, stats);
      else throw err;
    }
    return;
  }

  const parents = [...(fobj.parents ?? [])];
  if (parents.length > 0) await ensureFolderAncestors(store, backend, acct, parents);
  if (!store.isInScope(acct, fid, parents)) {
    delete failedPulls[fid];
    delete dirtyDocs[fid];
    return;
  }

  try {
    await pullDriveFile(store, backend, acct, fid, {
      meta: fobj,
      track: store.trackedFileIds(acct).has(fid),
      commitReason: "Sync-retry",
    });
    stats.pulled += 1;
    delete failedPulls[fid];
    delete dirtyDocs[fid];
  } catch (err) {
    if (err instanceof DirtyDocError) recordDirtyDrive(err, fid, dirtyDocs, stats);
    else recordFailedDrive(err, fid, fobj.name ?? "", failedPulls, stats, true);
  }
}

async function runBootstrapSync(
  store: DocStore,
  backend: GoogleBackend,
  acct: string,
  tokenKey: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  stats.mode = "bootstrap";
  const newToken = await backend.getStartPageToken();
  for (const fid of [...store.watchedFolderIds(acct)].toSorted()) {
    await walkFolderTree(store, backend, acct, fid, stats, failedPulls, dirtyDocs);
  }
  for (const tfid of [...store.trackedFileIds(acct)].toSorted()) {
    try {
      await pullDriveFile(store, backend, acct, tfid, { track: true, commitReason: "Bootstrap" });
      stats.pulled += 1;
      delete failedPulls[tfid];
      delete dirtyDocs[tfid];
    } catch (err) {
      if (err instanceof DirtyDocError) recordDirtyDrive(err, tfid, dirtyDocs, stats);
      else recordFailedDrive(err, tfid, "", failedPulls, stats);
    }
  }
  store.setSyncState(tokenKey, newToken);
  stats.start_page_token = newToken;
}

function removeDriveDocIfCached(
  store: DocStore,
  docId: string,
  fid: string,
  reason: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): void {
  const existing = store.getDoc(docId);
  if (!existing || existing.trashed) {
    stats.skipped += 1;
    delete failedPulls[fid];
    delete dirtyDocs[fid];
    return;
  }
  try {
    store.markTrashed(docId, { reason });
    stats.removed += 1;
    delete failedPulls[fid];
    delete dirtyDocs[fid];
  } catch (err) {
    if (err instanceof DirtyDocError) recordDirtyDrive(err, fid, dirtyDocs, stats);
    else throw err;
  }
}

function tryHandleUnchangedDriveFile(
  store: DocStore,
  docId: string,
  fid: string,
  fobj: DriveFileMeta,
  parents: string[],
  newPath: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): boolean {
  const existing = store.getDoc(docId);
  if (!existing || existing.trashed || fid in failedPulls || fid in dirtyDocs) return false;
  const fver = fobj.version != null ? String(fobj.version) : "";
  const sameContent =
    existing.modified_time === (fobj.modifiedTime ?? "") &&
    existing.version === fver &&
    (!fobj.md5Checksum || existing.md5_checksum === fobj.md5Checksum);
  if (!sameContent || existing.name !== (fobj.name || existing.name)) return false;

  if (existing.folder_path === newPath) {
    stats.skipped += 1;
    return true;
  }
  try {
    store.updateDocFolderPath(docId, newPath, parents);
    stats.moved += 1;
  } catch (err) {
    if (err instanceof DirtyDocError) recordDirtyDrive(err, fid, dirtyDocs, stats);
    else throw err;
  }
  return true;
}

async function processDriveFileChange(
  store: DocStore,
  backend: GoogleBackend,
  acct: string,
  ch: DriveChange,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  const fid = ch.fileId || ch.file?.id;
  if (!fid) return;
  const docId = makeGdriveDocId(acct, fid);
  const fobj = ch.file ?? { id: fid };
  if (ch.removed || fobj.trashed) {
    removeDriveDocIfCached(store, docId, fid, "Removed/trashed in Drive", stats, failedPulls, dirtyDocs);
    return;
  }

  const parents = [...(fobj.parents ?? [])];
  if (parents.length > 0) await ensureFolderAncestors(store, backend, acct, parents);
  if (!store.isInScope(acct, fid, parents)) {
    removeDriveDocIfCached(store, docId, fid, "Moved out of scope", stats, failedPulls, dirtyDocs);
    return;
  }

  const newPath = store.resolveFolderPath(acct, parents);
  if (tryHandleUnchangedDriveFile(store, docId, fid, fobj, parents, newPath, stats, failedPulls, dirtyDocs)) {
    return;
  }

  try {
    await pullDriveFile(store, backend, acct, fid, {
      meta: fobj,
      track: store.trackedFileIds(acct).has(fid),
      commitReason: "Sync",
    });
    stats.pulled += 1;
    delete failedPulls[fid];
    delete dirtyDocs[fid];
  } catch (err) {
    if (err instanceof DirtyDocError) recordDirtyDrive(err, fid, dirtyDocs, stats);
    else recordFailedDrive(err, fid, fobj.name ?? "", failedPulls, stats);
  }
}

async function runIncrementalSync(
  store: DocStore,
  backend: GoogleBackend,
  acct: string,
  tokenKey: string,
  startToken: string,
  stats: DriveSyncStats,
  failedPulls: Record<string, QueuedFailure>,
  dirtyDocs: Record<string, QueuedDirty>,
): Promise<void> {
  let pageToken: string | undefined = startToken;
  let newStartToken = startToken;
  const folderChanges: DriveChange[] = [];
  const fileChanges: DriveChange[] = [];

  while (pageToken) {
    const res = await backend.listChanges(pageToken);
    for (const ch of res.changes ?? []) {
      stats.changes_seen += 1;
      if (ch.file?.mimeType === FOLDER_MIME) folderChanges.push(ch);
      else fileChanges.push(ch);
    }
    if (res.newStartPageToken) newStartToken = res.newStartPageToken;
    pageToken = res.nextPageToken;
  }

  for (const ch of folderChanges) {
    const fid = ch.fileId || ch.file?.id;
    if (!fid) continue;
    const fobj = ch.file ?? { id: fid };
    store.upsertFolder(acct, fid, fobj.name || fid, [...(fobj.parents ?? [])], Boolean(ch.removed || fobj.trashed));
    await refreshDescendantsAfterFolderChange(store, backend, acct, fid, stats, failedPulls, dirtyDocs);
  }

  const handledFids = new Set<string>();
  for (const ch of fileChanges) {
    const fid = ch.fileId || ch.file?.id;
    if (fid) handledFids.add(fid);
    await processDriveFileChange(store, backend, acct, ch, stats, failedPulls, dirtyDocs);
  }

  const queuedFids = [...new Set([...Object.keys(failedPulls), ...Object.keys(dirtyDocs)])]
    .filter((fid) => !handledFids.has(fid))
    .toSorted();
  for (const qfid of queuedFids) {
    await retryQueuedDriveFile(store, backend, acct, qfid, stats, failedPulls, dirtyDocs);
  }

  store.setSyncState(tokenKey, newStartToken);
  stats.start_page_token = newStartToken;
}

export async function syncGoogleAccount(
  store: DocStore,
  backend: GoogleBackend,
  account: string | null | undefined = "work",
  options: { bootstrap?: boolean; lockTimeoutMs?: number } = {},
): Promise<DriveSyncStats> {
  store.ensureInitialized();
  const acct = account || "default";
  const tokenKey = `drive_start_page_token:${acct}`;
  const failedKey = `failed_pulls:${acct}`;
  const dirtyKey = `dirty_docs:${acct}`;
  const callsBefore = backend.apiCalls;
  const t0 = performance.now();

  const stats: DriveSyncStats = {
    account: acct,
    mode: "incremental",
    changes_seen: 0,
    pulled: 0,
    moved: 0,
    removed: 0,
    skipped: 0,
    dirty_skipped: [],
    pending_retries: 0,
    errors: [],
    api_calls: 0,
    duration_ms: 0,
  };

  await store.withLock(
    async () => {
      const failedPulls = loadJsonState<QueuedFailure>(store, failedKey);
      const dirtyDocs = loadJsonState<QueuedDirty>(store, dirtyKey);
      const startToken = store.getSyncState(tokenKey);

      if (options.bootstrap || !startToken) {
        await runBootstrapSync(store, backend, acct, tokenKey, stats, failedPulls, dirtyDocs);
      } else {
        await runIncrementalSync(store, backend, acct, tokenKey, startToken, stats, failedPulls, dirtyDocs);
      }

      saveJsonState(store, failedKey, failedPulls);
      saveJsonState(store, dirtyKey, dirtyDocs);
      stats.pending_retries = Object.keys(failedPulls).length;
    },
    { timeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS },
  );

  stats.api_calls = backend.apiCalls - callsBefore;
  stats.duration_ms = Number((performance.now() - t0).toFixed(2));
  return stats;
}

function driveConfigured(rootHome: string, env: Record<string, string | undefined>): boolean {
  if (existsSync(join(resolveDocStoreRoot(rootHome, env), "config.json"))) return true;
  if (existsSync(join(rootHome, "google_token.json"))) return true;
  const gdir = join(rootHome, "google_tokens");
  if (existsSync(gdir)) {
    try {
      if (readdirSync(gdir).some((f) => f.endsWith(".json") && !f.endsWith(".client.json") && !f.endsWith(".pending.json"))) {
        return true;
      }
    } catch {
      // Ignore unreadable dir.
    }
  }
  return false;
}

export function driveProvider(
  rootHome: string,
  env: Record<string, string | undefined>,
  options: { account?: string; bootstrap?: boolean } = {},
): DocumentProvider<DriveSyncStats[]> {
  return {
    source: "gdrive",
    label: "Google Drive",
    configured: driveConfigured(rootHome, env),
    async sync(store, { warnings, errors }) {
      const accounts = options.account ? [options.account] : Object.keys(store.loadConfig().accounts);
      const results: DriveSyncStats[] = [];
      for (const acct of accounts) {
        try {
          const account = acct === "default" ? null : acct;
          const token = googleTokenPath(rootHome, account);
          if (!existsSync(token)) {
            warnings.push(`${acct}: missing token file at ${token}`);
            continue;
          }
          const res = await syncGoogleAccount(store, new RealGoogleBackend(rootHome, account), acct, options);
          results.push(res);
          if (res.dirty_skipped.length) warnings.push(`${acct}: ${res.dirty_skipped.length} dirty doc(s) skipped`);
          if (res.errors.length) errors.push(`${acct}: ${res.errors.length} file error(s), first=${res.errors[0]?.error.slice(0, 120)}`);
        } catch (err) {
          errors.push(`${acct}: ${errorMessage(err)}`);
        }
      }
      return results;
    },
  };
}
