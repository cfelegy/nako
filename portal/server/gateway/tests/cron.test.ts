import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cronMatches, CronScheduler, type DeliveryTarget, nextCronTime } from "../cron/scheduler.ts";
import { slackSilenceHint } from "../transports/slack-silence.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// Local-time dates, so the checks hold in any timezone. November 27 2026 is a Friday.
const at = (month: number, day: number, hour: number, minute: number) => new Date(2026, month - 1, day, hour, minute);

describe("cron expressions", () => {
  test("match the minutes standard cron fires in", () => {
    const cases: Array<[string, Date, boolean]> = [
      ["0 17 * * *", at(11, 27, 17, 0), true],
      ["0 17 * * *", at(11, 27, 17, 1), false],
      ["*/15 * * * *", at(11, 27, 9, 45), true],
      ["*/15 * * * *", at(11, 27, 9, 50), false],
      ["0 9-17/4 * * *", at(11, 27, 13, 0), true],
      ["0 9-17/4 * * *", at(11, 27, 15, 0), false],
      ["30 8 * * mon-fri", at(11, 27, 8, 30), true],
      ["30 8 * * mon-fri", at(11, 28, 8, 30), false],
      ["0 0 * * 7", at(11, 29, 0, 0), true],
      ["0 0 1,15 jan,nov *", at(11, 15, 0, 0), true],
      ["0 0 1,15 jan,nov *", at(12, 15, 0, 0), false],
      // Both day fields restricted: either one matching fires (the 1st, or any Friday).
      ["0 12 1 * fri", at(11, 27, 12, 0), true],
      ["0 12 1 * fri", at(12, 1, 12, 0), true],
      ["0 12 1 * fri", at(11, 26, 12, 0), false],
      ["@daily", at(11, 27, 0, 0), true],
    ];
    for (const [expr, date, expected] of cases) {
      expect([expr, date.toString(), cronMatches(expr, date)]).toEqual([expr, date.toString(), expected]);
    }
    expect(() => cronMatches("61 * * * *", at(11, 27, 0, 0))).toThrow(/out of range/);
    expect(() => cronMatches("* * *", at(11, 27, 0, 0))).toThrow(/5 fields/);
  });

  test("find the next minute they fire", () => {
    expect(nextCronTime("0 17 * * *", at(11, 27, 17, 0))).toEqual(at(11, 28, 17, 0));
    expect(nextCronTime("0 17 * * *", at(11, 27, 16, 59))).toEqual(at(11, 27, 17, 0));
    expect(nextCronTime("30 8 * * mon-fri", at(11, 27, 9, 0))).toEqual(at(11, 30, 8, 30));
    expect(nextCronTime("0 0 29 2 *", at(11, 27, 0, 0))).toEqual(new Date(2028, 1, 29, 0, 0));
  });
});

describe("CronScheduler", () => {
  test("fires due jobs once, routes their output, and records the run in jobs.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-cron-"));
    dirs.push(home);
    mkdirSync(join(home, "cron"));
    mkdirSync(join(home, "scripts"));
    writeFileSync(join(home, "scripts", "watch.sh"), "echo 'new mail: 2'\n");
    const now = at(11, 27, 17, 0);
    const past = new Date(now.getTime() - 60_000).toISOString();
    const future = new Date(now.getTime() + 3_600_000).toISOString();
    const jobs = [
      {
        id: "daily",
        name: "news",
        prompt: "summarize the news",
        schedule: { kind: "cron", expr: "0 17 * * *", display: "0 17 * * *" },
        enabled: true,
        state: "scheduled",
        deliver: "origin,portal",
        origin: { platform: "slack", chat_id: "C123", chat_name: "news" },
        next_run_at: past,
        repeat: { times: null, completed: 4 },
        custom_field: { kept: true },
      },
      {
        id: "watch",
        prompt: "alert me",
        script: "watch.sh",
        schedule: { kind: "interval", minutes: 15 },
        enabled: true,
        deliver: "discord:D9,local",
        next_run_at: past,
      },
      { id: "later", prompt: "not yet", schedule: { kind: "interval", minutes: 30 }, enabled: true, next_run_at: future },
      { id: "paused", prompt: "never", schedule: { kind: "cron", expr: "* * * * *" }, enabled: false, next_run_at: past },
      { id: "remind", prompt: "stretch", schedule: { kind: "once", run_at: past }, enabled: true, deliver: "telegram" },
    ];
    writeFileSync(join(home, "cron", "jobs.json"), JSON.stringify({ jobs, updated_at: past }));

    const delivered: Array<{ target: DeliveryTarget; text: string }> = [];
    const record = (target: DeliveryTarget, text: string) => {
      delivered.push({ target, text });
      return Promise.resolve();
    };
    const scheduler = new CronScheduler({
      rootHome: home,
      now: () => now,
      run: (_job, prompt) => Promise.resolve({ text: `ran: ${prompt}`, ok: true }),
      deliverers: { slack: record, portal: record, discord: record },
    });

    expect((await scheduler.tick()).toSorted()).toEqual(["daily", "remind", "watch"]);

    expect(delivered).toEqual([
      { target: { platform: "slack", chatId: "C123", threadId: null }, text: `ran: summarize the news\n\n${slackSilenceHint}` },
      { target: { platform: "portal", chatId: null }, text: `ran: summarize the news\n\n${slackSilenceHint}` },
      { target: { platform: "discord", chatId: "D9" }, text: "ran: new mail: 2\n\nalert me" },
    ]);
    const localDir = join(home, "cron", "output", "watch");
    const archived = readdirSync(localDir).map((f) => readFileSync(join(localDir, f), "utf8"));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toContain("## Response\n\nran: new mail: 2\n\nalert me\n");

    const saved = JSON.parse(readFileSync(join(home, "cron", "jobs.json"), "utf8")) as { jobs: Array<Record<string, unknown>> };
    const byId = Object.fromEntries(saved.jobs.map((j) => [j.id, j]));
    expect(byId.daily).toMatchObject({
      next_run_at: at(11, 28, 17, 0).toISOString().replace("Z", "+00:00"),
      repeat: { times: null, completed: 5 },
      last_status: "ok",
      custom_field: { kept: true },
    });
    expect(byId.watch!.next_run_at).toBe(new Date(now.getTime() + 15 * 60_000).toISOString().replace("Z", "+00:00"));
    expect(byId.remind).toMatchObject({ enabled: false, state: "completed", next_run_at: null, last_delivery_error: "telegram: telegram isn't connected" });
    expect(byId.later!.next_run_at).toBe(future);
    expect(byId.paused!.last_run_at).toBeUndefined();

    delivered.length = 0;
    expect(await scheduler.tick()).toEqual([]);
    expect(delivered).toEqual([]);
  });

  test("records a failed run and a failing script as errors without stopping the job", async () => {
    const home = mkdtempSync(join(tmpdir(), "nako-cron-"));
    dirs.push(home);
    mkdirSync(join(home, "cron"));
    const now = at(11, 27, 8, 0);
    const jobs = [
      { id: "broken", prompt: "x", schedule: { kind: "cron", expr: "0 8 * * *" }, enabled: true, deliver: "local" },
      { id: "noscript", prompt: "y", script: "missing.py", schedule: { kind: "interval", minutes: 5 }, enabled: true, deliver: "local" },
    ];
    writeFileSync(join(home, "cron", "jobs.json"), JSON.stringify({ jobs }));
    const scheduler = new CronScheduler({
      rootHome: home,
      now: () => now,
      run: () => Promise.reject(new Error("provider down")),
    });

    expect((await scheduler.tick()).toSorted()).toEqual(["broken", "noscript"]);
    const saved = JSON.parse(readFileSync(join(home, "cron", "jobs.json"), "utf8")) as { jobs: Array<Record<string, unknown>> };
    expect(saved.jobs.map((j) => [j.id, j.last_status, j.enabled])).toEqual([
      ["broken", "error", true],
      ["noscript", "error", true],
    ]);
    expect(String(saved.jobs[0]!.last_error)).toContain("provider down");
    expect(String(saved.jobs[1]!.last_error)).toContain("missing.py");
    expect(existsSync(join(home, "cron", "output", "broken"))).toBe(true);
  });
});
