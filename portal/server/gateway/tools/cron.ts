import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { nextCronTime, parseCron } from "../cron/scheduler.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

export type CronSchedule =
  | { kind: "interval"; minutes: number; display: string }
  | { kind: "cron"; expr: string; display: string }
  | { kind: "once"; run_at: string; display: string };

/** A job row in cron/jobs.json. Unknown keys written by other runtimes are kept as-is. */
export type CronJob = Record<string, unknown> & {
  id: string;
  name: string;
  prompt: string;
  schedule: CronSchedule;
  enabled: boolean;
  state: string;
  next_run_at: string | null;
};

type JobsFile = { jobs: CronJob[]; updated_at: string };

export function isoNow(date = new Date()): string {
  return date.toISOString().replace("Z", "+00:00");
}

export function parseSchedule(input: string): CronSchedule {
  const text = input.trim();
  const interval = /^(?:every\s+)?(\d+)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/i.exec(text);
  if (interval) {
    const n = Number(interval[1]);
    const unit = interval[2]!.toLowerCase()[0];
    const minutes = unit === "h" ? n * 60 : unit === "d" ? n * 1440 : n;
    if (minutes < 1) throw new Error("Interval must be at least 1 minute");
    const display = minutes % 1440 === 0 ? `every ${minutes / 1440}d` : minutes % 60 === 0 ? `every ${minutes / 60}h` : `every ${minutes}m`;
    return { kind: "interval", minutes, display };
  }
  if (text.split(/\s+/).length === 5) {
    parseCron(text);
    return { kind: "cron", expr: text, display: text };
  }
  const at = new Date(text);
  if (!Number.isNaN(at.getTime()) && /\d{4}-\d{2}-\d{2}/.test(text)) {
    return { kind: "once", run_at: isoNow(at), display: `once at ${isoNow(at)}` };
  }
  throw new Error(`Unrecognized schedule "${input}". Use "every 15m", "2h", a 5-field cron expression, or an ISO timestamp.`);
}

/** The first minute strictly after `from` matching `expr`, evaluated in `timeZone`. */
export function nextCronRun(expr: string, from: Date, timeZone = "UTC"): Date {
  return nextCronTime(expr, from, timeZone);
}

export function nextRunAt(schedule: CronSchedule, from: Date, timeZone?: string): string | null {
  if (schedule.kind === "interval") return isoNow(new Date(from.getTime() + schedule.minutes * 60_000));
  if (schedule.kind === "cron") return isoNow(nextCronRun(schedule.expr, from, timeZone ?? "UTC"));
  return new Date(schedule.run_at) > from ? schedule.run_at : null;
}

export class CronJobStore {
  readonly path: string;

  constructor(rootHome: string) {
    const dir = join(rootHome, "cron");
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "jobs.json");
  }

  read(): JobsFile {
    if (!existsSync(this.path)) return { jobs: [], updated_at: isoNow() };
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<JobsFile> | CronJob[];
    if (Array.isArray(parsed)) return { jobs: parsed, updated_at: isoNow() };
    return { ...parsed, jobs: parsed.jobs ?? [], updated_at: parsed.updated_at ?? isoNow() };
  }

  write(file: JobsFile): void {
    const tmp = `${this.path}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ ...file, updated_at: isoNow() }, null, 2)}\n`, "utf8");
    renameSync(tmp, this.path);
  }

  find(file: JobsFile, idOrName: string): CronJob | undefined {
    return file.jobs.find((j) => j.id === idOrName) ?? file.jobs.find((j) => j.name === idOrName);
  }
}

function summary(job: CronJob) {
  return {
    id: job.id,
    name: job.name,
    schedule: job.schedule.display,
    enabled: job.enabled,
    state: job.state,
    next_run_at: job.next_run_at,
    last_run_at: job.last_run_at ?? null,
    last_status: job.last_status ?? null,
    deliver: job.deliver ?? null,
    preset: job.preset ?? null,
  };
}

const CronArgsSchema = z.object({
  action: z.enum(["create", "list", "edit", "pause", "resume", "remove", "run"]),
  job_id: z.string().optional(),
  name: z.string().optional(),
  prompt: z.string().optional(),
  schedule: z.string().optional(),
  timezone: z.string().optional(),
  deliver: z.string().optional(),
  failure_deliver: z.string().optional(),
  attach_to_session: z.boolean().optional(),
  skills: z.array(z.string()).optional(),
  preset: z.string().trim().min(1).optional(),
  script: z.string().optional(),
  monitor_script: z.string().optional(),
  no_agent: z.boolean().optional(),
  context_from: z.array(z.string()).optional(),
  enabled_toolsets: z.array(z.string()).optional(),
  workdir: z.string().optional(),
  repeat: z.number().int().min(1).optional(),
});

type CronArgs = z.infer<typeof CronArgsSchema>;

function checkTimezone(tz: string | undefined): void {
  if (tz) Intl.DateTimeFormat("en-US", { timeZone: tz });
}

function jobOrigin(ctx: ToolContext) {
  return {
    platform: ctx.platform ?? "local",
    chat_id: ctx.chatId ?? ctx.sessionId,
    session_id: ctx.sessionId,
  };
}

function newJob(args: CronArgs, schedule: CronSchedule, created: Date, ctx: ToolContext): CronJob {
  const skills = args.skills ?? [];
  const defaults: Record<string, unknown> = {
    skill: skills[0] ?? null,
    preset: null,
    base_url: null,
    script: null,
    monitor_script: null,
    no_agent: false,
    context_from: [],
    timezone: null,
    deliver: "origin",
    failure_deliver: null,
    attach_to_session: false,
    enabled_toolsets: [],
    workdir: null,
  };
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined && k in defaults) defaults[k] = v;
  }
  return {
    ...defaults,
    id: randomBytes(6).toString("hex"),
    name: args.name ?? (args.prompt ?? args.script ?? "job").slice(0, 40),
    prompt: args.prompt ?? "",
    skills,
    schedule,
    schedule_display: schedule.display,
    repeat: { times: args.repeat ?? (schedule.kind === "once" ? 1 : null), completed: 0 },
    enabled: true,
    state: "scheduled",
    paused_at: null,
    paused_reason: null,
    created_at: isoNow(created),
    next_run_at: nextRunAt(schedule, created, args.timezone),
    last_run_at: null,
    last_status: null,
    last_error: null,
    failure_streak: 0,
    origin: jobOrigin(ctx),
  };
}

const EDITABLE = [
  "name",
  "prompt",
  "deliver",
  "failure_deliver",
  "attach_to_session",
  "skills",
  "preset",
  "script",
  "monitor_script",
  "no_agent",
  "context_from",
  "enabled_toolsets",
  "workdir",
  "timezone",
] as const;

function editJob(job: CronJob, args: CronArgs, at: Date): void {
  checkTimezone(args.timezone);
  for (const key of EDITABLE) {
    if (args[key] !== undefined) (job as Record<string, unknown>)[key] = args[key];
  }
  if (args.repeat !== undefined) job.repeat = { ...(job.repeat as object), times: args.repeat };
  if (args.schedule !== undefined) {
    job.schedule = parseSchedule(args.schedule);
    job.schedule_display = job.schedule.display;
  }
  if (args.schedule !== undefined || args.timezone !== undefined) {
    job.next_run_at = nextRunAt(job.schedule, at, (job.timezone as string | null) ?? undefined);
  }
}

export function createCronTools(deps: {
  rootHome: string;
  /** Runs a job now (the scheduler). Without it, `run` makes the job due immediately. */
  runJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
  /** Lists presets, so a bad preset fails at create time instead of at run time. */
  listPresets?: () => Promise<{ id: string; name: string }[]>;
  now?: () => Date;
}): RegisteredTool[] {
  const store = new CronJobStore(deps.rootHome);
  const now = deps.now ?? (() => new Date());
  // Match the preset as the scheduler does at run time: by id or case-insensitive name.
  const checkPreset = async (preset: string | undefined): Promise<void> => {
    if (!preset || !deps.listPresets) return;
    const presets = await deps.listPresets();
    const matches = presets.filter((p) => p.id === preset || p.name.toLowerCase() === preset.toLowerCase());
    if (matches.length === 1) return;
    const names = presets.map((p) => p.name).join(", ") || "none";
    throw new Error(`${matches.length ? "Ambiguous" : "Unknown"} preset "${preset}". Available presets: ${names}`);
  };
  return [
    defineTool({
      name: "cronjob_manage",
      description:
        "Schedule recurring or one-off agent tasks: create, list, edit, pause, resume, remove, run. New agent jobs require a named preset (an existing preset's name or id; an unknown one is rejected with the list of valid names); script-only jobs do not. Schedules: 'every 15m' / '2h' / '1d', a 5-field cron expression (with optional timezone), or an ISO timestamp for a one-off.",
      parameters: CronArgsSchema,
      execute: async (args, ctx) => {
        const file = store.read();
        if (args.action === "list") return { jobs: file.jobs.map(summary) };
        await checkPreset(args.preset);

        if (args.action === "create") {
          if (!args.no_agent && !args.preset) return { error: "Choose a named preset for the scheduled agent" };
          if (!args.prompt && !args.script) return { error: "create needs a prompt or a script" };
          if (!args.schedule) return { error: "create needs a schedule" };
          checkTimezone(args.timezone);
          const job = newJob(args, parseSchedule(args.schedule), now(), ctx);
          file.jobs.push(job);
          store.write(file);
          return { created: summary(job) };
        }

        if (!args.job_id) return { error: `${args.action} needs job_id` };
        const job = store.find(file, args.job_id);
        if (!job) return { error: `No job ${args.job_id}` };

        switch (args.action) {
          case "edit":
            if (args.no_agent === false && !args.preset && !job.preset) return { error: "Choose a preset to enable the agent" };
            editJob(job, args, now());
            break;
          case "pause":
            job.enabled = false;
            job.state = "paused";
            job.paused_at = isoNow(now());
            break;
          case "resume":
            job.enabled = true;
            job.state = "scheduled";
            job.paused_at = null;
            job.paused_reason = null;
            job.next_run_at = nextRunAt(job.schedule, now(), (job.timezone as string | null) ?? undefined);
            break;
          case "remove":
            file.jobs = file.jobs.filter((j) => j !== job);
            store.write(file);
            return { removed: job.id };
          case "run":
            if (deps.runJob) return { ran: job.id, output: await deps.runJob(job, ctx) };
            job.next_run_at = isoNow(now());
            store.write(file);
            return { queued: summary(job) };
        }
        store.write(file);
        return { job: summary(job) };
      },
    }),
  ];
}
