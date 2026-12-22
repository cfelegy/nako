import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhoneAlerts, type PhoneAlert } from "./alerts.ts";
import type { Hub as HubApi } from "./hub/api.ts";
import { portal, portalOrigin } from "./reply.ts";
import type { GroupHandlers } from "./routes/groups.ts";
import { localApp } from "./routes/local.ts";
import type { StateDbPool } from "./state-db.ts";
import { Store } from "./store/store.ts";
import { WakeAlarm, wakeRoutes, type Wake, type WakeStatus } from "./wake.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-wake-"));
  let now = 1_800_000_000;
  const store = new Store(join(dir, "portal.db"), { clock: () => now });
  const passkey = new Uint8Array([1, 2, 3]);
  store.addCredential(passkey, new Uint8Array([4, 5]), 0, "phone");
  const origin = portalOrigin("https://portal.example.test");
  const alarm = new WakeAlarm(store, () => now, 20);
  const alerts = new PhoneAlerts(() => now);
  const app = portal(origin, wakeRoutes(store, origin, alarm, alerts));
  const local = localApp("local-token", { stateDb: {} as StateDbPool, hub: {} as HubApi, groups: {} as GroupHandlers, wake: alarm });
  const login = store.startLogin(passkey);
  const signedIn = { Origin: origin.origin, Cookie: `__Host-portal=${login}` };
  const agent = (method: string, body?: unknown) =>
    local(new Request("http://127.0.0.1/wake", { method, headers: { Authorization: "Bearer local-token" }, body: body ? JSON.stringify(body) : undefined }));

  return {
    app,
    origin,
    signedIn,
    agent,
    alerts,
    signOut: () => store.endLogin(login),
    advance(seconds: number) { now += seconds; },
    ring: async (title: string) => (await (await agent("POST", { title, body: "Checkout is down." })).json()) as WakeStatus,
    report: (id: string, state: string) =>
      app(new Request(`http://127.0.0.1/api/wake/${id}`, { method: "POST", headers: signedIn, body: JSON.stringify({ state }) })),
    /** A signed-in phone holding the stream open; it answers each alarm it hears with `answer`. */
    async phone(answer?: string, query = "") {
      const response = await app(new Request(`http://127.0.0.1/api/wake/stream${query}`, { headers: signedIn }));
      const reader = response.body!.getReader();
      const heard: Wake[] = [];
      const listening = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          for (const line of new TextDecoder().decode(value).split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const wake = JSON.parse(line.slice(6)) as Wake;
            heard.push(wake);
            if (answer && wake.state === "sent") void this.report(wake.id, answer);
          }
        }
      })();
      await Bun.sleep(5);
      return { heard, hangUp: async () => { await reader.cancel(); await listening; } };
    },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("ringing reaches the phone, tells Nako it rang, and stopping it is final", async () => {
  const ctx = setup();
  try {
    const phone = await ctx.phone("ringing");
    const rang = await ctx.ring("Prod is down");
    expect(rang).toMatchObject({ phones_connected: 1, wake: { title: "Prod is down", body: "Checkout is down.", state: "ringing" } });

    const other = await ctx.phone();
    await ctx.report(rang.wake!.id, "stopped");
    await ctx.report(rang.wake!.id, "ringing");
    await Bun.sleep(5);
    expect(other.heard.map((wake) => wake.state)).toEqual(["ringing", "stopped"]);
    expect(await (await ctx.agent("GET")).json()).toMatchObject({ wake: { state: "stopped" } });

    await phone.hangUp();
    await other.hangUp();
    expect(await (await ctx.agent("GET")).json()).toMatchObject({ phones_connected: 0 });
  } finally {
    ctx.cleanup();
  }
});

test("a phone that was offline rings when it reconnects, unless the alarm is old or stopped", async () => {
  const ctx = setup();
  try {
    const ringing = await ctx.phone("ringing");
    const { wake } = await ctx.ring("Prod is down");
    await ringing.hangUp();

    ctx.advance(29 * 60);
    const back = await ctx.phone();
    expect(back.heard.map(({ id }) => id)).toEqual([wake!.id]);
    await back.hangUp();

    ctx.advance(60);
    const late = await ctx.phone();
    expect(late.heard).toEqual([]);
    await late.hangUp();

    const again = await ctx.phone("ringing");
    const next = await ctx.ring("Down again");
    await ctx.report(next.wake!.id, "stopped");
    await again.hangUp();
    const after = await ctx.phone();
    expect(after.heard).toEqual([]);
    await after.hangUp();
  } finally {
    ctx.cleanup();
  }
});

test("a test alarm no phone answers fails now instead of ringing later", async () => {
  const ctx = setup();
  try {
    const press = () => ctx.app(new Request("http://127.0.0.1/api/wake/test", { method: "POST", headers: ctx.signedIn }));
    expect((await press()).status).toBe(503);
    const phone = await ctx.phone("ringing");
    expect(phone.heard).toEqual([]);
    expect((await press()).status).toBe(200);
    await phone.hangUp();
  } finally {
    ctx.cleanup();
  }
});

test("only a signed-in owner can listen or ring", async () => {
  const ctx = setup();
  try {
    const signedOut = { Origin: ctx.origin.origin };
    expect((await ctx.app(new Request("http://127.0.0.1/api/wake/stream", { headers: signedOut }))).status).toBe(401);
    expect((await ctx.app(new Request("http://127.0.0.1/api/wake/test", { method: "POST", headers: signedOut }))).status).toBe(401);
    expect((await ctx.agent("POST", { title: " " })).status).toBe(400);
    expect(await (await ctx.agent("GET")).json()).toEqual({ wake: null, phones_connected: 0 });
  } finally {
    ctx.cleanup();
  }
});

test("a phone that asks for chat alerts gets them, and the recent ones it missed", async () => {
  const ctx = setup();
  try {
    const alertsOf = (phone: { heard: unknown[] }) => (phone.heard as PhoneAlert[]).map(({ title }) => title);
    const phone = await ctx.phone(undefined, "?alerts=0");
    const alarmsOnly = await ctx.phone();
    ctx.alerts.send("chat-1", "First", "done");
    await Bun.sleep(5);
    expect(phone.heard as unknown[]).toMatchObject([{ kind: "alert", session: "chat-1", title: "First", body: "done" }]);
    expect(alarmsOnly.heard).toEqual([]);
    const last = (phone.heard as unknown as PhoneAlert[])[0]!.id;
    await phone.hangUp();
    await alarmsOnly.hangUp();

    ctx.alerts.send("chat-1", "Second", "done");
    ctx.alerts.send("chat-2", "Third", "needs your ok");
    const back = await ctx.phone(undefined, `?alerts=${last}`);
    expect(alertsOf(back)).toEqual(["Second", "Third"]);
    await back.hangUp();

    const fresh = await ctx.phone(undefined, "?alerts=0");
    expect(alertsOf(fresh)).toEqual([]);
    await fresh.hangUp();

    ctx.advance(31 * 60);
    const late = await ctx.phone(undefined, `?alerts=${last}`);
    expect(alertsOf(late)).toEqual([]);
    await late.hangUp();
  } finally {
    ctx.cleanup();
  }
});

test("a phone that signs out while listening gets no more chat alerts", async () => {
  const ctx = setup();
  try {
    const phone = await ctx.phone(undefined, "?alerts=0");
    ctx.alerts.send("chat-1", "Before", "done");
    ctx.signOut();
    ctx.alerts.send("chat-1", "After", "done");
    await Bun.sleep(5);
    expect((phone.heard as unknown as PhoneAlert[]).map(({ title }) => title)).toEqual(["Before"]);
    await phone.hangUp();
  } finally {
    ctx.cleanup();
  }
});
