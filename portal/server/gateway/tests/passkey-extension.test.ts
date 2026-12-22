import { afterAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { createPortal } from "../../app.ts";
import { CborMap, loads as loadsCbor } from "../../cbor.ts";
import { BadRequestError } from "../../errors.ts";
import { Hub } from "../../hub/hub.ts";
import { portal, portalOrigin } from "../../reply.ts";
import { secretsRoutes } from "../../routes/secrets.ts";
import { Store } from "../../store/store.ts";
import { b64url, checkClientData, FLAG_UP, FLAG_UV, parseAuthData, publicKey, unb64url } from "../../webauthn.ts";
import { PasskeyStore } from "../auth/passkeys-store.ts";
import { createBrowserAuthTools } from "../auth/tools.ts";
import { desktops } from "../modules/desktops/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { NakoRuntime } from "../runtime.ts";

const EXTENSION_DIR = resolve(import.meta.dir, "../../../../extensions/nako-passkeys");
const CHROME = ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"]
  .map((name) => Bun.which(name))
  .find(Boolean);

const cleanups: Array<() => Promise<void> | void> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class RawCdp {
  readonly #ws: WebSocket;
  #nextId = 1;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id !== "number") return;
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
      else entry.resolve(msg.result);
    });
  }

  static async open(wsUrl: string): Promise<RawCdp> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener("error", () => rejectOpen(new Error("CDP connect failed")), { once: true });
    });
    return new RawCdp(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      this.#pending.set(id, { resolve: resolveReq as (v: unknown) => void, reject: rejectReq });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    this.#ws.close();
  }
}

async function launchChrome(dir: string, extraArgs: string[] = []): Promise<{ cdpPort: number; stop: () => void }> {
  const profile = join(dir, "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const proc = Bun.spawn(
    [
      CHROME!, "--headless=new", "--no-sandbox", "--disable-gpu",
      "--password-store=basic", "--use-mock-keychain",
      "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      "--no-first-run", "--no-default-browser-check",
      ...extraArgs,
      "about:blank",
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

function writeDesktopEnv(rootHome: string, desk: { name: string; cdpPort: number; owner: string }) {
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
      `OWNER_SESSION=${desk.owner}`,
      "LAST_USED=1",
    ].join("\n") + "\n",
  );
}

const htmlPage = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });

function startWebAuthnRpServer() {
  const registered = new Map<string, { account: string; coseKey: Uint8Array; signCount: number }>();
  const challenges = new Map<string, Uint8Array>();
  let verifiedAssertions = 0;
  let signedInAccount: string | null = null;
  const registrationEvents: Array<{ id: string; flags: number; instanceChecks: Record<string, boolean> }> = [];
  const assertionEvents: Array<{ id: string; flags: number; instanceChecks?: Record<string, boolean> }> = [];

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
              try {
                const cred = await navigator.credentials.create({
                  publicKey: {
                    challenge: unb64u(${JSON.stringify(b64url(challenge))}),
                    rp: { name: 'Local Test RP', id: 'localhost' },
                    user: { id: new TextEncoder().encode('user-ext-alice'), name: 'alice@example.test', displayName: 'Alice Ext' },
                    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                    authenticatorSelection: { residentKey: 'required', userVerification: location.search === '?verify' ? 'required' : 'preferred' },
                    extensions: { credProps: true },
                  },
                });
                const json = typeof cred.toJSON === 'function' ? cred.toJSON() : null;
                const instanceChecks = {
                  isPublicKeyCredential: cred instanceof PublicKeyCredential,
                  isAttestationResponse: cred.response instanceof AuthenticatorAttestationResponse,
                  hasAuthData: cred.response.getAuthenticatorData().byteLength > 55,
                  hasPublicKey: cred.response.getPublicKey().byteLength > 32,
                  algIsEs256: cred.response.getPublicKeyAlgorithm() === -7,
                  hasTransports: Array.isArray(cred.response.getTransports()) && cred.response.getTransports().length > 0,
                  hasToJson: Boolean(json && json.id === cred.id && json.response && json.response.attestationObject),
                  hasCredProps: Boolean(cred.getClientExtensionResults().credProps),
                };
                const resp = await fetch('/api/register', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    id: cred.id,
                    attestationObject: b64u(cred.response.attestationObject),
                    account: 'alice@example.test',
                    instanceChecks,
                  }),
                });
                document.getElementById('status').textContent = resp.ok ? 'registered:' + cred.id : 'failed';
              } catch (err) {
                document.getElementById('status').textContent = 'error:' + (err && err.message ? err.message : String(err));
              }
            });
          </script>
        `);
      }

      if (url.pathname === "/api/register" && req.method === "POST") {
        const body = (await req.json()) as {
          id: string;
          attestationObject: string;
          account: string;
          instanceChecks: Record<string, boolean>;
        };
        const att = loadsCbor(unb64url(body.attestationObject));
        if (!(att instanceof CborMap)) return new Response("bad attestation", { status: 400 });
        const authData = att.get("authData");
        if (!(authData instanceof Uint8Array)) return new Response("missing authData", { status: 400 });
        const { signCount, flags } = parseAuthData(authData);
        const credIdLen = (authData[53]! << 8) | authData[54]!;
        const coseKey = authData.slice(55 + credIdLen);
        registered.set(body.id, { account: body.account, coseKey, signCount });
        registrationEvents.push({ id: body.id, flags, instanceChecks: body.instanceChecks });
        return Response.json({ ok: true });
      }

      if (url.pathname === "/login") {
        const challenge = randomBytes(32);
        challenges.set("auth", challenge);
        return htmlPage(`
          <h1>Sign in</h1>
          <button id="pk-login">Sign in with a passkey</button>
          <script>
            const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
            const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
            document.getElementById('pk-login').addEventListener('click', async () => {
              const cred = await navigator.credentials.get({
                publicKey: {
                  challenge: unb64u(${JSON.stringify(b64url(challenge))}),
                  rpId: 'localhost',
                  userVerification: 'preferred',
                },
              });
              const json = typeof cred.toJSON === 'function' ? cred.toJSON() : null;
              const instanceChecks = {
                isPublicKeyCredential: cred instanceof PublicKeyCredential,
                isAssertionResponse: cred.response instanceof AuthenticatorAssertionResponse,
                hasUserHandle: cred.response.userHandle instanceof ArrayBuffer && cred.response.userHandle.byteLength > 0,
                hasToJson: Boolean(json && json.id === cred.id && json.response && json.response.signature),
              };
              const resp = await fetch('/api/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  id: cred.id,
                  clientDataJSON: b64u(cred.response.clientDataJSON),
                  authenticatorData: b64u(cred.response.authenticatorData),
                  signature: b64u(cred.response.signature),
                  instanceChecks,
                }),
              });
              if (resp.ok) location.href = '/dashboard';
            });
          </script>
        `);
      }

      if (url.pathname === "/api/login" && req.method === "POST") {
        const body = (await req.json()) as {
          id: string;
          clientDataJSON: string;
          authenticatorData: string;
          signature: string;
          instanceChecks?: Record<string, boolean>;
        };
        const entry = registered.get(body.id);
        const challenge = challenges.get("auth");
        if (!entry || !challenge) return new Response("unknown credential", { status: 401 });
        // This local RP requests preferred verification. Portal's own login always requires UV.
        const client = unb64url(body.clientDataJSON);
        checkClientData(client, "webauthn.get", challenge, new Set([origin]));
        const auth = unb64url(body.authenticatorData);
        const { flags, signCount: nextSignCount, rpIdHash } = parseAuthData(auth);
        const key = loadsCbor(entry.coseKey);
        const signed = Buffer.concat([auth, createHash("sha256").update(client).digest()]);
        if (!(flags & FLAG_UP) || nextSignCount <= entry.signCount || !(key instanceof CborMap)
          || !createHash("sha256").update("localhost").digest().equals(rpIdHash)
          || !verify("sha256", signed, publicKey(key), unb64url(body.signature))) {
          return new Response("bad assertion", { status: 401 });
        }
        challenges.delete("auth");
        entry.signCount = nextSignCount;
        verifiedAssertions++;
        signedInAccount = entry.account;
        assertionEvents.push({ id: body.id, flags, instanceChecks: body.instanceChecks });
        return Response.json({ ok: true, signCount: nextSignCount });
      }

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
    registrationEvents,
    assertionEvents,
  };
}

test("agent-passkeys Portal route enforces owner auth, extension origin header, RP/origin match, and private key redaction", async () => {
  const rootHome = tempDir("nako-ext-api-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  const store = new Store(join(rootHome, "portal.db"));
  cleanups.push(async () => { store.close(); await runtime.close(); });

  const ownerKey = new Uint8Array([1, 2, 3]);
  store.addCredential(ownerKey, new Uint8Array([4, 5]), 0, "owner");
  const ownerToken = store.startLogin(ownerKey);
  const ownerCookie = `__Host-portal=${ownerToken}`;

  const member = store.invite("Member", "user");
  const memberKey = new Uint8Array([9, 8, 7]);
  store.addCredential(memberKey, new Uint8Array([6, 7]), 0, "member", member.accountId);
  const memberCookie = `__Host-portal=${store.startLogin(memberKey)}`;

  const origin = portalOrigin("https://portal.example.test");
  const pkStore = new PasskeyStore(runtime.vault());
  const p = createPortal({ data: rootHome, home: rootHome, origin: origin.origin, webRoot: rootHome }, store);
  cleanups.push(() => p.close());

  const stateDb = await p.stateDb.sessions();
  await stateDb.setKv(`portal:role:${member.accountId}`, "user");

  // Wire Hub backend methods directly to the real PasskeyStore & SecretsVault
  p.hub.connected = true;
  p.hub.backend = async (method, ...args) => {
    if (method === "secrets") return runtime.vault().list();
    if (method === "agent_passkeys") return pkStore.list();
    if (method === "save_agent_passkey") {
      try {
        return pkStore.saveFromApi(args[0]);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    if (method === "assert_agent_passkey") {
      try {
        return pkStore.assertFromApi(args[0]);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    if (method === "remove_agent_passkey") {
      try {
        return pkStore.remove(String(args[0]));
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    return null;
  };

  const extOrigin = "chrome-extension://cmiedggglgmacmboadhgdcainnfkiego";
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const secretKeyB64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const credIdRaw = Buffer.from("cred-id-12345");
  const validPayload = {
    rp_id: "example.com",
    origin: "https://app.example.com",
    account: "alice@example.com",
    label: "browser extension",
    credential_id: credIdRaw.toString("base64"),
    private_key: secretKeyB64,
    user_handle: Buffer.from("user-1").toString("base64"),
    is_resident_credential: true,
    sign_count: 0,
  };

  const post = (path: string, headers: Record<string, string>, body: unknown = validPayload) =>
    p.handler(new Request(`${origin.origin}${path}`, {
      method: "POST",
      headers: { Host: "portal.example.test", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }));

  // 1. Untrusted web origin rejected
  expect((await post("/api/agent-passkeys", { Origin: "https://evil.example.test", "X-Nako-Extension": "1", Cookie: ownerCookie })).status).toBe(403);
  expect((await post("/api/agent-passkeys", { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "X-Nako-Extension": "1", Cookie: ownerCookie })).status).toBe(403);
  // 2. Missing X-Nako-Extension header rejected
  expect((await post("/api/agent-passkeys", { Origin: extOrigin, Cookie: ownerCookie })).status).toBe(403);
  // 3. The extension cannot POST to /api/secrets/FOO
  expect((await post("/api/secrets/FOO", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, { value: "x" })).status).toBe(403);
  // 4. Signed-out rejected
  expect((await post("/api/agent-passkeys", { Origin: extOrigin, "X-Nako-Extension": "1" })).status).toBe(401);
  // 5. Non-owner member rejected
  expect((await post("/api/agent-passkeys", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: memberCookie })).status).toBe(403);
  // 6. RP ID mismatch rejected with 400 and never leaks private_key
  const badRp = await post("/api/agent-passkeys", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    ...validPayload,
    rp_id: "other.com",
  });
  expect(badRp.status).toBe(400);
  expect(await badRp.text()).not.toContain(secretKeyB64);

  // 7. Valid owner extension POST stores encrypted passkey and omits private_key in response & GET
  const okRes = await post("/api/agent-passkeys", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie });
  expect(okRes.status).toBe(200);
  const okText = await okRes.text();
  expect(okText).not.toContain(secretKeyB64);
  const saved = JSON.parse(okText) as { name: string; rp_id: string; account: string; label: string };
  expect(saved.name).toStartWith("PASSKEY_EXAMPLE_COM_");
  expect(saved.rp_id).toBe("example.com");
  expect(saved.account).toBe("alice@example.com");

  const listRes = await p.handler(new Request(`${origin.origin}/api/agent-passkeys`, {
    method: "GET",
    headers: { Host: "portal.example.test", Cookie: ownerCookie },
  }));
  expect(listRes.status).toBe(200);
  const listText = await listRes.text();
  expect(listText).not.toContain(secretKeyB64);
  expect(JSON.parse(listText)).toHaveLength(1);

  // Vault redacts the stored private key
  expect(runtime.vault().redact(`oops=${secretKeyB64}`)).toBe(`oops=[REDACTED:${saved.name}]`);

  // 8. Assert route enforces auth, origin/RP match, allow_credentials, and signs without leaking private_key
  const challengeB64Url = b64url(randomBytes(32));
  const assertBody = {
    name: saved.name,
    origin: "https://app.example.com",
    rp_id: "example.com",
    challenge: challengeB64Url,
    allow_credentials: [b64url(credIdRaw)],
  };
  expect((await post("/api/agent-passkeys/assert", { Origin: "https://evil.example.test", "X-Nako-Extension": "1", Cookie: ownerCookie }, assertBody)).status).toBe(403);
  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, Cookie: ownerCookie }, assertBody)).status).toBe(403);
  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1" }, assertBody)).status).toBe(401);
  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: memberCookie }, assertBody)).status).toBe(403);
  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    ...assertBody,
    origin: "https://evil.other.com",
  })).status).toBe(400);
  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    ...assertBody,
    allow_credentials: [b64url(Buffer.from("wrong-cred"))],
  })).status).toBe(400);

  expect((await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    ...assertBody,
    challenge: `${challengeB64Url}!`,
  })).status).toBe(400);
  const assertOk = await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, assertBody);
  expect(assertOk.status).toBe(200);
  const assertText = await assertOk.text();
  expect(assertText).not.toContain(secretKeyB64);
  const assertion = JSON.parse(assertText) as {
    credential_id: string;
    signature: string;
    passkey: { sign_count: number };
  };
  expect(assertion.credential_id).toBe(b64url(credIdRaw));
  expect(assertion.signature.length).toBeGreaterThan(20);
  expect(assertion.passkey.sign_count).toBe(1);

  // 9. Remove route only allows PASSKEY_* from extension and deletes from vault
  runtime.vault().put("API_SECRET", "keep-me", { origin: "you" });
  expect((await post("/api/agent-passkeys/API_SECRET/remove", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {})).status).toBe(403);
  expect((await post(`/api/agent-passkeys/${saved.name}/remove`, { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: memberCookie }, {})).status).toBe(403);
  const rmRes = await post(`/api/agent-passkeys/${saved.name}/remove`, { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {});
  expect(rmRes.status).toBe(200);
  expect(await rmRes.json()).toEqual({ removed: true });
  expect(pkStore.list()).toHaveLength(0);
  expect(runtime.vault().get("API_SECRET")).toBe("keep-me");

  store.endLogin(ownerToken);
  expect((await post("/api/agent-passkeys", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie })).status).toBe(401);
  expect(pkStore.list()).toHaveLength(0);
});

async function evalInTarget(browserCdp: RawCdp, targetId: string, expression: string) {
  const { sessionId } = await browserCdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  try {
    const res = await browserCdp.send<{ result: { value?: unknown }; exceptionDetails?: { text?: string } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text ?? "Eval failed");
    return res.result.value;
  } finally {
    await browserCdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
}

async function waitForReady(browserCdp: RawCdp, targetId: string) {
  for (let i = 0; i < 40; i++) {
    const ready = await evalInTarget(browserCdp, targetId, "document.readyState").catch(() => "");
    if (ready === "complete") return;
    await Bun.sleep(100);
  }
}

async function registerWithNativeVirtualAuth(browserCdp: RawCdp, targetId: string) {
  const { sessionId } = await browserCdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  await browserCdp.send("WebAuthn.enable", { enableUI: false }, sessionId);
  const { authenticatorId } = await browserCdp.send<{ authenticatorId: string }>(
    "WebAuthn.addVirtualAuthenticator",
    { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } },
    sessionId,
  );
  await browserCdp.send("Runtime.evaluate", { expression: "document.getElementById('add-passkey').click()" }, sessionId);
  for (let i = 0; i < 40; i++) {
    const txt = await browserCdp.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: "document.getElementById('status').textContent", returnByValue: true }, sessionId);
    if (txt.result.value?.startsWith("registered:")) break;
    await Bun.sleep(100);
  }
  await browserCdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }, sessionId);
  await browserCdp.send("WebAuthn.disable", {}, sessionId);
  await browserCdp.send("Target.detachFromTarget", { sessionId });
}

async function registerWithRequiredVerification(browserCdp: RawCdp, popupTarget: string, origin: string) {
  const verifyUrl = `${origin}/settings/passkeys?verify`;
  const { targetId: verifyTarget } = await browserCdp.send<{ targetId: string }>("Target.createTarget", { url: verifyUrl });
  await waitForReady(browserCdp, verifyTarget);
  const nativeTabId = await evalInTarget(browserCdp, popupTarget, `(async () => {
    const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(verifyUrl)} });
    const armed = await chrome.runtime.sendMessage({ type: "arm_tab", tabId: tab.id, tabUrl: tab.url });
    return armed.ok ? tab.id : null;
  })()`);
  expect(nativeTabId).toBeNumber();
  await registerWithNativeVirtualAuth(browserCdp, verifyTarget);
  const afterNative = await evalInTarget(browserCdp, popupTarget,
    `chrome.runtime.sendMessage({ type: "get_state", tabId: ${nativeTabId}, tabUrl: ${JSON.stringify(verifyUrl)} })`);
  expect(afterNative).toMatchObject({ armed: null });
}

function startExtensionTestPortal(store: Store, ownerToken: string, pkStore: PasskeyStore, runtime: NakoRuntime) {
  const hub = new Hub(async (method, ...args) => {
    if (method === "secrets") return runtime.vault().list();
    if (method === "agent_passkeys") return pkStore.list();
    if (method === "save_agent_passkey") {
      try {
        return pkStore.saveFromApi(args[0]);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    if (method === "assert_agent_passkey") {
      try {
        return pkStore.assertFromApi(args[0]);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    if (method === "remove_agent_passkey") {
      try {
        return pkStore.remove(String(args[0]));
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    }
    return null;
  });
  hub.connected = true;

  let portalOriginStr = "";
  let portalApp: (req: Request) => Promise<Response>;
  const portalServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/test-login") {
        return new Response("signed in", {
          headers: { "Set-Cookie": `portal=${ownerToken}; HttpOnly; Path=/; SameSite=Strict` },
        });
      }
      if (url.pathname === "/api/me") {
        const hasCookie = (req.headers.get("Cookie") ?? "").includes(`portal=${ownerToken}`);
        return Response.json({
          signed_in: hasCookie,
          has_passkeys: true,
          connected: true,
          origin: portalOriginStr,
          ...(hasCookie ? { account_id: "default", name: "Owner", role: "owner" } : {}),
        });
      }
      return portalApp(req);
    },
  });
  portalOriginStr = `http://127.0.0.1:${portalServer.port}`;
  const origin = portalOrigin(portalOriginStr);
  portalApp = portal(origin, secretsRoutes(store, origin, hub));
  cleanups.push(() => portalServer.stop(true));
  return portalOriginStr;
}

async function turnOnSuggestions(cdpPort: number) {
  const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const cdp = await RawCdp.open(version.webSocketDebuggerUrl);
  cleanups.push(() => cdp.close());
  const { id } = await cdp.send<{ id: string }>("Extensions.loadUnpacked", { path: EXTENSION_DIR });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: `chrome-extension://${id}/popup.html` });
  await waitForReady(cdp, targetId);
  const scripts = await evalInTarget(cdp, targetId, `(async () => {
    await chrome.storage.local.set({ portalUrl: "http://127.0.0.1:9", vaultToken: "desk_test" });
    for (let i = 0; i < 50; i++) {
      const found = await chrome.scripting.getRegisteredContentScripts();
      if (found.length === 2) return found.length;
      await new Promise(r => setTimeout(r, 100));
    }
    return 0;
  })()`);
  expect(scripts).toBe(2);
  await cdp.send("Target.closeTarget", { targetId });
}

test.if(Boolean(CHROME))("Chrome extension click-to-arm saves passkey to Portal and Nako browser_sign_in asserts it on a fresh Chrome", async () => {
  const rootHome = tempDir("nako-ext-e2e-");
  ensureRootDirs(rootHome);
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  const store = new Store(join(rootHome, "portal.db"));
  cleanups.push(async () => { store.close(); await runtime.close(); });

  const ownerKey = new Uint8Array([10, 20, 30]);
  store.addCredential(ownerKey, new Uint8Array([40, 50]), 0, "owner");
  const ownerToken = store.startLogin(ownerKey);

  const pkStore = new PasskeyStore(runtime.vault());
  const portalOriginStr = startExtensionTestPortal(store, ownerToken, pkStore, runtime);
  const rp = startWebAuthnRpServer();

  // Launch Chrome A with our real unpacked extension
  const chromeA = await launchChrome(tempDir("nako-ext-chrome-a-"), ["--enable-unsafe-extension-debugging"]);
  const versionA = await (await fetch(`http://127.0.0.1:${chromeA.cdpPort}/json/version`)).json() as { webSocketDebuggerUrl: string };
  const browserCdp = await RawCdp.open(versionA.webSocketDebuggerUrl);
  cleanups.push(() => browserCdp.close());

  const loaded = await browserCdp.send<{ id: string }>("Extensions.loadUnpacked", { path: EXTENSION_DIR });
  const extId = loaded.id;
  expect(extId).toMatch(/^[a-p]{32}$/);

  // 1. Set Portal login cookie in Chrome A (HttpOnly + SameSite=Strict)
  const { targetId: loginTarget } = await browserCdp.send<{ targetId: string }>("Target.createTarget", {
    url: `${portalOriginStr}/test-login`,
  });
  await Bun.sleep(400);
  await browserCdp.send("Target.closeTarget", { targetId: loginTarget });

  // 2. Open the WebAuthn RP passkey registration page in Chrome A
  const { targetId: rpTarget } = await browserCdp.send<{ targetId: string }>("Target.createTarget", {
    url: `${rp.origin}/settings/passkeys`,
  });
  await waitForReady(browserCdp, rpTarget);

  // 3. Prove DISARMED leaves native WebAuthn untouched (does NOT save to Nako)
  await registerWithNativeVirtualAuth(browserCdp, rpTarget);
  expect(rp.registrationEvents).toHaveLength(1);
  expect(pkStore.list()).toHaveLength(0);

  // 4. Open the extension popup page to configure Portal URL and ARM the RP tab (no virtual authenticator in Chrome A!)
  const { targetId: popupTarget } = await browserCdp.send<{ targetId: string }>("Target.createTarget", {
    url: `chrome-extension://${extId}/popup.html`,
  });
  await waitForReady(browserCdp, popupTarget);

  const armRes = await evalInTarget(
    browserCdp,
    popupTarget,
    `(async () => {
      const conn = await chrome.runtime.sendMessage({ type: "set_portal", url: ${JSON.stringify(portalOriginStr)} });
      if (!conn || !conn.ok || conn.portal.status !== "connected") return { step: "connect", conn };
      const tabs = await chrome.tabs.query({ url: ${JSON.stringify(`${rp.origin}/*`)} });
      const tab = tabs[0];
      if (!tab) return { step: "tab", tabs };
      const armed = await chrome.runtime.sendMessage({ type: "arm_tab", tabId: tab.id, tabUrl: tab.url, label: "my chrome" });
      return { step: "armed", tabId: tab.id, armed };
    })()`,
  ) as { step: string; tabId?: number; armed?: { ok: boolean } };

  expect(armRes.step).toBe("armed");
  expect(armRes.armed?.ok).toBe(true);

  // 5. Click "Add a passkey" on the RP page in Chrome A — extension intercepts, saves to Nako Portal, and resolves!
  await evalInTarget(browserCdp, rpTarget, "document.getElementById('status').textContent = 'waiting'; document.getElementById('add-passkey').click()");
  let finalStatus = "";
  for (let i = 0; i < 60; i++) {
    finalStatus = String(await evalInTarget(browserCdp, rpTarget, "document.getElementById('status').textContent"));
    if (finalStatus !== "waiting") break;
    await Bun.sleep(100);
  }
  expect(finalStatus).toStartWith("registered:");

  // Verify WebAuthn PublicKeyCredential / AuthenticatorAttestationResponse / toJSON fidelity
  expect(rp.registrationEvents).toHaveLength(2);
  const extEvent = rp.registrationEvents[1]!;
  expect(extEvent.flags & (FLAG_UP | FLAG_UV)).toBe(FLAG_UP);
  expect(extEvent.instanceChecks).toEqual({
    isPublicKeyCredential: true,
    isAttestationResponse: true,
    hasAuthData: true,
    hasPublicKey: true,
    algIsEs256: true,
    hasTransports: true,
    hasToJson: true,
    hasCredProps: true,
  });

  // Verify extension auto-disarmed (one-shot!)
  const afterState = await evalInTarget(
    browserCdp,
    popupTarget,
    `chrome.runtime.sendMessage({ type: "get_state", tabId: ${armRes.tabId}, tabUrl: ${JSON.stringify(`${rp.origin}/settings/passkeys`)} })`,
  ) as { armed: unknown; lastResult: { ok: boolean }; sitePasskeys: Array<{ name: string; label: string }> };
  expect(afterState.armed).toBeNull();
  expect(afterState.lastResult.ok).toBe(true);
  expect(afterState.sitePasskeys).toHaveLength(1);
  expect(afterState.sitePasskeys[0]?.label).toBe("my chrome");

  // Verify passkey is stored encrypted in Nako's SecretsVault
  const storedList = pkStore.list();
  expect(storedList).toHaveLength(1);
  const savedPasskey = storedList[0]!;
  expect(savedPasskey.name).toStartWith("PASSKEY_LOCALHOST_");
  expect(savedPasskey.account).toBe("alice@example.test");
  expect(savedPasskey.label).toBe("my chrome");

  // 6. Now use Nako's browser_sign_in on a COMPLETELY FRESH Chrome B to sign into the RP with that passkey!
  // Its Nakopass suggestions are on, as on a hosted desktop, and must not hold the passkey request.
  const chromeB = await launchChrome(tempDir("nako-ext-chrome-b-"), ["--enable-unsafe-extension-debugging"]);
  await turnOnSuggestions(chromeB.cdpPort);
  writeDesktopEnv(rootHome, { name: "desk-b", cdpPort: chromeB.cdpPort, owner: "s1" });
  const host = new ModuleHost({
    runtime,
    modules: [desktops],
    portal: async () => ({}),
    notify: async () => undefined,
    post: async () => undefined,
    judge: async () => null,
  });
  host.start();
  cleanups.push(() => host.stop());
  await host.set("desktops", { enabled: true });

  const tools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
  });
  const signInTool = tools.find((t) => t.name === "browser_sign_in")!;
  const ownerCtx: ToolContext = { sessionId: "s1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };

  const signIn = (await signInTool.execute({
    desktop: "desk-b",
    provider: "nako",
    login_id: savedPasskey.name,
    url: `${rp.origin}/login`,
    timeout_s: 20,
  }, ownerCtx)) as { status: string; credential_provider: string; url: string; passkey: { sign_count: number } };

  expect(signIn.status).toBe("signed_in");
  expect(signIn.credential_provider).toBe("nako");
  expect(signIn.url).toBe(`${rp.origin}/dashboard`);
  expect(rp.verifiedAssertions).toBe(1);
  expect(signIn.passkey.sign_count).toBeGreaterThan(0);

  // 7. Now sign in from the user's OWN browser (Chrome A, no virtual auth) using click-to-arm sign-in!
  const { targetId: loginRpTarget } = await browserCdp.send<{ targetId: string }>("Target.createTarget", {
    url: `${rp.origin}/login`,
  });
  await waitForReady(browserCdp, loginRpTarget);

  const armSignInRes = await evalInTarget(
    browserCdp,
    popupTarget,
    `(async () => {
      const tabs = await chrome.tabs.query({ url: ${JSON.stringify(`${rp.origin}/login`)} });
      const tab = tabs[0];
      if (!tab) return { ok: false, step: "tab" };
      const armed = await chrome.runtime.sendMessage({
        type: "arm_tab",
        mode: "assert",
        tabId: tab.id,
        tabUrl: tab.url,
        passkeyName: ${JSON.stringify(savedPasskey.name)},
      });
      return { ok: Boolean(armed && armed.ok), tabId: tab.id, armed };
    })()`,
  ) as { ok: boolean; tabId?: number; armed?: { armed?: { mode?: string } } };
  expect(armSignInRes.ok).toBe(true);
  expect(armSignInRes.armed?.armed?.mode).toBe("assert");

  await evalInTarget(browserCdp, loginRpTarget, "document.getElementById('pk-login').click()");
  let loginUrl = "";
  for (let i = 0; i < 60; i++) {
    loginUrl = String(await evalInTarget(browserCdp, loginRpTarget, "location.href").catch(() => ""));
    if (loginUrl === `${rp.origin}/dashboard`) break;
    await Bun.sleep(100);
  }
  expect(loginUrl).toBe(`${rp.origin}/dashboard`);
  expect(rp.verifiedAssertions).toBe(2);
  const extAssertion = rp.assertionEvents.at(-1);
  expect(extAssertion!.flags & (FLAG_UP | FLAG_UV)).toBe(FLAG_UP);
  expect(extAssertion?.instanceChecks).toEqual({
    isPublicKeyCredential: true,
    isAssertionResponse: true,
    hasUserHandle: true,
    hasToJson: true,
  });

  // Verify sign_count incremented again and extension auto-disarmed one-shot
  const afterSignIn = await evalInTarget(
    browserCdp,
    popupTarget,
    `chrome.runtime.sendMessage({ type: "get_state", tabId: ${armSignInRes.tabId}, tabUrl: ${JSON.stringify(`${rp.origin}/login`)} })`,
  ) as { armed: unknown; lastResult: { ok: boolean }; sitePasskeys: Array<{ sign_count: number }> };
  expect(afterSignIn.armed).toBeNull();
  expect(afterSignIn.lastResult.ok).toBe(true);
  expect(afterSignIn.sitePasskeys[0]?.sign_count).toBeGreaterThan(signIn.passkey.sign_count);

  // A required check uses Chrome, even when the user has armed the extension.
  await registerWithRequiredVerification(browserCdp, popupTarget, rp.origin);
  expect(rp.registrationEvents).toHaveLength(3);
  expect(rp.registrationEvents.at(-1)!.flags & FLAG_UV).toBe(FLAG_UV);
  expect(pkStore.list()).toEqual([expect.objectContaining({ name: savedPasskey.name })]);

  // 8. Delete the passkey through the extension and verify it is removed from the vault
  const removed = await evalInTarget(
    browserCdp,
    popupTarget,
    `chrome.runtime.sendMessage({ type: "remove_passkey", name: ${JSON.stringify(savedPasskey.name)}, tabId: ${armSignInRes.tabId} })`,
  ) as { ok: boolean; removed: boolean };
  expect(removed).toEqual({ ok: true, removed: true });
  expect(pkStore.list()).toHaveLength(0);
}, 45_000);
