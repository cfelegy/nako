/**
 * Backfill Slack history starting a day before the bot's first top-level post in each channel
 * or DM. Include threads in that window. For other threads identified as having bot replies,
 * start a day before its first reply. Skip known messages and reactions. Backfilled reactions
 * reflect current state and use the message timestamp, not the time the reaction was added.
 */
import { z } from "zod";
import { includesGoogleAnswer } from "../modules/api.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import type { Database } from "../../../../agent/src/db/schemas.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";

const DAY = 86_400;

const SlackMessageSchema = z.looseObject({
  ts: z.string(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  username: z.string().optional(),
  bot_profile: z.looseObject({ name: z.string().optional() }).optional(),
  subtype: z.string().optional(),
  text: z.string().default(""),
  thread_ts: z.string().optional(),
  reply_count: z.number().optional(),
  reply_users: z.array(z.string()).optional(),
  reactions: z.array(z.looseObject({ name: z.string(), users: z.array(z.string()).default([]) })).optional(),
});
type SlackMessage = z.infer<typeof SlackMessageSchema>;

const PageSchema = z.looseObject({
  ok: z.boolean(),
  error: z.string().optional(),
  messages: z.array(SlackMessageSchema).default([]),
  response_metadata: z.looseObject({ next_cursor: z.string().optional() }).optional(),
});

/** Default gap between calls, in seconds. Live reads share the same Slack rate limits. */
const DEFAULT_PACE = 3;

/** Skip Slack housekeeping messages such as joins and topic changes. */
const HOUSEKEEPING = new Set(["channel_join", "channel_leave", "group_join", "group_leave", "channel_topic", "channel_purpose", "channel_name", "bot_add", "bot_remove"]);

export type BackfillOptions = {
  store: SessionStore;
  botToken: string;
  api?: string;
  fetch?: typeof fetch;
  /** Counts only; nothing is written. */
  dryRun?: boolean;
  /** Only these conversations; every one the bot is in when unset. */
  channels?: string[];
  /**
   * Seconds between Slack calls. The live gateway reads history on the same token and limits, so
   * the backfill goes slowly by default to leave it the room.
   */
  pace?: number;
  progress?: (line: string) => void;
};

export type BackfillCounts = { conversations: number; threads: number; messages: number; sent: number; reactions: number; skipped: number };

/** Talks to Slack's Web API with the bot token, waiting out rate limits. */
class SlackReader {
  readonly #bindings: ChatBindings;
  readonly #api: string;
  readonly #fetch: typeof fetch;
  readonly #token: string;
  readonly #names = new Map<string, string | null>();
  readonly #gapMs: number;
  #last = 0;

  constructor(options: BackfillOptions) {
    this.#bindings = new ChatBindings(options.store);
    this.#api = options.api ?? "https://slack.com/api";
    this.#fetch = options.fetch ?? fetch;
    this.#token = options.botToken;
    this.#gapMs = (options.pace ?? DEFAULT_PACE) * 1000;
  }

  async call(method: string, params: Record<string, string>): Promise<unknown> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const wait = this.#last + this.#gapMs - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      this.#last = Date.now();
      const res = await this.#fetch(`${this.#api}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${this.#token}` }, body: new URLSearchParams(params) });
      if (res.status === 429) {
        // Twice what Slack asks, so the live gateway gets the room back first.
        await Bun.sleep(Number(res.headers.get("retry-after") ?? "1") * 2000);
        continue;
      }
      return res.json();
    }
    throw new Error(`Slack ${method} stayed rate limited`);
  }

  /** Every page of a history or replies read, oldest first. */
  async pages(method: string, params: Record<string, string>): Promise<SlackMessage[]> {
    const out: SlackMessage[] = [];
    let cursor = "";
    do {
      const page = PageSchema.parse(await this.call(method, { ...params, limit: "200", ...(cursor ? { cursor } : {}) }));
      if (!page.ok) throw new Error(`Slack ${method} failed: ${page.error ?? "unknown"}`);
      // Exclude Google answers and authentication exchanges (including embedded quotes) before picking the first bot post.
      for (const message of page.messages) {
        if (!includesGoogleAnswer(message) && !/!link\b/i.test(JSON.stringify(message)) && !await this.#bindings.containsCode(message)) out.push(message);
      }
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return out.toSorted((a, b) => Number(a.ts) - Number(b.ts));
  }

  /** Every conversation the bot is a member of. */
  async conversations(): Promise<string[]> {
    const out: string[] = [];
    let cursor = "";
    do {
      const page = z.looseObject({ ok: z.boolean(), error: z.string().optional(), channels: z.array(z.looseObject({ id: z.string() })).default([]),
        response_metadata: z.looseObject({ next_cursor: z.string().optional() }).optional() })
        .parse(await this.call("users.conversations", { types: "public_channel,private_channel,mpim,im", limit: "200", ...(cursor ? { cursor } : {}) }));
      if (!page.ok) throw new Error(`Slack users.conversations failed: ${page.error ?? "unknown"}`);
      out.push(...page.channels.map((c) => c.id));
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return out;
  }

  async nameOf(m: SlackMessage): Promise<string | null> {
    if (!m.user) return m.username ?? m.bot_profile?.name ?? null;
    if (!this.#names.has(m.user)) {
      const info = z.looseObject({ user: z.looseObject({ name: z.string().optional(), real_name: z.string().optional(),
        profile: z.looseObject({ display_name: z.string().optional() }).optional() }).optional() }).parse(await this.call("users.info", { user: m.user }));
      this.#names.set(m.user, info.user?.profile?.display_name || info.user?.real_name || info.user?.name || null);
    }
    return this.#names.get(m.user) ?? null;
  }
}

type Row = Omit<Database["platform_events"], "id" | "backfilled"> & { backfilled: number };

/** Writes one conversation's history into the log, skipping anything already there. */
class Backfill {
  readonly counts: BackfillCounts = { conversations: 0, threads: 0, messages: 0, sent: 0, reactions: 0, skipped: 0 };
  readonly #options: BackfillOptions;
  readonly #slack: SlackReader;
  readonly #bot: { user: string; id: string | null };
  readonly #knownThreads: Set<string>;
  readonly #linked: Map<string, string>;

  constructor(options: BackfillOptions, slack: SlackReader, bot: { user: string; id: string | null }, knownThreads: Set<string>, linked: Map<string, string>) {
    this.#options = options;
    this.#slack = slack;
    this.#bot = bot;
    this.#knownThreads = knownThreads;
    this.#linked = linked;
  }

  mine(m: SlackMessage): boolean {
    return m.user === this.#bot.user || (!!this.#bot.id && m.bot_id === this.#bot.id);
  }

  /** Backfill the channel window and check threads with evidence of a bot reply outside it. */
  async conversation(channel: string, history: SlackMessage[]): Promise<void> {
    const firstTop = history.find((m) => this.mine(m));
    const start = firstTop ? Number(firstTop.ts) - DAY : null;
    const answered = history.filter((m) => (m.reply_count ?? 0) > 0
      && ((start !== null && Number(m.ts) >= start) || m.reply_users?.includes(this.#bot.user) || this.#knownThreads.has(`${channel}:${m.ts}`)));
    if (start === null && answered.length === 0) return;
    this.counts.conversations += 1;
    if (start !== null) for (const m of history) if (Number(m.ts) >= start) await this.#save(channel, m);
    for (const parent of answered) await this.#thread(channel, parent.ts, start);
  }

  /** A thread inside the channel's window is kept whole; any other starts a day before the bot's first reply in it. */
  async #thread(channel: string, parentTs: string, start: number | null): Promise<void> {
    const replies = await this.#slack.pages("conversations.replies", { channel, ts: parentTs });
    const inWindow = start !== null && Number(parentTs) >= start;
    const firstReply = replies.find((m) => m.ts !== parentTs && this.mine(m));
    const from = inWindow ? start : firstReply ? Number(firstReply.ts) - DAY : null;
    if (from === null) return;
    this.counts.threads += 1;
    // A parent inside the window already came with the channel's history.
    for (const m of replies) if (Number(m.ts) >= from && !(inWindow && m.ts === parentTs)) await this.#save(channel, m);
  }

  async #save(channel: string, m: SlackMessage): Promise<void> {
    if (m.subtype && HOUSEKEEPING.has(m.subtype)) return;
    const rows = [...await this.#messageRow(channel, m), ...await this.#reactionRows(channel, m)];
    if (rows.length > 0 && !this.#options.dryRun) await this.#options.store.db.insertInto("platform_events").values(rows).execute();
  }

  #base(channel: string, m: SlackMessage) {
    return { at: Number(m.ts), profile: "default", platform: "slack", channel, thread_id: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null,
      reason: null, backfilled: 1 };
  }

  async #messageRow(channel: string, m: SlackMessage): Promise<Row[]> {
    const db = this.#options.store.db;
    const logged = await db.selectFrom("platform_events").select("id").where("profile", "=", "default").where("platform", "=", "slack")
      .where("channel", "=", channel).where("message_id", "=", m.ts).where("kind", "in", ["message", "sent"]).executeTakeFirst();
    if (logged) {
      this.counts.skipped += 1;
      return [];
    }
    const own = this.mine(m);
    if (own) this.counts.sent += 1;
    else this.counts.messages += 1;
    return [{
      ...this.#base(channel, m), kind: own ? "sent" : "message", message_id: m.ts, user_id: own ? this.#bot.user : m.user ?? m.bot_id ?? null,
      user_name: own ? null : await this.#slack.nameOf(m), text: m.text, detail: null, target_id: null,
      session_id: own ? this.#linked.get(`${channel}:${m.ts}`) ?? null : null, raw: JSON.stringify(m),
    }];
  }

  /** Reactions as they stand now; Slack doesn't say when each was added, so the message's own time stands in. */
  async #reactionRows(channel: string, m: SlackMessage): Promise<Row[]> {
    const db = this.#options.store.db;
    const rows: Row[] = [];
    for (const reaction of m.reactions ?? []) {
      for (const user of reaction.users) {
        if (user === this.#bot.user) continue;
        const logged = await db.selectFrom("platform_events").select("id").where("profile", "=", "default").where("platform", "=", "slack")
          .where("channel", "=", channel).where("target_id", "=", m.ts).where("user_id", "=", user).where("detail", "=", reaction.name)
          .where("kind", "=", "reaction_added").executeTakeFirst();
        if (logged) continue;
        rows.push({ ...this.#base(channel, m), kind: "reaction_added", message_id: null, user_id: user, user_name: null, text: null,
          detail: reaction.name, target_id: m.ts, session_id: null, raw: null });
        this.counts.reactions += 1;
      }
    }
    return rows;
  }
}

export async function backfillSlack(options: BackfillOptions): Promise<BackfillCounts> {
  const db = options.store.db;
  const say = options.progress ?? (() => undefined);
  const slack = new SlackReader(options);
  const auth = z.looseObject({ ok: z.boolean(), user_id: z.string().optional(), bot_id: z.string().optional(), error: z.string().optional() })
    .parse(await slack.call("auth.test", {}));
  if (!auth.ok || !auth.user_id) throw new Error(`Slack auth.test failed: ${auth.error ?? "no user"}`);

  // Legacy channel:timestamp chat ids can fill gaps in Slack's list of repliers.
  const knownThreads = new Set((await db.selectFrom("sessions").select("chat_id").where("source", "=", "slack").where("account_id", "=", "default").execute())
    .flatMap((r) => (r.chat_id?.includes(":") ? [r.chat_id] : [])));
  const linked = new Map((await db.selectFrom("reply_messages").select(["channel", "message_id", "session_id"]).where("platform", "=", "slack").execute())
    .map((r) => [`${r.channel}:${r.message_id}`, r.session_id]));
  const run = new Backfill(options, slack, { user: auth.user_id, id: auth.bot_id ?? null }, knownThreads, linked);

  for (const channel of options.channels?.length ? options.channels : await slack.conversations()) {
    let history: SlackMessage[];
    try {
      history = await slack.pages("conversations.history", { channel });
    } catch (error) {
      say(`${channel}: skipped, ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    await run.conversation(channel, history);
    say(`${channel}: ${JSON.stringify(run.counts)}`);
  }
  return run.counts;
}
