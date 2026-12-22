import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { Store } from "./store/store.ts";

const source = join(import.meta.dir, "..", "..");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A release folder whose portal answers GET /build with `name`; `broken` never starts. */
function release(root: string, name: string, broken = false) {
  const dir = join(root, name);
  mkdirSync(join(dir, "portal"), { recursive: true });
  cpSync(join(source, "portal", "server"), join(dir, "portal", "server"), { recursive: true, filter: (path) => !path.includes("node_modules") });
  symlinkSync(join(source, "portal", "server", "node_modules"), join(dir, "portal", "server", "node_modules"));
  symlinkSync(join(source, "agent"), join(dir, "agent"));
  symlinkSync(join(source, "portal", "protocol"), join(dir, "portal", "protocol"));
  const main = join(dir, "portal", "server", "front-main.ts");
  let code = readFileSync(main, "utf8").replace("front(0, app.handler)",
    `front(0, (request) => new URL(request.url).pathname === "/build" ? new Response(${JSON.stringify(name)}) : app.handler(request))`);
  if (broken) code = `throw new Error("this release can't start");\n${code}`;
  writeFileSync(main, code);
  return dir;
}

function freePortPair(): number {
  const listen = (port: number) => Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  for (;;) {
    const first = listen(0);
    try {
      void listen(first.port! + 1).stop(true);
      return first.port!;
    } catch {
      // The next port is taken; try another pair.
    } finally {
      void first.stop(true);
    }
  }
}

/** The agent's end of the link: answers what the portal asks, `usage` slowly; `call` tells the portal something. */
function fakeAgent(local: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${local}/gateway?hermes_version=1.0&hermes_build=test`, { headers: { Authorization: `Bearer ${token}` } });
  const answers: Record<string, unknown> = {
    active_turns: [{ session: "s1", chat: "c1", tools: [], queued: [] }],
    session_of: "s1", chat_of: "c1", title_of: "chat", is_archived: false,
  };
  ws.on("message", async (data) => {
    const frame = JSON.parse(String(data));
    if (!frame.call) return;
    if (frame.call === "usage") await Bun.sleep(1500);
    ws.send(JSON.stringify({ id: frame.id, result: frame.call === "usage" ? [{ provider: "slow", label: "Slow", accounts: [] }] : answers[frame.call] ?? null }));
  });
  let id = 0;
  return {
    ws,
    opened: new Promise((resolve) => ws.once("open", resolve)),
    call: (call: string, ...args: unknown[]) => ws.send(JSON.stringify({ id: `agent-${++id}`, call, args })),
  };
}

/** `host` is the public name a reverse proxy passes on; without it clients connect by 127.0.0.1. */
async function start(host?: string) {
  const root = mkdtempSync(join(tmpdir(), "portal-handover-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(join(root, "web"), { recursive: true });
  mkdirSync(data);
  const db = await openDatabase(join(data, "state.db"));
  await new SessionStore(db).createSession({ id: "s1", source: "portal", chatId: "c1" });
  await db.close();
  writeFileSync(join(root, "web", "index.html"), "portal");
  writeFileSync(join(data, "local-token"), "local-token\n");
  const port = freePortPair();
  const origin = host ? `http://${host}` : `http://127.0.0.1:${port}`;
  const store = new Store(join(data, "portal.db"));
  store.addCredential(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), 0, "test");
  const login = store.startLogin(new Uint8Array([1, 2, 3]));
  const cookie = `portal=${login}`;
  store.close();
  // Where clients connect, and the headers that name the portal they mean.
  const url = `http://127.0.0.1:${port}`;
  const named: Record<string, string> = host ? { Host: host } : {};
  const signOut = () => {
    const store = new Store(join(data, "portal.db"));
    store.endLogin(login);
    store.close();
  };
  const config = join(root, "server.json");
  writeFileSync(config, JSON.stringify({ data, home: data, web_root: join(root, "web"), origin, port }));

  const first = release(root, "first");
  const portal = Bun.spawn([process.execPath, join(first, "portal", "server", "serve.ts"), config], { detached: true, stdio: ["ignore", "ignore", "inherit"] });
  cleanups.push(async () => {
    try { process.kill(-portal.pid, "SIGKILL"); } catch { /* Already gone. */ }
    await portal.exited;
  });
  for (let i = 0; i < 200; i++) {
    if (await fetch(`${url}/build`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(50);
  }
  const handover = (dir: string) => fetch(`http://127.0.0.1:${port + 1}/front/handover`, {
    method: "POST", headers: { Authorization: "Bearer local-token" }, body: dir,
  });
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${url}${path}`, { headers: { ...named, ...headers } });
  return { root, port, url, origin, named, cookie, portal, handover, get, signOut };
}

type Portal = Awaited<ReturnType<typeof start>>;

/** A signed-in browser socket watching chat s1; collects what the portal sends it. */
async function browser(portal: Portal) {
  const ws = new WebSocket(`${portal.url.replace("http", "ws")}/ws`, { headers: { ...portal.named, Cookie: portal.cookie, Origin: portal.origin } });
  const frames: Record<string, unknown>[] = [];
  let closed: number | null = null;
  ws.on("message", (data) => frames.push(JSON.parse(String(data))));
  ws.on("close", (code) => (closed = code));
  await new Promise((resolve) => ws.once("open", resolve));
  ws.send(JSON.stringify({ watch: "s1", looking: true }));
  cleanups.push(() => ws.terminate());
  return { frames, closed: () => closed !== null, closeCode: () => closed };
}

/** The status a /ws upgrade is answered with when it isn't accepted. */
function refusal(portal: Portal) {
  const ws = new WebSocket(`${portal.url.replace("http", "ws")}/ws`, { headers: { ...portal.named, Cookie: portal.cookie, Origin: portal.origin } });
  return new Promise<number>((resolve) => {
    ws.once("open", () => { resolve(101); ws.terminate(); });
    ws.once("unexpected-response", (_request, response) => { resolve(response.statusCode ?? 0); ws.terminate(); });
    ws.once("error", () => resolve(0));
  });
}

/** An event stream read line by line. */
async function stream(portal: Portal, path: string) {
  const response = await portal.get(path, { Cookie: portal.cookie, "Accept-Encoding": "identity" });
  const reader = response.body!.getReader();
  const lines: string[] = [];
  let ended = false;
  void (async () => {
    const decoder = new TextDecoder();
    for (;;) {
      const read = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (read.done) return void (ended = true);
      lines.push(...decoder.decode(read.value).split("\n").filter(Boolean));
    }
  })();
  cleanups.push(() => reader.cancel().catch(() => {}));
  return { lines, ended: () => ended };
}

async function until(check: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (check()) return true;
  return check();
}

const running = (dir: string) => Bun.spawnSync(["pgrep", "-f", join(dir, "portal", "server", "front-main.ts")]).exitCode === 0;

// A reverse proxy passes the portal's public name on as Host; clients that connect by 127.0.0.1 don't.
test.each([["by 127.0.0.1", undefined], ["behind a reverse proxy", "portal.example.invalid"]])(
  "a handover moves open sockets, a request in flight and an event stream to the new release, %s", async (_, host) => {
  const portal = await start(host);
  expect(await (await portal.get("/build")).text()).toBe("first");
  const agent = fakeAgent(portal.port + 1, "local-token");
  await agent.opened;
  const client = await browser(portal);
  await until(() => client.frames.some((frame) => frame.kind === "hub.connected"));
  const alarms = await stream(portal, "/api/wake/stream");
  agent.call("turn_started", "c1");
  agent.call("outgoing", "c1", "m1", "before the update");
  expect(await until(() => client.frames.some((frame) => (frame.payload as { text?: string })?.text === "before the update"))).toBe(true);

  const inFlight = portal.get("/api/usage", { Cookie: portal.cookie });
  await Bun.sleep(200);
  const second = release(portal.root, "second");
  const handedOver = await portal.handover(second);
  expect(handedOver.status).toBe(200);

  // The browser hears the new release while the old one is still finishing that request.
  let answered = false;
  void inFlight.then(() => (answered = true));
  agent.call("outgoing", "c1", "m1", "after the update");
  expect(await until(() => client.frames.some((frame) => (frame.payload as { text?: string })?.text === "after the update"), 1000)).toBe(true);
  expect(answered).toBe(false);

  const usage = await inFlight;
  expect(usage.status).toBe(200);
  expect(await usage.json()).toEqual({ providers: [{ provider: "slow", label: "Slow", accounts: [] }] });
  expect(await (await portal.get("/build")).text()).toBe("second");
  expect(await until(() => !running(join(portal.root, "first")))).toBe(true);
  // Rings the phones; the call itself waits for one to answer, so it isn't awaited.
  const ringing = new AbortController();
  cleanups.push(() => ringing.abort());
  void fetch(`http://127.0.0.1:${portal.port + 1}/wake`, {
    method: "POST", headers: { Authorization: "Bearer local-token" }, body: JSON.stringify({ title: "Wake up" }), signal: ringing.signal,
  }).catch(() => {});
  expect(await until(() => alarms.lines.some((line) => line.includes("Wake up")))).toBe(true);

  expect(client.closed()).toBe(false);
  expect(alarms.ended()).toBe(false);
  expect(agent.ws.readyState).toBe(WebSocket.OPEN);
}, 60_000);

test("a browser still hears Nako leave and come back after a reply too big to send in one write", async () => {
  const portal = await start();
  let agent = fakeAgent(portal.port + 1, "local-token");
  await agent.opened;
  const client = await browser(portal);
  const heard = () => client.frames.map((frame) => frame.kind).filter((kind) => kind === "hub.connected" || kind === "hub.disconnected");
  expect(await until(() => heard().at(-1) === "hub.connected")).toBe(true);
  await Bun.sleep(300);
  const before = heard().length;

  agent.call("turn_started", "c1");
  for (let i = 0; i < 4; i++) agent.call("outgoing", "c1", `m${i}`, "x".repeat(8_000_000));
  await Bun.sleep(2000);
  agent.ws.close();
  expect(await until(() => heard().at(-1) === "hub.disconnected")).toBe(true);
  agent = fakeAgent(portal.port + 1, "local-token");
  await agent.opened;
  expect(await until(() => heard().at(-1) === "hub.connected")).toBe(true);
  expect(heard().slice(before)).toEqual(["hub.disconnected", "hub.connected"]);
}, 60_000);

test("a signed-out browser is refused as signed out, before and during a handover", async () => {
  const portal = await start("portal.example.invalid");
  const agent = fakeAgent(portal.port + 1, "local-token");
  await agent.opened;
  const client = await browser(portal);

  portal.signOut();
  expect(await refusal(portal)).toBe(401);
  expect((await portal.handover(release(portal.root, "second"))).status).toBe(200);

  // The new release refuses the moved socket; 1008 tells the client it's signed out, not to retry.
  expect(await until(() => client.closed())).toBe(true);
  expect(client.closeCode()).toBe(1008);
}, 60_000);

test("a release that can't start leaves the running one serving", async () => {
  const portal = await start();
  const agent = fakeAgent(portal.port + 1, "local-token");
  await agent.opened;
  const client = await browser(portal);

  const refused = await portal.handover(release(portal.root, "broken", true));
  expect(refused.status).toBe(500);

  expect(await (await portal.get("/build")).text()).toBe("first");
  agent.call("turn_started", "c1");
  agent.call("outgoing", "c1", "m1", "still here");
  expect(await until(() => client.frames.some((frame) => (frame.payload as { text?: string })?.text === "still here"))).toBe(true);
  expect(client.closed()).toBe(false);
  expect(running(join(portal.root, "broken"))).toBe(false);
}, 60_000);

test("clients dropping their event streams leave the portal running", async () => {
  const portal = await start();
  for (let i = 0; i < 20; i++) {
    const dropped = new AbortController();
    const response = await fetch(`${portal.url}/api/wake/stream`, { headers: { Cookie: portal.cookie }, signal: dropped.signal });
    expect(response.status).toBe(200);
    await response.body!.getReader().read();
    dropped.abort();
    await Bun.sleep(25);
  }
  expect(portal.portal.exitCode).toBe(null);
  expect((await portal.get("/build")).status).toBe(200);
}, 60_000);
