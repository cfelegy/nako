/** Provider-specific model metadata. Missing fields can use the registry defaults; an empty list is authoritative. */
import { z } from "zod";
import { ANTHROPIC_BASE_URL, anthropicHeaders } from "./anthropic.ts";
import type { AuthLoader } from "./auth.ts";
import { GEMINI_BASE_URL } from "./gemini.ts";
import { type FetchLike, ProviderHttpError } from "./http.ts";
import { CODEX_BASE_URL, OPENAI_BASE_URL, OPENROUTER_BASE_URL, responsesHeaders } from "./openai.ts";
import type { CatalogModel } from "./registry.ts";

export type DiscoveredModel = Pick<CatalogModel, "id"> & Partial<CatalogModel>;

const text = z.string().trim().min(1);
const limit = z.number().int().positive().nullish().catch(undefined);
const levels = z.array(text);
const reasoningLevels = z.array(z.union([text, z.object({ effort: text }).transform(row => row.effort)]));
const nonChat = /(?:^|[-/_.:])(?:embed(?:ding)?s?|rerank(?:er)?|whisper|transcribe|tts|audio|realtime|live|image|imagen|video|moderation|sora|dall-e|gpt-3\.5-turbo-instruct|nano-banana|veo|lyria|music)(?:[-/_.:]|$)/i;

const codexCatalog = z.object({ models: z.array(z.object({
  slug: text, display_name: text.nullish(), visibility: text.optional(), context_window: limit,
  supported_reasoning_levels: reasoningLevels.nullish(), service_tiers: z.array(z.object({ id: text })).nullish(),
})) });

function codexModels(body: unknown): DiscoveredModel[] {
  return codexCatalog.parse(body).models.filter(row => (!row.visibility || row.visibility === "list") && !nonChat.test(row.slug)).map(row => {
    const tiers = new Set(row.service_tiers?.map(tier => tier.id));
    const speeds = [];
    if (tiers.has("priority")) speeds.push("fast");
    if (tiers.has("ultrafast")) speeds.push("ultrafast");
    return { id: row.slug, name: row.display_name ?? row.slug, contextWindow: row.context_window ?? undefined,
      efforts: row.supported_reasoning_levels ?? [], speeds: speeds.length ? ["normal", ...speeds] : [] };
  });
}

const compatibleCatalog = z.object({ data: z.array(z.object({
  id: text, name: text.nullish().catch(undefined), context_length: limit, context_window: limit, supported_reasoning_levels: reasoningLevels.nullish().catch(undefined),
  architecture: z.object({ output_modalities: levels.nullish() }).nullish().catch(undefined),
  reasoning: z.object({ supported_efforts: levels.nullish(), mandatory: z.boolean().nullish() }).nullish().catch(undefined),
})) });

function compatibleModels(provider: string, body: unknown): DiscoveredModel[] {
  const rows: DiscoveredModel[] = [];
  for (const model of compatibleCatalog.parse(body).data) {
    if (nonChat.test(model.id) || (model.architecture?.output_modalities && !model.architecture.output_modalities.includes("text"))) continue;
    if (provider === "openai" && !/^(?:ft:)?(?:gpt-|o\d|chatgpt-|codex-)/.test(model.id)) continue;
    const reasoning = model.reasoning;
    // OpenRouter distinguishes null (all gateway levels) from absent (no effort selector).
    const efforts = provider === "openrouter" && reasoning?.supported_efforts === null
      ? ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
      : reasoning?.supported_efforts ?? model.supported_reasoning_levels;
    rows.push({ id: model.id, name: model.name ?? undefined, contextWindow: model.context_length ?? model.context_window ?? undefined,
      efforts: efforts?.filter(level => !reasoning?.mandatory || level !== "none") });
  }
  return rows;
}

const effortCapability = z.object({ supported: z.boolean() }).catchall(z.object({ supported: z.boolean() }).nullish());
const anthropicCatalog = z.object({
  data: z.array(z.object({
    id: text, display_name: text.nullish(), max_input_tokens: limit, lifecycle: text.nullish(),
    capabilities: z.object({
      effort: effortCapability.nullish(),
      thinking: z.object({ types: z.object({ adaptive: z.object({ supported: z.boolean() }).nullish() }).nullish() }).nullish(),
    }).nullish(),
  })),
  has_more: z.boolean().optional(), last_id: text.nullish(),
});

const geminiCatalog = z.object({
  models: z.array(z.object({
    name: text, displayName: text.nullish(), inputTokenLimit: limit, supportedGenerationMethods: levels.optional(),
    thinking: z.boolean().optional(),
  })),
  nextPageToken: z.string().optional(),
});

const fireworksCatalog = z.object({
  models: z.array(z.object({ name: text, displayName: z.string().optional(), kind: text.optional(), contextLength: limit })),
  nextPageToken: z.string().optional(),
});

// One deadline across all pages. Never publish a partial refresh or follow a provider-supplied URL with credentials.
type Get = (url: string) => Promise<unknown>;
async function pages(get: Get, url: string, param: string, parse: (body: unknown) => { rows: DiscoveredModel[]; next?: string }) {
  const rows: DiscoveredModel[] = [];
  const seen = new Set<string>();
  let page = url;
  for (;;) {
    const { rows: batch, next } = parse(await get(page));
    rows.push(...batch);
    if (!next) return rows;
    if (seen.has(next)) throw new Error("Repeated model catalog cursor");
    seen.add(next);
    const target = new URL(url);
    target.searchParams.set(param, next);
    page = target.href;
  }
}

export async function httpModels(provider: string, auth: AuthLoader, fetchImpl: FetchLike, baseUrl?: string, customKey?: string): Promise<DiscoveredModel[]> {
  const base = baseUrl?.replace(/\/+$/, "");
  const signal = AbortSignal.timeout(8_000);
  const headers: Record<string, string> = { accept: "application/json" };
  const get: Get = async url => {
    signal.throwIfAborted();
    const res = await fetchImpl(url, { headers, signal, redirect: "error" });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderHttpError(provider, res.status, "");
    }
    return res.json();
  };
  if (base && customKey !== undefined) {
    if (customKey) headers.authorization = `Bearer ${customKey}`;
    return compatibleModels(provider, await get(`${base}/models`));
  }
  if (provider === "openrouter") return compatibleModels(provider, await get(`${base ?? OPENROUTER_BASE_URL}/models`));
  const cred = await auth.resolve(provider);
  if (provider === "anthropic") {
    Object.assign(headers, anthropicHeaders(cred));
    return pages(get, `${base ?? ANTHROPIC_BASE_URL}/v1/models`, "after_id", body => {
      const { data, has_more, last_id } = anthropicCatalog.parse(body);
      if (has_more && !last_id) throw new Error("Missing Anthropic model catalog cursor");
      const rows = data.filter(row => row.lifecycle !== "retired").map(row => {
        const effort = row.capabilities?.effort;
        // AnthropicClient sends an effort together with adaptive thinking.
        const adaptive = row.capabilities?.thinking?.types?.adaptive?.supported;
        const supported = effort && Object.entries(effort).flatMap(([level, flag]) =>
          typeof flag === "object" && flag?.supported ? [level] : []);
        return { id: row.id, name: row.display_name ?? undefined, contextWindow: row.max_input_tokens ?? undefined,
          efforts: adaptive === false || effort?.supported === false ? [] : supported?.length ? supported : undefined };
      });
      return { rows, next: has_more ? last_id ?? undefined : undefined };
    });
  }
  if (provider === "gemini") {
    if (cred.kind !== "api-key") return [];
    headers["x-goog-api-key"] = cred.apiKey;
    return pages(get, `${base ?? GEMINI_BASE_URL}/v1beta/models`, "pageToken", body => {
      const { models, nextPageToken } = geminiCatalog.parse(body);
      const rows = models.filter(row => row.supportedGenerationMethods?.includes("generateContent") && !nonChat.test(row.name))
        .map(row => ({ id: row.name.replace(/^models\//, ""), name: row.displayName ?? undefined,
          contextWindow: row.inputTokenLimit ?? undefined, efforts: row.thinking === false ? [] : undefined }));
      return { rows, next: nextPageToken };
    });
  }
  Object.assign(headers, responsesHeaders(cred, provider === "openai-codex"));
  if (provider === "openai-codex") return codexModels(await get(`${base ?? CODEX_BASE_URL}/models?client_version=0.177.3`));
  // The first-party Fireworks serverless catalog lives outside the OpenAI-compatible inference base.
  if (provider === "fireworks" && !base) {
    return pages(get, "https://api.fireworks.ai/v1/accounts/fireworks/models?filter=supports_serverless%3Dtrue", "pageToken", body => {
      const { models, nextPageToken } = fireworksCatalog.parse(body);
      const rows = models.filter(row => (!row.kind || row.kind === "HF_BASE_MODEL") && !nonChat.test(row.name))
        .map(row => ({ id: row.name, name: row.displayName || row.name, contextWindow: row.contextLength ?? undefined }));
      return { rows, next: nextPageToken };
    });
  }
  return compatibleModels(provider, await get(`${base ?? OPENAI_BASE_URL}/models`));
}
