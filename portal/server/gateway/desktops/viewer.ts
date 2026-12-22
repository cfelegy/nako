import { z } from "zod";
import { DesktopRequest, type DesktopInput, type DesktopReply, type SkydiveCommand, type SkydiveStatus } from "./request.ts";
import { activeHold, hold, lockSeat, privacy, privateHost, protectedSeat, registerHold, resume, sharedGeneration } from "./privacy.ts";
import { type Desktop, type DesktopManager, grim } from "./manager.ts";
import { editableFocus } from "./focus.ts";
import { capturePng, DesktopVideo, ownerFrame } from "./video.ts";

// Only the loopback Portal link reads individual video packets.
const ViewerRequest = z.union([DesktopRequest, z.object({ action: z.literal("video"), ticket: z.string() })]);

export type DesktopLease = {
  desk: Desktop; signal: AbortSignal; capture: () => Promise<string>;
  handoff: {
    working?: () => boolean;
    watching?: (connected: boolean) => void;
    pause?: () => void; acquired?: () => void; failed?: () => void; resume?: (notice: string) => void;
  };
};
export type MachineLease = {
  desk?: never;
  scope?: { account: string; id: string };
  signal: AbortSignal;
  display: { platform: "windows" | "macos"; width: number; height: number };
  capture: () => Promise<string>;
  input: (events: z.infer<typeof DesktopInput>[], check: () => void) => Promise<void>;
  frame?: (jpeg: Buffer) => void;
};
export type DiveLease = DesktopLease | MachineLease;
type Control = (lease: DiveLease, command?: z.infer<typeof SkydiveCommand>) => z.infer<typeof SkydiveStatus> | undefined;
type SessionResolver = (lease: DiveLease) => Promise<string | undefined>;
const controls = new Map<string, Control>();
const sessionResolvers = new Map<string, SessionResolver>();

export function skydiveControl(manager: DesktopManager) {
  return controls.get(manager.root);
}

export function registerSkydive(manager: DesktopManager, control: Control, resolveSession?: SessionResolver) {
  controls.set(manager.root, control);
  if (resolveSession) sessionResolvers.set(manager.root, resolveSession);
  return () => {
    controls.delete(manager.root);
    sessionResolvers.delete(manager.root);
  };
}

// One Waymote control socket per open viewer, never one per click. Only the
// gateway resolves ports and display sockets. Losing the client releases input.
const viewers = new Map<string, Viewer>();
const parked = new Set<Viewer>();
class Viewer {
  readonly lifetime = new AbortController();
  ticket = crypto.randomUUID();
  generation?: string;
  socket?: WebSocket;
  readonly handoff: DesktopLease["handoff"] = {};
  paused = false;
  watch?: { desk: Desktop; valid: (live: Desktop) => boolean };
  readonly instance: string;
  readonly name: string;
  readonly root: string;
  sequence = 0;
  revision = 0;
  sentRevision = false;
  capturing = false;
  video?: DesktopVideo;
  hidden = false;
  timeout = setTimeout(() => this.close(), 3000);

  constructor(readonly manager: DesktopManager, desk: Desktop) {
    this.generation = sharedGeneration(desk);
    this.instance = manager.viewerInstance(desk);
    this.name = desk.name;
    this.root = manager.root;
  }

  async acquire(desk: Desktop) {
    this.lifetime.signal.throwIfAborted();
    this.generation = sharedGeneration(desk);
    const socket = this.socket = new WebSocket(`ws://127.0.0.1:${desk.viewerPort}/control`);
    await new Promise<void>((resolve, reject) => {
      const lost = () => {
        if (this.socket === socket) this.close();
        reject(new Error("Desktop control unavailable"));
      };
      socket.addEventListener("open", () => socket.send("acquire"));
      socket.addEventListener("close", lost);
      socket.addEventListener("error", lost);
      socket.addEventListener("message", ({ data }) => {
        if (this.socket !== socket || typeof data !== "string") return;
        const message = JSON.parse(data);
        if (message.type !== "control-state") return;
        if (message.state === "active") {
          if (!parked.has(this)) this.attach();
          resolve();
        } else if (message.state === "busy" || viewers.has(this.ticket) || parked.has(this)) {
          this.close();
          reject(new Error("Desktop is in use"));
        }
      });
    });
  }

  checkTicket(ticket: string) {
    if (viewers.get(ticket) !== this) throw new Error("Desktop viewer closed");
  }

  check(d: Desktop) {
    if (this.lifetime.signal.aborted || this.paused || sharedGeneration(d) !== this.generation) throw new Error("Desktop sharing changed");
    return d;
  }

  attach() {
    if (parked.delete(this)) {
      this.ticket = crypto.randomUUID();
      this.hidden = false;
      this.sentRevision = false;
      this.handoff.watching?.(true);
    }
    viewers.set(this.ticket, this);
    this.touch();
  }

  touch() {
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.disconnect(), 8000);
  }

  // Expire the ticket immediately. Only an active task can keep the seat.
  disconnect() {
    clearTimeout(this.timeout);
    viewers.delete(this.ticket);
    this.watch = undefined;
    this.stopVideo();
    this.capturing = false;
    if (!this.handoff.working) return this.close();
    if (this.socket?.readyState === WebSocket.OPEN) this.send({ kind: "release" });
    parked.add(this);
    this.handoff.watching?.(false);
    this.checkWork();
  }

  private checkWork() {
    try {
      const desk = current(this.manager, this.name, this.instance);
      if (!this.paused) this.check(desk);
      if (this.handoff.working?.()) {
        this.timeout = setTimeout(() => this.checkWork(), 1000).unref();
        return;
      }
    } catch { /* Lost the desktop or its sharing generation. */ }
    this.close();
  }

  close() {
    clearTimeout(this.timeout);
    parked.delete(this);
    this.lifetime.abort();
    viewers.delete(this.ticket);
    this.watch = undefined;
    this.detach();
  }

  stopVideo() {
    this.video?.close();
    this.video = undefined;
  }

  detach() {
    this.stopVideo();
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.send({ kind: "release" });
      this.socket.send("release");
    }
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  // Waymote v2 control records: type, state, two little-endian arguments, sequence.
  send(event: z.infer<typeof DesktopInput>) {
    if (!this.socket) throw new Error("Desktop paused");
    const sequence = event.kind === "release" ? 0 : ++this.sequence;
    if (event.kind === "text") {
      this.socket.send(JSON.stringify({ type: "text", action: "commit", text: event.value, sequence }));
      return;
    }
    const record = Buffer.alloc(16);
    record[0] = 2;
    record.writeUInt32LE(sequence, 12);
    switch (event.kind) {
      case "motion":
        record[1] = 1;
        record.writeUInt32LE(Math.min(65535, event.x), 4);
        record.writeUInt32LE(Math.min(65535, event.y), 8);
        break;
      case "button":
        record[1] = 2;
        record[2] = Number(event.down);
        record.writeUInt32LE(event.right ? 0x111 : 0x110, 4);
        break;
      case "scroll":
        record[1] = 3;
        record.writeFloatLE(Math.max(-4096, Math.min(4096, event.dx)), 4);
        record.writeFloatLE(Math.max(-4096, Math.min(4096, event.dy)), 8);
        break;
      case "key":
        if (event.code > 0x2ff) throw new Error("Invalid desktop key");
        record[1] = 4;
        record[2] = Number(event.down);
        record.writeUInt32LE(event.code, 4);
        break;
      case "release":
        record[1] = 5;
        break;
    }
    this.socket.send(record);
  }

  // Shared capture and input stay disconnected until we regain control.
  async packet(desk: Desktop) {
    if (this.hidden) return "";
    if (this.paused) {
      const watch = this.watch;
      if (!watch) return "";
      // Limit sign-in previews to a few frames per second.
      await Bun.sleep(150);
      const valid = () => this.watch === watch && !this.hidden && watch.valid(current(this.manager, this.name, this.instance));
      if (!valid()) return "";
      return ownerFrame(watch.desk, valid).catch(() => "");
    }
    this.check(desk);
    const video = this.video ??= new DesktopVideo(desk.viewerPort);
    try {
      const packet = await video.next();
      return this.video === video ? packet : "";
    } catch (error) {
      if (this.video === video) throw error;
      return "";
    }
  }
}

async function frame(desk: Desktop, prefix: string, previous: string) {
  const bytes = await capturePng(grim(desk, prefix, "-c", "-t", "png", "-l", "0", "-"));
  const hash = Bun.hash(bytes).toString(16);
  if (previous === hash) return { hash };
  const image = new Bun.Image(bytes);
  const { width, height } = await image.metadata();
  if (width > 1920 || height > 1920) image.resize(1920, 1920, { fit: "inside" });
  const jpeg = await image.jpeg({ quality: 85 }).buffer();
  return { hash, jpeg: jpeg.toString("base64") };
}

function pauseViewers(manager: DesktopManager, desk: Desktop, generation: string) {
  const group = [...viewers.values(), ...parked].filter(v => v.root === manager.root && v.name === desk.name && v.instance === desk.instance);
  for (const v of group) {
    v.revision++;
    v.paused = true;
    v.handoff.pause?.();
    v.detach();
  }
  return {
    acquired: (watch?: Viewer["watch"]) => {
      for (const v of group) {
        if (v.generation === generation && viewers.has(v.ticket)) v.watch = watch;
        v.handoff.acquired?.();
      }
    },
    stopWatching: () => { for (const v of group) v.watch = undefined; },
    close: () => { for (const v of group) { v.handoff.failed?.(); v.close(); } },
    async resume(notice: string) {
      for (const v of group) {
        if (v.lifetime.signal.aborted) continue;
        try {
          await v.acquire(current(manager, v.name, v.instance));
          v.lifetime.signal.throwIfAborted();
          v.revision++;
          v.paused = false;
          v.handoff.resume?.(notice);
        } catch { v.handoff.failed?.(); v.close(); }
      }
    },
  };
}

export type PrivateHandoffOptions = {
  sessionId: string;
  label: string;
  credentials?: boolean;
  signal: AbortSignal;
  run: (ctx: { signal: AbortSignal; check: () => boolean; move: (sessionId: string) => void }) => Promise<string>;
};

export async function withPrivateDesktop(manager: DesktopManager, desk: Desktop, opts: PrivateHandoffOptions): Promise<{ status?: string; error?: string }> {
  if (!desk.instance || !protectedSeat(desk) || !privateHost(manager)) {
    return { error: "Private desktop hold unavailable." };
  }
  const release = lockSeat(manager, desk);
  if (!release) return { error: "Desktop busy or changed. Try again." };
  try {
    const before = privacy(desk);
    if (!before?.shared || before.blocked || opts.signal.aborted) return { error: "Desktop is unavailable." };
    const paused = pauseViewers(manager, desk, before.generation);
    let notice = "Nako finished.";
    let generation = "";
    try {
      await hold(desk, before.generation, async (lost, check, fresh) => {
        generation = fresh;
        const stop = AbortSignal.any([opts.signal, lost]);
        if (stop.aborted || !check()) return true;
        const valid = () => !stop.aborted && check();
        const registered = registerHold(manager, desk, {
          generation: fresh,
          sessionId: opts.sessionId,
          label: opts.label,
          credentials: opts.credentials,
          check: valid,
        });
        try {
          paused.acquired(opts.credentials ? {
            desk,
            valid: live => valid() && privacy(live)?.generation === fresh,
          } : undefined);
          notice = await opts.run({ signal: stop, check: valid, move: registered.move });
        } catch {
          notice = "Nako stopped.";
        } finally {
          paused.stopWatching();
          registered.release();
        }
        return check();
      });
      await resume(desk, generation);
      await paused.resume(notice);
      return { status: notice };
    } catch {
      paused.close();
      return { error: "Private handoff interrupted. Stop and restart the desktop before sharing." };
    }
  } finally {
    release();
  }
}

function current(manager: DesktopManager, name: string, instance: string) {
  const desk = manager.read(name);
  if (!desk || manager.viewerInstance(desk) !== instance) throw new Error("Desktop changed or closed");
  return desk;
}

function status(manager: DesktopManager, viewer: Viewer, desk: Desktop, command?: z.infer<typeof SkydiveCommand>) {
  const signal = viewer.lifetime.signal;
  const capture = async () => {
    const check = () => viewer.check(current(manager, desk.name, viewer.instance));
    const { jpeg } = await frame(check(), manager.prefix, "");
    check();
    return jpeg!;
  };
  const skydive = skydiveControl(manager)?.({ desk, signal, capture, handoff: viewer.handoff }, command);
  const held = viewer.paused && !viewer.watch ? activeHold(manager, desk) : undefined;
  return { revision: viewer.revision || undefined, skydive, signingIn: held?.label };
}

async function openViewer(manager: DesktopManager, name: string, instance: string) {
  const desk = current(manager, name, instance);
  if ((await manager.status(desk)).state !== "running") throw new Error("Desktop is not running");
  if (activeHold(manager, desk)) throw new Error("Private handoff in progress");
  const liveDesk = current(manager, name, instance);
  for (const task of parked) {
    if (task.root !== manager.root || task.name !== name || task.instance !== instance) continue;
    task.check(liveDesk);
    task.attach();
    return { ticket: task.ticket, stream: true, ...status(manager, task, liveDesk) };
  }
  const viewer = new Viewer(manager, liveDesk);
  try {
    await viewer.acquire(liveDesk);
    if (activeHold(manager, desk)) throw new Error("Private handoff in progress");
    const live = viewer.check(current(manager, name, instance));
    const resolver = sessionResolvers.get(manager.root);
    if (resolver) {
      await resolver({ desk: live, signal: viewer.lifetime.signal, capture: async () => "", handoff: viewer.handoff }).catch(() => undefined);
    }
    return { ticket: viewer.ticket, stream: true, ...status(manager, viewer, live) };
  } catch (error) {
    viewer.close();
    throw error;
  }
}

function staleCommand(cmd?: z.infer<typeof SkydiveCommand>) {
  return cmd?.kind === "stop" ? cmd : undefined;
}

async function input(manager: DesktopManager, viewer: Viewer, desk: Desktop,
  request: Extract<z.infer<typeof DesktopRequest>, { action: "input" }>) {
  const { ticket, skydive: cmd } = request;
  viewer.hidden = request.hidden === true;
  if (viewer.hidden) viewer.stopVideo();
  // Old clicks, speech and private answers must not cross the handoff in either direction.
  if ((request.revision ?? 0) !== viewer.revision) {
    if (request.revision === undefined && viewer.sentRevision) throw new Error("Reopen the desktop in an updated viewer.");
    viewer.sentRevision = true;
    return { ticket, ...status(manager, viewer, desk, staleCommand(cmd)) };
  }
  if (viewer.paused) {
    const local = cmd?.kind === "audio" || cmd?.kind === "stop" || cmd?.kind === "cancel_task" || viewer.handoff.pause ? cmd : undefined;
    return { ticket, ...status(manager, viewer, desk, local) };
  }
  viewer.check(desk);
  if (request.events.length > 256) throw new Error("Too many desktop events");
  for (const event of request.events) viewer.send(event);
  const reply = { ticket, ...status(manager, viewer, desk, request.skydive) };
  if (request.checkFocus && request.events.some(e => e.kind === "button" && !e.right && !e.down)) {
    const editable = await editableFocus(desk.cdpPort);
    viewer.checkTicket(ticket);
    if (viewer.paused) return { ticket, ...status(manager, viewer, desk) };
    viewer.check(current(manager, desk.name, viewer.instance));
    return { ...reply, editable };
  }
  return reply;
}

export async function viewDesktop(manager: DesktopManager, name: string, value: unknown): Promise<z.infer<typeof DesktopReply> & { video?: string }> {
  const request = ViewerRequest.parse(value);
  if (request.action === "open") return openViewer(manager, name, request.instance);
  const { ticket } = request;
  const viewer = viewers.get(ticket);
  if (!viewer || viewer.root !== manager.root || viewer.name !== name) throw new Error("Desktop viewer expired");
  if (request.action === "close") {
    if (request.stop) viewer.close();
    else viewer.disconnect();
    return { ticket };
  }
  try {
    const desk = current(manager, name, viewer.instance);
    if (request.action !== "video") viewer.touch();
    if (request.action === "input") return await input(manager, viewer, desk, request);
    if (request.action !== "video") viewer.check(desk);
    if (viewer.capturing) throw new Error("Desktop capture already in progress");
    viewer.capturing = true;
    const watch = viewer.watch;
    const data = request.action === "video"
      ? { video: await viewer.packet(desk) }
      : await frame(desk, manager.prefix, request.previous);
    viewer.checkTicket(ticket);
    viewer.capturing = false;
    const live = current(manager, name, viewer.instance);
    if ("video" in data) {
      if (!data.video || viewer.hidden || watch !== viewer.watch) return { ticket, video: "" };
      if (watch) return { ticket, video: watch.valid(live) ? data.video : "" };
    }
    viewer.check(live);
    return { ticket, ...data };
  } catch (error) {
    if (viewers.has(ticket)) viewer.disconnect();
    throw error;
  }
}
