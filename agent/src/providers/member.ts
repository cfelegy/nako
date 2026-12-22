import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ModelContext } from "../agent/agent-context.ts";
import type { SessionStore } from "../db/sessions.ts";
import { BadRequestError } from "../errors.ts";
import { SecretsVault } from "../vault/vault.ts";
import { accountSettings, removeMemberAccount as removeLogin } from "./accounts.ts";
import { AuthLoader, writePrivateJson } from "./auth.ts";
import { type CustomProvider, CustomProviderSchema, providerSecret } from "./custom.ts";
import { memberAgyAccount, removeMemberAgy } from "./member-agy.ts";
import { PROVIDER_META } from "./metadata.ts";
import type { FetchLike } from "./http.ts";
import { PROVIDERS, ProviderRegistry } from "./registry.ts";

export function memberHome(rootHome: string, accountId: string): string {
  if (typeof accountId !== "string" || accountId === "default" || !/^[A-Za-z0-9_-]+$/.test(accountId)) {
    throw new Error("Invalid member account");
  }
  return join(rootHome, "member-providers", createHash("sha256").update(accountId).digest("hex"));
}

export async function activeMemberHome(rootHome: string, store: Pick<SessionStore, "getKv">, accountId: string): Promise<string> {
  const root = memberHome(rootHome, accountId);
  const generation = await store.getKv(`portal:credential-generation:${accountId}`);
  return join(root, generation === null ? "initial" : z.uuidv4().parse(generation));
}

export function removeMemberAccount(home: string, slug: string, id: string) {
  if (slug === "antigravity") return removeMemberAgy(home, id);
  removeLogin(home, slug, id);
}

function withVault<T>(home: string, work: (vault: SecretsVault) => T): T {
  const vault = new SecretsVault(home);
  try { return work(vault); } finally { vault.close(); }
}

function keyName(slug: string) {
  const meta = PROVIDER_META[slug];
  if (meta?.kind !== "key" || !PROVIDERS.some(p => p.id === slug)) throw new BadRequestError("Unknown API provider");
  return meta.envVar;
}

export function setMemberKey(home: string, slug: string, value: string) {
  const name = keyName(slug);
  const key = value.trim();
  if (!/^[\x21-\x7e]{1,8192}$/.test(key)) throw new BadRequestError("Check the API key");
  withVault(home, vault => vault.put(name, key));
}

const customFile = (home: string) => join(home, "providers.json");
function customProviders(home: string) {
  const path = customFile(home);
  return existsSync(path) ? CustomProviderSchema.array().parse(JSON.parse(readFileSync(path, "utf8"))) : [];
}

export function saveMemberCustom(home: string, old?: CustomProvider, next?: CustomProvider, apiKey?: string) {
  const providers = customProviders(home).filter(p => p.slug !== old?.slug);
  if (next) providers.push(next);
  if (providers.length > 32) throw new BadRequestError("Remove a custom provider before adding another");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (next && apiKey) withVault(home, vault => vault.put(providerSecret(next), apiKey));
  try {
    writePrivateJson(customFile(home), providers);
  } catch (error) {
    if (next && apiKey) withVault(home, vault => vault.remove(providerSecret(next)));
    throw error;
  }
  if (old?.key_id && old.key_id !== next?.key_id) withVault(home, vault => vault.remove(providerSecret(old)));
}

export function removeMemberKey(home: string, slug: string) {
  const custom = customProviders(home).find(p => p.slug === slug);
  if (custom) return saveMemberCustom(home, custom);
  const name = keyName(slug);
  withVault(home, vault => vault.remove(name));
}

export function memberProviders(home: string, ctx: ModelContext = memberContext(home)) {
  const builtins = PROVIDERS.map(({ id, label }) => {
    const meta = PROVIDER_META[id]!;
    const row = { slug: id, label, description: meta.description, signup_url: meta.signupUrl };
    if (meta.kind === "key") {
      return Object.assign(row, { kind: "key", env_var: meta.envVar, accounts: undefined, connected: !!ctx.auth.peek(id) });
    }
    if (id === "antigravity") {
      const account = memberAgyAccount(home);
      return Object.assign(row, { kind: "signin", login: "paste", accounts: account ? [account] : [], connected: !!ctx.auth.peek(id) });
    }
    const { login, accounts = [] } = accountSettings(home, id);
    return Object.assign(row, { kind: "signin", login, connected: accounts.some(account => account.signed_in),
      accounts: accounts.map(account => Object.assign(account, { removable: true })) });
  });
  const custom = (ctx.config.custom_providers ?? []).map(p => ({
    slug: p.slug, label: p.label, base_url: p.base_url, models: p.models, icon: p.icon,
    kind: "custom", connected: true, has_key: !!ctx.registry.customKey(p), accounts: undefined,
  }));
  return [...builtins, ...custom];
}

// Invalidate cached clients and in-flight picks even for multiple writes within one clock tick.
function snapshot(home: string) {
  const custom = customProviders(home);
  const values = existsSync(join(home, "agent-secrets", "vault.db")) ? withVault(home, vault => vault.allValues()) : [];
  const revision = createHash("sha256").update(JSON.stringify([custom, values, memberAgyAccount(home)?.email])).digest("hex");
  return { revision, custom, values };
}

export function memberContext(home: string, fetchImpl?: FetchLike, previous?: MemberContext): MemberContext {
  const { revision, custom, values } = snapshot(home);
  if (previous?.auth.rootHome === home && previous.revision === revision) return previous;
  const keys = new Map(values.map(({ name, value }) => [name, value]));
  const direct: FetchLike = (input, init) => {
    const options: BunFetchRequestInit = { ...init, proxy: false, redirect: "error" };
    return (fetchImpl ?? fetch)(input, options);
  };
  const config = { custom_providers: custom };
  const auth = new AuthLoader({ rootHome: home, member: true, config, env: {}, fetch: direct,
    memberKey: name => keys.get(name) });
  const registry = new ProviderRegistry({ auth, config, fetch: direct, secret: name => keys.get(name) ?? null });
  return { auth, registry, config, fetch: direct, revision, current: () => snapshot(home).revision === revision };
}

export type MemberContext = ModelContext & { fetch: FetchLike; revision: string; current: () => boolean };
