import { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";
import { expandPath, run, which } from "./shared.ts";

const READ_CHAR_BUDGET = 100_000;
const MAX_LINE_CHARS = 2_000;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff"]);

/** Track reads and modification times per session so write_file can reject unseen or changed files. */
export class ReadTracker {
  readonly #seen = new Map<string, Map<string, number>>();

  mark(sessionId: string, path: string): void {
    let files = this.#seen.get(sessionId);
    if (!files) {
      files = new Map();
      this.#seen.set(sessionId, files);
    }
    files.set(path, statSync(path).mtimeMs);
  }

  /** Why the session may not overwrite `path`, or null when it may. */
  refusal(sessionId: string, path: string): string | null {
    if (!existsSync(path)) return null;
    const seen = this.#seen.get(sessionId)?.get(path);
    if (seen === undefined) return `${path} exists and has not been read in this session. read_file it first, then write.`;
    if (statSync(path).mtimeMs !== seen) return `${path} changed on disk since it was last read. read_file it again, then write.`;
    return null;
  }
}

function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function suggestions(path: string): string[] {
  const dir = dirname(path);
  if (!existsSync(dir)) return [];
  const want = basename(path).toLowerCase();
  const stem = want.replace(/\.[^.]+$/, "");
  return readdirSync(dir)
    .filter((f) => {
      const l = f.toLowerCase();
      return l.includes(stem) || stem.includes(l.replace(/\.[^.]+$/, ""));
    })
    .slice(0, 5)
    .map((f) => `${dir}/${f}`);
}

function describeSqlite(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const objects = db
      .query<{ type: string; name: string; sql: string | null }, []>(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all();
    const out: string[] = [`SQLite database ${path}`, ""];
    for (const obj of objects) {
      out.push(`${obj.sql ?? `${obj.type} ${obj.name}`};`);
      if (obj.type !== "table") continue;
      const quoted = `"${obj.name.replaceAll('"', '""')}"`;
      try {
        const count = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${quoted}`).get()?.n ?? 0;
        out.push(`-- ${count} rows`);
        for (const row of db.query(`SELECT * FROM ${quoted} LIMIT 5`).all()) {
          out.push(`-- ${JSON.stringify(row, (_k, v: unknown) => (v instanceof Uint8Array ? `<blob ${v.length} bytes>` : v))}`);
        }
      } catch (err) {
        out.push(`-- unreadable: ${(err as Error).message}`);
      }
      out.push("");
    }
    return out.join("\n");
  } finally {
    db.close();
  }
}

async function extractText(path: string): Promise<{ text: string } | { error: string }> {
  const head = readHead(path, 16);
  if (head.subarray(0, 16).toString("latin1") === "SQLite format 3\0") return { text: describeSqlite(path) };
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") {
    if (!which("pdftotext")) return { error: "This is a PDF and pdftotext (poppler-utils) is not installed." };
    const res = await run(["pdftotext", "-layout", path, "-"], { timeoutMs: 60_000 });
    if (res.exitCode !== 0) return { error: `pdftotext failed: ${res.stderr.trim()}` };
    return { text: res.stdout };
  }
  if (IMAGE_EXTS.has(extname(path).toLowerCase())) {
    return { error: "This is an image. Use vision_analyze to look at it." };
  }
  const buf = readFileSync(path);
  if (buf.subarray(0, 8000).includes(0)) return { error: `${path} is a binary file (${buf.length} bytes).` };
  return { text: buf.toString("utf8") };
}

export type ReadResult = {
  content: string;
  total_lines: number;
  next_offset?: number;
  truncated: boolean;
};

function numberLines(text: string, offset: number, limit: number): ReadResult {
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const out: string[] = [];
  let used = 0;
  let next: number | undefined;
  const end = Math.min(lines.length, offset - 1 + limit);
  for (let i = offset - 1; i < end; i++) {
    let line = lines[i] ?? "";
    if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]`;
    const rendered = `${i + 1}|${line}`;
    if (used + rendered.length + 1 > READ_CHAR_BUDGET && out.length > 0) {
      next = i + 1;
      break;
    }
    out.push(rendered);
    used += rendered.length + 1;
  }
  if (next === undefined && end < lines.length) next = end + 1;
  return {
    content: out.join("\n"),
    total_lines: lines.length,
    ...(next !== undefined ? { next_offset: next } : {}),
    truncated: next !== undefined,
  };
}

// ---------- patch matching + unified diff ----------

function normalizeWs(line: string): string {
  return line.trim().replaceAll(/\s+/g, " ");
}

/** Finds `needle` in `text` line-by-line ignoring whitespace differences. Returns char spans. */
function fuzzyFind(text: string, needle: string): Array<[number, number]> {
  const lines = text.split("\n");
  const want = needle.replace(/\n$/, "").split("\n").map(normalizeWs);
  while (want.length > 1 && want.at(-1) === "") want.pop();
  if (want.every((l) => l === "")) return [];
  const starts: number[] = [];
  let pos = 0;
  for (const line of lines) {
    starts.push(pos);
    pos += line.length + 1;
  }
  const spans: Array<[number, number]> = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) {
      if (normalizeWs(lines[i + j]!) !== want[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const last = i + want.length - 1;
      spans.push([starts[i]!, starts[last]! + lines[last]!.length]);
      i = last;
    }
  }
  return spans;
}

type DiffOp = { kind: " " | "-" | "+"; line: string };

function diffLines(a: string[], b: string[]): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return [
    ...a.slice(0, pre).map((line): DiffOp => ({ kind: " ", line })),
    ...diffMiddle(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)),
    ...a.slice(a.length - suf).map((line): DiffOp => ({ kind: " ", line })),
  ];
}

/** LCS line diff of the changed middle; falls back to delete-all/insert-all when it would be too big. */
function diffMiddle(am: string[], bm: string[]): DiffOp[] {
  const mid: DiffOp[] = [];
  if (am.length * bm.length <= 4_000_000) {
    const n = am.length;
    const m = bm.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] = am[i] === bm[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        mid.push({ kind: " ", line: am[i]! });
        i++;
        j++;
      } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
        mid.push({ kind: "-", line: am[i++]! });
      } else {
        mid.push({ kind: "+", line: bm[j++]! });
      }
    }
  } else {
    for (const line of am) mid.push({ kind: "-", line });
    for (const line of bm) mid.push({ kind: "+", line });
  }
  return mid;
}

export function unifiedDiff(path: string, before: string, after: string, context = 3): string {
  const ops = diffLines(before.split("\n"), after.split("\n"));
  const changed = ops.map((op, i) => (op.kind === " " ? -1 : i)).filter((i) => i >= 0);
  if (changed.length === 0) return "";
  const name = path.replace(/^\/+/, "");
  const out = [`--- a/${name}`, `+++ b/${name}`];
  let idx = 0;
  while (idx < changed.length) {
    const start = Math.max(0, changed[idx]! - context);
    let end = Math.min(ops.length, changed[idx]! + context + 1);
    while (idx + 1 < changed.length && changed[idx + 1]! - context <= end) {
      idx++;
      end = Math.min(ops.length, changed[idx]! + context + 1);
    }
    idx++;
    let aLine = 1;
    let bLine = 1;
    for (let k = 0; k < start; k++) {
      if (ops[k]!.kind !== "+") aLine++;
      if (ops[k]!.kind !== "-") bLine++;
    }
    const hunk = ops.slice(start, end);
    const aCount = hunk.filter((o) => o.kind !== "+").length;
    const bCount = hunk.filter((o) => o.kind !== "-").length;
    out.push(`@@ -${aLine},${aCount} +${bLine},${bCount} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.line}`);
  }
  return out.join("\n");
}

// ---------- tools ----------

export function createFileTools(deps: { tracker?: ReadTracker } = {}): RegisteredTool[] {
  const tracker = deps.tracker ?? new ReadTracker();

  const readFile = defineTool({
    name: "read_file",
    description:
      "Read a text file with line numbers ('LINE|CONTENT') and pagination. Reads over ~100K chars stop on a line boundary and return next_offset. SQLite files return schema, row counts and first rows; PDFs return their text layer.",
    parameters: z.object({
      path: z.string().min(1),
      offset: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(2000).default(2000),
    }),
    execute: async ({ path, offset, limit }, ctx) => {
      const abs = expandPath(path, ctx.cwd);
      if (!existsSync(abs)) {
        const similar = suggestions(abs);
        return { error: `File not found: ${abs}`, ...(similar.length ? { similar } : {}) };
      }
      if (statSync(abs).isDirectory()) return { error: `${abs} is a directory. Use search_files to list it.` };
      const extracted = await extractText(abs);
      if ("error" in extracted) return { error: extracted.error, path: abs };
      tracker.mark(ctx.sessionId, abs);
      return { path: abs, ...numberLines(extracted.text, offset, limit) };
    },
  });

  const writeFile = defineTool({
    name: "write_file",
    description:
      "Write a file, replacing its contents and creating parent directories. An existing file must be read with read_file in this session first, and must not have changed since.",
    parameters: z.object({ path: z.string().min(1), content: z.string() }),
    execute: async ({ path, content }, ctx) => {
      const abs = expandPath(path, ctx.cwd);
      const refusal = tracker.refusal(ctx.sessionId, abs);
      if (refusal) return { error: refusal };
      const dir = dirname(abs);
      const created = !existsSync(dir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(abs, content, "utf8");
      tracker.mark(ctx.sessionId, abs);
      return { path: abs, bytes_written: Buffer.byteLength(content), dirs_created: created };
    },
  });

  const patch = defineTool({
    name: "patch",
    description:
      "Find-and-replace in a file. Tries an exact match first, then a whitespace-tolerant line match. old_string must be unique unless replace_all. Returns a unified diff.",
    parameters: z.object({
      path: z.string().min(1),
      old_string: z.string().min(1),
      new_string: z.string(),
      replace_all: z.boolean().default(false),
    }),
    execute: async ({ path, old_string, new_string, replace_all }, ctx) => {
      if (old_string === new_string) return { error: "new_string must differ from old_string" };
      const abs = expandPath(path, ctx.cwd);
      if (!existsSync(abs)) return { error: `File not found: ${abs}` };
      const before = readFileSync(abs, "utf8");
      let spans: Array<[number, number]> = [];
      for (let at = before.indexOf(old_string); at !== -1; at = before.indexOf(old_string, at + old_string.length)) {
        spans.push([at, at + old_string.length]);
      }
      let strategy = "exact";
      if (spans.length === 0) {
        spans = fuzzyFind(before, old_string);
        strategy = "whitespace-tolerant";
      }
      if (spans.length === 0) return { error: `old_string not found in ${abs}` };
      if (spans.length > 1 && !replace_all) {
        return { error: `old_string matches ${spans.length} places in ${abs}; add context to make it unique or pass replace_all` };
      }
      let after = before;
      for (const [s, e] of spans.toReversed()) {
        const replacement = strategy === "exact" ? new_string : new_string.replace(/\n$/, "");
        after = after.slice(0, s) + replacement + after.slice(e);
      }
      writeFileSync(abs, after, "utf8");
      tracker.mark(ctx.sessionId, abs);
      return { path: abs, replacements: spans.length, strategy, diff: unifiedDiff(abs, before, after) };
    },
  });

  const searchFiles = defineTool({
    name: "search_files",
    description:
      "Search file contents (regex) or find files by name (glob). Ripgrep-backed; respects .gitignore.",
    parameters: z.object({
      pattern: z.string().min(1),
      target: z.enum(["content", "files"]).default("content"),
      path: z.string().default("."),
      file_glob: z.string().optional(),
      output_mode: z.enum(["content", "files_only", "count"]).default("content"),
      context: z.number().int().min(0).max(20).default(0),
      limit: z.number().int().min(1).max(1000).default(50),
      offset: z.number().int().min(0).default(0),
    }),
    execute: async (args, ctx) => {
      const root = expandPath(args.path, ctx.cwd);
      if (!existsSync(root)) return { error: `Path not found: ${root}` };
      const argv = which("rg") ? ripgrepArgv(args, root) : grepArgv(args, root);
      const res = await run(argv, { cwd: ctx.cwd, timeoutMs: 60_000 });
      if (res.exitCode > 1) return { error: res.stderr.trim() || `${argv[0]} exited ${res.exitCode}` };
      const lines = res.stdout.split("\n").filter(Boolean);
      if (args.target === "files") lines.sort();
      const page: string[] = [];
      let size = 0;
      for (let i = args.offset; i < Math.min(lines.length, args.offset + args.limit); i++) {
        let match = lines[i]!;
        if (args.target === "content" && args.output_mode === "content" && match.length > MAX_LINE_CHARS) {
          match = match.slice(0, MAX_LINE_CHARS) + "… [line truncated]";
        }
        if (page.length && size + match.length > READ_CHAR_BUDGET) break;
        page.push(match);
        size += match.length + 1;
      }
      const next = args.offset + page.length;
      return {
        matches: page,
        total: lines.length,
        ...(next < lines.length ? { next_offset: next } : {}),
      };
    },
  });

  return [readFile, writeFile, patch, searchFiles];
}

type SearchArgs = { pattern: string; target: "content" | "files"; file_glob?: string; output_mode: "content" | "files_only" | "count"; context: number };

function ripgrepArgv(args: SearchArgs, root: string): string[] {
  const argv = ["rg", "--color", "never"];
  if (args.target === "files") return [...argv, "--files", "--glob", args.pattern, root];
  if (args.output_mode === "files_only") argv.push("--files-with-matches");
  else if (args.output_mode === "count") argv.push("--count");
  else {
    argv.push("--line-number", "--no-heading", "--with-filename");
    if (args.context > 0) argv.push("--context", String(args.context));
  }
  if (args.file_glob) argv.push("--glob", args.file_glob);
  return [...argv, "--regexp", args.pattern, root];
}

/** Fallback when ripgrep is missing: grep -r / find, skipping .git and node_modules. */
function grepArgv(args: SearchArgs, root: string): string[] {
  if (args.target === "files") {
    return ["find", root, "(", "-name", ".git", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", "f", "-name", args.pattern, "-print"];
  }
  const argv = ["grep", "-r", "-E", "-I", "--exclude-dir=.git", "--exclude-dir=node_modules"];
  if (args.output_mode === "files_only") argv.push("-l");
  else if (args.output_mode === "count") argv.push("-c");
  else {
    argv.push("-n", "-H");
    if (args.context > 0) argv.push("-C", String(args.context));
  }
  if (args.file_glob) argv.push(`--include=${args.file_glob}`);
  return [...argv, "-e", args.pattern, root];
}
