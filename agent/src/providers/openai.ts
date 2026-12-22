/**
 * OpenAI-protocol streaming clients: Chat Completions (OpenAI, OpenRouter, any compatible base URL)
 * and the Responses API (OpenAI, and the ChatGPT-subscription Codex backend).
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { providerError, sdkOptions, streamEvents } from "./ai-sdk.ts";
import type { CredentialSource } from "./anthropic.ts";
import type { Credential } from "./auth.ts";
import { type FetchLike, ProviderHttpError, messageText, parseJsonObject, postJson, readSse } from "./http.ts";
import type { ChatMessage, CompletionRequest, ProviderClient, StreamEvent, ToolCall, UsageStats } from "./types.ts";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

export type OpenAIClientOptions = {
  id?: string;
  baseUrl?: string;
  credentials: CredentialSource;
  fetch?: FetchLike;
  headers?: Record<string, string>;
};

type Json = Record<string, unknown>;

function bearer(cred: Credential): string {
  if (cred.kind === "api-key") return cred.apiKey;
  if (cred.kind === "oauth") return cred.accessToken;
  throw new Error("OpenAI-protocol providers need an API key or OAuth token");
}

export function responsesHeaders(cred: Credential, codex: boolean, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = { authorization: `Bearer ${bearer(cred)}` };
  if (codex) {
    headers.originator = "nako-agent";
    // The Codex backend keeps a chat's prompt cache on the server this header picks.
    if (sessionId) headers.session_id = sessionId;
    headers["user-agent"] = "nako-bun";
    if (cred.kind === "oauth" && cred.accountId) headers["ChatGPT-Account-ID"] = cred.accountId;
  }
  return headers;
}

export async function openWithRefresh(
  fetchImpl: FetchLike,
  id: string,
  url: string,
  credentials: CredentialSource,
  headersFor: (cred: Credential) => Record<string, string>,
  body: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  let cred = await credentials.get();
  for (let attempt = 0; ; attempt++) {
    try {
      return await postJson(fetchImpl, id, url, headersFor(cred), body, signal);
    } catch (error) {
      if (attempt === 0 && error instanceof ProviderHttpError && error.status === 401 && credentials.refresh) {
        cred = await credentials.refresh();
        continue;
      }
      throw error;
    }
  }
}

/** Any OpenAI-compatible Chat Completions endpoint (OpenRouter, Fireworks, custom base URLs), via the AI SDK. */
export class OpenAIChatClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike | undefined;
  readonly #headers: Record<string, string>;

  constructor(options: OpenAIClientOptions) {
    this.id = options.id ?? "openai";
    this.#baseUrl = options.baseUrl ?? OPENAI_BASE_URL;
    this.#credentials = options.credentials;
    this.#fetch = options.fetch;
    this.#headers = options.headers ?? {};
  }

  async #open(cred: Credential, req: CompletionRequest) {
    const model = createOpenAICompatible({
      name: this.id,
      baseURL: this.#baseUrl,
      apiKey: bearer(cred),
      headers: this.#headers,
      fetch: this.#fetch as typeof fetch | undefined,
      includeUsage: true,
    }).chatModel(req.model);
    return model.doStream({
      ...sdkOptions(req, "chat"),
      providerOptions: !req.reasoningEffort ? undefined : this.id === "openrouter"
        ? { openrouter: { reasoning: { effort: req.reasoningEffort } } }
        : { openaiCompatible: { reasoningEffort: req.reasoningEffort } },
    });
  }

  async #connect(req: CompletionRequest) {
    let cred = await this.#credentials.get();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#open(cred, req);
      } catch (error) {
        const mapped = providerError(this.id, error);
        if (attempt === 0 && mapped instanceof ProviderHttpError && mapped.status === 401 && this.#credentials.refresh) {
          cred = await this.#credentials.refresh();
          continue;
        }
        throw mapped;
      }
    }
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    yield* streamEvents(this.id, this.#connect(req), "chat");
  }
}

function num(value: unknown): number {
  return Number(value ?? 0) || 0;
}

export function toResponsesInput(messages: ChatMessage[]): { instructions: string[]; input: Json[] } {
  const instructions: string[] = [];
  const input: Json[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      instructions.push(messageText(msg.content));
    } else if (msg.role === "user" || (msg.role === "tool" && (msg.toolName === "skydive_control" || msg.toolName === "machine_desktop") && Array.isArray(msg.content))) {
      const parts =
        typeof msg.content === "string"
          ? [{ type: "input_text", text: msg.content }]
          : msg.content.map((p) =>
              p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: `data:${p.mimeType};base64,${p.base64}` },
            );
      if (msg.role === "tool") input.push({ type: "function_call_output", call_id: msg.toolCallId ?? "", output: parts });
      else input.push({ role: "user", content: parts });
    } else if (msg.role === "assistant") {
      const text = messageText(msg.content);
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      for (const call of msg.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
      }
    } else {
      input.push({ type: "function_call_output", call_id: msg.toolCallId ?? "", output: messageText(msg.content) });
    }
  }
  return { instructions, input };
}

export type OpenAIResponsesOptions = OpenAIClientOptions & {
  /** ChatGPT-subscription Codex backend: no max_output_tokens, store=false, account headers from the JWT. */
  codex?: boolean;
};

const CODEX_IDLE_MINUTES = 4;

export class OpenAIResponsesClient implements ProviderClient {
  readonly id: string;
  readonly #baseUrl: string;
  readonly #credentials: CredentialSource;
  readonly #fetch: FetchLike;
  readonly #headers: Record<string, string>;
  readonly #codex: boolean;

  constructor(options: OpenAIResponsesOptions) {
    this.#codex = options.codex ?? false;
    this.id = options.id ?? (this.#codex ? "openai-codex" : "openai");
    this.#baseUrl = (options.baseUrl ?? (this.#codex ? CODEX_BASE_URL : OPENAI_BASE_URL)).replace(/\/+$/, "");
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
    this.#headers = options.headers ?? {};
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const converted = toResponsesInput(req.messages);
    const instructions = [req.systemPrompt, ...converted.instructions].filter(Boolean).join("\n\n");
    // Codex caches the input prefix, but not the top-level instructions.
    if (this.#codex && instructions) {
      converted.input.unshift({ role: "developer", content: [{ type: "input_text", text: instructions }] });
    }
    const body: Json = {
      model: req.model,
      stream: true,
      store: false,
      instructions: this.#codex ? "" : instructions,
      input: converted.input,
    };
    if (req.sessionId) body.prompt_cache_key = req.sessionId;
    if (req.tools?.length) {
      // Responses defaults `strict` to true, which forces models to populate every optional parameter.
      body.tools = req.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema, strict: false }));
      body.tool_choice = "auto";
      body.parallel_tool_calls = true;
    }
    if (this.#codex && req.serviceTier) body.service_tier = req.serviceTier;
    if (req.reasoningEffort) body.reasoning = { effort: req.reasoningEffort, summary: "auto" };
    if (req.maxTokens !== undefined && !this.#codex) body.max_output_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;

    if (!this.#codex) return yield* this.#responses(req, body);

    // Keep leading reasoning local so a disconnect can retry without replaying a partial reply.
    const idle = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, idle.signal]) : idle.signal;
    const timer = setTimeout(() => {
      idle.abort(new TypeError(`Codex stalled for ${CODEX_IDLE_MINUTES} minutes before answering`));
    }, CODEX_IDLE_MINUTES * 60_000);
    let pending: StreamEvent[] | undefined = [];
    const onProgress = () => { if (pending) timer.refresh(); };
    try {
      for await (const event of this.#responses({ ...req, signal }, body, onProgress)) {
        if (pending) {
          if (event.type === "reasoning-delta") {
            pending.push(event);
            continue;
          }
          clearTimeout(timer);
          yield* pending;
          pending = undefined;
        }
        yield event;
      }
    } catch (error) {
      throw signal.aborted ? signal.reason : error;
    } finally {
      clearTimeout(timer);
    }
  }

  async *#responses(req: CompletionRequest, body: Json, onProgress?: () => void): AsyncGenerator<StreamEvent> {
    const res = await openWithRefresh(this.#fetch, this.id, `${this.#baseUrl}/responses`, this.#credentials, (c) => ({
      ...responsesHeaders(c, this.#codex, req.sessionId), accept: "text/event-stream", ...this.#headers,
    }), body, req.signal);

    const decoder = new ResponsesStreamDecoder(this.id);
    for await (const sse of readSse(res.body)) {
      if (sse.data === "[DONE]") break;
      onProgress?.();
      yield* decoder.handle(sse.data, sse.event);
    }
    yield* decoder.finish();
  }
}

function textEvent(type: "text-delta" | "reasoning-delta", delta: unknown): StreamEvent[] {
  return typeof delta === "string" && delta ? [{ type, text: delta }] : [];
}

/** Responses API events → stream events. A call is emitted once, from output_item.done or completed. */
class ResponsesStreamDecoder {
  readonly #provider: string;
  readonly #pending = new Map<string, { callId: string; name: string; args: string }>();
  readonly #emitted = new Set<string>();
  #usage: UsageStats | null = null;
  #finishReason = "";

  constructor(provider: string) {
    this.#provider = provider;
  }

  handle(raw: string, sseEvent: string): StreamEvent[] {
    const ev = parseJsonObject(raw);
    const type = String(ev.type ?? sseEvent);
    switch (type) {
      case "response.output_text.delta":
        return textEvent("text-delta", ev.delta);
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return textEvent("reasoning-delta", ev.delta);
      case "response.output_item.added":
        this.#added((ev.item ?? {}) as Json);
        return [];
      case "response.function_call_arguments.delta":
        this.#argsDelta(String(ev.item_id), ev.delta);
        return [];
      case "response.output_item.done":
        return this.#callEvents([(ev.item ?? {}) as Json]);
      case "response.completed":
      case "response.incomplete":
        return this.#completed(type, (ev.response ?? {}) as Json);
      case "response.failed":
      case "error":
        throw this.#error(((ev.response as Json | undefined)?.error ?? ev.error ?? ev) as Json, raw);
      default:
        return [];
    }
  }

  #added(item: Json): void {
    if (item.type !== "function_call") return;
    this.#pending.set(String(item.id ?? item.call_id), { callId: String(item.call_id ?? ""), name: String(item.name ?? ""), args: "" });
  }

  #argsDelta(itemId: string, delta: unknown): void {
    const entry = this.#pending.get(itemId);
    if (entry && typeof delta === "string") entry.args += delta;
  }

  #toCall(item: Json): ToolCall | null {
    if (item.type !== "function_call") return null;
    const itemId = String(item.id ?? item.call_id ?? "");
    if (this.#emitted.has(itemId)) return null;
    this.#emitted.add(itemId);
    const partial = this.#pending.get(itemId);
    const args = typeof item.arguments === "string" && item.arguments ? item.arguments : (partial?.args ?? "");
    return { id: String(item.call_id ?? partial?.callId ?? itemId), name: String(item.name ?? partial?.name ?? ""), arguments: parseJsonObject(args) };
  }

  #callEvents(items: Json[]): StreamEvent[] {
    const out: StreamEvent[] = [];
    for (const item of items) {
      const call = this.#toCall(item);
      if (call) out.push({ type: "tool-call", call });
    }
    if (out.length > 0) this.#finishReason = "tool_calls";
    return out;
  }

  #completed(type: string, response: Json): StreamEvent[] {
    const out = this.#callEvents((response.output as Json[] | undefined) ?? []);
    if (type === "response.incomplete") this.#finishReason = "length";
    else this.#finishReason ||= "stop";
    const u = (response.usage ?? {}) as Json;
    const inDetails = (u.input_tokens_details ?? {}) as Json;
    const outDetails = (u.output_tokens_details ?? {}) as Json;
    this.#usage = {
      inputTokens: num(u.input_tokens),
      outputTokens: num(u.output_tokens),
      cacheReadTokens: typeof inDetails.cached_tokens === "number" ? inDetails.cached_tokens : undefined,
      reasoningTokens: num(outDetails.reasoning_tokens),
    };
    return out;
  }

  #error(err: Json, raw: string): ProviderHttpError {
    const code = String(err.code ?? "");
    const status = code === "rate_limit_exceeded" ? 429 : code === "" || code.includes("server") ? 500 : 400;
    return new ProviderHttpError(this.#provider, status, String(err.message ?? raw));
  }

  finish(): StreamEvent[] {
    const out: StreamEvent[] = this.#usage ? [{ type: "usage", usage: this.#usage }] : [];
    out.push({ type: "done", finishReason: this.#finishReason });
    return out;
  }
}
