import { z } from "zod";
import { SLACK_NO_REPLY } from "../transports/slack-silence.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

export type SendMessageFn = (args: {
  target: string;
  message: string;
  mediaFiles?: string[];
  blocks?: Array<Record<string, unknown>>;
  sessionId: string;
  platform?: string;
  chatId?: string;
}) => Promise<Record<string, unknown>>;

const Blocks = z.array(z.record(z.string(), z.unknown())).optional()
  .describe("Slack only: Block Kit blocks to post as one message (e.g. a data_visualization chart); `message` becomes the notification fallback. Markdown tables need no blocks.");

/** Sends a message to another chat or platform (portal:new, portal:<chat>, portal:inbox, discord, slack:<channel>, origin). */
export function createMessagingTools(send: SendMessageFn): RegisteredTool[] {
  return [
    defineTool({
      name: "send_message",
      description:
        "Send a message to a connected platform or chat target: 'portal:new' (posts into a new portal chat but starts no agent turn; for a working thread use spawn_thread), 'portal:inbox', 'portal:<chat_id>' or 'portal:<session_id>' for an existing portal thread, 'discord', 'discord:<channel_id>', 'slack', 'slack:<channel_id>', 'slack:<channel_id>:<thread_ts>', or 'origin'. Write markdown; the connector converts it (Slack tables become table blocks). Optional media_files attaches local image/file paths. Slack returns the posted message ts values for slack_message edits. For Slack, if no message is warranted, skip the call or pass only NO_REPLY without attachments.",
      parameters: z.object({
        target: z.string().min(1),
        message: z.string(),
        media_files: z.array(z.string()).optional(),
        blocks: Blocks,
      }),
      execute: async (args, ctx) => {
        const text = [args.message, ...(args.media_files ?? []).map((p) => `MEDIA:${p}`)].filter(Boolean).join("\n");
        const target = args.target.trim();
        const platform = target === "origin" ? ctx.platform : target.split(":")[0];
        if (platform === "slack" && text.trim() === SLACK_NO_REPLY) return { ok: true, skipped: true };
        if (!text.trim() && !args.blocks?.length) return { error: "Message and media_files are both empty" };
        if (args.blocks?.length && platform !== "slack") return { error: "blocks only work for Slack targets" };
        return send({
          target: args.target,
          message: text,
          mediaFiles: args.media_files,
          blocks: args.blocks,
          sessionId: ctx.sessionId,
          platform: ctx.platform,
          chatId: ctx.chatId,
        });
      },
    }),
  ];
}
