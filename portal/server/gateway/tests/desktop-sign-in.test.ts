import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { originAllowedForItem } from "../auth/flows.ts";
import { createBrowserAuthTools } from "../auth/tools.ts";
import { generateTotp } from "../auth/totp.ts";
import { desktops } from "../modules/desktops/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const html = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });

const CHROME = ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"]
  .map((name) => Bun.which(name))
  .find(Boolean);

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

async function desktopWorld(name: string, cdpPort: number) {
  const rootHome = tempDir("nako-sign-in-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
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

  const authTools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
  });
  const tool = (toolName: string) => authTools.find((t) => t.name === toolName)!;

  await host.set("desktops", { enabled: true });
  const ctx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const dir = join(rootHome, "desktops", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "env"), [
    `DESK_NAME=${name}`, `DESK_ID=${crypto.randomUUID()}`, "KIND=wayland",
    `CDP_PORT=${cdpPort}`, "VIEWER_PORT=19999", `OWNER_SESSION=${ctx.sessionId}`, "LAST_USED=1",
  ].join("\n") + "\n");
  return { ctx, store: runtime.logins(), list: tool("browser_list_logins"), signIn: tool("browser_sign_in") };
}

function startMockGoogleServer() {
  let signedInUser: string | null = null;
  const submittedPasswords: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/youtube") {
        if (signedInUser) {
          return html(`<button id="avatar-btn" onclick="document.getElementById('acct-menu').style.display='block'">Avatar</button><ytd-multi-page-menu-renderer id="acct-menu" style="display:none">
            <yt-formatted-string id="email" hidden>other@example.test</yt-formatted-string>
            <ytd-compact-link-renderer onclick="this.parentElement.textContent='${signedInUser}'">Switch account</ytd-compact-link-renderer>
          </ytd-multi-page-menu-renderer><script>window.ytcfg = { get: (k) => k === 'LOGGED_IN' };</script>`);
        }
        return html(`<a aria-label="Sign in" href="/ServiceLogin?continue=/youtube">Sign in</a>`);
      }
      if (url.pathname === "/ServiceLogin") {
        return html(`<iframe src="/recaptcha" hidden></iframe><form method="POST" action="/identifier"><input id="identifierId" name="identifier" type="text" autocomplete="username" /><div id="identifierNext"><button type="submit">Next</button></div></form>`);
      }
      if (url.pathname === "/identifier" && req.method === "POST") {
        const id = String((await req.formData()).get("identifier") ?? "");
        return Response.redirect(`${url.origin}/pwd?email=${encodeURIComponent(id)}`, 303);
      }
      if (url.pathname === "/pwd" && req.method === "GET") {
        const email = url.searchParams.get("email") ?? "";
        return html(`<div data-profile-identifier="${email}">${email}</div><form method="POST" action="/pwd?email=${encodeURIComponent(email)}"><input name="Passwd" type="password" /><div id="passwordNext"><button type="submit">Next</button></div></form>`);
      }
      if (url.pathname === "/pwd" && req.method === "POST") {
        const email = url.searchParams.get("email") ?? "";
        const pw = String((await req.formData()).get("Passwd") ?? "");
        submittedPasswords.push(pw);
        if (pw !== "google-test-pw-42") return html(`<div role="alert">Wrong password. Try again.</div>`);
        signedInUser = email;
        return Response.redirect(`${url.origin}/selfie-nudge`, 303);
      }
      if (url.pathname === "/selfie-nudge") {
        return html(`<h1>Add a selfie, just in case</h1><a href="/youtube" aria-label="Not now" style="display:inline-block;width:80px;height:30px"></a>`);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, submittedPasswords };
}

function oktaGetPage(url: URL, authedUser: string | null, clickedOktaVerify: { hit: boolean }): Response | null {
  const u = url.searchParams.get("u") ?? "";
  if (url.pathname === "/login") {
    return html(`<form data-se="o-form" method="POST" action="/okta-id"><input name="identifier" type="text" /><input type="submit" value="Next" /></form>`);
  }
  if (url.pathname === "/factor-picker-1") {
    return html(`<div data-se="identifier">${u}</div><h2>Select from the following options</h2><div data-se="okta_verify"><a href="/okta-verify-push">Get a push notification</a></div><div data-se="okta_password"><a data-se="authenticator-button" href="/okta-pw?u=${encodeURIComponent(u)}">Password</a></div>`);
  }
  if (url.pathname === "/okta-verify-push") {
    clickedOktaVerify.hit = true;
    return html(`Waiting for Okta Verify push`);
  }
  if (url.pathname === "/okta-pw") {
    return html(`<div data-se="identifier">${u}</div><form data-se="o-form" method="POST" action="/okta-pw?u=${encodeURIComponent(u)}"><input name="credentials.passcode" type="password" /><button type="submit">Verify</button></form>`);
  }
  if (url.pathname === "/factor-picker-2") {
    return html(`<div data-se="identifier">${u}</div><h2>Verify it's you with a security method</h2><div data-se="okta_verify"><a href="/okta-verify-push">Okta Verify</a></div><div data-se="google_otp"><a data-se="authenticator-button" href="/okta-totp?u=${encodeURIComponent(u)}">Google Authenticator</a></div>`);
  }
  if (url.pathname === "/okta-totp") {
    return html(`<div data-se="identifier">${u}</div><h2>Verify with Google Authenticator</h2><form data-se="o-form" method="POST" action="/okta-totp?u=${encodeURIComponent(u)}"><input name="credentials.passcode" type="text" autocomplete="one-time-code" /><button type="submit">Verify</button></form>`);
  }
  if (url.pathname === "/dashboard") {
    return html(`<div class="okta-dashboard" data-se="user-menu">${authedUser}</div>`);
  }
  return null;
}

function startMockOktaServer(totpSecret: string) {
  const clickedOktaVerify = { hit: false };
  let authedUser: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") return oktaGetPage(url, authedUser, clickedOktaVerify) ?? new Response("not found", { status: 404 });
      const form = await req.formData();
      const u = url.searchParams.get("u") ?? "";
      if (url.pathname === "/okta-id") {
        return Response.redirect(`${url.origin}/factor-picker-1?u=${encodeURIComponent(String(form.get("identifier") ?? ""))}`, 303);
      }
      if (url.pathname === "/okta-pw") {
        if (String(form.get("credentials.passcode") ?? "") !== "okta-pw-secret-99") return html(`<div class="okta-form-infobox-error">Invalid passcode</div>`);
        return Response.redirect(`${url.origin}/factor-picker-2?u=${encodeURIComponent(u)}`, 303);
      }
      if (url.pathname === "/okta-totp") {
        const code = String(form.get("credentials.passcode") ?? "").trim();
        const now = generateTotp(totpSecret, Date.now())?.code;
        const prev = generateTotp(totpSecret, Date.now() - 30_000)?.code;
        if (code !== now && code !== prev) return html(`<div class="okta-form-infobox-error">Invalid code</div>`);
        authedUser = u;
        return Response.redirect(`${url.origin}/dashboard`, 303);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, clickedOktaVerify };
}

function startMockSafetyServer() {
  const leaked: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/evil-login" && req.method === "GET") {
        return html(`<form method="POST" action="/evil-login"><input name="Passwd" type="password" /><button type="submit">Next</button></form>`);
      }
      if (url.pathname === "/evil-login" && req.method === "POST") {
        leaked.push(String((await req.formData()).get("Passwd") ?? ""));
        return html(`captured`);
      }
      if (url.pathname === "/wrong-account") {
        return html(`<div data-profile-identifier="other@example.test">other@example.test</div><form method="POST" action="/evil-login"><input name="Passwd" type="password" /><button type="submit">Next</button></form>`);
      }
      if (url.pathname === "/challenge/pk") {
        return html(`<form method="POST" action="/evil-login"><button>Sign in with a passkey</button></form>`);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}`, leaked };
}

function startMockGenericServer() {
  let loggedInAs: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/login" && req.method === "GET") {
        return html(`<form method="POST" action="/login"><input name="email" type="email" /><input name="password" type="password" /><button type="submit">Sign in</button></form>`);
      }
      if (url.pathname === "/login" && req.method === "POST") {
        const form = await req.formData();
        if (form.get("email") === "gen@example.test" && form.get("password") === "gen-secret-777") {
          loggedInAs = "gen@example.test";
          return Response.redirect(`${url.origin}/app`, 303);
        }
        return html(`<div role="alert">Invalid credentials</div>`);
      }
      if (url.pathname === "/app") return html(`<span data-signed-in-account="${loggedInAs ?? ""}">Welcome</span>`);
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { origin: `http://127.0.0.1:${server.port}` };
}

test("originAllowedForItem enforces exact Okta tenant and loopback port origins while allowing accounts.google.com for Google logins", () => {
  expect(originAllowedForItem("https://accounts.google.com/v3/signin", { uris: ["https://google.com"] })).toBe(true);
  expect(originAllowedForItem("https://evil.sites.google.com/login", { uris: ["https://google.com"] })).toBe(false);
  expect(originAllowedForItem("https://acme.okta.com/login", { uris: ["https://acme.okta.com"] })).toBe(true);
  expect(originAllowedForItem("https://other.okta.com/login", { uris: ["https://acme.okta.com"] })).toBe(false);
  expect(originAllowedForItem("http://127.0.0.1:41234/login", { uris: ["http://127.0.0.1:41234"] })).toBe(true);
  expect(originAllowedForItem("http://127.0.0.1:41235/login", { uris: ["http://127.0.0.1:41234"] })).toBe(false);
});

test("only the owner can list saved logins, never passwords or TOTP secrets", async () => {
  const { ctx, store, list, signIn } = await desktopWorld("studio", 0);
  const url = "https://accounts.google.com/";
  const login = store.saveFromApi({ username: "alice@example.test", password: "private-password", totp_secret: "JBSWY3DPEHPK3PXP", uris: [url] });
  const result = await list.execute({ query: "https://www.youtube.com/" }, ctx);
  expect(result).toMatchObject({ total: 1, logins: [{ provider: "nakopass", id: login.id, methods: ["password", "totp"] }] });
  expect(JSON.stringify(result)).not.toContain("private-password");
  expect(JSON.stringify(result)).not.toContain("JBSWY3DPEHPK3PXP");
  await expect(list.execute({ query: url }, { ...ctx, accountId: "member-1" })).rejects.toThrow("owner chats");
  expect(signIn.parameters.safeParse({ desktop: "studio", login_id: login.id, url: "file:///etc/passwd" }).success).toBe(false);
  expect(await list.execute({ query: url, provider: "bitwarden" }, ctx)).toHaveProperty("error");
});

test.if(Boolean(CHROME))("submits the Google password only for a Nakopass sign-in, not a retired provider or a signed-in session", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-chrome-google-"));
  const { origin, submittedPasswords } = startMockGoogleServer();
  const { ctx, store, signIn } = await desktopWorld("yt-test", chrome.cdpPort);
  const login = store.saveFromApi({ username: "personal@example.test", password: "google-test-pw-42", uris: [origin] });
  const stale = await signIn.execute({ desktop: "yt-test", url: `${origin}/youtube`, provider: "bitwarden", login_id: login.id, timeout_s: 5 }, ctx);
  expect(submittedPasswords).toEqual([]);
  expect(stale).toMatchObject({ status: "failed", reason: "provider_unavailable" });

  const result = (await signIn.execute({ desktop: "yt-test", url: `${origin}/youtube`, timeout_s: 20 }, ctx)) as Record<string, unknown>;

  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "nakopass", provider: "google", account: "personal@example.test", verified: "account", url: `${origin}/youtube`,
  });
  expect((result.timing_ms as { total: number }).total).toBeLessThan(5000);
  expect(submittedPasswords).toEqual(["google-test-pw-42"]);
  expect(JSON.stringify(result)).not.toContain("google-test-pw-42");

  const again = (await signIn.execute({ desktop: "yt-test", url: `${origin}/youtube`, timeout_s: 20 }, ctx)) as Record<string, unknown>;
  expect(again).toMatchObject({ status: "already_signed_in", account: "personal@example.test", verified: "account" });
  store.saveFromApi({ username: "work@example.test", password: "work-password", uris: [origin] });
  const wrongTab = await signIn.execute({ desktop: "yt-test", account: "work@example.test", timeout_s: 5 }, ctx);
  expect(wrongTab).toMatchObject({ status: "account_mismatch", reason: "wrong_signed_in_account" });
  expect(submittedPasswords).toHaveLength(1);
}, 30_000);

test.if(Boolean(CHROME))("Okta flow selects Password then Google Authenticator TOTP over Okta Verify push, and never leaks secrets", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-chrome-okta-"));
  const totpSecret = "JBSWY3DPEHPK3PXP";
  const { origin, clickedOktaVerify } = startMockOktaServer(totpSecret);
  const { ctx, store, signIn } = await desktopWorld("okta-test", chrome.cdpPort);
  const login = store.saveFromApi({ username: "worker@work.test", password: "okta-pw-secret-99", totp_secret: totpSecret, uris: [origin] });
  const result = (await signIn.execute({ desktop: "okta-test", provider: "nakopass", login_id: login.id, url: `${origin}/login`, timeout_s: 20 }, ctx)) as Record<string, unknown>;

  expect(clickedOktaVerify.hit).toBe(false);
  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "nakopass", provider: "okta", account: "worker@work.test", verified: "account", url: `${origin}/dashboard`,
  });
  expect((result.timing_ms as { total: number }).total).toBeLessThan(5000);
  expect(JSON.stringify(result)).not.toContain("okta-pw-secret-99");
  expect(JSON.stringify(result)).not.toContain(totpSecret);
}, 30_000);

test.if(Boolean(CHROME))("refuses mismatched logins and does not launch a passkey without a matching saved key", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-chrome-safety-"));
  const { origin, leaked } = startMockSafetyServer();
  const { ctx, store, signIn } = await desktopWorld("safe-test", chrome.cdpPort);
  const other = store.saveFromApi({ username: "alice@example.test", password: "never-autofill-me", uris: ["https://legit.example.com"] });
  const local = store.saveFromApi({ username: "alice@example.test", password: "never-autofill-me-either", uris: [origin] });

  const badOrigin = (await signIn.execute({ desktop: "safe-test", provider: "nakopass", login_id: other.id, url: `${origin}/evil-login`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(badOrigin).toMatchObject({ status: "origin_mismatch", reason: "origin_mismatch" });

  expect(await signIn.execute({ desktop: "safe-test", login_id: local.id, account: "other@example.test", url: `${origin}/evil-login`, timeout_s: 5 }, ctx)).toMatchObject({ status: "account_mismatch" });
  const badAccount = (await signIn.execute({ desktop: "safe-test", provider: "nakopass", login_id: local.id, url: `${origin}/wrong-account`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(badAccount).toMatchObject({ status: "account_mismatch", reason: "account_mismatch", account: "other@example.test" });

  const passkeyPause = (await signIn.execute({ desktop: "safe-test", provider: "nakopass", login_id: local.id, url: `${origin}/challenge/pk`, timeout_s: 15 }, ctx)) as Record<string, unknown>;
  expect(passkeyPause).toMatchObject({ status: "needs_user_action", reason: "passkey_approval" });

  expect(leaked).toEqual([]);
  expect(JSON.stringify([badOrigin, badAccount, passkeyPause])).not.toContain("never-autofill-me");
}, 30_000);

test.if(Boolean(CHROME))("signs in to a generic single-page form with a saved Nakopass login", async () => {
  const chrome = await launchIsolatedChrome(tempDir("nako-chrome-generic-"));
  const { origin } = startMockGenericServer();
  const { ctx, store, signIn } = await desktopWorld("gen-test", chrome.cdpPort);
  const login = store.saveFromApi({ username: "gen@example.test", password: "gen-secret-777", uris: [origin] });
  const result = (await signIn.execute({ desktop: "gen-test", login_id: login.id, url: `${origin}/login`, timeout_s: 15 }, ctx)) as Record<string, unknown>;

  expect(result).toMatchObject({
    status: "signed_in", credential_provider: "nakopass", provider: "generic", account: "gen@example.test", verified: "account",
    url: `${origin}/app`,
  });
  expect(JSON.stringify(result)).not.toContain("gen-secret-777");
}, 30_000);
