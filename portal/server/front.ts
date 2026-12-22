import type { Server } from "bun";
import { DropConnection, SocketUpgrade, keepClose, type NativeSocket } from "./reply.ts";

export type Native = (request: Request) => Response | Promise<Response>;
/** A socket a native route answers itself (routes/ws.ts). */
type Owned = { native: NativeSocket };

// Above every limit the routes set themselves (60 MiB bodies, 80 MiB link frames), so theirs decide.
const MAX_BODY = 256 * 1024 * 1024;
const MAX_FRAME = 128 * 1024 * 1024;

/** Loopback listener for HTTP requests and WebSocket upgrades forwarded from the public port. */
export function front(port: number, native: Native) {
  async function answer(request: Request, server: Server<Owned>): Promise<Response | undefined> {
    try {
      const answer = await native(request);
      if (!(answer instanceof SocketUpgrade)) return answer;
      if (server.upgrade(request, { data: { native: answer.socket } })) return undefined;
      return new Response("Handshake error", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    } catch (error) {
      if (!(error instanceof DropConnection)) throw error;
      // Let the connection time out without sending an HTTP response.
      server.timeout(request, 1);
      return new Promise<Response>(() => {});
    }
  }

  return Bun.serve<Owned>({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_BODY,
    idleTimeout: 0,
    fetch: async (request, server) => keepClose(request, await answer(request, server)),
    websocket: {
      maxPayloadLength: MAX_FRAME,
      open: (ws) => void ws.data.native.open(ws),
      message: (ws, message) => void ws.data.native.message(message),
      close: (ws) => ws.data.native.closed(),
    },
  });
}
