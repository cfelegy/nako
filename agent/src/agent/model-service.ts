/** Model catalog, preset resolution, default and per-session model options, and model-switch handoff tracking. */
import type { SessionStore } from "../db/sessions.ts";
import { ModelCatalog } from "./model-catalog.ts";
import { canonicalProviderId, type ModelRoute, PROVIDERS } from "../providers/registry.ts";
import type { CoreRuntime, TurnRequest } from "./runtime.ts";
import {
  type AgentFacadeOptions,
  type ContextAccess,
  ModelBodySchema,
  type PresetEntry,
  PresetsSchema,
  type ModelContext,
  SwitchSchema,
} from "./agent-context.ts";

export class ModelService {
  readonly #runtime: CoreRuntime;
  readonly #options: AgentFacadeOptions;
  readonly catalog: ModelCatalog;
  readonly #access: ContextAccess;

  constructor(runtime: CoreRuntime, options: AgentFacadeOptions, access: ContextAccess) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
    this.catalog = new ModelCatalog(runtime.store, options.baseUrls);
  }

  resolveRoutes(ctx: ModelContext, overrideProvider?: string | null, overrideModel?: string | null): ModelRoute[] {
    const base = ctx.registry.routes();
    const out: ModelRoute[] = [];
    if (overrideModel) {
      const requested = overrideProvider || ctx.config.model?.provider || ctx.registry.autoProvider();
      if (requested) {
        const canonical = canonicalProviderId(requested === "auto" ? (ctx.registry.autoProvider() ?? requested) : requested);
        try {
          out.push({ provider: canonical, model: overrideModel, client: ctx.registry.client(canonical) });
        } catch {
          // Fall back to default routes below if override provider is unavailable.
        }
      }
    }
    for (const route of base) {
      if (!out.some((r) => r.provider === route.provider && r.model === route.model)) out.push(route);
    }
    if (out.length === 0) {
      const auto = ctx.registry.autoProvider();
      const firstModel = auto ? PROVIDERS.find((p) => p.id === auto)?.models[0]?.id : undefined;
      if (auto && firstModel) out.push({ provider: auto, model: firstModel, client: ctx.registry.client(auto) });
    }
    return out;
  }

  defaultModelOf(ctx: ModelContext): { provider: string; model: string } {
    const route = this.resolveRoutes(ctx)[0];
    if (route) return { provider: route.provider, model: route.model };
    const provider = canonicalProviderId(ctx.config.model?.provider || ctx.registry.autoProvider() || "anthropic");
    return { provider, model: ctx.config.model?.default || "" };
  }

  /** The model a chat runs on now, for spotting a switch. */
  chatModel(ctx: ModelContext, session: { provider: string | null; model: string | null }) {
    const def = this.defaultModelOf(ctx);
    return { provider: session.provider ?? def.provider, model: session.model ?? def.model };
  }

  /** The turn's model: the request's, else the chat's, else the application default for this conversation. */
  turnModel(request: Pick<TurnRequest, "provider" | "model"> & { session: Pick<TurnRequest["session"], "source" | "chat_id" | "provider" | "model"> }, ctx: ModelContext) {
    const { session } = request;
    const pinned = !session.model && !session.provider
      ? this.#options.channelModel?.(session, ctx.config)
      : undefined;
    return {
      provider: request.provider ?? session.provider ?? pinned?.provider,
      model: request.model ?? session.model ?? pinned?.model,
      effort: pinned?.effort,
      speed: pinned?.speed,
    };
  }

  async resolveEffort(request: Pick<TurnRequest, "session" | "reasoningEffort">, ctx: ModelContext, channelEffort?: string): Promise<string | undefined> {
    if (request.reasoningEffort) return request.reasoningEffort;
    const saved = await this.#runtime.store.getKv(`session_effort:${request.session.id}`);
    if (saved) return saved;
    if (channelEffort) return channelEffort;
    const configured = ctx.config.model?.reasoning_effort;
    return typeof configured === "string" && configured ? configured : undefined;
  }

  defaultSpeed(ctx: ModelContext): string {
    const tier = ctx.config.model?.service_tier;
    return tier === "priority" ? "fast" : typeof tier === "string" ? tier : "";
  }

  async sessionSpeed(ctx: ModelContext, sessionId: string, channelSpeed?: string) {
    return await this.#runtime.store.getKv(`session_speed:${sessionId}`) || channelSpeed || this.defaultSpeed(ctx);
  }

  async applyRouteOptions(ctx: ModelContext, routes: ModelRoute[], speed: string) {
    await Promise.all(routes.map(async route => {
      const options = await this.catalog.options(ctx, route.provider, route.model);
      route.contextWindow = options.contextWindow;
      if (speed !== "normal" && options.speeds.includes(speed)) route.serviceTier = speed === "fast" ? "priority" : speed;
    }));
  }

  async presets(): Promise<PresetEntry[]> {
    return this.#options.presets ? PresetsSchema.parse(await this.#options.presets()) : [];
  }

  async presetSelection(body: unknown) {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.presetId) return parsed;
    const preset = (await this.presets()).find(p => p.id === parsed.presetId);
    if (!preset) throw new Error("No preset with that ID");
    return ModelBodySchema.parse({ ...preset.pick, presetId: preset.id });
  }

  async presetId(sessionId: string, overridden: boolean) {
    return await this.#runtime.store.getKv(`session_preset:${sessionId}`) || (!overridden && await this.#runtime.store.getKv("profile_preset:default")) || undefined;
  }

  instructionsFor(preset: PresetEntry | undefined, route: ModelRoute) {
    return preset && canonicalProviderId(preset.pick.provider) === route.provider && preset.pick.model === route.model ? preset.instructions : undefined;
  }

  async turnPreset(request: TurnRequest, ctx: ModelContext) {
    const pick = this.turnModel(request, ctx);
    if (request.preset) {
      const presets = await this.presets();
      const matches = presets.filter(p => p.id === request.preset || p.name.toLowerCase() === request.preset!.toLowerCase());
      if (matches.length !== 1) throw new Error(`Unknown or ambiguous preset: ${request.preset}`);
      const preset = matches[0]!;
      return { pick: preset.pick, preset };
    }
    const id = await this.presetId(request.session.id, Boolean(pick.model || pick.provider));
    return { pick, preset: id ? (await this.presets()).find(p => p.id === id) : undefined };
  }

  async models(forceRefresh = false) {
    const ctx = await this.#access.getContext();
    const configured: { id: string; label: string; icon?: string }[] = [
      ...ctx.registry.status().filter(p => p.configured),
      ...(ctx.config.custom_providers ?? []).map(p => ({ id: p.slug, label: p.label, icon: p.icon })),
    ];
    const rows = await Promise.all(configured.map(async ({ id, label, icon }) => {
      const catalog = await this.catalog.list(ctx, id, forceRefresh ? "force" : "list");
      return { provider: id, label, icon, models: catalog.map(m => m.id), catalog };
    }));
    return rows.filter(row => row.models.length > 0);
  }

  async model(): Promise<unknown> {
    const ctx = await this.#access.getContext();
    const cur = this.defaultModelOf(ctx);
    const effort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    return {
      ...cur,
      presetId: await this.#runtime.store.getKv("profile_preset:default") || undefined,
      ...(effort ? { effort } : {}),
      speed: this.defaultSpeed(ctx),
      ...await this.catalog.options(ctx, cur.provider, cur.model, "list"),
      cacheRates6h: await this.#runtime.store.portalCacheRates(),
    };
  }

  async modelOptions(provider: string, model: string): Promise<unknown> {
    return this.catalog.options(await this.#access.getContext(), provider, model, "list");
  }

  async setModelOptions(body: unknown): Promise<void> {
    const parsed = await this.presetSelection(body);
    const ctx = await this.#access.getContext();
    const cur = this.defaultModelOf(ctx);
    const provider = canonicalProviderId(parsed.provider ?? cur.provider);
    const model = parsed.model ?? cur.model;
    if (!provider || !model) throw new Error("Pick a provider and model");
    await this.#runtime.config.update((draft) => {
      const next = { ...draft.model, provider, default: model };
      if (parsed.effort !== undefined) {
        if (parsed.effort) next.reasoning_effort = parsed.effort;
        else delete next.reasoning_effort;
      }
      if (parsed.speed !== undefined) {
        if (parsed.speed) next.service_tier = parsed.speed === "fast" ? "priority" : parsed.speed;
        else delete next.service_tier;
      }
      draft.model = next;
    });
    await this.#runtime.store.setKv("profile_preset:default", parsed.presetId ?? "");
    await this.#access.reloadContext();
    this.#runtime.emit("providers_changed");
  }

  async sessionModel(sessionId: string) {
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || session.account_id !== "default" || session.user_id === "member") throw new Error("No chat with that id");
    const id = session.id;
    const ctx = await this.#access.getContext();
    const def = this.defaultModelOf(ctx);
    const provider = session.provider ? canonicalProviderId(session.provider) : def.provider;
    const model = session.model ?? def.model;
    const savedEffort = await this.#runtime.store.getKv(`session_effort:${id}`);
    const defaultEffort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    const effort = savedEffort || defaultEffort;
    return {
      provider,
      model,
      ...(effort ? { effort } : {}),
      cacheRates6h: await this.#runtime.store.portalCacheRates(),
      presetId: await this.presetId(id, Boolean(session.model || session.provider)),
      overridden: Boolean(session.model || session.provider || savedEffort),
      speed: await this.sessionSpeed(ctx, id),
      ...await this.catalog.options(ctx, provider, model),
    };
  }

  /** Keeps `model` when `provider` offers it, otherwise that provider's first model. */
  async #modelOffered(ctx: ModelContext, provider: string, model: string): Promise<string> {
    if (!ctx.registry.custom(provider) && !ctx.auth.peek(provider)) return model;
    const offered = await this.catalog.list(ctx, provider);
    return offered.length === 0 || offered.some(row => row.id === model) ? model : offered[0]!.id;
  }

  async setSessionModel(sessionId: string, body: unknown): Promise<unknown> {
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || session.account_id !== "default" || session.user_id === "member") throw new Error("No chat with that id");
    const id = session.id;
    const ctx = await this.#access.getContext();
    const before = this.chatModel(ctx, session);
    const apply = await this.prepareSessionModel(ctx, body, session);
    await apply(this.#runtime.store, id);
    await this.#noteSwitch(ctx, id, before);
    return this.sessionModel(id);
  }

  /** Resolve the pick before opening a transaction: presets and providers can require I/O. */
  async prepareSessionModel(ctx: ModelContext, body: unknown, session?: { provider: string | null; model: string | null }) {
    const def = this.defaultModelOf(ctx);
    const parsed = await this.presetSelection(body);
    const provider = parsed.provider ? canonicalProviderId(parsed.provider) : (session?.provider ?? def.provider);
    const kept = session?.model ?? def.model;
    const model = parsed.reset ? null : parsed.model ?? (parsed.provider ? await this.#modelOffered(ctx, provider, kept) : kept);
    if (!parsed.reset && !model) throw new Error("Pick a model");
    const speed = parsed.reset ? "" : parsed.speed;
    const effort = parsed.reset ? "" : parsed.effort;
    return async (store: SessionStore, id: string) => {
      await store.setSessionModel(id, model, parsed.reset ? null : provider);
      if (speed !== undefined) await store.setKv(`session_speed:${id}`, speed);
      if (effort !== undefined) await store.setKv(`session_effort:${id}`, effort);
      await store.setKv(`session_preset:${id}`, parsed.presetId ?? "");
    };
  }

  /**
   * A chat with history that moves to another model hands off on its next turn, so the new model starts
   * from a note instead of a transcript it may not fit or read the same way. Switching back undoes it.
   */
  async #noteSwitch(ctx: ModelContext, sessionId: string, before: { provider: string; model: string }): Promise<void> {
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session || session.message_count === 0) return;
    const key = `handoff_from:${sessionId}`;
    const left = SwitchSchema.safeParse(JSON.parse(await this.#runtime.store.getKv(key) || "null"));
    const from = left.success ? left.data : before;
    const after = this.chatModel(ctx, session);
    if (canonicalProviderId(after.provider) === canonicalProviderId(from.provider) && after.model === from.model) await this.#runtime.store.deleteKv(key);
    else await this.#runtime.store.setKv(key, JSON.stringify(from));
  }
}
