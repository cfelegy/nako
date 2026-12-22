/** Pass Discord session state to the next worker so it can request a resume on reconnect. */
import { z } from "zod";
import { defineModule, type ModuleActions, type ModuleChat } from "../api.ts";
import { resolveDiscordAccount, type DiscordOptions, type DiscordSession, DiscordTransport, discordGuestHint, discordSenderHint } from "./transport.ts";

const guestChat = (ctx: ModuleActions, chat: ModuleChat) => chat.source === "discord" &&
  (!chat.userId || chat.userId !== ctx.settings.my_account ||
    !(chat.chatId?.endsWith(`:owner:${chat.userId}`) || chat.chatId?.endsWith(`:owner-channel:${chat.userId}`)));

/** `connection` points the bot at another Discord, like a test's. */
export function createDiscord(connection: Pick<DiscordOptions, "gatewayUrl" | "apiUrl" | "fetch"> = {}) {
  return defineModule({
    name: "discord",
    title: "Discord",
    settings: z.object({
      my_account: z.string().regex(/^(?:[0-9]{17,20})?$/).default("").meta({ label: "My account", kind: "text" }),
    }),
    account: (ctx, id) => resolveDiscordAccount(connection, ctx.env("DISCORD_BOT_TOKEN"), id),
    prompt: async (ctx, chat) => {
      if (chat.source !== "discord") return undefined;
      return [discordSenderHint, guestChat(ctx, chat) ? discordGuestHint : ""].filter(Boolean).join("\n\n");
    },
    restricted: guestChat,
    start: async (ctx) => {
      const token = ctx.env("DISCORD_BOT_TOKEN");
      if (!token) throw new Error("set DISCORD_BOT_TOKEN in .env");
      let transport: DiscordTransport | null = null;
      const link = ctx.connect("discord", {
        deliver: (to, text) => transport!.deliver(to.chatId, text),
        verifyRequest: destination => transport!.verifyRequest(destination),
        replyToRequest: reply => transport!.replyToRequest(reply),
        sink: (chatId, replyTo) => transport!.resumeSink(chatId, replyTo),
        directMessage: (id) => transport!.directMessage(id),
        sendDirectText: (user, text, id, verify) => transport!.sendDirectText(user, text, id, verify),
        dmChannel: (chatId) => chatId.split(":")[0] || null,
        channelName: (channel) => transport!.channelName(channel),
      });
      transport = new DiscordTransport({ ...ctx, bot: link.bot }, { ...connection, token, myAccount: ctx.settings.my_account, homeChannel: ctx.env("DISCORD_HOME_CHANNEL") ?? null });
      const session = ctx.resumed<DiscordSession>();
      transport.resume(session);
      console.log(session ? "discord: resuming the session" : "discord: connecting");
      return { stop: () => transport.stop(), suspend: () => transport.suspend() };
    },
  });
}

export const discord = createDiscord();
