/** Chat alerts for phones holding the wake stream open. */
import type { z } from "zod";
import type { PhoneAlert as PhoneAlertSchema } from "./contracts/devices.ts";

export type PhoneAlert = z.infer<typeof PhoneAlertSchema>;

/** A phone that reconnects later than this doesn't hear old alerts. */
const REPLAY_MS = 30 * 60_000;

export class PhoneAlerts {
  readonly #phones = new Set<(alert: PhoneAlert) => void>();
  #recent: PhoneAlert[] = [];
  #lastId = 0;

  constructor(private readonly clock: () => number = () => Date.now() / 1000) {}

  send(session: string, title: string, body: string): void {
    const now = Math.round(this.clock() * 1000);
    // Start from wall time and keep ids increasing within this process even if the clock moves back.
    this.#lastId = Math.max(now, this.#lastId + 1);
    const alert: PhoneAlert = { kind: "alert", id: this.#lastId, session, title, body };
    this.#recent = [...this.#current(), alert];
    for (const phone of [...this.#phones]) phone(alert);
  }

  /** Sends a phone what it missed since alert `after` (0: nothing), then each alert until the returned function is called. */
  connect(phone: (alert: PhoneAlert) => void, after: number): () => void {
    this.#phones.add(phone);
    if (after > 0) for (const alert of this.#current()) if (alert.id > after) phone(alert);
    return () => this.#phones.delete(phone);
  }

  #current(): PhoneAlert[] {
    const oldest = this.clock() * 1000 - REPLAY_MS;
    return this.#recent.filter((alert) => alert.id > oldest);
  }
}
