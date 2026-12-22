import type { AccessStore } from "../../../agent/src/db/access.ts";
import type { ToolContext } from "../../../agent/src/providers/types.ts";
import { lockSeat, privateAccess, sharedGeneration } from "./desktops/privacy.ts";
import { reportDesktopPointer } from "./desktops/pointer.ts";
import { assertDesktopAccess } from "./desktops/manager.ts";
import { assertVaultDesktopAccess } from "./desktops/nakopass.ts";
import { chatLiveness, desktopManager } from "./desktops/reaper.ts";
import { BrowserSessions, createBrowserTools } from "./tools/browser.ts";
import { createBrowserAuthTools } from "./auth/tools.ts";
import { createComputerUseTools } from "./tools/computer_use.ts";
import { type BuiltinTools, type CoreToolDeps, createCoreTools, registerBuiltinTools } from "../../../agent/src/tools/core.ts";
import { type CronJob, createCronTools } from "./tools/cron.ts";
import { portalContextPolicy } from "./context.ts";
import { createGroupTools, type PortalApiCall } from "./tools/groups.ts";
import { createLocationTools } from "./tools/location.ts";
import { createMessageLogTools, type SlackHistory } from "./tools/message-log.ts";
import { createMessagingTools, type SendMessageFn } from "./tools/messaging.ts";
import type { RegisteredTool } from "../../../agent/src/tools/registry.ts";
import { createWakeTools } from "./tools/wake.ts";

/** Portal tools that load on demand through tool_search instead of being sent with every request. */
const DEFERRED = new Set([
  "browser_vault",
  "browser_list_logins",
  "browser_sign_in",
  "browser_register_passkey",
  "computer_use",
  "message_log",
  "send_message",
  "slack_message",
  "slack_file_download",
  "group_list",
  "group_overview",
  "group_create",
  "group_update",
  "group_thread_update",
  "group_delete",
  "group_add",
  "group_remove",
  "user_location",
  "wake_owner",
  "cronjob_manage",
]);

/** What the Portal application supplies on top of the core tools: identities, integrations, messaging and scheduling. */
export type PortalToolDeps = {
  access?: AccessStore;
  portalDir?: string;
  portalApiCall?: PortalApiCall;
  onSendMessage?: SendMessageFn;
  slackHistory?: SlackHistory;
  runCronJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
};

/** Browser and computer use: integrations the Portal machine provides. */
function integrationTools(core: CoreToolDeps, browserSessions: BrowserSessions): RegisteredTool[] {
  const browserCfg = core.config?.browser ?? {};
  const chats = core.sessions && chatLiveness(core.sessions);
  const desktopEndpoint = async (name: string, ctx: ToolContext) => {
    const config = core.liveConfig ? await core.liveConfig() : core.config;
    if (!config?.modules?.desktops?.enabled) throw new Error("Desktops is off");
    const manager = desktopManager(config, core.rootHome);
    const desk = manager.read(name);
    if (!desk) return null;
    await assertDesktopAccess(desk, ctx.sessionId, chats, manager);
    assertVaultDesktopAccess(manager, desk, ctx);
    manager.touch(name, ctx);
    const reportPointer = (x: number, y: number, width: number, height: number) => {
      reportDesktopPointer(manager.root, desk.name, manager.viewerInstance(desk), x, y, width, height);
    };
    const held = privateAccess(manager, desk, ctx.sessionId);
    if (held) {
      const acquire = () => {
        const now = manager.read(name);
        if (!now || now.instance !== desk.instance || !held.check()) throw new Error("Desktop changed");
        return { release: () => {}, disconnect: true };
      };
      return { endpoint: `http://127.0.0.1:${desk.cdpPort}`, instance: `${desk.instance}-private-${held.generation}`, acquire, reportPointer };
    }
    const generation = sharedGeneration(desk);
    const instance = generation ? `${desk.instance}-${generation}` : desk.instance ?? "legacy";
    const acquire = () => {
      const release = lockSeat(manager, desk);
      try {
        const now = manager.read(name);
        if (!now || now.instance !== desk.instance || sharedGeneration(now) !== generation) throw new Error("Desktop changed");
        return release && { release, disconnect: !!generation };
      } catch (error) { release?.(); throw error; }
    };
    return { endpoint: `http://127.0.0.1:${desk.cdpPort}`, instance, acquire, reportPointer };
  };
  return [
    ...createBrowserTools({
      rootHome: core.rootHome,
      vault: core.vault,
      sessions: browserSessions,
      endpoint: typeof browserCfg.cdp_url === "string" ? browserCfg.cdp_url : undefined,
      chromePath: typeof browserCfg.chrome_path === "string" ? browserCfg.chrome_path : undefined,
      desktopEndpoint,
    }),
    ...createBrowserAuthTools({
      rootHome: core.rootHome,
      vault: core.vault,
      getConfig: async () => (core.liveConfig ? await core.liveConfig() : core.config),
      chats,
    }),
    ...createComputerUseTools({ rootHome: core.rootHome }),
  ];
}

function portalTools(portal: PortalToolDeps, core: CoreToolDeps): RegisteredTool[] {
  const out: RegisteredTool[] = [...createCronTools({ rootHome: core.rootHome, runJob: portal.runCronJob, listPresets: core.listPresets })];
  const { sessions } = core;
  if (sessions) out.push(...createMessageLogTools(sessions, portal.slackHistory));
  if (portal.onSendMessage) out.push(...createMessagingTools(portal.onSendMessage));
  if (portal.portalDir || portal.portalApiCall) {
    const portalDeps = { portalDir: portal.portalDir ?? "", call: portal.portalApiCall, sessions };
    out.push(...createGroupTools(portalDeps), ...createLocationTools(portalDeps), ...createWakeTools(portalDeps));
  }
  return out;
}

/** A tools factory for the gateway: the core tools plus whatever the Portal supplies. */
export function createPortalToolsFactory(portal: PortalToolDeps): (deps: CoreToolDeps) => BuiltinTools {
  return (deps) => {
    const tools = createCoreTools({ ...deps, contextPolicy: portalContextPolicy(deps.sessions, portal.access) });
    const browserSessions = new BrowserSessions();
    registerBuiltinTools(tools.registry, [...integrationTools(deps, browserSessions), ...portalTools(portal, deps)], DEFERRED);
    return {
      ...tools,
      shutdown: () => {
        tools.shutdown();
        browserSessions.closeAll();
      },
    };
  };
}
