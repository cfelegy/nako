/** WebSocket client registry, per-session subscriptions, and bounded-concurrency frame delivery. */
import { Frame as FrameSchema } from "../contracts.ts";
import type { Frame, HubClient } from "./api.ts";

export const SEND_TIMEOUT = 5;
export const SEND_CONCURRENCY = 32;

export class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

class SendTimeout extends Error {}

function within<T>(work: Promise<T>, seconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeout()), seconds * 1000);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class ClientRegistry {
  readonly clients = new Set<HubClient>();
  readonly subscribers = new Map<string, Set<HubClient>>();
  readonly viewing = new Map<HubClient, string>();
  readonly looking = new Set<HubClient>();
  readonly #slots = new Slots(SEND_CONCURRENCY);
  readonly #sendTimeout: number;
  readonly #onRead: (session: string | null | undefined) => void;

  constructor(sendTimeout: number, onRead: (session: string | null | undefined) => void) {
    this.#sendTimeout = sendTimeout;
    this.#onRead = onRead;
  }

  join(client: HubClient) {
    this.clients.add(client);
  }

  leave(client: HubClient) {
    this.clients.delete(client);
    this.viewing.delete(client);
    this.looking.delete(client);
    for (const [session, watchers] of [...this.subscribers]) {
      watchers.delete(client);
      if (!watchers.size) this.subscribers.delete(session);
    }
  }

  watch(client: HubClient, session: string | null) {
    const shown = this.viewing.get(client);
    this.viewing.delete(client);
    if (shown !== undefined) {
      const watchers = this.subscribers.get(shown);
      watchers?.delete(client);
      if (!watchers?.size) this.subscribers.delete(shown);
    }
    if (session === null) return;
    let watchers = this.subscribers.get(session);
    if (!watchers) this.subscribers.set(session, (watchers = new Set()));
    watchers.add(client);
    this.viewing.set(client, session);
    this.#onRead(session);
  }

  look(client: HubClient, looking: boolean) {
    if (looking) {
      this.looking.add(client);
      this.#onRead(this.viewing.get(client));
    } else {
      this.looking.delete(client);
    }
  }

  seen(session: string | null | undefined) {
    for (const client of this.looking) if (this.viewing.get(client) === session) return true;
    return false;
  }

  async sendFrames(clients: Iterable<HubClient>, message: Frame) {
    const targets = [...clients];
    if (!targets.length) return;
    const raw = JSON.stringify(FrameSchema.parse(message));
    await Promise.all(targets.map((client) => this.#slots.run(async () => {
      try {
        await within(client.sendText(raw), this.#sendTimeout);
      } catch {
        this.leave(client);
        // It missed a frame: closing makes it reconnect and read the current state.
        void client.close?.(1013, "Fell behind");
      }
    })));
  }
}
