import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { inflateRawSync } from "node:zlib";

export type SlideMeta = {
  index: number;
  title: string;
  notes: string;
};

export function renderPdfToPngs(pdfBytes: Uint8Array, dpi = 150): Uint8Array[] {
  if (!pdfBytes || pdfBytes.length === 0) return [];
  const gs = Bun.which("gs");
  if (!gs) throw new Error("Ghostscript (gs) is not installed");
  const dir = mkdtempSync(join(tmpdir(), "nako-slide-render-"));
  try {
    const pdfPath = join(dir, "deck.pdf");
    const outPattern = join(dir, "slide-%04d.png");
    writeFileSync(pdfPath, pdfBytes);
    const proc = Bun.spawnSync(
      [
        gs,
        "-q",
        "-dNOPAUSE",
        "-dBATCH",
        "-dSAFER",
        "-sDEVICE=png16m",
        `-r${dpi}`,
        "-dTextAlphaBits=4",
        "-dGraphicsAlphaBits=4",
        `-sOutputFile=${outPattern}`,
        pdfPath,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 180_000 },
    );
    if (proc.exitCode !== 0) {
      const err = Buffer.from(proc.stderr).toString("utf8").trim();
      throw new Error(`Ghostscript render failed (exit ${proc.exitCode}): ${err}`);
    }
    const files = readdirSync(dir)
      .filter((name) => /^slide-\d+\.png$/.test(name))
      .toSorted();
    if (files.length === 0) throw new Error("Ghostscript produced no slide images");
    return files.map((name) => new Uint8Array(readFileSync(join(dir, name))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function extractPdfPages(pdfBytes: Uint8Array): Array<[number, string]> {
  if (!pdfBytes || pdfBytes.length === 0) return [];

  const pdftotext = Bun.which("pdftotext");
  if (pdftotext) {
    const proc = Bun.spawnSync([pdftotext, "-", "-"], {
      stdin: pdfBytes,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    if (proc.exitCode === 0) {
      const text = Buffer.from(proc.stdout).toString("utf8");
      const pages: Array<[number, string]> = [];
      for (const [idx, page] of text.split("\f").entries()) {
        const trimmed = page.trim();
        if (trimmed) pages.push([idx + 1, trimmed]);
      }
      if (pages.length > 0) return pages;
    }
  }

  const gs = Bun.which("gs");
  if (gs) {
    const dir = mkdtempSync(join(tmpdir(), "nako-pdf-pages-"));
    try {
      const pdfPath = join(dir, "input.pdf");
      const outPattern = join(dir, "p%04d.txt");
      writeFileSync(pdfPath, pdfBytes);
      const proc = Bun.spawnSync(
        [gs, "-q", "-dNOPAUSE", "-dBATCH", "-sDEVICE=txtwrite", `-sOutputFile=${outPattern}`, pdfPath],
        { stdout: "pipe", stderr: "pipe", timeout: 60_000 },
      );
      if (proc.exitCode === 0) {
        const files = readdirSync(dir)
          .filter((name) => /^p\d+\.txt$/.test(name))
          .toSorted();
        const pages: Array<[number, string]> = [];
        for (const name of files) {
          const m = /^p(\d+)\.txt$/.exec(name);
          const pageNum = m ? Number(m[1]) : pages.length + 1;
          const txt = readFileSync(join(dir, name), "utf8").trim();
          if (txt) pages.push([pageNum, txt]);
        }
        if (pages.length > 0) return pages;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return [[1, PDF_TEXT_FALLBACK]];
}

const PDF_TEXT_FALLBACK = "(PDF text extraction unavailable or scanned image-only PDF)";

export function extractPdfSlides(pdfBytes: Uint8Array): { markdown: string; slidesMeta: SlideMeta[] } {
  if (!pdfBytes || pdfBytes.length === 0) return { markdown: "", slidesMeta: [] };
  const pages = extractPdfPages(pdfBytes);
  if (pages.length === 0) return { markdown: "", slidesMeta: [] };
  if (pages.length === 1 && pages[0]?.[1] === PDF_TEXT_FALLBACK) {
    return { markdown: `## Slide 1\n\n${PDF_TEXT_FALLBACK}\n`, slidesMeta: [] };
  }

  const slideBlocks: string[] = [];
  const slidesMeta: SlideMeta[] = [];
  for (const [pageNum, rawText] of pages) {
    const cleanedLines = rawText
      .replaceAll("\r\n", "\n")
      .replaceAll("\r", "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ""));
    while (cleanedLines.length > 0 && cleanedLines[0] === "") cleanedLines.shift();
    while (cleanedLines.length > 0 && cleanedLines.at(-1) === "") cleanedLines.pop();
    if (cleanedLines.length === 0) continue;

    const firstLine = cleanedLines[0]!;
    const useTitle = firstLine.length <= 140;
    const title = useTitle ? firstLine : "";
    const heading = title ? `## Slide ${pageNum}: ${title}` : `## Slide ${pageNum}`;
    const bodyLines = useTitle ? cleanedLines.slice(1) : cleanedLines;
    while (bodyLines.length > 0 && bodyLines[0] === "") bodyLines.shift();
    const body = bodyLines.join("\n").trim();

    slideBlocks.push(body ? `${heading}\n\n${body}` : heading);
    slidesMeta.push({ index: pageNum, title, notes: "" });
  }

  return {
    markdown: slideBlocks.length > 0 ? `${slideBlocks.join("\n\n---\n\n")}\n` : "",
    slidesMeta,
  };
}

// Minimal ZIP central-directory reader for PPTX extraction (supports stored=0 and deflate=8).
function readZipEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 22) return entries;

  const minEocd = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    if (dataStart + compSize > buf.length) continue;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      entries.set(name, new Uint8Array(compressed));
    } else if (method === 8) {
      try {
        entries.set(name, new Uint8Array(inflateRawSync(compressed)));
      } catch {
        // Ignore corrupt entry.
      }
    }
  }
  return entries;
}

type XmlNode = {
  tag: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
};

function decodeXmlEntities(s: string): string {
  return s.replaceAll(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    if (ent.startsWith("#x")) return String.fromCodePoint(Number.parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(Number.parseInt(ent.slice(1), 10));
    return `&${ent};`;
  });
}

function parseXml(xml: string): XmlNode | null {
  const root: XmlNode = { tag: "", local: "", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z0-9_.:-]+)\s*>|<([A-Za-z0-9_.:-]+)((?:\s+[A-Za-z0-9_.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;

  for (const match of xml.matchAll(tokenRe)) {
    const parent = stack.at(-1)!;
    if (match[1] !== undefined) {
      parent.text += match[1];
      continue;
    }
    if (match[2]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (match[3]) {
      const tag = match[3];
      const local = tag.includes(":") ? tag.slice(tag.indexOf(":") + 1) : tag;
      const attrs: Record<string, string> = {};
      for (const am of (match[4] ?? "").matchAll(/([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const key = am[1]!;
        const val = decodeXmlEntities(am[2] ?? am[3] ?? "");
        attrs[key] = val;
        if (key.includes(":")) attrs[key.slice(key.indexOf(":") + 1)] = val;
      }
      const node: XmlNode = { tag, local, attrs, children: [], text: "" };
      parent.children.push(node);
      if (match[5] !== "/") stack.push(node);
      continue;
    }
    if (match[6]) {
      parent.text += decodeXmlEntities(match[6]);
    }
  }
  return root.children[0] ?? null;
}

function findAll(node: XmlNode, local: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (n: XmlNode) => {
    for (const c of n.children) {
      if (c.local === local) out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

function findFirst(node: XmlNode, local: string): XmlNode | null {
  for (const c of node.children) {
    if (c.local === local) return c;
    const hit = findFirst(c, local);
    if (hit) return hit;
  }
  return null;
}

function childByPath(node: XmlNode, path: string[]): XmlNode | null {
  let cur: XmlNode | null = node;
  for (const seg of path) {
    cur = cur.children.find((c) => c.local === seg) ?? null;
    if (!cur) return null;
  }
  return cur;
}

function readEntryText(entries: Map<string, Uint8Array>, path: string): string | null {
  const bytes = entries.get(path);
  return bytes ? Buffer.from(bytes).toString("utf8") : null;
}

function pptxOrderedSlides(entries: Map<string, Uint8Array>): string[] {
  const ordered: string[] = [];
  const presXml = readEntryText(entries, "ppt/presentation.xml");
  const relsXml = readEntryText(entries, "ppt/_rels/presentation.xml.rels");
  if (presXml && relsXml) {
    const pres = parseXml(presXml);
    const rels = parseXml(relsXml);
    if (pres && rels) {
      const relMap = new Map<string, string>();
      for (const rel of findAll(rels, "Relationship")) {
        if (rel.attrs.Id && rel.attrs.Target) relMap.set(rel.attrs.Id, rel.attrs.Target);
      }
      for (const sld of findAll(pres, "sldId")) {
        const rid = sld.attrs["r:id"] ?? sld.attrs.id ?? "";
        const target = relMap.get(rid);
        if (!target) continue;
        const path = posix.normalize(target.startsWith("/") ? target.slice(1) : posix.join("ppt", target));
        if (entries.has(path)) ordered.push(path);
      }
    }
  }
  if (ordered.length > 0) return ordered;
  return [...entries.keys()]
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .toSorted((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
}

function pptxParagraphText(pEl: XmlNode): string {
  const parts: string[] = [];
  for (const child of pEl.children) {
    if (child.local === "r" || child.local === "fld") {
      const tEl = child.children.find((c) => c.local === "t");
      if (tEl?.text) parts.push(tEl.text);
    } else if (child.local === "br") {
      parts.push("\n");
    }
  }
  return parts.join("").trim();
}

function pptxShapeLines(sp: XmlNode): Array<[string, boolean]> {
  const lines: Array<[string, boolean]> = [];
  for (const pEl of findAll(sp, "p")) {
    const txt = pptxParagraphText(pEl);
    if (!txt) continue;
    const ppr = pEl.children.find((c) => c.local === "pPr");
    const hasBuNone = Boolean(ppr?.children.some((c) => c.local === "buNone"));
    const hasBullet =
      Boolean(ppr) &&
      !hasBuNone &&
      Boolean(ppr!.children.some((c) => c.local === "buChar" || c.local === "buAutoNum"));
    const rawLvl = ppr?.attrs.lvl ?? "0";
    const lvl = /^\d+$/.test(rawLvl) ? Number(rawLvl) : 0;
    if (hasBullet) {
      const single = txt
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
        .join(" ");
      lines.push([`${"  ".repeat(lvl)}- ${single}`, true]);
    } else {
      lines.push([txt, false]);
    }
  }
  return lines;
}

function pptxTableMarkdown(tbl: XmlNode): string {
  const rawRows: string[][] = [];
  for (const tr of tbl.children.filter((c) => c.local === "tr")) {
    const cells: string[] = [];
    for (const tc of tr.children.filter((c) => c.local === "tc")) {
      const paras = findAll(tc, "p")
        .map(pptxParagraphText)
        .filter(Boolean)
        .map((p) => p.replaceAll("\n", " "));
      cells.push(paras.join(" ").trim().replaceAll("|", "\\|"));
    }
    if (cells.some(Boolean)) rawRows.push(cells);
  }
  if (rawRows.length === 0) return "";
  const ncols = Math.max(...rawRows.map((r) => r.length));
  const padded = rawRows.map((r) => r.concat(Array<string>(ncols - r.length).fill("")));
  const lines = [`| ${padded[0]!.join(" | ")} |`, `| ${Array<string>(ncols).fill("---").join(" | ")} |`];
  for (const row of padded.slice(1)) lines.push(`| ${row.join(" | ")} |`);
  return lines.join("\n");
}

function pptxElemOffset(el: XmlNode): [number, number] {
  const paths = [
    ["spPr", "xfrm", "off"],
    ["xfrm", "off"],
    ["grpSpPr", "xfrm", "off"],
  ];
  for (const p of paths) {
    const off = childByPath(el, p);
    if (off) {
      const y = Number.parseInt(off.attrs.y ?? "0", 10);
      const x = Number.parseInt(off.attrs.x ?? "0", 10);
      return [Number.isFinite(y) ? y : 0, Number.isFinite(x) ? x : 0];
    }
  }
  return [0, 0];
}

type SlideItem =
  | { kind: "text"; y: number; x: number; phType: string; lines: Array<[string, boolean]> }
  | { kind: "table"; y: number; x: number; markdown: string };

function pptxCollectElements(container: XmlNode, dy = 0, dx = 0): SlideItem[] {
  const items: SlideItem[] = [];
  for (const child of container.children) {
    const [cy, cx] = pptxElemOffset(child);
    const y = dy + cy;
    const x = dx + cx;
    if (child.local === "grpSp") {
      items.push(...pptxCollectElements(child, y, x));
    } else if (child.local === "sp") {
      const ph = findFirst(child, "ph");
      const phType = ph?.attrs.type ?? "";
      if (phType === "sldNum") continue;
      const lines = pptxShapeLines(child);
      if (lines.length > 0) items.push({ kind: "text", y, x, phType, lines });
    } else if (child.local === "graphicFrame") {
      for (const tbl of findAll(child, "tbl")) {
        const mdTbl = pptxTableMarkdown(tbl);
        if (mdTbl) items.push({ kind: "table", y, x, markdown: mdTbl });
      }
    }
  }
  return items;
}

function pptxSlideNotes(entries: Map<string, Uint8Array>, slidePath: string): string {
  const relsPath = posix.join(posix.dirname(slidePath), "_rels", `${posix.basename(slidePath)}.rels`);
  const relsXml = readEntryText(entries, relsPath);
  if (!relsXml) return "";
  const srels = parseXml(relsXml);
  if (!srels) return "";
  const notesLines: string[] = [];
  for (const rel of findAll(srels, "Relationship")) {
    if (!(rel.attrs.Type ?? "").endsWith("/notesSlide")) continue;
    const target = rel.attrs.Target ?? "";
    if (!target) continue;
    const np = posix.normalize(target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(slidePath), target));
    const notesXml = readEntryText(entries, np);
    if (!notesXml) continue;
    const nroot = parseXml(notesXml);
    if (!nroot) continue;
    for (const sp of findAll(nroot, "sp")) {
      const ph = findFirst(sp, "ph");
      if (ph?.attrs.type === "sldNum") continue;
      for (const [line] of pptxShapeLines(sp)) notesLines.push(line);
    }
  }
  return notesLines.join("\n\n").trim();
}

function pickSlideTitle(items: SlideItem[]): { title: string; titleIdx: number } {
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind === "text" && (it.phType === "title" || it.phType === "ctrTitle")) {
      const firstLine = (it.lines[0]?.[0] ?? "").split("\n")[0]?.trim() ?? "";
      if (firstLine) return { title: firstLine, titleIdx: i };
    }
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind === "text" && !it.lines[0]?.[1]) {
      const firstLine = (it.lines[0]?.[0] ?? "").split("\n")[0]?.trim() ?? "";
      if (firstLine && firstLine.length <= 140) return { title: firstLine, titleIdx: i };
    }
  }
  return { title: "", titleIdx: -1 };
}

function formatTextSlideItem(linesIn: Array<[string, boolean]>, stripTitleLine: boolean): string {
  let lines = [...linesIn];
  if (stripTitleLine && lines.length > 0) {
    const [firstText, firstIsBullet] = lines[0]!;
    const rest = firstText.split("\n").slice(1).join("\n").trim();
    if (rest) lines[0] = [rest, firstIsBullet];
    else lines = lines.slice(1);
  }
  if (lines.length === 0) return "";
  const chunksOut: string[] = [];
  let bulletBuf: string[] = [];
  for (const [textLine, isBullet] of lines) {
    if (isBullet) {
      bulletBuf.push(textLine);
    } else {
      if (bulletBuf.length > 0) {
        chunksOut.push(bulletBuf.join("\n"));
        bulletBuf = [];
      }
      chunksOut.push(textLine);
    }
  }
  if (bulletBuf.length > 0) chunksOut.push(bulletBuf.join("\n"));
  return chunksOut.join("\n\n");
}

function renderSlideEntry(
  entries: Map<string, Uint8Array>,
  slidePath: string,
  slideNum: number,
): { markdown: string; meta: SlideMeta } | null {
  const xml = readEntryText(entries, slidePath);
  if (!xml) return null;
  const root = parseXml(xml);
  if (!root) return null;
  const spTree = findFirst(root, "spTree");
  const items = spTree ? pptxCollectElements(spTree) : [];
  items.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));

  const { title, titleIdx } = pickSlideTitle(items);
  const heading = title ? `## Slide ${slideNum}: ${title}` : `## Slide ${slideNum}`;
  const bodyParts: string[] = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.kind === "table") {
      bodyParts.push(it.markdown);
      continue;
    }
    const formatted = formatTextSlideItem(it.lines, i === titleIdx);
    if (formatted) bodyParts.push(formatted);
  }

  const notes = pptxSlideNotes(entries, slidePath);
  if (notes) bodyParts.push(`*Speaker notes:*\n\n${notes}`);
  return {
    markdown: bodyParts.length === 0 ? heading : `${heading}\n\n${bodyParts.join("\n\n")}`,
    meta: { index: slideNum, title, notes },
  };
}

export function extractPptxSlides(pptxBytes: Uint8Array): { markdown: string; slidesMeta: SlideMeta[] } {
  if (!pptxBytes || pptxBytes.length === 0) return { markdown: "", slidesMeta: [] };
  const entries = readZipEntries(pptxBytes);
  if (entries.size === 0) return { markdown: "", slidesMeta: [] };

  const slideBlocks: string[] = [];
  const slidesMeta: SlideMeta[] = [];
  const slidePaths = pptxOrderedSlides(entries);
  for (let idx = 0; idx < slidePaths.length; idx++) {
    const rendered = renderSlideEntry(entries, slidePaths[idx]!, idx + 1);
    if (rendered) {
      slideBlocks.push(rendered.markdown);
      slidesMeta.push(rendered.meta);
    }
  }

  return {
    markdown: slideBlocks.length > 0 ? `${slideBlocks.join("\n\n---\n\n")}\n` : "",
    slidesMeta,
  };
}

export function extractPptxMarkdown(pptxBytes: Uint8Array): string {
  return extractPptxSlides(pptxBytes).markdown;
}
