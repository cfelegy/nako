import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hub as HubApi } from "./hub/api.ts";
import { Hub } from "./hub/hub.ts";
import { LocationTracker, locationRoutes } from "./location.ts";
import { portal, portalOrigin } from "./reply.ts";
import { localApp } from "./routes/local.ts";
import type { GroupHandlers } from "./routes/groups.ts";
import type { StateDbPool } from "./state-db.ts";
import { Store } from "./store/store.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-location-"));
  let now = 1_800_000_000;
  const clock = () => now;
  const store = new Store(join(dir, "portal.db"), { clock });
  const passkey = new Uint8Array([1, 2, 3]);
  store.addCredential(passkey, new Uint8Array([4, 5]), 0, "phone");
  const token = store.startLogin(passkey);
  const origin = portalOrigin("https://portal.example.test");
  const hub = new Hub(async () => null);
  const tracker = new LocationTracker(store, hub, clock);
  const app = portal(origin, locationRoutes(store, origin, tracker));
  const local = localApp("secret-local-token", {
    stateDb: {} as StateDbPool,
    hub: hub as unknown as HubApi,
    groups: {} as GroupHandlers,
    location: tracker,
  });
  return {
    origin,
    token,
    hub: hub as unknown as HubApi,
    app,
    local,
    advance(seconds: number) { now += seconds; },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("location routes enforce auth/origin, overwrite only latest fix, validate coordinates, and clear", async () => {
  const ctx = setup();
  try {
    const unauth = await ctx.app(new Request("http://127.0.0.1/api/location", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: ctx.origin.origin },
      body: JSON.stringify({ lat: 37.789, lon: -122.401 }),
    }));
    expect(unauth.status).toBe(401);

    const badOrigin = await ctx.app(new Request("http://127.0.0.1/api/location", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: "https://evil.example.test", Cookie: `__Host-portal=${ctx.token}` },
      body: JSON.stringify({ lat: 37.789, lon: -122.401 }),
    }));
    expect(badOrigin.status).toBe(403);

    const headers = { Host: "portal.example.test", Origin: ctx.origin.origin, Cookie: `__Host-portal=${ctx.token}` };
    const invalid = await ctx.app(new Request("http://127.0.0.1/api/location", {
      method: "POST",
      headers,
      body: JSON.stringify({ lat: 95, lon: -122.401 }),
    }));
    expect(invalid.status).toBe(400);

    const first = await ctx.app(new Request("http://127.0.0.1/api/location", {
      method: "POST",
      headers,
      body: JSON.stringify({ lat: 37.7892, lon: -122.4235, accuracy: 18.4, provider: "fused" }),
    }));
    expect(first.status).toBe(200);

    ctx.advance(45);
    const second = await ctx.app(new Request("http://127.0.0.1/api/location", {
      method: "POST",
      headers,
      body: JSON.stringify({ lat: 37.7897, lon: -122.3987, accuracy: 12.2, provider: "fused" }),
    }));
    expect(second.status).toBe(200);

    ctx.advance(15);
    const read = await ctx.app(new Request("http://127.0.0.1/api/location", { headers }));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({
      location: {
        lat: 37.7897,
        lon: -122.3987,
        accuracy: 12.2,
        captured_at: 1_800_000_045,
        received_at: 1_800_000_045,
        provider: "fused",
      },
      age_seconds: 15,
    });

    const cleared = await ctx.app(new Request("http://127.0.0.1/api/location", { method: "DELETE", headers }));
    expect(cleared.status).toBe(200);
    const afterClear = await ctx.app(new Request("http://127.0.0.1/api/location", { headers }));
    expect(await afterClear.json()).toEqual({ location: null, age_seconds: null });
  } finally {
    ctx.cleanup();
  }
});

test("loopback GET /location triggers live refresh over connected sockets and falls back to cache when offline or timed out", async () => {
  const ctx = setup();
  try {
    const authHeaders = { Host: "portal.example.test", Origin: ctx.origin.origin, Cookie: `__Host-portal=${ctx.token}` };
    const localHeaders = { Authorization: "Bearer secret-local-token" };

    // No clients connected: returns immediately with refreshed=false and null location.
    const empty = await ctx.local(new Request("http://127.0.0.1/location", { headers: localHeaders }));
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ location: null, age_seconds: null, refreshed: false });

    // Connected phone client replies to `location.request` with a fresh POST /api/location.
    const seenFrames: string[] = [];
    const phone = {
      async sendText(raw: string) {
        seenFrames.push(raw);
        if (JSON.parse(raw).kind === "location.request") {
          ctx.advance(2);
          await ctx.app(new Request("http://127.0.0.1/api/location", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ lat: 37.7897, lon: -122.3987, accuracy: 9.5, provider: "fused" }),
          }));
        }
      },
    };
    ctx.hub.join(phone);

    const live = await ctx.local(new Request("http://127.0.0.1/location?timeout_ms=500", { headers: localHeaders }));
    expect(live.status).toBe(200);
    const liveBody = await live.json() as { refreshed: boolean; location: { lat: number; lon: number }; age_seconds: number };
    expect(seenFrames.some((f) => JSON.parse(f).kind === "location.request")).toBe(true);
    expect(liveBody.refreshed).toBe(true);
    expect(liveBody.location.lat).toBe(37.7897);
    expect(liveBody.age_seconds).toBe(0);

    // Cached read skips broadcasting a refresh request.
    seenFrames.length = 0;
    ctx.advance(30);
    const cached = await ctx.local(new Request("http://127.0.0.1/location?refresh=0", { headers: localHeaders }));
    expect(await cached.json()).toMatchObject({ refreshed: false, age_seconds: 30, location: { lat: 37.7897 } });
    expect(seenFrames).toHaveLength(0);

    // Silent client times out cleanly and falls back to cached fix with refreshed=false.
    ctx.hub.leave(phone);
    ctx.hub.join({ async sendText() {} });
    const timedOut = await ctx.local(new Request("http://127.0.0.1/location?timeout_ms=100", { headers: localHeaders }));
    expect(await timedOut.json()).toMatchObject({ refreshed: false, age_seconds: 30, location: { lat: 37.7897 } });
  } finally {
    ctx.cleanup();
  }
});
