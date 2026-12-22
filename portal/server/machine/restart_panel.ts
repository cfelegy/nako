/** Owner-initiated local gateway restart plan and watchdog. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { BadRequestError, isRecord } from "../errors.ts";

export const PLAN_KEY = "gateway_restart_plan";
export const RECONNECT_TIMEOUT = 30;
export const RECONNECT_POLL = 0.25;
export const RESTART_TIMEOUT = 300;
export const WATCH_EVERY = 1;
export const RESTART_FAILED = "A new gateway did not reconnect within five minutes. Check the gateway before retrying.";

export type RestartPlan = {
  phase: string;
  instance?: unknown;
  started?: number;
  error?: string;
  threads: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

export type Backend = {
  restart_work(): Promise<unknown>;
  restart_thread(row: unknown, resume: boolean | "check"): Promise<unknown>;
  gateway_handoff(): Promise<unknown>;
};

export type PanelPortal = {
  store: { meta(key: string, fallback?: unknown): unknown; setMeta(key: string, value: unknown): void };
  hub: { connected: unknown; backend: Backend };
  ops: { running(): boolean; start(kind: string): Promise<unknown> } | null;
};

export type PanelClock = { now?: () => number; monotonic?: () => number; sleep?: (seconds: number) => Promise<void> };

export class RestartPanel {
  readonly portal: PanelPortal;
  readonly now: () => number;
  readonly monotonic: () => number;
  readonly sleep: (seconds: number) => Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private watching: { stopped: boolean; done: Promise<void> } | null = null;

  constructor(portal: PanelPortal, { now = () => Date.now() / 1000, monotonic = () => performance.now() / 1000, sleep = (s) => Bun.sleep(s * 1000) }: PanelClock = {}) {
    this.portal = portal;
    this.now = now;
    this.monotonic = monotonic;
    this.sleep = sleep;
  }

  private locked<T>(body: () => Promise<T>): Promise<T> {
    const next = this.queue.then(body, body);
    this.queue = next.catch(() => {});
    return next;
  }

  plan(): RestartPlan {
    const raw = this.portal.store.meta(PLAN_KEY, { phase: "idle", threads: {} });
    if (isRecord(raw)) {
      return {
        ...raw,
        phase: typeof raw.phase === "string" ? raw.phase : "idle",
        threads: isRecord(raw.threads) ? (raw.threads as Record<string, Record<string, unknown>>) : {},
      };
    }
    return { phase: "idle", threads: {} };
  }

  save(plan: RestartPlan) {
    this.portal.store.setMeta(PLAN_KEY, plan);
  }

  lifecycle(): () => Promise<void> {
    const state = { stopped: false, done: Promise.resolve() };
    state.done = Promise.resolve().then(() => this.watch(() => state.stopped)).catch(() => {});
    this.watching = state;
    return async () => {
      state.stopped = true;
      await state.done;
      if (this.watching === state) this.watching = null;
    };
  }

  async snapshot(): Promise<Record<string, unknown> | null> {
    if (!this.portal.hub.connected) return null;
    const result = await this.portal.hub.backend.restart_work();
    return isRecord(result) ? result : null;
  }

  async reconnected(timeout = RECONNECT_TIMEOUT): Promise<Record<string, unknown> | null> {
    const deadline = this.monotonic() + timeout;
    while (this.monotonic() < deadline) {
      try {
        const live = await this.snapshot();
        if (live !== null) return live;
      } catch (error) {
        if (!(error instanceof LinkConnectionError)) throw error;
      }
      await this.sleep(RECONNECT_POLL);
    }
    return null;
  }

  request(body: unknown): Promise<Record<string, unknown>> {
    return this.locked(async () => {
      let plan = this.plan();
      let live = await this.snapshot();
      if (this.portal.ops === null && !(live && live.rolling)) {
        throw new BadRequestError("Gateway management is not available here");
      }
      if (body !== null && body !== undefined) {
        if (!isRecord(body)) throw new BadRequestError("Invalid action");
        const action = body.action;
        if (action === "start" && live && live.rolling) {
          try {
            await this.portal.hub.backend.gateway_handoff();
          } catch (error) {
            if (!(error instanceof LinkConnectionError)) throw error;
          }
          live = await this.reconnected();
          plan = { phase: "done", threads: {} };
        } else if (action === "start" && ["idle", "done", "failed"].includes(plan.phase) && live) {
          if (this.portal.ops!.running()) throw new BadRequestError("Another machine job is running");
          plan = { phase: "waiting", instance: live.instance, threads: {} };
        } else if (action === "cancel" && plan.phase === "waiting" && Object.keys(plan.threads).length === 0) {
          plan = { phase: "idle", threads: {} };
        } else if ((action === "pause" || action === "pause-all") && plan.phase === "waiting" && live) {
          const work = Array.isArray(live.work) ? live.work.filter(isRecord) : [];
          const rows = work.filter((r) => r.turn && (action === "pause-all" || r.turn === body.turn));
          if (!rows.length) throw new BadRequestError("That turn is no longer active");
          for (const row of rows) {
            const turn = String(row.turn);
            if (Object.hasOwn(plan.threads, turn)) continue;
            const record: Record<string, unknown> = { ...row, status: "Needs review" };
            plan.threads[turn] = record;
            this.save(plan);
            record.status = await this.portal.hub.backend.restart_thread(row, false);
            this.save(plan);
          }
          live = await this.snapshot();
        } else {
          throw new BadRequestError("This restart action is no longer available");
        }
        this.save(plan);
      }
      return { ...plan, online: live !== null, work: live && Array.isArray(live.work) ? live.work : [] };
    });
  }

  tick(): Promise<void> {
    return this.locked(async () => {
      const plan = this.plan();
      const phase = plan.phase;
      if (!["waiting", "restarting", "resuming"].includes(phase)) return;
      const live = await this.snapshot();
      const work = live && Array.isArray(live.work) ? live.work : [];
      if (phase === "waiting" && live && live.instance === plan.instance && work.length === 0) {
        plan.phase = "restarting";
        plan.started = this.now();
        this.save(plan);
        await this.portal.ops!.start("restart");
        return;
      }
      if (live && live.instance !== plan.instance) {
        for (const record of Object.values(plan.threads)) {
          if (record.status === "Resume queued") {
            record.status = await this.portal.hub.backend.restart_thread(record, "check");
            this.save(plan);
            continue;
          }
          if (record.status !== "Pause requested") continue;
          record.status = "Needs review";
          this.save(plan);
          record.status = await this.portal.hub.backend.restart_thread(record, true);
          this.save(plan);
        }
        plan.phase = Object.values(plan.threads).some((r) => r.status === "Resume queued") ? "resuming" : "done";
        this.save(plan);
      } else if (phase === "restarting" && this.now() - Number(plan.started ?? 0) > RESTART_TIMEOUT) {
        plan.phase = "failed";
        plan.error = RESTART_FAILED;
        this.save(plan);
      }
    });
  }

  async watch(stopped: () => boolean = () => false): Promise<void> {
    while (!stopped()) {
      await this.sleep(WATCH_EVERY);
      if (stopped()) return;
      try {
        await this.tick();
      } catch (error) {
        if (error instanceof LinkConnectionError) continue;
        const plan = this.plan();
        plan.phase = "failed";
        plan.error = error instanceof Error ? error.message : String(error);
        this.save(plan);
      }
    }
  }
}
