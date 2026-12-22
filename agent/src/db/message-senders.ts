import { sql, type Kysely } from "kysely";
import type { MessageSender } from "./sessions.ts";
import type { Database } from "./schemas.ts";

const DONE_KEY = "migration:message-senders:v1";
const BATCH = 500;

/** Owner chats: every message the patterns below don't claim was typed by the person. */
const OWNER_SOURCES = new Set(["portal", "desktop", "local", "cli", "tui", "oneshot"]);

const RULES: Array<[RegExp, (m: RegExpMatchArray) => MessageSender]> = [
  [/^\[From another thread, not typed by the user: "[^"\n]*" \(session ([\w.-]{1,120})\)\]/, (m) => ({ type: "thread", id: m[1]! })],
  [/^\[Cron delivery: ([^\]\n]+)\]/, (m) => ({ type: "cron", id: m[1]!.trim() })],
  [/^(?:\[[^\]\n]+\] )?\[(?:IMPORTANT: )?Background process (\S+?)(?: |\.)/, (m) => ({ type: "process", id: m[1]! })],
  [/^\[IMPORTANT: \d+ background (?:processes|subagent delegations) completed/, () => ({ type: "process", id: null })],
  [/^\[ASYNC DELEGATION (?:BATCH )?COMPLETE — (\S+?)\]/, (m) => ({ type: "process", id: m[1]! })],
  [/^\[review follow-up watcher, not [^\]\n]+\]/, () => ({ type: "process", id: "review-followups" })],
  [/^\[(?:Nako restarted while|System: |Note: model was just switched|CONTEXT COMPACTION|Resumed by the coordinating|Interrupted and resumed|Your active task list was pre)/, () => ({ type: "agent", id: null })],
  [/^\[Slack: from <@(\w+)>/, (m) => ({ type: "user", id: m[1]! })],
  [/^\[[^\]\n|]+ \| Slack user <@(\w+)>/, (m) => ({ type: "user", id: m[1]! })],
  [/^\[Discord: from <@(\d+)>/, (m) => ({ type: "user", id: m[1]! })],
];

/** Who sent a saved user-role row, read from its text and chat; null when it can't be told. */
export function senderFromText(text: string, source: string, chatId: string | null): MessageSender | null {
  for (const [pattern, sender] of RULES) {
    const match = text.match(pattern);
    if (match) return sender(match);
  }
  if (source === "cron") return { type: "cron", id: chatId ? chatId.split(":")[0]! : null };
  if (OWNER_SOURCES.has(source)) return { type: "user", id: source === "portal" ? "owner" : null };
  return null;
}

/** Fills the sender of user-role rows saved before messages recorded one. Runs once per database. */
export async function backfillMessageSenders(db: Kysely<Database>): Promise<void> {
  if (await db.selectFrom("kv").select("value").where("key", "=", DONE_KEY).executeTakeFirst()) return;
  // The release being replaced keeps writing during a handoff. Reading outside the write transaction and
  // writing in small batches lets each batch wait its turn instead of failing on a stale snapshot.
  let after = 0;
  for (;;) {
    const rows = await db
      .selectFrom("messages")
      .innerJoin("sessions", "sessions.id", "messages.session_id")
      .select(["messages.id as id", "sessions.source as source", "sessions.chat_id as chat_id", sql<string>`substr(messages.content, 1, 400)`.as("head")])
      .where("messages.role", "=", "user")
      .where("messages.sender_type", "is", null)
      .where("messages.id", ">", after)
      .orderBy("messages.id")
      .limit(BATCH)
      .execute();
    if (rows.length === 0) break;
    after = Number(rows[rows.length - 1]!.id);
    await db.transaction().execute(async (trx) => {
      for (const row of rows) {
        const sender = senderFromText(row.head ?? "", row.source, row.chat_id);
        if (!sender) continue;
        await trx.updateTable("messages").set({ sender_type: sender.type, sender_id: sender.id }).where("id", "=", row.id).where("sender_type", "is", null).execute();
      }
    });
  }
  await db.insertInto("kv").values({ key: DONE_KEY, value: String(Date.now()) }).onConflict((oc) => oc.column("key").doNothing()).execute();
}
