import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ModuleContext } from "../api.ts";
import type { CommentSource } from "./watch.ts";

const DAY = 86_400_000;
type Channel = { id: string; address: string; hash: string; expires: number; resource: string };
const digest = (token: string) => createHash("sha256").update(token).digest();

/** Only a wake-up. The saved Drive cursor, not the request, decides what to read. */
export function watchShares(ctx: ModuleContext, source: CommentSource, address: string, seeded: Promise<void>, read: () => Promise<void>) {
  const stop = new AbortController();
  let opening: { id: string; hash: string } | undefined;
  let running = false;
  let dirty = false;
  function wake() {
    dirty = true;
    if (running) return;
    running = true;
    void drain();
  }
  async function drain() {
    while (dirty && !stop.signal.aborted) {
      dirty = false;
      await read().catch((error) => console.error("comment watch: reading changes failed", error));
    }
    running = false;
  }

  ctx.webhook("changes", async ({ headers }) => {
    const token = headers.get("x-goog-channel-token");
    const id = headers.get("x-goog-channel-id");
    if (!token || !id) return new Response(null, { status: 401 });
    const matches = (hash: string) => timingSafeEqual(digest(token), Buffer.from(hash, "hex"));
    // The initial sync may arrive before watch returns. The post-registration read covers it.
    if (opening?.id === id && matches(opening.hash)) return new Response(null, { status: 204 });
    const channel = await ctx.store.get<Channel>("channel");
    if (!channel || channel.address !== address || channel.expires <= Date.now() || id !== channel.id
      || channel.resource !== headers.get("x-goog-resource-id") || !matches(channel.hash)) return new Response(null, { status: 401 });
    wake();
    return new Response(null, { status: 204 });
  });

  let registering = false;
  async function renew(starting = false) {
    if (registering) return;
    registering = true;
    try {
      await seeded;
      const previous = await ctx.store.get<Channel>("channel");
      if (previous?.address === address && previous.expires > Date.now() + DAY) {
        if (starting) wake();
        return;
      }
      const drive = source(ctx.rootHome);
      const cursor = await ctx.store.get<string>("changes:");
      if (!drive || !cursor || stop.signal.aborted) return;
      const id = randomUUID();
      const token = randomBytes(32).toString("hex");
      const expires = Date.now() + 6 * DAY;
      opening = { id, hash: digest(token).toString("hex") };
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
      const result = await drive.watchChanges(cursor, { id, token, address, expiration: String(expires) }, signal);
      if (result.id !== id || !result.resourceId || !(Number(result.expiration) > Date.now())) throw new Error("Drive didn't confirm the change channel");
      if (stop.signal.aborted) return;
      await ctx.store.set("channel", { ...opening, address, expires: Number(result.expiration), resource: result.resourceId } satisfies Channel);
      wake();
    } finally {
      opening = undefined;
      registering = false;
    }
  }
  ctx.every(60_000, renew);
  void renew(true).catch((error) => console.error("comment watch: registering changes failed", error));
  return () => stop.abort();
}
