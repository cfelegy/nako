import { z } from "zod";
import { PlatformLog, type LogRow } from "../../../../agent/src/db/platform-log.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { headTail } from "../../../../agent/src/tools/shared.ts";

const KINDS = ["message", "edited", "deleted", "decision", "sent", "reaction_added", "reaction_removed"] as const;

/** A row as the model reads it: no empty fields, and long text kept to its head and tail. */
function readable(row: LogRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) if (value !== null && value !== false) out[key] = key === "text" ? headTail(String(value), 4000).text : value;
  return out;
}

/** Reads a Slack channel's or thread's recent messages straight from Slack; null when Slack isn't connected. */
export type SlackHistory = (channel: string, thread: string | undefined, limit: number) => Promise<unknown[]> | null;

/** Read logged Slack and Discord activity, with a Slack history fallback for unlogged conversations. */
export function createMessageLogTools(store: SessionStore, slackHistory?: SlackHistory): RegisteredTool[] {
  const log = new PlatformLog(store);
  return [
    defineTool({
      name: "message_log",
      description:
        "Read the log of everything seen and done on Slack and Discord: every message in channels the bot is in (answered or not), what the bot decided about each and why, " +
        "every message it posted (replies, cron, send_message), edits, deletes, and every reaction. Use this instead of fetching Slack history. " +
        "Filter by platform, channel, thread (a thread's ts), user, kinds, text (substring), since/until (unix seconds); newest first, page back with before=<last id>. " +
        "Pass message_id with platform and channel to get one message with its edits, decisions, replies and reactions. " +
        "Rows marked backfilled were rebuilt from Slack history: their time is the message's own and their reactions are as they stood then, with no removals. " +
        "When the log has nothing for a Slack channel or thread (history from before logging started), it reads Slack instead and says so with source: \"slack\".",
      parameters: z.object({
        platform: z.enum(["slack", "discord"]).optional(),
        channel: z.string().optional(),
        thread: z.string().optional().describe("Slack thread ts: the thread's parent and its replies"),
        message_id: z.string().optional().describe("With platform and channel: everything about this one message"),
        user: z.string().optional(),
        kinds: z.array(z.enum(KINDS)).optional(),
        text: z.string().optional(),
        since: z.number().optional(),
        until: z.number().optional(),
        before: z.number().int().optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      execute: async (args) => {
        if (args.message_id) {
          if (!args.platform || !args.channel) return { error: "message_id needs platform and channel" };
          return { source: "log", rows: (await log.message(args.platform, args.channel, args.message_id)).map(readable) };
        }
        // Keep non-chat events such as GitHub PRs out of the default query.
        const rows = await log.query({ ...args, platform: args.platform ?? ["slack", "discord"] });
        const result: Record<string, unknown> = { source: "log", rows: rows.map(readable) };
        if (rows.length === args.limit) result.before = rows.at(-1)!.id;
        if (rows.length > 0 || args.platform !== "slack" || !args.channel) return result;
        // Fall back to Slack only if the log has no rows for this channel or thread, not just no matches.
        const anything = await log.query({ platform: "slack", channel: args.channel, thread: args.thread, limit: 1 });
        if (anything.length > 0) return result;
        const messages = slackHistory?.(args.channel, args.thread, args.limit);
        return messages ? { source: "slack", messages: await messages } : result;
      },
    }),
  ];
}
