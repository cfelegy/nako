/**
 * Keep a Claude subscription chat's prompt cached by replaying its last request shortly before
 * expiry with a one-token reply cap. Idle chats get a fixed budget; during a long tool call,
 * keep reading only while the reads cost less than rewriting the prefix. An idle chat reaches
 * its cache edge when the budget runs out or a read misses.
 */
import type { CompletionRequest, UsageStats } from "./types.ts";

export type CacheTtl = "5m" | "1h";

const TTL_MS: Record<CacheTtl, number> = { "5m": 300_000, "1h": 3_600_000 };
/** Idle keep-alives per user message. */
const WARM_BUDGET = 3;
// A cache read costs a tenth of input; a 5 minute write 1.25x and a 1 hour write 2x.
const READ = 0.1;
const WRITE: Record<CacheTtl, number> = { "5m": 1.25, "1h": 2 };
/** Anthropic keeps no entry for a shorter prefix. */
const MIN_PREFIX_TOKENS = 1024;
/** A keep-alive that reads back less than this share of the prefix found the entry gone. */
const MISS_SHARE = 0.5;
/** Scheduled work calls back to back: it is kept warm only while a tool runs. */
export const MACHINE_SOURCES = new Set(["cron", "oneshot", "tool"]);

/** Refresh at 5/6 of the entry's life, keeping at least ten seconds of margin. */
function warmDelayMs(ttl: CacheTtl): number {
  return Math.min(TTL_MS[ttl] * 5 / 6, TTL_MS[ttl] - 10_000);
}

type Run = {
  req: CompletionRequest; ttl: CacheTtl; prefix: number; toolWait: boolean; sent: number;
  timer?: ReturnType<typeof setTimeout>; abort?: AbortController;
};

export class ClaudeCacheWarmer {
  readonly #runs = new Map<string, Run>();
  /** Called with a chat's session id when it reaches its cache edge. */
  onEdge?: (sessionId: string) => void;

  constructor(
    private readonly send: (req: CompletionRequest) => Promise<UsageStats | undefined>,
    private readonly delayMs: (ttl: CacheTtl) => number = warmDelayMs,
  ) {}

  /** A new request for the chat replaces whatever keep-alive was pending. */
  cancel(sessionId: string | undefined): void {
    if (!sessionId) return;
    const run = this.#runs.get(sessionId);
    clearTimeout(run?.timer);
    run?.abort?.abort();
    this.#runs.delete(sessionId);
  }

  /** A finished turn's last reply re-arms the chat as idle; a tool wait still armed means the turn stopped early. */
  endTurn(sessionId: string): void {
    if (this.#runs.get(sessionId)?.toolWait) this.cancel(sessionId);
  }

  /** Arms keep-alives after a chat request, unless nothing can read them back. */
  after(req: CompletionRequest, ttl: CacheTtl, usage: UsageStats | undefined, toolCalled: boolean): void {
    const prefix = (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0);
    // A request without tools is a one-off (a summary, a title) that no later request reads.
    if (!req.sessionId || !req.tools?.length || prefix < MIN_PREFIX_TOKENS) return;
    if (!toolCalled && MACHINE_SOURCES.has(req.source ?? "")) return;
    const run: Run = { req: { ...req, maxTokens: 1, signal: undefined }, ttl, prefix, toolWait: toolCalled, sent: 0 };
    this.#runs.set(req.sessionId, run);
    this.#schedule(req.sessionId, run);
  }

  #schedule(sessionId: string, run: Run): void {
    run.timer = setTimeout(() => void this.#fire(sessionId, run), this.delayMs(run.ttl));
    run.timer.unref?.();
  }

  /** A tool wait warms while its keep-alives together cost less than the rewrite they prevent. */
  #budget(run: Run): number {
    return run.toolWait ? Math.floor((WRITE[run.ttl] - READ) / READ) : WARM_BUDGET;
  }

  async #fire(sessionId: string, run: Run): Promise<void> {
    if (this.#runs.get(sessionId) !== run) return;
    if (run.sent >= this.#budget(run)) return this.#end(sessionId, run);
    run.abort = new AbortController();
    const usage = await this.send({ ...run.req, signal: run.abort.signal }).catch(() => undefined);
    if (this.#runs.get(sessionId) !== run) return;
    run.sent++;
    if ((usage?.cacheReadTokens ?? 0) < run.prefix * MISS_SHARE) return this.#end(sessionId, run);
    this.#schedule(sessionId, run);
  }

  #end(sessionId: string, run: Run): void {
    this.#runs.delete(sessionId);
    if (!run.toolWait) this.onEdge?.(sessionId);
  }
}
