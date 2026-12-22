/** Runs enabled modules, and carries out what they ask of the core. */
import type { Delegation } from "../delegation/types.ts";
import { assertTrustedOrigin } from "../task-origin.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { workRevision } from "../../../../agent/src/db/work.ts";
import { channelNameKey } from "../../../../agent/src/db/gateway-view.ts";
import type { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type AppConfig, loadEnv } from "../../../../agent/src/config/index.ts";
import type { NakoRuntime, ThreadSignal, TurnSink } from "../runtime.ts";
import { chatLiveness } from "../desktops/reaper.ts";
import type { PortalApiCall } from "../tools/groups.ts";
import type { RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { admissionKey, flushAdmissions, requestAdmission } from "../delegation/admissions.ts";
import { teamDiscordToken, workspaceEnabled } from "../delegation/people.ts";
import { flushReplies } from "../delegation/requests.ts";
import { slackWorkspace } from "../delegation/policy.ts";
import type { ChatConnector, ChatTarget, RequestAudience, RequestDestination, FieldChoice, FieldKind, ModuleActions, ModuleChat, ModuleContext, ModuleStore, NakoModule, ProviderAuth, ThreadEvent } from "./api.ts";

const SYNC_MS = 5_000;
const FLUSH_MS = 60_000;
const GIVE_UP_MS = 60 * 60_000;
const SENT_KEPT_MS = 90 * 24 * 60 * 60_000;
const OUTBOX = "module-outbox:";
const SENT = "module-sent:";
const THREAD = "module-thread:";

const OutboxSchema = z.object({
  module: z.string(), session: z.string(), text: z.string(), marker: z.string(),
  since: z.number(), giveUpAfterMs: z.number(), notifyOnly: z.boolean().optional(),
});
type OutboxEntry = z.infer<typeof OutboxSchema>;
const StoredEntry = OutboxSchema.extend({ profile: z.string().optional() });

type Account = { id: string; label: string };
type Destination = { target: string; label: string };
export type ModuleField = { key: string; label: string; kind: FieldKind; setup_prompt?: string; destinations?: Destination[]; accounts?: Account[]; choices?: FieldChoice[] };
/** A module as Portal's settings show it. */
export type ModuleView = { name: string; title: string; enabled: boolean; error: string | null; fields: ModuleField[]; settings: Record<string, unknown> };

export type ModuleHostDeps = {
  runtime: NakoRuntime;
  modules: readonly NakoModule[];
  /** Portal's loopback API. */
  portal: PortalApiCall;
  /** Portal's folder, holding its server.json. */
  portalDir?: string;
  notify: (text: string) => Promise<void>;
  post: (target: string, text: string, options?: { displayOnly?: boolean }) => Promise<void>;
  judge: (ask: Parameters<ModuleActions["judge"]>[0]) => ReturnType<ModuleActions["judge"]>;
  providerAuth?: (config: AppConfig) => ProviderAuth | undefined;
  /** Modules this process never starts, like Discord under --no-discord. */
  off?: readonly string[];
  noDocSync?: boolean;
  now?: () => number;
};

type Running = {
  /** What it was started with; a change stops it and starts it again. */
  state: string;
  error: string | null;
  webhooks: Map<string, (request: Request) => Promise<Response>>;
  connectors: Map<string, ChatConnector>;
  /** What the context registered: timers, thread events, connectors. */
  stops: Array<() => void>;
  /** What the module's start returned; a handover calls `suspend` instead of `stop`. */
  module?: Awaited<ReturnType<NakoModule["start"]>>;
};

/** Handover keeps the old `default:<module>` keys across a rolling update. */
export type HandedOver = Record<string, unknown>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const logged = (error: unknown) => console.error("modules:", error);
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const deliveryId = (module: string, key: string) => digest(JSON.stringify([module, "default", key]));
const markerName = (module: string) => module === "review" ? "review-owner" : module;

function validReference(vault: () => SecretsVault, name: unknown) {
  if (name === null || name === undefined || name === "") return true;
  if (typeof name !== "string" || name !== name.trim()) return false;
  try { return Boolean(vault().about(name)); } catch { return false; }
}

export function secretError(module: NakoModule, settings: Record<string, unknown>, vault: () => SecretsVault) {
  const invalid = fieldsOf(module).find((f) => f.kind === "secret" && !validReference(vault, settings[f.key]));
  return invalid ? `${invalid.label}: select an existing vault secret` : null;
}

function fieldsOf(module: NakoModule, destinations?: Destination[], accounts?: Account[], choices?: Record<string, FieldChoice[]>): ModuleField[] {
  return Object.entries(module.settings.shape).map(([key, schema]) => {
    const meta = schema.meta() as { label?: string; kind?: FieldKind; destinations?: boolean; setupPrompt?: string } | undefined;
    const field: ModuleField = { key, label: meta?.label ?? key, kind: meta?.kind ?? "text" };
    const prompt = meta?.setupPrompt?.trim();
    if (prompt) field.setup_prompt = prompt;
    if (meta?.destinations && destinations) field.destinations = destinations;
    if (key === "my_account" && accounts) field.accounts = accounts;
    if (choices?.[key]) field.choices = choices[key];
    return field;
  });
}

/**
 * Queues a message whose text already ends with `(marker)` for a module's outbox, unless it is
 * queued or sent already; the next flush delivers it unless the thread already holds the marker.
 */
export async function queueMarked(store: Pick<NakoRuntime["store"], "getKv" | "setKv">, entry: Omit<OutboxEntry, "giveUpAfterMs">): Promise<void> {
  const id = digest(JSON.stringify([entry.module, "default", `marker:${entry.marker}`]));
  if (await store.getKv(SENT + id) || await store.getKv(OUTBOX + id)) return;
  await store.setKv(OUTBOX + id, JSON.stringify({ ...entry, giveUpAfterMs: GIVE_UP_MS } satisfies OutboxEntry));
}

/** A module reaches only the old keys named after it, like Slack's `slack-reply:` and `slack_names:`. */
function legacyKey(module: NakoModule, key: string): string {
  if (!key.startsWith(module.name)) throw new Error(`Module ${module.name} can't read the key ${key}`);
  return key;
}

/** The kv rows under `prefix`, as JSON values. */
export function prefixedStore(store: Pick<NakoRuntime["store"], "getKv" | "setKv" | "deleteKv" | "kvWithPrefix" | "db">, prefix: string): ModuleStore {
  return {
    get: async <T>(key: string) => {
      const raw = await store.getKv(prefix + key);
      return raw === null ? null : (JSON.parse(raw) as T);
    },
    set: (key, value) => store.setKv(prefix + key, JSON.stringify(value)),
    delete: (key) => store.deleteKv(prefix + key),
    deleteIfEqual: async (key, value) => !!await store.db.deleteFrom("kv").where("key", "=", prefix + key)
      .where("value", "=", JSON.stringify(value)).returning("key").executeTakeFirst(),
    list: async <T>(under: string) => (await store.kvWithPrefix(prefix + under))
      // kvWithPrefix matches with LIKE, where _ stands for any character.
      .filter((row) => row.key.startsWith(prefix + under))
      .map((row) => ({ key: row.key.slice(prefix.length), value: JSON.parse(row.value) as T })),
  };
}

export class ModuleHost {
  readonly #deps: ModuleHostDeps;
  readonly #running = new Map<string, Running>();
  readonly #starting = new Map<string, Promise<string>>();
  readonly #sending = new Map<string, Promise<void>>();
  #active = false;
  #handedOver: HandedOver = {};
  /** Connectors of modules a handover suspended; this Nako still sends through them while it finishes its turns. */
  #retired = new Map<string, ChatConnector>();
  #timers: ReturnType<typeof setInterval>[] = [];
  #syncing: Promise<void> = Promise.resolve();

  constructor(deps: ModuleHostDeps) {
    this.#deps = deps;
  }

  /** Connect before closing the previous socket, without starting clocks or consuming events. */
  async prepareSlack() {
    const slack = this.#deps.modules.find(module => module.name === "slack");
    if (slack) await this.#syncOne(slack, await this.#deps.runtime.config.get(), true);
  }

  checkReady() {
    this.#running.get("slack")?.module?.checkReady?.();
  }

  activate() {
    this.#running.get("slack")?.module?.activate?.();
  }

  /** Only the newest Nako of a handover chain starts its modules, with what the Nako before it handed over. */
  start(handedOver: HandedOver = {}) {
    if (this.#active) return;
    this.#active = true;
    this.#handedOver = { ...handedOver };
    this.#retired.clear();
    const sync = () => void this.sync().catch(logged);
    const flush = () => void this.flush().catch(logged);
    this.#timers = [setInterval(sync, SYNC_MS), setInterval(flush, FLUSH_MS)];
    sync();
    flush();
  }

  stop() {
    this.#active = false;
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
    for (const id of this.#running.keys()) this.#stopOne(id);
  }

  /**
   * Stops every module for a handover; what each module's `suspend` returned goes to the next Nako.
   * A suspended module's connectors stay reachable, so turns still finishing here can send.
   */
  async suspend(): Promise<HandedOver> {
    const handed: HandedOver = {};
    for (const [id, running] of this.#running) {
      const suspend = running.module?.suspend;
      if (!suspend) continue;
      running.module = undefined;
      const state = suspend();
      if (state !== null && state !== undefined) handed[`default:${id}`] = state;
      for (const [platform, connector] of running.connectors) this.#retired.set(platform, connector);
    }
    this.stop();
    // Stop all listeners synchronously before waiting for their last admissions.
    for (const key of Object.keys(handed)) handed[key] = await handed[key];
    return handed;
  }

  /** Starts, stops and restarts modules to match the config. */
  sync(): Promise<void> {
    const run = this.#syncing.catch(() => undefined).then(() => this.#sync());
    this.#syncing = run;
    return run;
  }

  async #sync() {
    const config = await this.#deps.runtime.config.get();
    for (const module of this.#deps.modules) {
      if (!this.#active) return;
      await this.#syncOne(module, config);
    }
  }

  async #syncOne(module: NakoModule, config: AppConfig, preparing = false) {
    const id = module.name;
    const { settings, error } = this.#check(module, config);
    const on = config.modules?.[module.name]?.enabled && !this.#deps.off?.includes(module.name);
    const state = on ? JSON.stringify([settings, error]) : null;
    const running = this.#running.get(id);
    if ((running?.state ?? null) === state) return;
    if (running) this.#stopOne(id);
    if (state === null) return;
    const next: Running = { state, error, webhooks: new Map(), connectors: new Map(), stops: [] };
    this.#running.set(id, next);
    if (error === null) {
      try {
        next.module = await module.start(this.#context(module, settings, next), preparing);
        // Stopped while it was starting.
        if (this.#running.get(id) !== next) this.#release(next);
      } catch (e) {
        this.#release(next);
        next.webhooks.clear();
        next.error = message(e);
      }
    }
    if (preparing && next.error) throw new Error(next.error);
    if (next.error) await this.#notify(`The ${module.title} module couldn't start: ${next.error}`);
  }

  #stopOne(id: string) {
    const running = this.#running.get(id);
    this.#running.delete(id);
    if (running) this.#release(running);
  }

  #release(running: Running) {
    const module = running.module;
    running.module = undefined;
    module?.stop?.();
    for (const stop of running.stops.splice(0)) stop();
  }

  /** Settings for a module, or why they can't be used. */
  #check(module: NakoModule, config: AppConfig): { settings: Record<string, unknown>; error: string | null } {
    const fields = fieldsOf(module);
    const parsed = module.settings.safeParse(config.modules?.[module.name]?.settings ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const field = fields.find((f) => f.key === issue.path[0]);
      return { settings: {}, error: `${field?.label ?? (issue.path.join(".") || "Settings")}: ${issue.message}` };
    }
    const settings = parsed.data as Record<string, unknown>;
    const error = secretError(module, settings, () => this.#deps.runtime.vault()) ?? module.validate?.(this.#actions(module, settings), config);
    return { settings, error: error ?? null };
  }

  #connectors() {
    const connectors = new Map<string, { title: string; connector: ChatConnector }>();
    for (const module of this.#deps.modules) {
      const running = this.#running.get(module.name);
      if (!running?.module) continue;
      for (const [platform, connector] of running.connectors) connectors.set(platform, { title: module.title, connector });
    }
    return connectors;
  }

  async account(name: string, value: string): Promise<Account> {
    const module = this.#deps.modules.find((m) => m.name === name);
    if (!module?.account) throw new Error("This module has no personal account");
    const id = value.trim();
    if (!id || !module.settings.shape.my_account.safeParse(id).success) throw new Error(`Enter a valid ${module.title} user ID`);
    if ((await this.#memberIds(name)).has(id)) throw new Error("Unlink this member in Users first");
    const label = await module.account(this.#actions(module, {}), id);
    return { id, label: `${label} · ${id}` };
  }

  // Imported chats belong to the owner, but their users and DMs belong to another connection.
  #connectedSessions() {
    return this.#deps.runtime.store.db.selectFrom("sessions")
      .where("account_id", "=", "default").where("hidden", "=", 0)
      .where((eb) => eb.or([eb("profile_name", "is", null), eb("profile_name", "=", "default")]))
      .where((eb) => eb.or([eb("chat_id", "is", null), eb("chat_id", "not like", "legacy-%")]));
  }

  async #memberIds(name: string) {
    const links = await new ChatBindings(this.#deps.runtime.store).list();
    return new Set(links.filter(link => link.platform === name).map(link => link.user_id));
  }

  async #accounts(module: NakoModule, current: unknown): Promise<Account[]> {
    const users = new Map<string, string>();
    if (typeof current === "string" && current) {
      const saved = await this.#actions(module, {}).store.get<Account>("my-account");
      if (saved?.id === current) users.set(current, saved.label);
    }
    const members = await this.#memberIds(module.name);
    const known = await this.#connectedSessions().select(["user_id", "display_name"])
      .where("source", "=", module.name).where("user_id", "is not", null).orderBy("started_at", "desc").execute();
    for (const { user_id: id, display_name: display } of known) {
      if (!id || users.has(id) || members.has(id) || !module.settings.shape.my_account.safeParse(id).success) continue;
      users.set(id, display?.trim() ? `${display.trim()} · ${id}` : id);
    }
    if (typeof current === "string" && current && !users.has(current)) users.set(current, current);
    return Array.from(users, ([id, label]) => ({ id, label }));
  }

  async #destinations(config: AppConfig): Promise<Destination[]> {
    const connectors = this.#connectors();
    if (!connectors.size) return [];
    const chats = await this.#connectedSessions().select(["source", "chat_id", "display_name", "user_id"])
      .where("source", "in", [...connectors.keys()]).where("chat_type", "=", "dm")
      .where("ended_at", "is", null).orderBy("started_at", "desc").execute();
    const targets = new Map<string, string>();
    for (const [platform, { title, connector }] of connectors) {
      if (connector.directMessage && config.modules?.[platform]?.settings?.my_account) targets.set(`${platform}:me`, `${title} · DM me`);
    }
    for (const chat of chats) {
      const { title, connector } = connectors.get(chat.source)!;
      const channel = chat.chat_id && connector.dmChannel?.(chat.chat_id);
      if (!channel) continue;
      const target = `${chat.source}:${channel}`;
      if (!targets.has(target)) targets.set(target, `${title} · ${chat.display_name?.trim() || chat.user_id || channel}`);
    }
    return Array.from(targets, ([target, label]) => ({ target, label }));
  }

  /** What Portal's settings show. */
  async view(): Promise<ModuleView[]> {
    const config = await this.#deps.runtime.config.get();
    const destinations = await this.#destinations(config);
    return Promise.all(this.#deps.modules.map(async (module) => {
      const saved = config.modules?.[module.name];
      const enabled = saved?.enabled === true;
      const settings = Object.fromEntries(Object.entries(module.settings.shape).map(([key, schema]) => {
        const field = schema as z.ZodType;
        if (field.meta()?.kind === "secret" && !validReference(() => this.#deps.runtime.vault(), saved?.settings?.[key])) return [key, null];
        const fallback = field.safeParse(undefined);
        return [key, saved?.settings?.[key] ?? (fallback.success ? fallback.data : null)];
      }));
      const error = this.#running.get(module.name)?.error ?? this.#check(module, config).error;
      const accounts = module.account ? await this.#accounts(module, settings.my_account) : undefined;
      const choices = await module.choices?.(this.#actions(module, settings));
      return { name: module.name, title: module.title, enabled, error: enabled ? error : null, fields: fieldsOf(module, destinations, accounts, choices), settings };
    }));
  }

  /** Saves a module's switch or settings and applies them now. A module that's on refuses settings that don't work. */
  async set(name: string, change: { enabled?: boolean; settings?: Record<string, unknown> }): Promise<ModuleView[]> {
    const module = this.#deps.modules.find((m) => m.name === name);
    if (!module) throw new Error(`There is no module named "${name}"`);
    if (module.account && change.settings && Object.hasOwn(change.settings, "my_account")) {
      const id = change.settings.my_account;
      if (typeof id !== "string") throw new Error("Select an account or clear the selection");
      if (id) {
        const account = await this.account(name, id);
        await this.#actions(module, {}).store.set("my-account", account);
        change = { ...change, settings: { ...change.settings, my_account: account.id } };
      }
    }
    await this.#deps.runtime.config.update((draft) => {
      if (change.settings) {
        const invalid = secretError(module, change.settings, () => this.#deps.runtime.vault());
        if (invalid) throw new Error(invalid);
        const before = draft.modules?.[name]?.settings ?? {};
        const settings = Object.fromEntries(Object.entries(before).filter(([key]) => !Object.hasOwn(module.settings.shape, key)));
        for (const field of fieldsOf(module)) {
          if (Object.hasOwn(change.settings, field.key)) settings[field.key] = change.settings[field.key];
        }
        change = { ...change, settings };
      }
      draft.modules = { ...draft.modules, [name]: { ...draft.modules?.[name], ...change } };
      const { error } = this.#check(module, draft);
      if (error && draft.modules[name]?.enabled) throw new Error(error);
    });
    await this.sync();
    return this.view();
  }

  mcp(config: AppConfig) {
    return this.#deps.modules.flatMap((module) => {
      const saved = config.modules?.[module.name];
      if (!module.mcp || !saved) return [];
      const { settings, error } = this.#check(module, config);
      return [module.mcp(this.#actions(module, settings), config, Boolean(saved.enabled && !error))];
    });
  }

  delegatedTools(config: AppConfig, scope: Delegation): RegisteredTool[] {
    const erp = this.#deps.modules.find(module => module.name === "erp");
    if (!erp?.delegatedTools || !config.modules?.erp?.enabled || this.#deps.off?.includes("erp")) return [];
    const { settings, error } = this.#check(erp, config);
    return error ? [] : erp.delegatedTools(this.#actions(erp, settings), scope);
  }

  /** The tools enabled modules give the agent. */
  tools(config: AppConfig): RegisteredTool[] {
    return this.#deps.modules.flatMap((module) => {
      if (!module.tools || !config.modules?.[module.name]?.enabled) return [];
      const { settings, error } = this.#check(module, config);
      if (error) return [];
      const tools = module.tools(this.#actions(module, settings));
      for (const tool of tools) {
        const legacyDesktop = module.name === "desktops" && tool.name === "desktop";
        if (!legacyDesktop && !tool.name.startsWith(`${module.name}_`)) throw new Error(`Module ${module.name}'s tool ${tool.name} must start with ${module.name}_`);
        Object.assign(tool, { deferred: true, source: `module:${module.name}` });
      }
      return tools;
    });
  }

  /** Answers one of Portal's own pages from a module that's on. */
  async call(name: string, method: string, ...args: unknown[]): Promise<unknown> {
    const module = this.#deps.modules.find((m) => m.name === name);
    const config = await this.#deps.runtime.config.get();
    if (!module || !config.modules?.[name]?.enabled) throw new Error(`${module?.title ?? name} is off`);
    const { settings, error } = this.#check(module, config);
    if (error) throw new Error(error);
    const run = module.methods?.(this.#actions(module, settings), config)[method];
    if (!run) throw new Error(`${module.title} has no ${method}`);
    return run(...args);
  }

  /** The prompt hints of enabled modules for one chat, joined by blank lines. */
  async prompt(config: AppConfig, chat: ModuleChat): Promise<string> {
    const hints: string[] = [];
    for (const module of this.#deps.modules) {
      if (!module.prompt || !config.modules?.[module.name]?.enabled) continue;
      const { settings, error } = this.#check(module, config);
      if (error) continue;
      const hint = await module.prompt(this.#actions(module, settings), chat);
      if (hint) hints.push(hint);
    }
    return hints.join("\n\n");
  }

  async webhook(name: string, path: string, request: Request): Promise<Response> {
    const handler = this.#running.get(name)?.webhooks.get(path);
    if (!handler) return new Response("Not found", { status: 404 });
    try {
      return await handler(request);
    } catch (error) {
      console.error(`modules: ${name}'s ${path} webhook failed:`, error);
      return new Response("Failed", { status: 500 });
    }
  }

  #context(module: NakoModule, settings: Record<string, unknown>, running: Running): ModuleContext {
    const failed = (what: string) => (error: unknown) => console.error(`modules: ${module.name} ${what} failed:`, error);
    const { runtime } = this.#deps;
    const bindings = new ChatBindings(runtime.store);
    const chatPlatform = module.name;
    return {
      ...this.#actions(module, settings),
      slackGoogle: chatPlatform === "slack" ? async (user, identity) => {
        const { accountId, token } = await bindings.workIdentity("slack", user);
        if (!accountId || token !== identity) return null;
        const revision = await workRevision(runtime.store, accountId, "google");
        return revision ? { accountId, revision } : null;
      } : undefined,
      slackWorkspace: chatPlatform === "slack" ? async (config, user, identity, channel) => {
        const binding = await bindings.workIdentity("slack", user);
        return identity === (binding?.token ?? "guest") && slackWorkspace(config, user, channel);
      } : undefined,
      binding: async user => {
        if (chatPlatform !== "slack" && chatPlatform !== "discord") return null;
        const binding = await bindings.workIdentity(chatPlatform, user);
        if (chatPlatform === "discord") {
          const config = await new ConfigStore(runtime.store).get();
          if (user !== config.modules?.discord?.settings?.my_account) {
            if (!workspaceEnabled(config.slack) || !(await runtime.access.get("discord-users")).includes(user)) return null;
            return teamDiscordToken(config, user, binding?.token);
          }
        }
        return binding?.token ?? null;
      },
      requestAdmission: chatPlatform === "slack" || chatPlatform === "discord" ? async (user, name) => {
        const config = await new ConfigStore(runtime.store).get();
        const saved = config.modules?.[chatPlatform];
        if (!workspaceEnabled(config.slack) || !saved?.enabled || saved.settings?.my_account === user ||
            (await runtime.access.get(`${chatPlatform}-users`)).includes(user) ||
            (chatPlatform === "slack" && (await runtime.access.get("slack-blocked")).includes(user))) return false;
        if (!await requestAdmission(runtime.store, chatPlatform, user, name)) return false;
        await this.#flushAdmissions(admissionKey(chatPlatform, user));
        return true;
      } : undefined,
      containsCode: text => bindings.containsCode(text),
      linkCode: async userId => chatPlatform === "slack" ? bindings.issue(chatPlatform, userId) : null,
      noDocSync: this.#deps.noDocSync,
      on: (event: ThreadEvent, handler) => {
        running.stops.push(this.#deps.runtime.onThread((signal: ThreadSignal) => {
          if (signal.event !== event || signal.accountId !== "default") return;
          void (async () => handler({ session: signal.session, to: signal.to, outcome: signal.outcome }))().catch(failed(event));
        }));
      },
      webhook: (path, handler) => void running.webhooks.set(path, handler),
      every: (ms, handler) => {
        let busy = false;
        const timer = setInterval(() => {
          if (busy) return;
          busy = true;
          void handler().catch(failed("timer")).finally(() => { busy = false; });
        }, ms);
        running.stops.push(() => clearInterval(timer));
      },
      connect: (platform, connector) => {
        running.connectors.set(platform, connector);
        if (connector.channelName) this.#deps.runtime.gatewayView.nameChannels(platform, (channel) => this.#connector(platform)?.channelName?.(channel) ?? Promise.resolve(null));
        running.stops.push(() => running.connectors.delete(platform));
        return { bot: (id) => this.#deps.runtime.gatewayView.knowBot(platform, id) };
      },
      inbound: (inbound, sink) => this.#deps.runtime.handleInbound(inbound, sink),
      transcribe: async wav => {
        const result = await this.#deps.portal("POST", "/dictation/transcribe", { wav: Buffer.from(wav).toString("base64") });
        return z.object({ transcript: z.string() }).parse(result).transcript;
      },
      threadStates: ids => new Map((ids.size ? runtime.activePortalTurns() : [])
        .filter(turn => ids.has(turn.session))
        .map(turn => [turn.session, turn.requests?.length ? "waiting" : "running"])),
      chats: {
        accept: async (inbound, sink, options) => {
          const turn = await runtime.acceptInbound(inbound, sink ?? (inbound.platform === "portal" ? runtime.portalSink?.(inbound.chatId) : undefined) ?? {});
          const { delivery, sessionId, id, timestamp } = turn.accepted;
          if (options?.steer && inbound.platform === "portal" && delivery === "queued" && sessionId) {
            await runtime.sendNow(sessionId, id, timestamp);
          }
          return turn;
        },
        record: (inbound) => this.#deps.runtime.recordInbound(inbound),
        find: (platform, chatId) => this.#deps.runtime.findChat(platform, chatId),
        ensure: (platform, chatId, options) => this.#deps.runtime.ensureChat(platform, chatId, options),
      },
      kv: {
        get: (key) => this.#deps.runtime.store.getKv(legacyKey(module, key)),
        set: (key, value) => this.#deps.runtime.store.setKv(legacyKey(module, key), value),
      },
      recentEvents: (channel, thread) => runtime.platformLog.query({
        platform: module.name, channel, thread, kinds: ["message", "edited", "deleted", "sent", "decision"], limit: 100,
      }),
      // Read when asked: the agent is wired in after the host is built.
      get judgeSlack() {
        const { facade } = runtime;
        return facade.judgeSlack?.bind(facade);
      },
      votes: {
        cast: (vote) => this.#deps.runtime.votes.cast(vote),
        retract: (...args) => this.#deps.runtime.votes.retract(...args),
        rememberSent: (...args) => this.#deps.runtime.votes.rememberSent(...args),
      },
      resumed: <T>() => {
        const id = `default:${module.name}`;
        const state = this.#handedOver[id];
        delete this.#handedOver[id];
        return (state ?? null) as T | null;
      },
    };
  }

  #connector(platform: string): ChatConnector | undefined {
    for (const running of this.#running.values()) {
      const connector = running.connectors.get(platform);
      if (connector) return connector;
    }
    return this.#retired.get(platform);
  }

  logSources() {
    const sources = Array.from(this.#connectors(), ([id, { title }]) => ({ id, label: title }));
    for (const module of this.#deps.modules) {
      if (module.logSource && this.#running.get(module.name)?.module) sources.push(module.logSource);
    }
    return sources.toSorted((a, b) => a.label.localeCompare(b.label));
  }

  /** The chat platforms modules connect right now. */
  platforms(): string[] {
    const names = new Set<string>();
    for (const running of this.#running.values()) for (const name of running.connectors.keys()) names.add(name);
    for (const name of this.#retired.keys()) names.add(name);
    return [...names];
  }

  /** Sends to a platform a module connects; what the connector returns comes back. */
  deliver(platform: string, to: ChatTarget, text: string, blocks?: Array<Record<string, unknown>>): Promise<unknown> {
    if (to.chatId?.startsWith("legacy-")) throw new Error("Cannot send to an imported chat");
    if (to.chatId === "me") return this.#dmMe(platform, text, blocks);
    const connector = this.#connector(platform);
    if (!connector) throw new Error(`${platform} isn't connected`);
    return connector.deliver(to, text, blocks);
  }

  async #dmMe(platform: string, text: string, blocks?: Array<Record<string, unknown>>) {
    const config = await this.#deps.runtime.config.get();
    const saved = config.modules?.[platform];
    const id = saved?.settings?.my_account;
    const connector = this.#connectors().get(platform)?.connector;
    if (!saved?.enabled || !connector?.directMessage || typeof id !== "string" || !id) throw new Error(`Set My account in ${platform} first`);
    const chatId = await connector.directMessage(id);
    return connector.deliver({ chatId }, text, blocks);
  }

  /** A channel's or thread's recent messages from a platform a module connects; null when it isn't connected or can't say. */
  history(platform: string, channel: string, thread: string | undefined, limit: number): Promise<unknown[]> | null {
    return this.#connector(platform)?.history?.(channel, thread, limit) ?? null;
  }

  verifyRequest(platform: string, destination: RequestDestination) {
    return this.#connector(platform)?.verifyRequest?.(destination);
  }

  /** Where a turn in a module's chat replies when no message started it (a resume, a finished process). */
  sink(platform: string, chatId: string, replyThread?: string | null, workspace?: RequestAudience["workspace"]): TurnSink | undefined {
    if (chatId.startsWith("legacy-")) return undefined;
    return this.#connector(platform)?.sink(chatId, replyThread, workspace);
  }

  /** Check disabled modules too, so disabling an integration cannot grant owner access to its chats. */
  async restricted(config: AppConfig, chat: ModuleChat): Promise<boolean> {
    for (const module of this.#deps.modules) {
      if (!module.restricted) continue;
      const { settings } = this.#check(module, config);
      if (await module.restricted(this.#actions(module, settings), chat)) return true;
    }
    return false;
  }

  #actions(module: NakoModule, settings: Record<string, unknown>): ModuleActions {
    const { runtime } = this.#deps;
    const secrets = new Set(fieldsOf(module).filter((f) => f.kind === "secret").map((f) => settings[f.key]));
    return {
      rootHome: runtime.rootHome,
      portalDir: this.#deps.portalDir ?? null,
      chatLiveness: chatLiveness(runtime.store),
      settings,
      store: prefixedStore(runtime.store, `${module.storePrefix ?? `module:${module.name}:`}default:`),
      secret: (name) => {
        if (!secrets.has(name)) throw new Error(`Module ${module.name} has no setting naming the secret ${name}`);
        return runtime.vault().get(name);
      },
      providerAuth: async () => this.#deps.providerAuth?.(await runtime.config.get()) ?? null,
      access: (list) => runtime.access.get(list),
      env: (name) => process.env[name] ?? loadEnv(runtime.rootHome)[name],
      currentThread: async session => {
        const row = await runtime.store.liveSession(session);
        return row?.source === "portal" && row.account_id === "default" && row.user_id !== "member" ? row.id : null;
      },
      isThread: async (session) => {
        const row = await runtime.store.getSession(session);
        if (row?.source !== "portal" || row.account_id !== "default" || row.user_id === "member" || !row.chat_id) return false;
        return assertTrustedOrigin(runtime.store, session).then(() => true, () => false);
      },
      failedToStart: (session, key, includeThreadStart) => this.#failedToStart(module.name, session, key, includeThreadStart),
      sendToThread: (session, text, key, options) => this.#send(module.name, session, text, key, options),
      cancelDelivery: async key => {
        const id = deliveryId(module.name, key);
        await runtime.store.deleteKv(OUTBOX + id);
        await this.#sending.get(id);
      },
      startThread: (thread) => this.#startThread(module.name, thread),
      judge: (ask) => this.#deps.judge(ask),
      config: () => module.name === "slack" || module.name === "discord" ? new ConfigStore(runtime.store).get() : runtime.config.get(),
      notify: (text) => this.#deps.notify(text),
      post: async (target, text) => {
        const [platform, ...rest] = target.split(":");
        if (platform === "portal") return this.#deps.post(target, text);
        await this.deliver(platform!, { chatId: rest.join(":") || null }, text);
      },
      log: async ({ channelName, ...event }) => {
        const { messageId, platform, channel } = event;
        if (messageId && (event.kind === "message" || event.kind === "sent")) {
          const known = await runtime.platformLog.message(platform, channel, messageId);
          if (known.some((row) => row.message_id === messageId && row.kind === event.kind)) return;
        }
        if (channelName) await runtime.store.setKv(channelNameKey(platform, channel), channelName);
        await runtime.platformLog.record(event);
      },
    };
  }

  #now() {
    return this.#deps.now?.() ?? Date.now();
  }

  async #notify(text: string) {
    await this.#deps.notify(text).catch((error: unknown) => console.error("modules: couldn't post to the inbox:", error));
  }

  async #failedToStart(module: string, session: string, key: string, includeThreadStart: boolean) {
    const { runtime } = this.#deps;
    if (runtime.turns().some(turn => turn.session === session)) return false;
    const [turn] = await runtime.store.listTraces({ sessionId: session, limit: 1 });
    // The first provider event sets the route, even for a tool call with no token usage.
    if (turn?.started_by !== "message" || turn.outcome !== "failure" || turn.status !== "error" || turn.rounds !== 1 || turn.provider !== null) return false;
    // Plain assistant posts (including notices from before the upgrade) aren't turn results.
    const [result, prompt] = await runtime.store.db.selectFrom("messages").select(["role", "finish_reason", "content", "timestamp", "sender_type", "sender_id"])
      .where("session_id", "=", session).where(eb => eb.or([eb("role", "!=", "assistant"), eb("finish_reason", "is not", null)]))
      .orderBy("id", "desc").limit(2).execute();
    if (result?.role !== "assistant" || result.finish_reason !== "failure" || prompt?.role !== "user" || prompt.timestamp < turn.started_at) return false;
    if (prompt.sender_type !== "user" || prompt.sender_id !== "owner") return false;
    return this.#matchesDelivery(module, session, key, includeThreadStart, prompt.content ?? "");
  }

  async #matchesDelivery(module: string, session: string, key: string, includeThreadStart: boolean, content: string) {
    const marker = /\n\n\(([^:\n]+):([0-9a-f]{24})\)$/.exec(content);
    if (marker?.[1] !== markerName(module)) return false;
    if (marker[2] === deliveryId(module, key)) return true;
    // A replacement thread got its first prompt via startThread, not sendToThread.
    if (!includeThreadStart) return false;
    const saved = await this.#deps.runtime.store.getKv(THREAD + marker[2]);
    return saved !== null && JSON.parse(saved).session === session;
  }

  async #send(module: string, session: string, text: string, key: string, { giveUpAfterMs = GIVE_UP_MS, notifyOnly }: Parameters<ModuleActions["sendToThread"]>[3] = {}) {
    const { store } = this.#deps.runtime;
    const id = deliveryId(module, key);
    if (await store.getKv(SENT + id) || await store.getKv(OUTBOX + id)) return;
    const marker = `${markerName(module)}:${id}`;
    const entry: OutboxEntry = { module, session, text: `${text}\n\n(${marker})`, marker, since: this.#now(), giveUpAfterMs, notifyOnly };
    await store.setKv(OUTBOX + id, JSON.stringify(entry));
    await this.#deliver(id);
  }

  async flushReplies(id?: string) {
    if (this.#active) await flushReplies(this.#deps.runtime, platform => this.#connectors().get(platform)?.connector, id);
  }

  async resolveSlackRecipient(name: string) {
    return this.#running.get("slack")?.connectors.get("slack")?.resolveRecipient?.(name);
  }

  async sendTeamDM(platform: "slack" | "discord", user: string, text: string, id: string, verify: () => Promise<boolean>, ownerRelay = false, jpeg?: Buffer<ArrayBuffer>) {
    const connector = this.#running.get(platform)?.connectors.get(platform);
    const config = await new ConfigStore(this.#deps.runtime.store).get();
    const module = config.modules?.[platform];
    if (!connector?.sendDirectText || !module?.enabled || !workspaceEnabled(config.slack) ||
        ownerRelay !== (user === module.settings?.my_account) || ((ownerRelay || jpeg) && platform !== "slack")) throw new Error("Chat unavailable");
    return connector.sendDirectText(user, text, id, verify, ownerRelay, jpeg);
  }

  async #flushAdmissions(key?: string) {
    const { store } = this.#deps.runtime;
    const config = await new ConfigStore(store).get();
    if (!workspaceEnabled(config.slack)) return;
    await flushAdmissions(store, {
      notify: text => this.#deps.notify(text),
      send: async (...args) => { await this.sendTeamDM(...args); },
    }, this.#now(), key);
  }

  /** Sends every message still waiting. */
  async flush(): Promise<void> {
    const { store } = this.#deps.runtime;
    await this.flushReplies();
    await this.#flushAdmissions();
    for (const row of await store.kvWithPrefix(OUTBOX)) await this.#deliver(row.key.slice(OUTBOX.length));
    for (const row of await store.kvWithPrefix(SENT)) if (this.#now() - Number(row.value) > SENT_KEPT_MS) await store.deleteKv(row.key);
  }

  #deliver(id: string): Promise<void> {
    const sending = this.#sending.get(id);
    if (sending) return sending;
    const run = this.#deliverOnce(id)
      .catch((error: unknown) => console.error("modules: couldn't deliver a message:", error))
      .finally(() => this.#sending.delete(id));
    this.#sending.set(id, run);
    return run;
  }

  async #deliverOnce(id: string) {
    const { store } = this.#deps.runtime;
    const raw = await store.getKv(OUTBOX + id);
    if (!raw) return;
    const entry = StoredEntry.parse(JSON.parse(raw));
    // Older review notices could contain a teammate's message and wake an owner turn.
    if (entry.module === "review" && entry.marker !== `review-owner:${id}`) {
      await store.deleteKv(OUTBOX + id);
      await this.#notify("Skipped an unverified review update. Check the review in GitHub.");
      return;
    }
    try {
      const live = await store.liveSession(entry.session);
      // Never redirect an old queue to a member, or a named queue to the owner's inbox.
      if (live && (live.account_id !== "default" || live.user_id === "member" || live.source !== "portal")) return;
      if (!live) throw new Error("that thread doesn't exist");
      await assertTrustedOrigin(store, live.id, entry.module === "review" && entry.notifyOnly ? "review-notice" : "work");
      if (!(await this.#chatHas(live, entry.marker))) {
        if (entry.notifyOnly) await this.#deps.post(`portal:${live.id}`, entry.text, { displayOnly: entry.module === "review" });
        else await this.#deps.portal("POST", `/sessions/${encodeURIComponent(live.id)}/messages`, { text: entry.text });
      }
    } catch (error) {
      if (entry.profile !== undefined && entry.profile !== "default") return;
      if (this.#now() - entry.since < entry.giveUpAfterMs) return;
      await this.#deps.notify(`Thread ${entry.session} can't take messages (${message(error)}), so here is its message:\n\n${entry.text}`);
    }
    await store.setKv(SENT + id, String(this.#now()));
    await store.deleteKv(OUTBOX + id);
  }

  /** Whether any thread of this chat, live or handed off, holds the marker. */
  async #chatHas(session: { id: string; source: string; chat_id: string | null }, marker: string): Promise<boolean> {
    const row = await this.#deps.runtime.store.db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id").select("messages.id")
      .where("sessions.account_id", "=", "default")
      .where((eb) => eb.or([eb("sessions.user_id", "is", null), eb("sessions.user_id", "!=", "member")]))
      .where((eb) => eb.or([
        eb("sessions.id", "=", session.id),
        eb.and([eb("sessions.source", "=", session.source), eb("sessions.chat_id", "=", session.chat_id ?? session.id)]),
      ]))
      .where("messages.content", "like", `%(${marker})%`).executeTakeFirst();
    return Boolean(row);
  }

  #startThread(module: string, thread: Parameters<ModuleActions["startThread"]>[0]): Promise<string> {
    const id = deliveryId(module, thread.key);
    const run = this.#starting.get(id) ?? this.#startOnce(id, module, thread).finally(() => this.#starting.delete(id));
    this.#starting.set(id, run);
    return run;
  }

  async #startOnce(id: string, module: string, thread: Parameters<ModuleActions["startThread"]>[0]): Promise<string> {
    const { store } = this.#deps.runtime;
    const raw = await store.getKv(THREAD + id);
    const saved = raw ? (JSON.parse(raw) as { at: number; session?: string }) : null;
    if (saved?.session) return saved.session;
    const marker = `${markerName(module)}:${id}`;
    let session: string | undefined;
    if (saved) {
      // An earlier start whose answer was lost may have made it.
      session = (await store.db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id").select("sessions.id")
        .where("sessions.account_id", "=", "default")
        .where((eb) => eb.or([eb("sessions.user_id", "is", null), eb("sessions.user_id", "!=", "member")]))
        .where("sessions.source", "=", "portal").where("sessions.started_at", ">=", saved.at / 1000 - 60)
        .where(eb => eb.or([eb("messages.content", "like", `%(${marker})%`), eb("messages.content", "like", `%(${module}:${id})%`)])).orderBy("sessions.started_at").executeTakeFirst())?.id;
    } else {
      await store.setKv(THREAD + id, JSON.stringify({ at: this.#now() }));
    }
    if (!session) {
      const made = await this.#deps.portal("POST", "/sessions", {
        text: `${thread.text}\n\n(${marker})`, title: thread.title, preset: thread.preset, archived: thread.archived ?? false, yolo: true,
      }) as { session?: string };
      if (!made.session) throw new Error("Portal returned no session id");
      session = made.session;
    }
    await store.setKv(THREAD + id, JSON.stringify({ at: saved?.at ?? this.#now(), session }));
    return session;
  }
}
