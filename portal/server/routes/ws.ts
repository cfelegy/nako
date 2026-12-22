/** Client WebSocket lifecycle and logout/passkey revocation routes. */
import { Frame as FrameSchema, Watch } from "../contracts.ts";
import { BadRequestError } from "../errors.ts";
import type { Frame, Hub, HubClient } from "../hub/api.ts";
import { handshakeRefusal } from "../hub/link.ts";
import { SocketUpgrade, cookies, httpError, json, requireLogin, type Handler, type Origin, type SocketPeer } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import { memberChat, ownerChat } from "./users.ts";
import type { Store } from "../store/store.ts";
import { SESSION_ID } from "../../../agent/src/transcript/transcript.ts";
import { equal, unb64url } from "../webauthn.ts";

export type SocketClient = HubClient & {
  readonly token: string;
  readonly credential: Uint8Array;
  revoked: boolean;
  close(code: number, reason: string): Promise<void> | void;
};

export class Sockets {
  readonly all = new Set<SocketClient>();
  constructor(private readonly hub: Pick<Hub, "leave">) {}

  async revoke(matches: (client: SocketClient) => boolean) {
    const clients = [...this.all].filter(matches);
    for (const client of clients) {
      client.revoked = true;
      this.hub.leave(client);
    }
    await Promise.all(clients.map((client) => client.close(1008, "Login revoked")));
  }
}

export function loginRoutes(store: Store, origin: Origin, sockets: Sockets): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const secure = origin.scheme === "https";
  return {
    "POST /api/logout": async (request) => {
      const token = cookies(request).get(cookie);
      store.endLogin(token);
      await sockets.revoke((client) => client.token === token);
      const response = json({ ok: true });
      response.headers.append("Set-Cookie", `${cookie}=""; expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Max-Age=0; Path=/; SameSite=Strict${secure ? "; Secure" : ""}`);
      return response;
    },
    "POST /api/passkeys/{id}/remove": async (request, params) => {
      const current = requireLogin(store, request, cookie);
      const target = unb64url(params.id!);
      if (equal(target, current)) throw new BadRequestError("Sign in with another passkey to remove this one");
      if (!store.removeCredential(target, store.account(current).account_id)) throw httpError(404);
      await sockets.revoke((client) => equal(client.credential, target));
      return json({ ok: true });
    },
  };
}

export const MAX_SOCKET_MESSAGE = 1024 * 1024;
const OPEN = 1;

export type SocketHub = Pick<Hub, "connected" | "hermesBuild" | "join" | "leave" | "watch" | "look" | "statusFrames" | "sticker">;

const presence = Watch.partial();
const gatewayFrame = (hub: SocketHub): Frame => (hub.connected ? { kind: "hub.connected", hermes: hub.hermesBuild } : { kind: "hub.disconnected" });

async function socketFrame(raw: string, owner: boolean, owns: (id: string) => Promise<boolean>) {
  const frame = JSON.parse(raw) as Frame;
  if (owner) {
    if ("session" in frame && !await owns(frame.session)) return null;
    if (frame.kind === "session.moved" && (!await owns(frame.from) || !await owns(frame.to))) return null;
    return raw;
  }
  switch (frame.kind) {
    case "hub.connected": return JSON.stringify({ kind: frame.kind, hermes: null });
    case "hub.disconnected": case "status.synced": case "sessions.changed": return raw;
    case "status": case "alert": case "event": case "model.changed": return await owns(frame.session) ? raw : null;
    case "session.moved": return await owns(frame.from) && await owns(frame.to) ? raw : null;
    default: return null;
  }
}

export function socketRoutes(store: Store, origin: Origin, hub: SocketHub, sockets: Sockets, db: StateDbPool): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  return {
    "GET /ws": (request) => {
      const credential = requireLogin(store, request, cookie);
      const token = cookies(request).get(cookie) ?? "";
      const refused = handshakeRefusal(request);
      if (refused) return refused;
      const { account_id: accountId, role } = store.account(credential);
      const owns = async (id: string) => {
        const sessions = await db.sessions();
        if (role === "owner") return ownerChat(await sessions.getSession(id));
        return await sessions.getKv(`portal:role:${accountId}`) === role && memberChat(await sessions.getSession(id), accountId);
      };
      let watching = 0;
      let delivery = Promise.resolve();
      let peer: SocketPeer;
      let client: SocketClient | null = null;
      const signedOut = () => client?.revoked || !sameCredential(store.login(token), credential);
      const close = (code: number, reason: string) => {
        if (peer.readyState === OPEN) peer.close(code, reason);
      };
      const send = async (frame: Frame) => client?.sendText(JSON.stringify(FrameSchema.parse(frame)));
      return new SocketUpgrade({
        async open(opened) {
          peer = opened;
          if (signedOut() || store.account(credential).role !== role) return close(1008, "Login revoked");
          client = {
            token, credential, revoked: false,
            async sendText(raw) {
              const write = (data: string) => {
                if (this.revoked) return;
                // A negative count means the frame is queued behind a slow reader, not lost; only 0 is a drop.
                if (peer.readyState !== OPEN || peer.send(data) === 0) throw new Error("the socket closed");
              };
              // Preserve event order across asynchronous authorization checks.
              delivery = delivery.then(async () => {
                const allowed = await socketFrame(raw, role === "owner", owns);
                if (!allowed || this.revoked) return;
                if (signedOut()) return close(1008, "Login revoked");
                write(allowed);
              });
              return delivery;
            },
            close,
          };
          sockets.all.add(client);
          hub.join(client);
          try {
            await send(gatewayFrame(hub));
            for (const frame of hub.statusFrames()) await send(frame);
            await send({ kind: "status.synced" });
            await send(hub.sticker());
          } catch {
            peer.terminate();
          }
        },
        async message(data) {
          if (!client) return;
          if (Buffer.byteLength(data) >= MAX_SOCKET_MESSAGE) return close(1009, "");
          if (signedOut()) return close(1008, "Login revoked");
          if (typeof data !== "string") return;
          let raw: unknown;
          try {
            raw = JSON.parse(data);
          } catch {
            return;
          }
          const parsed = presence.safeParse(raw);
          if (!parsed.success) return;
          const frame = parsed.data;
          if (Object.hasOwn(frame, "watch")) {
            const session = typeof frame.watch === "string" ? frame.watch : "";
            const sequence = ++watching;
            const allowed = SESSION_ID.test(session) && await owns(session);
            if (sequence !== watching || signedOut()) return;
            hub.watch(client, allowed ? session : null);
          }
          if (typeof frame.looking === "boolean") hub.look(client, frame.looking);
        },
        closed() {
          if (!client) return;
          client.revoked = true;
          sockets.all.delete(client);
          hub.leave(client);
        },
      });
    },
  };
}

const sameCredential = (a: Uint8Array | null, b: Uint8Array) => a !== null && equal(a, b);
