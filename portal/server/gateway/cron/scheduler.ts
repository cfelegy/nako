/**
 * Runs scheduled jobs from `<rootHome>/cron/jobs.json`, the same file Nako keeps:
 * `{jobs: [...], updated_at}`, each job with a schedule of kind "cron" (5-field expression),
 * "interval" (every N minutes) or "once" (an ISO time). Unknown job fields are kept as they are.
 *
 * Supports:
 * - IANA timezones (`job.timezone`)
 * - Pre-run `script` + `no_agent` + JSON wake gate (`{"wakeAgent": false}`)
 * - `monitor_script` hash-suppressed change detection + diff injection
 * - `context_from` (e.g. `["self"]` or upstream job id/name) from `cron/output/<id>/`
 * - `skills` / `skill` prompt preloading
 * - Silent output suppression (`[SILENT]`, `NO_REPLY`, blank)
 * - `failure_deliver` routing + `attach_to_session` mirroring + per-run archiving
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { slackSilenceHint } from "../transports/slack-silence.ts";
import { loadEnv } from "../../../../agent/src/config/index.ts";

const FIELD_RANGES = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
] as const;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAY_SHORT: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const SCRIPT_TIMEOUT_MS = 600_000;
const MAX_CONTEXT_CHARS = 8_000;
const MAX_DIFF_CHARS = 4_000;
const MONITOR_SNAPSHOT_FILE = "monitor_last_output.txt";
const SILENT_RE = /^\s*(?:\[SILENT\]|SILENT|NO_REPLY|\[NO_REPLY\])\s*$/i;

export type CronExpression = {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  anyDay: boolean;
  anyWeekday: boolean;
};

function parseValue(raw: string, field: number): number {
  const lower = raw.toLowerCase();
  if (field === 3 && MONTHS.includes(lower)) return MONTHS.indexOf(lower) + 1;
  if (field === 4 && DAYS.includes(lower)) return DAYS.indexOf(lower);
  if (!/^\d+$/.test(raw)) throw new Error(`"${raw}" isn't a number`);
  return Number(raw);
}

function parseField(text: string, field: number): Set<number> {
  const { min, max } = FIELD_RANGES[field]!;
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad step in "${part}"`);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range!.includes("-")) {
      const [a, b] = range!.split("-");
      lo = parseValue(a!, field);
      hi = parseValue(b!, field);
    } else {
      lo = parseValue(range!, field);
      hi = stepText === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" is out of range ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(field === 4 && v === 7 ? 0 : v);
  }
  return out;
}

/** Parses a standard 5-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expression: string): CronExpression {
  const text = MACROS[expression.trim().toLowerCase()] ?? expression.trim();
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error(`A cron expression has 5 fields, got "${expression}"`);
  try {
    return {
      minutes: parseField(fields[0]!, 0),
      hours: parseField(fields[1]!, 1),
      days: parseField(fields[2]!, 2),
      months: parseField(fields[3]!, 3),
      weekdays: parseField(fields[4]!, 4),
      anyDay: fields[2]!.startsWith("*"),
      anyWeekday: fields[4]!.startsWith("*"),
    };
  } catch (error) {
    throw new Error(`Bad cron expression "${expression}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

type DateParts = { month: number; day: number; hour: number; minute: number; weekday: number };

function partsInZone(date: Date, timeZone?: string | null): DateParts {
  if (!timeZone) {
    return {
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      weekday: date.getDay(),
    };
  }
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: WEEKDAY_SHORT[p.weekday!] ?? 0,
  };
}

function dayMatchesParts(cron: CronExpression, parts: DateParts): boolean {
  const dom = cron.days.has(parts.day);
  const dow = cron.weekdays.has(parts.weekday);
  if (!cron.anyDay && !cron.anyWeekday) return dom || dow;
  return dom && dow;
}

/** Whether the expression fires in the minute that holds `date` (in `timeZone`, or host local time). */
export function cronMatches(expression: string | CronExpression, date: Date, timeZone?: string | null): boolean {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const parts = partsInZone(date, timeZone);
  return cron.minutes.has(parts.minute) && cron.hours.has(parts.hour) && cron.months.has(parts.month) && dayMatchesParts(cron, parts);
}

/** The first minute strictly after `after` that the expression fires in (in `timeZone`, or host local time). */
export function nextCronTime(expression: string | CronExpression, after: Date, timeZone?: string | null): Date {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  if (!timeZone) {
    const t = new Date(after.getTime());
    t.setSeconds(0, 0);
    t.setMinutes(t.getMinutes() + 1);
    const limit = after.getTime() + 5 * 366 * 24 * 3600 * 1000;
    while (t.getTime() <= limit) {
      if (!cron.months.has(t.getMonth() + 1)) {
        t.setMonth(t.getMonth() + 1, 1);
        t.setHours(0, 0, 0, 0);
        continue;
      }
      if (!dayMatchesParts(cron, partsInZone(t))) {
        t.setDate(t.getDate() + 1);
        t.setHours(0, 0, 0, 0);
        continue;
      }
      if (!cron.hours.has(t.getHours())) {
        t.setHours(t.getHours() + 1, 0, 0, 0);
        continue;
      }
      if (!cron.minutes.has(t.getMinutes())) {
        t.setMinutes(t.getMinutes() + 1, 0, 0);
        continue;
      }
      return t;
    }
    throw new Error("That cron expression never fires");
  }
  let ms = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const limit = after.getTime() + 5 * 366 * 24 * 3600 * 1000;
  while (ms <= limit) {
    const candidate = new Date(ms);
    const p = partsInZone(candidate, timeZone);
    if (!cron.months.has(p.month) || !dayMatchesParts(cron, p)) {
      const leftMin = (23 - p.hour) * 60 + (60 - p.minute);
      ms += Math.max(1, leftMin - 60) * 60_000;
      continue;
    }
    if (!cron.hours.has(p.hour)) {
      ms += Math.max(1, 60 - p.minute) * 60_000;
      continue;
    }
    if (cron.minutes.has(p.minute)) return candidate;
    ms += 60_000;
  }
  throw new Error("That cron expression never fires");
}

export const CronScheduleSchema = z.union([
  z.looseObject({ kind: z.literal("cron"), expr: z.string() }),
  z.looseObject({ kind: z.literal("interval"), minutes: z.number().positive() }),
  z.looseObject({ kind: z.literal("once"), run_at: z.string() }),
]);

export type CronSchedule = z.infer<typeof CronScheduleSchema>;

export const CronOriginSchema = z.looseObject({
  platform: z.string().optional(),
  chat_id: z.union([z.string(), z.number()]).transform(String).optional(),
  thread_id: z.union([z.string(), z.number()]).nullish(),
  session_id: z.string().nullish(),
});

export const CronJobSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  prompt: z.string().nullish(),
  schedule: CronScheduleSchema,
  timezone: z.string().nullish(),
  enabled: z.boolean().optional(),
  state: z.string().nullish(),
  deliver: z.string().nullish(),
  failure_deliver: z.string().nullish(),
  attach_to_session: z.boolean().nullish(),
  origin: CronOriginSchema.nullish(),
  script: z.string().nullish(),
  monitor_script: z.string().nullish(),
  monitor_state: z.looseObject({ hash: z.string().nullish(), last_changed_at: z.string().nullish() }).nullish(),
  no_agent: z.boolean().nullish(),
  skills: z.union([z.array(z.string()), z.string()]).nullish(),
  skill: z.string().nullish(),
  context_from: z.array(z.string()).nullish(),
  enabled_toolsets: z.array(z.string()).nullish(),
  preset: z.string().nullish(),
  model: z.string().nullish(),
  provider: z.string().nullish(),
  workdir: z.string().nullish(),
  reasoning_effort: z.string().nullish(),
  repeat: z.looseObject({ times: z.number().nullish(), completed: z.number().nullish() }).nullish(),
  failure_streak: z.number().nullish(),
  next_run_at: z.string().nullish(),
  last_run_at: z.string().nullish(),
  last_status: z.string().nullish(),
  last_error: z.string().nullish(),
  last_delivery_error: z.string().nullish(),
});

export type CronJob = z.infer<typeof CronJobSchema>;

const JobsFileSchema = z.looseObject({ jobs: z.array(z.unknown()).default([]) });

export type DeliveryTarget = { platform: string; chatId: string | null; threadId?: string | null };

/** Where a job's output goes: `origin`, `local`, `all`, a platform, or `platform:chat`, comma-separated. */
export function resolveDeliveryTargets(
  job: Pick<CronJob, "deliver" | "origin">,
  platforms: readonly string[],
  overrideDeliver?: string | null,
): DeliveryTarget[] {
  const out: DeliveryTarget[] = [];
  const add = (target: DeliveryTarget) => {
    if (!out.some((t) => t.platform === target.platform && t.chatId === target.chatId)) out.push(target);
  };
  const spec = overrideDeliver ?? job.deliver ?? "origin";
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "origin") {
      if (job.origin?.platform && job.origin.platform !== "local" && job.origin.chat_id) {
        add({ platform: job.origin.platform, chatId: job.origin.chat_id, threadId: job.origin.thread_id ? String(job.origin.thread_id) : null });
      } else {
        add({ platform: "local", chatId: null });
      }
      continue;
    }
    if (entry === "all") {
      for (const platform of platforms) add({ platform, chatId: null });
      continue;
    }
    const colon = entry.indexOf(":");
    if (colon === -1) add({ platform: entry, chatId: null });
    else add({ platform: entry.slice(0, colon), chatId: entry.slice(colon + 1) || null });
  }
  return out;
}

/** False only when the last non-empty line is JSON `{"wakeAgent": false}`. */
export function parseWakeGate(scriptOutput: string): boolean {
  const lines = scriptOutput.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const last = lines.at(-1);
  if (!last) return true;
  try {
    const parsed = JSON.parse(last.trim()) as unknown;
    return !(parsed && typeof parsed === "object" && (parsed as { wakeAgent?: unknown }).wakeAgent === false);
  } catch {
    return true;
  }
}

/** True when the response intentionally signals nothing to deliver. */
export function isSilentOutput(text: string): boolean {
  const trimmed = text.trim();
  return !trimmed || SILENT_RE.test(trimmed);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Simple bounded line diff for `monitor_script` change prompts. */
export function buildMonitorDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);
  const out = ["--- previous", "+++ current"];
  for (const line of oldLines) if (!newSet.has(line)) out.push(`- ${line}`);
  for (const line of newLines) if (!oldSet.has(line)) out.push(`+ ${line}`);
  const joined = out.join("\n");
  return joined.length > MAX_DIFF_CHARS ? `${joined.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated]` : joined;
}

function extractArchivedAnswer(archive: string): string | null {
  const idx = archive.lastIndexOf("## Response\n");
  const body = (idx >= 0 ? archive.slice(idx + "## Response\n".length) : archive).trim();
  if (!body || isSilentOutput(body)) return null;
  return body.length > MAX_CONTEXT_CHARS ? `${body.slice(0, MAX_CONTEXT_CHARS)}\n... [truncated]` : body;
}

/** Sends a job's output to one platform; `chatId` null means that platform's home channel. */
export type Deliverer = (target: DeliveryTarget, text: string, job: CronJob) => Promise<void>;

export type CronRunResult = { text: string; ok: boolean; skipped?: boolean; noChange?: boolean };

/** Runs a job's prompt through the agent. */
export type CronRunner = (job: CronJob, prompt: string) => Promise<CronRunResult>;

export type CronSchedulerOptions = {
  rootHome: string;
  run: CronRunner;
  /** Read at each delivery, so a platform that connects later is reachable. */
  deliverers?: Record<string, Deliverer> | (() => Record<string, Deliverer>);
  /** Loads a skill's SKILL.md text by name for jobs with `skills` / `skill`. */
  loadSkill?: (name: string) => string | null;
  /** For successful jobs with `attach_to_session`, called after non-silent output reaches a chat. */
  onAttachToSession?: (target: DeliveryTarget, text: string, job: CronJob) => Promise<void>;
  now?: () => Date;
  tickMs?: number;
  /** Jobs another Nako is still running; the clock leaves them alone. */
  skip?: (id: string) => boolean;
};

function iso(date: Date): string {
  return date.toISOString().replace("Z", "+00:00");
}

/** When a job runs next after `after`, or null when it won't run again. */
export function nextRunAfter(schedule: CronSchedule, after: Date, timeZone?: string | null): Date | null {
  if (schedule.kind === "cron") return nextCronTime(schedule.expr, after, timeZone);
  if (schedule.kind === "interval") return new Date(after.getTime() + schedule.minutes * 60_000);
  return null;
}

export class CronScheduler {
  readonly jobsPath: string;
  readonly #rootHome: string;
  readonly #run: CronRunner;
  readonly #liveDeliverers: () => Record<string, Deliverer>;
  readonly #loadSkill?: (name: string) => string | null;
  readonly #onAttachToSession?: (target: DeliveryTarget, text: string, job: CronJob) => Promise<void>;
  readonly #now: () => Date;
  readonly #tickMs: number;
  readonly #skip?: (id: string) => boolean;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking: Promise<string[]> | null = null;
  #stopped = false;
  readonly #runningJobs = new Set<string>();

  constructor(options: CronSchedulerOptions) {
    this.#rootHome = options.rootHome;
    this.jobsPath = join(options.rootHome, "cron", "jobs.json");
    this.#run = options.run;
    const deliverers = options.deliverers ?? {};
    this.#liveDeliverers = typeof deliverers === "function" ? deliverers : () => deliverers;
    this.#loadSkill = options.loadSkill;
    this.#onAttachToSession = options.onAttachToSession;
    this.#now = options.now ?? (() => new Date());
    this.#tickMs = options.tickMs ?? 30_000;
    this.#skip = options.skip;
  }

  start(): void {
    if (this.#timer) return;
    this.#stopped = false;
    this.#timer = setInterval(() => void this.tick(), this.#tickMs);
    void this.tick();
  }

  /** Fires nothing more, including the rest of a tick already running. */
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#stopped = true;
  }

  /** Ids of the jobs running now. */
  running(): string[] {
    return [...this.#runningJobs];
  }

  #readRaw(): { file: Record<string, unknown>; jobs: unknown[] } {
    if (!existsSync(this.jobsPath)) return { file: { jobs: [] }, jobs: [] };
    const parsed = JSON.parse(readFileSync(this.jobsPath, "utf8")) as unknown;
    if (Array.isArray(parsed)) return { file: { jobs: parsed }, jobs: parsed };
    const file = JobsFileSchema.parse(parsed);
    return { file, jobs: file.jobs };
  }

  listJobs(): CronJob[] {
    return this.#readRaw().jobs.flatMap((raw) => {
      const parsed = CronJobSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
  }

  findJob(idOrName: string): CronJob | null {
    const jobs = this.listJobs();
    return jobs.find((j) => j.id === idOrName) ?? jobs.find((j) => j.name === idOrName) ?? null;
  }

  setJobEnabled(idOrName: string, enabled: boolean): CronJob {
    const job = this.findJob(idOrName);
    if (!job) throw new Error(`No cron job "${idOrName}"`);
    this.#update(job.id, (raw) => {
      raw.enabled = enabled;
      raw.state = enabled ? "scheduled" : "paused";
      if (enabled) {
        const next = nextRunAfter(job.schedule, this.#now(), job.timezone);
        if (next) raw.next_run_at = iso(next);
      }
    });
    return this.findJob(job.id)!;
  }

  /** Rewrites one job in place (by id), keeping every field this code doesn't know. */
  #update(id: string, change: (job: Record<string, unknown>) => void): void {
    const { file, jobs } = this.#readRaw();
    const job = jobs.find((j): j is Record<string, unknown> => !!j && typeof j === "object" && (j as { id?: unknown }).id === id);
    if (!job) return;
    change(job);
    file.updated_at = iso(this.#now());
    mkdirSync(join(this.#rootHome, "cron"), { recursive: true, mode: 0o700 });
    const tmp = `${this.jobsPath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.jobsPath);
  }

  #isDue(job: CronJob, now: Date): boolean {
    if (job.enabled === false || job.state === "paused" || job.state === "completed") return false;
    if (job.schedule.kind === "once") {
      const at = Date.parse(job.next_run_at ?? job.schedule.run_at);
      return Number.isFinite(at) && at <= now.getTime() && !job.last_run_at;
    }
    if (job.next_run_at) {
      const at = Date.parse(job.next_run_at);
      if (Number.isFinite(at)) return at <= now.getTime();
    }
    if (job.schedule.kind === "cron") return cronMatches(job.schedule.expr, now, job.timezone) && !this.#ranThisMinute(job, now);
    const last = job.last_run_at ? Date.parse(job.last_run_at) : Number.NaN;
    return !Number.isFinite(last) || last + job.schedule.minutes * 60_000 <= now.getTime();
  }

  #ranThisMinute(job: CronJob, now: Date): boolean {
    if (!job.last_run_at) return false;
    const last = new Date(job.last_run_at);
    return Math.floor(last.getTime() / 60_000) === Math.floor(now.getTime() / 60_000);
  }

  /** Fires every due job once; returns the ids that ran. A tick already running is joined. */
  tick(): Promise<string[]> {
    if (!this.#ticking) {
      this.#ticking = this.#tick().finally(() => {
        this.#ticking = null;
      });
    }
    return this.#ticking;
  }

  async #tick(): Promise<string[]> {
    const now = this.#now();
    let jobs: CronJob[];
    try {
      jobs = this.listJobs();
    } catch (error) {
      console.error(`cron: can't read ${this.jobsPath}`, error);
      return [];
    }
    const fired: string[] = [];
    for (const job of jobs) {
      let due = false;
      try {
        due = this.#isDue(job, now);
      } catch (error) {
        console.error(`cron: job ${job.id} has a bad schedule`, error);
      }
      if (!due || this.#skip?.(job.id)) continue;
      if (this.#stopped) break;
      await this.runJob(job, now);
      fired.push(job.id);
    }
    return fired;
  }

  #latestOutputFor(jobId: string): string | null {
    const dir = join(this.#rootHome, "cron", "output", jobId);
    if (!existsSync(dir)) return null;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && f !== MONITOR_SNAPSHOT_FILE)
      .toSorted()
      .toReversed();
    for (const file of files) {
      const text = readFileSync(join(dir, file), "utf8");
      const answer = extractArchivedAnswer(text);
      if (answer) return answer;
    }
    return null;
  }

  #archiveRun(job: CronJob, now: Date, text: string): void {
    const dir = join(this.#rootHome, "cron", "output", job.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const header = `# Cron Job: ${job.name ?? job.id}\n\n**Job ID:** ${job.id}\n**Run Time:** ${iso(now)}\n\n## Response\n\n`;
    writeFileSync(join(dir, `${iso(now).replaceAll(":", "-")}.md`), `${header}${text}\n`, { mode: 0o600 });
  }

  #buildPrompt(job: CronJob, extraBlocks: string[]): string {
    const sections: string[] = [];
    const skillNames = Array.isArray(job.skills)
      ? job.skills
      : typeof job.skills === "string"
        ? [job.skills]
        : job.skill
          ? [job.skill]
          : [];
    if (this.#loadSkill) {
      for (const name of skillNames) {
        const content = this.#loadSkill(name);
        if (content) sections.push(`## Preloaded Skill: ${name}\n\n${content}`);
      }
    }
    const allJobs = (job.context_from?.length ?? 0) > 0 ? this.listJobs() : [];
    for (const ref of job.context_from ?? []) {
      const targetId = ref === "self" ? job.id : (allJobs.find((j) => j.id === ref || j.name === ref)?.id ?? ref);
      const prev = this.#latestOutputFor(targetId);
      if (prev) {
        const heading = ref === "self" ? "Previous Run Output (self)" : `Upstream Job Output (${ref})`;
        sections.push(`## ${heading}\n\n\`\`\`\n${prev}\n\`\`\``);
      }
    }
    sections.push(...extraBlocks.filter((b) => b.trim().length > 0));
    if (job.prompt?.trim()) sections.push(job.prompt.trim());
    if (resolveDeliveryTargets(job, Object.keys(this.#liveDeliverers())).some(t => t.platform === "slack")) sections.push(slackSilenceHint);
    return sections.join("\n\n");
  }

  async #checkMonitor(job: CronJob): Promise<{ skip: boolean; block?: string; commit?: { hash: string; output: string } }> {
    if (!job.monitor_script) return { skip: false };
    const monOut = await this.#runScript(job.monitor_script, job.workdir ?? undefined);
    const hash = sha256(monOut);
    const prevHash = job.monitor_state?.hash ?? null;
    if (prevHash && prevHash === hash) return { skip: true };
    const snapPath = join(this.#rootHome, "cron", "output", job.id, MONITOR_SNAPSHOT_FILE);
    const prevOutput = existsSync(snapPath) ? readFileSync(snapPath, "utf8") : "";
    const capped = monOut.length > MAX_CONTEXT_CHARS ? `${monOut.slice(0, MAX_CONTEXT_CHARS)}\n... [output truncated]` : monOut;
    const diff = prevHash ? buildMonitorDiff(prevOutput, monOut) : "";
    const block = diff
      ? `## MONITOR CHANGE DETECTED\n\n### Diff\n\`\`\`diff\n${diff}\n\`\`\`\n\n### Current Output\n\`\`\`\n${capped}\n\`\`\``
      : `## MONITOR INITIAL SNAPSHOT\n\n\`\`\`\n${capped}\n\`\`\``;
    return { skip: false, block, commit: { hash, output: monOut } };
  }

  async #deliverResult(job: CronJob, now: Date, result: CronRunResult): Promise<string[]> {
    const silent = result.ok && isSilentOutput(result.text);
    if (silent || !result.text.trim()) return [];
    this.#archiveRun(job, now, result.text);
    const deliveryErrors: string[] = [];
    const deliverSpec = !result.ok && job.failure_deliver ? job.failure_deliver : undefined;
    for (const target of resolveDeliveryTargets(job, Object.keys(this.#liveDeliverers()), deliverSpec)) {
      if (target.platform === "local") continue;
      try {
        await this.#deliver(target, result.text, job, now);
        if (job.attach_to_session && result.ok && this.#onAttachToSession) {
          await this.#onAttachToSession(target, result.text, job).catch(() => undefined);
        }
      } catch (error) {
        deliveryErrors.push(`${target.platform}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return deliveryErrors;
  }

  /** Runs one job now, delivers its output, and records how it went. */
  async runJob(job: CronJob, now = this.#now()): Promise<CronRunResult> {
    this.#runningJobs.add(job.id);
    try { return await this.#runJob(job, now); }
    finally { this.#runningJobs.delete(job.id); }
  }

  async #runJob(job: CronJob, now: Date): Promise<CronRunResult> {
    let result: CronRunResult;
    let monitorCommit: { hash: string; output: string } | null = null;
    try {
      const monitor = await this.#checkMonitor(job);
      if (monitor.skip) {
        const res: CronRunResult = { text: "", ok: true, noChange: true };
        this.#recordOutcome(job, now, res, [], null);
        return res;
      }
      monitorCommit = monitor.commit ?? null;
      const scriptOutput = job.script ? await this.#runScript(job.script, job.workdir ?? undefined) : null;
      if (scriptOutput !== null && !parseWakeGate(scriptOutput)) {
        const res: CronRunResult = { text: "", ok: true, skipped: true };
        this.#recordOutcome(job, now, res, [], monitorCommit);
        return res;
      }
      if (job.no_agent) {
        result = { text: scriptOutput ?? "", ok: true };
      } else {
        const extraBlocks = [monitor.block ?? "", scriptOutput ?? ""].filter(Boolean);
        result = await this.#run(job, this.#buildPrompt(job, extraBlocks));
      }
    } catch (error) {
      result = { text: `Cron job "${job.name ?? job.id}" failed: ${error instanceof Error ? error.message : String(error)}`, ok: false };
    }

    const deliveryErrors = await this.#deliverResult(job, now, result);
    this.#recordOutcome(job, now, result, deliveryErrors, result.ok ? monitorCommit : null);
    return result;
  }

  #recordOutcome(
    job: CronJob,
    now: Date,
    result: CronRunResult,
    deliveryErrors: string[],
    monitorCommit: { hash: string; output: string } | null,
  ): void {
    const finishedAt = this.#now();
    if (monitorCommit) {
      const dir = join(this.#rootHome, "cron", "output", job.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, MONITOR_SNAPSHOT_FILE), monitorCommit.output, { mode: 0o600 });
    }
    this.#update(job.id, (raw) => {
      const repeat = (raw.repeat && typeof raw.repeat === "object" ? raw.repeat : {}) as { times?: number | null; completed?: number | null };
      const completed = (repeat.completed ?? 0) + 1;
      raw.repeat = { ...repeat, completed };
      raw.last_run_at = iso(now);
      raw.last_status = result.noChange ? "no_change" : result.skipped ? "skipped" : result.ok ? "ok" : "error";
      raw.last_error = result.ok ? null : result.text;
      raw.last_delivery_error = deliveryErrors.length > 0 ? deliveryErrors.join("; ") : null;
      raw.failure_streak = result.ok ? 0 : (typeof raw.failure_streak === "number" ? raw.failure_streak : 0) + 1;
      if (monitorCommit) {
        raw.monitor_state = { hash: monitorCommit.hash, last_changed_at: iso(now) };
      }
      const next = nextRunAfter(job.schedule, job.schedule.kind === "interval" ? finishedAt : now, job.timezone);
      const exhausted = typeof repeat.times === "number" && completed >= repeat.times;
      if (next === null || exhausted) {
        raw.enabled = false;
        raw.state = "completed";
        raw.next_run_at = null;
      } else {
        raw.next_run_at = iso(next);
      }
    });
  }

  async #deliver(target: DeliveryTarget, text: string, job: CronJob, now: Date): Promise<void> {
    if (target.platform === "local") {
      this.#archiveRun(job, now, text);
      return;
    }
    const deliverer = this.#liveDeliverers()[target.platform];
    if (!deliverer) throw new Error(`${target.platform} isn't connected`);
    await deliverer(target, text, job);
  }

  async #runScript(script: string, workdir?: string): Promise<string> {
    const path = isAbsolute(script) ? script : join(this.#rootHome, "scripts", script);
    if (!existsSync(path)) throw new Error(`The job's script ${path} doesn't exist`);
    const ext = extname(path);
    const cmd = ext === ".py" ? ["python3", path] : ext === ".sh" ? ["bash", path] : [path];
    const cwd = workdir && existsSync(workdir) && statSync(workdir).isDirectory() ? workdir : this.#rootHome;
    const fileEnv = loadEnv(this.#rootHome);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const [k, v] of Object.entries(fileEnv)) if (v !== undefined) env[k] = v;
    env.HERMES_HOME = this.#rootHome;
    env["NAKO_HOME"] = this.#rootHome;
    const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: SCRIPT_TIMEOUT_MS });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`${script} exited ${code}: ${stderr.trim().slice(-500)}`);
    return stdout.trim();
  }
}
