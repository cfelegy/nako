import { PortalStateStore } from "../db/portal-state.ts";
import { BadRequestError } from "../errors.ts";
import { prepareCustomProvider } from "../providers/custom.ts";
import { validateMemberUrl } from "../providers/member-http.ts";
import type { FetchLike } from "../providers/http.ts";
import { activeMemberHome, type MemberContext, memberContext, memberProviders, saveMemberCustom } from "../providers/member.ts";
import { type CatalogModel, contextWindowFor, type ModelRoute } from "../providers/registry.ts";
import { ModelBodySchema, PresetsSchema, type PresetEntry } from "./agent-context.ts";
import type { ModelCatalog } from "./model-catalog.ts";
import type { CoreRuntime, TurnRequest } from "./runtime.ts";

type Choice = PresetEntry["pick"] & { presetId?: string };
type Provider = { provider: string; label: string; models: string[]; catalog: CatalogModel[] };
const empty: Choice = { provider: "", model: "", effort: "", speed: "" };
const key = (accountId: string, sessionId?: string) => `member_model:${JSON.stringify([accountId, sessionId])}`;
const personalChat = (sessionId: string) => `member_personal_chat:${sessionId}`;

function automatic(first?: Provider): Choice {
  return first ? { ...empty, provider: first.provider, model: first.models[0] ?? "" } : empty;
}

function offered(providers: Provider[], pick: Choice) {
  const row = providers.find(p => p.provider === pick.provider)?.catalog.find(m => m.id === pick.model);
  if (pick.effort && !row?.efforts.includes(pick.effort)) return;
  if (pick.speed && pick.speed !== "normal" && !row?.speeds.includes(pick.speed)) return;
  return row;
}

function validate(providers: Provider[], pick: Choice) {
  const row = offered(providers, pick);
  if (!row) throw new BadRequestError("Choose a model and options from a connected provider");
  return row;
}

/** Member choices never touch the owner config, provider registry, presets or session overrides. */
export class MemberModels {
  readonly #contexts = new Map<string, MemberContext>();
  readonly #state: PortalStateStore;

  constructor(private readonly runtime: CoreRuntime, private readonly catalog: ModelCatalog, private readonly fetchImpl?: FetchLike) {
    this.#state = new PortalStateStore(runtime.database);
  }

  async #home(accountId: string) {
    const { store, rootHome } = this.runtime;
    const role = await store.getKv(`portal:role:${accountId}`);
    if (role !== "admin" && role !== "user") throw new BadRequestError("Member account unavailable");
    return activeMemberHome(rootHome, store, accountId);
  }

  async setCustomProvider(accountId: string, body: unknown) {
    const home = await this.#home(accountId);
    const ctx = memberContext(home, this.fetchImpl);
    const { old, next, api_key } = prepareCustomProvider(body, ctx.registry);
    validateMemberUrl(next.base_url);
    await this.catalog.discover(ctx, next, api_key ?? ctx.registry.customKey(next));
    if (await this.#home(accountId) !== home || !ctx.current()) throw new BadRequestError("Providers changed. Try again.");
    saveMemberCustom(home, old, next, api_key);
  }

  async #context(accountId: string) {
    const home = await this.#home(accountId);
    const ctx = memberContext(home, this.fetchImpl, this.#contexts.get(accountId));
    this.#contexts.set(accountId, ctx);
    return { ctx, home };
  }

  async usage(accountId: string, read: (ctx: MemberContext) => Promise<unknown[]>) {
    const { ctx, home } = await this.#context(accountId);
    const result = await read(ctx);
    if (await this.#home(accountId) !== home || !ctx.current()) throw new Error("Member providers changed");
    return result;
  }

  async #load(accountId: string, refresh = false, provider?: string) {
    const { ctx, home } = await this.#context(accountId);
    const connected = memberProviders(home, ctx).filter(p => p.connected);
    const requested = provider === undefined ? connected : connected.filter(p => p.slug === provider);
    const providers = await Promise.all(requested.map(async ({ slug, label }) => {
      const catalog = await this.catalog.list(ctx, slug, refresh ? "force" : "list");
      const custom = ctx.registry.custom(slug);
      if (!custom && !ctx.auth.peek(slug)) throw new BadRequestError("Reconnect your provider");
      return { provider: slug, label, icon: custom?.icon, models: catalog.map(row => row.id), catalog };
    }));
    if (await this.#home(accountId) !== home || !ctx.current()) throw new Error("Member providers changed");
    return { ctx, providers: providers.filter(p => p.models.length), home, connected: connected.length > 0 };
  }

  async options(accountId: string, provider: string, model: string) {
    const { providers } = await this.#load(accountId, false, provider);
    const { efforts, speeds, contextWindow } = validate(providers, { ...empty, provider, model });
    return { efforts, speeds, contextWindow };
  }

  async #preset(accountId: string, id: string) {
    const { presets } = await this.#state.modelPicks(accountId);
    return PresetsSchema.parse(presets).find(p => p.id === id);
  }

  async #selection(accountId: string, selection: unknown, current: Choice, providers: Provider[]): Promise<Choice | null> {
    const parsed = ModelBodySchema.safeParse(selection);
    if (!parsed.success) throw new BadRequestError("Invalid model choice");
    const body = parsed.data;
    if (body.reset) return null;
    if (body.presetId !== undefined) {
      const preset = await this.#preset(accountId, body.presetId);
      if (!preset) throw new BadRequestError("Preset not found");
      return { ...preset.pick, presetId: preset.id };
    }
    const provider = body.provider ?? current.provider;
    const model = body.model ?? (provider === current.provider ? current.model : providers.find(p => p.provider === provider)?.models[0]);
    if (!model) throw new BadRequestError("Choose a model");
    const tuning = provider === current.provider && model === current.model && offered(providers, current) ? current : empty;
    return { provider, model, effort: body.effort ?? tuning.effort, speed: body.speed ?? tuning.speed };
  }

  async #saved(accountId: string, sessionId?: string): Promise<Choice | null> {
    const value = await this.runtime.store.getKv(key(accountId, sessionId));
    return value === null ? null : JSON.parse(value);
  }

  async #checkChat(accountId: string, sessionId: string) {
    const row = await this.runtime.store.getSession(sessionId);
    if (!row || row.account_id !== accountId || row.source !== "portal" || row.user_id !== "member" || row.hidden || row.ended_at !== null) {
      throw new BadRequestError("No chat with that id");
    }
  }

  async #mayShare(sessionId: string | undefined, saved: Choice | null, connected: boolean) {
    if (saved || connected) return false;
    return sessionId === undefined || await this.runtime.store.getKv(personalChat(sessionId)) === null;
  }

  async view(accountId: string, sessionId: string | undefined, selection: unknown, refresh: boolean,
    sharedModel: () => Promise<{ provider: string; model: string } | null>) {
    if (sessionId !== undefined) await this.#checkChat(accountId, sessionId);
    const { providers, connected } = await this.#load(accountId, refresh);
    const fallback = sessionId === undefined ? null : await this.#saved(accountId);
    let choice = await this.#saved(accountId, sessionId);
    const current = fallback ?? automatic(providers[0]);
    if (selection !== undefined) {
      choice = await this.#selection(accountId, selection, choice ?? current, providers);
      if (choice) {
        validate(providers, choice);
        await this.runtime.store.setKv(key(accountId, sessionId), JSON.stringify(choice));
      } else await this.runtime.store.deleteKv(key(accountId, sessionId));
    }
    const pick = choice ?? current;
    const row = offered(providers, pick);
    const shared = await this.#mayShare(sessionId, choice ?? fallback, connected) ? await sharedModel() : null;
    const { provider, model, speed, effort, presetId } = row ? pick : { ...empty, ...shared };
    return {
      provider, model, speed, presetId, ...(effort ? { effort } : {}),
      efforts: row?.efforts ?? [], speeds: row?.speeds ?? [], contextWindow: row?.contextWindow ?? contextWindowFor(model),
      cacheRates6h: [], ...(sessionId === undefined ? { providers } : { overridden: !!choice }),
    };
  }

  async turn(request: TurnRequest, checkAccess: () => Promise<void>) {
    const { accountId, session } = request;
    if (session.user_id !== "member" || request.requesterId !== "member") throw new Error("Member chat unavailable");
    const saved = await this.#saved(accountId, session.id) ?? await this.#saved(accountId);
    const { providers, ctx, home, connected } = await this.#load(accountId, false, saved?.provider);
    if (await this.#mayShare(session.id, saved, connected)) return null;
    // The message is already in history even if the pick is stale. Reset must not send it to a shared API.
    await this.runtime.store.setKv(personalChat(session.id), "1");
    const pick = saved ?? automatic(providers[0]);
    const { contextWindow } = validate(providers, pick);
    if (!saved) {
      await this.runtime.store.db.insertInto("kv").values({ key: key(accountId), value: JSON.stringify(pick) })
        .onConflict(oc => oc.column("key").doNothing()).execute();
    }
    const { provider, model, effort, speed } = pick;
    const preset = pick.presetId ? await this.#preset(accountId, pick.presetId) : undefined;
    const route: ModelRoute = {
      provider, model, contextWindow, client: ctx.registry.client(provider),
      serviceTier: speed === "fast" ? "priority" : speed === "ultrafast" ? speed : undefined,
      checkAccess: async () => {
        await checkAccess();
        if (await this.#home(accountId) !== home || !ctx.current() || (!ctx.registry.custom(provider) && !ctx.auth.peek(provider))) {
          throw new Error("Provider unavailable");
        }
      },
    };
    return {
      ctx, routes: [route], reasoningEffort: effort || undefined,
      presetInstructions: preset?.pick.provider === provider && preset.pick.model === model ? preset.instructions : undefined,
    };
  }
}
