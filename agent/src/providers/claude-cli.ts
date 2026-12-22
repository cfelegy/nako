import { z } from "zod";
import type { SessionStore } from "../db/sessions.ts";
import { createHash } from "node:crypto";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { AnthropicStreamDecoder, fitAnthropicImages, toAnthropicMessages } from "./anthropic.ts";
import { type CacheTtl, ClaudeCacheWarmer, MACHINE_SOURCES } from "./claude-cache-warmer.ts";
import { ClaudePool, usageWindows } from "./claude-pool.ts";
import { memberCliEnv, trackMemberCli } from "./member-cli.ts";
import { ProviderHttpError } from "./http.ts";
import type { AuthLoader, Credential } from "./auth.ts";
import type { CompletionRequest, ProviderClient, StreamEvent, UsageStats } from "./types.ts";
import { span, startSpan } from "../trace.ts";

type Frame = {
  type: string;
  event?: { type: string };
  subtype?: string;
  error?: string;
  result?: string;
  num_turns?: number;
  is_error?: boolean;
};

type ClaudeProcess = ChildProcessByStdio<Writable, Readable, null>;
type CacheControl = { type: "ephemeral"; ttl?: "1h" };
type History = ReturnType<typeof toAnthropicMessages>;

function loginEnvironment(auth: AuthLoader, credential: Credential, maxTokens?: number): NodeJS.ProcessEnv {
  if (credential.kind !== "oauth") throw new Error("Sign in to a Claude subscription in Providers");
  if (auth.member && !auth.claudeCredentials().some(c => c.source === credential.source)) throw new Error("Claude login unavailable");
  const env: NodeJS.ProcessEnv = auth.member ? memberCliEnv(dirname(credential.source)) : { ...process.env };
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete env[key];
  if (credential.source.startsWith("env:")) env.CLAUDE_CODE_OAUTH_TOKEN = credential.accessToken;
  else env.CLAUDE_CONFIG_DIR = dirname(credential.source);
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
  env.ENABLE_TOOL_SEARCH = "false";
  // Nako shortens chats itself. Claude Code would drop history on its own, on some logins at under half the window.
  env.DISABLE_AUTO_COMPACT = "1";
  if (maxTokens !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
  return env;
}

async function queryCli(command: string, auth: AuthLoader, account: Credential, requestId: string, requestBody: object): Promise<unknown> {
  const request = { type: "control_request", request_id: requestId, request: requestBody };
  const env = loginEnvironment(auth, account);
  const proc = Bun.spawn([command, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--tools", "", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"],
    { env, cwd: auth.member ? env.HOME : tmpdir(), stdin: new Blob([JSON.stringify(request) + "\n"]), stdout: "pipe", stderr: "ignore" });
  if (auth.member) trackMemberCli(dirname(account.source), proc.exited);
  const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
  try {
    const text = await new Response(proc.stdout).text();
    if (await proc.exited !== 0) return;
    for (const line of text.trim().split("\n")) {
      const row = JSON.parse(line);
      if (row.type === "control_response" && row.response?.request_id === requestId) {
        return row.response.response;
      }
    }
  } finally { clearTimeout(timer); }
}

async function probeUsage(command: string, auth: AuthLoader, account: Credential) {
  const reply = await queryCli(command, auth, account, "usage", { subtype: "get_usage", skip_behaviors: true });
  const parsed = z.object({ rate_limits: z.record(z.string(), z.unknown()) }).safeParse(reply);
  return parsed.success ? usageWindows(parsed.data.rate_limits) : [];
}

const CliCatalog = z.object({ models: z.array(z.object({
  value: z.string().min(1), resolvedModel: z.string().min(1).nullish(), displayName: z.string(),
  contextWindow: z.number().int().positive().optional(),
  supportsEffort: z.boolean().optional(), supportedEffortLevels: z.array(z.string()).optional(),
})) });

const ACCOUNT_ERRORS: Record<string, number> = { authentication_failed: 401, billing_error: 402, rate_limit: 429 };
const FIVE_MINUTES_MS = 300_000;

function cliArguments(req: CompletionRequest, system: string[], directory: string) {
  const systemFile = join(directory, "system.md");
  writeFileSync(systemFile, [req.systemPrompt, ...system].filter(Boolean).join("\n\n"), { mode: 0o600 });
  const args = ["-p", "--model", req.model, "--system-prompt-file", systemFile, "--input-format", "stream-json",
    "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--no-session-persistence",
    "--tools", "", "--disable-slash-commands", "--strict-mcp-config", "--setting-sources", "", "--max-turns", "1", "--permission-mode", "dontAsk"];
  if (req.sessionId) {
    // Nako session IDs include a timestamp. The CLI requires a UUID for its conversation.
    const hex = createHash("sha256").update(req.sessionId).digest("hex");
    args.push("--session-id", `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`);
  }
  if (req.tools?.length) {
    const manifest = join(directory, "tools.json");
    writeFileSync(manifest, JSON.stringify(req.tools), { mode: 0o600 });
    args.push("--mcp-config", JSON.stringify({ mcpServers: { nako: {
      command: process.execPath, args: [join(import.meta.dir, "claude-tools.ts"), manifest],
    } } }));
  }
  if (req.reasoningEffort) args.push("--effort", req.reasoningEffort);
  return args;
}

const NAKO_MCP_PREFIX = "mcp__nako__";

function stripNakoPrefix(event: StreamEvent): StreamEvent {
  if (event.type !== "tool-call" || !event.call.name.startsWith(NAKO_MCP_PREFIX)) return event;
  return { ...event, call: { ...event.call, name: event.call.name.slice(NAKO_MCP_PREFIX.length) } };
}

function markCache(messages: History["messages"], cache: CacheControl) {
  const firstUser = messages.findIndex(message => message.role === "user");
  const previousUser = messages.findLastIndex((message, index) => message.role === "user" && index < messages.length - 1);
  const newest = messages.at(-1)!;
  // Claude Code writes its context reminder into a trailing tool result, so the next round
  // no longer matches the cached block. A text block after it takes the reminder instead.
  const padded = newest.content.at(-1)?.type === "tool_result";
  if (padded) newest.content.push({ type: "text", text: "\u200b" });
  // Cache the first, previous and newest user/tool-result prefixes, all before Claude Code's reminders.
  for (const index of new Set([firstUser, previousUser, messages.length - 1])) {
    const message = messages[index];
    const block = message?.role === "user" ? message.content.at(padded && message === newest ? -2 : -1) : undefined;
    if (block) block.cache_control = cache;
  }
}

async function replayHistory(messages: History["messages"], stdin: Writable, lines: AsyncIterableIterator<string>, cache: CacheControl | undefined) {
  // An earlier user frame must be acknowledged as history before the next frame is submitted.
  if (cache) markCache(messages, cache);
  for (const [index, message] of messages.entries()) {
    for (const block of message.content) {
      if (block.type === "tool_use" && typeof block.name === "string" && !block.name.startsWith(NAKO_MCP_PREFIX)) {
        block.name = `${NAKO_MCP_PREFIX}${block.name}`;
      }
    }
    const replay = message.role === "user" && index < messages.length - 1;
    stdin.write(JSON.stringify({ type: message.role, message, ...(replay ? { shouldQuery: false } : {}) }) + "\n");
    if (replay) {
      let frame: Frame;
      do {
        const next = await lines.next();
        if (next.done) throw new Error("Claude Code closed while loading conversation history");
        frame = JSON.parse(next.value);
      } while (frame.type !== "result");
      if (frame.is_error || frame.num_turns !== 0) throw new Error("Claude Code could not restore conversation history");
    }
  }
  stdin.end();
}

function checkAccountError(frame: Frame) {
  if (frame.type === "assistant" && frame.error && ACCOUNT_ERRORS[frame.error]) {
    throw new ProviderHttpError("claude-subscription", ACCOUNT_ERRORS[frame.error]!, frame.error);
  }
}

function replyError(message?: string) {
  // Typed so the chat is shortened and sent again.
  if (message && /prompt is too long/i.test(message)) return new ProviderHttpError("claude-subscription", 400, message);
  return new Error(message || "Claude Code did not complete the request. Check the Claude subscription and CLI.");
}

async function* readReply(
  lines: AsyncIterableIterator<string>, exit: Promise<number | null>, toolNames: Map<string, string>, signal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const decoder = new AnthropicStreamDecoder("claude-subscription", toolNames);
  let result: Frame | undefined;
  let toolRequested = false;
  let completed = false;
  for await (const line of lines) {
    const frame: Frame = JSON.parse(line);
    checkAccountError(frame);
    if (frame.type === "result") result = frame;
    if (frame.type !== "stream_event" || !frame.event) continue;
    if (frame.event.type === "message_stop") completed = true;
    for (const event of decoder.handle(JSON.stringify(frame.event))) {
      const normalized = stripNakoPrefix(event);
      if (normalized.type === "tool-call") toolRequested = true;
      yield normalized;
    }
  }
  const code = await exit;
  signal?.throwIfAborted();
  const toolBoundary = toolRequested && result?.subtype === "error_max_turns";
  if (!completed || !result || (!toolBoundary && (code !== 0 || result.is_error || result.subtype !== "success"))) {
    throw replyError(result?.result);
  }
  for (const event of decoder.finish()) yield stripNakoPrefix(event);
}

/** A keep-alive needs one reply's usage; Claude Code would answer its one-token cap with retries. */
async function* readFirstReply(lines: AsyncIterableIterator<string>, toolNames: Map<string, string>): AsyncGenerator<StreamEvent> {
  const decoder = new AnthropicStreamDecoder("claude-subscription", toolNames);
  for await (const line of lines) {
    const frame: Frame = JSON.parse(line);
    checkAccountError(frame);
    if (frame.type !== "stream_event" || !frame.event) continue;
    decoder.handle(JSON.stringify(frame.event));
    if (frame.event.type === "message_stop") return yield* decoder.finish();
  }
  throw new Error("Claude Code closed before the keep-alive reply finished");
}

function stopProcess(child: ClaudeProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
}

export type ClaudeAccountStore = Pick<SessionStore, "getKv" | "setKv" | "claimClaudeAccount">;

export class ClaudeCliClient implements ProviderClient {
  readonly id = "claude-subscription";
  readonly pool: ClaudePool;
  readonly warmer = new ClaudeCacheWarmer(req => this.keepAlive(req));
  /** `completionOnly` serves shared chats: message text can't make Claude Code read or attach host files. */
  constructor(readonly auth: AuthLoader, readonly command = "claude", private readonly accounts?: ClaudeAccountStore, pool?: ClaudePool,
    readonly completionOnly = false) {
    this.pool = pool ?? new ClaudePool(account => probeUsage(command, auth, account));
  }

  async listModels() {
    const account = this.auth.peek(this.id);
    if (!account) return [];
    const reply = await queryCli(this.command, this.auth, account, "models", { subtype: "initialize" });
    return CliCatalog.parse(reply).models.filter(row => row.value !== "default").map(row => ({
      id: row.value.endsWith("[1m]") ? row.value : row.resolvedModel ?? row.value,
      name: row.displayName,
      contextWindow: row.contextWindow,
      efforts: row.supportsEffort === false ? [] : row.supportedEffortLevels,
    }));
  }

  private async pickAccount(available: Credential[], model: string, key?: string): Promise<Credential | undefined> {
    const saved = key && this.accounts ? await this.accounts.getKv(key) : null;
    const pinned = available.find(account => account.source === saved);
    if (pinned && (await this.pool.candidates([pinned], model, true)).length) return pinned;

    const eligible = await this.pool.candidates(available, model, true);
    const first = eligible[0];
    if (!first || !key || !this.accounts) return first;
    const source = await this.accounts.claimClaudeAccount(key, first.source, eligible.map(account => account.source));
    return eligible.find(account => account.source === source);
  }

  /**
   * A chat someone types into starts on the 5 minute cache and moves to the 1 hour cache once a
   * pause outlives the 5 minute entry, then stays there. Moving while the 5 minute entry is still
   * warm would write the whole prompt again, so the move waits until it has expired.
   */
  private async cacheTtl(req: CompletionRequest): Promise<CacheTtl> {
    // A request without tools (a summary, a title) is a one-off that leaves the chat's cache alone.
    if (!req.sessionId || !this.accounts || !req.tools?.length) return "5m";
    const key = `claude_cache:${JSON.stringify([this.auth.rootHome, req.sessionId])}`;
    const saved = JSON.parse(await this.accounts.getKv(key) ?? "null") as { ttl: CacheTtl; at: number } | null;
    const now = Date.now();
    const paused = saved !== null && !MACHINE_SOURCES.has(req.source ?? "") && now - saved.at > FIVE_MINUTES_MS;
    const ttl = saved?.ttl === "1h" || paused ? "1h" : "5m";
    await this.accounts.setKv(key, JSON.stringify({ ttl, at: now }));
    return ttl;
  }

  /** Replay the last request for one token, preferring the chat's pinned login, and return usage. */
  private async keepAlive(req: CompletionRequest): Promise<UsageStats | undefined> {
    const key = `claude_account:${JSON.stringify([this.auth.rootHome, req.sessionId])}`;
    const account = await this.pickAccount(this.auth.claudeCredentials(), req.model, key);
    if (!account) return undefined;
    let usage: UsageStats | undefined;
    for await (const event of this.streamAccount(req, account, await this.cacheTtl(req), true)) {
      if (event.type === "usage") usage = event.usage;
    }
    return usage;
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    req.signal?.throwIfAborted();
    this.warmer.cancel(req.sessionId);
    let available = this.auth.claudeCredentials();
    if (!available.length) throw new Error("Sign in to a Claude subscription in Providers");
    const key = req.sessionId && `claude_account:${JSON.stringify([this.auth.rootHome, req.sessionId])}`;
    const ttl = await this.cacheTtl(req);
    let lastError: ProviderHttpError | undefined;
    while (available.length) {
      const account = await span("claude pick account", () => this.pickAccount(available, req.model, key), { candidates: available.length });
      if (!account) break;
      req.signal?.throwIfAborted();
      let started = false;
      let usage: UsageStats | undefined;
      let toolCalled = false;
      try {
        for await (const event of this.streamAccount(req, account, ttl)) {
          started = true;
          if (event.type === "usage") usage = event.usage;
          if (event.type === "tool-call") toolCalled = true;
          yield event;
        }
        if (!this.auth.member && !this.completionOnly) this.warmer.after(req, ttl, usage, toolCalled);
        return;
      } catch (error) {
        if (!(error instanceof ProviderHttpError) || ![401, 402, 429].includes(error.status)) throw error;
        this.pool.failed(account, req.model, error.status);
        if (started || req.signal?.aborted) throw error;
        lastError = error;
        available = available.filter(candidate => candidate.source !== account.source);
      }
    }
    throw lastError ?? new ProviderHttpError(this.id, 429, "All linked Claude accounts are at a limit for this model or temporarily unavailable");
  }

  private async *streamAccount(req: CompletionRequest, account: Credential, ttl: CacheTtl, firstOnly = false): AsyncIterable<StreamEvent> {
    const history = toAnthropicMessages(await fitAnthropicImages(req.messages));
    if (history.messages.at(-1)?.role !== "user") throw new Error("Claude needs a user message or a tool result");
    const env = loginEnvironment(this.auth, account, req.maxTokens);
    // The first request lets the CLI cache shared tools and system instructions.
    // For growing history, reserve the breakpoint slots for Nako’s transcript.
    const cacheTranscript = history.messages.length > 1;
    if (cacheTranscript) env.DISABLE_PROMPT_CACHING = "1";
    const cache: CacheControl = ttl === "1h" ? { type: "ephemeral", ttl } : { type: "ephemeral" };
    const toolNames = new Map((req.tools ?? []).map(tool => [`mcp__nako__${tool.name}`, tool.name]));
    // Restricted mode still attaches files under the working directory, so shared chats get an empty read-only one.
    // Its path stays the same because Claude Code puts it in the prompt, and a new path would miss the cache.
    const cwd = join(this.auth.rootHome, "cache", this.completionOnly ? "claude-empty" : "claude-workspace");
    mkdirSync(cwd, { recursive: true, mode: this.completionOnly ? 0o500 : 0o700 });
    const directory = mkdtempSync(join(this.auth.member ? cwd : tmpdir(), "nako-claude-"));
    try {
      const args = cliArguments(req, history.system, directory);
      if (this.completionOnly || (this.auth.member && req.tools?.length)) {
        // Safe mode also suppresses the explicit Nako MCP server. Keep only its supplied tools.
        delete env.CLAUDE_CODE_SAFE_MODE;
        args.push("--restricted", "--settings", JSON.stringify({
          disableAllHooks: true, claudeMdExcludes: ["/**"],
          enabledPlugins: {
            "cc-plugin-agents-md@builtin": false, "cc-plugin-privacy@builtin": false,
            "cc-plugin-plugin-authoring@builtin": false, "cc-plugin-verbs@builtin": false,
          },
        }));
      }
      const login = basename(dirname(account.source));
      const endSpawn = startSpan("claude spawn", { account: login });
      const endReady = startSpan("claude first output");
      const child = spawn(this.command, args, { env, cwd, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      child.once("spawn", () => endSpawn());
      child.stdout.once("data", () => endReady());
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
      const exit = new Promise<number | null>((resolve) => {
        child.once("close", resolve);
        child.once("error", () => resolve(null));
      });
      if (this.auth.member) trackMemberCli(dirname(account.source), exit);
      const stop = () => stopProcess(child);
      child.stdin.on("error", stop);
      req.signal?.addEventListener("abort", stop, { once: true });
      try {
        req.signal?.throwIfAborted();
        await span("claude startup and replay", () => replayHistory(history.messages, child.stdin, lines, cacheTranscript ? cache : undefined),
          { messages: history.messages.length, cacheTranscript, cacheTtl: ttl });
        yield* firstOnly ? readFirstReply(lines, toolNames) : readReply(lines, exit, toolNames, req.signal);
      } finally {
        req.signal?.removeEventListener("abort", stop);
        stop();
        await span("claude exit", () => exit);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
