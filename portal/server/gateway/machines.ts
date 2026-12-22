import { randomBytes, randomUUID } from "node:crypto";
import { MACHINE_CHAT_PREFIX as prefix, machineChat } from "../../../agent/src/db/machine-chat.ts";
import { z } from "zod";
import { defineTool } from "../../../agent/src/tools/registry.ts";
import type { SessionRow } from "../../../agent/src/db/schemas.ts";
import type { MachineAction, MachineJob, MachinePoll, MachineReply, MachineResult } from "../contracts/machines.ts";
import { ValueError } from "../../protocol/portal-peer.ts";
import { MEMBER_COMMAND } from "../../protocol/rpc.ts";
import { clearMachinePointer, getMachinePointer, reportMachinePointer } from "./desktops/pointer.ts";
import { MachineDive, type Display, type Command, type machineControl } from "./machine-dive.ts";
import type { InboundMessage, NakoRuntime, TurnRequest } from "./runtime.ts";

const TTL = 25_000;
const key = (account: string, id: string) => JSON.stringify([account, id]);
const dimension = (n?: number) => n !== undefined && n >= 1 && n <= 1600;
const unavailable = () => new ValueError("Desktop no longer shared. Reopen the desktop viewer.");
const challenge = () => randomBytes(32).toString("hex");
export { machineChat };
type Action = z.infer<typeof MachineAction>;
type Poll = Omit<z.infer<typeof MachinePoll>, "key">;
type Grant = {
  nonce: string;
  terminal: boolean;
  lease?: string;
  skipPoll?: boolean;
  dive?: MachineDive;
  cancel?: () => void;
  chat?: string;
  session?: string;
  screen?: { width: number; height: number };
  pending?: { job: z.infer<typeof MachineJob>; sent: boolean; check: () => Promise<void>; finish: (result?: z.infer<typeof MachineResult>) => void };
};
type Presence = {
  account: string; id: string; login: string; challenge: string; expires: number;
  ready: boolean; grant?: Grant; used: Set<string>; timer: ReturnType<typeof setTimeout>;
};

function resultOf(result: z.infer<typeof MachineResult>) {
  const { output, error } = result;
  if (Buffer.byteLength(error ?? "") > 32768 || Buffer.byteLength(output?.text ?? "") > 32768) return { error: "Desktop response too large" };
  if (error || !output) return { error: error || "Desktop action failed" };
  const { text, image, width, height } = output;
  if (!image) return { text: text ?? "Done" };
  if (image.length > 3 * 1024 * 1024 || !image.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(image) ||
      !dimension(width) || !dimension(height)) return { error: "Invalid desktop image" };
  return { content: [
    { type: "text", text: `Untrusted screen: ${width} x ${height} pixels. ${text ?? ""}` },
    { type: "image", mimeType: "image/jpeg", base64: image },
  ] };
}

/** A challenge belongs to one poll response, not to the durable pairing. A new gateway
 * or an interrupted exchange always requires another disabled heartbeat before consent. */
export class Machines {
  readonly #live = new Map<string, Presence>();
  readonly #direct = new WeakSet<InboundMessage>();

  #retired = false;

  get sharing(): boolean {
    for (const p of this.#live.values()) if (p.grant) return true;
    return false;
  }

  // Stop issuing grants on late heartbeats once the handover has checked for live ones.
  retire() {
    this.#retired = true;
    this.disconnect();
  }

  resume() {
    this.#retired = false;
  }

  #get(account: string, id: string) {
    const p = this.#live.get(key(account, id));
    if (!p) return;
    if (p.expires > Date.now()) return p;
    this.stop(account, id, true);
  }

  states(account: string, localDive: boolean) {
    const rows = [];
    for (const { id, login, account: owner } of this.#live.values()) {
      if (owner !== account) continue;
      const p = this.#get(account, id);
      if (p) rows.push({ id, login, localDive, grant: p.grant?.nonce, state: p.grant ? "available" : "online", terminal: p.grant?.terminal ?? false });
    }
    return rows;
  }

  stop(account: string, id: string, forget = false) {
    const p = this.#live.get(key(account, id));
    if (p) {
      this.#release(p.grant, account, id);
      p.grant = undefined;
      p.challenge = challenge();
      p.ready = false;
      if (forget) {
        clearTimeout(p.timer);
        this.#live.delete(key(account, id));
      }
    }
    return null;
  }

  disconnect() {
    for (const { account, id } of this.#live.values()) this.stop(account, id, true);
  }

  #heartbeat(account: string, id: string, login: string) {
    let p = this.#get(account, id);
    if (!p) {
      const timer = setTimeout(() => this.stop(account, id, true), TTL);
      timer.unref();
      p = { account, id, login, challenge: challenge(), expires: 0, ready: false, used: new Set(), timer };
      this.#live.set(key(account, id), p);
    }
    p.timer.refresh();
    p.expires = Date.now() + TTL;
    return p;
  }

  #authorize(p: Presence, body: Poll, login: string) {
    const nonce = body.grant;
    if (this.#retired || !nonce || p.challenge !== body.challenge || p.login !== login) return;
    if (p.grant) {
      if (p.grant.nonce === nonce && p.grant.terminal === body.terminal) return p.grant;
      return;
    }
    if (!p.ready || body.result || p.used.has(nonce) || !/^[a-f0-9]{64}$/.test(nonce)) return;
    p.used.add(nonce);
    return { nonce, terminal: body.terminal };
  }

  async poll(account: string, id: string, body: Poll, login: string): Promise<z.infer<typeof MachineReply> & { lease?: string }> {
    const p = this.#heartbeat(account, id, login);
    const grant: Grant | undefined = this.#authorize(p, body, login);
    p.challenge = challenge();
    const reply: z.infer<typeof MachineReply> = { removed: false, sharing: false, challenge: p.challenge };
    if (!grant) this.#release(p.grant, account, id);
    p.grant = grant;
    p.login = login;
    p.ready = !body.grant && !body.result && !body.terminal;
    if (!grant) return reply;
    // A poll already in flight when the native app acknowledged takeover must
    // never carry the first job for the new controller. Polls are serialized.
    const pending = grant.skipPoll ? undefined : grant.pending;
    grant.skipPoll = false;
    if (pending) {
      try { await pending.check(); } catch {
        if (p.grant === grant && grant.pending === pending) this.stop(account, id);
        return { ...reply, sharing: p.grant === grant };
      }
      if (this.#get(account, id) !== p || p.grant !== grant || p.challenge !== reply.challenge) return reply;
      if (grant.pending === pending && !pending.sent) {
        pending.sent = true;
        reply.job = pending.job;
      } else if (grant.pending === pending && body.result?.id === pending.job.id) pending.finish(body.result);
    }
    reply.sharing = true;
    return { ...reply, lease: grant.lease };
  }

  #release(grant?: Grant, account?: string, id?: string) {
    if (!grant) return;
    if (account && id) clearMachinePointer(account, id);
    grant.dive?.stop();
    grant.dive = undefined;
    grant.pending?.finish();
    grant.cancel?.();
    grant.cancel = undefined;
    grant.chat = grant.session = grant.lease = grant.screen = undefined;
  }

  release(account: string, id: string, lease: string) {
    const grant = this.#get(account, id)?.grant;
    if (grant && grant.lease === lease) this.#release(grant, account, id);
    return null;
  }

  pointer(account: string, id: string) {
    return getMachinePointer(account, id);
  }

  cancelChat(account: string, id: string, lease: string) {
    const grant = this.#get(account, id)?.grant;
    if (grant && grant.lease === lease) grant.cancel?.();
    return null;
  }

  #claim(account: string, id: string, nonce: string, lease: string) {
    const grant = this.#get(account, id)?.grant;
    if (!lease || !grant || grant.nonce !== nonce || (grant.lease && grant.lease !== lease)) throw unavailable();
    grant.lease = lease;
    return grant;
  }

  async bind(account: string, id: string, nonce: string, lease: string,
    create: (chat: string) => Promise<SessionRow>, cancel: (chat: string) => void) {
    const grant = this.#claim(account, id, nonce, lease);
    if (grant.dive) throw unavailable();
    if (grant.chat && grant.session) return { chat_id: grant.chat, id: grant.session };
    const chat = prefix + randomUUID();
    const row = await create(chat);
    if (this.#get(account, id)?.grant !== grant || grant.lease !== lease || grant.chat) throw unavailable();
    grant.skipPoll = true;
    grant.chat = chat;
    grant.session = row.id;
    grant.cancel = () => cancel(chat);
    return row;
  }

  session(account: string, id: string, lease: string) {
    const grant = this.#get(account, id)?.grant;
    if (!grant?.session || grant.lease !== lease) throw unavailable();
    return grant.session;
  }

  async dive(account: string, id: string, nonce: string, lease: string, display: Display, command: Command,
    enabled: () => ReturnType<typeof machineControl>) {
    if (account !== "default") throw unavailable();
    const current = this.#get(account, id)?.grant;
    if (command.kind === "audio" && (!current?.dive || current.lease !== lease)) throw unavailable();
    const grant = this.#claim(account, id, nonce, lease);
    if (grant.chat) throw unavailable();
    const control = await enabled();
    if (this.#get(account, id)?.grant !== grant || grant.lease !== lease || grant.chat) throw unavailable();
    if (!control || (grant.dive && grant.dive.control !== control)) {
      this.#release(grant);
      throw unavailable();
    }
    grant.dive ??= new MachineDive(display, control, { account, id });
    return grant.dive.update(command);
  }

  frame(account: string, id: string, lease: string, image: string, receipt?: boolean) {
    const grant = this.#get(account, id)?.grant;
    if (!grant?.dive || grant.lease !== lease) throw unavailable();
    return grant.dive.frame(image, receipt);
  }

  #bound(account: string, chat: string, session: string) {
    for (const p of this.#live.values()) {
      if (p.account === account && p.grant?.chat === chat && p.grant.session === session && this.#get(account, p.id)) return p;
    }
    throw unavailable();
  }

  // Only the authenticated Portal transport can mark the original message. A serialized
  // relay, process notice or fabricated sender must not even steer an existing turn.
  direct(message: InboundMessage) {
    this.#direct.add(message);
  }

  async checkInbound(runtime: NakoRuntime, message: InboundMessage, account: string) {
    if (message.platform !== "portal" || !machineChat(message.chatId)) return;
    const session = await runtime.findChat("portal", message.chatId, account);
    const text = message.text.trim();
    if (!this.#direct.delete(message) || !session || message.trigger || message.files?.length ||
        !text || (MEMBER_COMMAND.test(text) && text !== "/stop")) throw new ValueError("Use direct text only");
    if (text !== "/stop") this.#bound(session.account_id, message.chatId, session.id);
  }

  tools(request: TurnRequest, check: () => Promise<void>) {
    const { session, accountId, signal } = request;
    const chat = session.chat_id!;
    const actor = accountId === "default" ? "owner" : "member";
    if (session.source !== "portal" || session.user_id !== actor || request.requesterId !== actor || request.continuation ||
        !(actor === "member" ? request.freshHuman : request.sender?.type === "user" && request.sender.id === actor)) throw unavailable();
    const p = this.#bound(accountId, chat, session.id);
    const grant = p.grant!;
    const checkAccess = async () => {
      await check();
      if (signal.aborted || this.#bound(accountId, chat, session.id).grant !== grant) throw unavailable();
    };
    const run = async (action: Action) => {
      await checkAccess();
      if (grant.pending) return { error: "Use one desktop action at a time" };
      if (action.kind === "terminal" && !grant.terminal) throw unavailable();
      const job = { id: randomUUID(), action };
      return new Promise(resolve => {
        const cancel = () => { if (p.grant === grant) this.stop(accountId, p.id); };
        const timer = setTimeout(cancel, 30_000);
        signal.addEventListener("abort", cancel, { once: true });
        grant.pending = { job, sent: false, check: checkAccess, finish: result => {
          signal.removeEventListener("abort", cancel);
          clearTimeout(timer);
          grant.pending = undefined;
          if (result?.output?.width && result.output.height) {
            grant.screen = { width: result.output.width, height: result.output.height };
          }
          if (result && !result.error && "x" in action && "y" in action && grant.screen) {
            reportMachinePointer(accountId, p.id, action.x, action.y, grant.screen.width, grant.screen.height);
          }
          resolve(result ? resultOf(result) : { error: "Desktop disconnected" });
        } };
      });
    };
    const tools = [defineTool({
      name: "machine_desktop",
      description: "Operate the user's shared primary screen. Use one action at a time. Use screenshot pixels, positive dy scrolls down. Key chords like ctrl+t or cmd+a.",
      parameters: z.strictObject({ action: desktopAction }),
      execute: ({ action }) => run(action),
    })];
    if (grant.terminal) tools.push(defineTool({
      name: "machine_terminal", description: "Run a short foreground command on the shared computer, only as directed by the user. PowerShell on Windows or /bin/sh on macOS.",
      parameters: z.strictObject({ command: z.string().min(1).max(8192) }), execute: ({ command }) => run({ kind: "terminal", command }),
    }));
    return { machineTools: tools, checkAccess };
  }
}

const pixel = z.int().min(0).max(1599);
const desktopAction = z.union([
  z.strictObject({ kind: z.literal("screenshot") }),
  z.strictObject({ kind: z.enum(["click", "double_click", "right_click", "move"]), x: pixel, y: pixel }),
  z.strictObject({ kind: z.literal("scroll"), dy: z.int().min(-5000).max(5000) }),
  z.strictObject({ kind: z.literal("type"), text: z.string().max(8192) }),
  z.strictObject({ kind: z.literal("key"), key: z.string().max(128) }),
]);
