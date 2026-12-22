import { createHash, randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import { workAccounts, workScope } from "./work.ts";
import { ConfigStore } from "./config.ts";
import type { SessionStore } from "./sessions.ts";

const KEY = "portal:chat-bindings";
const MINUTE = 60_000;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const identity = z.object({ platform: z.enum(["slack", "discord"]), user_id: z.string() });
const jsonText = z.string().transform((raw, ctx): unknown => {
  try { return JSON.parse(raw); }
  catch {
    ctx.addIssue({ code: "custom", message: "Invalid chat binding state" });
    return z.NEVER;
  }
});
const stateSchema = jsonText.pipe(z.object({
  revision: z.int(),
  links: identity.extend({ account_id: z.string(), token: z.string().regex(/^[0-9a-f]{32}$/) }).array(),
  former: identity.extend({ account_id: z.string() }).array().default([]),
  codes: identity.extend({ hash: z.string(), issued: z.number() }).array(),
  redacted: z.array(z.string()).default([]),
  failures: z.object({ account_id: z.string(), at: z.number() }).array(),
}));
type State = z.infer<typeof stateSchema>;
type Platform = z.infer<typeof identity>["platform"];

function validUser(platform: Platform, user: string) {
  return platform === "slack" ? /^[UW][A-Z0-9]+$/.test(user) && user !== "USLACKBOT" : platform === "discord" && /^\d{1,20}$/.test(user);
}

function decode(raw: string | null): State {
  return raw === null ? { revision: 0, links: [], former: [], codes: [], redacted: [], failures: [] } : stateSchema.parse(raw);
}

function codeGroup() {
  return Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

function digest(code: string) {
  return createHash("sha256").update(code.trim().toUpperCase().replace("-", "")).digest("hex");
}

/** Shared by Portal and the gateway. Human verification and platform admission happen at the transport. */
export class ChatBindings {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  async #member(accountId: string) {
    if (!accountId || accountId === "default") return false;
    const role = await this.#store.getKv(`portal:role:${accountId}`);
    return role === "user" || role === "admin";
  }

  async #eligible(platform: Platform, userId: string) {
    if (typeof userId !== "string" || !validUser(platform, userId)) return false;
    const module = (await new ConfigStore(this.#store).get()).modules?.[platform];
    return module?.enabled === true && module.settings?.my_account !== userId;
  }

  // Compare and swap the entire directory in one statement. A competing writer on either
  // backend forces a fresh eligibility check, without holding a SQLite lock across awaits.
  async #edit<T>(apply: (state: State, now: number) => T | Promise<T>): Promise<T> {
    for (;;) {
      const raw = await this.#store.getKv(KEY);
      const state = decode(raw);
      const now = Date.now();
      // Keep recent digests without identities so pasted codes stay out of history even after redemption.
      state.redacted = [...new Set([...state.redacted, ...state.codes.map(c => c.hash)])].slice(-2048);
      state.codes = state.codes.filter(c => now - c.issued < 10 * MINUTE);
      state.failures = state.failures.filter(f => now - f.at < MINUTE);
      const result = await apply(state, now);
      // Even an empty clear on revocation must fence off writers that saw the old role.
      if (result !== undefined && JSON.stringify(state) === raw) return result;
      state.revision++;
      const value = JSON.stringify(state);
      const db = this.#store.db;
      const write = raw === null
        ? db.insertInto("kv").values({ key: KEY, value }).onConflict(oc => oc.column("key").doNothing()).returning("key")
        : db.updateTable("kv").set({ value }).where("key", "=", KEY).where("value", "=", raw).returning("key");
      if (await write.executeTakeFirst()) return result;
    }
  }

  /** A word pair isn't a credential unless we actually issued it. */
  async containsCode(message: unknown): Promise<boolean> {
    // Scan original fields: JSON escaping would turn a newline before a code into a literal n.
    const fields = [message];
    const candidates: string[] = [];
    while (fields.length) {
      const value = fields.pop();
      if (typeof value === "string") {
        if (/Nako link code:/i.test(value)) return true;
        for (const match of value.matchAll(/\b[A-HJKMNP-Z2-9]{5}-?[A-HJKMNP-Z2-9]{5}\b/gi)) candidates.push(match[0]);
      } else if (value && typeof value === "object") {
        for (const field of Object.values(value)) fields.push(field);
      }
    }
    if (!candidates.length) return false;
    const { codes, redacted } = decode(await this.#store.getKv(KEY));
    const hashes = new Set([...redacted, ...codes.map(c => c.hash)]);
    return candidates.some(candidate => hashes.has(digest(candidate)));
  }

  async issue(platform: Platform, userId: string): Promise<string | null> {
    return this.#edit(async (state, now) => {
      if (!await this.#eligible(platform, userId)) return null;
      const matches = (row: z.infer<typeof identity>) => row.platform === platform && row.user_id === userId;
      if (state.links.some(matches) || state.codes.some(c => matches(c) && now - c.issued < MINUTE)) return null;
      const code = `${codeGroup()}-${codeGroup()}`;
      const hash = digest(code);
      if (state.codes.some(c => c.hash === hash)) return null;
      state.codes = state.codes.filter(c => !matches(c));
      if (state.codes.length >= 256) return null;
      state.codes.push({ platform, user_id: userId, hash, issued: now });
      return code;
    });
  }

  async #consistent(accountId: string, platform: Platform, userId: string) {
    const { slack } = await new ConfigStore(this.#store).get();
    const key = platform === "slack" ? "slack_id" : "discord_id";
    const assigned = slack?.people?.find(p => p[key] === userId)?.portal_account;
    const linked = slack?.people?.find(p => p.portal_account === accountId)?.[key];
    return !((assigned && assigned !== accountId) || (linked && linked !== userId));
  }

  async #bind(state: State, accountId: string, platform: Platform, userId: string) {
    if (!await this.#eligible(platform, userId) || !await this.#consistent(accountId, platform, userId)) return false;
    if (state.links.some(l => l.platform === platform && (l.account_id === accountId || l.user_id === userId))) return false;
    state.codes = state.codes.filter(c => c.platform !== platform || c.user_id !== userId);
    state.links.push({ account_id: accountId, platform, user_id: userId, token: randomBytes(16).toString("hex") });
    return true;
  }

  async claim(accountId: string, code: string, platform?: Platform): Promise<boolean> {
    const hash = digest(code);
    return this.#edit(async (state, now) => {
      if (!await this.#member(accountId) || state.failures.filter(f => f.account_id === accountId).length >= 5) return false;
      const entry = state.codes.find(c => c.hash === hash);
      if (entry && (!platform || entry.platform === platform) && await this.#bind(state, accountId, entry.platform, entry.user_id)) return true;
      state.failures.push({ account_id: accountId, at: now });
      return false;
    });
  }

  async assign(accountId: string, platform: Platform, userId: string): Promise<boolean> {
    return this.#edit(async state => await this.#member(accountId) && this.#bind(state, accountId, platform, userId));
  }

  // Keep a reference, never credentials. Unlinking a chat must not restore a shared service login.
  #forget(state: State, index: number) {
    const { platform, user_id, account_id } = state.links.splice(index, 1)[0]!;
    if (!state.former.some(row => row.platform === platform && row.user_id === user_id && row.account_id === account_id)) {
      state.former.push({ platform, user_id, account_id });
    }
  }

  async unlink(accountId: string, platform: Platform, userId: string): Promise<boolean> {
    return this.#edit(state => {
      const index = state.links.findIndex(l => l.account_id === accountId && l.platform === platform && l.user_id === userId);
      if (index < 0) return false;
      this.#forget(state, index);
      return true;
    });
  }

  async clear(accountId: string): Promise<void> {
    await this.#edit(state => {
      for (let i = state.links.length - 1; i >= 0; i--) if (state.links[i]!.account_id === accountId) this.#forget(state, i);
      state.failures = state.failures.filter(f => f.account_id !== accountId);
    });
  }

  // Only participants in actual conversations, not everyone in the platform event cache.
  async directory(admissions: { platform: Platform; user: string; name: string }[]) {
    const config = await new ConfigStore(this.#store).get();
    const contacts = new Map<string, { platform: Platform; user_id: string; name: string }>();
    function remember(platform: string, user: string | null, label: string | null) {
      if ((platform !== "slack" && platform !== "discord") || !user || user === config.modules?.[platform]?.settings?.my_account) return;
      if (!validUser(platform, user)) return;
      const key = `${platform}:${user}`;
      const name = label?.trim().slice(0, 100) || contacts.get(key)?.name || user;
      contacts.set(key, { platform, user_id: user, name });
    }
    for (const { platform, user, name } of admissions) remember(platform, user, name);
    const senders = await this.#store.db.selectFrom("sessions as s").innerJoin("messages as m", "m.session_id", "s.id")
      .select(["s.source", "s.user_id", "s.display_name", "s.chat_type", "m.sender_id", "s.started_at"]).distinct()
      .where("s.source", "in", ["slack", "discord"]).where("m.role", "=", "user")
      .where(eb => eb.or([eb("m.sender_type", "=", "user"), eb.and([eb("m.sender_type", "is", null), eb("s.chat_type", "=", "dm")])]))
      .orderBy("s.started_at").execute();
    for (const row of senders) {
      const id = row.sender_id ?? row.user_id;
      remember(row.source, id, row.chat_type === "dm" && id === row.user_id ? row.display_name : null);
    }
    const connections = await this.list();
    for (const link of connections) contacts.delete(`${link.platform}:${link.user_id}`);

    // A shared chat's title belongs to the channel. Only use the log to name existing contacts.
    if (contacts.size) {
      const names = this.#store.db.selectFrom("platform_events")
        .select(["platform", "user_id", "user_name"])
        .select(({ fn }) => fn.agg<number>("row_number").over(w => w
          .partitionBy(["platform", "user_id"]).orderBy("at", "desc").orderBy("id", "desc")).as("rank"))
        .where("profile", "=", "default").where("platform", "in", ["slack", "discord"]).where("kind", "=", "message")
        .where("user_id", "in", [...contacts.values()].map(c => c.user_id))
        .where(({ fn, eb }) => eb(fn<string>("trim", ["user_name"]), "!=", "")).whereRef("user_name", "!=", "user_id");
      const latest = await this.#store.db.selectFrom(names.as("names")).selectAll().where("rank", "=", 1).execute();
      for (const row of latest) {
        if (contacts.has(`${row.platform}:${row.user_id}`)) remember(row.platform, row.user_id, row.user_name);
      }
    }
    return { connections, contacts: [...contacts.values()].toSorted((a, b) => a.name.localeCompare(b.name) || a.user_id.localeCompare(b.user_id)) };
  }

  async list(accountId?: string) {
    const { links } = decode(await this.#store.getKv(KEY));
    return links.filter(l => accountId === undefined || l.account_id === accountId)
      .map(({ account_id, platform, user_id }) => ({ account_id, platform, user_id }));
  }

  async resolve(platform: Platform, userId: string) {
    return this.#resolve(decode(await this.#store.getKv(KEY)), platform, userId);
  }

  async #resolve({ links }: State, platform: Platform, userId: string) {
    const link = links.find(l => l.platform === platform && l.user_id === userId);
    if (!link || !await this.#eligible(platform, userId) || !await this.#member(link.account_id)) return null;
    if (!await this.#consistent(link.account_id, platform, userId)) throw new Error("Conflicting chat identity");
    return { accountId: link.account_id, token: link.token };
  }

  async workIdentity(platform: Platform, userId: string) {
    const state = decode(await this.#store.getKv(KEY));
    const link = await this.#resolve(state, platform, userId);
    const accountId = link?.accountId ?? null;
    const accounts = accountId && platform === "slack" ? await workAccounts(this.#store, accountId) : { github: null, erp: null, google: null };
    // A previous link, an owner assignment, or Discord can prevent fallback, never grant access.
    const assigned = (await new ConfigStore(this.#store).get()).slack?.people?.find(person =>
      (platform === "slack" ? person.slack_id : person.discord_id) === userId)?.portal_account;
    const previous = new Set([assigned, ...[...state.links, ...state.former]
      .filter(row => row.platform === platform && row.user_id === userId).map(row => row.account_id)]);
    for (const id of previous) {
      if (!id || (platform === "slack" && id === accountId)) continue;
      const prior = await workAccounts(this.#store, id);
      if (prior.github) accounts.github ??= "blocked";
      if (prior.erp) accounts.erp ??= "blocked";
    }
    const scope = workScope(accounts);
    const token = scope ? createHash("sha256").update(`${link?.token ?? "guest"}:${scope}`).digest("hex").slice(0, 32) : link?.token;
    return { accountId, token, accounts };
  }
}
