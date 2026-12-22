/** Stable Portal and HTTP ingress for a chain of rolling releases. Workers keep a private
 * Portal peer until they finish. No Portal request is replayed onto another worker. */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { BunWebSocket, portalTarget } from "./transports/portal-link.ts";
import { LinkConnectionError, Peer } from "../../protocol/portal-peer.ts";
import { readBuildInfo } from "../../../agent/src/build-info.ts";
import { callEndpoint, lockSupervisor, readEndpoint } from "./control.ts";

type Worker = { peer: Peer; api: URL | null };

export function startRouter(root: string, portalDir: string, listenPort: number, entry: string, argv: string[]) {
  const unlock = lockSupervisor(join(root, "router"));
  const token = randomUUID();
  let serving: Worker | null = null, candidate: Worker | null = null;
  let gate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const admissions = new Set<Promise<unknown>>();
  let upstream: Peer | null = null;
  let state = readBuildInfo();
  let adopting = Boolean(process.env.NAKO_HANDOVER_FROM);
  let stopping = false;
  const connected = Promise.withResolvers<void>();
  const resume = () => { candidate = null; gate?.resolve(); gate = null; };
  const requireHub = () => {
    if (!upstream) throw new LinkConnectionError("Portal isn't connected");
    return upstream;
  };
  const backend = async (method: string, args: unknown[]): Promise<unknown> => {
    // A turn accepted on the old process must be in its snapshot before the new one takes over.
    // Never wait for gateway_handoff itself here: it returns only after promotion.
    const admission = method === "machine_chat" || method === "inbound" || method === "member_upload" || method === "member_inbound" || method === "member_google_inbound" || method === "member_create_with_model" || method === "resolve";
    if (gate && admission) {
      await gate.promise;
      return backend(method, args);
    }
    if (!serving) throw new LinkConnectionError("No release is ready");
    const result = serving.peer.call(method, ...args);
    if (!admission) return result;
    admissions.add(result);
    try { return await result; } finally { admissions.delete(result); }
  };
  function dial() {
    const target = portalTarget(portalDir, root, state);
    if (!target) throw new Error("Router needs a configured Portal");
    const ws = new BunWebSocket(target.url, { headers: { Authorization: `Bearer ${target.token}` } });
    ws.addEventListener("open", () => {
      // Every call goes to the serving release, so one that is newer than this router still answers.
      upstream = new Peer(frame => ws.send(frame), {}, undefined, { forward: backend });
      connected.resolve();
      if (serving && !adopting) {
        const peer = upstream;
        void peer.call("release_queued", state).catch(() => {});
        void serving.peer.call("active_turns").then((turns) =>
          Array.isArray(turns) && turns.length && upstream === peer ? peer.call("sync_turns", turns) : null,
        ).catch(() => {});
      }
    });
    ws.addEventListener("message", event => upstream?.receive(String(event.data)));
    ws.addEventListener("close", () => {
      upstream?.close();
      upstream = null;
      // The worker's private connection stays open across a Portal disconnect.
      void serving?.peer.call("router_disconnected").catch(() => {});
      setTimeout(dial, 1000);
    });
  }
  const workers = Bun.serve<{ slot?: Worker }>({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 403 });
      if (!server.upgrade(req, { data: {} })) return new Response(null, { status: 400 });
    }, websocket: {
      maxPayloadLength: 80 * 1024 * 1024, idleTimeout: 0,
      open(ws: ServerWebSocket<{ slot?: Worker }>) {
        const slot: Worker = { api: null, peer: new Peer(frame => ws.send(frame), {
          release_queued: (build: unknown) => (serving === slot ? requireHub().call("release_queued", build) : null),
          router_prepare: async (port: number) => {
            if (!Number.isInteger(port) || port <= 0 || port > 65535 || candidate) throw new Error("Invalid candidate");
            const api = new URL(`http://127.0.0.1:${port}`);
            const check = await fetch(new URL("/api/health", api), { signal: AbortSignal.timeout(3000) });
            if (!check.ok || !(await check.json()).ok) throw new Error("Candidate API isn't ready");
            await slot.peer.call("restart_work");
            if (candidate || ws.readyState !== WebSocket.OPEN) throw new Error("Candidate is no longer available");
            slot.api = api; candidate = slot; gate = Promise.withResolvers<void>();
            await Promise.allSettled(admissions);
          },
          router_commit: async (build: typeof state) => {
            if (candidate !== slot || !slot.api) throw new Error("No prepared candidate");
            if (adopting) {
              // The old process has now given up the public port. Until this point
              // it kept its own Portal link, even if the private candidate failed.
              listen();
              serving = slot; state = build;
              dial();
              await Promise.race([connected.promise.then(() => requireHub().call("release_queued", build)),
                Bun.sleep(10_000).then(() => { throw new Error("Portal didn't acknowledge the first router"); })]);
              const notify = spawnSync("systemd-notify", [`MAINPID=${process.pid}`], { encoding: "utf8", timeout: 5000 });
              if (notify.status !== 0) throw new Error(`Couldn't register router: ${notify.stderr}`);
              adopting = false;
            } else {
              serving = slot; state = build;
              void upstream?.call("release_queued", state).catch(() => {});
            }
            resume();
          },
        }, undefined, { forward: (call, args) => requireHub().call(call, ...args) }) };
        ws.data.slot = slot;
      },
      message(ws, data) { ws.data.slot?.peer.receive(String(data)); },
      close(ws) {
        const slot = ws.data.slot;
        slot?.peer.close();
        if (slot === candidate) resume();
        if (slot === serving) {
          serving = null;
          // Let the manager clean the service group, rather than leave a proxy
          // answering 503 forever after its active process disappears.
          if (!adopting && !stopping) process.exit(1);
        }
      },
    } });
  function listen() {
    const api = Bun.serve({ hostname: "127.0.0.1", port: listenPort, fetch(req) {
      if (!serving?.api) return new Response("No release is ready", { status: 503 });
      const to = new URL(serving.api); const path = new URL(req.url);
      to.pathname = path.pathname; to.search = path.search;
      return fetch(new Request(to, req), { redirect: "manual" });
    } });
    console.log(`router: ${api.url.origin}`);
  }
  if (!adopting) { listen(); dial(); }
  const env: NodeJS.ProcessEnv = { ...process.env, NAKO_ROUTER_URL: workers.url.origin, NAKO_ROUTER_KEY: token };
  delete env.NOTIFY_SOCKET; delete env.INVOCATION_ID;
  const worker = spawn(process.execPath, [entry, "serve", ...argv], { env, stdio: "inherit" });
  worker.on("error", error => { console.error("router: couldn't launch the agent", error); process.exit(1); });
  worker.on("exit", code => { if (!stopping && (adopting || (!serving && !candidate))) { unlock(); process.exit(code ?? 1); } });
  async function shutdown() {
    stopping = true;
    if (!serving) { worker.kill(); process.exit(0); }
    const endpoint = readEndpoint(root);
    await callEndpoint(endpoint, "stop");
    // Keep ingress and the unit's main PID alive until the worker has closed
    // storage, not merely until it disconnects its Portal socket.
    const pid = Number(/gateway-(\d+)\.sock$/.exec(endpoint.socket ?? "")?.[1]);
    if (pid > 0) for (;;) {
      try { process.kill(pid, 0); } catch { break; }
      await Bun.sleep(100);
    }
    process.exit(0);
  }
  process.once("SIGTERM", () => void shutdown().catch(error => { console.error(error); process.exit(1); }));
}
