import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MEMBER_COMMAND } from "../../protocol/rpc.ts";
import { MachinePublish, MachineReceipt, type MachinePlatform } from "../contracts/machines.ts";
import { DesktopInput, SkydiveStatus, type DesktopRequest } from "../contracts/workspace.ts";
import type { Hub } from "../hub/api.ts";
import { httpError, SocketUpgrade, type SocketPeer } from "../reply.ts";
import type { Store } from "../store/store.ts";

type Input = z.infer<typeof DesktopInput>;
type Request = Extract<z.infer<typeof DesktopRequest>, { action: "input" }>;
type Mode = { kind: "direct" | "call" | "nako"; lease: string; receipt?: boolean };
const diveFrame = z.object({ status: SkydiveStatus, events: DesktopInput.array().optional() });
const inactive = (message = "") => ({ active: false, message });
const disconnected = () => httpError(409, "Desktop disconnected");

// Read the native encoders' JPEG frame header before handing an image to either decoder.
function dimensions(jpeg: Buffer) {
  if (jpeg.length > 3 * 1024 * 1024 || jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) return;
  for (let i = 2; i + 10 < jpeg.length && jpeg[i] === 255;) {
    const marker = jpeg[i + 1];
    const size = jpeg.readUInt16BE(i + 2);
    if (size < 2 || i + 2 + size > jpeg.length) return;
    if (marker === 192 || marker === 194) {
      const height = jpeg.readUInt16BE(i + 5), width = jpeg.readUInt16BE(i + 7);
      if (size >= 11 && [width, height].every(n => n >= 2 && n <= 1600 && n % 2 === 0)) return { width, height };
      return;
    }
    if (marker === 218) return;
    i += 2 + size;
  }
}

function validate(events: Input[]) {
  let bytes = 0;
  if (events.length > 256) throw httpError(400);
  for (const e of events) {
    if (e.kind === "motion" && (e.x > 65535 || e.y > 65535)) throw httpError(400);
    if (e.kind === "scroll" && (Math.abs(e.dx) > 4096 || Math.abs(e.dy) > 4096)) throw httpError(400);
    if (e.kind === "text") bytes += Buffer.byteLength(e.value);
  }
  if (bytes > 8192) throw httpError(400);
}

export class MachineViewer {
  readonly ticket = randomUUID();
  readonly viewer = randomUUID();
  readonly #timer = setInterval(() => this.live(), 500);
  #expires = Date.now() + 8000;
  #poll = Date.now();
  #frame = Date.now();
  #hidden = false;
  #screen?: { width: number; height: number };
  #stream?: ReadableStreamDefaultController<Uint8Array>;
  #peer?: SocketPeer;
  #sequence = 0;
  #receipts = new Map<number, (ok: boolean) => void>();
  #mode?: Mode;
  #status: z.infer<typeof SkydiveStatus> = inactive();
  #busy = false;
  #sending = false;
  #releasing?: Promise<void>;
  #next = 0;
  #closed = false;

  constructor(readonly store: Store, readonly hub: Hub, readonly account: string, readonly id: string,
    readonly platform: z.infer<typeof MachinePlatform>, readonly login: string, readonly publisher: string,
    readonly grant: string, readonly localDive: boolean, readonly remove: () => void) {
    this.#timer.unref();
  }

  live() {
    if (this.#closed) return false;
    const now = Date.now();
    if (now < this.#expires && now - this.#poll < 5000 && now - this.#frame < 8000 && this.hub.connected &&
        this.store.hasMachine(this.account, this.id) && this.store.machineLoginActive(this.account, this.login) &&
        this.store.machineLoginActive(this.account, this.publisher)) return true;
    this.close();
    return false;
  }

  close(code = 1000) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.remove();
    this.#peer?.close(code);
    this.#stream?.close();
    for (const finish of this.#receipts.values()) finish(false);
    if (this.#mode) void this.#release(this.#mode).catch(() => {});
  }

  poll(login: string, grant?: string) {
    if (this.publisher !== login || this.grant !== grant) this.close();
    if (!this.live()) return;
    this.#poll = Date.now();
    return this.viewer;
  }

  accepts(lease?: string) {
    return this.#peer && this.#mode?.kind === "nako" && this.#mode.lease === lease;
  }

  publish() {
    let peer: SocketPeer;
    let timer: ReturnType<typeof setTimeout>;
    return new SocketUpgrade({
      open: socket => {
        peer = socket;
        timer = setTimeout(() => peer.terminate(), 4000);
      },
      message: data => {
        try {
          if (!this.live()) return peer.close(1008);
          if (this.#peer !== peer) {
            if (this.#peer || typeof data !== "string" || data.length > 1024) return peer.close(1008);
            const { viewer, key, grant } = MachinePublish.parse(JSON.parse(data));
            if (this.viewer !== viewer || this.grant !== grant || !this.store.hasMachine(this.account, this.id, key)) return peer.close(1008);
            this.#peer = peer;
            clearTimeout(timer);
            if (!peer.send(JSON.stringify({ sequence: 0, events: [] }))) this.close(1011);
          } else if (typeof data === "string") {
            if (data.length > 256) return this.close(1008);
            const { sequence, ok } = MachineReceipt.parse(JSON.parse(data));
            const finish = this.#receipts.get(sequence);
            if (!finish) return this.close(1008);
            finish(ok);
          } else this.#video(data);
        } catch {
          if (this.#peer === peer) this.close(1008);
          else peer.close(1008);
        }
      },
      closed: () => {
        clearTimeout(timer);
        if (this.#peer === peer) this.close();
      },
    });
  }

  stream() {
    if (this.#stream) throw httpError(409);
    return new Response(new ReadableStream<Uint8Array>({
      start: controller => { this.#stream = controller; },
      cancel: () => { this.#stream = undefined; this.close(); },
    }), { headers: { "Content-Type": "application/octet-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store" } });
  }

  #video(jpeg: Buffer) {
    const size = dimensions(jpeg);
    if (!size) return this.close(1008);
    const mode = this.#mode;
    if (mode && (this.#screen?.width !== size.width || this.#screen.height !== size.height)) return this.close();
    this.#screen = size;
    this.#frame = Date.now();
    if (!this.#hidden && this.#stream && (this.#stream.desiredSize ?? 0) > 0) {
      const record = Buffer.allocUnsafe(4 + jpeg.length);
      record.writeUInt32LE(jpeg.length);
      jpeg.copy(record, 4);
      this.#stream.enqueue(record);
    }
    if (mode && mode.kind !== "nako" && !this.#sending && this.#frame >= this.#next) {
      this.#next = this.#frame + 100;
      void this.#forward(mode, jpeg);
    }
  }

  async #forward(mode: Mode, jpeg: Buffer) {
    this.#sending = true;
    try {
      const data = await this.hub.backend("machine_frame", this.account, this.id, mode.lease, jpeg.toString("base64"), mode.receipt);
      if (this.#mode !== mode || !this.live()) return;
      const { status, events } = diveFrame.parse(data);
      mode.receipt = undefined;
      this.#status = status;
      if (!status.active) await this.#finish(mode);
      else if (events?.length) mode.receipt = await this.#control(events);
    } catch {
      if (this.#mode === mode || this.#releasing) this.close();
    } finally {
      this.#sending = false;
    }
  }

  #control(events: Input[]) {
    validate(events);
    if (!this.live() || !this.#peer) throw disconnected();
    const sequence = ++this.#sequence;
    const packet = JSON.stringify({ sequence, events });
    if (Buffer.byteLength(packet) > 128 * 1024) throw httpError(400);
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.close(1011), 4000);
      this.#receipts.set(sequence, ok => {
        this.#receipts.delete(sequence);
        clearTimeout(timer);
        resolve(ok);
      });
      if (!this.#peer!.send(packet)) this.close(1011);
    });
  }

  async #finish(mode: Mode) {
    this.#releasing = this.#release(mode);
    await this.#releasing;
    this.#releasing = undefined;
  }

  async #release(mode: Mode) {
    this.#mode = undefined;
    const stop = this.hub.backend("machine_release", this.account, this.id, mode.lease);
    if (this.#closed) { await stop; return; }
    const [ok] = await Promise.all([this.#control([]), stop]).catch(() => {
      this.close(1011);
      throw disconnected();
    });
    if (!ok || !this.live()) {
      this.close(1011);
      throw disconnected();
    }
  }

  reply(audio?: string) {
    return { ticket: this.ticket, stream: true, skydive: { ...this.#status, audio }, localDive: this.localDive };
  }

  async input({ events, skydive: cmd, pointer, hidden }: Request) {
    if (this.#busy) throw httpError(409);
    if (pointer || cmd?.kind === "guided_call") throw httpError(400);
    if (cmd && cmd.kind !== "nako" && cmd.kind !== "stop" && cmd.kind !== "cancel_task" && !this.localDive) throw httpError(403);
    validate(events);
    this.#hidden = hidden === true;
    this.#busy = true;
    this.#expires = Date.now() + 8000;
    try {
      if (this.#releasing) await this.#releasing;
      const manual = events.some(e => e.kind !== "motion" && e.kind !== "release");
      if (manual || cmd?.kind === "stop") {
        if (this.#mode) await this.#release(this.#mode);
        this.#status = inactive();
      }
      let audio: string | undefined;
      if (cmd?.kind === "cancel_task" && !manual) {
        if (this.#mode?.kind === "nako") {
          await this.hub.backend("machine_cancel", this.account, this.id, this.#mode.lease);
        } else if (this.#mode && this.#screen) {
          const display = { platform: this.platform, ...this.#screen };
          const result = await this.hub.backend("machine_dive", this.account, this.id, this.grant, this.#mode.lease, display, cmd);
          if (this.#mode && this.live()) {
            const { audio: playback, ...status } = SkydiveStatus.parse(result);
            this.#status = status;
            if (!status.active) await this.#finish(this.#mode);
            else audio = playback;
          }
        }
      } else if (cmd && cmd.kind !== "stop" && cmd.kind !== "cancel_task" && !manual) {
        if (cmd.kind === "audio" && this.#mode?.kind !== "call") return this.reply();
        if (!this.#screen || !this.#peer || !this.#stream) throw httpError(409);
        const text = "text" in cmd ? cmd.text?.trim() : undefined;
        if (text !== undefined && (!text || Buffer.byteLength(text) > 32000 || MEMBER_COMMAND.test(text))) throw httpError(400);
        const kind = cmd.kind === "audio" ? "call" : cmd.kind;
        if (this.#mode && this.#mode.kind !== kind) throw httpError(409);
        const mode = this.#mode ?? { kind, lease: randomUUID() };
        const starting = !this.#mode;
        if (starting && !await this.#control([])) throw disconnected();
        if (!this.live()) throw disconnected();
        if (starting && kind !== "nako") this.#sending = true;
        this.#mode = mode;
        try {
          if (cmd.kind === "nako") {
            await this.hub.backend("machine_chat", this.account, this.id, this.grant, mode.lease, cmd.text.trim());
            await this.hub.broadcast({ kind: "sessions.changed" });
          } else {
            const display = { platform: this.platform, ...this.#screen };
            const result = await this.hub.backend("machine_dive", this.account, this.id, this.grant, mode.lease, display, cmd);
            if (this.#mode === mode && this.live()) {
              // Audio belongs to this exchange only, not subsequent frame or status polls.
              const { audio: playback, ...status } = SkydiveStatus.parse(result);
              this.#status = status;
              if (!status.active) await this.#finish(mode);
              else audio = playback;
            }
          }
        } finally {
          if (starting && kind !== "nako") this.#sending = false;
          if (this.#closed) await this.hub.backend("machine_release", this.account, this.id, mode.lease);
        }
      } else if (events.length && !this.#mode && this.#screen && !await this.#control(events)) {
        this.#status = inactive("Input blocked on this computer.");
      }
      if (this.#mode?.kind === "nako") {
        this.#status = SkydiveStatus.parse(await this.hub.backend("machine_status", this.account, this.id, this.#mode.lease));
      }
      if (!this.live()) throw disconnected();
      return this.reply(audio);
    } catch (error) {
      if (this.#mode || this.#releasing) this.close();
      throw error;
    } finally {
      this.#busy = false;
    }
  }
}
