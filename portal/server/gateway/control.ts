import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createServer, request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { GatewayState } from "./handover.ts";

// Use loopback TCP on Windows and a Unix socket elsewhere.
export type Endpoint = { socket?: string; port?: number; token: string };
type Method = (...args: never[]) => unknown;
const endpointFile = (root: string) => join(root, "gateway-control.json");
// A relayed message can carry 25 MiB of files, base64-encoded.
const MAX_CALL = 80 * 1024 * 1024;

/** A separate local DB holds a kernel-released lock without locking session storage. */
export function lockSupervisor(root: string): () => void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = new Database(join(root, "gateway-supervisor.lock"), { create: true });
  try { lock.run("BEGIN EXCLUSIVE"); }
  catch (error) { lock.close(); throw new Error("A gateway supervisor already owns this home", { cause: error }); }
  return () => lock.close();
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * This process's private socket. Only a local caller holding its token gets in: a release launcher
 * asks the newest Nako to hand over (`/handoff`), and the Nakos of one handover chain relay work to
 * each other (`/call`). `publish` makes this process the one launchers and older Nakos find.
 */
export async function serveControl(root: string, handoff: (directory: string) => Promise<unknown>, methods: Record<string, Method>) {
  const id = randomUUID();
  const socket = process.platform === "win32" ? undefined : join(root, "gateway-" + process.pid + ".sock");
  const token = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || (req.url !== "/handoff" && req.url !== "/call") || req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end(); return;
    }
    try {
      let result: unknown;
      if (req.url === "/handoff") result = await handoff(await readBody(req, 4096));
      else {
        const { method, args } = JSON.parse(await readBody(req, MAX_CALL)) as { method: string; args: unknown[] };
        if (!Object.hasOwn(methods, method)) throw new Error("Unknown control call");
        result = await (methods[method] as (...a: unknown[]) => unknown)(...args);
      }
      res.end(JSON.stringify(result ?? null));
    } catch (error) { res.writeHead(400).end(error instanceof Error ? error.message : String(error)); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (socket) server.listen(socket, resolve); else server.listen(0, "127.0.0.1", resolve);
  });
  if (socket) chmodSync(socket, 0o600);
  const path = endpointFile(root);
  const endpoint: Endpoint = socket ? { socket, token } : { port: (server.address() as AddressInfo).port, token };
  return {
    endpoint,
    publish: () => {
      const tmp = path + "." + id;
      writeFileSync(tmp, JSON.stringify(endpoint), { mode: 0o600 });
      renameSync(tmp, path);
    },
    close: async () => {
      try { if (readEndpoint(root).token === token) unlinkSync(path); }
      catch { /* A newer Nako replaced it, or it's gone. */ }
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

/** The newest Nako of this home's handover chain. */
export function readEndpoint(root: string): Endpoint {
  return JSON.parse(readFileSync(endpointFile(root), "utf8")) as Endpoint;
}

async function waitEndpoint(root: string, wait: boolean): Promise<Endpoint> {
  const deadline = Date.now() + (wait ? 30_000 : 0);
  for (;;) {
    try { return readEndpoint(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

function post(endpoint: Endpoint, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = endpoint.socket ? { socketPath: endpoint.socket } : { host: "127.0.0.1", port: endpoint.port };
    const req = request({ ...target, path, method: "POST",
      headers: { authorization: "Bearer " + endpoint.token } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Calls a method on another Nako of the handover chain. */
export async function callEndpoint(endpoint: Endpoint, method: string, ...args: unknown[]): Promise<unknown> {
  const res = await post(endpoint, "/call", JSON.stringify({ method, args }));
  if (res.status !== 200) throw new Error(res.body || `${method} failed (${res.status})`);
  return JSON.parse(res.body) as unknown;
}

/** For supervisors that predate handover, repoint the release symlink and schedule a service restart. */
function restartLegacy(endpoint: Endpoint, directory: string): string {
  const pid = /gateway-(\d+)\.sock$/.exec(endpoint.socket ?? "")?.[1];
  const unit = pid ? /\/([^/\n]+\.service)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1] : undefined;
  if (!pid || !unit) throw new Error("The running Nako predates in-place handover. Restart it to update.");
  const entry = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[1] ?? "";
  const link = dirname(dirname(dirname(entry)));
  if (lstatSync(link).isSymbolicLink()) {
    const tmp = `${link}.${process.pid}`;
    symlinkSync(realpathSync(join(directory, "..")), tmp);
    renameSync(tmp, link);
  }
  // Delayed, so the launcher that asked has finished before the service restarts.
  const out = spawnSync("systemd-run", ["--user", "--collect", "--on-active=3", "systemctl", "--user", "restart", unit], { encoding: "utf8" });
  if (out.status !== 0) throw new Error(`Couldn't schedule a restart of ${unit}: ${out.stderr.trim()}`);
  return `${unit} predates in-place handover, so it restarts once in a few seconds to load this release. Running turns pause and continue after it.`;
}

/** Asks the Nako at `endpoint` to hand over to the release in `directory`. */
export async function postHandoff(endpoint: Endpoint, directory: string): Promise<GatewayState> {
  const res = await post(endpoint, "/handoff", directory);
  if (res.status !== 200) throw new Error(res.body || "The handover failed");
  return JSON.parse(res.body) as GatewayState;
}

export async function handoffCommand(root: string, directory: string, wait = false): Promise<GatewayState | string> {
  const endpoint = await waitEndpoint(root, wait);
  // Older supervisors refuse every path but /handoff.
  if ((await post(endpoint, "/call", JSON.stringify({ method: "hello", args: [] }))).status === 403) return restartLegacy(endpoint, directory);
  return postHandoff(endpoint, directory);
}
