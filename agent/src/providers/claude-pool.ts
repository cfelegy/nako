import type { Credential } from "./auth.ts";

export type UsageWindow = { label: string; used_percent: number; resets_at: string | null; scope?: string };
type Limit = { kind?: string; percent?: number; resets_at?: string; scope?: { model?: { id?: string; display_name?: string } } };
type Limits = { limits?: Limit[] } & Record<string, unknown>;

// Account-wide limits get the names the usage page knows; anything else keeps its raw name.
const LIMIT_LABELS: Record<string, string> = { session: "Current session", weekly_all: "Current week", weekly_scoped: "Current week", five_hour: "Current session",
  seven_day: "Current week", seven_day_opus: "Current week", seven_day_sonnet: "Current week" };

export function usageWindows(raw: Limits): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const row of raw.limits ?? []) {
    if (typeof row.percent !== "number") continue;
    windows.push({ label: (row.kind && LIMIT_LABELS[row.kind]) || row.kind?.replaceAll("_", " ") || "Plan usage", used_percent: row.percent,
      resets_at: row.resets_at ?? null, scope: row.scope?.model?.id || row.scope?.model?.display_name });
  }
  if (!windows.length) {
    for (const key of ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"]) {
      const entry = raw[key] as { utilization?: number; resets_at?: string } | null;
      if (typeof entry?.utilization === "number") windows.push({ label: LIMIT_LABELS[key] ?? key.replaceAll("_", " "), used_percent: entry.utilization,
        resets_at: entry.resets_at ?? null, scope: key.split("_")[2] });
    }
  }
  return windows;
}

type Probe = (account: Credential) => Promise<UsageWindow[]>;
type Snapshot = { until: number; windows: Promise<UsageWindow[]> };

export class ClaudePool {
  readonly #cache = new Map<string, Snapshot>();
  readonly #cooldowns = new Map<string, number>();
  readonly #lastUsed = new Map<string, number>();
  #sequence = 0;

  constructor(readonly probe: Probe, readonly now = Date.now) {}

  windows(account: Credential): Promise<UsageWindow[]> {
    const cached = this.#cache.get(account.source);
    if (cached && cached.until > this.now()) return cached.windows;
    const until = this.now() + 60_000;
    const snapshot = { until, windows: this.probe(account).catch(() => []) };
    this.#cache.set(account.source, snapshot);
    void snapshot.windows.then(windows => {
      for (const window of windows) {
        const reset = Date.parse(window.resets_at ?? "");
        if (reset > this.now()) snapshot.until = Math.min(snapshot.until, reset);
      }
      return snapshot.until;
    });
    return snapshot.windows;
  }

  async candidates(accounts: Credential[], model: string, reserve = false): Promise<Credential[]> {
    const target = model.toLowerCase().replace(/\[1m\]$/, "");
    const scored = await Promise.all(accounts.map(async account => {
      const windows = await this.windows(account);
      const relevant = windows.filter(w => {
        if (!w.scope) return true;
        const name = w.scope.toLowerCase().replace(/[ .]+/g, "-").replace(/^claude-/, "");
        return target === "claude-" + name || target.startsWith("claude-" + name + "-");
      });
      const score = relevant.length ? Math.max(...relevant.map(w => w.used_percent)) : null;
      return { account, score };
    }));
    const eligible = scored.filter(({ account, score }) => (score === null || score < 100) &&
      (this.#cooldowns.get(account.source + ":" + target) ?? 0) <= this.now() &&
      (this.#cooldowns.get(account.source) ?? 0) <= this.now());
    const ranked = eligible.toSorted((a,b) => ((a.score ?? Infinity) - (b.score ?? Infinity)) ||
      ((this.#lastUsed.get(a.account.source) ?? 0) - (this.#lastUsed.get(b.account.source) ?? 0))).map(row => row.account);
    if (reserve && ranked[0]) this.used(ranked[0]);
    return ranked;
  }

  used(account: Credential) { this.#lastUsed.set(account.source, ++this.#sequence); }

  failed(account: Credential, model: string, status: number) {
    const key = status === 401 ? account.source : account.source + ":" + model.toLowerCase().replace(/\[1m\]$/, "");
    this.#cooldowns.set(key, this.now() + 60_000);
    this.#cache.delete(account.source);
  }

  invalidateAccount(source: string) {
    this.#cache.delete(source);
    for (const key of this.#cooldowns.keys()) {
      if (key === source || key.startsWith(source + ":")) this.#cooldowns.delete(key);
    }
  }

  invalidate() { this.#cache.clear(); this.#cooldowns.clear(); }
}
