/** Send alarms over the phone wake stream and track reports of ringing, missed or stopped alarms. */
import { randomUUID } from "node:crypto";
import type { PhoneAlerts } from "./alerts.ts";
import { BadRequestError } from "./errors.ts";
import type { z } from "zod";
import { ReportWake, WakeStreamQuery, type Wake as WakeSchema, type WakeReport, type WakeState as WakeStateSchema } from "./contracts/devices.ts";
import { cookies, httpError, json, jsonObject, readBody, readQuery, requireLogin, type Handler, type Origin } from "./reply.ts";
import type { Store } from "./store/store.ts";

const META_KEY = "wake";
const TITLE_MAX = 120;
const BODY_MAX = 1000;
/** A phone that connects later than this doesn't ring for an old alarm. */
const PENDING_SECONDS = 30 * 60;
const HEARTBEAT_MS = 45_000;
const ANSWER_MS = 10_000;

export type WakeState = z.infer<typeof WakeStateSchema>;
export type Wake = z.infer<typeof WakeSchema>;
export type WakeStatus = { wake: Wake | null; phones_connected: number };

export class WakeAlarm {
  readonly #phones = new Set<(wake: Wake) => void>();
  readonly #watchers = new Set<() => void>();

  constructor(private readonly store: Store, private readonly clock: () => number = () => Date.now() / 1000, private readonly answerMs = ANSWER_MS) {}

  status(): WakeStatus {
    return { wake: this.store.meta(META_KEY, null) as Wake | null, phones_connected: this.#phones.size };
  }

  ring(title: string, body: string): Wake {
    return this.#save({ id: randomUUID(), title, body, state: "sent", sent_at: Math.round(this.clock()) });
  }

  /** What the phone says happened. A report about an alarm that was replaced or already ended changes nothing. */
  report(id: string, state: z.infer<typeof WakeReport>): void {
    const { wake } = this.status();
    if (wake?.id !== id || wake.state === state || wake.state === "stopped" || wake.state === "missed") return;
    this.#save({ ...wake, state });
  }

  /** Sends a phone the alarm it may have missed, then every change until the returned function is called. */
  connect(phone: (wake: Wake) => void): () => void {
    this.#phones.add(phone);
    const { wake } = this.status();
    if (wake && (wake.state === "sent" || wake.state === "ringing") && this.clock() - wake.sent_at < PENDING_SECONDS) phone(wake);
    return () => this.#phones.delete(phone);
  }

  /** Waits until a phone answers the alarm, or for `timeoutMs`. */
  async answered(id: string, timeoutMs = this.answerMs): Promise<WakeStatus> {
    const waiting = () => {
      const { wake } = this.status();
      return wake?.id === id && wake.state === "sent";
    };
    if (waiting()) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#watchers.delete(check);
          resolve();
        };
        const check = () => {
          if (!waiting()) done();
        };
        const timer = setTimeout(done, timeoutMs);
        this.#watchers.add(check);
      });
    }
    return this.status();
  }

  #save(wake: Wake): Wake {
    this.store.setMeta(META_KEY, wake);
    for (const phone of [...this.#phones]) phone(wake);
    for (const check of [...this.#watchers]) check();
    return wake;
  }
}

/** Rings from a request body: `title` is required, `body` optional. */
export function ringFrom(alarm: WakeAlarm, raw: unknown): Wake {
  const { title, body } = jsonObject(raw);
  if (typeof title !== "string" || !title.trim()) throw new BadRequestError("Say what the alarm is for");
  return alarm.ring(title.trim().slice(0, TITLE_MAX), typeof body === "string" ? body.trim().slice(0, BODY_MAX) : "");
}

export function wakeRoutes(store: Store, origin: Origin, alarm: WakeAlarm, alerts: PhoneAlerts): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";

  function stream(request: Request) {
    const token = cookies(request).get(cookie);
    const after = readQuery(request, WakeStreamQuery).alerts ?? null;
    const encoder = new TextEncoder();
    let disconnect = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            // A phone that's gone must not keep the others from ringing.
            disconnect();
          }
        };
        // The first bytes send the headers, so the phone knows it's connected.
        write(":\n\n");
        const leave = alarm.connect((wake) => write(`data: ${JSON.stringify(wake)}\n\n`));
        const mute = after === null ? () => {} : alerts.connect((alert) => {
          if (store.login(token)) write(`data: ${JSON.stringify(alert)}\n\n`);
        }, Number(after));
        const beat = setInterval(() => {
          if (store.login(token)) return write(":\n\n");
          disconnect();
          controller.close();
        }, HEARTBEAT_MS);
        disconnect = () => {
          clearInterval(beat);
          leave();
          mute();
        };
      },
      cancel: () => disconnect(),
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }

  return {
    "GET /api/wake/stream": (request) => {
      requireLogin(store, request, cookie);
      return stream(request);
    },
    "POST /api/wake/test": async (request) => {
      requireLogin(store, request, cookie);
      const { id } = alarm.ring("Test alarm", "This is how Nako wakes you up.");
      const { wake } = await alarm.answered(id);
      if (wake?.id === id && wake.state === "sent") {
        // Prevent a late connection from replaying the unanswered test during the pending window.
        alarm.report(id, "missed");
        throw httpError(503, "No phone answered the test alarm");
      }
      return json({ ok: true });
    },
    "POST /api/wake/{id}": async (request, params) => {
      requireLogin(store, request, cookie);
      const { state } = await readBody(request, ReportWake, "Unknown alarm state");
      alarm.report(params.id!, state);
      return json({ ok: true });
    },
  };
}
