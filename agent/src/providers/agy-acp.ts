import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { type AgyToolTurn, RESULT_PAGE_TOOL, serveAgyTools } from "./agy-mcp.ts";
import { ProviderHttpError } from "./http.ts";
import type { AgentToolHost, StreamEvent, ToolCall, ToolSchemaSpec } from "./types.ts";

const TOOL_RUN_LIMIT_MS = 30 * 60_000;

export type AcpPromptPart = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };
type Update = {
  sessionUpdate: string;
  toolCallId?: string;
  title?: string;
  status?: string;
  kind?: string;
  content?: { type: string; text?: string } | unknown[];
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
};

function nakoTool(update: Update, host?: AgentToolHost): string | undefined {
  const direct = /^Run mcp_nako_([\w-]+)\??$/.exec(update.title ?? "")?.[1];
  const raw = update.rawInput;
  const proxy =
    raw?.ServerName === "nako" && typeof raw.ToolName === "string" && update.title === `MCP Tool ${raw.ToolName}?`
      ? raw.ToolName
      : undefined;
  const name = direct ?? proxy;
  return host && [...host.tools, RESULT_PAGE_TOOL].some((tool) => tool.name === name) ? name : undefined;
}

type AcpResult = {
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean };
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
  };
  sessionId?: string;
  models?: { currentModelId?: string };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; thoughtTokens?: number; cachedReadTokens?: number };
};

type Frame = {
  id?: number;
  method?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params?: any;
  result?: AcpResult;
  error?: { message?: unknown };
};

function canAppendSystem(caps: AcpResult["agentCapabilities"]): boolean {
  return caps?.["_meta"]?.antigravity?.systemPrompt?.append === true;
}

function* finishTurn(result: AcpResult, answer: string): Generator<StreamEvent> {
  const { stopReason, usage } = result;
  if (stopReason !== "end_turn") throw new Error(`Antigravity turn ended: ${stopReason}`);
  if (!answer.trim()) throw new Error("Antigravity returned no final answer");
  if (usage)
    yield {
      type: "usage",
      usage: {
        inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0),
        outputTokens: usage.outputTokens ?? 0,
        reasoningTokens: usage.thoughtTokens ?? 0,
        cacheReadTokens: usage.cachedReadTokens ?? 0,
      },
    };
  yield { type: "done", finishReason: "stop" };
}

function toolEndContent(u: Update): string {
  const raw = u.rawOutput;
  if (u.status === "failed" && raw && typeof raw === "object" && !Array.isArray(raw)) {
    const out = (raw as Record<string, unknown>).output;
    if (typeof out === "string") {
      if (out.trim()) return out.trim();
      if (Object.keys(raw).length === 1) return "Tool failed with no output";
    }
    if (Object.keys(raw).length === 0) return "Tool failed with no output";
  }
  const output = raw ?? u.content ?? u.status;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  return u.status === "failed" && !text.trim() ? "Tool failed with no output" : text;
}

class AcpTranscript {
  answer = "";
  readonly running = new Map<string, { call: ToolCall; started: number }>();
  readonly seen = new Set<string>();
  constructor(readonly host?: AgentToolHost) {}

  *update(u: Update): Generator<StreamEvent> {
    if (!Array.isArray(u.content) && u.content?.type === "text" && u.content.text) {
      if (u.sessionUpdate === "agent_message_chunk") {
        this.answer += u.content.text;
        yield { type: "text-delta", text: u.content.text };
      }
      if (u.sessionUpdate === "agent_thought_chunk") yield { type: "reasoning-delta", text: u.content.text };
    }
    yield* this.tool(u);
  }
  *interrupted(reason: string): Generator<StreamEvent> {
    for (const entry of this.running.values()) {
      yield { type: "provider-tool-end", call: entry.call, content: reason, isError: true, durationMs: performance.now() - entry.started };
    }
    this.running.clear();
  }

  *tool(u: Update): Generator<StreamEvent> {
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return;
    const id = u.toolCallId;
    if (!id || this.seen.has(id)) return;
    let entry = this.running.get(id);
    if (!entry) {
      const name = nakoTool(u, this.host);
      if (!name && !this.host?.nativeTools)
        throw new Error(`Antigravity attempted an unavailable tool: ${u.title ?? u.kind}`);
      entry = {
        call: {
          id: `agy_${randomUUID()}`,
          name: name ?? `agy_${(u.kind ?? "tool").replace(/[^a-zA-Z0-9_-]/g, "_")}`,
          arguments: name ? (u.rawInput ?? {}) : { title: u.title, ...u.rawInput },
        },
        started: performance.now(),
      };
      this.running.set(id, entry);
      this.answer = "";
      yield { type: "provider-tool-start", call: entry.call };
    }
    if (u.rawInput) Object.assign(entry.call.arguments, u.rawInput);
    if (u.status === "completed" || u.status === "failed") {
      this.running.delete(id);
      this.seen.add(id);
      yield {
        type: "provider-tool-end",
        call: entry.call,
        content: toolEndContent(u),
        isError: u.status === "failed",
        durationMs: performance.now() - entry.started,
      };
    }
  }
}

async function permissionOutcome(
  params: { toolCall: Update; options: { kind: string; optionId: string }[] },
  host: AgentToolHost | undefined,
  signal: AbortSignal,
  reads?: Set<string>,
) {
  const u = params.toolCall;
  let allow = false;
  try {
    // Only use a repeat option as an eligibility signal. Never select an ACP-wide grant.
    const repeat = u.kind === "read" && !("_meta" in u) && !("_meta" in params) &&
      params.options.some(o => o.kind === "allow_always") && params.options.some(o => o.kind === "allow_once");
    allow = !!nakoTool(u, host) || !!(host?.nativeTools &&
      await host.approve(u.title ?? "Antigravity tool", u.rawInput ?? {}, signal, repeat ? reads : undefined));
  } catch {
    /* No available approval channel. */
  }
  const option = params.options.find((o) => o.kind === (allow ? "allow_once" : "reject_once"));
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

export type AgySessionOptions = {
  command: string[];
  member?: boolean;
  cwd: string;
  env: Record<string, string | undefined>;
  model: string;
  /** Instructions for the whole conversation, given once when it opens. */
  systemPrompt?: string;
  /** Nako tools to publish over MCP; each call is served by the turn running then. */
  tools: ToolSchemaSpec[];
  timeoutMs: number;
  signal?: AbortSignal;
};

type LivePrompt = (parts: AcpPromptPart[], save: (confirmed: boolean) => Promise<void>) => Promise<boolean>;

/** One `agy acp` process holding one conversation. Only an explicit steer may overlap a prompt. */
export class AgySession {
  readonly #proc;
  readonly #readline;
  readonly #lines: AsyncIterator<string>;
  readonly #bridge: ReturnType<typeof serveAgyTools> | undefined;
  readonly #systemPrompt: string | undefined;
  readonly #geminiDir: { args: string[]; remove(): void };
  #turn: AgyToolTurn | undefined;
  #nextId = 1;
  #sessionId = "";
  #supportsLiveActions = false;
  #reads?: Set<string>;
  #imageInput = false;
  #systemPending = false;
  #closed = false;

  private constructor(options: AgySessionOptions) {
    this.#systemPrompt = options.systemPrompt;
    this.#bridge = options.tools.length ? serveAgyTools(() => this.#turn, options.tools) : undefined;
    this.#geminiDir = privateGeminiDir(options.env, this.#bridge, options.tools);
    const args = options.member ? ["--agent=nako", "--disable-telemetry"] : this.#geminiDir.args;
    this.#proc = Bun.spawn([...options.command, "acp", "--include-default-customizations=false", ...args], {
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.#readline = createInterface({ input: Readable.from(this.#proc.stdout as AsyncIterable<Uint8Array>), crlfDelay: Infinity });
    this.#lines = this.#readline[Symbol.asyncIterator]();
  }

  static async open(options: AgySessionOptions): Promise<AgySession> {
    const session = new AgySession(options);
    try {
      await session.#start(options);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  get alive(): boolean {
    return !this.#closed && this.#proc.exitCode === null;
  }

  async #start(options: AgySessionOptions): Promise<void> {
    const signal = options.signal ?? new AbortController().signal;
    const init = await this.#call("initialize", { protocolVersion: 1, clientCapabilities: {} }, signal, options.timeoutMs);
    const version = init.agentInfo?.name === "Antigravity ACP Server" ? init.agentInfo.version ?? "" : "";
    if (options.member && !Bun.semver.satisfies(version, ">=1.5.32")) {
      throw new Error("Antigravity does not support isolated chat");
    }
    // Earlier versions could offer persistent choices on forced asks and hang a steered prompt.
    if (Bun.semver.satisfies(version, ">=1.5.31")) {
      this.#supportsLiveActions = true;
      this.#reads = new Set();
    }
    this.#imageInput = !!init.agentCapabilities?.promptCapabilities?.image;
    const append = !!this.#systemPrompt && canAppendSystem(init.agentCapabilities);
    this.#systemPending = !!this.#systemPrompt && !append;
    const created = await this.#call("session/new", {
      cwd: options.cwd,
      mcpServers: [],
      ...(append ? { _meta: { antigravity: { systemPrompt: { append: this.#systemPrompt } } } } : {}),
    }, signal, options.timeoutMs);
    this.#sessionId = created.sessionId ?? "";
    if (!this.#sessionId) throw new Error("Antigravity returned no session id");
    if (options.model && options.model !== created.models?.currentModelId)
      await this.#call("session/set_model", { sessionId: this.#sessionId, modelId: options.model }, signal, options.timeoutMs);
  }

  #send(data: object): void {
    if (!this.#closed) this.#proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  }

  /** Frames from agy until `signal` aborts (which closes the session) or the process ends. */
  async *#frames(signal: AbortSignal): AsyncGenerator<Frame> {
    const stop = () => void this.close();
    signal.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        signal.throwIfAborted();
        const next = await this.#lines.next();
        signal.throwIfAborted();
        if (next.done) throw new Error("Antigravity session closed without a response");
        yield JSON.parse(next.value) as Frame;
      }
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** Updates and requests other than permissions. */
  *#other(frame: Frame, transcript: AcpTranscript): Generator<StreamEvent> {
    if (frame.method === "session/update") {
      if (!frame.params.sessionId || frame.params.sessionId === this.#sessionId) yield* transcript.update(frame.params.update);
    } else if (frame.method && frame.id !== undefined) {
      this.#refuse(frame);
    }
  }

  #refuse(frame: Frame): void {
    this.#send({ id: frame.id, error: { code: -32601, message: "Client capability unavailable" } });
  }

  #fail(frame: Frame): never {
    const detail = String(frame.error?.message);
    throw new ProviderHttpError("antigravity", /RESOURCE_EXHAUSTED|429/.test(detail) ? 429 : 500, detail);
  }

  async #call(method: string, params: object, signal: AbortSignal, timeoutMs: number): Promise<AcpResult> {
    const id = this.#nextId++;
    const timeout = AbortSignal.timeout(timeoutMs);
    this.#send({ id, method, params });
    try {
      for await (const frame of this.#frames(AbortSignal.any([signal, timeout]))) {
        if (frame.method && frame.id !== undefined) this.#refuse(frame);
        else if (!frame.method && frame.id === id) return frame.error ? this.#fail(frame) : (frame.result ?? {});
      }
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new Error(`Antigravity response exceeded ${timeoutMs / 1000} seconds of inactivity`, { cause: error });
      throw error;
    }
    throw new Error("Antigravity session closed without a response");
  }

  // The original request and a steer share one frame reader. Either response can arrive first.
  #prompts(original: number, signal: AbortSignal, blocked: () => boolean, setLive?: (send?: LivePrompt) => void) {
    let primary: AcpResult | undefined;
    let pending: { id: number; settle: (accepted: boolean | null) => Promise<void> } | undefined;
    const steer: LivePrompt = (parts, save) => {
      if (pending || primary || blocked() || signal.aborted || !this.alive ||
          (!this.#imageInput && parts.some(part => part.type === "image"))) return Promise.resolve(false);
      const id = this.#nextId++;
      return new Promise((resolve, reject) => {
        this.#send({ id, method: "session/prompt", params: { sessionId: this.#sessionId, prompt: parts } });
        pending = { id, settle: async accepted => {
          try {
            // An explicit refusal leaves the queue intact. Don't replay an ambiguous write.
            if (accepted !== false) await save(accepted === true);
            resolve(accepted === true);
          } catch (error) {
            reject(error);
            throw error;
          }
        } };
      });
    };
    let started = false;
    return {
      start: () => {
        if (!started && this.#supportsLiveActions && !primary) setLive?.(steer);
        started = true;
      },
      response: async (frame: Frame) => {
        if (pending && frame.id === pending.id) {
          const delivery = pending;
          pending = undefined;
          await delivery.settle(frame.error ? false : frame.result?.stopReason === "end_turn" ? true : null);
        } else if (frame.id === original && !frame.error) {
          primary = frame.result ?? {};
        } else if (frame.error) this.#fail(frame);
        return pending ? undefined : primary;
      },
      close: () => {
        setLive?.();
        return pending?.settle(null);
      },
    };
  }

  /**
   * One turn. A turn that doesn't finish cleanly closes the session: agy may still be working on it.
   * A quiet agy is left to think; only a tool that never finishes ends the turn.
   */
  async *prompt(prompt: AcpPromptPart[], host: AgentToolHost | undefined, parent: AbortSignal | undefined,
    setLive?: (send?: LivePrompt) => void): AsyncGenerator<StreamEvent> {
    parent?.throwIfAborted();
    if (!this.alive) throw new Error("Antigravity session closed without a response");
    if (prompt.some(part => part.type === "image") && !this.#imageInput) throw new Error("Antigravity CLI lacks image support");
    const idle = new AbortController();
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, idle.signal, ...(parent ? [parent] : [])]);
    this.#turn = { host, signal };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let awaitingApproval = 0;
    const resetTimer = () => {
      clearTimeout(timer);
      if (awaitingApproval || !transcript.running.size) return;
      timer = setTimeout(() => idle.abort(new Error(`Antigravity tool call ran longer than ${TOOL_RUN_LIMIT_MS / 60_000} minutes`)), TOOL_RUN_LIMIT_MS);
    };
    const transcript = new AcpTranscript(host);
    const id = this.#nextId++;
    const parts = this.#systemPending ? [{ type: "text" as const, text: this.#systemPrompt + "\n\n" }, ...prompt] : prompt;
    this.#systemPending = false;
    const prompts = this.#prompts(id, signal, () => awaitingApproval > 0, setLive);
    let finished = false;
    resetTimer();
    try {
      this.#send({ id, method: "session/prompt", params: { sessionId: this.#sessionId, prompt: parts } });
      for await (const frame of this.#frames(signal)) {
        resetTimer();
        if (frame.method === "session/request_permission") {
          awaitingApproval++;
          resetTimer();
          const reads = frame.params.sessionId === this.#sessionId ? this.#reads : undefined;
          void permissionOutcome(frame.params, host, signal, reads)
            .then((outcome) => {
              if (signal.aborted) return undefined;
              this.#send({ id: frame.id, result: { outcome } });
              awaitingApproval--;
              return resetTimer();
            })
            .catch((error) => idle.abort(error));
        } else if (!frame.method) {
          const result = await prompts.response(frame);
          if (!result) continue;
          if (transcript.running.size) throw new Error("Antigravity ended the turn with unfinished tools");
          yield* finishTurn(result, transcript.answer);
          finished = true;
          return;
        } else {
          for (const event of this.#other(frame, transcript)) {
            // Before the first event a failed request may still fall back to another provider.
            prompts.start();
            yield event;
          }
          resetTimer();
        }
      }
    } catch (error) {
      const reason = idle.signal.aborted && !parent?.aborted ? idle.signal.reason : error;
      yield* transcript.interrupted(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    } finally {
      clearTimeout(timer);
      lifetime.abort();
      this.#turn = undefined;
      try {
        await prompts.close();
      } finally {
        if (!finished) await this.close();
      }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#proc.kill();
    this.#readline.close();
    await this.#bridge?.close();
    await this.#proc.exited;
    this.#geminiDir.remove();
  }
}

/**
 * A per-session Gemini dir whose mcp_config.json declares the nako server. agy caps every call to a
 * server passed in session/new at three minutes; only a config-file entry can lift that, and Nako's
 * own tools (long commands, approvals) can run longer. Conversations and sign-in stay in the real dir.
 */
function privateGeminiDir(
  env: Record<string, string | undefined>,
  bridge: ReturnType<typeof serveAgyTools> | undefined,
  tools: ToolSchemaSpec[],
): { args: string[]; remove(): void } {
  if (!bridge) return { args: [], remove: () => {} };
  const server = bridge.config;
  const dir = mkdtempSync(join(tmpdir(), "nako-agy-gemini-"));
  symlinkSync(join(env.HOME ?? homedir(), ".gemini", "antigravity-cli"), join(dir, "antigravity-cli"));
  mkdirSync(join(dir, "config"));
  const entry = {
    command: server.command,
    args: server.args,
    env: Object.fromEntries(server.env.map((e) => [e.name, e.value])),
    timeoutSeconds: -1,
    tools: Object.fromEntries([...tools, RESULT_PAGE_TOOL].map((tool) => [tool.name, { eager: true }])),
  };
  writeFileSync(join(dir, "config", "mcp_config.json"), JSON.stringify({ mcpServers: { [server.name]: entry } }), { mode: 0o600 });
  return { args: ["--gemini-dir", dir], remove: () => rmSync(dir, { recursive: true, force: true }) };
}
