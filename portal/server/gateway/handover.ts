/**
 * The incoming worker takes over the modules, cron and new turns. It forwards steering,
 * stops and answers to retiring workers while they finish active turns and background jobs.
 * In routed mode the router keeps the public API and Portal link across releases. A direct
 * worker binds the API port itself and dials Portal if configured.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { migrateSessionAccounts } from "../../../agent/src/db/database.ts";
import type { BuildInfo } from "../../../agent/src/build-info.ts";
import type { ActiveTurnSnapshot, InboundAccepted, InboundMessage, NakoRuntime } from "./runtime.ts";
import type { HandedOver, ModuleHost } from "./modules/host.ts";
import { callEndpoint, postHandoff, readEndpoint, type Endpoint } from "./control.ts";

export type Thread = { id: string; title: string; platform: string; tools: string[] };
/** What a retiring Nako reports to the newest one while it finishes its turns. */
export type Retiring = { instance: string; version: string; endpoint: Endpoint; threads: (Thread & { member?: boolean })[]; cron: string[] };
export type GatewayState = BuildInfo & { instance: string; retiring: { instance: string; version: string; threads: Thread[] }[] };
/** `discord` is how releases before modules passed Discord's session; both sides still read and write it. */
type Taken = { modules?: HandedOver; discord?: unknown; retiring: Retiring[] };
type Relay = (method: string, args: unknown[]) => Promise<unknown>;
type Candidate = { retry?: boolean; endpoint?: Endpoint; modules?: HandedOver; ready: ReturnType<typeof Promise.withResolvers<GatewayState>> };

export type HandoverOptions = {
  root: string;
  /** This release's `agent` directory. */
  directory: string;
  build: BuildInfo;
  runtime: NakoRuntime;
  endpoint: () => Endpoint;
  publish: () => void;
  modules: () => ModuleHost;
  prepare?: () => Promise<void>;
  commit?: () => Promise<void>;
  /** Take the supervisor lock, start scheduling and restore module state. */
  takeIngress: (modules: HandedOver) => Promise<void>;
  /**
   * Release the lock, stop scheduling and suspend modules. Direct workers relay Portal calls
   * through the successor; routed workers keep their private peer until they exit.
   */
  dropIngress: (relay: { hub: Relay; backend: Relay }) => Promise<HandedOver>;
  cronRunning: () => string[];
  jobsBusy: () => boolean;
  changed: (state: GatewayState) => void;
  /** The normal stop: running turns pause and are saved to continue on the next start. */
  stop: (code: number) => void;
};

// Retiring builds predating account routing still expect this argument on process reads.
function legacyScope(thread: Thread) {
  return "profile" in thread && typeof thread.profile === "string" ? thread.profile : undefined;
}

const REPORT_MS = 1000;
const LOST_MS = 10_000;
const CANDIDATE_MS = 120_000;
// Exit status that asks the service manager to start Nako again (EX_TEMPFAIL).
export const RESTART_EXIT = 75;

/**
 * Routed workers can overlap because systemd tracks the router. A direct systemd service
 * needs the notify socket to change its main PID. Under launchd or Windows tasks the service restarts instead.
 */
function canHandOverInPlace(): boolean {
  if (process.platform === "win32") return false;
  if (process.env.NOTIFY_SOCKET) return true;
  return !process.env.INVOCATION_ID && (process.env.XPC_SERVICE_NAME ?? "0") === "0";
}

function encode(message: InboundMessage) {
  return { ...message, files: message.files?.map(file => ({ ...file, data: Buffer.from(file.data).toString("base64") })) };
}

function decode(message: ReturnType<typeof encode>): InboundMessage {
  return { ...message, files: message.files?.map(file => ({ ...file, data: new Uint8Array(Buffer.from(file.data, "base64")) })) };
}

export class Handover {
  readonly #options: HandoverOptions;
  readonly #retiring = new Map<string, Retiring & { seen: number }>();
  #chain: Promise<unknown> = Promise.resolve();
  #candidate: Candidate | null = null;
  #successor: Endpoint | null = null;
  #reporting: ReturnType<typeof setInterval> | null = null;

  constructor(options: HandoverOptions) {
    this.#options = options;
    const { runtime } = options;
    runtime.relay = (sessionId, message) => this.#relay(sessionId, message);
    runtime.relayAsk = (id, result) => this.#relayAsk(id, result);
  }

  get retired(): boolean {
    return this.#successor !== null;
  }

  state(): GatewayState {
    this.#forget();
    return { ...this.#options.build, instance: String(process.pid), retiring: [...this.#retiring.values()].map(slot => ({
      instance: slot.instance, version: slot.version,
      threads: slot.threads.filter(thread => !thread.member && (legacyScope(thread) ?? "default") === "default")
        .map(({ id, title, platform, tools }) => ({ id, title, platform, tools })),
    })) };
  }

  /** The other Nako of this chain running a session's turn, if one is. */
  ownerOf(sessionId: string): (Endpoint & { legacy?: string }) | null {
    for (const slot of this.#retiring.values()) {
      const thread = slot.threads.find(t => t.id === sessionId);
      if (thread) return { ...slot.endpoint, legacy: legacyScope(thread) };
    }
    return null;
  }

  /** Active portal turns across this release and every retiring release still draining. */
  async activePortalTurns(): Promise<ActiveTurnSnapshot[]> {
    this.#forget();
    const turns = new Map<string, ActiveTurnSnapshot>();
    for (const turn of this.#options.runtime.activePortalTurns()) turns.set(turn.session, turn);
    for (const slot of this.#retiring.values()) {
      const remote = await callEndpoint(slot.endpoint, "activePortalTurns").catch(() => null) as ActiveTurnSnapshot[] | null;
      if (Array.isArray(remote)) {
        for (const turn of remote) if (!turns.has(turn.session)) turns.set(turn.session, turn);
        continue;
      }
      for (const thread of slot.threads) {
        if (thread.platform !== "portal" || turns.has(thread.id)) continue;
        const row = await this.#options.runtime.store.getSession(thread.id);
        if (!row?.chat_id) continue;
        turns.set(thread.id, {
          session: thread.id,
          chat: row.chat_id,
          tools: thread.tools.map((name, i) => ({ callId: `retiring-${i}`, name, context: "", state: "running" })),
          queued: [],
        });
      }
    }
    return [...turns.values()];
  }

  /** At startup: take ingress over from the Nako that started this one, or start fresh. */
  async begin(): Promise<void> {
    const from = process.env.NAKO_HANDOVER_FROM;
    delete process.env.NAKO_HANDOVER_FROM;
    const modules = this.#options.modules();
    if (from) await modules.prepareSlack();
    await this.#options.prepare?.();
    if (!from) {
      await this.#options.takeIngress({});
      await this.#options.commit?.();
      this.#options.publish();
      return;
    }
    modules.checkReady();
    const previous = JSON.parse(from) as Endpoint;
    const taken = await callEndpoint(previous, "takeover", this.#options.endpoint()) as Taken;
    // Older releases send unscoped chat events. Never route a named turn to a different chat.
    if (taken.retiring.some(slot => slot.threads.some(thread => (legacyScope(thread) ?? "default") !== "default"))) {
      throw new Error("Wait for active turns on other accounts to finish before upgrading");
    }
    // Pick up sessions the old release created while this one was starting.
    const { store } = this.#options.runtime;
    await migrateSessionAccounts(store.db, store.kind);
    for (const slot of taken.retiring) this.#retiring.set(slot.instance, { ...slot, seen: Date.now() });
    // A failure from here on exits; the previous Nako sees it and takes ingress back.
    taken.modules ??= taken.discord ? { "default:discord": taken.discord } : {};
    await this.#options.takeIngress(taken.modules);
    modules.checkReady();
    this.#options.publish();
    if (process.env.NOTIFY_SOCKET) {
      const told = spawnSync("systemd-notify", [`MAINPID=${process.pid}`], { encoding: "utf8" });
      if (told.status !== 0) throw new Error(`systemd refused the new main process: ${told.stderr.trim()}`);
    }
    await this.#options.commit?.();
    modules.activate();
    await callEndpoint(previous, "ready", this.state());
    this.#options.changed(this.state());
  }

  /**
   * Hand new work to `directory`'s release, or request a service restart if workers can't overlap.
   * `again` forces a fresh process even for the running release.
   */
  handoff(directory: string, again = false): Promise<GatewayState> {
    if (!again && realpathSync(directory) === realpathSync(this.#options.directory)) return Promise.resolve(this.state());
    const run = this.#chain.then(() => this.#handoff(directory));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #handoff(directory: string): Promise<GatewayState> {
    // Requests queued behind one that already handed over go to the Nako that serves now.
    if (this.#successor) return postHandoff(readEndpoint(this.#options.root), directory);
    const agent = realpathSync(directory);
    const entry = join(agent, "bin", "nako-bun.ts");
    if (!existsSync(entry)) throw new Error(`${directory} isn't a Nako release`);
    if (!canHandOverInPlace()) {
      // The service manager starts Nako again from its selected release.
      setTimeout(() => this.#options.stop(RESTART_EXIT), 200);
      return this.state();
    }
    // Keep serving normally, outside both the candidate deadline and the router's admission gate.
    for (;;) {
      if (this.#options.runtime.machines.sharing) {
        console.log("handover: waiting for desktop sharing to end");
        while (this.#options.runtime.machines.sharing) await Bun.sleep(250);
      }
      const candidate: Candidate = { ready: Promise.withResolvers<GatewayState>() };
      try { return await this.#promote(entry, candidate); }
      catch (error) { if (!candidate.retry) throw error; }
    }
  }

  async #promote(entry: string, candidate: Candidate): Promise<GatewayState> {
    this.#candidate = candidate;
    const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], {
      // Its own process group, so a signal meant for this one doesn't reach it.
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, NAKO_HANDOVER_FROM: JSON.stringify(this.#options.endpoint()) },
    });
    child.unref();
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    let settled = false;
    const fail = async (reason: string) => {
      if (settled) return;
      settled = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      // Its port and lock are free once it is gone.
      await exited;
      if (candidate.endpoint) await this.#restore(candidate).catch(error => console.error("handover: couldn't take ingress back", error));
      candidate.ready.reject(new Error(reason));
    };
    child.once("error", error => void fail(error.message));
    child.once("exit", code => void fail(`The new release exited (${code}) before it took over`));
    const timer = setTimeout(() => void fail("The new release didn't take over in time"), CANDIDATE_MS);
    try {
      const state = await candidate.ready.promise;
      settled = true;
      return state;
    } finally {
      clearTimeout(timer);
      this.#candidate = null;
    }
  }

  async #restore(candidate: Candidate): Promise<void> {
    console.error("handover: the new release failed after taking over; taking ingress back");
    this.#successor = null;
    this.#options.runtime.machines.resume();
    await this.#options.takeIngress(candidate.modules ?? {});
    this.#options.publish();
  }

  async #relay(sessionId: string, message: InboundMessage): Promise<InboundAccepted | null> {
    const owner = this.ownerOf(sessionId);
    if (!owner) return null;
    try { return await callEndpoint(owner, "join", sessionId, encode(message)) as InboundAccepted | null; }
    catch (error) {
      console.error("handover: couldn't reach the Nako running this chat", error);
      return null;
    }
  }

  async #relayAsk(id: string, result: unknown): Promise<boolean> {
    for (const slot of this.#retiring.values()) {
      if (await callEndpoint(slot.endpoint, "answer", id, result).catch(() => false)) return true;
    }
    return false;
  }

  /** Calls the newest Nako of this chain. */
  async toNewest(method: string, ...args: unknown[]): Promise<unknown> {
    // An exit during promotion belongs to the winner, including this process on rollback.
    await this.#candidate?.ready.promise.catch(() => undefined);
    return callEndpoint(this.#newest(), method, ...args);
  }

  /** Forward hub calls from a retiring direct worker through the current worker. */
  #hub(method: string, args: unknown[]): Promise<unknown> {
    return callEndpoint(this.#newest(), "hub", method, args);
  }

  async #snapshot(): Promise<Retiring> {
    const threads = await Promise.all(this.#options.runtime.turns().map(async turn => {
      const session = await this.#options.runtime.store.getSession(turn.session);
      return { id: turn.session, title: session?.title || session?.chat_id || turn.session, platform: session?.source ?? "",
        member: session?.account_id !== "default" || session.user_id === "member", tools: turn.tools };
    }));
    return { instance: String(process.pid), version: this.#options.build.version, endpoint: this.#options.endpoint(),
      threads, cron: this.#options.cronRunning() };
  }

  /** Reports to the newest Nako until this one has nothing left running, then exits. */
  #retire(): void {
    this.#reporting = setInterval(async () => {
      const snapshot = await this.#snapshot();
      const idle = !this.#options.runtime.busy && snapshot.cron.length === 0 && !this.#options.jobsBusy();
      try {
        await callEndpoint(this.#newest(), idle ? "gone" : "report", idle ? snapshot.instance : snapshot);
      } catch { /* The newest Nako is starting or stopping; the next report reaches it. */ }
      if (idle) {
        clearInterval(this.#reporting!);
        this.#options.stop(0);
      }
    }, REPORT_MS);
  }

  #newest(): Endpoint {
    const newest = readEndpoint(this.#options.root);
    return newest.token === this.#options.endpoint().token && this.#successor ? this.#successor : newest;
  }

  /** Stop routing to a retiring worker if its status reports time out. */
  #forget(): void {
    const now = Date.now();
    for (const [instance, slot] of this.#retiring) {
      if (now - slot.seen > LOST_MS) this.#retiring.delete(instance);
    }
  }

  /** Whether a retiring Nako is still running this cron job. */
  cronElsewhere(id: string): boolean {
    this.#forget();
    return [...this.#retiring.values()].some(slot => slot.cron.includes(id));
  }

  /** Calls the other Nakos of this chain make on this one. */
  methods() {
    const runtime = this.#options.runtime;
    return {
      hello: () => ({ directory: this.#options.directory, version: this.#options.build.version }),
      takeover: async (endpoint: Endpoint): Promise<Taken> => {
        const candidate = this.#candidate;
        if (!candidate || candidate.endpoint) throw new Error("No handover is waiting for this process");
        // Consent may have arrived while the replacement was starting. Release its router gate and retry.
        if (runtime.machines.sharing) {
          candidate.retry = true;
          throw new Error("Desktop sharing started during handover");
        }
        runtime.machines.retire();
        this.#successor = endpoint;
        candidate.endpoint = endpoint;
        candidate.modules = await this.#options.dropIngress({
          hub: (method, args) => this.#hub(method, args),
          backend: (method, args) => callEndpoint(endpoint, "backend", method, args),
        });
        return { modules: candidate.modules, discord: candidate.modules["default:discord"] ?? null, retiring: [...this.#retiring.values(), await this.#snapshot()] };
      },
      ready: (state: GatewayState) => {
        if (!this.#candidate) throw new Error("No handover is waiting for this process");
        this.#candidate.ready.resolve(state);
        this.#retiring.clear();
        this.#retire();
      },
      report: (slot: Retiring) => {
        const before = JSON.stringify(this.#retiring.get(slot.instance)?.threads ?? null);
        this.#retiring.set(slot.instance, { ...slot, seen: Date.now() });
        if (before !== JSON.stringify(slot.threads)) this.#options.changed(this.state());
      },
      gone: (instance: string) => {
        if (this.#retiring.delete(instance)) this.#options.changed(this.state());
      },
      // A message for a turn this Nako still runs; null when that turn already ended.
      join: async (sessionId: string, message: ReturnType<typeof encode>) => {
        if ("profile" in message && message.profile !== "default") throw new Error("Unknown chat account");
        const inbound = decode(message);
        await runtime.checkInbound(inbound);
        return runtime.joinRunningTurn(sessionId, inbound);
      },
      answer: (id: string, result: unknown) => runtime.resolveAsk(id, result),
      activePortalTurns: () => runtime.activePortalTurns(),
      processes: (sessionId: string) => runtime.facade.processes?.(sessionId) ?? [],
      processLog: (sessionId: string, procId: string, lines?: number) =>
        runtime.facade.processLog?.(sessionId, procId, lines) ?? null,
      retiring: () => [...this.#retiring.values()],
      // Stopping the service stops every Nako of the chain the normal way.
      stop: () => { setTimeout(() => this.#options.stop(0), 0); },
    };
  }

  /** Asks every retiring Nako to stop the normal way and waits until each has exited. */
  async stopRetiring(): Promise<void> {
    const slots = [...this.#retiring.values()];
    await Promise.all(slots.map(slot => callEndpoint(slot.endpoint, "stop").catch(() => undefined)));
    for (;;) {
      const alive = slots.filter(slot => {
        try { process.kill(Number(slot.instance), 0); return true; }
        catch { return false; }
      });
      if (!alive.length) return;
      await Bun.sleep(250);
    }
  }
}
