import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopCode, Passkey, RegisterOptions } from "../contracts/identity.ts";
import { Ceremonies } from "../login.ts";
import { portal, portalOrigin } from "../reply.ts";
import { accountRoutes } from "../routes/account.ts";
import { signupRoutes } from "../routes/signup.ts";
import { loginRoutes, Sockets } from "../routes/ws.ts";
import { StateDbPool } from "../state-db.ts";
import { b64url } from "../webauthn.ts";
import { Store } from "./store.ts";

function makeStore(now = 1_700_000_000) {
  let time = now;
  const dir = mkdtempSync(join(tmpdir(), "nako-store-test-"));
  const store = new Store(join(dir, "portal.db"), { clock: () => time });
  return {
    dir,
    store,
    advance(seconds: number) { time += seconds; },
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("passkeys, logins, setup links, and revocation work end to end", () => {
  const ctx = makeStore();
  try {
    const { store } = ctx;
    expect(store.hasCredentials()).toBe(false);
    const setup = store.newSetupLink();
    expect(store.setupAccountId(setup)).toBe("default");
    expect(store.useSetupLink(setup)).toBe(true);
    expect(store.useSetupLink(setup)).toBe(false);

    const credId = new Uint8Array([1, 2, 3, 4]);
    store.addCredential(credId, new Uint8Array([9, 8]), 0, "Laptop");
    expect(store.hasCredentials()).toBe(true);
    expect(store.credential(credId)?.label).toBe("Laptop");

    const token = store.startLogin(credId);
    expect(store.login(token)).toEqual(credId);
    store.endLogin(token);
    expect(store.login(token)).toBeNull();

    const token2 = store.startLogin(credId);
    store.removeCredential(credId);
    expect(store.login(token2)).toBeNull();
  } finally {
    ctx.cleanup();
  }
});

test("two concurrent Store instances writing one portal.db lose nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-store-wal-"));
  const dbPath = join(dir, "portal.db");
  const a = new Store(dbPath);
  const b = new Store(dbPath);
  try {
    await Promise.all([
      Promise.resolve().then(() => { for (let i = 0; i < 40; i++) a.deliver("inbox", `a-${i}`); }),
      Promise.resolve().then(() => { for (let i = 0; i < 40; i++) b.deliver("inbox", `b-${i}`); }),
    ]);
    expect(a.inbox(200)).toHaveLength(80);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an invite offers only member registration options even while signed in as owner", async () => {
  const ctx = makeStore();
  try {
    const { store } = ctx;
    const owner = Buffer.from("owner");
    store.addCredential(owner, Buffer.from("key"), 0, "Laptop");
    const origin = portalOrigin("https://portal.example.test");
    const serve = portal(origin, signupRoutes(store, origin, new Ceremonies(store.clock)));
    const headers = { Origin: origin.origin, Cookie: `__Host-portal=${store.startLogin(owner)}` };
    const options = (setup?: string) => serve(new Request(`${origin.origin}/api/register/options`, {
      method: "POST", headers, body: JSON.stringify({ setup }),
    }));
    expect((await options("invalid")).status).toBe(403);
    const { token: invite } = store.invite("work", "admin");
    const member = RegisterOptions.parse(await (await options(invite)).json()).publicKey;
    const account = RegisterOptions.parse(await (await options()).json()).publicKey;
    expect(member.user.id).not.toBe(account.user.id);
    expect(member.excludeCredentials).toEqual([]);
    ctx.advance(3601);
    expect((await options(invite)).status).toBe(403);
    expect(store.credentials().map(key => key.label)).toEqual(["Laptop"]);
  } finally {
    ctx.cleanup();
  }
});

test("admins manage only their own passkeys and lose desktop access when revoked", async () => {
  const ctx = makeStore();
  const { store, dir } = ctx;
  const stateDb = new StateDbPool(dir);
  try {
    const owner = Buffer.from("owner"), mobile = Buffer.from("mobile"), desktop = Buffer.from("desktop");
    store.addCredential(owner, owner, 0, "Laptop");
    const { accountId } = store.invite("work", "admin");
    store.addCredential(mobile, mobile, 0, "Phone", accountId);
    store.addCredential(desktop, desktop, 0, "Desktop", accountId);
    const ownerLogin = store.startLogin(owner);
    const login = store.startLogin(mobile);
    const otherLogin = store.startLogin(desktop);
    const origin = portalOrigin("https://portal.example.test");
    const serve = portal(origin, {
      ...accountRoutes(store, origin, { data: dir, stateDb }),
      ...loginRoutes(store, origin, new Sockets({ leave() {} })),
      ...signupRoutes(store, origin, new Ceremonies(store.clock)),
    });
    const request = (path: string, body?: object) => serve(new Request(`${origin.origin}/api/${path}`, {
      method: body ? "POST" : "GET", headers: { Origin: origin.origin, Cookie: `__Host-portal=${login}` }, body: JSON.stringify(body),
    }));
    const keys = async () => Passkey.array().parse(await (await request("passkeys")).json()).map(key => key.label);
    expect((await keys()).toSorted()).toEqual(["Desktop", "Phone"]);
    expect((await request(`passkeys/${b64url(owner)}/remove`, {})).status).toBe(404);
    expect((await request(`passkeys/${b64url(desktop)}/remove`, {})).status).toBe(200);
    expect(await keys()).toEqual(["Phone"]);
    expect(store.login(otherLogin)).toBeNull();
    await request("me/name", { name: "Team" });
    expect(store.account(mobile).name).toBe("Team");
    expect(store.account(owner).name).toBe("");

    const verifier = "x".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const link = async () => {
      const { code } = DesktopCode.parse(await (await request("desktop/link", { challenge })).json());
      return `desktop/session?code=${code}&verifier=${verifier}`;
    };
    const first = await link();
    const cookie = (await request(first)).headers.get("Set-Cookie")?.match(/__Host-portal=([^;]+)/)?.[1];
    expect(store.login(cookie)).toEqual(new Uint8Array(mobile));
    expect((await request(first)).headers.get("Set-Cookie")).toBeNull();
    const pending = await link();
    store.revokeAccount(accountId);
    expect((await request(pending)).headers.get("Set-Cookie")).toBeNull();
    expect(store.login(cookie)).toBeNull();
    expect(store.credential(mobile)).toBeNull();
    expect(store.login(ownerLogin)).toEqual(new Uint8Array(owner));
  } finally {
    await stateDb.close();
    ctx.cleanup();
  }
});
