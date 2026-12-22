/** The Portal application host: messaging, transports, modules and scheduling, run by the gateway's newest Nako. */
import { processResult } from "./delegation/continuations.ts";
import { isOwnerChat } from "./delegation/policy.ts";
import { type CronJob as SchedulerCronJob, CronScheduler, type Deliverer } from "./cron/scheduler.ts";
import { stopDriveCycles } from "./docs/drive-cycle.ts";
import type { GatewayState } from "./handover.ts";
import type { RequestAudience } from "./modules/api.ts";
import { type HandedOver, ModuleHost } from "./modules/host.ts";
import { MODULES } from "./modules/index.ts";
import type { PortalOptions } from "./facade.ts";
import { platformChat, type ActiveTurnSnapshot, type NakoRuntime, type TurnSink } from "./runtime.ts";
import { SkillsStore } from "../../../agent/src/skills/store.ts";
import type { ProcessExit } from "../../../agent/src/tools/terminal.ts";
import { makePortalCaller } from "./tools/groups.ts";
import { PortalLink } from "./transports/portal-link.ts";

function originTarget(platform: string, id?: string) {
  const chatId = platformChat(platform) ? id?.replace(/:owner(?:-channel)?:[A-Z0-9]+$/, "") : id;
  return chatId ? `${platform}:${chatId}` : platform;
}

/** Sends a message to a platform's chat, as the send_message tool asks. */
function messageSender(deliverers: () => Record<string, Deliverer>, portalLink: () => PortalLink | null, modules: () => ModuleHost) {
  return async (args: { target: string; message: string; blocks?: Array<Record<string, unknown>>; platform?: string; chatId?: string }, options?: { displayOnly?: boolean }) => {
    const raw = args.target.trim();
    const resolved = raw === "origin" && args.platform ? originTarget(args.platform, args.chatId) : raw;
    const colon = resolved.indexOf(":");
    const platform = colon === -1 ? resolved : resolved.slice(0, colon);
    const rest = colon === -1 ? null : resolved.slice(colon + 1) || null;
    const portal = portalLink();
    if (platform === "portal") {
      if (!portal) throw new Error("Portal isn't connected");
      const chat = await portal.post(rest ?? "inbox", args.message, options);
      return { ok: true, platform: "portal", chat_id: chat };
    }
    const deliver = deliverers()[platform];
    if (!deliver) throw new Error(`${platform} isn't connected`);
    const threadColon = platform === "slack" && rest ? rest.indexOf(":") : -1;
    const chatId = threadColon > 0 && rest ? rest.slice(0, threadColon) : rest;
    const threadId = threadColon > 0 && rest ? rest.slice(threadColon + 1) : null;
    if (platform === "slack") {
      // Straight to the connector, so the caller gets the ts values it needs to edit the message later.
      const ts = await modules().deliver(platform, { chatId, threadId }, args.message, args.blocks);
      return { ok: true, platform, chat_id: chatId, ts };
    }
    await deliver({ platform, chatId, threadId }, args.message, {
      id: "send_message",
      schedule: { kind: "once", run_at: new Date().toISOString() },
    });
    return { ok: true, platform, chat_id: chatId };
  };
}

type SendMessage = ReturnType<typeof messageSender>;

/** Tells a chat its background job ended: the notice joins a running turn, or starts one. A chat with nowhere to reply (a cron run) is skipped. */
async function tellChat(runtime: NakoRuntime, resumeSink: (platform: string, chatId: string) => TurnSink | undefined, exit: ProcessExit): Promise<void> {
  if (exit.coworkerOrigin) return processResult(runtime, exit);
  // Retiring gateways may not send an account id. Only resume owner sessions without a verified origin.
  if (exit.accountId !== undefined && exit.accountId !== "default") return;
  const session = await runtime.store.liveSession(exit.sessionId);
  if (!session || session.account_id !== "default" || session.user_id === "member" || session.ended_at !== null) return;
  const { source: platform, chat_id: chatId } = session;
  if (!chatId || platform !== exit.platform || chatId !== exit.chatId) return;
  const sink = resumeSink(platform, chatId);
  if (!sink) return;
  if (platformChat(platform) && !await isOwnerChat(runtime.store, session)) return;
  await runtime.handleInbound({ platform, chatId, chatType: session.chat_type ?? undefined, userId: session.user_id, text: exit.text, trigger: "process", sender: { type: "process", id: exit.processId } }, sink);
}

type TransportOptions = {
  values: { "no-portal"?: boolean };
  env: Record<string, string | undefined>;
  portalDir: string;
  deliverers: Record<string, Deliverer>;
  gatewayState: () => GatewayState;
  activeTurns: () => Promise<ActiveTurnSnapshot[]>;
  handoff: () => Promise<GatewayState>;
  modules: ModuleHost;
};

/** Builds the configured transports without connecting them; only the newest Nako connects. */
function makeTransports(runtime: NakoRuntime, options: TransportOptions) {
  const { values, env, portalDir, deliverers } = options;
  let portal: PortalLink | null = null;
  if (!values["no-portal"]) {
    const link = new PortalLink(runtime, { portalDir, localUrl: env.NAKO_ROUTER_URL, token: env.NAKO_ROUTER_KEY, gatewayState: options.gatewayState, activeTurns: options.activeTurns, handoff: options.handoff, modules: options.modules });
    if (link.target()) {
      portal = link;
      deliverers.portal = async (to, text) => {
        await link.post(to.chatId ?? "inbox", text);
      };
    } else {
      console.log("portal: the portal dir has no local-url or local-token; not connecting");
    }
  }

  return { portal };
}

function makeModules(runtime: NakoRuntime, noDocSync: boolean, portalDir: string, sendMessage: SendMessage, off: string[]): ModuleHost {
  return new ModuleHost({
    runtime,
    modules: MODULES,
    noDocSync,
    off,
    portal: makePortalCaller(portalDir),
    portalDir,
    notify: async (text) => { await sendMessage({ target: "portal:inbox", message: text }); },
    post: async (target, message, options) => { await sendMessage({ target, message }, options); },
    judge: async ({ session, instructions, text }) => (await runtime.facade.judgeComment?.({ sessionId: session, instructions, text })) ?? null,
    providerAuth: (config) => runtime.facade.providerAuth?.(config),
  });
}

/** What the host asks of the gateway's handover chain; read lazily, since the chain is built around the host. */
export type HostGateway = {
  retired: () => boolean;
  state: () => GatewayState;
  activePortalTurns: () => Promise<ActiveTurnSnapshot[]>;
  handoffAgain: () => Promise<GatewayState>;
  cronElsewhere: (id: string) => boolean;
  /** Passes a process exit to the newest Nako of the chain. */
  toNewest: (exit: ProcessExit) => Promise<unknown>;
};

export type PortalHostOptions = {
  values: { "no-portal"?: boolean; "no-cron"?: boolean; "no-doc-sync"?: boolean; "no-discord"?: boolean; "no-slack"?: boolean };
  env: Record<string, string | undefined>;
  portalDir: string;
  gateway: HostGateway;
};

/** Builds the Portal application host for one gateway process; nothing connects or ticks until `takeIngress`. */
export function createPortalHost(runtime: NakoRuntime, options: PortalHostOptions) {
  const { values, env, portalDir, gateway } = options;
  const deliverers: Record<string, Deliverer> = {};
  // Platforms a module connects are reached through it, whenever it is connected.
  const liveDeliverers = (): Record<string, Deliverer> => ({ ...deliverers, ...Object.fromEntries(modules.platforms().map((name): [string, Deliverer] =>
    [name, async (to, text) => { await modules.deliver(name, to, text); }])) });
  const sendMessage = messageSender(liveDeliverers, () => portal, () => modules);
  const modules = makeModules(runtime, Boolean(values["no-doc-sync"]), portalDir, sendMessage, [...(values["no-discord"] ? ["discord"] : []), ...(values["no-slack"] ? ["slack"] : [])]);

  const skills = new SkillsStore(runtime.rootHome);
  const scheduler = new CronScheduler({
    rootHome: runtime.rootHome,
    deliverers: liveDeliverers,
    loadSkill: (name) => skills.view(name)?.content ?? null,
    onAttachToSession: async (target, text) => {
      // Portal already saved the message when it delivered it.
      if (!target.chatId || target.platform === "portal") return;
      const chat = await runtime.findChat(target.platform, target.chatId);
      if (chat) await runtime.store.appendMessage({ sessionId: chat.id, role: "assistant", content: text });
    },
    run: async (job, prompt) => {
      const out = await runtime.handleInbound({
        platform: "cron",
        chatId: `${job.id}:${Date.now()}`,
        sender: { type: "cron", id: job.id },
        title: job.name ?? job.id,
        text: prompt,
        workdir: job.workdir ?? undefined,
        preset: job.preset ?? undefined,
        model: job.model ?? undefined,
        provider: job.provider ?? undefined,
        enabledToolsets: job.enabled_toolsets ?? undefined,
        reasoningEffort: job.reasoning_effort ?? undefined,
      });
      return { text: out.text, ok: out.outcome === "success" };
    },
    skip: (id) => gateway.cronElsewhere(id),
  });
  const { portal } = makeTransports(runtime, {
    values, env, portalDir, deliverers, modules,
    gatewayState: gateway.state, activeTurns: gateway.activePortalTurns, handoff: gateway.handoffAgain,
  });

  const resumeSink = (platform: string, chatId: string, replyThread?: string | null, accountId = "default", workspace?: RequestAudience["workspace"]) => {
    if (platform === "portal") return portal?.sinkFor(chatId, accountId);
    return accountId === "default" ? modules.sink(platform, chatId, replyThread, workspace) : undefined;
  };

  runtime.workSink = resumeSink;
  runtime.verifyRequest = modules.verifyRequest.bind(modules);

  const startBackground = (handedOver?: HandedOver) => {
    if (!values["no-cron"]) {
      scheduler.start();
      const enabled = scheduler.listJobs().filter((j) => j.enabled !== false).length;
      console.log(`cron: ${enabled} enabled jobs`);
    }
    modules.start(handedOver);
  };

  const stopBackground = () => {
    scheduler.stop();
    modules.stop();
  };

  // A job is no longer running while its notice is still in transit or opening a turn.
  let notices = 0;
  const notifyChat = (exit: ProcessExit) => {
    notices++;
    const relay = gateway.retired() && !runtime.turns().some(turn => turn.session === exit.sessionId);
    const sent = relay ? gateway.toNewest(exit) : tellChat(runtime, resumeSink, exit);
    sent.catch((error: unknown) => console.error(`terminal: couldn't tell ${exit.chatId} its process ended`, error))
      .finally(() => { notices--; });
  };

  return {
    portal,
    modules,
    resumeSink,
    /** Tells a chat this process runs that its background job ended. */
    tellChat: notifyChat,
    jobsBusy: () => notices > 0 || runtime.facade.hasRunningProcesses?.() === true,
    /** The Portal application's side of the agent facade. */
    facadeOptions: (): PortalOptions => ({
      portalDir,
      moduleMcp: (config) => modules.mcp(config),
      onSendMessage: sendMessage,
      moduleTools: (config) => modules.tools(config),
      modules,
      slackHistory: (channel, thread, limit) => modules.history("slack", channel, thread, limit),
      runCronJob: (job) => scheduler.runJob(job as unknown as SchedulerCronJob),
      onProcessExit: notifyChat,
    }),
    status: {
      portal: () => portal?.connected ?? false,
      discord: () => modules.platforms().includes("discord"),
      slack: () => modules.platforms().includes("slack"),
      cronJobs: () => values["no-cron"] ? 0 : scheduler.listJobs().length,
    },
    cronRunning: () => scheduler.running(),
    /** Starts the clocks and the modules (with what the last Nako's handed over); the gateway owns the Portal link's dialing. */
    takeIngress: (handedOver: HandedOver) => startBackground(handedOver),
    /** Stops the clocks, and suspends the modules so the newer Nako resumes what they hand over (Discord's session). */
    dropIngress: () => {
      const handedOver = modules.suspend();
      stopBackground();
      return handedOver;
    },
    stopBackground,
    async close() {
      await Promise.all([portal?.stop(), stopDriveCycles()]);
    },
  };
}

export type PortalHost = ReturnType<typeof createPortalHost>;
