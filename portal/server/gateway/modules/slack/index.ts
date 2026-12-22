/** Talks with people on Slack over Socket Mode. */
import { z } from "zod";
import { defineModule, type ModuleActions, type ModuleChat, slackSenderHint, slackSettings, slackSilenceHint } from "../api.ts";
import { createSlackTools } from "./tools.ts";
import { resolveSlackAccount, type SlackOptions, SlackTransport } from "./transport.ts";

const guestChat = (ctx: ModuleActions, chat: ModuleChat) => chat.source === "slack" &&
  (!chat.userId || chat.userId !== ctx.settings.my_account ||
    !(chat.chatId?.endsWith(`:owner:${chat.userId}`) || chat.chatId?.endsWith(`:owner-channel:${chat.userId}`)));

/** `connection` points the bot at another Slack, like a test's. */
export function createSlack(connection: Pick<SlackOptions, "apiUrl" | "fetch"> = {}) {
  /** The running connection used to edit and download; a retiring Nako keeps it to finish its turns. */
  let active: SlackTransport | null = null;
  return defineModule({
    name: "slack",
    title: "Slack",
    settings: z.object({
      my_account: z.string().regex(/^(?:[UW][A-Z0-9]+)?$/).default("").meta({ label: "My account", kind: "text" }),
    }),
    account: (ctx, id) => resolveSlackAccount(connection, ctx.env("SLACK_BOT_TOKEN"), id),
    tools: () => createSlackTools(() => active),
    restricted: guestChat,
    prompt: async (ctx, chat) => {
      if (chat.source !== "slack" || guestChat(ctx, chat)) return undefined;
      const slack = slackSettings(await ctx.config());
      return [slackSilenceHint, slackSenderHint, slack.append, slack.channelPrompts[(chat.chatId ?? "").split(":")[0]!]].filter(Boolean).join("\n\n");
    },
    start: async (ctx, preparing) => {
      const botToken = ctx.env("SLACK_BOT_TOKEN");
      const appToken = ctx.env("SLACK_APP_TOKEN");
      if (!botToken || !appToken) throw new Error("set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in .env");
      let transport: SlackTransport | null = null;
      const link = ctx.connect("slack", {
        deliver: (to, text, blocks) => transport!.send(to.chatId, text, to.threadId, blocks),
        verifyRequest: destination => transport!.verifyRequest(destination),
        replyToRequest: reply => transport!.replyToRequest(reply),
        sink: (chatId, replyThread, workspace) => transport!.resumeSink(chatId, replyThread, workspace),
        directMessage: (id) => transport!.directMessage(id),
        resolveRecipient: name => transport!.resolveRecipient(name),
        sendDirectText: (...args) => transport!.sendDirectText(...args),
        dmChannel: (chatId) => /^(D[A-Z0-9]+)(?::(?:owner|[a-f0-9]{32}(?::p[a-f0-9]{32})?:dm):[UW][A-Z0-9]+)?$/.exec(chatId)?.[1] ?? null,
        channelName: (channel) => transport!.channelName(channel),
        history: (channel, thread, limit) => transport!.history(channel, thread, limit),
      });
      const slack = new SlackTransport({ ...ctx, bot: link.bot }, {
        ...connection, botToken, appToken, myAccount: ctx.settings.my_account,
        homeChannel: ctx.env("SLACK_HOME_CHANNEL") ?? null,
        homeThread: ctx.env("SLACK_HOME_CHANNEL_THREAD_ID") ?? null,
        live: async () => slackSettings(await ctx.config()),
      });
      transport = slack;
      active = slack;
      console.log("slack: connecting");
      const resume = () => slack.activate(ctx.resumed<string[]>());
      if (preparing) await slack.prepare();
      else {
        resume();
        slack.start().catch((error: unknown) => console.error("slack: couldn't start", error));
      }
      return {
        checkReady: () => slack.checkReady(),
        activate: resume,
        stop: () => {
          slack.stop();
          if (active === slack) active = null;
        },
        suspend: () => slack.suspend(),
      };
    },
  });
}

export const slack = createSlack();
