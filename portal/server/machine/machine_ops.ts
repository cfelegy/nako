/** Local agent version tracking and detached restart/update job orchestration. */
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError, isRecord } from "../errors.ts";
import { agentVersion, capitalize, writeAtomic, type Version } from "./machine_job.ts";
import { readText } from "./machine_load.ts";
import { runProcess, type Runner } from "./process.ts";

export const JOB_FILE = "mesh-job.json";
export const KINDS = ["restart", "start", "update"] as const;
export const JOB_STALE = 45 * 60;
export const UPSTREAM = "hermes";
export const CHANNEL_MAX = 40;
export const LIVE_LOG_TAIL = 2000;
export const POLL_SECONDS = 1;

const VIEW_KEYS = ["id", "kind", "channel", "step", "old", "new", "update_exit", "started_gateway", "started_at", "finished_at", "log_tail"] as const;
const ACTIVE = new Set(["starting", "running"]);
const CHANNEL_RE = /^[A-Za-z0-9.-]+$/;

export type Hub = { connected: unknown };
export type Spawn = (jobPath: string, outPath: string) => void;
export type OpsOptions = {
  agentName?: string | null;
  platform?: string | null;
  clock?: () => number;
  run?: Runner;
  spawn?: Spawn;
  newId?: () => string;
  sleep?: (seconds: number) => Promise<void>;
};

export const spawnJob: Spawn = (jobPath, outPath) => {
  const out = openSync(outPath, "a");
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "job-main.ts"), jobPath], {
      stdin: "ignore", stdout: out, stderr: out, detached: true, env: { ...process.env },
    });
    child.unref();
  } finally {
    closeSync(out);
  }
};

export type JobView = { job: Record<string, unknown> | null; gateway: boolean; hermes: Version | null };

export class MachineOps {
  readonly data: string;
  readonly home: string;
  readonly agent: unknown[] | null;
  readonly agentName: string;
  readonly hub: Hub;
  readonly platform: string;
  readonly clock: () => number;
  readonly run: Runner;
  readonly spawn: Spawn;
  readonly newId: () => string;
  readonly sleep: (seconds: number) => Promise<void>;
  info: Version | null = null;
  waiting: Promise<void> | null = null;
  private waitingDone = true;

  constructor(data: string, home: string, agent: unknown[] | null, hub: Hub, options: OpsOptions = {}) {
    this.data = data;
    this.home = home;
    this.agent = agent && agent.length ? [...agent] : null;
    this.agentName = options.agentName || UPSTREAM;
    this.hub = hub;
    this.platform = options.platform || (process.platform === "win32" ? "windows" : "posix");
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.run = options.run ?? runProcess;
    this.spawn = options.spawn ?? spawnJob;
    this.newId = options.newId ?? (() => crypto.randomUUID().replaceAll("-", "").slice(0, 12));
    this.sleep = options.sleep ?? ((seconds) => Bun.sleep(seconds * 1000));
  }

  async refresh(): Promise<Version | null> {
    if (this.agent === null) return null;
    const info = await agentVersion(this.agent, this.run);
    if (info !== null) this.info = info;
    return this.info;
  }

  get jobPath(): string {
    return join(this.data, JOB_FILE);
  }

  readJob(): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(readText(this.jobPath));
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  running(): boolean {
    const job = this.readJob();
    if (!job || typeof job.status !== "string" || !ACTIVE.has(job.status)) return false;
    return this.clock() - Number(job.started_at ?? 0) < JOB_STALE;
  }

  job(): JobView {
    const job = this.readJob();
    const gateway = Boolean(this.hub.connected);
    if (!job) return { job: null, gateway, hermes: this.info };
    let status = job.status;
    if (typeof status === "string" && ACTIVE.has(status) && this.clock() - Number(job.started_at ?? 0) >= JOB_STALE) {
      status = "lost";
    }
    const view: Record<string, unknown> = {};
    for (const k of VIEW_KEYS) view[k] = job[k] ?? null;
    if (typeof status === "string" && ACTIVE.has(status) && typeof job.log === "string") {
      try {
        const text = readFileSync(job.log, "utf8").replace(/\r\n?/g, "\n");
        view.log_tail = Array.from(text).slice(-LIVE_LOG_TAIL).join("");
      } catch {
        // log file may not exist yet
      }
    }
    view.status = status;
    return { job: view, gateway, hermes: this.info };
  }

  async start(kind: unknown, channel: unknown = null): Promise<JobView> {
    if (!(KINDS as readonly unknown[]).includes(kind)) throw new BadRequestError(`unknown job ${JSON.stringify(kind)}`);
    if (this.agent === null) throw new BadRequestError(`Can't find the ${this.agentName} command on this machine`);
    if (channel !== null && (typeof channel !== "string" || !CHANNEL_RE.test(channel) || !channel.replaceAll("-", "").replaceAll(".", "") || channel.length >= CHANNEL_MAX)) {
      throw new BadRequestError("bad channel name");
    }
    if (this.running()) {
      const current = this.readJob() ?? {};
      const elapsed = Math.trunc(this.clock() - Number(current.started_at ?? 0));
      throw new BadRequestError(`A ${String(current.kind ?? "job")} is already running here (started ${elapsed}s ago)`);
    }
    mkdirSync(this.data, { recursive: true });
    const id = this.newId();
    const logPath = join(this.data, `mesh-job-${kind as string}.log`);
    writeFileSync(logPath, "");
    const state = {
      id,
      kind,
      channel,
      status: "starting",
      step: "starting",
      started_at: this.clock(),
      hermes: this.agent,
      platform: this.platform,
      task: `${capitalize(this.agentName)}_Gateway`,
      log: logPath,
    };
    writeAtomic(this.jobPath, JSON.stringify(state, null, 2));
    this.spawn(this.jobPath, join(this.data, "mesh-job.out"));
    if (this.waiting === null || this.waitingDone) {
      this.waitingDone = false;
      this.waiting = this.untilDone(id).finally(() => (this.waitingDone = true));
    }
    return this.job();
  }

  private async untilDone(id: string) {
    for (;;) {
      await this.sleep(POLL_SECONDS);
      const job = this.readJob();
      if (!job || job.id !== id || !this.running()) break;
    }
    await this.refresh();
  }

  gatewayChanged(connected: unknown): Promise<unknown> | null {
    return connected ? this.refresh() : null;
  }
}
