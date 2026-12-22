/** Detached machine job runner (`bun job-main.ts <job.json>`) for restarting or updating the agent. */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { isRecord, trimLines } from "../errors.ts";
import { readText } from "./machine_load.ts";
import { isOSError, isTimeout, runProcess, type Runner } from "./process.ts";

export const UPDATE_TIMEOUT = 40 * 60;
export const STEP_TIMEOUT = 180;
export const LOG_TAIL = 4000;
export const VERSION_TIMEOUT = 60;
export const QUERY_TIMEOUT = 30;
export const TASK_RUN_TIMEOUT = 60;

export const VERSION = /\b\w+ Agent\s+(v[\w.+-]+)(?:\s*\(([^)]*)\))?(?:\s*·\s*([\w.-]+)(?=\s*(?:·|$)))?(?:\s*·\s*\w+\s+([0-9a-f]{7,64}))?/;

export type Version = { version: string; date: string | null; channel: string | null; commit: string | null; line: string };

export function parseVersion(text: unknown): Version | null {
  if (typeof text !== "string" || !text) return null;
  for (const line of trimLines(text)) {
    const found = VERSION.exec(line);
    if (found) return { version: found[1]!, date: found[2] ?? null, channel: found[3] ?? null, commit: found[4] ?? null, line: line.trim() };
  }
  return null;
}

export async function agentVersion(agent: unknown[], run: Runner = runProcess, timeout = VERSION_TIMEOUT): Promise<Version | null> {
  let done;
  try {
    done = await run([...agent, "--version"], timeout, { capture: "text" });
  } catch (error) {
    if (isOSError(error) || isTimeout(error)) return null;
    throw error;
  }
  return parseVersion(done.stdout);
}

export function writeAtomic(path: string, text: string) {
  const dir = dirname(path);
  const base = basename(path, extname(path));
  const temp = join(dir, `${base}.tmp`);
  writeFileSync(temp, text);
  renameSync(temp, path);
}

export function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1).toLowerCase() : "";
}

export function stem(path: string): string {
  return basename(path, extname(path));
}

export type JobDeps = { run?: Runner; now?: () => number; stamp?: () => string; pid?: () => number; updateTimeout?: number };

const pad2 = (n: number) => String(n).padStart(2, "0");
const localStamp = () => {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

export class Job {
  readonly path: string;
  readonly state: Record<string, unknown>;
  readonly logPath: string;
  readonly agent: unknown[];
  readonly run: Runner;
  readonly now: () => number;
  readonly stamp: () => string;
  readonly pid: () => number;
  readonly updateTimeout: number;

  constructor(path: string, { run = runProcess, now = () => Date.now() / 1000, stamp = localStamp, pid = () => process.pid, updateTimeout = UPDATE_TIMEOUT }: JobDeps = {}) {
    this.path = path;
    const parsed: unknown = JSON.parse(readText(this.path));
    if (!isRecord(parsed)) throw new Error(`Invalid job file: ${path}`);
    this.state = parsed;
    if (typeof this.state.log !== "string") throw new Error("Job file missing log path");
    this.logPath = this.state.log;
    this.agent = Array.isArray(this.state.hermes) ? [...this.state.hermes] : [];
    this.run = run;
    this.now = now;
    this.stamp = stamp;
    this.pid = pid;
    this.updateTimeout = updateTimeout;
  }

  save(changes: Record<string, unknown>) {
    Object.assign(this.state, changes);
    writeAtomic(this.path, JSON.stringify(this.state, null, 2));
  }

  say(line: string) {
    appendFileSync(this.logPath, `[${this.stamp()}] ${line}\n`);
  }

  async step(argv: unknown[], timeout: number = STEP_TIMEOUT): Promise<number | null> {
    this.say(`$ ${argv.map(String).join(" ")}`);
    try {
      const done = await this.run(argv, timeout, { log: this.logPath });
      this.say(`exit ${done.returncode}`);
      return done.returncode;
    } catch (error) {
      if (isTimeout(error)) {
        this.say(`gave up after ${timeout}s`);
        return null;
      }
      if (isOSError(error)) {
        this.say(`couldn't run it: ${(error as Error).message}`);
        return null;
      }
      throw error;
    }
  }

  private async taskRegistered(task: unknown): Promise<boolean> {
    try {
      const done = await this.run(["schtasks", "/Query", "/TN", task], QUERY_TIMEOUT, { capture: "bytes" });
      return done.returncode === 0;
    } catch (error) {
      if (isOSError(error) || isTimeout(error)) return false;
      throw error;
    }
  }

  async startGateway(fresh: boolean): Promise<boolean> {
    if (this.state.platform === "windows") {
      const task = this.state.task || `${capitalize(stem(String(this.agent[0] ?? "")))}_Gateway`;
      if (!(await this.taskRegistered(task))) {
        this.say(`no ${String(task)} scheduled task yet; installing it`);
        await this.step([...this.agent, "gateway", "install", "--if-missing", "--start-on-login", "--no-start-now"]);
      }
      if (!(await this.taskRegistered(task))) {
        this.say(`the ${String(task)} task still isn't registered, so the gateway can't be started in the background`);
        return false;
      }
      if (fresh) await this.step([...this.agent, "gateway", "stop"]);
      return (await this.step(["schtasks", "/Run", "/TN", task], TASK_RUN_TIMEOUT)) === 0;
    }
    if (fresh && (await this.step([...this.agent, "gateway", "restart"])) === 0) return true;
    return (await this.step([...this.agent, "gateway", "start"])) === 0;
  }

  async main() {
    const kind = this.state.kind;
    this.save({ pid: this.pid(), status: "running" });
    const old = await agentVersion(this.agent, this.run);
    this.save({ old });
    let ok = true;
    if (kind === "update") {
      this.save({ step: "updating" });
      const argv: unknown[] = [...this.agent, "update", "--yes"];
      if (this.state.channel) argv.push("--channel", this.state.channel);
      const code = await this.step(argv, this.updateTimeout);
      ok = code === 0;
      this.save({ update_exit: code });
    }
    this.save({ step: "starting the gateway" });
    const started = await this.startGateway(kind !== "start");
    const fresh = await agentVersion(this.agent, this.run);
    let tail = "";
    try {
      const raw = readFileSync(this.logPath, "utf8").replace(/\r\n?/g, "\n");
      tail = Array.from(raw).slice(-LOG_TAIL).join("");
    } catch {
      tail = "";
    }
    this.save({
      status: ok && started ? "done" : "failed",
      step: null,
      started_gateway: started,
      new: fresh,
      finished_at: this.now(),
      log_tail: tail,
    });
  }
}
