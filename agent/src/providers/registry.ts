/** Provider catalog, status for Portal, client construction, and the primary → fallback route chain. */
import { listMemberAgyModels, memberAgyClient } from "./member-agy.ts";
import { memberFetch } from "./member-http.ts";
import { type ClaudeAccountStore, ClaudeCliClient } from "./claude-cli.ts";
import type { ClaudePool } from "./claude-pool.ts";
import { type CustomProvider, customSlug, providerSecret } from "./custom.ts";
import type { AppConfig } from "../config/index.ts";
import { AnthropicClient, type CredentialSource } from "./anthropic.ts";
import type { AuthLoader, Credential } from "./auth.ts";
import { type DiscoveredModel, httpModels } from "./catalog.ts";
import { AntigravityClient, GeminiClient, listAgyModels } from "./gemini.ts";
import { type FetchLike, isRetryableProviderError } from "./http.ts";
import { FIREWORKS_BASE_URL, OPENROUTER_BASE_URL, OpenAIChatClient, OpenAIResponsesClient } from "./openai.ts";
import type { CompletionRequest, ProviderClient, StreamEvent } from "./types.ts";

export type ModelInfo = { id: string; name: string; contextWindow: number };

export type CatalogModel = ModelInfo & { efforts: string[]; speeds: string[] };

export type ProviderDescriptor = {
  id: string;
  label: string;
  aliases: string[];
  models: ModelInfo[];
};

export const DEFAULT_CONTEXT_WINDOW = 200_000;

const m = (id: string, name: string, contextWindow: number): ModelInfo => ({ id, name, contextWindow });

const CLAUDE_MODELS = [
  m("claude-opus-5-6", "Claude Opus 5.6", 1_000_000),
  m("claude-sonnet-5-6", "Claude Sonnet 5.6", 1_000_000),
  m("claude-opus-5-5", "Claude Opus 5.5", 1_000_000),
  m("claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000),
  m("claude-haiku-5-5", "Claude Haiku 5.5", 1_000_000),
  m("claude-fable-5-2", "Claude Fable 5.2", 1_000_000),
  m("claude-opus-5", "Claude Opus 5", 1_000_000),
  m("claude-haiku-4-5-20251001", "Claude Haiku 4.5", 200_000),
];

const CODEX_MODELS = [
  m("gpt-6.2-sol", "GPT-6.2 Sol", 500_000),
  m("gpt-6.3-astra", "GPT-6.3 Astra", 272_000),
  m("gpt-6.2-astra", "GPT-6.2 Astra", 272_000),
  m("gpt-6-sol", "GPT-6 Sol", 400_000),
  m("gpt-6-luna", "GPT-6 Luna", 400_000),
  m("gpt-5.6-sol", "GPT-5.6 Sol", 400_000),
  m("gpt-5.6-terra", "GPT-5.6 Terra", 400_000),
  m("gpt-5.6-luna", "GPT-5.6 Luna", 400_000),
  m("gpt-5.5", "GPT-5.5", 400_000),
  m("gpt-5.4", "GPT-5.4", 400_000),
  m("gpt-5.4-mini", "GPT-5.4 mini", 400_000),
];

export const PROVIDERS: ProviderDescriptor[] = [
  { id: "claude-subscription", label: "Claude subscription", aliases: ["claude-subscription-directsdk-experimental", "claude-code"], models: [...CLAUDE_MODELS,
    m("claude-opus-5-5[1m]", "Claude Opus 5.5 (1M)", 1_000_000),
    m("claude-fable-5-2[1m]", "Claude Fable 5.2 (1M)", 1_000_000),
  ] },
  { id: "anthropic", label: "Anthropic API", aliases: [], models: CLAUDE_MODELS },
  { id: "openai-codex", label: "ChatGPT (Codex)", aliases: ["codex"], models: CODEX_MODELS },
  { id: "openai", label: "OpenAI API", aliases: [], models: CODEX_MODELS },
  { id: "openrouter", label: "OpenRouter", aliases: [], models: [] },
  { id: "fireworks", label: "Fireworks Nexus", aliases: ["nexus", "fireworks-nexus"], models: [m("auto", "Nexus Auto", DEFAULT_CONTEXT_WINDOW)] },
  {
    id: "gemini",
    label: "Gemini API",
    aliases: ["google"],
    models: [m("gemini-3-pro-preview", "Gemini 3 Pro", 1_048_576), m("gemini-2.5-pro", "Gemini 2.5 Pro", 1_048_576), m("gemini-2.5-flash", "Gemini 2.5 Flash", 1_048_576)],
  },
  { id: "antigravity", label: "Antigravity (agy)", aliases: ["antigravity-oauth", "google-antigravity", "agy-oauth"], models: [] },
];

export function canonicalProviderId(id: string): string {
  const lower = id.trim().toLowerCase();
  return PROVIDERS.find((p) => p.id === lower || p.aliases.includes(lower))?.id ?? lower;
}

const guessedModels = new Set<string>();

/** Claude Code lists models without their size, so a new Claude model gets the current 1M until it is added above. */
function guessClaudeWindow(model: string): number {
  if (/^claude-(3|(opus|sonnet|haiku)-4(-[015])?(-\d{8})?$)/.test(model)) return 200_000;
  if (!guessedModels.has(model)) {
    guessedModels.add(model);
    console.warn(`models: no context window known for ${model}, assuming 1M tokens`);
  }
  return 1_000_000;
}

export function contextWindowFor(model: string): number {
  const base = model.replace(/\[1m\]$/, "");
  for (const provider of PROVIDERS) {
    const hit = provider.models.find((x) => x.id === base);
    if (hit) return hit.contextWindow;
  }
  if (model.endsWith("[1m]")) return 1_000_000;
  return model.startsWith("claude-") ? guessClaudeWindow(model) : DEFAULT_CONTEXT_WINDOW;
}

// Some catalogs (notably OpenAI's /models) return IDs without capability metadata.
function defaultEfforts(provider: string, model: string): string[] {
  const standard = ["low", "medium", "high"];
  if (provider === "openai" || provider === "openai-codex") return /^(gpt-[56]|o\d)/.test(model) ? standard : [];
  if (provider === "anthropic" || provider === "claude-subscription") return model.startsWith("claude-haiku-4") ? [] : standard;
  // Gemini's thinking flag also covers older budget-only models. The adapter sends thinkingLevel.
  if (provider === "gemini") {
    if (model.startsWith("gemini-3-pro")) return ["low", "high"];
    if (/^gemini-4-(neon|hydrogen)/.test(model)) return [...standard, "xhigh"];
    if (/^gemini-(3\.1-pro|3\.8-flash|4-(carbon|argon))/.test(model)) return standard;
    if (/^gemini-3(\.[156])?-flash/.test(model)) return ["minimal", ...standard];
  }
  return [];
}

export function catalogModel(provider: string, row: DiscoveredModel): CatalogModel {
  const builtin = PROVIDERS.find(p => p.id === provider)?.models.find(model => model.id === row.id);
  return {
    id: row.id, name: row.name ?? builtin?.name ?? row.id,
    contextWindow: row.contextWindow ?? builtin?.contextWindow ?? contextWindowFor(row.id),
    efforts: row.efforts ?? defaultEfforts(provider, row.id), speeds: row.speeds ?? [],
  };
}

export function fallbackModels(provider: string): CatalogModel[] {
  const id = canonicalProviderId(provider);
  const models = PROVIDERS.find(p => p.id === id)?.models ?? [];
  return models.map(model => {
    const row = catalogModel(id, model);
    if (id === "openai-codex") {
      if (/^gpt-6\.2-(sol|astra)$/.test(model.id)) row.speeds = ["normal", "fast", "ultrafast"];
      else if (model.id === "gpt-6.3-astra") row.speeds = ["normal", "fast"];
    }
    return row;
  });
}

export type ProviderStatus = {
  id: string;
  label: string;
  configured: boolean;
  authKind: Credential["kind"] | null;
  /** Where the credential came from (env var name or file path), never the value. */
  source: string | null;
  expiresAt: number | null;
  refreshable: boolean;
  models: ModelInfo[];
};

export type ModelRoute = { provider: string; model: string; client: ProviderClient; contextWindow?: number; serviceTier?: string; checkAccess?: () => Promise<void> };

/** These clients only return completions and tool requests. Other local agent CLIs can act on the host. */
export function isCompletionOnly({ client }: ModelRoute): boolean {
  return (client instanceof ClaudeCliClient && client.completionOnly) || client instanceof AnthropicClient || client instanceof OpenAIChatClient || client instanceof OpenAIResponsesClient || client instanceof GeminiClient;
}

function subscription(provider: string) {
  return provider === "openai-codex" || provider === "claude-subscription";
}

export function hasProviderProxy(config: AppConfig, provider: string) {
  return [config.model, config.fallback_model].some(route => route?.base_url && canonicalProviderId(route.provider ?? "") === provider);
}

export type RegistryOptions = {
  auth: AuthLoader;
  secret?: (name: string) => string | null;
  claudeAccountStore?: ClaudeAccountStore;
  claudePool?: ClaudePool;
  config?: AppConfig;
  fetch?: FetchLike;
  /** Per-provider base URL overrides (tests, proxies). */
  baseUrls?: Partial<Record<string, string>>;
};

function httpBaseUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//.test(value) ? value : undefined;
}

export class ProviderRegistry {
  readonly #auth: AuthLoader;
  readonly #secret: RegistryOptions["secret"];
  readonly claude: ClaudeCliClient;
  readonly #sharedClaude: ClaudeCliClient;
  #agy: { command: string; client: AntigravityClient } | undefined;
  #config: AppConfig;
  readonly #fetch: FetchLike | undefined;
  readonly #customFetch: FetchLike;
  readonly #baseUrls: Partial<Record<string, string>>;

  constructor(options: RegistryOptions) {
    this.#auth = options.auth;
    this.#secret = options.secret;
    this.claude = new ClaudeCliClient(options.auth, "claude", options.claudeAccountStore, options.claudePool);
    this.#sharedClaude = new ClaudeCliClient(options.auth, "claude", options.claudeAccountStore, this.claude.pool, true);
    this.#config = options.config ?? {};
    this.#fetch = options.fetch;
    this.#customFetch = options.auth.member ? memberFetch : options.fetch ?? fetch;
    this.#baseUrls = options.baseUrls ?? {};
  }

  /** Routes built after this follow the new `model:` and `fallback_model:`. */
  useConfig(config: AppConfig): void {
    if (!this.#auth.member) this.#config = config;
  }

  custom(id: string) {
    return this.#config.custom_providers?.find(p => p.slug === id);
  }

  customKey(provider: CustomProvider): string {
    return provider.key_id ? this.#secret?.(providerSecret(provider)) ?? "" : "";
  }

  status(): ProviderStatus[] {
    return PROVIDERS.map((p) => {
      const cred = this.#auth.peek(p.id);
      return {
        id: p.id,
        label: p.label,
        configured: cred !== null,
        authKind: cred?.kind ?? null,
        source: cred?.source ?? null,
        expiresAt: cred?.kind === "oauth" ? (cred.expiresAt ?? null) : null,
        refreshable: cred?.kind === "oauth" && Boolean(cred.refreshToken),
        models: p.models,
      };
    });
  }

  /** Live discovery only. Let the caller keep its last good catalog on empty or failed refreshes. */
  async listModels(providerId: string, draft?: { provider: CustomProvider; apiKey: string }): Promise<CatalogModel[]> {
    const id = canonicalProviderId(providerId);
    const custom = draft?.provider ?? this.custom(id);
    if (!custom && !PROVIDERS.some(p => p.id === id)) return fallbackModels(id);
    const baseUrl = this.#baseUrls[id];
    let models: DiscoveredModel[];
    if (custom) {
      const apiKey = draft?.apiKey ?? this.customKey(custom);
      models = await httpModels(id, this.#auth, this.#customFetch, custom.base_url, apiKey);
    } else if (id === "antigravity") {
      const cred = this.#auth.peek(id);
      if (cred?.kind !== "cli") return [];
      models = this.#auth.member ? await listMemberAgyModels(this.#auth.rootHome, cred.command) : await listAgyModels(cred.command, 8000);
    } else if (id === "claude-subscription") {
      models = await this.claude.listModels();
    } else {
      models = await httpModels(id, this.#auth, this.#fetch ?? fetch, baseUrl);
    }
    return this.#catalogRows(id, models);
  }

  #catalogRows(id: string, models: DiscoveredModel[]) {
    const unique = new Map(models.map(row => [row.id, row]));
    const rows = Array.from(unique.values(), row => catalogModel(id, row));
    // The CLI can list only the plain model even when it accepts the 1M routing suffix.
    if (id === "claude-subscription" && rows.length) {
      for (const alias of fallbackModels(id)) {
        if (!alias.id.endsWith("[1m]") || unique.has(alias.id)) continue;
        const plain = unique.get(alias.id.slice(0, -4));
        rows.push({ ...alias, efforts: plain?.efforts ?? alias.efforts });
      }
    }
    // Nexus Auto is a router alias, not an individual serverless model.
    if (id === "fireworks" && rows.length && !rows.some(row => row.id === "auto")) rows.unshift(...fallbackModels(id));
    return rows;
  }

  #credentials(provider: string): CredentialSource {
    return { get: () => this.#auth.resolve(provider), refresh: () => this.#auth.refresh(provider) };
  }

  #antigravityClient(): ProviderClient {
    const cred = this.#auth.peek("antigravity");
    if (cred?.kind !== "cli") throw new Error("Antigravity CLI (agy) is not installed");
    if (this.#auth.member) return memberAgyClient(this.#auth.rootHome, cred.command);
    if (this.#agy?.command !== cred.command) {
      void this.#agy?.client.close();
      this.#agy = { command: cred.command, client: new AntigravityClient({ id: "antigravity", command: cred.command, rootHome: this.#auth.rootHome }) };
    }
    return this.#agy.client;
  }

  #customClient(id: string) {
    const custom = this.custom(id);
    if (!custom) throw new Error("This custom provider has been removed");
    return new OpenAIChatClient({
      id: custom.slug, baseUrl: custom.base_url,
      fetch: (input, init) => this.#customFetch(input, { ...init, redirect: "error" }),
      credentials: { get: async () => ({ kind: "api-key", apiKey: this.customKey(custom), source: "vault" }) },
    });
  }

  #checkedProviderId(providerId: string, options?: { baseUrl?: string; apiKey?: string }): string {
    const id = canonicalProviderId(providerId);
    if (this.#auth.member && ((!this.custom(id) && !PROVIDERS.some(p => p.id === id)) || options?.baseUrl !== undefined || options?.apiKey !== undefined)) {
      throw new Error("Unsupported member provider");
    }
    return id;
  }

  client(providerId: string, options?: { baseUrl?: string; apiKey?: string }): ProviderClient {
    const id = this.#checkedProviderId(providerId, options);
    if (customSlug.test(id)) return this.#customClient(id);
    const baseUrl = options?.baseUrl ?? this.#baseUrls[id];
    const shared = { fetch: this.#fetch, baseUrl };
    switch (id) {
      case "claude-subscription":
        if (baseUrl) throw new Error("A Claude subscription only runs through Claude Code and can't use a base URL");
        return this.claude;
      case "anthropic":
        return new AnthropicClient({ id, ...shared, credentials: this.#credentials(id) });
      case "openai":
        return new OpenAIResponsesClient({ id, ...shared, credentials: this.#credentials(id) });
      case "openai-codex":
        return new OpenAIResponsesClient({ id, ...shared, codex: true, credentials: this.#credentials(id) });
      case "openrouter":
        return new OpenAIChatClient({
          id,
          ...shared,
          baseUrl: baseUrl ?? OPENROUTER_BASE_URL,
          credentials: this.#credentials(id),
          headers: { "HTTP-Referer": "https://portal.nakode.moe", "X-Title": "Nako" },
        });
      case "fireworks":
        return new OpenAIChatClient({ id, ...shared, baseUrl: baseUrl ?? FIREWORKS_BASE_URL, credentials: this.#credentials(id) });
      case "gemini":
        return new GeminiClient({ id, ...shared, credentials: this.#credentials(id) });
      case "antigravity":
        return this.#antigravityClient();
      default: {
        // Any other id is an OpenAI-compatible endpoint; it needs a base URL.
        if (!baseUrl) throw new Error(`Unknown provider "${providerId}" and no base_url to treat it as OpenAI-compatible`);
        const key = options?.apiKey ?? this.#auth.env(`${id.toUpperCase().replaceAll("-", "_")}_API_KEY`) ?? this.#auth.env("OPENAI_API_KEY") ?? "";
        const fixed: Credential = { kind: "api-key", apiKey: key, source: "config" };
        return new OpenAIChatClient({ id, ...shared, credentials: { get: () => Promise.resolve(fixed) } });
      }
    }
  }

  /** First configured provider in catalog order (what `provider: auto` picks). */
  autoProvider(): string | null {
    return PROVIDERS.find((p) => this.#auth.peek(p.id) !== null)?.id ?? null;
  }

  /** An explicit private selection must not silently send the transcript to another provider. */
  ownerCompletionRoutes(pick: { provider?: string; model?: string }): ModelRoute[] {
    const routes = this.routes(false).filter(isCompletionOnly);
    if (!pick.provider && !pick.model) return routes;
    const provider = canonicalProviderId(pick.provider ?? this.#config.model?.provider ?? "auto");
    const model = pick.model;
    if (!model || provider === "auto") return [];
    const existing = routes.find(route => route.provider === provider);
    try {
      const route = { provider, model, client: existing?.client ?? this.client(provider) };
      return isCompletionOnly(route) ? [route] : [];
    } catch { return []; }
  }

  /** Private Portal members never inherit owner subscriptions from the defaults. */
  completionRoutes(): ModelRoute[] {
    return this.routes(false).filter(route => !subscription(route.provider) && isCompletionOnly(route));
  }

  /** Shared presets are exact. Judges may fall back to the explicitly configured owner models. */
  gatewayCompletionRoutes(selection: {
    preset?: { provider: string; model: string };
    judge?: { provider?: string; model?: string };
  }): ModelRoute[] {
    if (this.#auth.member) return [];
    let routes = selection.preset ? [] : this.routes(false);
    const pick = selection.preset ?? selection.judge;
    const provider = canonicalProviderId(pick?.provider ?? "");
    if (provider && provider !== "auto" && pick?.model) {
      const model = pick.model;
      const existing = routes.find(route => route.provider === provider && route.model === model);
      try {
        const preferred = existing ?? { provider, model, client: this.client(provider) };
        routes = [preferred, ...routes.filter(route => route !== existing)];
      } catch { /* Only fall back to configured routes. */ }
    }

    const result: ModelRoute[] = [];
    for (const route of routes) {
      const id = route.provider;
      if (subscription(id) && (this.#baseUrls[id] || hasProviderProxy(this.#config, id) || !this.#auth.peek(id))) continue;
      if (id === "claude-subscription") route.client = this.#sharedClaude;
      if (isCompletionOnly(route)) result.push(route);
    }
    return result;
  }

  routes(allowAuto = true): ModelRoute[] {
    const out: ModelRoute[] = [];
    const primary = this.#config.model;
    const fallback = this.#config.fallback_model;
    const candidates = [
      { provider: primary?.provider, model: primary?.default, baseUrl: httpBaseUrl(primary?.base_url), apiKey: primary?.api_key },
      { provider: fallback?.provider, model: fallback?.model, baseUrl: httpBaseUrl(fallback?.base_url), apiKey: undefined },
    ];
    for (const c of candidates) {
      if (!allowAuto && (!c.provider || c.provider === "auto")) continue;
      if (!c.model) continue;
      const requested = !c.provider || c.provider === "auto" ? this.autoProvider() : c.provider;
      if (!requested) continue;
      const provider = canonicalProviderId(requested);
      try {
        out.push({ provider, model: c.model, client: this.client(provider, { baseUrl: c.baseUrl, apiKey: c.apiKey }) });
      } catch {
        // Unconfigured route: the next one in the chain still serves.
      }
    }
    return out;
  }

  async close(): Promise<void> {
    const agy = this.#agy;
    this.#agy = undefined;
    await agy?.client.close();
  }
}

export type RoutedEvent = { route: ModelRoute; event: StreamEvent };

/** Waits before each retry of a route whose connection failed. */
const CONNECTION_RETRY_MS = [1_000, 3_000];

/**
 * Streams from the first route that answers. A connection failure before any event arrives is
 * retried on the same route a few times; it and any other retryable failure (429, 5xx) then move
 * to the next route. Once output has started, errors propagate.
 */
export async function* streamWithFallback(
  routes: ModelRoute[],
  req: Omit<CompletionRequest, "model">,
  onFallback?: (from: ModelRoute, error: unknown) => void | Promise<void>,
  presetInstructions?: string,
): AsyncGenerator<RoutedEvent> {
  if (routes.length === 0) throw new Error("No model routes configured");
  let lastError: unknown;
  for (const [i, route] of routes.entries()) {
    for (let attempt = 0; ; attempt++) {
      // Revalidate restricted chats on every dispatch, including retries, fallback and compaction.
      if (route.checkAccess) await route.checkAccess();
      let started = false;
      try {
        for await (const event of route.client.stream({
          ...req, model: route.model, serviceTier: route.serviceTier ?? req.serviceTier,
          ...(i === 0 && presetInstructions ? { systemPrompt: [req.systemPrompt, presetInstructions].filter(Boolean).join("\n\n") } : {}),
        })) {
          started = true;
          yield { route, event };
        }
        return;
      } catch (error) {
        lastError = error;
        if (started || req.signal?.aborted || !isRetryableProviderError(error)) throw error;
        // A dropped connection usually clears in a moment, so the same route gets another try first.
        if (error instanceof TypeError && attempt < CONNECTION_RETRY_MS.length) {
          await Bun.sleep(CONNECTION_RETRY_MS[attempt]!);
          req.signal?.throwIfAborted();
          continue;
        }
        if (i === routes.length - 1) throw error;
        await onFallback?.(route, error);
        break;
      }
    }
  }
  throw lastError;
}
