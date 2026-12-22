/** Live thread status, summaries, PR links, and preview artifacts for grouped chats (SQLite + Postgres). */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PortalState } from "../../../agent/src/state.ts";
import { withoutSignOffForOverview } from "../../../agent/src/transcript/signoff.ts";
import { CRON_DELIVERY, FROM_THREAD } from "../../../agent/src/transcript/transcript.ts";
import { isRecord, squash, trimLines } from "../errors.ts";
import type { StateDbPool } from "../state-db.ts";

const WORKING = "working", NEEDS_YOU = "needs you", INBOX = "inbox";

export const SILENT_AFTER = 10 * 60;
export const DROPPED_AFTER = 5 * 60;
export const DROPPED_UNTIL = 2 * 86400;
export const TOOL_STALL_AFTER = 30 * 60;
export const SCAN_LIMIT = 4000;
const TAIL_ROWS = 12, TAIL_CHARS = 4000, SNIPPET_CHARS = 160, PROSE_CHARS = 600;
const KEEP_PATHS = 8, KEEP_BRANCHES = 8, KEEP_PREVIEWS = 8, SHOWN_PRS = 4, SHOWN_PREVIEWS = 3, HOME_DEPTH = 8;

export const STATUS_NEEDS_YOU = "needs_you", STATUS_WORKING = "working", STATUS_WAITING = "waiting", STATUS_IDLE = "idle", STATUS_DONE = "done";
export const VALID_TASK_STATES = [STATUS_NEEDS_YOU, STATUS_WORKING, STATUS_WAITING, STATUS_IDLE, STATUS_DONE];
export const STATUS_ORDER: Record<string, number> = { [STATUS_NEEDS_YOU]: 0, [STATUS_WORKING]: 1, [STATUS_WAITING]: 2, [STATUS_IDLE]: 3, [STATUS_DONE]: 4 };
const UNKNOWN_STATUS = 9;

const PATH_ARG = `((?:"[^"]+")|(?:'[^']+')|[^\\s;&|]+)`;

export const PULL = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
export const URL_RE = /https?:\/\/[^\s<>()[\]{}"'`|]+/g;
const REVIEW_TITLE = /(?:^|[\s·:|/-])review\b/i;
const CI_WAIT = /gh\s+(?:pr\s+checks|run\s+(?:watch|view|list))|wait[-_]for[-_]ci|checks?\s+--watch|until\s+[^\n]*\bgh\b|sleep\s+\d{2,}/i;
const CI_PROSE = /\b(?:waiting (?:on|for) (?:ci|checks|the checks|the build|review)|ci is (?:running|pending)|once ci|checks are (?:running|pending)|when ci (?:is )?(?:green|finishes|passes)|watching ci)\b/i;
const MEDIA_LINE = /^\s*MEDIA:[^\n]+$/gm;
const MARKUP = /\*\*|__|`+|^#+\s*/gm;
const CD_PREFIX = new RegExp(`^\\s*cd\\s+${PATH_ARG}`);
const GIT_C = new RegExp(`\\bgit\\s+-C\\s+${PATH_ARG}`, "g");
const WORKTREE_ADD = /\bgit(?:\s+-C\s+\S+)?\s+worktree\s+add\s+(?:(?:-b|-B)\s+(\S+)\s+)?(?:--?\S+\s+)*(\S+)/g;
const NEW_BRANCH = /\bgit\s+(?:checkout\s+-[bB]|switch\s+-[cC])\s+(\S+)/g;
const PUSH_BRANCH = /\bgit\s+push\s+(?:-u|--set-upstream)\s+\S+\s+(?:HEAD:)?([\w./-]+)/g;
const KEY_SEGMENT = /^[A-Za-z0-9_-]{24,}$/;

const asStr = (value: unknown) => (typeof value === "string" ? value : "");
const rstrip = (s: string, chars: string) => {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
};
const unquote = (path: string) =>
  path.length > 1 && (path[0] === '"' || path[0] === "'") && path.at(-1) === path[0] ? path.slice(1, -1) : path;

function tryJson(value: unknown): unknown {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function mapLookup(source: unknown, key: unknown): unknown {
  if (source instanceof Map) return source.get(key);
  if (isRecord(source) && typeof key === "string") return source[key];
  return undefined;
}

const statOf = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return null;
  }
};

function readTextSafe(path: string): string | null {
  try {
    return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
  } catch {
    return null;
  }
}

export function previewHostsFor(origin: string): string[] {
  try {
    const labels = new URL(origin).hostname.toLowerCase().split(".");
    return labels.length >= 3 ? [labels.slice(1).join(".")] : [];
  } catch {
    return [];
  }
}

export type PullRequest = { key: string; repo: string; number: number; url: string };
export function pullRequests(value: unknown): PullRequest[] {
  const seen = new Map<string, PullRequest>();
  for (const [, owner, repo, num] of asStr(value).matchAll(PULL)) {
    const key = `${owner}/${repo}#${num}`;
    if (!seen.has(key)) seen.set(key, { key, repo: `${owner}/${repo}`, number: Number(num), url: `https://github.com/${owner}/${repo}/pull/${num}` });
  }
  return [...seen.values()];
}

export type Preview = { url: string; label: string };
export function previewLinks(value: unknown, hosts: readonly string[], exclude: readonly string[] = []): Preview[] {
  const found = new Map<string, Preview>();
  const excluded = new Set(exclude);
  for (const [raw] of asStr(value).matchAll(URL_RE)) {
    const url = rstrip(raw, ".,;:!?*_");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? Number(parsed.port) : null;
    if (!host || host.endsWith("github.com") || excluded.has(host)) continue;
    const loopback = host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
    if (!loopback && !hosts.some((h) => host.endsWith(`.${h}`))) continue;
    if (loopback && !port && !host.endsWith(".localhost")) continue;
    if (parsed.pathname.split("/").some((seg) => KEY_SEGMENT.test(seg))) continue;
    const label = port ? `${host}:${port}` : host;
    found.delete(label);
    found.set(label, { url, label });
  }
  return [...found.values()];
}

export function toolPlaces(toolCalls: unknown): [string[], string[]] {
  const calls = typeof toolCalls === "string" ? tryJson(toolCalls) : toolCalls;
  const paths: string[] = [], branches: string[] = [];
  for (const call of Array.isArray(calls) ? calls : []) {
    if (!isRecord(call)) continue;
    const fun = isRecord(call.function) ? call.function : {};
    const args = typeof fun.arguments === "string" ? tryJson(fun.arguments) : fun.arguments;
    if (!isRecord(args)) continue;
    for (const key of ["workdir", "cwd"]) {
      const v = args[key];
      if (typeof v === "string" && v.startsWith("/")) paths.push(v);
    }
    const command = typeof args.command === "string" ? args.command : "";
    if (!command) continue;
    const cd = CD_PREFIX.exec(command);
    if (cd) paths.push(unquote(cd[1]!));
    for (const m of command.matchAll(GIT_C)) paths.push(unquote(m[1]!));
    for (const [, branch, where] of command.matchAll(WORKTREE_ADD)) {
      paths.push(unquote(where!));
      if (branch) branches.push(branch);
    }
    for (const m of command.matchAll(NEW_BRANCH)) branches.push(m[1]!);
    for (const m of command.matchAll(PUSH_BRANCH)) branches.push(m[1]!);
  }
  return [paths.filter((p) => p.startsWith("/")), branches];
}

export function checkoutBranch(path: string, home: string = process.env.HOME ?? ""): string | null {
  let here = path;
  for (let i = 0; i < HOME_DEPTH; i++) {
    if (here === home) return null;
    const dot = join(here, ".git");
    const st = statOf(dot);
    let head: string | null = null;
    if (st?.isFile()) {
      const line = readTextSafe(dot)?.trim() ?? "";
      const gitdir = line.startsWith("gitdir:") ? line.slice(line.indexOf(":") + 1).trim() : null;
      head = join(gitdir && gitdir.startsWith("/") ? gitdir : join(here, gitdir ?? ""), "HEAD");
    } else if (st?.isDirectory()) {
      head = join(dot, "HEAD");
    }
    if (head !== null) {
      const ref = readTextSafe(head)?.trim() ?? "";
      return ref.startsWith("ref: refs/heads/") ? ref.slice("ref: refs/heads/".length) : null;
    }
    const up = dirname(here);
    if (up === here) return null;
    here = up;
  }
  return null;
}

export function cleanSnippet(value: unknown, limit: number = SNIPPET_CHARS): string {
  const raw = asStr(value);
  if (!raw) return "";
  const body = withoutSignOffForOverview(raw).replace(MEDIA_LINE, "").replace(FROM_THREAD, "").replace(URL_RE, "").replace(MARKUP, "");
  const lines = trimLines(body).map(squash).filter(Boolean);
  if (!lines.length) return "";
  const joined = lines.join(" ");
  const chars = Array.from(joined);
  if (chars.length <= limit) return joined;
  const head = chars.slice(0, limit - 1).join("");
  const space = head.lastIndexOf(" ");
  const cut = space < 0 ? head : head.slice(0, space);
  return `${cut || head}…`;
}

export type Classify = {
  archived: unknown; busy: unknown; queued: unknown; paused: unknown; activity_at: unknown; now: number;
  last_role: unknown; last_at: unknown; last_text: unknown; open_tool: [string, number] | null;
  hub_status?: unknown; has_request?: unknown; explicit_state?: unknown;
};

export function stickyExplicitState(explicit: unknown): string | null {
  return typeof explicit === "string" && explicit !== STATUS_WORKING && VALID_TASK_STATES.includes(explicit)
    ? explicit
    : null;
}

export function fallbackThreadStatus({
  hasRequest = false,
  running = false,
  hubStatus,
  explicitState = null,
  archived = false,
}: {
  hasRequest?: boolean;
  running?: boolean;
  hubStatus?: unknown;
  explicitState?: unknown;
  archived?: boolean;
}): string {
  if (hasRequest || hubStatus === NEEDS_YOU) return STATUS_NEEDS_YOU;
  if (running || hubStatus === WORKING) return STATUS_WORKING;
  const explicit = stickyExplicitState(explicitState);
  if (explicit) return explicit;
  return archived ? STATUS_DONE : STATUS_IDLE;
}

export function classifyThread(k: Classify): [string, string] {
  if (k.has_request) return [STATUS_NEEDS_YOU, "Needs approval"];
  if (k.paused) return [STATUS_NEEDS_YOU, "Paused after restart"];
  if (k.busy || k.hub_status === WORKING) {
    if (k.open_tool && CI_WAIT.test(k.open_tool[0])) return [STATUS_WAITING, "Waiting on CI"];
    if (k.open_tool && k.now - k.open_tool[1] > TOOL_STALL_AFTER) return [STATUS_NEEDS_YOU, "Tool stalled"];
    if (typeof k.activity_at === "number" && k.activity_at && k.now - k.activity_at > SILENT_AFTER && k.hub_status !== WORKING) {
      return [STATUS_NEEDS_YOU, "No progress"];
    }
    return [STATUS_WORKING, ""];
  }
  if (k.queued) return [STATUS_WORKING, "Queued"];
  const explicit = stickyExplicitState(k.explicit_state);
  if (explicit) return [explicit, ""];
  if (k.archived) return [STATUS_DONE, "Archived"];
  if (k.last_role === "user" && typeof k.last_at === "number" && k.last_at) {
    const age = k.now - k.last_at;
    if (DROPPED_AFTER < age && age < DROPPED_UNTIL) return [STATUS_NEEDS_YOU, "No reply"];
  }
  if (k.last_role === "assistant") {
    const reply = withoutSignOffForOverview(asStr(k.last_text)).trim();
    if (CI_PROSE.test(reply.slice(-PROSE_CHARS))) return [STATUS_WAITING, "Waiting on CI"];
    if (rstrip(reply, "`*_ )\n").endsWith("?")) return [STATUS_NEEDS_YOU, "Asked you"];
  }
  if (k.hub_status === NEEDS_YOU) return [STATUS_NEEDS_YOU, "Needs input"];
  return [STATUS_IDLE, ""];
}

export function isBackgroundThread(k: { archived: unknown; title: unknown; parent: unknown; chat_id: unknown }): boolean {
  if (k.archived) return true;
  if (k.chat_id === INBOX) return true;
  return k.parent !== null && k.parent !== undefined && REVIEW_TITLE.test(asStr(k.title));
}

type Tail = [unknown, unknown, unknown, unknown, unknown];
export type TailInfo = [unknown, unknown, string, string, [string, number] | null];

export function tailInfo(tail: Tail[]): TailInfo {
  const results = new Set<unknown>();
  for (const row of tail) if (row[0] === "tool" && row[3]) results.add(row[3]);
  let openTool: [string, number] | null = null;
  for (const [role, , toolCalls, , at] of tail) {
    if (role === "assistant" && toolCalls) {
      const calls = tryJson(toolCalls);
      for (const call of Array.isArray(calls) ? calls : []) {
        if (!isRecord(call)) continue;
        if (results.has(call.id) || results.has(call.call_id)) continue;
        const fun = isRecord(call.function) ? call.function : {};
        const args = typeof fun.arguments === "string" ? tryJson(fun.arguments) : fun.arguments;
        const command = isRecord(args) && typeof args.command === "string" ? args.command : null;
        const name = typeof fun.name === "string" ? fun.name : "";
        openTool = [command ?? name, typeof at === "number" ? at : 0];
      }
      break;
    }
    if (role === "user" || role === "assistant") break;
  }

  let lastRole: unknown = null, lastAt: unknown = null, lastText = "", lastAssistant = "";
  for (const [role, content, toolCalls, , at] of tail) {
    if (role === "assistant" && typeof content === "string" && content && !lastAssistant) lastAssistant = content;
    if (lastRole !== null) {
      if (lastAssistant) break;
      continue;
    }
    if (role === "assistant" && !content && toolCalls) continue;
    if (role === "user" && CRON_DELIVERY.test(asStr(content))) {
      [lastRole, lastAt, lastText] = ["assistant", at, ""];
      continue;
    }
    if (role === "user" || role === "assistant") [lastRole, lastAt, lastText] = [role, at, asStr(content)];
  }
  return [lastRole, lastAt, lastText, lastAssistant, openTool];
}

type Pr = PullRequest & { at: number };
class Scan {
  lastId = 0;
  prs = new Map<string, Pr>();
  previews = new Map<string, Preview>();
  paths: string[] = [];
  branches: string[] = [];
  parent: { id: string; title: string } | null = null;
  firstUser: unknown = null;
}

export type Thread = Record<string, unknown>;
export type InspectOptions = { statusOnly?: boolean; hub_status?: unknown; request_sessions?: unknown[] | null; thread_meta?: unknown };

export class GroupInspector {
  readonly previewHosts: string[];
  readonly ownHosts: string[];
  private lastTarget: string | null = null;
  private scans = new Map<string, Scan>();
  private readonly clock: () => number;

  constructor(
    private readonly stateDb: StateDbPool,
    { previewHosts = [], ownHosts = [], clock = () => Date.now() / 1000 }: { previewHosts?: string[]; ownHosts?: string[]; clock?: () => number } = {},
  ) {
    this.previewHosts = previewHosts.filter(Boolean).map((h) => h.toLowerCase().replace(/^\.+/, ""));
    this.ownHosts = ownHosts.filter(Boolean).map((h) => h.toLowerCase());
    this.clock = clock;
  }

  reset() {
    this.scans.clear();
    this.lastTarget = null;
  }

  get available(): boolean {
    return true;
  }

  private async scanMessages(portalState: PortalState, sid: string): Promise<Scan> {
    let scan = this.scans.get(sid);
    if (!scan) this.scans.set(sid, (scan = new Scan()));
    const found = await portalState.scanSessionMessages(sid, scan.lastId, SCAN_LIMIT);
    for (const row of found) {
      const rowId = Number(row.id);
      scan.lastId = rowId;
      const body = asStr(row.content);
      if (row.role === "user" && scan.firstUser === null) {
        scan.firstUser = rowId;
        const match = FROM_THREAD.exec(body);
        if (match) scan.parent = { id: match[2]!, title: match[1]! };
      }
      const at = Number(row.timestamp ?? 0);
      for (const pr of pullRequests(body)) scan.prs.set(pr.key, { ...pr, at });
      for (const link of previewLinks(body, this.previewHosts, this.ownHosts)) {
        scan.previews.delete(link.label);
        scan.previews.set(link.label, link);
      }
      if (row.role === "assistant" && row.tool_calls) {
        const [paths, branches] = toolPlaces(row.tool_calls);
        for (const path of paths) {
          const i = scan.paths.indexOf(path);
          if (i >= 0) scan.paths.splice(i, 1);
          scan.paths.push(path);
        }
        scan.paths = scan.paths.slice(-KEEP_PATHS);
        scan.branches = [...scan.branches, ...branches].slice(-KEEP_BRANCHES);
      }
      if (scan.previews.size > KEEP_PREVIEWS) {
        for (const label of [...scan.previews.keys()].slice(0, -KEEP_PREVIEWS)) scan.previews.delete(label);
      }
    }
    return scan;
  }

  private branch(scan: Scan, gitBranch: unknown, cwd: unknown): string | null {
    const candidates = typeof cwd === "string" && cwd ? [cwd, ...scan.paths] : [...scan.paths];
    for (const path of candidates.reverse()) {
      const branch = checkoutBranch(path);
      if (branch) return branch;
    }
    return typeof gitBranch === "string" && gitBranch ? gitBranch : scan.branches.at(-1) ?? null;
  }

  private async scanChain(portalState: PortalState, sid: string, parentHint: string | null | undefined): Promise<Scan> {
    const chain = await portalState.handoffChain(sid, parentHint);
    if (chain.length === 1) return this.scanMessages(portalState, sid);
    const merged = new Scan();
    for (const part of chain) {
      const scan = await this.scanMessages(portalState, part);
      if (!merged.parent && scan.parent) merged.parent = scan.parent;
      for (const [k, pr] of scan.prs) merged.prs.set(k, pr);
      for (const [label, link] of scan.previews) {
        merged.previews.delete(label);
        merged.previews.set(label, link);
      }
      for (const path of scan.paths) {
        const i = merged.paths.indexOf(path);
        if (i >= 0) merged.paths.splice(i, 1);
        merged.paths.push(path);
      }
      merged.branches.push(...scan.branches);
    }
    merged.paths = merged.paths.slice(-KEEP_PATHS);
    merged.branches = merged.branches.slice(-KEEP_BRANCHES);
    if (merged.previews.size > KEEP_PREVIEWS) {
      for (const label of [...merged.previews.keys()].slice(0, -KEEP_PREVIEWS)) merged.previews.delete(label);
    }
    return merged;
  }

  async sessionPullLinks(session: string): Promise<Array<{ key: string; url: string }>> {
    const handle = await this.stateDb.get();
    if (this.lastTarget !== handle.target) this.reset();
    this.lastTarget = handle.target;
    const scan = await this.scanChain(handle.portalState, session, undefined);
    return [...scan.prs.values()].map(({ key, url }) => ({ key, url }));
  }

  async inspectChats(
    chats: string[],
    { hub_status = null, request_sessions = null, thread_meta = null, statusOnly = false }: InspectOptions = {},
  ): Promise<Map<string, Thread>> {
    const unique = [...new Set(chats.filter(Boolean))];
    if (!unique.length) return new Map();
    const requests = new Set((request_sessions ?? []).filter((s): s is string => typeof s === "string"));
    const now = this.clock();
    const handle = await this.stateDb.get();
    if (this.lastTarget !== handle.target) {
      this.scans.clear();
      this.lastTarget = handle.target;
    }
    const { portalState } = handle;
    const sessions = await portalState.portalSessionsForChats(unique);

    const titles = statusOnly ? new Map<string, string>() : await (await this.stateDb.sessions()).displayTitles(sessions);
    const out = new Map<string, Thread>();
    for (const row of sessions) {
      const sid = row.id;
      const chatId = row.chat_id ?? "";
      const archived = Boolean(row.archived) || Boolean(row.auto_archived);
      const active = Number(row.last_activity_at ?? row.started_at ?? 0);
      const started = Number(row.started_at ?? 0);
      const scan = statusOnly ? null : await this.scanChain(portalState, sid, row.parent_session_id);
      const tailRows = await portalState.sessionTailMessages(sid, TAIL_ROWS);
      const tail: Tail[] = tailRows.map((m) => [
        m.role,
        typeof m.content === "string" ? m.content.slice(0, TAIL_CHARS) : m.content,
        m.tool_calls,
        m.tool_call_id,
        Number(m.timestamp ?? 0),
      ]);
      const [lastRole, lastAt, lastText, lastAssistant, openTool] = tailInfo(tail);
      const meta = mapLookup(thread_meta, chatId);
      const explicitState = isRecord(meta) ? (meta.task_state ?? null) : null;
      const [status, reason] = classifyThread({
        archived, busy: false, queued: false, paused: false, activity_at: active, now,
        last_role: lastRole, last_at: lastAt, last_text: lastText, open_tool: openTool,
        hub_status: mapLookup(hub_status, sid), has_request: requests.has(sid), explicit_state: explicitState,
      });
      if (!scan) {
        out.set(sid, { status });
        continue;
      }
      const metaSummary = isRecord(meta) && typeof meta.summary === "string" && meta.summary ? meta.summary : null;
      const summary = metaSummary ?? cleanSnippet(lastAssistant);
      const activity = status === STATUS_WORKING ? asStr(row.last_activity_description).trim() : "";
      const prs = [...scan.prs.values()].sort((a, b) => b.at - a.at).slice(0, SHOWN_PRS).map((p) => ({ key: p.key, url: p.url }));
      const previews = [...scan.previews.values()].slice(-SHOWN_PREVIEWS).reverse();
      const branch = this.branch(scan, row.git_branch, row.cwd);
      const links = isRecord(meta) && Array.isArray(meta.links) ? meta.links : [];
      out.set(sid, {
        id: sid, chat: chatId, title: titles.get(sid)!, status, task_state: explicitState, reason, activity, summary,
        last_active: active || started || 0, started_at: started || 0,
        message_count: Number(row.message_count ?? 0), pinned: Boolean(row.pinned), archived,
        background: isBackgroundThread({ archived, title: row.title || "", parent: scan.parent, chat_id: chatId }),
        prs, previews, branch, links, parent: scan.parent,
      });
    }
    return out;
  }
}

export function sortThreads<T extends Record<string, unknown>>(threads: T[]): T[] {
  return [...threads].sort((a, b) => {
    const sa = typeof a.status === "string" && Object.hasOwn(STATUS_ORDER, a.status) ? STATUS_ORDER[a.status]! : UNKNOWN_STATUS;
    const sb = typeof b.status === "string" && Object.hasOwn(STATUS_ORDER, b.status) ? STATUS_ORDER[b.status]! : UNKNOWN_STATUS;
    if (sa !== sb) return sa - sb;
    const la = Number(a.last_active ?? 0), lb = Number(b.last_active ?? 0);
    if (la !== lb) return lb - la;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });
}

export function summarizeCounts(threads: readonly Record<string, unknown>[]): Record<string, number> {
  const counts: Record<string, number> = {
    total: threads.length, active: 0, background: 0,
    [STATUS_NEEDS_YOU]: 0, [STATUS_WORKING]: 0, [STATUS_WAITING]: 0, [STATUS_IDLE]: 0, [STATUS_DONE]: 0,
  };
  for (const t of threads) {
    if (t.background) counts.background!++;
    else counts.active!++;
    const st = t.status;
    if (typeof st === "string" && Object.hasOwn(counts, st)) counts[st]!++;
  }
  return counts;
}
