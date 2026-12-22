import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import type { DiscordHost } from "../modules/discord/transport.ts";
import type { NakoRuntime } from "../runtime.ts";
import { teamDiscordToken, workspaceEnabled } from "../delegation/people.ts";

export async function bindDiscord(runtime: NakoRuntime, userId: string) {
  const bindings = new ChatBindings(runtime.store);
  const member = `member-${userId}`;
  await runtime.store.setKv(`portal:role:${member}`, "user");
  if (!await bindings.assign(member, "discord", userId)) throw new Error("Could not bind Discord user");
  return teamDiscordToken(await runtime.config.get(), userId, (await bindings.resolve("discord", userId))!.token);
}

/** What the Discord module's context gives its connection, straight over a runtime, for tests that never connect. */
export function discordHost(runtime: NakoRuntime): DiscordHost {
  const bindings = new ChatBindings(runtime.store);
  return {
    binding: async id => {
      const config = await runtime.config.get();
      if (!workspaceEnabled(config.slack) || !(await runtime.access.get("discord-users")).includes(id)) return null;
      return teamDiscordToken(config, id, (await bindings.resolve("discord", id))?.token);
    },
    containsCode: text => bindings.containsCode(text),
    config: () => runtime.config.get(),
    access: (list) => runtime.access.get(list),
    log: (event) => runtime.platformLog.record(event),
    inbound: (message, sink) => runtime.handleInbound(message, sink),
    votes: {
      cast: (vote) => runtime.votes.cast(vote),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    bot: (id) => runtime.gatewayView.knowBot("discord", id),
  };
}
