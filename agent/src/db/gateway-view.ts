/** The portal gateway log reads platform events and saved portal transcripts. */
import { sql } from "kysely";
import { sessionAccount, type SessionStore } from "./sessions.ts";

const PAGE = 50;
/** Who a portal message is from in the stream's person filter. */
export const YOU = "you";
export const NAKO = "nako";

/**
 * `platform` and `user` take one value or several, any of which may match. A user is `platform:id`,
 * a bare id on any platform, or YOU / NAKO. `to` keeps only messages addressed to Nako: an @mention
 * of the bot, the word Nako, or a direct message (every portal chat is one).
 */
export type StreamFilters = {
  platform?: string | string[] | null; channel?: string | null; user?: string | string[] | null; kind?: string | null; text?: string | null;
  to?: boolean; before?: number | null; limit?: number;
};

const many = (v: string | string[] | null | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** A person filter value as the platform it is on (null for any) and the id. */
function personOf(value: string): { platform: string | null; user: string } {
  const at = value.indexOf(":");
  return at < 0 ? { platform: null, user: value } : { platform: value.slice(0, at), user: value.slice(at + 1) };
}

export type StreamRow = {
  key: string; platform: string; channel: string; channel_name: string | null; message_id: string; user_id: string | null;
  user_name: string | null; nako: boolean; text: string; at: number; outcome: string | null; reactions: string[];
  edited: boolean; deleted: boolean; session: string | null; backfilled: boolean;
};

type EventRow = {
  id: number; at: number; kind: string; platform: string; channel: string; message_id: string | null; thread_id: string | null;
  user_id: string | null; user_name: string | null; text: string | null; detail: string | null; reason: string | null;
  target_id: string | null; session_id: string | null; backfilled: number;
};

/** The kv key holding a channel's display name, written by the transports as they see channels. */
export const channelNameKey = (platform: string, channel: string) => `gateway-channel:default:${platform}:${channel}`;

/** Slack and Discord record the chat on the decision linking a question to its reply. */
function messageSession(message: EventRow, related: EventRow[]): string | null {
  if (message.session_id) return message.session_id;
  const decision = related.find((r) => {
    if (r.kind !== "decision" || !r.session_id) return false;
    if (message.kind === "sent") return r.detail === "replied" && r.message_id === message.message_id;
    return r.target_id === message.message_id;
  });
  return decision?.session_id ?? null;
}

/** What happened to a message, from its decision rows, as one word for the stream. */
function outcomeOf(decisions: EventRow[]): string | null {
  const details = decisions.map((d) => d.detail ?? "");
  if (details.includes("replied")) return "Replied";
  const last = decisions.at(-1);
  if (!last) return null;
  if (last.detail === "ignored") return last.reason === "no access" ? "No access" : "Ignored";
  return ({ notify: "Notified", "judge skip": "Judge skip", "no reply": "No reply", "turn failed": "Failed", turn: "Turn", "joined turn": "Turn",
    "judge respond": "Turn", "judge undecided": "Turn", "judge failed": "Turn", "stopped turn": "Stopped" } as Record<string, string>)[last.detail ?? ""] ?? null;
}

/** Emojis on a message now: adds and removes replayed in order, one entry per emoji. */
function standing(reactions: EventRow[]): string[] {
  const on = new Map<string, number>();
  for (const r of reactions) {
    const key = `${r.user_id}\u0000${r.detail}`;
    if (r.kind === "reaction_added") on.set(key, r.id);
    else on.delete(key);
  }
  return [...new Set([...on.keys()].map((k) => k.split("\u0000")[1]!))];
}

/** Messages per page of a message's surrounding conversation. */
const CONTEXT = 40;
export type ContextDirection = "around" | "older" | "newer";
export type ContextRow = { message_id: string; user_name: string | null; nako: boolean; text: string; at: number; edited: boolean; deleted: boolean };
/** Messages oldest first; `older` / `newer` say whether more lie beyond either end; `thread` marks a Slack thread. */
export type ContextPage = { rows: ContextRow[]; older: boolean; newer: boolean; thread: boolean };

/** Looks up a channel's display name on its platform. */
export type ChannelNamer = (channel: string) => Promise<string | null>;

/** Channels named per filter read, so a first visit after a long gap stays quick; the rest follow on later visits. */
const NAMES_PER_READ = 25;

export class GatewayView {
  readonly #store: SessionStore;
  readonly #namers = new Map<string, ChannelNamer>();
  readonly #bots = new Map<string, string>();

  /** The bot's own user id on a platform, as the running connection learns it, for the "to Nako" filter. */
  knowBot(platform: string, user: string): void {
    this.#bots.set(platform, user);
  }

  /** Lets the Gateway log name a platform's channels; the running Slack and Discord connections register here. */
  nameChannels(platform: string, namer: ChannelNamer): void {
    this.#namers.set(platform, namer);
  }

  /** Names the channels with no saved name yet, a few at a time; a failed lookup is tried again next time. */
  async #learnNames(channels: Array<{ platform: string; channel: string }>, known: Map<string, string>): Promise<void> {
    const missing = channels.filter((c) => this.#namers.has(c.platform) && !known.has(channelNameKey(c.platform, c.channel)));
    for (const c of missing.slice(0, NAMES_PER_READ)) {
      try {
        const name = await this.#namers.get(c.platform)!(c.channel);
        if (!name) continue;
        const key = channelNameKey(c.platform, c.channel);
        await this.#store.setKv(key, name);
        known.set(key, name);
      } catch (error) {
        console.error(`${c.platform}: couldn't look up the name of channel ${c.channel}`, error);
      }
    }
  }

  constructor(store: SessionStore) {
    this.#store = store;
  }

  get #db() {
    return this.#store.db;
  }

  async #channelNames(pairs: Array<[string, string]>): Promise<Map<string, string>> {
    const keys = [...new Set(pairs.map(([p, c]) => channelNameKey(p, c)))];
    if (keys.length === 0) return new Map();
    const rows = await this.#db.selectFrom("kv").select(["key", "value"]).where("key", "in", keys).execute();
    return new Map(rows.map((r) => [r.key, r.value]));
  }

  /** The newest name each person went by, for reactions and rows that carry only an id. */
  async #userNames(ids: string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids)];
    if (wanted.length === 0) return new Map();
    const rows = await this.#db.selectFrom("platform_events").select(["user_id", "user_name"]).where("profile", "=", "default")
      .where("user_id", "in", wanted).where("user_name", "is not", null).orderBy("id", "desc").execute();
    const out = new Map<string, string>();
    for (const r of rows) if (r.user_id && r.user_name && !out.has(r.user_id)) out.set(r.user_id, r.user_name);
    return out;
  }

  /** The bot's own user ids on each platform: the running connections', and any its logged posts carry. */
  async #botIds(): Promise<Array<{ platform: string; user: string }>> {
    const rows = await this.#db.selectFrom("platform_events").select(["platform", "user_id"]).distinct().where("profile", "=", "default")
      .where("kind", "=", "sent").where("user_id", "is not", null).execute();
    const ids = new Set([...rows.map((r) => `${r.platform}\u0000${r.user_id}`), ...[...this.#bots].map(([p, u]) => `${p}\u0000${u}`)]);
    return [...ids].map((k) => ({ platform: k.split("\u0000")[0]!, user: k.split("\u0000")[1]! }));
  }

  /** Lowercased text holding Nako as a word of its own, not inside a longer one. */
  #namesNako() {
    if (this.#store.kind === "postgres") return sql<boolean>`lower(text) ~ '(^|[^a-z0-9_])nako([^a-z0-9_]|$)'`;
    return sql<boolean>`(lower(text) = 'nako' or lower(text) glob 'nako[^a-z0-9_]*' or lower(text) glob '*[^a-z0-9_]nako'
      or lower(text) glob '*[^a-z0-9_]nako[^a-z0-9_]*')`;
  }

  async #logRows(f: StreamFilters, limit: number): Promise<EventRow[]> {
    let q = this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default");
    const platforms = many(f.platform);
    if (platforms.length) q = q.where("platform", "in", platforms);
    if (f.channel) q = q.where("channel", "=", f.channel);
    if (f.kind === "people") q = q.where("kind", "=", "message");
    else if (f.kind === "nako") q = q.where("kind", "=", "sent");
    else q = q.where("kind", "in", ["message", "sent"]);
    const users = many(f.user).filter((u) => u !== YOU);
    if (many(f.user).length) {
      if (!users.length) return [];
      q = q.where((eb) => eb.or(users.map((value) => {
        if (value === NAKO) return eb("kind", "=", "sent");
        const { platform, user } = personOf(value);
        const sameUser = eb.and([eb("user_id", "=", user), eb("kind", "=", "message")]);
        return platform ? eb.and([eb("platform", "=", platform), sameUser]) : sameUser;
      })));
    }
    if (f.kind === "replied" || f.kind === "ignored") {
      const detail = f.kind === "replied" ? "replied" : "ignored";
      q = q.where("kind", "=", "message").where("message_id", "in", (eb) => eb.selectFrom("platform_events as d").select("d.target_id")
        .where("d.profile", "=", "default").where("d.kind", "=", "decision").where("d.detail", "=", detail));
    }
    if (f.to) {
      const bots = await this.#botIds();
      q = q.where("kind", "=", "message").where((eb) => eb.or([
        // Slack DM channel ids start with D; a Discord message from outside a server carries no guild.
        eb.and([eb("platform", "=", "slack"), eb("channel", "like", "D%")]),
        eb.and([eb("platform", "=", "discord"), eb("raw", "not like", '%"guild_id":"%')]),
        eb("detail", "=", "addressed"),
        eb.and([eb("platform", "!=", "drive"), this.#namesNako()]),
        ...bots.map((b) => eb.and([eb("platform", "=", b.platform),
          eb.or([`%<@${b.user}>%`, `%<@${b.user}|%`, `%<@!${b.user}>%`].map((p) => eb("text", "like", p)))])),
      ]));
    }
    if (f.text) q = q.where(sql<boolean>`lower(text) like ${`%${f.text.toLowerCase()}%`}`);
    if (f.before) q = q.where("at", "<", f.before);
    return (await q.orderBy("at", "desc").orderBy("id", "desc").limit(limit).execute()) as unknown as EventRow[];
  }

  async #portalRows(f: StreamFilters, limit: number) {
    const platforms = many(f.platform), users = many(f.user);
    const you = !users.length || users.includes(YOU), nako = !f.to && (!users.length || users.includes(NAKO));
    const roles = [...(you && f.kind !== "nako" ? ["user"] : []), ...(nako && f.kind !== "people" ? ["assistant"] : [])];
    if ((platforms.length && !platforms.includes("portal")) || f.kind?.match(/^(replied|ignored)$/) || !roles.length) return [];
    let q = this.#db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
      .select(["m.id", "m.session_id", "m.role", "m.content", "m.timestamp", "s.title"])
      .where("s.source", "=", "portal").where(sessionAccount("default", "s")).where("m.display_kind", "is", null);
    q = q.where("m.role", "in", roles);
    // A person's own words, and Nako's finished replies, not the tool rounds in between.
    q = q.where((eb) => eb.or([
      eb.and([eb("m.role", "=", "user"), eb.or([eb("m.sender_type", "is", null), eb("m.sender_type", "=", "user")])]),
      eb.and([eb("m.role", "=", "assistant"), eb("m.tool_calls", "is", null), eb("m.content", "<>", "")]),
    ]));
    if (f.channel) q = q.where("m.session_id", "=", f.channel);
    if (f.text) q = q.where(sql<boolean>`lower(m.content) like ${`%${f.text.toLowerCase()}%`}`);
    if (f.before) q = q.where("m.timestamp", "<", f.before);
    return q.orderBy("m.id", "desc").limit(limit).execute();
  }

  /** Everything said, newest first: people's messages and Nako's posts, each with what came of it. */
  async stream(f: StreamFilters = {}): Promise<{ rows: StreamRow[]; before: number | null }> {
    const limit = f.limit ?? PAGE;
    const onlyPortal = many(f.platform).length > 0 && many(f.platform).every((p) => p === "portal");
    const logRows = onlyPortal ? [] : await this.#logRows(f, limit);
    const portal = await this.#portalRows(f, limit);
    const ids = logRows.map((r) => r.message_id!).filter(Boolean);
    const related = ids.length === 0 ? [] : (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default")
      .where((eb) => eb.or([eb("target_id", "in", ids), eb.and([eb("message_id", "in", ids), eb("kind", "in", ["edited", "deleted", "decision"])])]))
      .orderBy("id").execute()) as unknown as EventRow[];
    const names = await this.#channelNames(logRows.map((r) => [r.platform, r.channel]));
    const rows: StreamRow[] = logRows.map((r) => {
      const about = related.filter((x) => x.platform === r.platform && x.channel === r.channel && (x.target_id === r.message_id || x.message_id === r.message_id));
      const edits = r.kind === "sent" && r.platform !== "drive" ? [] : about.filter((x) => x.kind === "edited" && x.message_id === r.message_id);
      const nako = r.kind === "sent";
      return {
        key: `${r.platform}:${r.channel}:${r.message_id}`, platform: r.platform, channel: r.channel,
        channel_name: names.get(channelNameKey(r.platform, r.channel)) ?? null, message_id: r.message_id!, user_id: r.user_id,
        user_name: nako ? "Nako" : r.user_name, nako, text: edits.at(-1)?.text || r.text || "", at: Number(r.at),
        outcome: nako ? null : outcomeOf(about.filter((x) => x.kind === "decision" && x.target_id === r.message_id && x.detail !== null)),
        reactions: standing(about.filter((x) => x.kind.startsWith("reaction_"))), edited: edits.length > 0,
        deleted: about.some((x) => x.kind === "deleted" && x.message_id === r.message_id), session: messageSession(r, about), backfilled: Number(r.backfilled) === 1,
      };
    });
    const votes = portal.length === 0 ? [] : await this.#db.selectFrom("reply_votes").select(["message_id", "vote"]).where("platform", "=", "portal")
      .where("message_id", "in", portal.map((p) => String(p.id))).execute();
    for (const p of portal) {
      const vote = votes.find((v) => v.message_id === String(p.id));
      const nako = p.role === "assistant";
      rows.push({
        key: `portal:${p.session_id}:${p.id}`, platform: "portal", channel: p.session_id, channel_name: p.title ?? null, message_id: String(p.id),
        user_id: nako ? NAKO : YOU, user_name: nako ? "Nako" : "You", nako, text: p.content ?? "", at: Number(p.timestamp), outcome: null,
        reactions: vote ? [Number(vote.vote) > 0 ? "+1" : "-1"] : [], edited: false, deleted: false, session: p.session_id, backfilled: false,
      });
    }
    rows.sort((a, b) => b.at - a.at);
    const page = rows.slice(0, limit);
    return { rows: page, before: page.length === limit ? page.at(-1)!.at : null };
  }

  /** The channels and people the stream's pickers offer, and the bot's own ids, so a mention of it reads as Nako. */
  async filters() {
    const channels = await this.#db.selectFrom("platform_events").select(["platform", "channel"]).where("profile", "=", "default")
      .where("kind", "in", ["message", "sent"]).groupBy(["platform", "channel"]).execute();
    const names = await this.#channelNames(channels.map((c) => [c.platform, c.channel]));
    await this.#learnNames(channels, names);
    const people = await this.#db.selectFrom("platform_events").select(["platform", "user_id", sql<string>`max(user_name)`.as("user_name")])
      .where("profile", "=", "default").where("kind", "=", "message").where("user_id", "is not", null).groupBy(["platform", "user_id"]).execute();
    return {
      channels: channels.map((c) => ({ platform: c.platform, channel: c.channel, name: names.get(channelNameKey(c.platform, c.channel)) ?? null })),
      people: people.map((p) => ({ platform: p.platform, user: p.user_id!, name: p.user_name ?? null })),
      bots: await this.#botIds(),
    };
  }

  /** One message and everything that happened to it, oldest first. */
  async message(platform: string, channel: string, messageId: string) {
    if (platform === "portal") return this.#portalMessage(channel, messageId);
    const rows = (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default").where("platform", "=", platform)
      .where("channel", "=", channel).where((eb) => eb.or([eb("message_id", "=", messageId), eb("target_id", "=", messageId)]))
      .orderBy("at").orderBy("id").limit(500).execute()) as unknown as EventRow[];
    const self = rows.find((r) => (r.kind === "message" || r.kind === "sent") && r.message_id === messageId);
    if (!self) return null;
    const replyIds = rows.filter((r) => r.kind === "decision" && r.detail === "replied" && r.target_id === messageId && r.message_id).map((r) => r.message_id!);
    const replies = replyIds.length === 0 ? [] : (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default")
      .where("platform", "=", platform).where("channel", "=", channel).where("kind", "=", "sent").where("message_id", "in", replyIds).execute()) as unknown as EventRow[];
    // For Nako's own post, the message it answered.
    const answered = rows.find((r) => r.kind === "decision" && r.detail === "replied" && r.message_id === messageId)?.target_id ?? null;
    const source = answered ? await this.#db.selectFrom("platform_events").select(["text", "user_name"]).where("profile", "=", "default")
      .where("platform", "=", platform).where("channel", "=", channel).where("kind", "=", "message").where("message_id", "=", answered).executeTakeFirst() : null;
    const reactions = rows.filter((r) => r.kind.startsWith("reaction_") && r.target_id === messageId);
    const names = await this.#userNames([...reactions, ...rows].map((r) => r.user_id ?? "").filter(Boolean));
    const nameOf = (r: EventRow) => r.user_name ?? (r.user_id ? names.get(r.user_id) ?? null : null);
    const nako = self.kind === "sent";
    const events = [
      ...rows.filter((r) => r.kind === "decision" && r.target_id === messageId && r.detail !== "replied")
        .map((r) => ({ kind: "decision", at: Number(r.at), detail: r.detail, reason: r.reason })),
      ...replies.map((r) => ({ kind: "replied", at: Number(r.at), text: r.text })),
      // Omit Nako's own edits outside Drive, including streamed reply updates.
      ...(nako && platform !== "drive" ? [] : rows.filter((r) => r.kind === "edited" && r.message_id === messageId).map((r) => ({ kind: "edited", at: Number(r.at), text: r.text }))),
      ...rows.filter((r) => r.kind === "deleted" && r.message_id === messageId).map((r) => ({ kind: "deleted", at: Number(r.at) })),
    ].toSorted((a, b) => a.at - b.at);
    const seen = new Map<string, { emoji: string; user: string | null; removed: boolean }>();
    for (const r of reactions) seen.set(`${r.user_id}\u0000${r.detail}`, { emoji: r.detail ?? "", user: nameOf(r) ?? r.user_id, removed: r.kind === "reaction_removed" });
    const names2 = await this.#channelNames([[platform, channel]]);
    return {
      platform, channel, channel_name: names2.get(channelNameKey(platform, channel)) ?? null, message_id: messageId,
      user_name: nako ? "Nako" : nameOf(self), nako, text: self.text ?? "", at: Number(self.at), backfilled: Number(self.backfilled) === 1,
      session: messageSession(self, rows) ?? replies.find((r) => r.session_id)?.session_id ?? null,
      in_reply_to: source ? { user_name: source.user_name, text: source.text } : null, events, reactions: [...seen.values()],
    };
  }

  /**
   * The conversation a message sits in, a page at a time: `around` it, or `older` / `newer` than it.
   * A GitHub row's conversation is its PR. A Slack thread reply's is its thread; any other Slack message's is the channel's
   * top-level messages. A Discord channel and a portal chat are one conversation each.
   */
  async context(platform: string, channel: string, messageId: string, dir: ContextDirection = "around"): Promise<ContextPage | null> {
    if (platform === "portal") return this.#portalContext(channel, messageId, dir);
    const self = (await this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default").where("platform", "=", platform)
      .where("channel", "=", channel).where("message_id", "=", messageId).where("kind", "in", ["message", "sent"])
      .orderBy("id").executeTakeFirst()) as unknown as EventRow | undefined;
    if (!self) return null;
    const thread = platform !== "drive" && self.thread_id === self.message_id ? null : self.thread_id;
    const base = () => {
      let q = this.#db.selectFrom("platform_events").selectAll().where("profile", "=", "default").where("platform", "=", platform)
        .where("channel", "=", channel).where("kind", "in", ["message", "sent"]);
      if (platform === "slack" || platform === "github" || platform === "drive") {
        q = thread
          ? q.where((eb) => eb.or([eb("thread_id", "=", thread), eb("message_id", "=", thread)]))
          : q.where((eb) => eb.or([eb("thread_id", "is", null), eb("thread_id", "=", eb.ref("message_id"))]));
      }
      return q;
    };
    const at = Number(self.at), id = Number(self.id);
    const older = (limit: number) => base().where((eb) => eb.or([eb("at", "<", at), eb.and([eb("at", "=", at), eb("id", "<", id)])]))
      .orderBy("at", "desc").orderBy("id", "desc").limit(limit).execute() as unknown as Promise<EventRow[]>;
    const newer = (limit: number) => base().where((eb) => eb.or([eb("at", ">", at), eb.and([eb("at", "=", at), eb("id", ">", id)])]))
      .orderBy("at").orderBy("id").limit(limit).execute() as unknown as Promise<EventRow[]>;
    const before = dir === "newer" ? [] : await older(dir === "around" ? CONTEXT / 2 + 1 : CONTEXT + 1);
    const after = dir === "older" ? [] : await newer(dir === "around" ? CONTEXT / 2 + 1 : CONTEXT + 1);
    const keep = dir === "around" ? CONTEXT / 2 : CONTEXT;
    const picked = [...before.slice(0, keep).toReversed(), ...(dir === "around" ? [self] : []), ...after.slice(0, keep)];
    // One row per message: a backfill can log a message a second time.
    const seen = new Set<string>();
    const rows = picked.filter((r) => r.message_id && !seen.has(r.message_id) && seen.add(r.message_id));
    const ids = rows.map((r) => r.message_id!);
    const changes = ids.length === 0 ? [] : (await this.#db.selectFrom("platform_events").select(["kind", "message_id", "text"]).where("profile", "=", "default")
      .where("platform", "=", platform).where("channel", "=", channel).where("kind", "in", ["edited", "deleted"]).where("message_id", "in", ids)
      .orderBy("id").execute());
    const names = await this.#userNames(rows.filter((r) => !r.user_name && r.user_id).map((r) => r.user_id!));
    return {
      thread: thread !== null,
      older: dir !== "newer" && before.length > keep,
      newer: dir !== "older" && after.length > keep,
      rows: rows.map((r) => {
        const nako = r.kind === "sent";
        const edits = nako && platform !== "drive" ? [] : changes.filter((c) => c.kind === "edited" && c.message_id === r.message_id);
        return {
          message_id: r.message_id!, user_name: nako ? "Nako" : r.user_name ?? (r.user_id ? names.get(r.user_id) ?? r.user_id : null), nako,
          text: edits.at(-1)?.text || r.text || "", at: Number(r.at), edited: edits.length > 0,
          deleted: changes.some((c) => c.kind === "deleted" && c.message_id === r.message_id),
        };
      }),
    };
  }

  async #portalContext(session: string, id: string, dir: ContextDirection): Promise<ContextPage | null> {
    const anchor = Number(id);
    if (!Number.isSafeInteger(anchor)) return null;
    const base = () => this.#db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
      .select(["m.id", "m.role", "m.content", "m.timestamp"]).where("s.source", "=", "portal").where(sessionAccount("default", "s"))
      .where("m.session_id", "=", session).where("m.display_kind", "is", null)
      // The same rows the stream shows: a person's words and Nako's finished replies.
      .where((eb) => eb.or([
        eb.and([eb("m.role", "=", "user"), eb.or([eb("m.sender_type", "is", null), eb("m.sender_type", "=", "user")])]),
        eb.and([eb("m.role", "=", "assistant"), eb("m.tool_calls", "is", null), eb("m.content", "<>", "")]),
      ]));
    const self = await base().where("m.id", "=", anchor).executeTakeFirst();
    if (!self) return null;
    const keep = dir === "around" ? CONTEXT / 2 : CONTEXT;
    const before = dir === "newer" ? [] : await base().where("m.id", "<", anchor).orderBy("m.id", "desc").limit(keep + 1).execute();
    const after = dir === "older" ? [] : await base().where("m.id", ">", anchor).orderBy("m.id").limit(keep + 1).execute();
    const rows = [...before.slice(0, keep).toReversed(), ...(dir === "around" ? [self] : []), ...after.slice(0, keep)];
    return {
      thread: false, older: before.length > keep, newer: after.length > keep,
      rows: rows.map((m) => {
        const nako = m.role === "assistant";
        return { message_id: String(m.id), user_name: nako ? "Nako" : "You", nako, text: m.content ?? "", at: Number(m.timestamp), edited: false, deleted: false };
      }),
    };
  }

  async #portalMessage(session: string, id: string) {
    const row = await this.#db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id")
      .select(["m.id", "m.role", "m.content", "m.timestamp", "s.title"]).where("s.source", "=", "portal").where(sessionAccount("default", "s"))
      .where("m.session_id", "=", session).where("m.id", "=", Number(id)).executeTakeFirst();
    if (!row) return null;
    const vote = await this.#db.selectFrom("reply_votes").select("vote").where("platform", "=", "portal").where("channel", "=", session)
      .where("message_id", "=", id).executeTakeFirst();
    const nako = row.role === "assistant";
    return {
      platform: "portal", channel: session, channel_name: row.title ?? null, message_id: id, user_name: nako ? "Nako" : "You", nako,
      text: row.content ?? "", at: Number(row.timestamp), backfilled: false, session, in_reply_to: null, events: [],
      reactions: vote ? [{ emoji: Number(vote.vote) > 0 ? "+1" : "-1", user: "You", removed: false }] : [],
    };
  }
}
