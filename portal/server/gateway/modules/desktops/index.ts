import { z } from "zod";
import { type DesktopManager, type DesktopStatus, type ModuleActions, checkDesktopVaultToken, createDesktopTools, markVaultDesktop, vaultDesktop, defineModule, desktopManager, desktopVaultToken, portalLoopback, provisionNakopass, reapDesktops, viewDesktop } from "../api.ts";

const Name = z.string();

// Desktops an owner opened get Nakopass, signed in, as soon as their Chrome answers.
async function nakopass(ctx: ModuleActions, manager: DesktopManager, status: DesktopStatus) {
  const portalUrl = ctx.portalDir && portalLoopback(ctx.portalDir);
  if (!portalUrl || !vaultDesktop(manager, status) || status.state !== "running") return;
  try {
    const version = await (await fetch(`${status.cdp}/json/version`, { signal: AbortSignal.timeout(3000) })).json() as { webSocketDebuggerUrl?: string };
    if (version.webSocketDebuggerUrl) await provisionNakopass(version.webSocketDebuggerUrl, { portalUrl, vaultToken: desktopVaultToken(manager, status) });
  } catch (error) {
    console.warn(`desktops: Nakopass on ${status.name} failed:`, error instanceof Error ? error.message : error);
  }
}

export const desktops = defineModule({
  name: "desktops",
  title: "Desktops",
  settings: z.object({}),
  tools: (ctx) => createDesktopTools({
    rootHome: ctx.rootHome,
    chats: ctx.chatLiveness,
    opened: (manager, desk) => nakopass(ctx, manager, desk),
    config: async () => {
      // A turn can still hold the tool after the module is switched off.
      const config = await ctx.config();
      if (!config.modules?.desktops?.enabled) throw new Error("Desktops is off");
      return config;
    },
  }),
  methods: (ctx, config) => {
    const manager = desktopManager(config, ctx.rootHome);
    const action = async (method: "stop" | "purge", value: unknown) => {
      const name = Name.parse(value);
      if (!manager.read(name)) throw new Error("No desktop with that name");
      await manager[method](name);
      return null;
    };
    return {
      list: () => manager.statuses(),
      chat: (platform, chat, session, capture) => manager.forChat(
        Name.parse(platform), Name.parse(chat), Name.parse(session), capture === true, ctx.chatLiveness,
      ),
      open: async (value, createOnly) => {
        // Portal's desktop routes are owner-only, so this open is the owner's.
        const opened = await manager.open(Name.parse(value), null, { createOnly: createOnly === true });
        markVaultDesktop(manager, opened);
        await nakopass(ctx, manager, opened);
        return opened;
      },
      stop: (value) => action("stop", value),
      purge: (value) => action("purge", value),
      view: (name, request) => viewDesktop(manager, Name.parse(name), request),
      preview: (value) => manager.preview(Name.parse(value)),
      vault_check: (token) => checkDesktopVaultToken(manager, z.string().parse(token)),
    };
  },
  start: async (ctx) => {
    // Chrome forgets unpacked extensions when it restarts inside a running desktop.
    ctx.every(5_000, async () => {
      const config = await ctx.config();
      if (!config.modules?.desktops?.enabled) return;
      const manager = desktopManager(config, ctx.rootHome);
      for (const status of await manager.statuses()) await nakopass(ctx, manager, status);
    });
    ctx.every(5 * 60_000, async () => {
      const config = await ctx.config();
      if (!config.modules?.desktops?.enabled) return;
      const { stopped, purged } = await reapDesktops(desktopManager(config, ctx.rootHome), ctx.chatLiveness);
      if (stopped.length) console.log(`desktops: stopped idle ${stopped.join(", ")}`);
      if (purged.length) console.log(`desktops: purged ${purged.join(", ")} (their chats ended)`);
    });
    return {};
  },
});
