import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { Hub } from "../../hub/hub.ts";
import { GatewayLink, type GatewaySocket, localTokenOk } from "../../hub/link.ts";
import type { ServerWebSocket } from "bun";
import { Database } from "bun:sqlite";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(50);
  }
}

const sse = (events: unknown[]) => new Response(events.map((d) => `event: ${(d as { type: string }).type}\ndata: ${JSON.stringify(d)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });
const usage = { type: "message_start", message: { usage: { input_tokens: 10 } } };
const end = (reason: string) => [{ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 5 } }, { type: "message_stop" }];

const delta = (text: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });

type Block = { type: string; text?: string; content?: unknown };

/** A fake Anthropic API: "gate X" runs a command that waits for X.release; once it has the result, it answers with it and every steer it saw. */
function fakeModel(root: string) {
  let calls = 0;
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { content: string | Block[] }[] };
    const blocks = body.messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content));
    if (blocks.some(b => b.text?.includes("stream-fixture"))) {

      return new Response(new ReadableStream({ async start(controller) {
        controller.enqueue(await sse([usage, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, delta("before")]).text());
        writeFileSync(join(root, "stream.started"), "");
        await until(() => existsSync(join(root, "stream.release")));
        controller.enqueue(await sse([delta(" and after"), { type: "content_block_stop", index: 0 }, ...end("end_turn")]).text());
        controller.close();
      } }), { headers: { "content-type": "text/event-stream" } });
    }
    const steers = blocks.filter((b) => b.type === "text" && b.text?.includes("steer-")).map((b) => /steer-\w+/.exec(b.text!)![0]);
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (result) {
      return sse([usage, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `saw ${JSON.stringify(result.content)} steers=${steers.join(",")}` } },
        { type: "content_block_stop", index: 0 }, ...end("end_turn")]);
    }
    const job = blocks.map((b) => /bg (\w+)/.exec(b.text ?? "")?.[1]).findLast(Boolean);
    if (job) {
      const input = { command: `while [ ! -f ${root}/${job}.release ]; do sleep 0.05; done; echo ${job}-done`, background: true, notify: true };
      return sse([usage, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${++calls}`, name: "terminal" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
        { type: "content_block_stop", index: 0 }, ...end("tool_use")]);
    }
    const name = blocks.map((b) => /gate (\w+)/.exec(b.text ?? "")?.[1]).findLast(Boolean);
    const command = name
      ? `touch ${root}/${name}.started; while [ ! -f ${root}/${name}.release ]; do sleep 0.05; done; echo ${name}-done-on-$PPID`
      : "echo quick-done-on-$PPID";
    return sse([usage, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${++calls}`, name: "terminal" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } },
      { type: "content_block_stop", index: 0 }, ...end("tool_use")]);
  } });
}

/** Stand in for /gateway: keep the newest link and close the previous one. */
class FakePortal {
  readonly hub: Array<{ call: string; args: unknown[] }> = [];
  readonly server: ReturnType<typeof Bun.serve<undefined>>;
  #socket: ServerWebSocket<undefined> | null = null;
  #pending = new Map<string, (frame: { result?: unknown; error?: string }) => void>();
  #next = 0;

  constructor() {
    this.server = Bun.serve<undefined>({ hostname: "127.0.0.1", port: 0,
      fetch: (req, server) => (server.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open: (ws) => { const old = this.#socket; this.#socket = ws; old?.close(); },
        message: (ws, data) => {
          const frame = JSON.parse(String(data)) as { id: string; call?: string; args?: unknown[]; result?: unknown; error?: string };
          if (frame.call) {
            this.hub.push({ call: frame.call, args: frame.args ?? [] });
            ws.send(JSON.stringify({ id: frame.id, result: null }));
          } else this.#pending.get(frame.id)?.(frame);
        },
        close: (ws) => { if (this.#socket === ws) this.#socket = null; },
      } });
  }

  async call(call: string, ...args: unknown[]): Promise<unknown> {
    await until(() => this.#socket !== null);
    const id = `hub-${++this.#next}`;
    const frame = await new Promise<{ result?: unknown; error?: string }>((done) => {
      this.#pending.set(id, done);
      this.#socket!.send(JSON.stringify({ id, call, args }));
    });
    if (frame.error !== undefined) throw new Error(frame.error);
    return frame.result;
  }

  replies(chat: string): string[] {
    return this.hub.filter((c) => c.call === "outgoing" && c.args[0] === chat).map((c) => String(c.args[2]));
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function setup<P extends FakePortal | TestHub>(makePortal: () => P, routed = false) {
  const root = mkdtempSync(join(tmpdir(), "nako-handover-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const portalDir = join(root, "portal");
  mkdirSync(home);
  mkdirSync(portalDir);
  const model = fakeModel(root);
  const portal = makePortal();
  cleanups.push(() => { model.stop(true); portal.server.stop(true); });
  writeFileSync(join(home, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const initDb = await openDatabase(join(home, "state.db"));
  await new ConfigStore(new SessionStore(initDb)).set({
    model: { provider: "anthropic", default: "claude-sonnet-5-5", base_url: model.url.origin },
  });
  await initDb.close();
  writeFileSync(join(portalDir, "local-url"), `http://127.0.0.1:${portal.server.port}\n`);
  writeFileSync(join(portalDir, "local-token"), "token\n");
  const source = resolvePath(import.meta.dir, "../../../../agent");
  const release = (version: string) => {
    const agent = join(root, "releases", version, "agent");
    mkdirSync(agent, { recursive: true });
    for (const dir of ["src", "bin"]) cpSync(join(source, dir), join(agent, dir), { recursive: true });
    const portalRoot = join(agent, "..", "portal");
    cpSync(resolvePath(source, "../portal/server/gateway"), join(portalRoot, "server/gateway"), { recursive: true });
    symlinkSync(resolvePath(source, "../portal/server/node_modules"), join(portalRoot, "server/node_modules"), "dir");
    symlinkSync(resolvePath(source, "../portal/protocol"), join(portalRoot, "protocol"), "dir");
    cpSync(join(source, "package.json"), join(agent, "package.json"));
    symlinkSync(join(source, "node_modules"), join(agent, "node_modules"), "dir");
    writeFileSync(join(root, "releases", version, "VERSION"), version);
    return agent;
  };
  // Without systemd here, start the router explicitly for routed cases. Plain serve runs directly.
  const env: Record<string, string | undefined> = { HOME: root, PATH: process.env.PATH, NAKO_BUN_HOME: home, NAKO_DRAIN_TIMEOUT_S: "30" };
  const listener = Promise.withResolvers<string>();
  const serve = (agent: string): ChildProcess => {
    const child = spawn(process.execPath, [join(agent, "bin", "nako-bun.ts"), routed ? "router" : "serve", "--port", "0", "--portal-dir", portalDir, "--no-mcp"],
      { env, stdio: routed ? ["ignore", "pipe", "ignore"] : "ignore" });
    if (routed) child.stdout?.on("data", (data: Buffer) => {
      const origin = /router: (http:\/\/127\.0\.0\.1:\d+)/.exec(data.toString())?.[1];
      if (origin) listener.resolve(origin);
    });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    return child;
  };
  const handoff = (agent: string) => new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn(process.execPath, [join(agent, "bin", "nako-bun.ts"), "handoff"], { env });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.once("close", (code) => done({ code, out }));
  });
  // The process launchers find: the one serving now.
  const newest = () => Number(/gateway-(\d+)\.sock/.exec(readFileSync(join(home, "gateway-control.json"), "utf8"))?.[1]);
  // A handover starts the release that takes over itself, so the test has no child handle to kill.
  cleanups.push(() => {
    if (!existsSync(join(home, "gateway-control.json"))) return;
    const pid = newest();
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  return { root, home, portal, release, serve, handoff, newest, listener: listener.promise, modelOrigin: model.url.origin };
}

test("a handover keeps a running turn on the old release, relays its steering there, and new chats run on the new one", async () => {
  const { root, home, portal, release, serve, handoff, newest } = await setup(() => new FakePortal());
  const first = serve(release("1.0"));
  await until(() => portal.hub.some((c) => c.call === "release_queued"));
  await portal.call("inbound", "chat-long", "gate long", [], "m1");
  await until(() => existsSync(join(root, "long.started")));

  const handed = await handoff(release("2.0"));
  expect(handed.code).toBe(0);
  const second = newest();
  expect(second).not.toBe(first.pid);
  expect(await portal.call("restart_work")).toMatchObject({ instance: String(second), work: [{ title: "chat-long", status: "Finishing on 1.0" }] });

  // The steer reaches the new release, which hands it to the turn still running on the old one.
  expect(await portal.call("inbound", "chat-long", "steer-alpha", [], "m2")).toMatchObject({ delivery: "queued" });
  expect(await portal.call("inbound", "chat-fresh", "hello", [], "m3")).toMatchObject({ delivery: "started" });
  await until(() => portal.replies("chat-fresh").length > 0);
  expect(portal.replies("chat-fresh")[0]).toContain(`quick-done-on-${second}`);

  writeFileSync(join(root, "long.release"), "");
  await until(() => portal.replies("chat-long").length > 0);
  expect(portal.replies("chat-long")[0]).toContain(`long-done-on-${first.pid}`);
  expect(portal.replies("chat-long")[0]).toContain("steers=steer-alpha");
  // With nothing left to run, the old release exits and drops out of the version popover.
  await until(() => !alive(first.pid!));
  expect(await portal.call("restart_work")).toMatchObject({ work: [] });
  expect(alive(second)).toBe(true);

  const db = new Database(join(home, "state.db"), { readonly: true });
  cleanups.push(() => db.close());
  const replies = db.query("select s.chat_id as chat, count(*) as n from messages m join sessions s on s.id = m.session_id where m.role = 'assistant' and m.finish_reason = 'end_turn' group by s.chat_id order by s.chat_id").all();
  expect(replies).toEqual([{ chat: "chat-fresh", n: 1 }, { chat: "chat-long", n: 1 }]);
}, 60_000);

test("a background job an older release started reports its exit to the newest release", async () => {
  const { root, home, portal, release, serve, handoff } = await setup(() => new FakePortal());
  const first = serve(release("1.0"));
  await until(() => portal.hub.some((c) => c.call === "release_queued"));
  await portal.call("inbound", "chat-job", "bg job", [], "m1");
  await until(() => portal.replies("chat-job").length > 0);
  expect((await handoff(release("2.0"))).code).toBe(0);
  // The job alone must survive the retiring worker's idle check.
  await Bun.sleep(1500);
  writeFileSync(join(root, "job.release"), "");
  const db = new Database(join(home, "state.db"), { readonly: true });
  cleanups.push(() => db.close());
  const noticeTurns = () => db.query("select version from turn_traces where started_by = 'process'").all() as { version: string }[];
  await until(() => !alive(first.pid!) && noticeTurns().length > 0);
  expect(noticeTurns()).toEqual([{ version: "2.0" }]);
}, 60_000);

test("a release that fails after taking over gives ingress back to the one still serving", async () => {
  const { portal, release, serve, handoff, newest } = await setup(() => new FakePortal());
  const first = serve(release("1.0"));
  await until(() => portal.hub.some((c) => c.call === "release_queued"));
  const broken = release("bad");
  const handover = join(broken, "../portal/server/gateway/handover.ts");
  const text = await Bun.file(handover).text();
  await Bun.write(handover, text.replace("    this.#options.publish();\n    if (process.env.NOTIFY_SOCKET)", "    throw new Error(\"broken release\");\n    if (process.env.NOTIFY_SOCKET)"));

  const handed = await handoff(broken);
  expect(handed.code).toBe(1);
  expect(handed.out).toContain("exited");
  expect(newest()).toBe(first.pid!);
  expect(await portal.call("inbound", "chat-after", "hello", [], "m1")).toMatchObject({ delivery: "started" });
  await until(() => portal.replies("chat-after").length > 0);
  expect(portal.replies("chat-after")[0]).toContain(`quick-done-on-${first.pid}`);
}, 60_000);

class TestHub {
  readonly hub = new Hub(async () => null);
  connections = 0;
  readonly link = new GatewayLink({ onChange: up => {
    this.hub.connected = up;
    if (up) this.connections++;
  } }).serve(this.hub);
  readonly server: ReturnType<typeof Bun.serve<GatewaySocket>>;
  constructor(port = 0) {
    this.server = Bun.serve<GatewaySocket>({ hostname: "127.0.0.1", port,
      fetch: (req, server) => localTokenOk(req, "token") ? this.link.handle(req, server) : new Response(null, { status: 403 }),
      websocket: this.link.websocket });
  }
}

test("a routed update waits for desktop sharing to end and never reuses its grant", async () => {
  const { home, portal: { link }, serve, release, handoff } = await setup(() => new TestHub(), true);
  const router = serve(release("1.0"));
  await until(() => link.build?.version === "1.0" && existsSync(join(home, "gateway-control.json")));
  const id = crypto.randomUUID();
  const poll = (body: { challenge?: string; grant?: string } = {}) =>
    link.call("machine_poll", "default", id, { terminal: false, ...body }, "login") as Promise<{ challenge: string; sharing: boolean }>;
  const grant = "a".repeat(64);
  const share = await poll({ grant, challenge: (await poll()).challenge });
  expect(share.sharing).toBe(true);
  const waiting = Promise.withResolvers<void>();
  router.stdout!.on("data", data => { if (String(data).includes("waiting for desktop sharing")) waiting.resolve(); });
  const update = handoff(release("2.0"));
  await waiting.promise;
  const active = await poll({ grant, challenge: share.challenge });
  expect(active.sharing).toBe(true);
  expect(link.build?.version).toBe("1.0");
  const online = await poll();
  expect(online.sharing).toBe(false);
  expect((await update).code).toBe(0);
  expect(link.build?.version).toBe("2.0");
  expect((await poll({ grant, challenge: online.challenge })).sharing).toBe(false);
}, 30_000);

test("the portal keeps streaming and accepting messages through failed and successive cutovers", async () => {
  const { root, portal, serve, release, handoff, newest, listener } = await setup(() => new TestHub(), true);
  const { hub, link } = portal;
  serve(release("1.0"));
  await until(() => link.build?.version === "1.0" && existsSync(join(root, "home", "gateway-control.json")));
  const origin = await listener;
  const status = new URL("/api/status", origin);
  expect((await fetch(status)).status).toBe(401);
  const headers = { Authorization: "Bearer " + readFileSync(join(root, "home", "api-token"), "utf8").trim() };
  const owner = newest();
  const session = String(await link.call("new_thread", "long"));
  const frames: Array<{ type?: string; payload?: { text?: string; id?: string } }> = [];
  const client = { sendText: async (text: string) => { frames.push(JSON.parse(text)); } };
  hub.join(client); hub.watch(client, session);
  await hub.send(session, "gate long");
  await until(() => existsSync(join(root, "long.started")));
  const stream = String(await link.call("new_thread", "stream"));
  await hub.send(stream, "stream-fixture");
  await until(() => existsSync(join(root, "stream.started")));
  const stop = String(await link.call("new_thread", "stop"));
  await hub.send(stop, "gate abort");
  await until(() => existsSync(join(root, "abort.started")));
  const broken = release("bad");
  const path = join(broken, "../portal/server/gateway/handover.ts");
  await Bun.write(path, (await Bun.file(path).text()).replace('await this.#options.takeIngress(taken.modules);', 'throw new Error("bad release");'));
  expect((await handoff(broken)).code).toBe(1);
  expect(newest()).toBe(owner);
  expect((await hub.openPage(session)).running).toBe(true);
  for (const version of ["2.0", "3.0"]) {
    let finished = false;
    const isFinished = () => finished;
    const agent = release(version);
    // A call added after the router started still reaches the release serving it.
    const portalLink = join(agent, "../portal/server/gateway/transports/portal-link.ts");
    await Bun.write(portalLink, (await Bun.file(portalLink).text())
      .replace('"gateway_message",\n] as const;', '"gateway_message", "added_later",\n] as const;')
      .replace("      gateway_filters: ", `      added_later: () => "answered by ${version}",\n      gateway_filters: `));
    const promotion = handoff(agent).finally(() => { finished = true; });
    do {
      const response = await fetch(status, { headers });
      expect(response.status).toBe(200);
      expect((await response.json()).transports.portal).toBe(true);
      expect((await hub.openPage(session)).running).toBe(true);
      await Bun.sleep(5);
    } while (!isFinished());
    expect((await promotion).code).toBe(0);
    expect(link.build?.version).toBe(version);
    expect(await link.call("added_later")).toBe(`answered by ${version}`);
    expect(portal.connections).toBe(1);
  }
  expect(await hub.send(session, "steer-kept")).toMatchObject({ status: "queued" });
  await hub.send(stop, "/stop");
  await until(() => !hub.running.has(stop));
  expect(existsSync(join(root, "abort.release"))).toBe(false);
  const fresh = String(await link.call("new_thread", "new"));
  await hub.send(fresh, "hello");
  await until(async () => JSON.stringify((await hub.openPage(fresh)).messages).includes(`quick-done-on-${newest()}`));
  writeFileSync(join(root, "stream.release"), "");
  writeFileSync(join(root, "long.release"), "");
  await until(() => !hub.running.has(session) && !hub.running.has(stream));
  const messages = (await hub.openPage(stream)).messages;
  expect(messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["before and after"]);
  const final = frames.findLast(f => f.type === "gateway.message")?.payload?.text;
  expect(final).toContain(`long-done-on-${owner}`);
  expect(final).toContain("steer-kept");
  expect(frames.filter(f => f.type === "message.complete")).toHaveLength(1);
  await until(() => !alive(owner));
  const last = newest();
  // The update button's RPC must also get its answer on the original connection.
  await link.call("gateway_handoff");
  expect(newest()).not.toBe(last);
  expect(portal.connections).toBe(1);
  expect((await hub.openPage(stream)).messages).toEqual(messages);
}, 30_000);

test("retiring and serving turns both stay working after the portal restarts", async () => {
  const { root, portal, serve, release, handoff } = await setup(() => new TestHub(), true);
  serve(release("1.0"));
  await until(() => portal.link.build?.version === "1.0" && existsSync(join(root, "home", "gateway-control.json")));

  const retiringSession = String(await portal.link.call("new_thread", "retiring"));
  await portal.hub.send(retiringSession, "gate retiring");
  await until(() => existsSync(join(root, "retiring.started")));

  expect((await handoff(release("2.0"))).code).toBe(0);
  const servingSession = String(await portal.link.call("new_thread", "serving"));
  await portal.hub.send(servingSession, "gate serving");
  await until(() => existsSync(join(root, "serving.started")));

  // Restart Portal on the same loopback port with an empty Hub, like nako-portal.service restarting.
  const port = portal.server.port!;
  await portal.server.stop(true);
  const restarted = new TestHub(port);
  cleanups.push(() => restarted.server.stop(true));

  await until(() => restarted.link.connected);
  await until(() => restarted.hub.running.has(retiringSession) && restarted.hub.running.has(servingSession), 5_000);

  const retiringPage = await restarted.hub.openPage(retiringSession);
  expect(retiringPage.running).toBe(true);
  expect(retiringPage.status).toBe("working");
  expect((retiringPage.live as { tools: Array<{ name: string; state: string }> }).tools).toEqual([
    expect.objectContaining({ name: "terminal", state: "running" }),
  ]);

  const servingPage = await restarted.hub.openPage(servingSession);
  expect(servingPage.running).toBe(true);
  expect(servingPage.status).toBe("working");
  expect((servingPage.live as { tools: Array<{ name: string; state: string }> }).tools).toEqual([
    expect.objectContaining({ name: "terminal", state: "running" }),
  ]);

  const frames: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
  const client = { sendText: async (text: string) => { frames.push(JSON.parse(text)); } };
  restarted.hub.join(client);
  restarted.hub.watch(client, retiringSession);

  writeFileSync(join(root, "retiring.release"), "");
  writeFileSync(join(root, "serving.release"), "");
  await until(() => !restarted.hub.running.has(retiringSession) && !restarted.hub.running.has(servingSession));

  expect(restarted.hub.status.get(retiringSession)).toBe("done");
  expect(restarted.hub.status.get(servingSession)).toBe("done");
  expect(frames.some(f => f.type === "tool" && f.payload?.state === "done")).toBe(true);
}, 30_000);

// Point NAKO_LEGACY_FIXTURE at an unmodified v0.3.12 checkout. No download or host unit.
test.skipIf(!process.env.NAKO_LEGACY_FIXTURE)("the 0.3.12 updater starts the router, rolls back a refusal and preserves a running chat", async () => {
  const fixture = process.env.NAKO_LEGACY_FIXTURE!;
  const { root, home, portal, release, newest, modelOrigin } = await setup(() => new TestHub());
  writeFileSync(join(home, "config.yaml"), `model:\n  provider: anthropic\n  default: claude-sonnet-5-5\n  base_url: ${modelOrigin}\n`);
  const data = join(root, ".local/share/nako"), bin = join(root, "bin");
  mkdirSync(data, { recursive: true }); mkdirSync(bin);
  symlinkSync(join(root, "releases"), join(data, "releases"));
  const old = release("0.3.12");
  cpSync(join(fixture, "agent"), old, { recursive: true });
  cpSync(join(fixture, "scripts"), join(old, "../scripts"), { recursive: true });
  symlinkSync(join(old, ".."), join(data, "current"));
  mkdirSync(join(root, ".nako")); symlinkSync(join(root, "portal"), join(root, ".nako/nako-portal"));
  writeFileSync(join(root, "portal/server.json"), "{}");
  const executable = (name: string, code: string) => writeFileSync(join(bin, name), "#!/bin/bash\nset -eu\n" + code, { mode: 0o700 });
  executable("uv", "exit 1"); // Preflight dependency of the old installer only.
  executable("curl", '[[ ${@: -2:1} = -o ]] && printf "version=%s\\n" "$(cat "$HOME/offer")" > "${@: -1}"');
  // Run the real systemd-notify utility. A private receiver acknowledges its
  // barrier; this tests the wire message, not systemd's cgroup admission policy.
  const socket = join(root, "notify.sock");
  const receiver = Bun.spawn(["python3", "-c", `
import array, os, socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
s.bind(sys.argv[1])
while True:
    msg, ancillary, _, _ = s.recvmsg(4096, 256)
    if msg.startswith(b'MAINPID='):
        with open(sys.argv[2], 'wb') as f: f.write(msg)
    for level, kind, raw in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            fds = array.array('i'); fds.frombytes(raw)
            for fd in fds: os.close(fd)
`, socket, join(root, "mainpid")], { stdout:"ignore", stderr:"inherit" });
  cleanups.push(() => { receiver.kill(); });
  await until(() => existsSync(socket));
  executable("systemd-notify", '[[ ! -e "$HOME/refuse-mainpid" ]] || exit 1; exec /usr/bin/systemd-notify "$@"');
  executable("systemctl", `case "$2" in
    restart) [[ "$3" = nako-bun.service ]]; exec env NAKO_GATEWAY_LAUNCHER=1 bun "$HOME/.local/share/nako/current/agent/bin/nako-bun.ts" serve;;
    show-environment|daemon-reload|enable|try-restart) exit 0;; *) exit 1;; esac`);
  const env = { PATH: bin + ":" + process.env.PATH, HOME: root, NAKO_BUN_HOME: home, NOTIFY_SOCKET: socket, INVOCATION_ID: "fixture" };
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(reserve.port); await reserve.stop(true);
  const first = Bun.spawn([process.execPath, join(old, "bin/nako-bun.ts"), "serve", "--portal-dir", join(root, "portal"), "--port", port, "--no-mcp"], {env, stdout: "ignore", stderr: "inherit"});
  cleanups.push(() => { first.kill(); });
  await until(() => portal.link.build?.version === "0.3.12");
  const session = String(await portal.link.call("new_thread", "survivor"));
  await portal.hub.send(session, "gate migration"); await until(() => existsSync(join(root, "migration.started")));
  const offer = (version: string) => {
    const agent = release(version);
    cpSync(resolvePath(import.meta.dir, "../../../../scripts"), join(agent, "../scripts"), {recursive:true});
    writeFileSync(join(root, "offer"), version);
    return agent;
  };
  const update = () => Bun.spawn(["bash", join(data, "current/scripts/install.sh")], { env, stdout:"ignore", stderr:"inherit" }).exited;
  const bad = offer("broken");
  const path = join(bad, "../portal/server/gateway/router.ts");
  await Bun.write(path, (await Bun.file(path).text()).replace('await slot.peer.call("restart_work");', 'throw new Error("candidate readiness refused");'));
  expect(await update()).not.toBe(0);
  expect(readFileSync(join(data, "current/VERSION"), "utf8").trim()).toBe("0.3.12");
  expect(newest()).toBe(first.pid);
  offer("refused"); writeFileSync(join(root, "refuse-mainpid"), "");
  expect(await update()).not.toBe(0);
  rmSync(join(root, "refuse-mainpid"));
  expect(newest()).toBe(first.pid);
  expect(readFileSync(join(data, "current/VERSION"), "utf8").trim()).toBe("0.3.12");
  await until(async () => { try { return (await portal.hub.openPage(session)).running; } catch { return false; } });
  offer("routed"); expect(await update()).toBe(0);
  const main = readFileSync(join(root, "mainpid"), "utf8").trim();
  expect(main).not.toBe(`MAINPID=${newest()}`);
  const router = Number(main.split("=")[1]); expect(alive(router)).toBe(true);
  cleanups.push(() => { if (alive(router)) process.kill(router, "SIGTERM"); });
  expect(await portal.hub.send(session, "steer-kept")).toMatchObject({status:"queued"});
  writeFileSync(join(root, "migration.release"), "");
  await until(() => !portal.hub.running.has(session));
  expect(JSON.stringify((await portal.hub.openPage(session)).messages)).toContain(`migration-done-on-${first.pid}`);
  const connections = portal.connections, previous = newest();
  offer("next"); expect(await update()).toBe(0);
  expect(newest()).not.toBe(previous); expect(alive(router)).toBe(true);
  expect(portal.connections).toBe(connections); expect(portal.link.build?.version).toBe("next");
  expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(200);
  // On a subsequent service boot the unchanged `serve` entry starts a new
  // router. There is no previous agent and no inherited handover socket.
  const lastWorker = newest(); process.kill(router, "SIGTERM");
  await until(() => !alive(lastWorker) && !alive(router));
  const reboot = Bun.spawn([process.execPath, join(data, "current/agent/bin/nako-bun.ts"), "serve", "--portal-dir", join(root, "portal"), "--port", port, "--no-mcp"], { env, stdout:"ignore", stderr:"inherit" });
  cleanups.push(async () => { reboot.kill(); await reboot.exited; });
  await until(() => existsSync(join(home, "gateway-control.json")) && portal.link.build?.version === "next");
  expect(newest()).not.toBe(reboot.pid);
  expect(JSON.stringify((await portal.hub.openPage(session)).messages)).toContain(`migration-done-on-${first.pid}`);
}, 30_000);
