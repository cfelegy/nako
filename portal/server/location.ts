/** Latest phone-reported location, on-demand refresh over the live socket, and HTTP routes. */
import type { z } from "zod";
import { ReportLocation, type LocationFix as LocationFixSchema, type LocationSnapshot as LocationSnapshotSchema } from "./contracts/devices.ts";
import { BadRequestError, isRecord } from "./errors.ts";
import type { Hub } from "./hub/api.ts";
import { json, jsonObject, readJson, requireLogin, type Handler, type Origin } from "./reply.ts";
import type { Store } from "./store/store.ts";

const META_KEY = "location";
const MAX_PROVIDER = 32;
export const DEFAULT_REFRESH_TIMEOUT_MS = 4000;

export type LocationFix = z.infer<typeof LocationFixSchema>;

export type LocationSnapshot = z.infer<typeof LocationSnapshotSchema>;

export type LocationRefreshResult = LocationSnapshot & {
  refreshed: boolean;
};

type LocationHub = Pick<Hub, "clients" | "broadcast">;

const REPORT_ERRORS = {
  lat: "lat must be a number between -90 and 90",
  lon: "lon must be a number between -180 and 180",
  accuracy: "accuracy must be a non-negative number",
  captured_at: "captured_at must be a positive unix timestamp in seconds",
  provider: "provider must be a string",
};

/** Reads a phone's report, naming the first field it got wrong. */
function readReport(raw: unknown): z.infer<typeof ReportLocation> {
  const parsed = ReportLocation.safeParse(jsonObject(raw));
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path[0];
  throw new BadRequestError(typeof field === "string" && field in REPORT_ERRORS ? REPORT_ERRORS[field as keyof typeof REPORT_ERRORS] : "Invalid location");
}

function parseFix(raw: unknown): LocationFix | null {
  if (!isRecord(raw)) return null;
  const { lat, lon, accuracy, captured_at, received_at, provider } = raw;
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  if (typeof captured_at !== "number" || !Number.isFinite(captured_at)) return null;
  if (typeof received_at !== "number" || !Number.isFinite(received_at)) return null;
  const acc = accuracy === null || accuracy === undefined
    ? null
    : typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null;
  const prov = typeof provider === "string" && provider.trim() ? provider.trim().slice(0, MAX_PROVIDER) : null;
  return { lat, lon, accuracy: acc, captured_at, received_at, provider: prov };
}

export class LocationTracker {
  readonly #waiters = new Set<() => void>();

  constructor(
    private readonly store: Store,
    private readonly hub: LocationHub,
    private readonly clock: () => number = () => Date.now() / 1000,
  ) {}

  read(): LocationSnapshot {
    const fix = parseFix(this.store.meta(META_KEY, null));
    if (!fix) return { location: null, age_seconds: null };
    return { location: fix, age_seconds: Math.max(0, Math.round(this.clock() - fix.captured_at)) };
  }

  record(body: z.infer<typeof ReportLocation>): LocationSnapshot {
    const { lat, lon } = body;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new BadRequestError(REPORT_ERRORS.lat);
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new BadRequestError(REPORT_ERRORS.lon);
    let accuracy: number | null = null;
    if (body.accuracy !== undefined && body.accuracy !== null) {
      if (!Number.isFinite(body.accuracy) || body.accuracy < 0) throw new BadRequestError(REPORT_ERRORS.accuracy);
      accuracy = Math.round(body.accuracy * 10) / 10;
    }
    const now = this.clock();
    const rawCaptured = body.captured_at;
    let capturedAt = now;
    if (rawCaptured !== undefined && rawCaptured !== null) {
      if (!Number.isFinite(rawCaptured) || rawCaptured <= 0) throw new BadRequestError(REPORT_ERRORS.captured_at);
      // Guard against millisecond timestamps or far-future clock skew.
      const seconds = rawCaptured > 1e12 ? rawCaptured / 1000 : rawCaptured;
      capturedAt = Math.min(seconds, now + 60);
    }
    const provider = body.provider?.trim() ? body.provider.trim().slice(0, MAX_PROVIDER) : null;

    const fix: LocationFix = {
      lat,
      lon,
      accuracy,
      captured_at: Math.round(capturedAt),
      received_at: Math.round(now),
      provider,
    };
    this.store.setMeta(META_KEY, fix);
    const waiting = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiting) wake();
    return { location: fix, age_seconds: Math.max(0, Math.round(now - fix.captured_at)) };
  }

  clear(): void {
    this.store.setMeta(META_KEY, null);
  }

  async refresh(timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS): Promise<LocationRefreshResult> {
    if (this.hub.clients.size === 0) {
      return { ...this.read(), refreshed: false };
    }
    let refreshed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => {
      const done = (updated: boolean) => {
        if (timer) clearTimeout(timer);
        this.#waiters.delete(onUpdate);
        if (updated) refreshed = true;
        resolve();
      };
      const onUpdate = () => done(true);
      this.#waiters.add(onUpdate);
      timer = setTimeout(() => done(false), Math.max(1, timeoutMs));
    });
    await this.hub.broadcast({ kind: "location.request" });
    await waited;
    return { ...this.read(), refreshed };
  }
}

export function locationRoutes(store: Store, origin: Origin, tracker: LocationTracker): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  return {
    "GET /api/location": auth(() => json(tracker.read())),
    "POST /api/location": auth(async (request) => json(tracker.record(readReport(await readJson(request))))),
    "DELETE /api/location": auth(() => {
      tracker.clear();
      return json({ ok: true });
    }),
  };
}
