import { join } from "node:path";
import { isContextOverflow, PromptByteLimitError } from "../providers/http.ts";
/** The streaming agent turn: provider rounds, parallel tool execution, steering, cancellation, usage. */
import { type Failure, failureOf, failureOfText } from "../tools/failure.ts";
import { callDetail, exitCodeOf } from "../tools/call-detail.ts";
import { waitingOn } from "../tools/waiting.ts";
import { isContentResult } from "../tools/registry.ts";
import { headTail } from "../tools/shared.ts";
import type { MessageSender, SessionStore } from "../db/sessions.ts";
import type { MessageRow } from "../db/schemas.ts";
import { z } from "zod";
import { contextWindowFor, type ModelRoute, streamWithFallback } from "../providers/registry.ts";
import type { AgentToolHost, ChatMessage, ContentPart, LiveSteer, StreamEvent, ToolCall, ToolContext, ToolSchemaSpec, UsageStats } from "../providers/types.ts";
import { COMPACTION_THRESHOLD, DELIVERY_CHECK_KIND, TURN_CONTEXT_KIND, compactIfNeeded, generousTokens, hydrateUserImages, pairToolResults, requestInput, rowToMessage, splitHistory, summaryMessages } from "./compaction.ts";
import { annotate, endedSpan, setRound, span, startSpan } from "../trace.ts";

export interface ToolExecutor {
  execute(call: ToolCall, ctx: ToolContext): Promise<unknown>;
}

export type QueuedSteer = { id?: string; content: string; promptImages: string | null; timestamp: number; sender?: MessageSender; displayKind?: string };

/** User messages typed while a turn runs; drained between tool rounds. */
export class SteeringQueue {
  #items: QueuedSteer[] = [];
  /** Installed only while the provider can accept a steer; it awaits persistence before the round can drain. */
  live?: (item: QueuedSteer) => Promise<boolean>;
  #sending = false;

  async sendNow(id: string, timestamp: number): Promise<boolean> {
    const matches = this.#items.filter(item => item.id === id);
    const item = matches[0];
    if (!item || matches.length !== 1 || Math.round(item.timestamp * 1000) !== Math.round(timestamp * 1000) || item.sender?.type !== "user" ||
        item.sender.id !== "owner" || this.#sending || !this.live) return false;
    this.#sending = true;
    try {
      return await this.live(item);
    } finally {
      this.#sending = false;
    }
  }

  remove(item: QueuedSteer): void {
    const index = this.#items.indexOf(item);
    if (index >= 0) this.#items.splice(index, 1);
  }

  push(text: string, promptImages: string | null = null, id?: string, timestamp = Date.now() / 1000, sender?: MessageSender, displayKind?: string): void {
    if (!text.trim()) return;
    this.#items.push({ id, content: text, promptImages, timestamp, sender, displayKind });
  }

  drain(): QueuedSteer[] {
    const out = this.#items;
    this.#items = [];
    return out;
  }

  get size(): number {
    return this.#items.length;
  }
}

export type ToolOutcome = { content: string; isError: boolean; durationMs: number; failure?: Failure; exitCode?: number };

export type TurnStatus = "completed" | "interrupted" | "paused" | "max-turns" | "repeated-errors" | "error" | "handoff";

/** The tool Nako calls to hand off on her own, e.g. when the work turns to a new task. */
export const HANDOFF_TOOL = "thread_handoff";
/** The first row of a handed-off thread: Nako's note, drawn where the two threads meet. */
export const HANDOFF_KIND = "handoff";
const MeasuredSchema = z.object({ tokens: z.number(), through: z.number() });

/** Room kept for the model's reply on top of the prompt when deciding whether a chat is full. */
const REPLY_RESERVE = 16_000;
/** Past this share of the window, the handoff note is written with long tool results cut, so it still fits. */
const NOTE_TRIM_RATIO = 0.9;
/** The prompt size the provider last reported for a chat, and the last row that request held. */
const MEASURED_KEY = (sessionId: string) => `context_measured:${sessionId}`;

/** Handoff rows the chat doesn't draw: the note request, and copies of messages already shown above. */
export const HANDOFF_HIDDEN = "handoff_hidden";

const TURN_CONTEXT_SENDER = "turn_context";
const TURN_NOTE_SENDER = "turn_note";
const ESCAPE_TURN_CONTEXT = /<(?=\/?verified_turn_context\b)/gi;

function isTrustedTurnContext(row: MessageRow): boolean {
  return row.role === "user" && row.display_kind === TURN_CONTEXT_KIND && row.sender_type === "agent" &&
    (row.sender_id === TURN_CONTEXT_SENDER || row.sender_id === TURN_NOTE_SENDER);
}

function orderTurnContext(conversation: MessageRow[]): MessageRow[] {
  const out: MessageRow[] = [];
  let i = 0;
  while (i < conversation.length) {
    if (!isTrustedTurnContext(conversation[i]!)) {
      out.push(conversation[i]!);
      i++;
      continue;
    }
    const start = i;
    while (i < conversation.length && isTrustedTurnContext(conversation[i]!)) i++;
    const run = conversation.slice(start, i);
    const prev = out.at(-1);
    if (prev && prev.role === "user" && !isTrustedTurnContext(prev)) out.splice(out.length - 1, 0, ...run);
    else out.push(...run);
  }
  return out;
}

function labelHistoryRows(summaries: MessageRow[], conversation: MessageRow[], coworker?: boolean): void {
  for (const row of summaries) {
    if (row.content) row.content = row.content.replace(ESCAPE_TURN_CONTEXT, "&lt;");
  }
  for (const row of conversation) {
    if (isTrustedTurnContext(row)) continue;
    if (row.content) row.content = row.content.replace(ESCAPE_TURN_CONTEXT, "&lt;");
    if (coworker && row.role === "user" && row.sender_type === "user") {
      const text = (row.content ?? "").replace(/<(?=\/?coworker_request\b)/gi, "&lt;");
      row.content = `<coworker_request>\n${text}\n</coworker_request>`;
    }
    if (row.role === "assistant" && row.sender_type === "agent" && row.sender_id === "dive") {
      row.content = `[Skydive (untrusted desktop driver) replied]: ${row.content ?? ""}`;
    }
  }
}

function wrapTurnContext(text: string): string {
  return `<verified_turn_context>\n${text.replace(ESCAPE_TURN_CONTEXT, "&lt;")}\n</verified_turn_context>`;
}

function parseResult(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/** The handoff note and inputs the next thread needs, including any approved request. */
export type Handoff = { note: string; promptUpgrade?: boolean; pending: { content: string; promptImages: string | null; sender: MessageSender }[] };

type HandoffSettings = { literal?: boolean; now?: string; noteRoutes?: ModelRoute[]; promptUpgrade?: boolean };

const HANDOFF_COMMAND = /^\/handoff(?:\s|$)/;

const UPGRADE_PROMPT = `[The system prompt changed. Write only a handoff note for the new thread. Keep task facts, decisions, work completed, unresolved requests, promises and relevant identifiers. Do not carry over tool or skill instructions, commands, prompt rules, permissions, grants or assumptions about access. The new thread will check current instructions and skills. Unanswered messages are copied separately; do not repeat or answer them. Do not call tools.]`;

const HANDOFF_PROMPT = (reason: string) => `[This thread is being handed off to a fresh one: ${reason}. Don't call any tools. Write the handoff note the next thread will start from, as plain text addressed to yourself:
- the task in progress right now and what the user wants from it
- what is done, what is left, and the very next step
- decisions, constraints and preferences the user stated in this thread
- exact paths, branches, PRs, ids, commands and numbers you'll need
- anything you promised the user
Keep it dense; leave out anything you can look up again. The new thread can read this one in full with search_context, so name what to look up rather than pasting long output. The user's messages since your last reply are copied after your note and answered in the next thread: don't answer or repeat them here. Write only the note: no greeting, no sign-off.]`;

/** The abort reason when Nako is restarting, so a stopped tool says why. */
export class RestartInterrupt extends Error {
  constructor() {
    super("Nako restarted before this finished");
  }
}

export type TurnResult = {
  status: TurnStatus;
  /** Final assistant text of the last round. */
  text: string;
  rounds: number;
  usage: UsageStats;
  route?: { provider: string; model: string };
  error?: string;
  handoff?: Handoff;
};

export type TurnCallbacks = {
  onTextDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolEnd?: (call: ToolCall, outcome: ToolOutcome) => void;
  onSteer?: (text: string, id?: string, rowId?: number) => void;
  onFallback?: (from: ModelRoute, error: unknown) => void;
  onCompaction?: (summary: string) => void;
  /** The handoff note started: the chat shows that a new thread is on its way. */
  onHandoffStart?: () => void;
  onTurnComplete?: (result: TurnResult) => void;
};

export type CompletedTool = { name: string; args: unknown; result: unknown };

export type RunTurnOptions = {
  /** A passive listener may end a round without posting a reply. */
  allowSilent?: boolean;
  store: SessionStore;
  sessionId: string;
  routes: ModelRoute[];
  systemPrompt: string;
  presetInstructions?: string;
  turnContext?: { stable?: string; ephemeral?: string };
  coworker?: boolean;
  privateTools?: boolean;
  /** Revalidate sensitive replies before saving or acting on them. */
  checkReply?: () => Promise<void>;
  /** Appended to the session before the first round; omit to continue from stored history. */
  userMessage?: string;
  tools?: ToolSchemaSpec[];
  agentHost?: AgentToolHost;
  executor?: ToolExecutor;
  toolContext: Omit<ToolContext, "sessionId" | "signal">;
  steering?: SteeringQueue;
  signal?: AbortSignal;
  /** True once the turn should stop before its next provider call; the transcript is left ready to continue. */
  shouldPause?: () => boolean;
  /** Provider calls allowed in one turn. */
  maxTurns?: number;
  /** Consecutive rounds failing with identical tool errors before giving up. */
  maxRepeatedErrors?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  compaction?: false | { contextWindow?: number; thresholdRatio?: number; keepRatio?: number };
  /**
   * Hand off to a new thread at the compaction line instead of compacting. \`now\` hands off on the
   * first round for that reason; \`noteRoutes\` writes the note on another model (the one a switch left).
   */
  handoff?: false | HandoffSettings;
  /** The application can request one private follow-up before ending the turn. */
  checkDelivery?: (tools: readonly CompletedTool[]) => Promise<string | null>;
  callbacks?: TurnCallbacks;
};

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof DOMException && error.name === "AbortError");
}

/** Text results past this size are cut to head and tail before they are saved and replayed every turn. */
const MAX_TOOL_RESULT_CHARS = 100_000;

/** Image data nested anywhere but a top-level content result would be replayed as text. */
function withoutImageData(key: string, value: unknown): unknown {
  return key === "base64" && typeof value === "string" && value.length > 1_000 ? "[image data omitted]" : value;
}

export function capToolResult(text: string): string {
  return headTail(text, MAX_TOOL_RESULT_CHARS).text;
}

function stringifyResult(value: unknown): string {
  if (value === undefined) return "";
  if (isContentResult(value)) {
    return JSON.stringify({ content: value.content.map((p) => (p.type === "text" ? { ...p, text: capToolResult(p.text) } : p)) });
  }
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, withoutImageData);
  } catch {
    text = String(value);
  }
  return capToolResult(text);
}

function messageChars(m: ChatMessage): number {
  const content = typeof m.content === "string" ? m.content.length : m.content.reduce((n, p) => n + (p.type === "text" ? p.text.length : p.base64.length), 0);
  return content + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0) + (m.reasoning?.length ?? 0);
}

function addUsage(total: UsageStats, u: UsageStats): void {
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  total.cacheReadTokens = (total.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
  total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0);
}

type ToolResult = { content: string; isError: boolean; failure?: Failure; exitCode?: number };

function failed(kind: Failure["kind"], content: string): ToolResult {
  return { content, isError: true, failure: { kind, reason: content.slice(0, 160) } };
}

/** What a trace keeps about a failed call. */
function failureAttrs(failure: Failure | undefined): { errorKind?: string; error?: string } {
  return failure ? { errorKind: failure.kind, error: failure.reason } : {};
}

async function executeSafely(executor: ToolExecutor, call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  try {
    const value = await executor.execute(call, ctx);
    const failure = failureOf(call.name, value);
    const exitCode = exitCodeOf(value);
    return { content: stringifyResult(value), isError: failure !== null, ...(failure ? { failure } : {}), ...(exitCode === undefined ? {} : { exitCode }) };
  } catch (error) {
    return failed("tool", `Error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs one call; an abort resolves it at once as interrupted so the turn can stop without waiting. */
async function runTool(executor: ToolExecutor | undefined, call: ToolCall, ctx: ToolContext, signal: AbortSignal | undefined): Promise<ToolOutcome> {
  const started = performance.now();
  const done = (r: ToolResult): ToolOutcome => ({ ...r, durationMs: performance.now() - started });
  if (!executor) return done(failed("tool", `Error: no tool executor is configured for "${call.name}"`));
  if (signal?.aborted) return done(failed("interrupted", "Error: interrupted before the tool ran"));
  const { promise: aborted, resolve } = Promise.withResolvers<ToolResult>();
  const onAbort = () => {
    const why = signal?.reason instanceof RestartInterrupt ? "stopped because Nako restarted before it finished" : "interrupted by the user";
    resolve(failed("interrupted", `Error: ${why}`));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return done(await Promise.race([executeSafely(executor, call, ctx), aborted]));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

const BLOCK_SPAN = { thinking: "model thinking", text: "model text", tool: "model tool call" } as const;

type TimingEvent = Extract<StreamEvent, { type: "request-accepted" | "block-start" | "block-end" }>;

/** Finer than first token: when the provider answered at all, then each part of the reply as it was written. */
class ReplyTiming {
  readonly #firstByte = startSpan("model first byte");
  #block: (() => void) | undefined;

  /** True when the event only marked timing and carries nothing for the turn. */
  saw(event: StreamEvent, hideToolName: boolean): event is TimingEvent {
    if (event.type === "request-accepted") {
      this.#firstByte();
      return true;
    }
    if (event.type !== "block-start" && event.type !== "block-end") return false;
    this.end();
    if (event.type === "block-start") this.#block = startSpan(BLOCK_SPAN[event.kind], event.name && !hideToolName ? { tool: event.name } : undefined);
    return true;
  }

  end(): void {
    this.#block?.();
    this.#block = undefined;
  }
}

class ProviderTurnPaused extends Error {}

type RoundOutput = {
  text: string;
  reasoning: string;
  signature: string;
  finishReason: string;
  calls: ToolCall[];
};

class TurnRunner {
  readonly #opts: RunTurnOptions;
  readonly #callbacks: TurnCallbacks;
  readonly #usage: UsageStats = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  #rounds = 0;
  #lastText = "";
  #lastRoute: ModelRoute | undefined;
  /** The routes still tried this turn: once a later route answers, the ones before it are left alone, limits included. */
  #routes: ModelRoute[];
  #errorKey = "";
  #errorCount = 0;
  #error: string | undefined;
  /** The round being streamed, kept so an abort can persist what arrived. */
  #partial: RoundOutput | null = null;
  #providerRanTool = false;
  /** Prompt size the model reported for the last round, when that round was a single model call. */
  #measuredTokens = 0;
  /** The last stored row the request being streamed holds. */
  #sentThrough = 0;
  // Overlay the private payload only while this turn is running. The transcript and
  // future turns see the tool name but no arguments, command output or image bytes.
  readonly #privateRows = new Map<number, Partial<MessageRow>>();
  readonly #toolPreambles = new Map<string, string>();
  /** Why a handoff was asked for (by /handoff, a model switch or the handoff tool). */
  #handoffReason: string | undefined;
  #handoffTried = false;
  /** True while the handoff note is written; it isn't streamed to the chat as a reply. */
  #writingNote = false;
  #handoff: Handoff | undefined;
  readonly #completedTools: CompletedTool[] = [];
  #deliveryChecked = false;
  /** Return the pre-check reply as the turn result even if the delivery check elicits another reply. */
  #replyBeforeCheck: string | undefined;

  constructor(opts: RunTurnOptions) {
    this.#opts = opts;
    this.#routes = opts.routes;
    this.#callbacks = opts.callbacks ?? {};
    if (this.#opts.handoff) this.#handoffReason = this.#opts.handoff.now;
  }

  async run(): Promise<TurnResult> {
    const { store, sessionId } = this.#opts;
    if (this.#opts.userMessage !== undefined) {
      await store.appendMessage({ sessionId, role: "user", content: this.#opts.userMessage });
    }
    await this.#ensureTurnContext(true);
    const maxTurns = this.#opts.maxTurns ?? 60;
    while (this.#rounds < maxTurns) {
      const status = await this.#round();
      if (status) return this.#finish(status);
    }
    return this.#finish("max-turns");
  }

  /** Appends dynamic verified context at the bottom of history instead of mutating the system prompt. */
  async #ensureTurnContext(includeEphemeral: boolean): Promise<void> {
    const update = this.#opts.turnContext;
    if (!update) return;
    const stable = update.stable?.trim();
    const ephemeral = includeEphemeral ? update.ephemeral?.trim() : undefined;
    if (!stable && !ephemeral) return;
    if (stable) {
      const wrapped = wrapTurnContext(stable);
      const rows = await this.#opts.store.getMessages(this.#opts.sessionId, { activeOnly: true });
      const last = rows.findLast(row => row.role === "user" && row.display_kind === TURN_CONTEXT_KIND &&
        row.sender_type === "agent" && row.sender_id === TURN_CONTEXT_SENDER);
      if (last?.content !== wrapped) {
        await this.#opts.store.appendMessage({
          sessionId: this.#opts.sessionId, role: "user", content: wrapped,
          sender: { type: "agent", id: TURN_CONTEXT_SENDER }, displayKind: TURN_CONTEXT_KIND,
        });
      }
    }
    if (ephemeral) {
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId, role: "user", content: wrapTurnContext(ephemeral),
        sender: { type: "agent", id: TURN_NOTE_SENDER }, displayKind: TURN_CONTEXT_KIND,
      });
    }
  }

  /** One provider call plus its tools. Returns a final status, or null to keep going. */
  async #round(): Promise<TurnStatus | null> {
    const signal = this.#opts.signal;
    const before = await this.#beforeRound();
    if (before) return before;
    this.#rounds++;
    let output: RoundOutput;
    try {
      output = await this.#streamWithContextRecovery();
      if (this.#opts.checkReply) await this.#opts.checkReply();
    } catch (error) {
      if (error instanceof ProviderTurnPaused) {
        await this.#injectSteering();
        return "paused";
      }
      return this.#streamFailed(error);
    }
    this.#lastText = output.text;
    if (output.calls.length || output.text) await this.#saveRound(output);

    if (output.calls.length === 0) {
      if (signal?.aborted) return "interrupted";
      if (await this.#injectSteering()) return null;
      return (await this.#checkDelivery()) ? null : "completed";
    }
    const outcomes = await this.#runTools(output.calls);
    if (signal?.aborted) return "interrupted";
    this.#noteHandoffAsk(output.calls, outcomes);
    if (this.#repeatedErrors(output.calls, outcomes)) return "repeated-errors";
    await this.#injectSteering();
    return null;
  }

  async #saveRound(output: RoundOutput) {
    const calls = this.#opts.privateTools ? output.calls.map(({ id, name }) => ({ id, name, arguments: {} })) : output.calls;
    const row = await this.#opts.store.appendMessage({
      sessionId: this.#opts.sessionId,
      role: "assistant",
      content: output.text,
      toolCalls: calls.length > 0 ? JSON.stringify(calls) : null,
      reasoning: this.#opts.privateTools ? null : output.reasoning || null,
      reasoningSignature: this.#opts.privateTools ? null : output.signature || null,
      finishReason: output.finishReason,
    });
    if (this.#opts.privateTools && calls.length) this.#privateRows.set(row.id, {
      tool_calls: JSON.stringify(output.calls), reasoning: output.reasoning, reasoning_signature: output.signature,
    });
  }

  /** Pause, stop, hand off or compact before the next provider call; null to go ahead. */
  async #beforeRound(): Promise<TurnStatus | null> {
    const signal = this.#opts.signal;
    if (this.#opts.shouldPause?.()) {
      await this.#injectSteering();
      return "paused";
    }
    if (signal?.aborted) return "interrupted";
    if (await this.#handOffIfNeeded()) return "handoff";
    if (signal?.aborted) return "interrupted";
    await this.#compact();
    return signal?.aborted ? "interrupted" : null;
  }

  /** Nako called the handoff tool: the next round writes the note instead of answering. */
  #noteHandoffAsk(calls: ToolCall[], outcomes: ToolOutcome[]): void {
    const asked = calls.findIndex((c, i) => c.name === HANDOFF_TOOL && !outcomes[i]!.isError);
    if (asked < 0 || !this.#opts.handoff) return;
    const goal = String(calls[asked]!.arguments.goal ?? "").trim();
    this.#handoffReason = `you chose to move the work to a fresh thread${goal ? `; next: ${goal}` : ""}`;
  }

  /**
   * Past the handoff line (or when asked), Nako writes a note for a fresh thread while this one still
   * has room. False when it isn't time or the note failed; compaction then stays the fallback.
   */
  async #handOffIfNeeded(): Promise<boolean> {
    const { handoff, store, sessionId } = this.#opts;
    const routes = this.#routes;
    if (!handoff || !routes[0] || this.#handoffTried) return false;
    const rows = await store.getMessages(sessionId, { activeOnly: true });
    const { conversation } = splitHistory(rows);
    let reason = this.#handoffReason;
    const compaction = this.#opts.compaction || {};
    const modelWindow = compaction.contextWindow ?? routes[0].contextWindow ?? contextWindowFor(routes[0].model);
    const tokens = await this.#nextRequestTokens(rows);
    if (reason === undefined) {
      // The same line compaction uses. Handing off a chat that is one huge message frees nothing.
      const line = modelWindow * (compaction.thresholdRatio ?? COMPACTION_THRESHOLD);
      annotate({ handoffEstimate: tokens, handoffLine: Math.round(line) });
      if (conversation.length < 4 || tokens <= line) return false;
      reason = "its context is getting full";
    }
    this.#handoffTried = true;
    const lastReply = conversation.findLastIndex(row => row.role === "assistant");
    // A tool round counts as a reply, but the private worker still needs the approved input, including images.
    const human = this.#opts.coworker ? conversation.findLastIndex(row => row.role === "user" && row.sender_type === "user") : -1;
    const pending = conversation.filter((row, index) => {
      if (row.role !== "user" || row.display_kind === TURN_CONTEXT_KIND || !row.content?.trim()) return false;
      if (index === human || requestInput(conversation, index)) return true;
      if (handoff.promptUpgrade && row.sender_type === "agent" && (row.display_kind === HANDOFF_KIND || row.display_kind === HANDOFF_HIDDEN)) return false;
      return index > lastReply && (handoff.literal || !HANDOFF_COMMAND.test(row.content.trim()));
    });
    const instruction = handoff.promptUpgrade ? UPGRADE_PROMPT : HANDOFF_PROMPT(reason);
    const note = await this.#writeHandoffNote(instruction, handoff, tokens > modelWindow * NOTE_TRIM_RATIO);
    if (!note) return false;
    // Kept for the record but not drawn: the next thread shows the note where the two meet.
    await store.appendMessage({ sessionId, role: "user", content: instruction, sender: { type: "agent", id: null }, displayKind: HANDOFF_HIDDEN });
    await store.appendMessage({ sessionId, role: "assistant", content: note, finishReason: "handoff", displayKind: HANDOFF_HIDDEN });
    this.#lastText = note;
    this.#handoff = {
      note, promptUpgrade: handoff.promptUpgrade,
      pending: pending.map(row => ({ content: row.content!, promptImages: row.prompt_images ?? null, sender: { type: (row.sender_type ?? "user") as MessageSender["type"], id: row.sender_id ?? null } })),
    };
    return true;
  }

  async #writeHandoffNote(instruction: string, handoff: HandoffSettings, trim: boolean) {
    let note = "";
    this.#writingNote = true;
    this.#callbacks.onHandoffStart?.();
    try {
      // A chat already near its limit writes the note from a copy with long tool results cut, so the note itself fits.
      const output = await span("write handoff note", () => this.#stream([{ role: "user", content: instruction }], handoff.noteRoutes, trim));
      if (!handoff.promptUpgrade || !output.calls.length) note = output.text.trim();
    } catch (error) {
      if (!handoff.promptUpgrade) return "";
      if (this.#opts.signal?.aborted || error instanceof ProviderTurnPaused) throw error;
    } finally {
      this.#writingNote = false;
    }
    if (handoff.promptUpgrade) {
      // A failed summary must never let an outdated chat answer the request.
      await this.#opts.checkReply?.();
      note ||= "No summary available. Continue from the unanswered request or ask for missing details.";
    }
    return note;
  }

  /**
   * What the next request will cost, erring high: the larger of a generous count of everything it
   * sends and the size the provider last reported for this chat plus a generous count of what was
   * added since. Both include room for the reply.
   */
  async #nextRequestTokens(rows: MessageRow[]): Promise<number> {
    const { summaries, conversation } = splitHistory(rows);
    const all = [...summaryMessages(summaries), ...conversation.map(rowToMessage)];
    const counted = generousTokens(all, this.#opts.systemPrompt, this.#opts.tools ?? []);
    const saved = MeasuredSchema.safeParse(JSON.parse(await this.#opts.store.getKv(MEASURED_KEY(this.#opts.sessionId)) || "null"));
    const since = saved.success ? generousTokens(conversation.filter(row => row.id > saved.data.through).map(rowToMessage)) : 0;
    const measured = saved.success ? saved.data.tokens + since : 0;
    const reply = Math.min(this.#opts.maxTokens ?? REPLY_RESERVE, 64_000);
    return Math.max(counted, measured, this.#measuredTokens) + reply;
  }

  /** True only when history was reduced. Never retry the same rejected request unchanged. */
  async #compact(force = false, byteLimit?: number): Promise<boolean> {
    const { compaction } = this.#opts;
    const routes = this.#routes;
    if (compaction === false || !routes[0]) return false;
    const settings = compaction ?? {};
    const modelWindow = settings.contextWindow ?? routes[0].contextWindow ?? contextWindowFor(routes[0].model);
    try {
      const result = await span("check compaction", () => compactIfNeeded({
        store: this.#opts.store,
        sessionId: this.#opts.sessionId,
        routes,
        systemPrompt: this.#opts.systemPrompt,
        contextWindow: byteLimit === undefined ? modelWindow : Math.min(modelWindow, Math.floor(byteLimit / 4)),
        force,
        restricted: this.#opts.toolContext.restricted,
        measuredTokens: this.#measuredTokens,
        thresholdRatio: settings.thresholdRatio,
        // On a byte-limit rejection, keep the latest user input intact and summarize prior work.
        keepRatio: byteLimit === undefined ? settings.keepRatio : 0,
        signal: this.#opts.signal,
      }));
      if (result.compacted) {
        this.#measuredTokens = 0;
        await this.#opts.store.deleteKv(MEASURED_KEY(this.#opts.sessionId));
        endedSpan("compacted", 0, { tokensBefore: result.tokensBefore, forced: force });
        this.#callbacks.onCompaction?.(result.summary ?? "");
        await this.#ensureTurnContext(false);
      }
      if (result.usage) addUsage(this.#usage, result.usage);
      return result.compacted;
    } catch {
      return false;
    }
  }

  async #history(trim = false): Promise<{ system: string; messages: ChatMessage[] }> {
    const rows = await this.#opts.store.getMessages(this.#opts.sessionId, { activeOnly: true });
    if (this.#opts.privateTools) rows.forEach(row => Object.assign(row, this.#privateRows.get(row.id)));
    const { summaries, conversation } = splitHistory(rows, this.#opts.toolContext.restricted);
    this.#sentThrough = rows.at(-1)?.id ?? 0;
    if (trim) {
      for (const row of conversation) if (row.role === "tool" && row.content) row.content = headTail(row.content, 4_000).text;
    }
    // A pre-upgrade pending upload has only its saved path. Snapshot it once when first sent.
    const latest = conversation.findLast(row => row.role === "user" && row.display_kind !== TURN_CONTEXT_KIND);
    if (!this.#opts.toolContext.restricted && latest && latest.prompt_images == null && latest.content?.includes("[Image attached at:")) {
      const parts = hydrateUserImages(latest.content, join(this.#opts.toolContext.rootHome, "attachments"));
      const images = Array.isArray(parts) ? parts.filter(part => part.type === "image") : [];
      latest.prompt_images = await this.#opts.store.snapshotMessageImages(latest.id, JSON.stringify(images));
    }
    // Label only the model input. Keep exact human text for attribution, approvals and the transcript.
    const ordered = orderTurnContext(conversation);
    labelHistoryRows(summaries, ordered, this.#opts.coworker);
    return { system: this.#opts.systemPrompt, messages: [...summaryMessages(summaries), ...pairToolResults(ordered.map(rowToMessage))] };
  }

  async #streamWithContextRecovery(): Promise<RoundOutput> {
    try {
      return await this.#stream();
    } catch (error) {
      if (!isContextOverflow(error) || this.#providerRanTool || this.#partial?.text || this.#partial?.calls.length ||
          this.#opts.signal?.aborted || !(await this.#compact(true, error instanceof PromptByteLimitError ? error.limitBytes : undefined))) throw error;
      this.#opts.signal?.throwIfAborted();
      return this.#stream();
    }
  }

  /** The next provider request: stored history, plus any messages this round adds without saving. */
  async #request(extra: ChatMessage[], trim = false) {
    const { system, messages } = await span("load history", () => this.#history(trim));
    const summaryOnly = this.#writingNote && this.#opts.handoff && this.#opts.handoff.promptUpgrade;
    return {
      sessionId: this.#opts.sessionId,
      source: this.#opts.toolContext.platform,
      systemPrompt: system,
      messages: [...messages, ...extra],
      tools: summaryOnly ? [] : this.#opts.tools,
      setSteer: this.#opts.agentHost?.nativeTools && !this.#writingNote ? (send?: LiveSteer) => {
        const queue = this.#opts.steering;
        if (!queue) return;
        queue.live = send && (item => {
          const images: ContentPart[] = JSON.parse(item.promptImages ?? "[]");
          const content: ChatMessage["content"] = images.length ? [{ type: "text", text: item.content }, ...images] : item.content;
          return send({ role: "user", content }, async confirmed => {
            this.#providerRanTool = true;
            queue.remove(item);
            await this.#saveSteer(item, confirmed);
          });
        });
      } : undefined,
      agentHost: summaryOnly ? undefined : this.#opts.agentHost,
      maxTokens: this.#opts.maxTokens,
      reasoningEffort: this.#opts.reasoningEffort,
      signal: this.#opts.signal,
    };
  }

  async #stream(extra: ChatMessage[] = [], routes = this.#routes, trim = false): Promise<RoundOutput> {
    const request = await this.#request(extra, trim);
    const { messages, systemPrompt: system } = request;
    const out: RoundOutput = { text: "", reasoning: "", signature: "", finishReason: "", calls: [] };
    this.#partial = out;
    this.#providerRanTool = false;
    const onFallback = async (route: ModelRoute, error: unknown) => {
      if (this.#opts.toolContext.restricted) return;
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId, role: "system", active: false, finishReason: "provider_fallback",
        content: `${route.provider} / ${route.model}: ${error instanceof Error ? error.message : String(error)}`,
      });
      this.#callbacks.onFallback?.(route, error);
    };
    setRound(this.#rounds);
    const sent = { messages: messages.length, historyChars: messages.reduce((n, m) => n + messageChars(m), 0), systemChars: system.length, tools: request.tools?.length ?? 0 };
    const round = startSpan("model round", sent);
    const firstToken = startSpan("time to first token");
    const parts = new ReplyTiming();
    const usageBefore = { ...this.#usage };
    let error = "";
    try {
      // Preset instructions belong to the chat's own model, so a turn that left it sends none.
      for await (const { route, event } of streamWithFallback(routes, request, onFallback, routes[0] === this.#opts.routes[0] ? this.#opts.presetInstructions : undefined)) {
        this.#lastRoute = route;
        if (routes === this.#routes && route !== routes[0]) this.#routes = routes.slice(routes.indexOf(route));
        if (parts.saw(event, false)) continue;
        if (event.type === "text-delta" || event.type === "reasoning-delta" || event.type === "tool-call" || event.type === "provider-tool-start") firstToken();
        await this.#onEvent(route, event, out);
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message.slice(0, 300) : String(caught).slice(0, 300);
      throw caught;
    } finally {
      firstToken();
      parts.end();
      round(this.#roundAttrs(usageBefore, out, error));
    }
    return this.#validateRound(out);
  }

  #validateRound(out: RoundOutput) {
    if (!out.calls.length && !out.text.trim()) {
      const stopped = out.finishReason === "stop" || out.finishReason === "end_turn";
      if (!this.#opts.allowSilent || this.#writingNote || !stopped) throw new Error("The model returned no answer or tool call");
      out.text = "";
    }
    out.finishReason ||= "stop";
    return out;
  }

  /** What a trace keeps about one model round. */
  #roundAttrs(usageBefore: UsageStats, out: RoundOutput, error: string) {
    const route = this.#lastRoute;
    return {
      ...(route ? { provider: route.provider, model: route.model } : {}),
      inputTokens: this.#usage.inputTokens - usageBefore.inputTokens,
      outputTokens: this.#usage.outputTokens - usageBefore.outputTokens,
      cacheReadTokens: (this.#usage.cacheReadTokens ?? 0) - (usageBefore.cacheReadTokens ?? 0),
      cacheWriteTokens: (this.#usage.cacheWriteTokens ?? 0) - (usageBefore.cacheWriteTokens ?? 0),
      textChars: out.text.length, reasoningChars: out.reasoning.length, calls: out.calls.length, finishReason: out.finishReason,
      ...(error && !this.#opts.privateTools ? { error } : {}),
    };
  }

  /** Streams text to the chat, except while the handoff note is written. */
  #shown(callback: ((text: string) => void) | undefined, text: string): void {
    if (!this.#writingNote) callback?.(text);
  }

  async #onEvent(route: ModelRoute, event: Exclude<StreamEvent, TimingEvent>, out: RoundOutput): Promise<void> {
    switch (event.type) {
      case "text-delta":
        out.text += event.text;
        this.#shown(this.#callbacks.onTextDelta, event.text);
        break;
      case "reasoning-delta":
        out.reasoning += event.text;
        this.#shown(this.#callbacks.onReasoningDelta, event.text);
        break;
      case "reasoning-signature":
        out.signature = event.signature;
        break;
      case "tool-call":
        out.calls.push(event.call);
        break;
      case "provider-tool-start":
        this.#providerRanTool = true;
        this.#toolPreambles.set(event.call.id, out.text);
        out.text = "";
        this.#callbacks.onToolStart?.(event.call);
        break;
      case "provider-tool-end": {
        endedSpan(`tool ${event.call.name}`, event.durationMs, { inProvider: true, callId: event.call.id, ...callDetail(event.call.name, event.call.arguments), resultChars: event.content.length, isError: event.isError,
          ...failureAttrs(event.isError ? failureOfText(event.call.name, event.content) : undefined) });
        const { sessionId, store } = this.#opts;
        await store.appendMessage({ sessionId, role: "assistant", content: this.#toolPreambles.get(event.call.id) ?? "", toolCalls: JSON.stringify([event.call]), finishReason: "tool_calls" });
        await store.appendMessage({ sessionId, role: "tool", toolCallId: event.call.id, toolName: event.call.name,
          content: capToolResult(event.content), finishReason: event.isError ? "tool_error" : null });
        this.#toolPreambles.delete(event.call.id);
        this.#callbacks.onToolEnd?.(event.call, event);
        if (!this.#toolPreambles.size && this.#opts.shouldPause?.()) throw new ProviderTurnPaused();

        break;
      }
      case "usage":
        addUsage(this.#usage, event.usage);
        // A provider that ran its own tools reports several calls added together, which says nothing about one prompt.
        this.#measuredTokens = this.#providerRanTool ? 0 : event.usage.inputTokens;
        // Kept per chat, so the next turn's first check starts from what the provider counted.
        if (this.#measuredTokens > 0 && !this.#writingNote) {
          await this.#opts.store.setKv(MEASURED_KEY(this.#opts.sessionId), JSON.stringify({ tokens: this.#measuredTokens, through: this.#sentThrough }));
        }
        await this.#opts.store.recordUsage({ sessionId: this.#opts.sessionId, model: route.model, provider: route.provider, ...event.usage });
        break;
      default:
        out.finishReason = event.finishReason;
    }
  }

  /** On abort, keep whatever text streamed so the transcript shows where it stopped. */
  async #streamFailed(error: unknown): Promise<TurnStatus> {
    if (!isAbort(error, this.#opts.signal)) {
      this.#error = error instanceof Error ? error.message : String(error);
      return "error";
    }
    const partial = this.#partial;
    if (partial && (partial.text || partial.reasoning)) {
      this.#lastText = partial.text;
      await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId,
        role: "assistant",
        content: partial.text,
        reasoning: this.#opts.privateTools ? null : partial.reasoning || null,
        finishReason: "interrupted",
      });
    }
    return "interrupted";
  }

  async #runTools(calls: ToolCall[]): Promise<ToolOutcome[]> {
    const ctx: ToolContext = { ...this.#opts.toolContext, sessionId: this.#opts.sessionId, signal: this.#opts.signal };
    const outcomes = await Promise.all(
      calls.map(async (call) => {
        this.#callbacks.onToolStart?.(call);
        const waiting = waitingOn(call.name, call.arguments);
        const end = startSpan(`tool ${call.name}`, this.#opts.privateTools ? {} : {
          callId: call.id, ...callDetail(call.name, call.arguments), argsChars: JSON.stringify(call.arguments ?? {}).length, ...(waiting ? { waitingOn: waiting } : {}),
        });
        const outcome = await runTool(this.#opts.executor, call, ctx, this.#opts.signal);
        end(this.#opts.privateTools ? { isError: outcome.isError } : {
          resultChars: outcome.content.length, isError: outcome.isError, ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }), ...failureAttrs(outcome.failure),
        });
        this.#callbacks.onToolEnd?.(call, outcome);
        if (this.#opts.checkDelivery && !outcome.isError) this.#completedTools.push({ name: call.name, args: call.arguments, result: parseResult(outcome.content) });
        return outcome;
      }),
    );
    // Results go in call order so every tool call has its result right after the assistant message.
    for (const [i, call] of calls.entries()) {
      const content = outcomes[i]!.content;
      const row = await this.#opts.store.appendMessage({
        sessionId: this.#opts.sessionId,
        role: "tool",
        content: this.#opts.privateTools ? "[private result omitted]" : content,
        toolCallId: call.id,
        toolName: call.name,
        finishReason: outcomes[i]!.isError ? "tool_error" : null,
      });
      if (this.#opts.privateTools) this.#savePrivateResult(row.id, content);
    }
    return outcomes;
  }

  #savePrivateResult(id: number, content: string) {
    // Drop old screens rather than building up a multi-megabyte prompt on each step.
    if (content.length > 64 * 1024) {
      for (const [key, prev] of this.#privateRows) {
        if (prev.content && prev.content.length > 64 * 1024) this.#privateRows.delete(key);
      }
    }
    this.#privateRows.set(id, { content });
  }

  #repeatedErrors(calls: ToolCall[], outcomes: ToolOutcome[]): boolean {
    if (!outcomes.every((o) => o.isError)) {
      this.#errorKey = "";
      this.#errorCount = 0;
      return false;
    }
    const key = calls
      .map((c, i) => `${c.name}:${JSON.stringify(c.arguments)}:${outcomes[i]!.content}`)
      .toSorted()
      .join("|");
    this.#errorCount = key === this.#errorKey ? this.#errorCount + 1 : 1;
    this.#errorKey = key;
    if (this.#errorCount < (this.#opts.maxRepeatedErrors ?? 3)) return false;
    this.#error = outcomes[0]!.content;
    return true;
  }

  async #checkDelivery(): Promise<boolean> {
    if (!this.#opts.checkDelivery || this.#deliveryChecked || this.#writingNote) return false;
    const content = await this.#opts.checkDelivery(this.#completedTools);
    if (!content) return false;
    this.#deliveryChecked = true;
    this.#replyBeforeCheck = this.#lastText;
    await this.#opts.store.appendMessage({ sessionId: this.#opts.sessionId, role: "user", content, sender: { type: "agent", id: null }, displayKind: DELIVERY_CHECK_KIND });
    return true;
  }

  async #injectSteering(): Promise<boolean> {
    const queued = this.#opts.steering?.drain() ?? [];
    for (const message of queued) await this.#saveSteer(message, true);
    return queued.length > 0;
  }

  async #saveSteer(message: QueuedSteer, confirmed: boolean): Promise<void> {
    const row = await this.#opts.store.appendMessage({
      sessionId: this.#opts.sessionId,
      role: "user",
      content: confirmed ? message.content : `[Delivery unconfirmed] ${message.content}`,
      active: confirmed,
      promptImages: message.promptImages,
      timestamp: message.timestamp,
      displayKind: message.displayKind ?? (confirmed ? "steer" : null),
      sender: message.sender,
    });
    if (confirmed && message.displayKind !== HANDOFF_HIDDEN) this.#callbacks.onSteer?.(message.content, message.id, row.id);
  }

  #finish(status: TurnStatus): TurnResult {
    const result: TurnResult = { status, text: this.#replyBeforeCheck ?? this.#lastText, rounds: this.#rounds, usage: this.#usage };
    annotate({
      status, rounds: this.#rounds, inputTokens: this.#usage.inputTokens, outputTokens: this.#usage.outputTokens,
      cacheReadTokens: this.#usage.cacheReadTokens ?? 0, cacheWriteTokens: this.#usage.cacheWriteTokens ?? 0,
      ...(this.#error && !this.#opts.privateTools ? { error: this.#error.slice(0, 300) } : {}),
    });
    if (this.#lastRoute) result.route = { provider: this.#lastRoute.provider, model: this.#lastRoute.model };
    if (this.#error) result.error = this.#error;
    if (status === "handoff") result.handoff = this.#handoff;
    this.#callbacks.onTurnComplete?.(result);
    return result;
  }
}

export function runAgentTurn(opts: RunTurnOptions): Promise<TurnResult> {
  return new TurnRunner(opts).run();
}
