/** Optional page listing local dev environments reported by a configured command. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { constants, homedir, userInfo } from "node:os";
import { basename } from "node:path";
import { BadRequestError, isRecord, squash, trimLines } from "../errors.ts";

export const STATUSES = ["running", "partial", "stopped"] as const;
export const MAX_ITEMS = 200;
export const MAX_LINKS = 20;
export const SESSION = /^[\w.-]{1,120}$/;

export class EnvironmentsError extends Error {
  override name = "EnvironmentsError";
}

export class EnvironmentNotFoundError extends Error {
  override name = "EnvironmentNotFoundError";
}

export type Link = { label: string; url: string };
export type Environment = { name: string; status: string; links: Link[]; memory?: number; detail?: string; session?: string };
export type Listing = { title: string; environments: Environment[]; links: Link[] };

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") return "";
  return Array.from(squash(String(value))).slice(0, limit).join("");
}

function links(raw: unknown): Link[] {
  const out: Link[] = [];
  for (const link of Array.isArray(raw) ? raw : []) {
    if (!isRecord(link)) continue;
    const url = typeof link.url === "string" ? link.url.trim() : "";
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    out.push({ label: text(link.label, 60) || parsed.hostname || url, url });
    if (out.length === MAX_LINKS) break;
  }
  return out;
}

export function parse(raw: string): Listing {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new EnvironmentsError(`output isn't JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(data) || !Array.isArray(data.environments)) {
    throw new EnvironmentsError('output needs an "environments" list');
  }
  const items: Environment[] = [];
  for (const item of data.environments.slice(0, MAX_ITEMS)) {
    if (!isRecord(item)) continue;
    const name = text(item.name, 120);
    if (!name) continue;
    const entry: Environment = {
      name,
      status: typeof item.status === "string" && (STATUSES as readonly string[]).includes(item.status) ? item.status : "stopped",
      links: links(item.links),
    };
    if (typeof item.memory === "number" && Number.isInteger(item.memory) && item.memory >= 0) entry.memory = item.memory;
    const detail = text(item.detail, 200);
    if (detail) entry.detail = detail;
    if (typeof item.session === "string" && SESSION.test(item.session)) entry.session = item.session;
    items.push(entry);
  }
  return { title: text(data.title, 40) || "Environments", environments: items, links: links(data.links) };
}

export function shlexSplit(s: string): string[] {
  const out: string[] = [];
  const chars = Array.from(s);
  let i = 0;
  const WS = " \t\r\n", QUOTES = "'\"";
  for (;;) {
    let state = " ", escaped = " ", token = "", quoted = false;
    for (;;) {
      const c = i < chars.length ? chars[i++]! : "";
      if (state === " ") {
        if (!c) break;
        if (WS.includes(c)) {
          if (token || quoted) break;
        } else if (c === "\\") {
          escaped = "a";
          state = c;
        } else if (QUOTES.includes(c)) state = c;
        else {
          token = c;
          state = "a";
        }
      } else if (QUOTES.includes(state)) {
        quoted = true;
        if (!c) throw new BadRequestError("No closing quotation");
        if (c === state) state = "a";
        else if (c === "\\" && state === '"') {
          escaped = state;
          state = c;
        } else token += c;
      } else if (state === "\\") {
        if (!c) throw new BadRequestError("No escaped character");
        if (QUOTES.includes(escaped) && c !== state && c !== escaped) token += state;
        token += c;
        state = escaped;
      } else {
        if (!c) break;
        if (WS.includes(c)) {
          state = " ";
          if (token || quoted) break;
        } else if (QUOTES.includes(c)) state = c;
        else if (c === "\\") {
          escaped = "a";
          state = c;
        } else token += c;
      }
    }
    if (!quoted && token === "") return out;
    out.push(token);
  }
}

export function expanduser(path: string): string {
  if (!path.startsWith("~")) return path;
  let i = path.indexOf("/", 1);
  if (i < 0) i = path.length;
  let home: string | undefined;
  if (i === 1) home = process.env.HOME ?? userInfo().homedir ?? homedir();
  else {
    const name = path.slice(1, i);
    if (name === userInfo().username) home = userInfo().homedir;
    else {
      const line = existsSync("/etc/passwd") ? readFileSync("/etc/passwd", "utf8").split("\n").find((l) => l.split(":")[0] === name) : undefined;
      if (line === undefined) return path;
      home = line.split(":")[5];
    }
  }
  return (home!.replace(/\/+$/, "") + path.slice(i)) || "/";
}

function parseCommand(command: unknown, setting: string): string[] {
  const out = typeof command === "string" ? shlexSplit(command) : Array.isArray(command) ? command.map(String) : [];
  if (!out.length) throw new BadRequestError(`${setting} is empty`);
  out[0] = expanduser(out[0]!);
  return out;
}

const STRERROR: Record<string, string> = {
  ENOENT: "No such file or directory", EACCES: "Permission denied", ENOEXEC: "Exec format error", ENOTDIR: "Not a directory",
  ELOOP: "Too many levels of symbolic links", ENAMETOOLONG: "File name too long", EPERM: "Operation not permitted",
};

function resolve(program: string): string {
  if (program.includes("/")) return program;
  let denied = false;
  for (const dir of (process.env.PATH ?? "/bin:/usr/bin").split(":")) {
    const path = dir ? `${dir}/${program}` : program;
    try {
      const st = statSync(path);
      if (st.isFile() && (st.mode & 0o111) !== 0) return path;
      denied = true;
    } catch {
      continue;
    }
  }
  throw Object.assign(new Error(program), { code: denied ? "EACCES" : "ENOENT" });
}

export async function exec(argv: string[], timeout: number): Promise<string> {
  if (argv.some((a) => a.includes("\0"))) throw new BadRequestError("embedded null byte");
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    if (argv[0] === "") throw Object.assign(new Error(""), { code: "EACCES" });
    proc = Bun.spawn([resolve(argv[0]!), ...argv.slice(1)], { stdin: "ignore", stdout: "pipe", stderr: "pipe", argv0: argv[0] });
  } catch (error) {
    const reason = STRERROR[(error as { code?: string }).code ?? ""];
    if (!reason) throw error;
    throw new EnvironmentsError(`can't run ${argv[0]}: ${reason}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"timeout">((done) => (timer = setTimeout(() => done("timeout"), Math.max(0, timeout * 1000))));
  const work = Promise.all([new Response(proc.stdout as ReadableStream).bytes(), new Response(proc.stderr as ReadableStream).bytes(), proc.exited]);
  const outcome = timeout <= 0 ? "timeout" : await Promise.race([work, expired]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    proc.kill("SIGKILL");
    await proc.exited;
    throw new EnvironmentsError(`${argv[0]} took longer than ${timeout}s`);
  }
  const [out, err] = outcome;
  const code = proc.exitCode ?? -(constants.signals[proc.signalCode as keyof typeof constants.signals] ?? 0);
  if (code !== 0) {
    const lines = trimLines(new TextDecoder().decode(err).trim());
    const tail = lines.at(-1) ?? `exit ${code}`;
    throw new EnvironmentsError(`${basename(argv[0]!)} failed: ${Array.from(tail).slice(0, 200).join("")}`);
  }
  return new TextDecoder().decode(out);
}

type Options = { stopCommand?: unknown; ttl?: number; timeout?: number; stopTimeout?: number; clock?: () => number };

export class Environments {
  readonly args: string[];
  readonly stopArgs: string[] | null;
  readonly ttl: number;
  readonly timeout: number;
  readonly stopTimeout: number;
  readonly clock: () => number;
  cached: Listing | null = null;
  at = 0.0;
  running: { promise: Promise<Listing>; done: boolean } | null = null;
  generation = 0;

  constructor(command: unknown, { stopCommand = null, ttl = 5.0, timeout = 20.0, stopTimeout = 60.0, clock = () => performance.now() / 1000 }: Options = {}) {
    this.args = parseCommand(command, "environments_command");
    this.stopArgs = stopCommand ? parseCommand(stopCommand, "environments_stop_command") : null;
    this.stopTimeout = stopTimeout;
    this.ttl = ttl;
    this.timeout = timeout;
    this.clock = clock;
  }

  async read(): Promise<Listing> {
    if (this.cached !== null && this.clock() - this.at < this.ttl) return this.cached;
    let run = this.running;
    if (run === null || run.done) {
      const next: { promise: Promise<Listing>; done: boolean } = { promise: Promise.resolve() as never, done: false };
      const generation = this.generation;
      next.promise = Promise.resolve().then(() => this.run(generation)).finally(() => (next.done = true));
      run = this.running = next;
    }
    try {
      return await run.promise;
    } finally {
      if (this.running === run && run.done) this.running = null;
    }
  }

  async stop(name: string): Promise<void> {
    if (this.stopArgs === null) throw new EnvironmentsError("no stop command is set");
    const listed = await this.read();
    if (!listed.environments.some((env) => env.name === name && env.status !== "stopped")) {
      throw new EnvironmentNotFoundError(name);
    }
    await exec([...this.stopArgs, name], this.stopTimeout);
    this.generation += 1;
    this.cached = null;
    this.running = null;
  }

  private async run(generation: number): Promise<Listing> {
    const out = await exec(this.args, this.timeout);
    const result = parse(out);
    if (generation === this.generation) {
      this.cached = result;
      this.at = this.clock();
    }
    return result;
  }
}
