/**
 * Client socket hub, session/model/settings orchestration, and delegation to ClientRegistry and TurnTracker.
 */
import { FROM_THREAD_PREVIEW, SESSION_ID, fromThreadLine, processLabel, progressView, requestView } from "../../../agent/src/transcript/transcript.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { Delivery, OpenSession, SessionRow } from "../contracts.ts";
import type { AgentBuild, AgentCall, Alert, ChatStatus, Frame, HubClient, ListedSession, McpWrite, Published, QueuedMessage, Sent, StatusFrame, StickerFrame, Upload } from "./api.ts";
import { ClientRegistry, SEND_CONCURRENCY, SEND_TIMEOUT } from "./clients.ts";
import { DONE, FAILED, MIRROR_SETTLE, NEEDS_YOU, TURN_SESSION_TTL, TurnTracker, WORKING } from "./turns.ts";

export { DONE, FAILED, MIRROR_SETTLE, NEEDS_YOU, SEND_CONCURRENCY, SEND_TIMEOUT, TURN_SESSION_TTL, WORKING };

export const INBOX = "inbox";
export const CHANNELS = new Set([INBOX]);
export const MAX_FILE = 25 * 1024 * 1024;

const field = (row: unknown, key: string): unknown => (isRecord(row) ? row[key] : undefined);
const strOr = (value: unknown, fallback = "") => (value === null || value === undefined ? fallback : String(value));

export type HubOptions = {
  now?: () => number;
  monotonic?: () => number;
  uuid?: () => string;
  mirrorSettle?: number;
  alert?: Alert;
  sendTimeout?: number;
  warn?: (message: string, error: unknown) => void;
};

/** A chat tagged as `@session:<id>` or linked as `#/c/<id>`. */
const CHAT_TAG = /(?:@session:["'`]?(?:[\w.-]+\/)?|#\/c\/)([\w.-]*[\w-])/g;

export class Hub {
  backend: AgentCall;
  alert: Alert;
  readonly #clients: ClientRegistry;
  readonly #turns: TurnTracker;
  readonly status = new Map<string, ChatStatus>();
  readonly unread = new Set<string>();
  readonly titles = new Map<string, unknown>();
  inboxes: Set<string> | null = null;
  connected = true;
  hermesBuild: AgentBuild | null = null;
  shownSticker: StickerFrame | null = null;
  readonly tasks = new Set<Promise<void>>();
  readonly #warn: (message: string, error: unknown) => void;
  readonly #now: () => number;
  readonly #uuid: () => string;

  constructor(backend: AgentCall, options: HubOptions = {}) {
    this.backend = backend;
    this.alert = options.alert ?? (() => {});
    this.#warn = options.warn ?? ((message, error) => console.warn(message, error));
    this.#now = options.now ?? (() => Date.now() / 1000);
    this.#uuid = options.uuid ?? (() => crypto.randomUUID().replaceAll("-", ""));
    this.#clients = new ClientRegistry(options.sendTimeout ?? SEND_TIMEOUT, (session) => this.read(session));
    const self = this;
    this.#turns = new TurnTracker(
      {
        get backend() { return self.backend; },
        status: this.status,
        titles: this.titles,
        setStatus: (session, status, archived) => this.setStatus(session, status, archived),
        broadcast: (message) => this.broadcast(message),
        publish: (frame) => this.publish(frame),
        moveViewers: (from, to) => this.moveViewers(from, to),
        notify: (session, title, text) => this.notify(session, title, text),
        spawn: (work) => this.spawn(work),
      },
      {
        now: this.#now,
        monotonic: options.monotonic ?? (() => performance.now() / 1000),
        mirrorSettle: options.mirrorSettle ?? MIRROR_SETTLE,
      },
    );
  }

  get clients() { return this.#clients.clients; }
  get subscribers() { return this.#clients.subscribers; }
  get viewing() { return this.#clients.viewing; }
  get looking() { return this.#clients.looking; }
  get requests() { return this.#turns.requests; }
  get running() { return this.#turns.running; }
  get progress() { return this.#turns.progress; }
  get queued() { return this.#turns.queued; }
  get turnSessions() { return this.#turns.turnSessions; }
  get commandTurns() { return this.#turns.commandTurns; }
  get startedIn() { return this.#turns.startedIn; }
  get lastText() { return this.#turns.lastText; }
  get turnEpoch() { return this.#turns.turnEpoch; }

  spawn(work: () => Promise<void>) {
    const task = new Promise<void>((resolve) => setImmediate(resolve)).then(work).catch((error) => this.#warn("portal: background task failed:", error));
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task));
  }

  notify(session: string, title: string, text: string) {
    if (this.seen(session)) return;
    this.alert(session, title, text);
    this.spawn(() => this.broadcast({ kind: "alert", title, body: text, session }));
  }

  // Clients

  join(client: HubClient) { this.#clients.join(client); }
  leave(client: HubClient) { this.#clients.leave(client); }
  watch(client: HubClient, session: string | null) { this.#clients.watch(client, session); }
  look(client: HubClient, looking: boolean) { this.#clients.look(client, looking); }
  seen(session: string | null | undefined) { return this.#clients.seen(session); }
  sendFrames(clients: Iterable<HubClient>, message: Frame) { return this.#clients.sendFrames(clients, message); }

  async broadcast(message: Frame) {
    await this.#clients.sendFrames(this.clients, message);
    if (message.kind === "status") {
      const sticker = this.sticker();
      const shown = this.shownSticker;
      if (!shown || shown.mood !== sticker.mood || shown.working !== sticker.working || shown.finished !== sticker.finished) {
        this.shownSticker = sticker;
        await this.broadcast(sticker);
      }
    }
  }

  sticker(): StickerFrame {
    const statuses = [...this.status.values()];
    const mood = statuses.includes(NEEDS_YOU) ? "needs-you" : statuses.includes(WORKING) ? "working" : "idle";
    const working = statuses.filter((status) => status === WORKING).length;
    const finished = [...this.status.keys()].filter((session) => this.unread.has(session)).length;
    return { kind: "sticker", mood, working, finished };
  }

  statusFrame(session: string): StatusFrame {
    return { kind: "status", session, status: this.status.get(session)!, unread: this.unread.has(session) };
  }

  statusFrames() {
    return [...this.status.keys()].map((session) => this.statusFrame(session));
  }

  read(session: string | null | undefined) {
    if (session === null || session === undefined || !this.unread.has(session) || !this.seen(session)) return;
    this.unread.delete(session);
    if (this.status.has(session)) this.spawn(() => this.broadcast(this.statusFrame(session)));
  }

  async #isQuiet(session: string) {
    if (await this.backend("is_archived", session)) return true;
    try {
      return Boolean(await this.backend("is_snoozed", session));
    } catch (error) {
      if (error instanceof BadRequestError && error.message === "no such call: is_snoozed") return false;
      throw error;
    }
  }

  async setStatus(session: string, status: ChatStatus, archived: boolean | null = null) {
    let unread = false;
    if ((status === DONE || status === FAILED) && !this.seen(session)) {
      unread = !(archived === null ? await this.#isQuiet(session) : archived);
    }
    if (this.status.get(session) === status && this.unread.has(session) === unread) return;
    this.status.set(session, status);
    if (unread) this.unread.add(session);
    else this.unread.delete(session);
    await this.broadcast(this.statusFrame(session));
  }

  // Sessions

  async searchSessions(query: unknown) {
    if (typeof query !== "string" || Array.from(query.trim()).length < 2) return [];
    return this.backend("search_sessions", query);
  }

  async sessions(memberAccountId?: string) {
    const rows: ListedSession[] = [];
    const inboxes = new Set<string>();
    const raw = memberAccountId === undefined ? await this.backend("sessions") : await this.backend("member_sessions", memberAccountId);
    for (const row of Array.isArray(raw) ? raw : []) {
      const session = String(field(row, "id") ?? "");
      this.titles.set(session, field(row, "title") || "");
      const chat = field(row, "chat_id") ?? null;
      if (typeof chat === "string" && CHANNELS.has(chat)) inboxes.add(session);
      const previewText = typeof field(row, "preview") === "string" ? (field(row, "preview") as string) : "";
      rows.push({
        id: session,
        chat,
        title: SessionRow.shape.title.parse(field(row, "title") || previewText || "Untitled"),
        preview: previewText.replace(FROM_THREAD_PREVIEW, ""),
        started_at: SessionRow.shape.started_at.parse(field(row, "started_at") || 0),
        message_count: SessionRow.shape.message_count.parse(field(row, "message_count") || 0),
        source: "portal",
        notifications: chat === INBOX,
        pinned: Boolean(field(row, "pinned")),
        ...(field(row, "temporary") ? { temporary: true } : {}),
        status: this.status.get(session) ?? null,
        finished: this.unread.has(session),
      });
    }
    if (memberAccountId === undefined) this.inboxes = inboxes;
    return rows;
  }

  async portalOnly(session: string) {
    if ((await this.backend("chat_of", session)) === null) {
      throw new BadRequestError("This chat isn't a portal thread, so it can only be read here");
    }
  }

  async archived(memberAccountId?: string) {
    const raw = memberAccountId === undefined ? await this.backend("archived_sessions") : await this.backend("member_sessions", memberAccountId, true);
    return (Array.isArray(raw) ? raw : []).map((row) => ({
      id: field(row, "id"),
      title: field(row, "title") || field(row, "preview") || "Untitled",
      started_at: field(row, "started_at") || 0,
    }));
  }

  async snoozed() {
    const raw = await this.backend("snoozed_sessions");
    return (Array.isArray(raw) ? raw : []).map((row) => ({
      id: field(row, "id"),
      title: field(row, "title") || field(row, "preview") || "Untitled",
      started_at: field(row, "started_at") || 0,
      snoozed_until: Number(field(row, "snoozed_until") || 0),
    }));
  }

  async openPage(session: string, before: number | null = null, since: number | null = null) {
    const thread = await this.backend("thread_page", session, before, since);
    if (!isRecord(thread)) throw new BadRequestError("No such chat");
    const movedTo = thread.moved_to;
    const opened = await this.openedState(
      movedTo ? String(movedTo) : session,
      thread.title || "",
      thread.source,
      Array.isArray(thread.messages) ? thread.messages : [],
      thread.last_active ?? null,
    );
    const next = thread.next;
    const refreshFrom = thread.refreshFrom;
    const chatTitles = await this.taggedTitles(opened.messages);
    return OpenSession.parse({
      ...opened,
      start: 0,
      cursor: Number(thread.cursor ?? 0),
      ...(chatTitles ? { chat_titles: chatTitles } : {}),
      ...(next ? { next: Number(next) } : {}),
      ...(refreshFrom ? { refreshFrom: Number(refreshFrom) } : {}),
      ...(movedTo ? { moved_to: String(movedTo) } : {}),
    });
  }

  /** Names of the chats these messages tag or link, which the sidebar's list may not hold. */
  private async taggedTitles(messages: unknown[]) {
    const ids = new Set<string>();
    for (const message of messages) {
      const text = field(message, "text");
      if (typeof text === "string") for (const [, id] of text.matchAll(CHAT_TAG)) ids.add(id!);
    }
    if (!ids.size) return null;
    const named = await Promise.all([...ids].map(async (id) => [id, await this.backend("title_of", id).catch(() => null)] as const));
    return Object.fromEntries(named.filter(([, title]) => typeof title === "string" && title));
  }

  async threadStatus(session: string, last: number, tools: number) {
    const thread = await this.backend("thread_status", session, last, tools);
    if (!isRecord(thread)) throw new BadRequestError("No such chat");
    return this.openedState(
      session,
      thread.title ?? "",
      thread.source,
      Array.isArray(thread.messages) ? thread.messages : [],
      thread.last_active ?? null,
    );
  }

  private async openedState(session: string, title: unknown, source: unknown, shown: unknown[], lastActive: unknown) {
    const renamed = this.titles.has(session) && this.titles.get(session) !== title;
    this.titles.set(session, title);
    if (renamed) await this.broadcast({ kind: "sessions.changed" });
    const progress = this.progress.get(session);
    return {
      session,
      source: source || "portal",
      title: this.titles.get(session),
      messages: shown,
      queued: [...(this.queued.get(session) ?? [])],
      running: this.running.has(session),
      ...(this.running.has(session) && progress ? { live: progressView(progress) } : {}),
      status: this.status.get(session) ?? null,
      requests: [...this.requests.values()].filter((r) => r.session === session).map(requestView),
      gateway: this.connected,
      last_active: lastActive,
    };
  }

  async archive(session: string, archived: unknown = true) {
    await this.portalOnly(session);
    const chat = archived ? await this.backend("chat_of", session) : null;
    if (chat === INBOX) throw new BadRequestError("The Notifications chat can't be archived");
    await this.backend("set_archived", session, archived);
    if (archived && this.unread.has(session)) {
      this.unread.delete(session);
      if (this.status.has(session)) await this.broadcast(this.statusFrame(session));
    }
    await this.broadcast({ kind: "sessions.changed" });
    return { ok: true as const };
  }

  async deleteChat(session: string) {
    await this.portalOnly(session);
    if (await this.backend("chat_of", session) === INBOX) throw new BadRequestError("The Notifications chat can't be deleted");
    await this.forget(await this.backend("delete_chat", session));
    return { ok: true as const };
  }

  /** Drops everything held for a deleted chat's threads. */
  async forget(sessions: unknown) {
    for (const session of Array.isArray(sessions) ? sessions.map(String) : []) {
      this.#turns.forget(session);
      this.titles.delete(session);
      this.unread.delete(session);
      if (this.status.delete(session)) await this.broadcast({ kind: "status", session, status: null, unread: false });
    }
    await this.broadcast({ kind: "sessions.changed" });
  }

  async snooze(session: string, until: number | null) {
    await this.portalOnly(session);
    if (until !== null) {
      const chat = await this.backend("chat_of", session);
      if (chat === INBOX) throw new BadRequestError("The Notifications chat can't be snoozed");
      const now = this.#now();
      if (!Number.isFinite(until) || until <= now - 5 || until > now + 10 * 365 * 86400) {
        throw new BadRequestError("Pick a future time");
      }
    }
    await this.backend("set_snooze", session, until);
    if (until !== null && this.unread.has(session)) {
      this.unread.delete(session);
      if (this.status.has(session)) await this.broadcast(this.statusFrame(session));
    }
    await this.broadcast({ kind: "sessions.changed" });
    return { ok: true as const };
  }

  async snoozeWoke(session: string, title: unknown = "") {
    if (title) this.titles.set(session, title);
    const label = strOr(title || this.titles.get(session), "Nako");
    if (!this.seen(session)) {
      if (!this.status.has(session)) this.status.set(session, DONE);
      this.unread.add(session);
      await this.broadcast(this.statusFrame(session));
    }
    this.notify(session, label, "Snooze ended");
    await this.broadcast({ kind: "sessions.changed" });
  }

  async rename(session: string, title: unknown) {
    await this.portalOnly(session);
    await this.backend("set_title", session, title);
    this.titles.set(session, title);
    await this.broadcast({ kind: "sessions.changed" });
    return { ok: true as const };
  }

  async pin(session: string, pinned: unknown) {
    await this.portalOnly(session);
    await this.backend("set_pinned", session, pinned);
    await this.broadcast({ kind: "sessions.changed" });
  }

  private async publish(frame: Published) {
    await this.#clients.sendFrames(this.subscribers.get(frame.session) ?? [], frame);
  }

  private async moveViewers(from: string, to: string) {
    for (const viewer of [...(this.subscribers.get(from) ?? [])]) this.watch(viewer, to);
    await this.broadcast({ kind: "session.moved", from, to });
  }

  async create(text: unknown, files: Upload[] = [], title: unknown = null, cwd: unknown = null, yolo: unknown = false, archived: unknown = false, sender: unknown = null, model: unknown = null, actor?: "owner", temporary = false) {
    const chat = this.#uuid().slice(0, 16);
    const options = temporary ? [cwd, true] : cwd ? [cwd] : [];
    const session = await this.backend("new_thread", chat, title, ...options) as string;
    if (model) {
      const selected = await this.setSessionModel(session, model);
      if (selected.confirmation) return { session, ...selected };
    }
    if (archived) await this.backend("set_archived", session, true);
    if (yolo) await this.backend("set_yolo", chat);
    const submitted = await this.send(session, text, files, sender, null, actor);
    await this.broadcast({ kind: "sessions.changed" });
    return { session, ...submitted };
  }

  async adopt(session: string) {
    const chat = this.#uuid().slice(0, 16);
    const adopted = await this.backend("adopt", chat, session);
    await this.broadcast({ kind: "sessions.changed" });
    return { session: adopted };
  }

  async chatOf(session: string) {
    const chat = await this.backend("chat_of", session);
    if (chat === null || chat === undefined) {
      throw new BadRequestError("This chat isn't a portal thread, so it can't take new messages here");
    }
    return chat;
  }

  async send(session: string, text: unknown, files: Upload[] = [], sender: unknown = null, clientId: unknown = null, actor?: "owner"): Promise<Sent> {
    files = [...files];
    let body = strOr(text).trim();
    if (!body && !files.length) throw new BadRequestError("Nothing to send");
    for (const upload of files) if (upload.data.length > MAX_FILE) throw new BadRequestError("Files must be under 25 MiB");
    const chat = await this.chatOf(session);
    const command = body.startsWith("/") && !body.startsWith("/skill:");
    if (command) {
      if (sender !== null) throw new BadRequestError("A thread cannot send a command");
      this.commandTurns.add(chat as string);
      this.turnSessions.delete(chat as string);
    }
    let ack: unknown;
    if (sender !== null) {
      const senderId = strOr(sender);
      if (!SESSION_ID.test(senderId)) throw new BadRequestError("The sending thread's id isn't a session id");
      const title = await this.backend("title_of", senderId);
      body = fromThreadLine(senderId, title) + body;
      ack = await this.backend("inbound", chat, body, files, clientId, { type: "thread", id: senderId });
    } else if (actor === "owner") {
      ack = await this.backend("inbound", chat, body, files, clientId, { type: "user", id: actor });
    } else if (clientId !== null) {
      ack = await this.backend("inbound", chat, body, files, clientId);
    } else {
      ack = await this.backend("inbound", chat, body, files);
    }
    return this.delivery(session, body, clientId, ack);
  }

  async memberSend(accountId: string, session: string | null, text: string, clientId: string | null, model: unknown, files: Upload[] = [], privateGoogle = false) {
    let ack: unknown;
    if (files.length) {
      const encoded = files.map(file => ({ ...file, data: Buffer.from(file.data).toString("base64") }));
      ack = await this.backend("member_upload", accountId, session, text, clientId, model, encoded);
    } else if (session === null && model != null) {
      ack = await this.backend("member_create_with_model", accountId, text, clientId, model);
    } else {
      // A distinct RPC makes older gateways reject private Google messages instead of using member_inbound.
      ack = await this.backend(privateGoogle ? "member_google_inbound" : "member_inbound", accountId, session, text, clientId);
    }
    if (!isRecord(ack) || typeof ack.session !== "string") throw new BadRequestError("Message not accepted");
    const submitted = await this.delivery(session ?? ack.session, text, clientId, ack);
    if (session === null) await this.broadcast({ kind: "sessions.changed" });
    return { session: ack.session, ...submitted };
  }

  private async delivery(session: string, body: string, clientId: unknown, ack: unknown): Promise<Sent> {
    const ackRec = isRecord(ack) ? ack : {};
    const { delivery, session: acceptedIn } = ackRec;
    if (typeof acceptedIn === "string" && acceptedIn !== session) {
      await this.moveViewers(session, acceptedIn);
      session = acceptedIn;
    }
    if (delivery === "queued") {
      const entry: QueuedMessage = {
        id: strOr(ackRec.id || clientId || this.#uuid()),
        text: strOr(ackRec.text || body),
        timestamp: Number(ackRec.timestamp ?? this.#now()),
      };
      this.#turns.touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      let pending = this.queued.get(session);
      if (!pending) this.queued.set(session, (pending = []));
      if (!pending.some((existing) => existing.id === entry.id)) pending.push(entry);
      await this.setStatus(session, WORKING);
      await this.publish({ session, kind: "event", type: "message.queued", payload: entry });
      return { status: "queued", id: entry.id, timestamp: entry.timestamp };
    }
    if (delivery === "started") {
      this.#turns.touchTurn(session);
      this.running.add(session);
      if (!this.progress.has(session)) this.progress.set(session, { messages: new Map(), tools: new Map() });
      await this.setStatus(session, WORKING);
      return Delivery.parse({
        status: "started", id: strOr(ackRec.id || clientId || ""),
        ...(ackRec.row_id != null ? { row_id: ackRec.row_id } : {}),
        ...(ackRec.timestamp != null ? { timestamp: ackRec.timestamp } : {}),
      });
    }
    if (delivery === "stopped") return { status: "stopped" };
    this.#turns.touchTurn(session);
    await this.setStatus(session, WORKING);
    return { status: "sent" };
  }

  async interrupt(session: string, actor?: "owner") {
    await this.backend("inbound", await this.chatOf(session), "/stop", [], null, actor ? { type: "user", id: actor } : null);
    return { ok: true as const };
  }

  async commands() { return this.backend("commands"); }

  async processes(session: string) {
    const raw = await this.backend("processes", session);
    const rows = (Array.isArray(raw) ? raw : [])
      .filter(isRecord)
      .map((p) => [p, !p.running, -Number(p.started_at ?? 0)] as const);
    rows.sort((a, b) => (a[1] !== b[1] ? Number(a[1]) - Number(b[1]) : a[2] - b[2]));
    return rows.map(([p]) => ({ ...p, label: processLabel(p.command) }));
  }

  async processLog(session: string, procId: unknown, lines: unknown = 200) {
    return this.backend("process_log", session, procId, lines);
  }

  models(forceRefresh = false) {
    return forceRefresh ? this.backend("models", true) : this.backend("models");
  }

  async sessionModel(session: string) {
    if (!(await this.backend("chat_of", session))) throw new BadRequestError("No chat with that id");
    const current = await this.backend("session_model", session);
    if (!isRecord(current)) throw new BadRequestError("model-controls is not enabled");
    return current;
  }

  async setSessionModel(session: string, body: unknown): Promise<Record<string, unknown>> {
    if (this.running.has(session)) throw new BadRequestError("Wait for this turn to finish");
    const result = await this.backend("set_session_model", session, body);
    if (isRecord(result) && result.confirmation) return result;
    await this.broadcast({ kind: "model.changed", session });
    return this.sessionModel(session);
  }

  async command(session: string, text: unknown) {
    const result = await this.send(session, text);
    return { output: null, sent: result.status !== "stopped" };
  }

  // Gateway turn/request events (delegated to TurnTracker)

  sessionOf(chat: string) { return this.#turns.sessionOf(chat); }
  rotateTurn(chat: string, prev: string | null, session: string | null) { return this.#turns.rotateTurn(chat, prev, session); }
  streamingSession(chat: string) { return this.#turns.streamingSession(chat); }
  turnStarted(chat: string) { return this.#turns.turnStarted(chat); }
  turnFinished(chat: string, outcome: unknown) { return this.#turns.turnFinished(chat, outcome); }
  tool(session: string, callId: unknown, name: unknown, context: unknown, state: unknown) { return this.#turns.tool(session, callId, name, context, state); }
  messageSteered(chat: string, messageId: unknown, rowId: unknown = null) { return this.#turns.messageSteered(chat, messageId, rowId); }
  syncTurns(turns: unknown) { return this.#turns.syncTurns(turns); }
  reconcileTurns(turns: unknown, beforeEpoch?: number) { return this.#turns.reconcileTurns(turns, beforeEpoch); }
  outgoing(chat: string, messageId: string, text: unknown) { return this.#turns.outgoing(chat, messageId, text); }
  ask(chat: string, request: unknown) { return this.#turns.ask(chat, request); }
  settle(requestId: string) { return this.#turns.settle(requestId); }
  answer(requestId: unknown, result: unknown) { return this.#turns.answer(requestId, result); }

  // Secrets, providers, and MCP passthroughs

  async secrets() { return this.backend("secrets"); }
  async secret(name: unknown) { return this.backend("secret", strOr(name)); }
  async setSecret(name: unknown, value: unknown, note: unknown = null) {
    await this.backend("set_secret", strOr(name), value, note);
    await this.secretsChanged();
  }
  async createSecret(name: string, value: string, note: string | null) {
    const created = await this.backend("create_secret", name, value, note);
    if (typeof created !== "boolean") throw new Error("Invalid create_secret reply");
    if (created) await this.secretsChanged();
    return created;
  }
  async removeSecret(name: unknown) {
    const removed = await this.backend("remove_secret", strOr(name));
    await this.secretsChanged();
    return removed;
  }
  async agentPasskeys() { return this.backend("agent_passkeys"); }
  async saveAgentPasskey(input: unknown) {
    const saved = await this.backend("save_agent_passkey", input);
    await this.secretsChanged();
    return saved;
  }
  async assertAgentPasskey(input: unknown, verified = false) {
    return this.backend("assert_agent_passkey", input, verified);
  }
  async removeAgentPasskey(name: unknown) {
    const removed = await this.backend("remove_agent_passkey", strOr(name));
    await this.secretsChanged();
    return removed;
  }
  async vaultLogins() { return this.backend("vault_logins"); }
  async desktopVaultCheck(token: string) { return this.backend("desktop_vault_check", token); }
  async saveVaultLogin(input: unknown) { return this.backend("save_vault_login", input); }
  async vaultLoginSecret(id: unknown) { return this.backend("vault_login_secret", strOr(id)); }
  async vaultLoginTotp(id: unknown) { return this.backend("vault_login_totp", strOr(id)); }
  async removeVaultLogin(id: unknown) { return this.backend("remove_vault_login", strOr(id)); }
  async importBitwarden(rawJson: unknown) {
    const imported = await this.backend("import_bitwarden", strOr(rawJson));
    await this.secretsChanged();
    return imported;
  }
  async secretsChanged() { await this.broadcast({ kind: "secrets.changed" }); }

  async providers() { return this.backend("providers"); }
  async setProviderKey(slug: unknown, value: unknown) {
    await this.backend("set_provider_key", strOr(slug), value);
    await this.providersChanged();
  }
  async removeProviderKey(slug: unknown) {
    await this.backend("remove_provider_key", strOr(slug));
    await this.providersChanged();
  }
  async startProviderSignin(slug: unknown) {
    const started = await this.backend("start_provider_signin", strOr(slug));
    await this.providersChanged();
    return started;
  }
  async providerSignin(slug: unknown, session: unknown) {
    const status = await this.backend("provider_signin", strOr(slug), strOr(session));
    if (field(status, "status") === "approved") await this.providersChanged();
    return status;
  }
  async startAccountSignin(slug: unknown, target: unknown = null) {
    return this.backend("start_account_signin", strOr(slug), target);
  }
  async finishAccountSignin(slug: unknown, attempt: unknown, code: unknown) {
    const result = await this.backend("finish_account_signin", strOr(slug), strOr(attempt), code);
    await this.providersChanged();
    return result;
  }
  async accountSignin(slug: unknown, attempt: unknown) {
    const status = await this.backend("account_signin", strOr(slug), strOr(attempt));
    if (field(status, "status") === "done") await this.providersChanged();
    return status;
  }
  async cancelAccountSignin(slug: unknown, attempt: unknown) {
    await this.backend("cancel_account_signin", strOr(slug), strOr(attempt));
  }
  async removeAccount(slug: unknown, account: unknown) {
    await this.backend("remove_account", strOr(slug), strOr(account));
    await this.providersChanged();
  }
  async providersChanged() {
    await this.broadcast({ kind: "providers.changed" });
  }

  async mcpServers() { return this.backend("mcp_servers"); }
  async mcpCatalog() { return this.backend("mcp_catalog"); }
  async mcpTest(name: unknown) { return this.backend("mcp_test", strOr(name)); }
  async mcpChange(method: McpWrite, ...args: unknown[]) {
    const result = await this.backend(method, ...args);
    await this.mcpChanged();
    return result;
  }
  async mcpSignin(flow: unknown) {
    const status = await this.backend("mcp_signin", strOr(flow));
    if (field(status, "status") === "approved") await this.mcpChanged();
    return status;
  }
  async mcpOauthCallback(name: unknown, code: unknown, state: unknown, error: unknown, iss: unknown) {
    return this.backend("mcp_oauth_callback", strOr(name), code, state, error, iss);
  }
  async mcpChanged() { await this.broadcast({ kind: "mcp.changed" }); }
}
