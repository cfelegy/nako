import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { BadRequestError } from "../errors.ts";
import type { SessionStore } from "../db/sessions.ts";
import { claudeAccountId } from "../providers/claude-logins.ts";
import type { CustomProvider } from "../providers/custom.ts";
import { memberAgyAccount } from "../providers/member-agy.ts";
import { catalogModel, canonicalProviderId, type CatalogModel, contextWindowFor, fallbackModels } from "../providers/registry.ts";
import type { AgentFacadeOptions, ModelContext } from "./agent-context.ts";

const TTL = 6 * 60 * 60 * 1000;
const RETRY = 60_000;
const savedCatalog = z.object({
  expires: z.number(),
  models: z.array(z.object({
    id: z.string().min(1), name: z.string(), contextWindow: z.number().int().positive(),
    efforts: z.array(z.string()), speeds: z.array(z.string()),
  })).nonempty(),
});

type Entry = { expires: number; models?: CatalogModel[]; refresh?: Promise<void> };
type Read = "list" | "force" | "cached";

/** Hash the provider identity. For the owner's Antigravity CLI the key tracks the command, not the login. */
export class ModelCatalog {
  readonly #entries = new Map<string, Entry | Promise<Entry>>();

  constructor(private readonly store: SessionStore, private readonly baseUrls: AgentFacadeOptions["baseUrls"]) {}

  #key(ctx: ModelContext, provider: string) {
    const custom = ctx.registry.custom(provider);
    if (custom) return this.#customKey(ctx, custom, ctx.registry.customKey(custom));
    const cred = ctx.auth.peek(provider);
    if (!cred) return null;
    const account = provider === "claude-subscription" && !cred.source.startsWith("env:")
      ? claudeAccountId(dirname(cred.source)) : undefined;
    const identity = cred.kind === "oauth" ? cred.accountId ?? account ?? cred.accessToken
      : cred.kind === "api-key" ? cred.apiKey : ctx.auth.member ? [cred.command, memberAgyAccount(ctx.auth.rootHome)?.email] : cred.command;
    const scope = ctx.auth.member ? ["member", ctx.auth.rootHome] : this.baseUrls?.[provider];
    const hash = createHash("sha256").update(JSON.stringify([scope, identity])).digest("hex");
    return `model_catalog:${provider}:${hash}`;
  }

  #customKey(ctx: ModelContext, provider: CustomProvider, apiKey: string) {
    const scope = ctx.auth.member ? ctx.auth.rootHome : "default";
    const hash = createHash("sha256").update(JSON.stringify([scope, provider.base_url, apiKey])).digest("hex");
    return `model_catalog:${provider.slug}:${hash}`;
  }

  async discover(ctx: ModelContext, provider: CustomProvider, apiKey: string) {
    const key = this.#customKey(ctx, provider, apiKey);
    const models = await ctx.registry.listModels(provider.slug, { provider, apiKey }).catch(() => []);
    if (!models.length) {
      const entry = await this.#load(key);
      if (!provider.models.length && !entry.models) {
        throw new BadRequestError("No chat models found. Check the base URL and API key or add a model ID manually.");
      }
      entry.expires = Math.max(entry.expires, Date.now() + RETRY);
      this.#entries.set(key, entry);
      return;
    }
    const entry = { models, expires: Date.now() + TTL };
    await this.store.setKv(key, JSON.stringify(entry));
    this.#entries.set(key, entry);
  }

  async #load(key: string): Promise<Entry> {
    const raw = await this.store.getKv(key);
    return raw ? savedCatalog.parse(JSON.parse(raw)) : { expires: 0 };
  }

  async #refresh(ctx: ModelContext, provider: string, key: string, entry: Entry) {
    const models = await ctx.registry.listModels(provider).catch(() => []);
    if (!models.length || this.#key(ctx, provider) !== key) {
      entry.expires = Math.max(entry.expires, Date.now() + RETRY);
      return;
    }
    entry.models = models;
    entry.expires = Date.now() + TTL;
    await this.store.setKv(key, JSON.stringify({ models, expires: entry.expires })).catch(() => undefined);
  }

  async list(ctx: ModelContext, provider: string, read: Read = "list"): Promise<CatalogModel[]> {
    const key = this.#key(ctx, provider);
    if (!key) return fallbackModels(provider);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = this.#load(key).catch(() => ({ expires: 0 }));
      this.#entries.set(key, entry);
    }
    if (entry instanceof Promise) {
      entry = await entry;
      this.#entries.set(key, entry);
      if (this.#key(ctx, provider) !== key) return fallbackModels(provider);
    }
    // Cached reads skip discovery on a cold cache and refresh stale model lists in the background.
    if (read === "force" || (Date.now() >= entry.expires && (read !== "cached" || entry.models))) {
      entry.refresh ??= this.#refresh(ctx, provider, key, entry).finally(() => { entry.refresh = undefined; });
      if (read !== "cached") {
        await entry.refresh;
        if (this.#key(ctx, provider) !== key) return fallbackModels(provider);
      }
    }
    const models = entry.models ?? fallbackModels(provider);
    const manual = ctx.registry.custom(provider)?.models;
    if (!manual?.length) return models;
    const ids = new Set(models.map(row => row.id));
    return [...models, ...manual.filter(id => !ids.has(id)).map(id => catalogModel(provider, { id }))];
  }

  async options(ctx: ModelContext, provider: string, model: string, read: Read = "cached") {
    const rows = await this.list(ctx, canonicalProviderId(provider), read);
    const match = rows.find(row => row.id === model);
    return { efforts: match?.efforts ?? [], speeds: match?.speeds ?? [], contextWindow: match?.contextWindow ?? contextWindowFor(model) };
  }
}
