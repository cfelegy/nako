import { afterAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { CborMap, loads as loadsCbor } from "../../cbor.ts";
import { b64url, parseAuthData, unb64url, verifyAssertion } from "../../webauthn.ts";
import { SignInCdp } from "../auth/cdp.ts";
import { runSignInFlow } from "../auth/flows.ts";
import { LoginStore } from "../auth/logins-store.ts";
import { PasskeyStore } from "../auth/passkeys-store.ts";
import { createBrowserAuthTools } from "../auth/tools.ts";
import { desktops } from "../modules/desktops/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const CHROME = ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"]
  .map((name) => Bun.which(name))
  .find(Boolean);

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function launchIsolatedChrome(dir: string): Promise<{ cdpPort: number; stop: () => void }> {
  const profile = join(dir, "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const proc = Bun.spawn(
    [
      CHROME!, "--headless=new", "--no-sandbox", "--disable-gpu",
      "--password-store=basic", "--use-mock-keychain",
      "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check", "about:blank",
    ],
    { stdout: "ignore", stderr: "ignore", env: { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  const portFile = join(profile, "DevToolsActivePort");
  let cdpPort = 0;
  for (let i = 0; i < 100; i++) {
    if (existsSync(portFile)) {
      const line = readFileSync(portFile, "utf8").split("\n")[0]?.trim() ?? "";
      if (/^\d+$/.test(line)) {
        cdpPort = Number(line);
        if (await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok, () => false)) break;
      }
    }
    await Bun.sleep(100);
  }
  if (!cdpPort) {
    proc.kill();
    throw new Error("Isolated Chrome did not open CDP port");
  }
  const stop = () => { try { proc.kill(); } catch { /* ignore */ } };
  cleanups.push(stop);
  return { cdpPort, stop };
}

function writeDesktopEnv(rootHome: string, desk: { name: string; cdpPort: number; owner: string | null; pinned?: boolean }) {
  const dir = join(rootHome, "desktops", desk.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "env"),
    [
      `DESK_NAME=${desk.name}`,
      `DESK_ID=${crypto.randomUUID()}`,
      "KIND=wayland",
      `CDP_PORT=${desk.cdpPort}`,
      "VIEWER_PORT=19999",
      ...(desk.owner ? [`OWNER_SESSION=${desk.owner}`] : []),
      ...(desk.pinned ? ["PINNED=1"] : []),
      "LAST_USED=1",
    ].join("\n") + "\n",
  );
}

const htmlPage = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });

/** Real WebAuthn relying party on http://localhost:<port> verifying ES256 assertions and signCount. */
function startWebAuthnServer() {
  const registered = new Map<string, { account: string; coseKey: Uint8Array; signCount: number }>();
  const challenges = new Map<string, Uint8Array>();
  let verifiedAssertions = 0;
  let signedInAccount: string | null = null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = `http://localhost:${server.port}`;

      if (url.pathname === "/settings/passkeys") {
        const challenge = randomBytes(32);
        challenges.set("reg", challenge);
        return htmlPage(`
          <h1>Security Settings</h1>
          <div id="status">ready</div>
          <button id="add-passkey">Add a passkey</button>
          <script>
            const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
            const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
            document.getElementById('add-passkey').addEventListener('click', async () => {
              const cred = await navigator.credentials.create({
                publicKey: {
                  challenge: unb64u(${JSON.stringify(b64url(challenge))}),
                  rp: { name: 'Local Test RP', id: 'localhost' },
                  user: { id: new TextEncoder().encode('user-alice-1'), name: 'alice@example.test', displayName: 'Alice Test' },
                  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
                },
              });
              const resp = await fetch('/api/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  id: cred.id,
                  attestationObject: b64u(cred.response.attestationObject),
                  account: 'alice@example.test',
                }),
              });
              document.getElementById('status').textContent = resp.ok ? 'registered' : 'failed';
            });
          </script>
        `);
      }

      if (url.pathname === "/api/register" && req.method === "POST") {
        const body = (await req.json()) as { id: string; attestationObject: string; account: string };
        const att = loadsCbor(unb64url(body.attestationObject));
        if (!(att instanceof CborMap)) return new Response("bad attestation", { status: 400 });
        const authData = att.get("authData");
        if (!(authData instanceof Uint8Array)) return new Response("missing authData", { status: 400 });
        const { signCount } = parseAuthData(authData);
        const credIdLen = (authData[53]! << 8) | authData[54]!;
        const coseKey = authData.slice(55 + credIdLen);
        registered.set(body.id, { account: body.account, coseKey, signCount });
        return Response.json({ ok: true });
      }

      if (url.pathname === "/start") return htmlPage(`<a href="/identify">Sign in</a>`);
      if (url.pathname === "/identify") {
        return htmlPage(`<form action="/login"><input name="identifier"><button type="submit">Next</button></form>`);
      }
      if (url.pathname === "/login") {
        const challenge = randomBytes(32);
        challenges.set("auth", challenge);
        return htmlPage(`
          <h1>Sign in</h1>
          <div data-profile-identifier="alice@example.test">alice@example.test</div>
          <button id="pk-login">Sign in with a passkey</button>
          <script>
            const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
            const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
            document.getElementById('pk-login').addEventListener('click', async () => {
              const cred = await navigator.credentials.get({
                publicKey: {
                  challenge: unb64u(${JSON.stringify(b64url(challenge))}),
                  rpId: 'localhost',
                  userVerification: 'required',
                },
              });
              const resp = await fetch('/api/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  id: cred.id,
                  clientDataJSON: b64u(cred.response.clientDataJSON),
                  authenticatorData: b64u(cred.response.authenticatorData),
                  signature: b64u(cred.response.signature),
                }),
              });
              if (resp.ok) location.href = location.search === '?password' ? '/challenge/pk' : '/dashboard';
            });
          </script>
        `);
      }

      if (url.pathname === "/api/login" && req.method === "POST") {
        const body = (await req.json()) as { id: string; clientDataJSON: string; authenticatorData: string; signature: string };
        const entry = registered.get(body.id);
        const challenge = challenges.get("auth");
        if (!entry || !challenge) return new Response("unknown credential", { status: 401 });
        const nextSignCount = verifyAssertion({
          clientDataJSON: unb64url(body.clientDataJSON),
          authenticatorData: unb64url(body.authenticatorData),
          signature: unb64url(body.signature),
          challenge,
          origins: new Set([origin]),
          rpId: "localhost",
          coseKey: entry.coseKey,
          storedSignCount: entry.signCount,
        });
        entry.signCount = nextSignCount;
        verifiedAssertions++;
        signedInAccount = entry.account;
        return Response.json({ ok: true, signCount: nextSignCount });
      }

      if (url.pathname === "/challenge/pk") {
        return htmlPage(`<script>setTimeout(() => location.href = '/challenge/pwd', 600)</script>`);
      }
      if (url.pathname === "/challenge/pwd") return htmlPage(`<input type="password">`);

      if (url.pathname === "/dashboard") {
        return htmlPage(`<div data-signed-in-account="${signedInAccount ?? ""}">${signedInAccount ?? ""}</div><h1>Dashboard</h1>`);
      }

      return new Response("not found", { status: 404 });
    },
  });

  cleanups.push(() => server.stop(true));
  return {
    origin: `http://localhost:${server.port}`,
    get verifiedAssertions() { return verifiedAssertions; },
    resetSignedIn() { signedInAccount = null; },
  };
}

const youtube = "https://www.youtube.com/";
const google = "https://accounts.google.com";
const account = "viewer@example.test";
const rejection = `${google}/v3/signin/rejected?token=private`;
const app = "https://app.example.test/";

// One synthetic tab, including a late commit from the page being replaced.
class RedirectTab extends SignInCdp {
  page: string;
  assertions = 0;
  error = false;
  events = new Map<string, (params: Record<string, unknown>) => void>();

  constructor(readonly start: string, readonly destination: string, readonly menu: string) {
    super("");
    this.page = start;
  }

  override async connect() {}
  override async currentUrl() { return this.page; }
  override async fillSelector() { return true; }
  override async evalString() { return this.menu; }
  override onEvent(method: string, handler: (params: Record<string, unknown>) => void) {
    this.events.set(method, handler);
    return () => { this.events.delete(method); };
  }
  override async cdp(method: string) {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    return method === "WebAuthn.addVirtualAuthenticator" ? { authenticatorId: "test" } : {};
  }
  override async evalBool() {
    if (this.page === youtube) {
      this.page = `${google}/v3/signin/identifier`;
      return true;
    }
    this.assertions++;
    this.events.get("WebAuthn.credentialAsserted")?.({ authenticatorId: "test" });
    this.error = true;
    if (this.start === youtube) this.page = rejection;
    if (this.destination === rejection) {
      this.events.get("Page.frameStartedNavigating")?.({ frameId: "child", loaderId: "ad" });
    } else if (this.destination === app) {
      // The app can replace the error in place, without changing the URL.
      setTimeout(() => { this.error = false; }, 500);
    } else if (this.destination.endsWith("/pwd")) {
      setTimeout(() => {
        this.events.get("Page.frameStartedNavigating")?.({ frameId: "main", loaderId: "old", navigationType: "sameDocument" });
        this.page = this.destination;
        this.error = false;
        this.events.get("Page.navigatedWithinDocument")?.({ frameId: "main", url: this.page });
      }, 550);
    } else {
      const slow = this.start === app;
      const start = () => this.events.get("Page.frameStartedNavigating")?.({ frameId: "main", loaderId: "next" });
      if (slow) {
        start();
        this.events.get("Page.frameNavigated")?.({ frame: { id: "main", loaderId: "old" } });
      } else {
        setTimeout(start, 450);
      }
      setTimeout(() => {
        this.page = this.destination;
        this.error = false;
        this.events.get("Page.frameNavigated")?.({ frame: { id: "main", loaderId: "next" } });
      }, slow ? 1850 : 550);
    }
    return true;
  }
  override async evalRaw() {
    const { origin, hostname, pathname } = new URL(this.page);
    const signedIn = origin === new URL(app).origin && this.assertions > 0 && !this.error;
    const avatar = this.page === youtube && this.assertions > 0;
    return {
      url: this.page, origin, hostname, pathname, title: "", readyState: "complete",
      displayedAccount: null, signedInAccount: signedIn ? account : null, signedInHint: signedIn || avatar, hasYoutubeAvatar: avatar,
      hasSignInLink: this.page === youtube && !avatar, hasAccountChooser: false, chooserHasExpected: false,
      hasUseAnotherAccount: false, identifierSelector: pathname.endsWith("/identifier") ? "#identifierId" : null,
      passwordSelector: pathname.endsWith("/pwd") ? "input[type=password]" : null, totpSelector: null,
      hasOktaForm: false, hasGoogleForm: origin === google, hasPasswordOption: false, hasTotpOption: false,
      hasTryAnotherWay: false, hasPasskeyOption: this.page === app && !this.assertions, hasPasskeyPrompt: false, hasDevicePrompt: false,
      hasCaptcha: false, hasPostAuthNudge: false, hasError: this.error, errorSummary: this.error ? "Unable to sign in" : null,
    };
  }
}

for (const [outcome, destination, menu, expected] of [
  ["waits for a pending navigation past an older error commit", `${app}home`, "", { status: "signed_in", account, verified: "account" }],
  ["verifies the account after an in-place update", app, "", { status: "signed_in", account, verified: "account" }],
  ["prefers the key after verifying the YouTube account", youtube, account, { status: "signed_in", account, verified: "account" }],
  ["rejects the wrong YouTube account", youtube, "other@example.test", { status: "account_mismatch", reason: "wrong_signed_in_account" }],
  ["stops on an ambiguous account menu", youtube, "ambiguous", { status: "needs_user_action", reason: "account_unverified" }],
  ["reports a password challenge", `${google}/v3/signin/challenge/pwd`, "", { status: "needs_user_action", reason: "missing_password" }],
  ["refuses an unexpected site", "https://other.example.test/login", "", { status: "origin_mismatch" }],
  ["fails on a persistent rejection", rejection, "", { status: "failed", reason: "auth_error" }],
] as const) {
  test(`passkey redirect: ${outcome}`, async () => {
    const start = destination.startsWith(app) ? app : youtube;
    const origin = start === app ? new URL(app).origin : google;
    const root = tempDir("passkey-redirect-");
    const vault = new SecretsVault(root);
    cleanups.push(() => vault.close());
    const passkeys = new PasskeyStore(vault);
    for (const id of ["first", "second"]) {
      passkeys.save({
        origin, rpId: start === app ? "app.example.test" : "google.com", account, label: id, credentialId: Buffer.from(id).toString("base64"),
        privateKey: randomBytes(32).toString("base64"), userHandle: null, isResidentCredential: true, signCount: 0,
      });
    }
    const site = new URL(start).origin;
    const [preferred, alternate] = passkeys.signInCandidates(site);
    const cdp = new RedirectTab(start, destination, menu);
    const result = await runSignInFlow({
      cdp, passkeys, credentialProvider: new LoginStore(root), entry: passkeys.get(alternate.id)!,
      itemId: alternate.id, account, url: start, timeoutMs: 10_000, assertHold: () => {},
    });
    expect(result).toMatchObject(expected);
    expect(result.url).toBe(destination === start ? site : destination.split("?")[0]);
    expect(cdp.assertions).toBe(1);
    expect(passkeys.signInCandidates(site)[0].id).toBe(expected.status === "signed_in" ? alternate.id : preferred.id);
  });
}

test.if(Boolean(CHROME))("signs in directly or through a matching login and prefers verified keys only within the chosen account", async () => {
  const rootHome = tempDir("nako-pk-world-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  const server = startWebAuthnServer();
  const chromeA = await launchIsolatedChrome(tempDir("nako-pk-chrome-a-"));
  const chromeB = await launchIsolatedChrome(tempDir("nako-pk-chrome-b-"));
  writeDesktopEnv(rootHome, { name: "desk-a", cdpPort: chromeA.cdpPort, owner: "s1" });
  writeDesktopEnv(rootHome, { name: "desk-b", cdpPort: chromeB.cdpPort, owner: "s1" });

  const login = runtime.logins().saveFromApi({ username: "alice@example.test", password: "sample-password", uris: [server.origin] });
  const host = new ModuleHost({
    runtime,
    modules: [desktops],
    portal: async () => ({}),
    notify: async () => undefined,
    post: async () => undefined,
    judge: async () => null,
  });
  host.start();
  cleanups.push(async () => { host.stop(); await runtime.close(); });
  await host.set("desktops", { enabled: true });

  const tools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
  });
  const byName = (name: string) => tools.find((t) => t.name === name)!;
  const ownerCtx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };

  // 1. Register on desk-a via unified browser_register_passkey
  const reg = (await byName("browser_register_passkey").execute({
    desktop: "desk-a",
    url: `${server.origin}/settings/passkeys`,
    selector: "#add-passkey",
    label: "nako agent",
    timeout_s: 20,
  }, ownerCtx)) as { status: string; passkey: { name: string; rp_id: string; account: string; sign_count: number } };

  expect(reg.status).toBe("registered");
  expect(reg.passkey.name).toStartWith("PASSKEY_LOCALHOST_");
  expect(reg.passkey.rp_id).toBe("localhost");
  expect(reg.passkey.account).toBe("alice@example.test");

  // Stored in SecretsVault with origin="agent", and privateKey is never returned or unredacted
  const meta = runtime.vault().about(reg.passkey.name);
  expect(meta?.origin).toBe("agent");
  const rawStored = JSON.parse(runtime.vault().get(reg.passkey.name)!) as { privateKey: string; signCount: number };
  expect(rawStored.privateKey.length).toBeGreaterThan(20);
  expect(JSON.stringify(reg)).not.toContain(rawStored.privateKey);
  expect(runtime.vault().redact(`leak=${rawStored.privateKey}`)).toBe(`leak=[REDACTED:${reg.passkey.name}]`);

  // 2. browser_list_logins returns BOTH the Nako passkey and the Nakopass login without secrets
  const listed = (await byName("browser_list_logins").execute({ query: "localhost" }, ownerCtx)) as {
    logins: Array<{ provider: string; id: string }>;
  };
  expect(listed.logins.map((l) => `${l.provider}:${l.id}`).toSorted()).toEqual([
    `nako:${reg.passkey.name}`,
    `nakopass:${login.id}`,
  ]);
  expect(JSON.stringify(listed)).not.toContain(rawStored.privateKey);

  // 3. Direct Nako passkey sign-in on a fresh Chrome (desk-b) with real ES256 verification
  const signIn = (await byName("browser_sign_in").execute({
    desktop: "desk-b",
    provider: "nako",
    login_id: reg.passkey.name,
    url: `${server.origin}/login`,
    timeout_s: 20,
  }, ownerCtx)) as { status: string; credential_provider: string; url: string; passkey: { sign_count: number } };

  expect(signIn.status).toBe("signed_in");
  expect(signIn.credential_provider).toBe("nako");
  expect(signIn.url).toBe(`${server.origin}/dashboard`);
  expect(server.verifiedAssertions).toBe(1);
  expect(signIn.passkey.sign_count).toBeGreaterThan(reg.passkey.sign_count);
  expect(JSON.stringify(signIn)).not.toContain(rawStored.privateKey);

  const countAfterFirst = signIn.passkey.sign_count;
  const persistedAfterFirst = JSON.parse(runtime.vault().get(reg.passkey.name)!) as { signCount: number };
  expect(persistedAfterFirst.signCount).toBe(countAfterFirst);

  // 4. Unified auto-resolution (no provider/login_id) picks the Nakopass login and automatically asserts the stored Nako passkey
  server.resetSignedIn();
  const autoResult = (await byName("browser_sign_in").execute({
    desktop: "desk-b",
    url: `${server.origin}/login`,
    timeout_s: 20,
  }, ownerCtx)) as { status: string; credential_provider: string; account: string; verified: string };

  expect(autoResult).toMatchObject({
    status: "signed_in",
    credential_provider: "nakopass",
    account: "alice@example.test",
    verified: "account",
  });
  expect(server.verifiedAssertions).toBe(2);
  const persistedAfterSecond = JSON.parse(runtime.vault().get(reg.passkey.name)!) as { signCount: number };
  expect(persistedAfterSecond.signCount).toBeGreaterThan(countAfterFirst);

  // A newer key completes WebAuthn but leaves the user at a password challenge.
  const second = await byName("browser_register_passkey").execute({
    desktop: "desk-a", url: `${server.origin}/settings/passkeys`, selector: "#add-passkey", label: "second", timeout_s: 10,
  }, ownerCtx) as typeof reg;
  const sign = (args: Record<string, string>) => byName("browser_sign_in").execute({
    desktop: "desk-b", url: `${server.origin}/login`, timeout_s: 5, ...args,
  }, ownerCtx);
  expect(await sign({ login_id: second.passkey.name, url: `${server.origin}/login?password` })).toMatchObject({
    status: "needs_user_action", reason: "missing_password", verified: "unverified",
  });
  expect(server.verifiedAssertions).toBe(3);

  runtime.logins().remove(login.id);
  runtime.logins().saveFromApi({ username: "work@example.test", password: "work-password", uris: [server.origin] });
  expect(await sign({})).toMatchObject({ status: "ambiguous" });
  expect(await sign({ account: "unknown@example.test" })).toMatchObject({ status: "not_found" });
  expect(server.verifiedAssertions).toBe(3);
  expect(await sign({ account: "alice@example.test", url: `${server.origin}/start` })).toMatchObject({
    status: "signed_in", verified: "account", passkey: { name: reg.passkey.name },
  });
  expect(server.verifiedAssertions).toBe(4);
}, 40_000);

test.if(Boolean(CHROME))("enforces owner-only access, refuses main/pinned desktops for Nako passkeys, and blocks mismatched RP origin without loading credentials", async () => {
  const rootHome = tempDir("nako-pk-guards-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  const server = startWebAuthnServer();
  const chrome = await launchIsolatedChrome(tempDir("nako-pk-chrome-guard-"));
  writeDesktopEnv(rootHome, { name: "desk-ok", cdpPort: chrome.cdpPort, owner: "s1" });
  writeDesktopEnv(rootHome, { name: "main", cdpPort: chrome.cdpPort, owner: null, pinned: true });

  const host = new ModuleHost({
    runtime,
    modules: [desktops],
    portal: async () => ({}),
    notify: async () => undefined,
    post: async () => undefined,
    judge: async () => null,
  });
  host.start();
  cleanups.push(async () => { host.stop(); await runtime.close(); });
  await host.set("desktops", { enabled: true });

  const store = new PasskeyStore(runtime.vault());
  const saved = store.save({
    rpId: "other.example.com",
    origin: "https://other.example.com",
    account: "alice@other.example.com",
    label: "nako agent",
    credentialId: "Y3JlZC0x",
    privateKey: "cHJpdmF0ZS1rZXktdGVzdC12YWx1ZQ==",
    userHandle: "dXNlci0x",
    isResidentCredential: true,
    signCount: 1,
  });

  const tools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
  });
  const byName = (name: string) => tools.find((t) => t.name === name)!;
  const ownerCtx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const coworkerCtx: ToolContext = { sessionId: "s2", accountId: "default", platform: "slack", rootHome, cwd: rootHome, coworkerAccess: true };
  const restrictedCtx: ToolContext = { sessionId: "s3", accountId: "member1", platform: "portal", rootHome, cwd: rootHome, restricted: true };

  // Non-owner calls rejected across all unified auth tools
  await expect(byName("browser_list_logins").execute({}, coworkerCtx)).rejects.toThrow("owner chats");
  await expect(byName("browser_register_passkey").execute({ desktop: "desk-ok" }, coworkerCtx)).rejects.toThrow("owner chats");
  await expect(byName("browser_sign_in").execute({ desktop: "desk-ok", provider: "nako", login_id: saved.name }, restrictedCtx)).rejects.toThrow("owner chats");

  // Main / pinned desktop rejected for Nako passkeys
  const onMain = await byName("browser_sign_in").execute({ desktop: "main", provider: "nako", login_id: saved.name, url: `${server.origin}/login` }, ownerCtx);
  expect(onMain).toEqual({ error: "Nako passkeys cannot run on the main or pinned desktop; use a task desktop." });

  // RP ID mismatch refused before attaching virtual authenticator
  const mismatch = (await byName("browser_sign_in").execute({
    desktop: "desk-ok",
    provider: "nako",
    login_id: saved.name,
    url: `${server.origin}/login`,
    timeout_s: 15,
  }, ownerCtx)) as { status: string; reason: string };
  expect(mismatch).toMatchObject({ status: "origin_mismatch", reason: "rp_id_mismatch" });

  // Cannot overwrite non-passkey secrets via PasskeyStore
  runtime.vault().put("API_SECRET", "top-secret");
  expect(() => store.save({
    name: "API_SECRET",
    rpId: "localhost",
    origin: server.origin,
    account: "alice@example.test",
    label: "nako agent",
    credentialId: "Y3JlZC0y",
    privateKey: "cHJpdmF0ZS1rZXktdGVzdC12YWx1ZS0y",
    userHandle: "dXNlci0y",
    isResidentCredential: true,
    signCount: 0,
  })).toThrow("must start with PASSKEY_");
  expect(runtime.vault().get("API_SECRET")).toBe("top-secret");
}, 30_000);
