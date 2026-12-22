/** Gateway daemon and router startup: API server, handover and the Portal application host. */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createAgentFacade } from "../facade.ts";
import { nextServiceRelease, readBuildInfo } from "../../../../agent/src/build-info.ts";
import { ensureRootDirs, getRootHome, loadEnv } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { callEndpoint, lockSupervisor, serveControl } from "../control.ts";
import { Handover } from "../handover.ts";
import type { HandedOver } from "../modules/host.ts";
import { startRouter } from "../router.ts";
import { createPortalHost } from "../host.ts";
import { type AgentRuntimeFacade, NakoRuntime } from "../runtime.ts";
import { createApi } from "../api.ts";
import type { ProcessExit } from "../../../../agent/src/tools/terminal.ts";
import { type BackendMethod, type HubCall, PortalLink } from "../transports/portal-link.ts";
import { databaseTarget } from "./helpers.ts";
import { recordDatabaseTarget, upgrade, upgradeDriveOutbox } from "../upgrades.ts";

function ensureApiToken(root: string): string {
  const path = join(root, "api-token");
  if (!existsSync(path)) writeFileSync(path, `${randomBytes(24).toString("base64url")}\n`, { mode: 0o600 });
  return readFileSync(path, "utf8").trim();
}

function forceStop(runtime: NakoRuntime): void {
  console.log("shutdown: stopping running tools now");
  runtime.forceDrain();
}

/** A retiring Nako still runs the tools of the turns it kept, so their processes are read there. */
function readProcessesFromOwner(facade: AgentRuntimeFacade, ownerOf: Handover["ownerOf"]): AgentRuntimeFacade {
  const processes = facade.processes?.bind(facade);
  const processLog = facade.processLog?.bind(facade);
  facade.processes = async (session) => {
    const owner = ownerOf(session);
    return owner ? (await callEndpoint(owner, "processes", ...(owner.legacy ? [owner.legacy] : []), session)) as unknown[] : (processes?.(session) ?? []);
  };
  facade.processLog = async (session, proc, lines) => {
    const owner = ownerOf(session);
    return owner ? callEndpoint(owner, "processLog", ...(owner.legacy ? [owner.legacy] : []), session, proc, lines) : (processLog?.(session, proc, lines) ?? null);
  };
  return facade;
}

function serveOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      "no-portal": { type: "boolean" },
      "no-cron": { type: "boolean" },
      "no-doc-sync": { type: "boolean" },
      "no-discord": { type: "boolean" },
      "no-slack": { type: "boolean" },
      "no-mcp": { type: "boolean" },
      "portal-dir": { type: "string" },
    },
  });
  return values;
}

export function runRouter(rest: string[], entryPath: string) {
  const { port, "portal-dir": portalDir } = serveOptions(rest);
  const root = getRootHome();
  startRouter(root, resolve(portalDir ?? join(root, "nako-portal")), Number(port ?? 8650), entryPath, rest);
}

// The 0.3.12 updater launches the selected release with its existing `serve`
// argv, not the newly installed unit's argv. Keep `serve` compatible on rollback.
export function startService(argv: string[], entryPath: string, agentDir: string) {
  const managed = process.platform === "linux" && process.env.NOTIFY_SOCKET && process.env.INVOCATION_ID;
  if (managed && !process.env.NAKO_ROUTER_URL && !argv.includes("--no-portal")) {
    const dir = serveOptions(argv)["portal-dir"] ?? join(getRootHome(), "nako-portal");
    if (existsSync(join(dir, "local-url")) && existsSync(join(dir, "local-token"))) return runRouter(argv, entryPath);
  }
  return serve(argv, agentDir);
}

async function serve(argv: string[], agentDir: string) {
  const values = serveOptions(argv);
  const root = getRootHome();
  const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? "8650");
  ensureRootDirs(root);
  const portalDir = values["portal-dir"] ? resolve(values["portal-dir"]) : join(root, "nako-portal");
  const routed = Boolean(process.env.NAKO_ROUTER_URL);
  recordDatabaseTarget(root);
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)) });
  const env: Record<string, string | undefined> = { ...loadEnv(root), ...process.env };
  await upgrade(runtime, env);
  const directory = agentDir;
  const build = readBuildInfo();

  // Routed workers already have a private API and Portal peer when they take over.
  let unlock: (() => void) | null = null;
  let listening = false;
  let dialed = false;
  const takeIngress = async (handedOver: HandedOver) => {
    unlock = lockSupervisor(root);
    if (!routed) listen(port);
    console.log(`api: http://127.0.0.1:${apiApp.server?.port}/api (token in ${join(root, "api-token")})`);
    // The release this took over from has stopped writing what this moves.
    await upgradeDriveOutbox(runtime);
    host.takeIngress(handedOver);
    if (portal && !routed) {
      if (dialed) portal.relayTo(null);
      else portal.start();
      dialed = true;
      console.log(`portal: dialing ${new URL(portal.target()!.url).origin}`);
    }
  };
  const dropIngress = async (relay: NonNullable<PortalLink["relay"]>) => {
    const handedOver = host.dropIngress();
    if (listening && !routed) { await apiApp.stop(); listening = false; }
    if (!routed) portal?.relayTo(relay);
    unlock?.();
    unlock = null;
    console.log("handover: the new release took over; finishing the turns still running here");
    return handedOver;
  };

  let shutdown: (code: number) => Promise<void>;
  const handover = new Handover({
    root, directory, build, runtime, takeIngress, dropIngress,
    modules: () => host.modules,
    prepare: routed ? async () => {
      if (!portal) throw new Error("Router requires Portal");
      listen(0);
      portal.start();
      await portal.waitConnected();
      await portal.call("router_prepare", apiApp.server?.port);
    } : undefined,
    commit: routed ? async () => { await portal?.call("router_commit", handover.state()); } : undefined,
    endpoint: () => control.endpoint,
    publish: () => control.publish(),
    cronRunning: () => host.cronRunning(),
    jobsBusy: () => host.jobsBusy(),
    changed: (state) => portal?.gatewayChanged(state),
    stop: (code) => void shutdown(code),
  });

  const host = createPortalHost(runtime, {
    values, env, portalDir,
    gateway: {
      retired: () => handover.retired,
      state: () => handover.state(),
      activePortalTurns: () => handover.activePortalTurns(),
      handoffAgain: () => handover.handoff(directory, true),
      cronElsewhere: (id) => handover.cronElsewhere(id),
      toNewest: (exit) => handover.toNewest("processExit", exit),
    },
  });
  const { portal } = host;

  const facade = createAgentFacade(runtime, { connectMcp: !values["no-mcp"], ...host.facadeOptions() });
  runtime.facade = readProcessesFromOwner(facade, (session) => handover.ownerOf(session));

  const apiApp = createApi(runtime, {
    token: ensureApiToken(root), webhook: (name, path, request) => host.modules.webhook(name, path, request),
    status: host.status,
  });

  function listen(apiPort: number) {
    apiApp.listen({ hostname: "127.0.0.1", port: apiPort });
    listening = true;
  }

  const control = await serveControl(root, (dir) => handover.handoff(dir), {
    // Portal calls an older Nako still received; this one answers them.
    backend: (method: BackendMethod, args: unknown[]) => {
      if (!portal) throw new Error("Portal isn't connected");
      return portal.relayBackend(method, args);
    },
    ...handover.methods(),
    // A background job an older Nako started ended in a chat that Nako no longer runs.
    processExit: (exit: ProcessExit) => host.tellChat(exit),
    // A retiring Nako's Portal calls, sent through this one's link.
    hub: async (method: HubCall, args: unknown[]) => {
      if (!portal) throw new Error("Portal isn't connected");
      await Promise.race([portal.waitConnected(), Bun.sleep(10_000)]);
      return portal.call(method, ...args);
    },
  });
  try { await handover.begin(); }
  catch (error) { await control.close(); throw error; }

  void (async () => {
    if (portal) await Promise.race([portal.waitConnected(), Bun.sleep(30_000)]);
    const resumed = await runtime.resumePaused(host.resumeSink);
    if (resumed.length > 0) console.log(`resume: continuing ${resumed.length} turn(s) a restart paused: ${resumed.join(", ")}`);
  })();

  // A stop waits for running turns to finish their tool calls, then saves them to continue on the
  // next start. A second signal stops the tools right away; they are still saved to continue. The
  // newest Nako also stops the retiring ones the same way, since stopping the service stops it only.
  const drainMs = z.coerce.number().int().min(0).parse(env.NAKO_DRAIN_TIMEOUT_S ?? "1800") * 1000;
  let stopping = false;
  shutdown = async (code: number) => {
    if (stopping) return forceStop(runtime);
    stopping = true;
    if (portal && !handover.retired) portal.queueRelease(nextServiceRelease());
    host.stopBackground();
    console.log("shutdown: waiting for running turns to finish their tool calls");
    const [{ paused, forced }] = await Promise.all([runtime.drain(drainMs), handover.stopRetiring()]);
    console.log(`shutdown: ${paused} turn(s) saved to continue${forced > 0 ? `, ${forced} had tools stopped at the time limit` : ""}`);
    await control.close();
    await host.close();
    if (listening) await apiApp.stop();
    await runtime.close();
    unlock?.();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
}
