/**
 * Reaction votes link to saved replies by recorded platform message id, with a text fallback.
 */
import type { SessionStore } from "./sessions.ts";

export type Vote = 1 | -1;

/** Letters and digits only, so Slack's mrkdwn or Discord's escaping still matches the saved markdown. */
const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

export class VoteStore {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  /** Links sent platform messages to the newest reply saved in `sessionId`. */
  async rememberSent(platform: string, channel: string, messageIds: readonly string[], sessionId: string): Promise<void> {
    if (messageIds.length === 0) return;
    const db = this.#store.db;
    const reply = await db.selectFrom("messages").select("id").where("session_id", "=", sessionId).where("role", "=", "assistant")
      .orderBy("id", "desc").executeTakeFirst();
    for (const messageId of messageIds) {
      await db.insertInto("reply_messages")
        .values({ platform, channel, message_id: messageId, session_id: sessionId, row_id: reply ? Number(reply.id) : null })
        .onConflict((oc) => oc.columns(["platform", "channel", "message_id"]).doNothing())
        .execute();
    }
  }

  /**
   * The saved reply a platform message carried: the link saved when it was sent, or for a message
   * sent before links were kept, the reply in that channel's chats whose text matches.
   */
  async #reply(platform: string, channel: string, messageId: string, text: string | null) {
    const db = this.#store.db;
    const linked = await db.selectFrom("reply_messages").select(["session_id", "row_id"])
      .where("platform", "=", platform).where("channel", "=", channel).where("message_id", "=", messageId).executeTakeFirst();
    if (linked) return { sessionId: linked.session_id, rowId: linked.row_id === null ? null : Number(linked.row_id) };
    const wanted = plain(text ?? "").slice(0, 200);
    if (!wanted) return null;
    // A channel's chats: the channel itself, its threads, and guests' own chats in it.
    const rows = await db.selectFrom("messages").innerJoin("sessions", "sessions.id", "messages.session_id")
      .select(["messages.id", "messages.session_id", "messages.content"])
      .where("sessions.account_id", "=", "default").where("sessions.source", "=", platform).where("messages.role", "=", "assistant")
      .where((eb) => eb.or([eb("sessions.chat_id", "=", channel), eb("sessions.chat_id", "like", `${channel}:%`)]))
      .orderBy("messages.id", "desc").limit(500).execute();
    // A long reply goes out as several messages; any one of them is part of the saved reply.
    const hit = rows.find((row) => plain(row.content ?? "").includes(wanted));
    return hit ? { sessionId: hit.session_id, rowId: Number(hit.id) } : null;
  }

  /** Records one person's vote on one message, replacing their earlier vote there. */
  async cast(input: {
    platform: string; channel: string; messageId: string; voter: string; voterName: string | null;
    vote: Vote; text?: string | null; reply?: { sessionId: string; rowId: number };
  }): Promise<void> {
    const reply = input.reply ?? await this.#reply(input.platform, input.channel, input.messageId, input.text ?? null);
    const row = {
      platform: input.platform, channel: input.channel, message_id: input.messageId, voter: input.voter, voter_name: input.voterName,
      profile: "default", vote: input.vote, session_id: reply?.sessionId ?? null, row_id: reply?.rowId ?? null,
      text: input.text ?? null, voted_at: Date.now() / 1000,
    };
    await this.#store.db.insertInto("reply_votes").values(row)
      .onConflict((oc) => oc.columns(["platform", "channel", "message_id", "voter"]).doUpdateSet({ vote: row.vote, voted_at: row.voted_at, voter_name: row.voter_name }))
      .execute();
  }

  /** Takes a vote back; only the vote it names, so removing 👎 leaves a later 👍 alone. */
  async retract(platform: string, channel: string, messageId: string, voter: string, vote?: Vote): Promise<void> {
    let q = this.#store.db.deleteFrom("reply_votes")
      .where("platform", "=", platform).where("channel", "=", channel).where("message_id", "=", messageId).where("voter", "=", voter);
    if (vote !== undefined) q = q.where("vote", "=", vote);
    await q.execute();
  }

  /** The owner's own votes in one portal chat, by transcript row. */
  async portalVotes(sessionId: string): Promise<Record<string, Vote>> {
    const rows = await this.#store.db.selectFrom("reply_votes").select(["message_id", "vote"])
      .where("platform", "=", "portal").where("channel", "=", sessionId).execute();
    return Object.fromEntries(rows.map((r) => [r.message_id, Number(r.vote) as Vote]));
  }
}

/** 👍 and 👎 under any of their names, with or without a skin tone; anything else isn't a vote. */
export function voteOf(emoji: string): Vote | null {
  const name = emoji.replace(/::skin-tone-\d$/, "").replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "");
  if (["+1", "thumbsup", "👍"].includes(name)) return 1;
  if (["-1", "thumbsdown", "👎"].includes(name)) return -1;
  return null;
}
