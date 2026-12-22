/** Live turn lifecycle, streaming progress, queued messages, interactive requests, and reconnect reconciliation. */
import { preview, progressView, requestView, splitSignOff } from "../../../agent/src/transcript/transcript.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { LiveTool as Tool, PortalRequest, Steered } from "../contracts.ts";
import type { Published, AgentCall, ChatStatus, Frame, HubRequest, LiveMessage, LiveTool, QueuedMessage } from "./api.ts";

export const WORKING = "working";
export const NEEDS_YOU = "needs you";
export const DONE = "done";
export const FAILED = "failed";
export const TURN_SESSION_TTL = 2.0;
export const MIRROR_SETTLE = 1.0;

const strOr = (value: unknown, fallback = "") => (value === null || value === undefined ? fallback : String(value));

export type TurnHost = {
  readonly backend: AgentCall;
  readonly status: Map<string, ChatStatus>;
  readonly titles: Map<string, unknown>;
  setStatus(session: string, status: ChatStatus, archived?: boolean | null): Promise<void>;
  broadcast(message: Frame): Promise<void>;
  publish(frame: Published): Promise<void>;
  moveViewers(from: string, to: string): Promise<void>;
  notify(session: string, title: string, text: string): void;
  spawn(work: () => Promise<void>): void;
};

export type TurnTrackerOptions = {
  now: () => number;
  monotonic: () => number;
  mirrorSettle: number;
};

export class TurnTracker {
  readonly requests = new Map<string, HubRequest>();
  readonly running = new Set<string>();
  readonly progress = new Map<string, { messages: Map<string, LiveMessage>; tools: Map<string, LiveTool> }>();
  readonly queued = new Map<string, QueuedMessage[]>();
  readonly turnSessions = new Map<string, [string, number]>();
  readonly commandTurns = new Set<string>();
  readonly startedIn = new Map<string, string>();
  readonly lastText = new Map<string, unknown>();
  #turnEpoch = 0;
  readonly #turnTouched = new Map<string, number>();

  constructor(
    private readonly host: TurnHost,
    private readonly opts: TurnTrackerOptions,
  ) {}

  get turnEpoch() {
    return this.#turnEpoch;
  }

  touchTurn(session: string) {
    this.#turnTouched.set(session, ++this.#turnEpoch);
  }

  async sessionOf(chat: string) {
    return (await this.host.backend("session_of", chat)) as string | null;
  }

  rotateTurn(chat: string, prev: string | null, session: string | null) {
    if (prev === null || session === null || prev === session) return;
    if (this.running.has(prev)) {
      this.running.delete(prev);
      this.running.add(session);
      const progress = this.progress.get(prev) ?? { messages: new Map(), tools: new Map() };
      this.progress.delete(prev);
      this.progress.set(session, progress);
    }
    if (this.queued.has(prev)) {
      const items = this.queued.get(prev)!;
      this.queued.delete(prev);
      this.queued.set(session, items);
    }
    if (!this.commandTurns.has(chat) && this.running.has(session)) {
      this.turnSessions.set(chat, [session, this.opts.monotonic() + TURN_SESSION_TTL]);
    }
  }

  async streamingSession(chat: string) {
    const cached = this.turnSessions.get(chat);
    const now = this.opts.monotonic();
    if (cached !== undefined && cached[1] > now && this.running.has(cached[0])) return cached[0];
    const session = await this.sessionOf(chat);
    if (cached !== undefined) this.rotateTurn(chat, cached[0], session);
    if (session !== null && this.running.has(session) && !this.commandTurns.has(chat)) {
      this.turnSessions.set(chat, [session, now + TURN_SESSION_TTL]);
    }
    return session;
  }

  async turnStarted(chat: string) {
    const session = await this.sessionOf(chat);
    if (session === null) return;
    this.touchTurn(session);
    const prev = this.startedIn.get(chat);
    this.startedIn.set(chat, session);
    if (prev !== undefined && prev !== session && this.running.has(prev)) {
      this.running.delete(prev);
      this.progress.delete(prev);
      this.queued.delete(prev);
      this.host.status.delete(prev);
      await this.host.moveViewers(prev, session);
    }
    if (this.commandTurns.has(chat)) {
      this.commandTurns.delete(chat);
      this.turnSessions.delete(chat);
    } else {
      this.turnSessions.set(chat, [session, this.opts.monotonic() + TURN_SESSION_TTL]);
    }
    this.running.add(session);
    this.progress.set(session, { messages: new Map(), tools: new Map() });
    await this.host.setStatus(session, WORKING);
    await this.host.publish({ session, kind: "event", type: "message.start", payload: {} });
  }

  async turnFinished(chat: string, outcome: unknown) {
    const startedIn = this.startedIn.get(chat);
    this.startedIn.delete(chat);
    const started = this.turnSessions.get(chat);
    this.turnSessions.delete(chat);
    const session = await this.sessionOf(chat);
    for (const prev of new Set([started?.[0], startedIn])) {
      if (prev && prev !== session) {
        this.running.delete(prev);
        this.progress.delete(prev);
        this.queued.delete(prev);
        if (this.host.status.get(prev) === WORKING) {
          this.host.status.delete(prev);
          await this.host.broadcast({ kind: "status", session: prev, status: null, unread: false });
        }
      }
    }
    if (session === null) return;
    const quiet = await this.#isQuiet(session);
    this.running.delete(session);
    this.progress.delete(session);
    this.queued.delete(session);
    const failed = outcome === "failure";
    if (![...this.requests.values()].some((r) => r.session === session)) {
      await this.host.setStatus(session, failed ? FAILED : DONE, quiet);
    }
    await this.host.publish({ session, kind: "event", type: "message.complete", payload: { status: failed ? "error" : "complete" } });
    const title = String(this.host.titles.get(session) || "Nako");
    const reply = this.lastText.get(session) ?? "";
    this.lastText.delete(session);
    if (failed && !quiet) {
      this.host.notify(session, title, "hit an error");
    } else if (outcome === "success") {
      if (!quiet) this.host.notify(session, title, preview(reply) || "done");
    }
  }

  async tool(session: string, callId: unknown, name: unknown, context: unknown, state: unknown) {
    if (!this.running.has(session)) return;
    const tool = Tool.parse({ id: callId, name, context, state });
    const progress = this.progress.get(session);
    if (progress) progress.tools.set(callId ? String(callId) : `#${progress.tools.size}`, tool);
    await this.host.publish({ session, kind: "event", type: "tool", payload: tool });
  }

  async messageSteered(chat: string, messageId: unknown, rowId: unknown = null) {
    const session = (await this.streamingSession(chat)) || (await this.sessionOf(chat));
    if (session === null) return;
    const mid = messageId ? String(messageId) : "";
    const payload = Steered.parse({ id: mid, row_id: rowId ?? undefined });
    if (this.queued.has(session)) {
      const remaining = this.queued.get(session)!.filter((entry) => entry.id !== mid);
      if (remaining.length) this.queued.set(session, remaining);
      else this.queued.delete(session);
    }
    await this.host.publish({ session, kind: "event", type: "message.steered", payload });
  }

  async syncTurns(turns: unknown) {
    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!isRecord(turn)) continue;
      const session = strOr(turn.session);
      if (!session) continue;
      if (turn.chat) {
        const chatId = strOr(turn.chat);
        this.turnSessions.set(chatId, [session, this.opts.monotonic() + TURN_SESSION_TTL]);
        this.startedIn.set(chatId, session);
      }
      this.running.add(session);
      let progress = this.progress.get(session);
      if (!progress) this.progress.set(session, (progress = { messages: new Map(), tools: new Map() }));
      const tools = progress.tools;
      for (const entry of Array.isArray(turn.tools) ? turn.tools : []) {
        if (!isRecord(entry)) continue;
        const callId = strOr(entry.callId || entry.id);
        tools.set(callId || `#${tools.size}`, Tool.parse({
          id: callId,
          name: strOr(entry.name, "tool"),
          context: strOr(entry.context),
          state: strOr(entry.state, "running"),
        }));
      }
      const queued = (Array.isArray(turn.queued) ? turn.queued : [])
        .filter((q): q is Record<string, unknown> => isRecord(q) && Boolean(q.id))
        .map((q) => ({ id: strOr(q.id), text: strOr(q.text), timestamp: Number(q.timestamp ?? this.opts.now()) }));
      if (queued.length) this.queued.set(session, queued);
      else this.queued.delete(session);
      let restoredRequest = false;
      for (const req of Array.isArray(turn.requests) ? turn.requests : []) {
        if (!isRecord(req)) continue;
        const id = strOr(req.id);
        if (!id || this.requests.has(id)) continue;
        const request = PortalRequest.parse(requestView(req));
        this.requests.set(request.id, { ...req, ...request, session });
        restoredRequest = true;
        await this.host.publish({ session, kind: "request", request });
      }
      if (restoredRequest) await this.host.setStatus(session, NEEDS_YOU);
      else if (![...this.requests.values()].some((r) => r.session === session)) await this.host.setStatus(session, WORKING);
      await this.host.publish({ session, kind: "event", type: "turn.synced", payload: { running: true, live: progressView(progress), queued: [...(this.queued.get(session) ?? [])] } });
    }
  }

  forget(session: string) {
    for (const [id, request] of this.requests) if (request.session === session) this.requests.delete(id);
    for (const held of [this.running, this.progress, this.queued, this.lastText, this.#turnTouched]) held.delete(session);
    for (const [chat, [sid]] of this.turnSessions) if (sid === session) this.turnSessions.delete(chat);
    for (const [chat, sid] of this.startedIn) if (sid === session) this.startedIn.delete(chat);
  }

  async reconcileTurns(turns: unknown, beforeEpoch = this.#turnEpoch) {
    const items = Array.isArray(turns) ? turns.filter(isRecord) : [];
    const active = new Set<string>();
    const activeRequests = new Set<string>();
    for (const turn of items) {
      const session = strOr(turn.session);
      if (!session) continue;
      active.add(session);
      for (const req of Array.isArray(turn.requests) ? turn.requests : []) {
        if (isRecord(req) && req.id) activeRequests.add(strOr(req.id));
      }
    }
    const stale = new Set<string>();
    for (const session of this.running) if (!active.has(session)) stale.add(session);
    for (const [session, status] of this.host.status) {
      if ((status === WORKING || status === NEEDS_YOU) && !active.has(session)) stale.add(session);
    }
    for (const [id, req] of [...this.requests]) {
      if (activeRequests.has(id)) continue;
      if ((this.#turnTouched.get(req.session) ?? 0) > beforeEpoch) continue;
      this.requests.delete(id);
      await this.host.publish({ session: req.session, kind: "request.closed", id });
      if (this.host.status.get(req.session) === NEEDS_YOU && active.has(req.session) && ![...this.requests.values()].some((r) => r.session === req.session)) {
        await this.host.setStatus(req.session, WORKING);
      }
    }
    for (const session of stale) {
      if ((this.#turnTouched.get(session) ?? 0) > beforeEpoch) continue;
      this.running.delete(session);
      this.progress.delete(session);
      this.queued.delete(session);
      this.lastText.delete(session);
      for (const [chat, [sid]] of [...this.turnSessions]) if (sid === session) this.turnSessions.delete(chat);
      for (const [chat, sid] of [...this.startedIn]) if (sid === session) this.startedIn.delete(chat);
      if (this.host.status.get(session) === WORKING || this.host.status.get(session) === NEEDS_YOU) {
        this.host.status.delete(session);
        await this.host.broadcast({ kind: "status", session, status: null, unread: false });
      }
      await this.host.publish({ session, kind: "event", type: "message.complete", payload: { status: "complete" } });
    }
    await this.syncTurns(items);
  }

  async outgoing(chat: string, messageId: string, text: unknown) {
    const session = await this.streamingSession(chat);
    if (session === null) return;
    this.lastText.set(session, text);
    const shown = splitSignOff(text)[0];
    const quiet = !this.running.has(session) && await this.#isQuiet(session);
    const progress = this.progress.get(session);
    if (this.running.has(session) && progress) {
      const was = progress.messages.get(messageId);
      const after = was && was.text === shown ? was.after : progress.tools.size;
      progress.messages.set(messageId, { id: messageId, text: shown, after });
    }
    await this.host.publish({ session, kind: "event", type: "gateway.message", payload: { id: messageId, text: shown } });
    if (this.running.has(session)) return;
    if (!quiet) this.host.notify(session, String(this.host.titles.get(session) || "Nako"), preview(text) || "new message");
    await new Promise((resolve) => setTimeout(resolve, this.opts.mirrorSettle * 1000));
    await this.host.publish({ session, kind: "event", type: "message.complete", payload: { status: "complete" } });
    await this.host.broadcast({ kind: "sessions.changed" });
  }

  async ask(chat: string, request: unknown) {
    const cached = this.turnSessions.get(chat);
    const session = await this.sessionOf(chat);
    if (cached !== undefined) this.rotateTurn(chat, cached[0], session);
    if (session === null || !isRecord(request)) return;
    const view = PortalRequest.parse(requestView(request));
    this.touchTurn(session);
    this.requests.set(view.id, { ...request, ...view, session });
    await this.host.setStatus(session, NEEDS_YOU);
    await this.host.publish({ session, kind: "request", request: view });
    const method = view.method;
    let what = method === "approval" ? "needs your ok" : method === "clarify" ? "has a question" : "needs you";
    if (method === "secret") what = `needs ${view.params.name}`;
    this.host.notify(session, String(this.host.titles.get(session) || "Nako"), what);
  }

  async settle(requestId: string) {
    const request = this.requests.get(requestId);
    if (request === undefined) return;
    this.requests.delete(requestId);
    const session = request.session;
    await this.host.publish({ session, kind: "request.closed", id: requestId });
    if (![...this.requests.values()].some((r) => r.session === session) && this.host.status.get(session) === NEEDS_YOU) {
      await this.host.setStatus(session, WORKING);
    }
  }

  async answer(requestId: unknown, result: unknown) {
    const id = strOr(requestId);
    const request = this.requests.get(id);
    if (request === undefined) throw new BadRequestError("That request is no longer open");
    const body = isRecord(result) ? result : {};
    let answer: Record<string, unknown>;
    if (request.method === "secret") {
      if (body.declined) answer = { declined: true };
      else if (typeof body.value === "string" && body.value) answer = { value: body.value };
      else throw new BadRequestError("Type the secret first");
    } else if (request.method === "approval") {
      const choice = body.choice;
      const choices = Array.isArray(request.params?.choices) ? request.params.choices : [];
      if (!choices.includes(choice)) throw new BadRequestError("Pick one of the offered options");
      answer = { choice };
    } else {
      const answers = body.answers;
      if (!isRecord(answers)) throw new BadRequestError("Answer the questions first");
      answer = { answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v === null ? null : String(v)])) };
    }
    await this.host.backend("resolve", request, answer);
    await this.settle(id);
    return { ok: true as const };
  }

  async #isQuiet(session: string) {
    if (await this.host.backend("is_archived", session)) return true;
    try {
      return Boolean(await this.host.backend("is_snoozed", session));
    } catch (error) {
      if (error instanceof BadRequestError && error.message === "no such call: is_snoozed") return false;
      throw error;
    }
  }
}
