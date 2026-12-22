/** Checking for and triggering installed Nako release updates. */
import { homedir } from "node:os";
import { join } from "node:path";
import { BadRequestError, isRecord, trimLines } from "../errors.ts";
import { readText } from "./machine_load.ts";
import { isOSError, isTimeout, runProcess, type Runner } from "./process.ts";

export const CHECK_EVERY = 55;
export const START_GRACE = 15;
export const RUN_TIMEOUT = 60;
export const FETCH_TIMEOUT = 10;
const ACTIVE_STATES = ["activating", "active", "reloading"];

export function releaseRoot(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "nako");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "nako");
}

const NIGHTLY = /\.([0-9a-f]{7,40})$/;
export function ref(version: string): string {
  const nightly = NIGHTLY.exec(version.trim());
  return nightly ? nightly[1]! : `v${version}`;
}

const REPO = /^repo=https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/releases/m;

export type Run = (argv: string[]) => Promise<[number, string]>;
export type Fetch = (url: string) => unknown;

export const runWith = (runner: Runner = runProcess): Run => async (argv) => {
  try {
    const done = await runner(argv, RUN_TIMEOUT, { capture: "text" });
    return [done.returncode, done.stdout ?? ""];
  } catch (error) {
    if (isOSError(error) || isTimeout(error)) return [1, (error as Error).message];
    throw error;
  }
};
export const run: Run = runWith();

export type Get = (url: string, accept: string, timeout: number) => Promise<Response>;
const realGet: Get = (url, accept, timeout) => fetch(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(timeout * 1000) });

export const fetchWith = (get: Get = realGet): Fetch => async (url) => {
  const response = await get(url, "application/vnd.github+json", FETCH_TIMEOUT);
  if (!response.ok) throw new Error(`HTTP Error ${response.status}: ${response.statusText}`);
  return response.json();
};
export const fetchJson: Fetch = fetchWith();

export type View = {
  installed: string | null;
  latest: string | null;
  available: boolean;
  updating: boolean;
  error: string | null;
  changes: string[] | null;
};

type Options = { run?: Run; fetch?: Fetch; platform?: string; clock?: () => number };

export class ReleaseUpdate {
  readonly root: string;
  readonly run: Run;
  readonly fetch: Fetch;
  readonly platform: string;
  readonly clock: () => number;
  readonly notes = new Map<string, string[]>();
  latest: string | null = null;
  checked: number | null = null;
  error: string | null = null;
  target: string | null = null;
  started: number | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string | null = null, { run: runner = run, fetch = fetchJson, platform = process.platform, clock = () => performance.now() / 1000 }: Options = {}) {
    this.root = root || releaseRoot();
    this.run = runner;
    this.fetch = fetch;
    this.platform = platform;
    this.clock = clock;
  }

  private locked<T>(body: () => Promise<T>): Promise<T> {
    const next = this.queue.then(body, body);
    this.queue = next.catch(() => {});
    return next;
  }

  installed(): string | null {
    try {
      return readText(join(this.root, "current/VERSION")).trim() || null;
    } catch {
      return null;
    }
  }

  private repo(): string | null {
    let script: string;
    try {
      script = readText(join(this.root, "current/scripts/install.sh"));
    } catch {
      return null;
    }
    return REPO.exec(script)?.[1] ?? null;
  }

  private async changes(installed: string, latest: string): Promise<string[] | null> {
    const key = JSON.stringify([installed, latest]);
    if (!this.notes.has(key)) {
      const repo = this.repo();
      if (repo === null) return null;
      const url = `https://api.github.com/repos/${repo}/compare/${ref(installed)}...${ref(latest)}`;
      let body: unknown;
      try {
        body = await this.fetch(url);
      } catch {
        return null;
      }
      if (!isRecord(body) || !Array.isArray(body.commits)) return null;
      const titles = body.commits
        .map((c) => (isRecord(c) && isRecord(c.commit) && typeof c.commit.message === "string" ? c.commit.message.split("\n")[0]! : ""))
        .filter((t) => t && !t.startsWith("Merge "));
      this.notes.set(key, titles.reverse());
    }
    return this.notes.get(key)!;
  }

  private commands(): { check: string[]; start: string[][]; running: string[] } {
    const script = join(this.root, "current/scripts");
    if (this.platform === "win32") {
      return {
        check: ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(script, "install.ps1"), "-Check"],
        start: [["schtasks", "/Run", "/TN", "nako-update"]],
        running: ["schtasks", "/Query", "/TN", "nako-update", "/FO", "CSV", "/NH"],
      };
    }
    const check = ["bash", join(script, "install.sh"), "--check"];
    if (this.platform === "darwin") {
      const uid = process.getuid!();
      const job = `gui/${uid}/bot.nako.update`;
      const plist = join(process.env.HOME ?? homedir(), "Library/LaunchAgents/bot.nako.update.plist");
      return { check, start: [["launchctl", "bootstrap", `gui/${uid}`, plist], ["launchctl", "kickstart", job]], running: ["launchctl", "print", job] };
    }
    return {
      check,
      start: [["systemctl", "--user", "start", "--no-block", "nako-update.service"]],
      running: ["systemctl", "--user", "is-active", "nako-update.service"],
    };
  }

  private async jobRunning(): Promise<boolean> {
    const [code, out] = await this.run(this.commands().running);
    if (this.platform === "win32") return out.includes("Running");
    if (this.platform === "darwin") return code === 0 && out.includes("state = running");
    return ACTIVE_STATES.includes(out.trim());
  }

  private async check() {
    const [code, out] = await this.run(this.commands().check);
    const lines = trimLines(out.trim());
    const version = code === 0 && lines.length ? lines.at(-1)!.trim() : null;
    if (version) this.latest = version;
    this.checked = this.clock();
  }

  private async view_(updating: boolean): Promise<View> {
    const installed = this.installed();
    const available = Boolean(this.latest && this.latest !== installed);
    return {
      installed,
      latest: updating ? this.target : this.latest,
      available,
      updating,
      error: this.error,
      changes: available && !updating ? await this.changes(installed!, this.latest!) : null,
    };
  }

  async view(fresh = false): Promise<View | null> {
    if (this.installed() === null) return null;
    return this.locked(async () => {
      let finished = false;
      if (this.target !== null) {
        if (this.clock() - this.started! < START_GRACE || (await this.jobRunning())) return this.view_(true);
        finished = true;
      }
      if (fresh || this.checked === null || this.clock() - this.checked >= CHECK_EVERY) await this.check();
      if (finished) {
        const installed = this.installed();
        if (installed !== this.target) this.error = `The update to ${this.target} didn't finish. Still on ${installed ?? "unknown"}.`;
        this.target = null;
      }
      return this.view_(false);
    });
  }

  async start(): Promise<View> {
    if (this.installed() === null) throw new BadRequestError("This portal doesn't run from an installed release");
    const view = await this.view();
    if (view === null) throw new BadRequestError("This portal doesn't run from an installed release");
    if (view.updating) return view;
    if (!view.available) throw new BadRequestError("Already up to date");
    return this.locked(async () => {
      let code = 0, out = "";
      for (const argv of this.commands().start) [code, out] = await this.run(argv);
      if (code !== 0) throw new BadRequestError(`Couldn't start the update${out.trim() ? `: ${out.trim()}` : ""}`);
      this.target = this.latest;
      this.started = this.clock();
      this.error = null;
      return this.view_(true);
    });
  }
}
