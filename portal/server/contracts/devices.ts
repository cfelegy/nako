/** Public JSON for phones: wake-up alarms, chat alerts on the wake stream, and reported location. */
import { z } from "zod";
import { Acknowledged } from "../contracts.ts";

const text = z.string();
const id = text.min(1);

/** `sent` awaits a report. `missed` and `stopped` are final. Unanswered tests count as missed. */
export const WakeState = z.enum(["sent", "ringing", "missed", "stopped"]);
/** What a phone may say happened to an alarm. */
export const WakeReport = z.enum(["ringing", "missed", "stopped"]);
export const Wake = z.object({ id, title: text, body: text, state: WakeState, sent_at: z.int() });
export const AlertKind = z.enum(["alert"]);
/** `id` is a time-based cursor for replaying alerts after a reconnect. */
export const PhoneAlert = z.object({ kind: AlertKind, id: z.int(), session: id, title: text, body: text });
/** One `data:` frame on the wake stream. */
export const WakeStreamEvent = z.union([PhoneAlert, Wake]);
/** `alerts`: the last alert id the phone got; absent, the stream sends no chat alerts. */
export const WakeStreamQuery = z.object({ alerts: text.optional() });
export const ReportWake = z.object({ state: WakeReport });

export const LocationFix = z.object({
  lat: z.number(), lon: z.number(), accuracy: z.number().nullable(), captured_at: z.int(), received_at: z.int(), provider: text.nullable(),
});
export const LocationSnapshot = z.object({ location: LocationFix.nullable(), age_seconds: z.int().nullable() });
/** `captured_at` is unix seconds; milliseconds are accepted too. */
export const ReportLocation = z.strictObject({
  lat: z.number(), lon: z.number(), accuracy: z.number().nullish(), captured_at: z.number().nullish(), provider: text.nullish(),
});

export const endpoints = {
  "GET /api/wake/stream": { name: "wake_stream", query: WakeStreamQuery, response: "stream" },
  "POST /api/wake/test": { name: "test_wake", response: Acknowledged },
  "POST /api/wake/{id}": { name: "report_wake", body: ReportWake, response: Acknowledged },
  "GET /api/location": { name: "get_location", response: LocationSnapshot },
  "POST /api/location": { name: "report_location", body: ReportLocation, response: LocationSnapshot },
  "DELETE /api/location": { name: "clear_location", response: Acknowledged },
} as const;
