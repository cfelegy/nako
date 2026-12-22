/**
 * Portal's stable front forwards the public port and the gateway's loopback port (port + 1)
 * to a backend on private ports. This handover is independent of gateway worker updates.
 * Move gateway links first, then client sockets and event streams. Give in-flight requests
 * up to DRAIN_MS to finish on the old backend. A failed launch leaves the old backend serving.
 */
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";

type Backend = {
  proc: Subprocess;
  /** front-main's public and loopback ports. */
  ports: [number, number];
  /** Requests it is still answering. */
  open: number;
  retired: boolean;
  drained: () => void;
  /** Event streams it serves; each moves to the newer server when called. */
  streams: Set<() => void>;
};

export type FrontOptions = {
  config: string;
  data: string;
  port: number;
  localUrl?: string | null;
  /** The release the first server runs from. */
  release: string;
  /** The serving portal server exited on its own. */
  crashed: (code: number) => void;
};

const READY_MS = 60_000;
const LINKED_MS = 10_000;
const DRAIN_MS = 120_000;
const STOP_MS = 5_000;
// Keep the proxy limits above the route limits so the backend can reject oversized requests itself.
const MAX_BODY = 256 * 1024 * 1024;
const MAX_FRAME = 128 * 1024 * 1024;
const LINK_IDLE_S = 30;
const HOP = new Set(["connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]);

async function stop(backend: Backend) {
  backend.proc.kill("SIGTERM");
  const timer = setTimeout(() => backend.proc.kill("SIGKILL"), STOP_MS);
  await backend.proc.exited;
  clearTimeout(timer);
}

async function launch(release: string, config: string): Promise<Backend> {
  const entry = join(release, "portal", "server", "front-main.ts");
  if (!existsSync(entry)) throw new Error(`${release} isn't a Nako release`);
  const ready = Promise.withResolvers<[number, number]>();
  const proc = Bun.spawn([process.execPath, entry, config], {
    stdio: ["ignore", "inherit", "inherit"],
    serialization: "json",
    ipc(message: { port?: unknown; local?: unknown }) {
      if (typeof message?.port === "number" && typeof message.local === "number") ready.resolve([message.port, message.local]);
    },
  });
  const backend: Backend = { proc, ports: [0, 0], open: 0, retired: false, drained: () => {}, streams: new Set() };
  const timer = setTimeout(() => ready.reject(new Error("The new portal didn't start in time")), READY_MS);
  void proc.exited.then((code) => ready.reject(new Error(`The new portal exited (${code}) before it served`)));
  try {
    backend.ports = await ready.promise;
    return backend;
  } catch (error) {
    await stop(backend);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function close(ws: ServerWebSocket<Bridge>, code: number, reason = "") {
  // 1005 and 1006 only describe a close; they can't be sent.
  ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011, reason);
}

/** Whether a link frame answers a call; it goes to every server then, and the one that asked takes it. */
function isAnswer(frame: string | Buffer) {
  if (typeof frame !== "string") return false;
  return /^\{"id":("(?:[^"\\]|\\.)*"|[^,]*),"(result|error)"/.test(frame.slice(0, 256));
}

type Upstream = { ws: WebSocket; backend: Backend };

/**
 * A client socket switches backends by replaying its latest state on the new socket.
 * A gateway link keeps both backends while the old one drains: calls go to the newest
 * and answers reach both.
 */
class Bridge {
  readonly link: boolean;
  readonly #path: string;
  readonly #headers: Record<string, string>;
  #upstreams: Upstream[] = [];
  #client: ServerWebSocket<Bridge> | null = null;
  #held: (string | Buffer)[] = [];
  #state: Record<string, unknown> = {};
  #ended = false;

  constructor(request: Request, link: boolean) {
    const url = new URL(request.url);
    this.link = link;
    this.#path = url.pathname + url.search;
    this.#headers = Object.fromEntries([...request.headers].filter(([name]) => !HOP.has(name.toLowerCase())));
  }

  on(backend: Backend) {
    return this.#upstreams.at(-1)?.backend === backend;
  }

  /** Opens a socket to `backend`; a refusal comes back as the response it sent. */
  connect(backend: Backend): Promise<Response | null> {
    const ws = new WebSocket(`ws://127.0.0.1:${backend.ports[this.link ? 1 : 0]}${this.#path}`, {
      headers: this.#headers, perMessageDeflate: false, maxPayload: MAX_FRAME,
    });
    return new Promise((resolve) => {
      ws.once("open", () => {
        const up = { ws, backend };
        if (this.link) this.#upstreams.push(up);
        else {
          if (Object.keys(this.#state).length) ws.send(JSON.stringify(this.#state));
          const older = this.#upstreams;
          this.#upstreams = [up];
          for (const old of older) old.ws.close(1000);
        }
        ws.on("message", (data, binary) => this.#toClient(binary ? data as Buffer : String(data)));
        ws.on("close", (code, reason) => this.#upstreamClosed(up, code, String(reason)));
        resolve(null);
      });
      ws.once("unexpected-response", (_request, response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const headers = Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, String(value)]));
          resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502, headers }));
          ws.terminate();
        });
      });
      ws.once("error", () => resolve(new Response("Bad Gateway", { status: 502 })));
    });
  }

  /** On refusal, close the client socket for reconnect but leave a gateway link on its old backend. */
  async move(backend: Backend): Promise<boolean> {
    if (this.#ended || this.on(backend)) return true;
    const refused = await this.connect(backend);
    if (!refused) return true;
    if (!this.link && this.#client) close(this.#client, refused.status === 401 || refused.status === 403 ? 1008 : 1012);
    return false;
  }

  /** Closes its socket to a server that stops. */
  leave(backend: Backend) {
    for (const up of this.#upstreams.filter((up) => up.backend === backend)) up.ws.close(1000);
  }

  opened(ws: ServerWebSocket<Bridge>) {
    this.#client = ws;
    for (const frame of this.#held.splice(0)) ws.send(frame);
  }

  message(frame: string | Buffer) {
    if (!this.link && typeof frame === "string") {
      try {
        const parsed = JSON.parse(frame);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(this.#state, parsed);
      } catch {
        // Not state; it still goes on.
      }
    }
    const targets = this.link && isAnswer(frame) ? this.#upstreams : this.#upstreams.slice(-1);
    for (const up of targets) up.ws.send(frame);
  }

  closed() {
    this.#ended = true;
    for (const up of this.#upstreams) up.ws.close(1000);
  }

  #toClient(frame: string | Buffer) {
    if (this.#client) this.#client.send(frame);
    else this.#held.push(frame);
  }

  #upstreamClosed(up: Upstream, code: number, reason: string) {
    const current = this.#upstreams.at(-1) === up;
    this.#upstreams = this.#upstreams.filter((other) => other !== up);
    if (current && !this.#ended && this.#client) close(this.#client, code, reason);
  }
}

export class Front {
  readonly #options: FrontOptions;
  readonly #bridges = new Set<Bridge>();
  readonly #backends = new Set<Backend>();
  #current!: Backend;
  #handing = false;
  #stopping = false;

  private constructor(options: FrontOptions) {
    this.#options = options;
  }

  static async start(options: FrontOptions): Promise<Front> {
    const front = new Front(options);
    front.#serve(await launch(options.release, options.config));
    await listen(() => front.#listen(options.port, false), options.port);
    await listen(() => front.#listen(options.port + 1, true), options.port + 1);
    writeFileSync(join(options.data, "local-url"), `${options.localUrl || `http://127.0.0.1:${options.port + 1}`}\n`);
    return front;
  }

  /** Abort on a failed launch or gateway link refusal. Client moves after cutover are best effort. */
  async handover(release: string): Promise<void> {
    if (this.#handing) throw new Error("A handover is already running");
    this.#handing = true;
    try {
      const next = await launch(release, this.#options.config);
      const old = this.#current;
      const links = [...this.#bridges].filter((bridge) => bridge.link);
      if (!(await Promise.all(links.map((bridge) => bridge.move(next)))).every(Boolean)) {
        for (const bridge of links) bridge.leave(next);
        await stop(next);
        throw new Error("The new portal refused the agent's link");
      }
      if (links.length) await linked(next);
      this.#serve(next);
      await Promise.all([...this.#bridges].filter((bridge) => !bridge.link).map((bridge) => bridge.move(next)));
      void this.#retire(old);
    } finally {
      this.#handing = false;
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    await Promise.all([...this.#backends].map(stop));
  }

  #serve(backend: Backend) {
    this.#current = backend;
    this.#backends.add(backend);
    void backend.proc.exited.then((code) => {
      this.#backends.delete(backend);
      if (backend === this.#current && !this.#stopping) this.#options.crashed(code);
    });
  }

  async #retire(old: Backend) {
    old.retired = true;
    for (const move of old.streams) move();
    if (old.open > 0) {
      await Promise.race([new Promise<void>((resolve) => (old.drained = resolve)), Bun.sleep(DRAIN_MS)]);
    }
    // Sockets that opened on it while the handover ran.
    await Promise.all([...this.#bridges].filter((bridge) => !bridge.link && bridge.on(old)).map((bridge) => bridge.move(this.#current)));
    for (const bridge of this.#bridges) bridge.leave(old);
    await stop(old);
  }

  #done(backend: Backend) {
    backend.open -= 1;
    if (backend.retired && backend.open === 0) backend.drained();
  }

  #listen(port: number, local: boolean) {
    return Bun.serve<Bridge>({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize: MAX_BODY,
      idleTimeout: 0,
      fetch: (request, server) => this.#answer(request, server, local),
      websocket: {
        maxPayloadLength: MAX_FRAME,
        // A client too far behind is closed, so it reconnects and reads the current state, instead of silently losing frames.
        closeOnBackpressureLimit: true,
        ...(local ? { idleTimeout: LINK_IDLE_S } : {}),
        open: (ws) => ws.data.opened(ws),
        message: (ws, message) => ws.data.message(message),
        close: (ws) => {
          ws.data.closed();
          this.#bridges.delete(ws.data);
        },
      },
    });
  }

  async #answer(request: Request, server: Server<Bridge>, local: boolean): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (local && request.method === "POST" && url.pathname === "/front/handover") return this.#handoverRequest(request);
    const backend = this.#current;
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const bridge = new Bridge(request, local);
      const refused = await bridge.connect(backend);
      if (refused) return refused;
      if (server.upgrade(request, { data: bridge })) {
        this.#bridges.add(bridge);
        if (backend !== this.#current) void bridge.move(this.#current);
        return undefined;
      }
      bridge.closed();
      return new Response("Handshake error", { status: 400 });
    }
    const response = await this.#fetch(request, backend, local);
    if (!response) return new Response("Bad Gateway", { status: 502 });
    const stream = request.method === "GET" && (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
    if (!response.body) {
      this.#done(backend);
      return response;
    }
    return new Response(this.#relay(response.body, backend, stream ? { request, local } : null), {
      status: response.status, statusText: response.statusText, headers: response.headers,
    });
  }

  /** Sends `request` to `backend`, counting it as open there; null when the server didn't answer. */
  async #fetch(request: Request, backend: Backend, local: boolean): Promise<Response | null> {
    // Only the address changes: the Host header still names the portal the client asked for.
    const url = new URL(request.url);
    url.protocol = "http:";
    url.hostname = "127.0.0.1";
    url.port = String(backend.ports[local ? 1 : 0]);
    backend.open += 1;
    try {
      return await fetch(new Request(url, request), { redirect: "manual", decompress: false });
    } catch {
      this.#done(backend);
      return null;
    }
  }

  /**
   * Passes a response body on. Others finish on the server that started them; an event stream moves
   * to the newer server once its own retires, by asking the newer one for the same stream again.
   */
  #relay(body: ReadableStream<Uint8Array>, backend: Backend, stream: { request: Request; local: boolean } | null): ReadableStream<Uint8Array> {
    let reader = body.getReader();
    let from = backend;
    let moving = false;
    const move = () => {
      moving = true;
      void reader.cancel().catch(() => {});
    };
    if (stream) {
      // Long-lived streams move separately and don't count toward the drain wait.
      this.#done(from);
      from.streams.add(move);
    }
    const finish = () => {
      if (stream) from.streams.delete(move);
      else this.#done(from);
    };
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          const read = await reader.read().catch(() => ({ done: true as const, value: undefined }));
          if (!read.done) return controller.enqueue(read.value);
          if (!moving || !stream) {
            finish();
            return controller.close();
          }
          moving = false;
          from.streams.delete(move);
          from = this.#current;
          const again = await this.#fetch(new Request(stream.request.url, { headers: stream.request.headers }), from, stream.local);
          if (again) this.#done(from);
          if (!again?.ok || !again.body) {
            void again?.body?.cancel().catch(() => {});
            return controller.close();
          }
          reader = again.body.getReader();
          from.streams.add(move);
        }
      },
      cancel: () => {
        finish();
        // Rejects when the client dropped the connection; unhandled, that would exit the portal.
        void reader.cancel().catch(() => {});
      },
    });
  }

  async #handoverRequest(request: Request): Promise<Response> {
    const token = readFileSync(join(this.#options.data, "local-token"), "utf8").trim();
    if (request.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ error: "bad token" }, { status: 401 });
    try {
      await this.handover((await request.text()).trim());
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  }
}

/** Give the gateway time to appear online before moving clients. A timeout doesn't block cutover. */
async function linked(backend: Backend) {
  const deadline = Date.now() + LINKED_MS;
  while (Date.now() < deadline) {
    const me = await fetch(`http://127.0.0.1:${backend.ports[0]}/api/me`).then((r) => r.json()).catch(() => null) as { connected?: boolean } | null;
    if (me?.connected) return;
    await Bun.sleep(50);
  }
}

/** Listens, waiting while a portal that is stopping still holds the port. */
async function listen(start: () => unknown, at: number) {
  for (let waited = 0; ; waited += 2) {
    try {
      return start();
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
      if (waited >= 120) throw new Error(`portal: 127.0.0.1:${at} stays taken; another server is running`, { cause: error });
      console.error(`portal: 127.0.0.1:${at} is taken; waiting`);
      await Bun.sleep(2000);
    }
  }
}
