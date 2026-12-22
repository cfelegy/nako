/**
 * Portal server assembly: wires one Store, the Hub, the gateway WebSocket link,
 * all public HTTP/WS routes, and the loopback control API.
 */
import type { Server } from "bun";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attachmentsDir, type SessionReads, type SessionRow } from "../../agent/src/state.ts";
import { LinkConnectionError } from "../protocol/portal-peer.ts";
import { PhoneAlerts } from "./alerts.ts";
import { Pusher, Vapid } from "./auth/push.ts";
import { chatRefsForHub, type ChatRefs } from "./chat-refs.ts";
import { BadRequestError, GatewayTimeoutError } from "./errors.ts";
import type { Hub as HubApi } from "./hub/api.ts";
import { Hub, NEEDS_YOU, WORKING } from "./hub/hub.ts";
import { GatewayLink, type GatewaySocket } from "./hub/link.ts";
import { LocationTracker, locationRoutes } from "./location.ts";
import { Ceremonies, loginRoutes as authLoginRoutes } from "./login.ts";
import { Environments } from "./machine/environments.ts";
import { MachineLoad } from "./machine/machine_load.ts";
import { MachineOps } from "./machine/machine_ops.ts";
import { ReleaseUpdate } from "./machine/release_update.ts";
import { Offline } from "./overview/offline.ts";
import { GroupInspector, previewHostsFor } from "./overview/overview.ts";
import { checkRoutes } from "./contracts/index.ts";
import { keepClose, portal, portalOrigin, requireLogin, type Handler } from "./reply.ts";
import { accountRoutes } from "./routes/account.ts";
import { agentRoutes } from "./routes/agent.ts";
import { groupHandlers, groupRoutes } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import { machineRoutes } from "./routes/machines.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { memberRoutes } from "./routes/member.ts";
import { messageRoutes } from "./routes/messages.ts";
import { miscRoutes } from "./routes/misc.ts";
import { ownerRoutes, restartPanel } from "./routes/owner.ts";
import { providersRoutes } from "./routes/providers.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { servicesRoutes, workRoutes } from "./routes/services.ts";
import { ShownFiles, fileRoutes, sessionWriteRoutes, sessionsRoutes } from "./routes/sessions.ts";
import { signupRoutes } from "./routes/signup.ts";
import { staticRoutes } from "./routes/static.ts";
import { authorizeRoutes, ownerChat, userRoutes } from "./routes/users.ts";
import { transcriptionQueue, voiceRoutes } from "./routes/voice.ts";
import { Sockets, loginRoutes as wsLoginRoutes, socketRoutes } from "./routes/ws.ts";
import { StateDbPool } from "./state-db.ts";
import type { Store } from "./store/store.ts";
import { Dictation } from "./voice/dictation.ts";
import { Voice } from "./voice/voice.ts";
import { WakeAlarm, wakeRoutes } from "./wake.ts";

export type PortalConfig = {
  data: string;
  origin: string;
  contact?: string;
  home?: string | null;
  webRoot?: string | null;
  environmentsCommand?: string | null;
  environmentsStopCommand?: string | null;
  hexCommand?: string | string[] | null;
  hermes?: unknown[] | null;
  agent?: string | null;
};

export type PortalOptions = {
  clock?: () => number;
  callTimeoutMs?: number;
};

function gatewayChanged(hub: Hub, stateDb: StateDbPool, inspector: GroupInspector, ops: MachineOps, shown: ShownFiles, chatRefs: ChatRefs) {
  return async (connected: boolean) => {
    shown.clear();
    chatRefs.clear();
    inspector.reset();
    void ops.gatewayChanged(connected)?.catch((error) => console.warn("portal: reading the agent version failed:", error));
    if (connected) {
      hub.connected = true;
      try {
        await chatRefs.migrate(await stateDb.portalState());
      } catch (error) {
        console.warn("portal: migrating stored chat refs failed:", error);
      }
      const before = hub.turnEpoch;
      try {
        const turns = await hub.backend("active_turns");
        if (Array.isArray(turns)) await hub.reconcileTurns(turns, before);
      } catch (error) {
        if (!(error instanceof BadRequestError && error.message === "no such call: active_turns")) {
          console.warn("portal: syncing active turns failed:", error);
        }
      }
      await hub.broadcast({ kind: "hub.connected", hermes: hub.hermesBuild });
      return;
    }
    hub.connected = false;
    hub.running.clear();
    hub.turnSessions.clear();
    hub.commandTurns.clear();
    hub.startedIn.clear();
    hub.progress.clear();
    hub.queued.clear();
    hub.requests.clear();
    for (const [session, status] of [...hub.status]) {
      if (status !== WORKING && status !== NEEDS_YOU) continue;
      hub.status.delete(session);
      await hub.broadcast({ kind: "status", session, status: null, unread: false });
    }
    await hub.broadcast({ kind: "hub.disconnected" });
  };
}

export function createPortal(config: PortalConfig, store: Store, options: PortalOptions = {}) {
  const origin = portalOrigin(config.origin);
  const home = config.home || dirname(config.data);
  const clock = options.clock ?? (() => Date.now() / 1000);
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";

  const pusher = new Pusher(undefined, store, new Vapid(join(config.data, "vapid.pem"), config.contact ?? ""));
  const phoneAlerts = new PhoneAlerts(clock);
  const hub = new Hub(async () => null, {
    alert: (session, title, text) => {
      hub.spawn(async () => {
        if (!ownerChat(await (await stateDb.sessions()).getSession(session))) return;
        phoneAlerts.send(session, title, text);
        await pusher.notify(title, text, session);
      });
    },
  });

  const link = new GatewayLink({
    defaultHome: home,
    callTimeoutMs: options.callTimeoutMs,
    timedOut: (method) => new GatewayTimeoutError(`${method} timed out`),
  });
  link.serve(hub);

  const activeHome = () => link.activeHome ?? home;
  const stateDb = new StateDbPool(activeHome, { clock, portalDb: store.db });
  const offline = new Offline(stateDb);

  async function offlineRead(session: string, read: (db: SessionReads, row: SessionRow) => Promise<unknown>) {
    try {
      const sessions = await stateDb.sessions();
      const row = await sessions.getSession(session);
      if (!ownerChat(row)) return null;
      return await read(sessions, row);
    } catch (error) {
      if (error instanceof LinkConnectionError) throw error;
      throw new LinkConnectionError("Paged offline history is unavailable for this store");
    }
  }

  link.offline = {
    thread_page: (session, before, since) => offlineRead(String(session), (db, row) =>
      db.threadPage(row, before === null ? null : Number(before), since === null ? null : Number(since))),
    thread_status: (session, last, tools) => offlineRead(String(session), async (db, row) => row.temporary ? null : db.threadStatus(row, Number(last), Number(tools))),
    chat_of: (session) => offline.chatOf(session),
    chats_of: (sessions) => offline.chatsOf(sessions),
    title_of: (session) => offline.titleOf(session),
    session_of: (chat) => offline.sessionOf(chat),
    sessions_of: (chats) => offline.sessionsOf(chats),
    search_sessions: (text) => offline.searchSessions(text),
  };

  const environments = config.environmentsCommand
    ? new Environments(config.environmentsCommand, { stopCommand: config.environmentsStopCommand ?? null })
    : null;
  const inspector = new GroupInspector(stateDb, { previewHosts: previewHostsFor(config.origin), ownHosts: [origin.hostname], clock });
  const load = new MachineLoad();
  const api = hub as unknown as HubApi;
  const chatRefs = chatRefsForHub(api);
  const groups = groupHandlers({ stateDb, hub: api, inspector, chatRefs, readOnly: false, clock });
  const shown = new ShownFiles(clock, () => attachmentsDir(activeHome()), async id => (await stateDb.sessions()).legacyUploads(id, activeHome()));
  const sockets = new Sockets(api);
  const location = new LocationTracker(store, api, clock);
  const wake = new WakeAlarm(store, clock);
  const ops = new MachineOps(config.data, home, config.hermes ?? null, api, { agentName: config.agent ?? null });
  void ops.refresh().catch((error) => console.warn("portal: reading the agent version failed:", error));
  const panel = restartPanel(store, api, ops);
  panel.lifecycle();
  link.onChange = gatewayChanged(hub, stateDb, inspector, ops, shown, chatRefs);

  const agent = {
    call: (method: string, ...args: unknown[]) => link.call(method, ...args),
    get online() {
      return link.connected;
    },
  };
  const ceremonies = new Ceremonies(clock);
  const dictation = new Dictation(store, { command: config.hexCommand });
  const transcribe = transcriptionQueue(dictation);

  const routes: Record<string, Handler> = {
    ...authLoginRoutes(store, config.origin, clock, ceremonies),
    ...signupRoutes(store, origin, ceremonies, stateDb),
    ...accountRoutes(store, origin, {
      hub: api,
      data: config.data,
      stateDb,
    }),
    ...userRoutes(store, origin, stateDb, sockets, activeHome),
    ...workRoutes(store, origin, stateDb, activeHome, api),
    ...secretsRoutes(store, origin, api),
    ...voiceRoutes(store, origin, config.data, agent, dictation, transcribe),
    ...agentRoutes(store, origin, agent.call),
    ...machineRoutes(store, origin, api),
    ...mcpRoutes(store, origin, api),
    ...providersRoutes(store, origin, api),
    ...servicesRoutes(store, origin, {
      environments,
      releaseUpdate: new ReleaseUpdate(),
      call: agent.call,
      offline,
    }),
    ...sessionsRoutes(store, origin, hub, shown, { stateDb, inspector, chatRefs }),
    ...fileRoutes(store, origin, hub, shown),
    ...wsLoginRoutes(store, origin, sockets),
    ...locationRoutes(store, origin, location),
    ...wakeRoutes(store, origin, wake, phoneAlerts),
    ...ownerRoutes(store, origin, {
      hub: api,
      panel,
      environments,
      machineLoad: load.available ? load : null,
    }),
    ...socketRoutes(store, origin, api, sockets, stateDb),
    ...sessionWriteRoutes(store, origin, hub),
    ...messageRoutes(store, origin, hub),
    ...miscRoutes(store, origin, api, {
      machineLoad: load.available ? load : null,
      voice: new Voice(store, join(config.data, "voice")),
      setThreadMeta: groups.setThreadMeta,
    }),
    ...groupRoutes(groups, (request) => requireLogin(store, request, cookie)),
    ...staticRoutes({
      webRoot: config.webRoot ?? fileURLToPath(new URL("../web-dist", import.meta.url)),
    }),
  };

  checkRoutes(routes);
  authorizeRoutes(store, cookie, stateDb, sockets, routes, memberRoutes(store, origin, api, stateDb, activeHome));
  const handler = portal(origin, routes);

  function serveLocal(port: number) {
    const token = readFileSync(join(config.data, "local-token"), "utf8").trim();
    let server: Server<GatewaySocket> | undefined;
    const gateway: Handler = (request) => link.handle(request, server!) as Response;
    const app = localApp(token, { stateDb, hub: api, groups, chatRefs, gateway, location, wake, transcribe, accounts: () => store.accounts() });
    server = Bun.serve<GatewaySocket>({
      hostname: "127.0.0.1",
      port,
      fetch: async (request) => keepClose(request, await app(request)),
      websocket: link.websocket,
    });
    return server;
  }

  return {
    hub,
    link,
    agent,
    dictation,
    routes,
    handler,
    serveLocal,
    shown,
    sockets,
    stateDb,
    close: () => {
      void dictation.close();
      stateDb.close();
    },
  };
}
