/** Host memory and rolling-window CPU load, read from Linux `/proc`. */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { trimLines } from "../errors.ts";

export const WARN_AT = 75;
export const WINDOW = 60.0;

export type Load = {
  memory: { used: number; total: number; percent: number };
  cpu: { percent: number | null };
  warn_at: number;
};

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
}

export class MachineLoad {
  readonly proc: string;
  readonly clock: () => number;
  readonly window: number;
  readonly samples: Array<[number, number, number]> = [];

  constructor(proc = "/proc", { clock = () => performance.now() / 1000, window = WINDOW }: { clock?: () => number; window?: number } = {}) {
    this.proc = proc;
    this.clock = clock;
    this.window = window;
    if (this.available) {
      this.samples.push([clock(), ...this.cpuCounters()]);
    }
  }

  get available(): boolean {
    return isFile(join(this.proc, "meminfo")) && isFile(join(this.proc, "stat"));
  }

  private memory() {
    const info = new Map<string, number>();
    for (const line of trimLines(readText(join(this.proc, "meminfo")))) {
      const colon = line.indexOf(":");
      const key = colon < 0 ? line : line.slice(0, colon);
      const parts = (colon < 0 ? "" : line.slice(colon + 1)).trim().split(/\s+/).filter(Boolean);
      if (parts.length) info.set(key, Number(parts[0]!) * 1024);
    }
    const total = info.get("MemTotal");
    if (total === undefined) throw new Error("missing MemTotal in /proc/meminfo");
    const used = total - (info.get("MemAvailable") ?? info.get("MemFree") ?? 0);
    return { used, total, percent: total ? Math.round((100 * used) / total) : 0 };
  }

  private cpuCounters(): [number, number] {
    for (const line of trimLines(readText(join(this.proc, "stat")))) {
      if (!line.startsWith("cpu ")) continue;
      const values = line.trim().split(/\s+/).slice(1).map(Number);
      if (values.length < 4) throw new Error("malformed cpu line in /proc/stat");
      const idle = values[3]! + (values[4] ?? 0);
      const total = values.slice(0, 8).reduce((a, b) => a + b, 0);
      return [total - idle, total];
    }
    throw new Error("no cpu line in /proc/stat");
  }

  read(): Load {
    const now = this.clock();
    const [busy, total] = this.cpuCounters();
    this.samples.push([now, busy, total]);
    while (this.samples.length > 2 && this.samples[1]![0] <= now - this.window) this.samples.shift();
    const [, busy0, total0] = this.samples[0]!;
    const spent = total - total0;
    const cpu = spent > 0 ? Math.round((100 * (busy - busy0)) / spent) : null;
    return { memory: this.memory(), cpu: { percent: cpu }, warn_at: WARN_AT };
  }
}
