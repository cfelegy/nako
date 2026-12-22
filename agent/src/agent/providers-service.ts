/** Provider status, API key management, plan usage reporting, and reset redemption. */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PROVIDER_META } from "../providers/metadata.ts";
import { accountSettings, claudeInfo } from "../providers/accounts.ts";
import type { UsageWindow } from "../providers/claude-pool.ts";
import { claudeResetLogin } from "../providers/claude-resets.ts";
import { type CustomProvider, prepareCustomProvider, customSlug, providerSecret } from "../providers/custom.ts";
import type { MemberContext } from "../providers/member.ts";
import { canonicalProviderId } from "../providers/registry.ts";
import { agyAccount } from "../providers/signin.ts";
import { agyUsage, codexResetAccount, codexUsage, elevenLabsUsage, memberAgyUsage, openRouterUsage, redeemCodexReset } from "../providers/usage.ts";
import type { ModelCatalog } from "./model-catalog.ts";
import type { CoreRuntime } from "./runtime.ts";
import type { AgentContext, AgentFacadeOptions, ContextAccess } from "./agent-context.ts";

/** ElevenLabs reads replies aloud; its key lives in the vault, where the portal's voice reads it. */
const ELEVENLABS = {
  slug: "elevenlabs",
  label: "ElevenLabs",
  description: "ElevenLabs text to speech, for reading replies aloud",
  kind: "key" as const,
  command: "",
  env_var: "ELEVENLABS_API_KEY",
  env_vars: ["ELEVENLABS_API_KEY"],
  signup_url: "https://elevenlabs.io/app/settings/api-keys",
};

function updateDotEnv(envPath: string, key: string, value: string | null): void {
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}=`);
  const kept = existing.filter((line) => !matcher.test(line));
  if (value !== null) {
    const safe = /[\s#"'\\]/.test(value) ? JSON.stringify(value) : value;
    kept.push(`${key}=${safe}`);
  }
  const text = `${kept.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`;
  const tmp = `${envPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, envPath);
}

/** "claude-fable-5-2" or "Fable" -> "Fable". */
function modelName(scope: string) {
  const name = scope.replace(/^claude-/i, "").replace(/[-\s]*\d.*$/, "");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

type UsageAccount = { label: string; windows: UsageWindow[]; note: string | null };

export class ProvidersService {
  readonly #runtime: CoreRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #access: ContextAccess;
  readonly #pendingResets = new Set<string>();

  constructor(runtime: CoreRuntime, options: AgentFacadeOptions, access: ContextAccess, private readonly catalog: ModelCatalog) {
    this.#runtime = runtime;
    this.#options = options;
    this.#access = access;
  }

  /** List configured sections without probing them, read one section, or serve the full page to older clients. */
  async usage(ctx: AgentContext | MemberContext, requested?: string) {
    const isOwner = "claudeResets" in ctx;
    const owner = isOwner ? ctx : undefined;
    const fetchImpl = isOwner ? this.#options.fetch ?? fetch : ctx.fetch;
    const baseUrls = owner && this.#options.baseUrls;
    const sections: { provider: string; label: string; load: () => Promise<UsageAccount[]> }[] = [];
    const claude = ctx.auth.claudeCredentials();
    if (claude.length) sections.push({
      provider: "claude-subscription", label: "Claude subscription",
      load: () => Promise.all(claude.map(async credential => {
        // A model-scoped cap (Fable's own week) is shown under the account's own limits, never as one of them.
        const all = await ctx.registry.claude.pool.windows(credential);
        const windows = [...all.filter(window => !window.scope), ...all.filter(window => window.scope)]
          .map(({ label, used_percent, resets_at, scope }) => Object.assign({ label, used_percent, resets_at }, scope && { scope: modelName(scope) }));
        const dir = dirname(credential.source);
        const label = credential.source.startsWith("env:") ? "Claude" : claudeInfo(dir, basename(dir)).account.label;
        const login = owner && claudeResetLogin(credential, owner.config, owner.env);
        const resets = owner && login ? await owner.claudeResets.availability(login) : undefined;
        return Object.assign({ label, windows, note: windows.length ? null : "Usage could not be read from Claude Code" }, resets && { resets });
      })),
    });
    if (ctx.auth.peek("openai-codex")) sections.push({
      provider: "openai-codex", label: "ChatGPT (Codex)",
      load: async () => {
        const credential = await ctx.auth.resolve("openai-codex");
        const account = await codexUsage(credential, fetchImpl, baseUrls?.["openai-codex"]);
        const { windows, credits } = account;
        return [{ label: "", ...(owner ? account : { windows, credits }), note: windows.length || credits ? null : "Usage could not be read from ChatGPT" }];
      },
    });
    const agy = ctx.auth.peek("antigravity");
    if (agy?.kind === "cli") sections.push({
      provider: "antigravity", label: "Antigravity",
      load: async () => [await (owner ? agyUsage(agy.command) : memberAgyUsage(ctx.auth.rootHome, agy.command))],
    });
    const routerKey = ctx.auth.peek("openrouter");
    if (routerKey) sections.push({
      provider: "openrouter", label: "OpenRouter", load: async () => [await openRouterUsage(routerKey, fetchImpl, baseUrls?.openrouter)],
    });
    const voiceKey = owner && this.#runtime.vault().get(ELEVENLABS.env_var);
    if (voiceKey) sections.push({
      provider: "elevenlabs", label: "ElevenLabs", load: async () => [await elevenLabsUsage(voiceKey, fetchImpl, baseUrls?.elevenlabs)],
    });
    if (requested === "list") return sections.map(({ provider, label }) => ({ provider, label, accounts: [] }));
    const selected = requested ? sections.filter(section => section.provider === requested) : sections;
    return Promise.all(selected.map(async ({ provider, label, load }) => {
      const accounts = await load().catch(() => [{ label: "", windows: [], note: `Usage could not be read from ${label}` }]);
      return { provider, label, accounts };
    }));
  }

  async useReset(provider: string, account: string, force: boolean, grant: string) {
    const key = JSON.stringify([provider, account]);
    if (this.#pendingResets.has(key)) throw new Error("A reset request is already in progress for this account");
    this.#pendingResets.add(key);
    try {
      const ctx = await this.#access.getContext();
      if (provider === "openai-codex") {
        const credential = await ctx.auth.resolve(provider);
        if (credential.kind !== "oauth" || codexResetAccount(credential) !== account || grant) throw new Error("Refresh usage and select the current ChatGPT account");
        return await redeemCodexReset(credential, this.#options.fetch ?? fetch, this.#options.baseUrls?.[provider], force);
      }
      if (provider !== "claude-subscription") throw new Error("This provider does not support usage resets");
      const accounts = ctx.auth.claudeCredentials().map(c => ({ source: c.source, login: claudeResetLogin(c, ctx.config, ctx.env) }));
      const selected = accounts.find(({ login }) => login?.key === account);
      if (!selected?.login) throw new Error("Refresh usage and select a linked Claude account");
      const result = await ctx.claudeResets.redeem(selected.login, grant);
      ctx.registry.claude.pool.invalidateAccount(selected.source);
      return result;
    } finally {
      this.#pendingResets.delete(key);
    }
  }

  async providers(): Promise<unknown[]> {
    const ctx = await this.#access.getContext();
    const voice = this.#runtime.vault().about(ELEVENLABS.env_var) !== null;
    const agy = ctx.auth.peek("antigravity");
    const account = agy?.kind === "cli" ? await agyAccount(agy.command) : null;
    return [
      ...ctx.registry.status().map((s) => {
        const meta = PROVIDER_META[s.id];
        return Object.assign({
          slug: s.id,
          label: s.label,
          description: meta?.description ?? s.label,
          kind: meta?.kind ?? "key",
          command: meta?.command ?? "",
          connected: s.id === "antigravity" ? account !== null : s.configured,
          ...(s.id === "antigravity" && account ? { accounts: [account] } : {}),
          source: s.source ?? "",
          env_var: meta?.envVar ?? "",
          env_vars: meta?.envVars ?? [],
          signup_url: meta?.signupUrl ?? "",
        }, accountSettings(this.#runtime.rootHome, s.id));
      }),
      ...(ctx.config.custom_providers ?? []).map(p => ({
        slug: p.slug, label: p.label, base_url: p.base_url, models: p.models, icon: p.icon,
        kind: "custom", connected: true, has_key: Boolean(ctx.registry.customKey(p)),
      })),
      { ...ELEVENLABS, connected: voice, source: voice ? ELEVENLABS.env_var : "" },
    ];
  }

  async setCustomProvider(body: unknown) {
    const ctx = await this.#access.getContext();
    const { next, old, api_key } = prepareCustomProvider(body, ctx.registry);
    const key = api_key ?? ctx.registry.customKey(next);
    await this.catalog.discover(ctx, next, key);
    const vault = this.#runtime.vault();
    if (api_key) vault.put(providerSecret(next), api_key, { note: `API key for ${next.label}`, origin: "you" });
    try {
      await this.#runtime.config.update(draft => {
        const providers = draft.custom_providers ??= [];
        const index = providers.findIndex(p => p.slug === next.slug);
        if (JSON.stringify(providers[index]) !== JSON.stringify(old)) throw new Error("Provider changed. Reload and try again.");
        if (index < 0) providers.push(next);
        else providers[index] = next;
      });
    } catch (error) {
      if (api_key) vault.remove(providerSecret(next));
      throw error;
    }
    if (old?.key_id && old.key_id !== next.key_id) vault.remove(providerSecret(old));
    this.#runtime.emit("providers_changed");
  }

  async setProviderKey(slug: string, value: string): Promise<void> {
    if (slug === ELEVENLABS.slug) {
      if (!value.trim()) throw new Error("API key cannot be empty");
      this.#runtime.vault().put(ELEVENLABS.env_var, value.trim(), { note: "ElevenLabs key for reading replies aloud", origin: "you" });
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.kind !== "key" || !meta.envVar) {
      throw new Error(`Provider "${slug}" does not take an API key`);
    }
    if (!value.trim()) throw new Error("API key cannot be empty");
    updateDotEnv(join(this.#runtime.rootHome, ".env"), meta.envVar, value.trim());
    this.#access.reloadAuth();
    this.#runtime.emit("providers_changed");
  }

  async removeProviderKey(slug: string): Promise<void> {
    if (customSlug.test(slug)) {
      let removed: CustomProvider | undefined;
      await this.#runtime.config.update(draft => {
        removed = draft.custom_providers?.find(p => p.slug === slug);
        if (!removed) throw new Error("Provider not found");
        draft.custom_providers = draft.custom_providers?.filter(p => p.slug !== slug);
        if (draft.model?.provider === slug) {
          delete draft.model.provider;
          delete draft.model.default;
        }
      });
      if (removed?.key_id) this.#runtime.vault().remove(providerSecret(removed));
      this.#runtime.emit("providers_changed");
      return;
    }
    if (slug === ELEVENLABS.slug) {
      this.#runtime.vault().remove(ELEVENLABS.env_var);
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.envVars.length === 0) {
      throw new Error(`Provider "${slug}" does not store an API key`);
    }
    const envPath = join(this.#runtime.rootHome, ".env");
    for (const envVar of meta.envVars) updateDotEnv(envPath, envVar, null);
    this.#access.reloadAuth();
    this.#runtime.emit("providers_changed");
  }
}
