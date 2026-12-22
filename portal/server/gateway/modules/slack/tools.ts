/** What the agent can do in Slack besides posting: edit or delete the bot's messages, and download files people posted. */
import { join } from "node:path";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../api.ts";
import type { SlackTransport } from "./transport.ts";

const Blocks = z.array(z.record(z.string(), z.unknown())).optional()
  .describe("Slack only: Block Kit blocks to post as one message (e.g. a data_visualization chart); `message` becomes the notification fallback. Markdown tables need no blocks.");

/** A Slack target, `slack:<channel>` or `slack:<channel>:<thread_ts>`, as its channel. */
function slackChannel(target: string): string {
  const [platform, channel] = target.trim().split(":");
  if (platform !== "slack" || !channel) throw new Error("target must be slack:<channel_id>");
  return channel;
}

export function createSlackTools(slack: () => Pick<SlackTransport, "update" | "remove" | "downloadFile"> | null): RegisteredTool[] {
  const connected = () => {
    const actions = slack();
    if (!actions) throw new Error("Slack isn't connected");
    return actions;
  };
  return [
    defineTool({
      name: "slack_message",
      description:
        "Edit or delete a message the bot already posted in Slack, through the connector. action 'edit' replaces its text with new markdown (converted like send_message, tables included; optional blocks), 'delete' removes it. Use edit to fix or extend a sent message instead of posting a second one.",
      parameters: z.object({
        action: z.enum(["edit", "delete"]),
        target: z.string().min(1).describe("slack:<channel_id>"),
        ts: z.string().min(1).describe("The message's ts, from send_message or the channel history"),
        message: z.string().optional(),
        blocks: Blocks,
      }),
      execute: async (args) => {
        const channel = slackChannel(args.target);
        if (args.action === "delete") {
          await connected().remove(channel, args.ts);
          return { ok: true, deleted: args.ts };
        }
        if (!args.message?.trim() && !args.blocks?.length) return { error: "edit needs a message" };
        await connected().update(channel, args.ts, args.message ?? "", args.blocks);
        return { ok: true, edited: args.ts };
      },
    }),
    defineTool({
      name: "slack_file_download",
      description: "Download a file someone posted in Slack (its file id like F0123, or its url_private_download) with the bot's access. Returns the local path; open images with vision_analyze.",
      parameters: z.object({ file: z.string().min(1) }),
      execute: async (args, ctx) => ({ ok: true, path: await connected().downloadFile(args.file.trim(), join(ctx.rootHome, "attachments", "slack")) }),
    }),
  ];
}
