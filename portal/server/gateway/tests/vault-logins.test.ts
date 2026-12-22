import { afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { createPortal } from "../../app.ts";
import { BadRequestError } from "../../errors.ts";
import { PASSKEY_EXTENSION_ORIGIN, portalOrigin } from "../../reply.ts";
import { Store } from "../../store/store.ts";
import { PasskeyStore } from "../auth/passkeys-store.ts";
import { createBrowserAuthTools } from "../auth/tools.ts";
import { generateTotp } from "../auth/totp.ts";
import { NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw new BadRequestError(err instanceof Error ? err.message : String(err));
  }
}

async function makePortalHarness(clock = () => Date.now() / 1000) {
  const rootHome = tempDir("nako-vault-logins-");
  ensureRootDirs(rootHome);
  const store = new Store(join(rootHome, "portal.db"), { clock });
  const ownerKey = new Uint8Array([1, 2, 3]);
  store.addCredential(ownerKey, new Uint8Array([4, 5]), 0, "owner");
  const ownerToken = store.startLogin(ownerKey);

  const member = store.invite("Member", "user");
  const memberKey = new Uint8Array([9, 8, 7]);
  store.addCredential(memberKey, new Uint8Array([6, 5]), 0, "member", member.accountId);
  const memberToken = store.startLogin(memberKey);

  const origin = portalOrigin("https://portal.example.test");
  const database = await openDatabase(":memory:");
  const runtime = new NakoRuntime({ rootHome, database });
  const p = createPortal({ data: rootHome, home: rootHome, origin: origin.origin, webRoot: rootHome }, store);
  cleanups.push(async () => {
    p.close();
    store.close();
    await runtime.close();
  });

  const stateDb = await p.stateDb.sessions();
  await stateDb.setKv(`portal:role:${member.accountId}`, "user");

  const pkStore = new PasskeyStore(runtime.vault());
  const loginStore = runtime.logins();

  p.hub.connected = true;
  p.hub.backend = async (method, ...args) => {
    if (method === "secrets") return runtime.vault().list();
    if (method === "agent_passkeys") return pkStore.list();
    if (method === "assert_agent_passkey") return wrap(() => pkStore.assertFromApi(args[0], args[1] === true));
    if (method === "save_agent_passkey") return wrap(() => pkStore.saveFromApi(args[0]));
    if (method === "vault_logins") return loginStore.list();
    if (method === "save_vault_login") return wrap(() => loginStore.saveFromApi(args[0]));
    if (method === "vault_login_secret") return wrap(() => loginStore.revealSecret(String(args[0])));
    if (method === "vault_login_totp") return wrap(() => loginStore.totpCode(String(args[0])));
    if (method === "remove_vault_login") return wrap(() => loginStore.remove(String(args[0])));
    if (method === "import_bitwarden") return wrap(() => loginStore.importBitwarden(String(args[0] ?? ""), pkStore));
    if (method === "remove_agent_passkey") return wrap(() => pkStore.remove(String(args[0])));
    if (method === "desktop_vault_check") return hub.desktopCheck(String(args[0]));
    return null;
  };
  // Stands in for the gateway's answer about which desktop tokens belong to a running owner desktop.
  const hub = { desktopCheck: async (_token: string) => false };
  return { rootHome, runtime, pkStore, loginStore, handler: p.handler, origin, ownerToken, memberToken, hub };
}

function buildSyntheticBitwardenFixture() {
  const ecPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecPkcs8 = ecPair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const edPair = generateKeyPairSync("ed25519");
  const edPkcs8 = edPair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const ecCredUuid = randomUUID();
  const edCredRaw = Buffer.from("0123456789abcdef0123456789abcdef");
  const syntheticPassword = "  synthetic-pass-with-spaces-99!  ";
  const syntheticTotp = "JBSWY3DPEHPK3PXP";
  const syntheticNote = "synthetic recovery hint";

  const bwExport = JSON.stringify({
    encrypted: false,
    folders: [{ id: "folder-1", name: "Work" }],
    items: [
      {
        id: "bw-item-1",
        folderId: "folder-1",
        type: 1,
        name: "Acme Cloud",
        notes: syntheticNote,
        login: {
          username: "alice@example.test",
          password: syntheticPassword,
          totp: syntheticTotp,
          uris: [{ uri: "https://app.acme.example.test/login" }, { uri: "androidapp://com.acme.app" }],
          fido2Credentials: [{
            credentialId: ecCredUuid,
            keyType: "public-key",
            keyAlgorithm: "ECDSA",
            keyCurve: "P-256",
            keyValue: ecPkcs8.toString("base64url"),
            rpId: "acme.example.test",
            rpName: "Acme",
            userHandle: Buffer.from("alice-handle").toString("base64url"),
            userName: "alice@example.test",
            userDisplayName: "Alice",
            counter: "4",
            discoverable: "true",
          }],
        },
      },
      {
        id: "bw-item-2",
        type: 1,
        name: "EdPass Only",
        login: {
          username: "ed@example.test",
          uris: [{ uri: "ed.example.test" }],
          fido2Credentials: [{
            credentialId: `b64.${edCredRaw.toString("base64url")}`,
            keyType: "public-key",
            keyAlgorithm: "ECDSA",
            keyCurve: "P-256",
            keyValue: edPkcs8.toString("base64url"),
            rpId: "ed.example.test",
            userHandle: Buffer.from("ed-handle").toString("base64url"),
            userName: "ed@example.test",
            counter: "0",
            discoverable: "true",
          }],
        },
      },
      { id: "bw-card-1", type: 3, name: "Synthetic Card" },
    ],
  });

  return { ecPair, edPair, ecCredUuid, edCredRaw, syntheticPassword, syntheticTotp, syntheticNote, bwExport };
}

test("Bitwarden import stores encrypted passwords, TOTP, and P-256 + Ed25519 passkeys idempotently through owner-only Portal routes and Nako browser auth", async () => {
  const { rootHome, runtime, loginStore, handler, origin, ownerToken, memberToken } = await makePortalHarness();
  const extOrigin = "chrome-extension://cmiedggglgmacmboadhgdcainnfkiego";
  const ownerCookie = `__Host-portal=${ownerToken}`;
  const memberCookie = `__Host-portal=${memberToken}`;
  const { ecPair, edPair, ecCredUuid, edCredRaw, syntheticPassword, syntheticTotp, syntheticNote, bwExport } = buildSyntheticBitwardenFixture();

  const post = (path: string, headers: Record<string, string>, body: unknown = {}) =>
    handler(new Request(`${origin.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));

  // Guard checks: wrong origin, missing extension header, unauthenticated, and non-owner are blocked.
  expect((await post("/api/vault-logins/import/bitwarden", { Origin: "https://evil.example.test", "X-Nako-Extension": "1", Cookie: ownerCookie }, { json: bwExport })).status).toBe(403);
  expect((await post("/api/vault-logins/import/bitwarden", { Origin: extOrigin, Cookie: ownerCookie }, { json: bwExport })).status).toBe(403);
  expect((await post("/api/vault-logins/import/bitwarden", { Origin: extOrigin, "X-Nako-Extension": "1" }, { json: bwExport })).status).toBe(401);
  expect((await post("/api/vault-logins/import/bitwarden", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: memberCookie }, { json: bwExport })).status).toBe(403);

  // Encrypted export is rejected cleanly.
  const encRes = await post(
    "/api/vault-logins/import/bitwarden",
    { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie },
    { json: JSON.stringify({ encrypted: true, items: [] }) },
  );
  expect(encRes.status).toBe(400);

  // First import succeeds.
  const importRes = await post(
    "/api/vault-logins/import/bitwarden",
    { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie },
    { json: bwExport },
  );
  expect(importRes.status).toBe(200);
  expect(await importRes.json()).toEqual({
    logins_imported: 1,
    logins_updated: 0,
    passkeys_imported: 2,
    passkeys_updated: 0,
    skipped_other: 1,
  });

  // Re-importing the same export is idempotent (updates in place, no duplicates).
  const reimportRes = await post(
    "/api/vault-logins/import/bitwarden",
    { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie },
    { json: bwExport },
  );
  expect(reimportRes.status).toBe(200);
  expect(await reimportRes.json()).toEqual({
    logins_imported: 0,
    logins_updated: 1,
    passkeys_imported: 0,
    passkeys_updated: 2,
    skipped_other: 1,
  });

  // Vault DB on disk does not contain plaintext password, TOTP seed, or note.
  const dbBytes = readFileSync(loginStore.dbPath);
  for (const secret of [syntheticPassword, syntheticTotp, syntheticNote]) {
    expect(dbBytes.includes(secret)).toBe(false);
  }

  // List returns non-secret summaries only.
  const listRes = await handler(new Request(`${origin.origin}/api/vault-logins`, {
    method: "GET",
    headers: { Origin: extOrigin, Cookie: ownerCookie },
  }));
  expect(listRes.status).toBe(200);
  const logins = (await listRes.json()) as Array<{ id: string; label: string; username: string | null; uris: string[]; folder: string | null; has_password: boolean; has_totp: boolean; has_notes: boolean }>;
  expect(JSON.stringify(logins)).not.toContain(syntheticPassword);
  expect(JSON.stringify(logins)).not.toContain(syntheticTotp);
  expect(JSON.stringify(logins)).not.toContain(syntheticNote);
  expect(logins).toHaveLength(1);
  expect(logins[0]).toMatchObject({
    label: "Acme Cloud",
    username: "alice@example.test",
    uris: ["https://app.acme.example.test/login", "androidapp://com.acme.app"],
    folder: "Work",
    has_password: true,
    has_totp: true,
    has_notes: true,
  });

  // Reveal returns exact password (preserving spaces), note, and live TOTP.
  const loginId = logins[0]!.id;
  const secretRes = await post(`/api/vault-logins/${loginId}/secret`, { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie });
  expect(secretRes.status).toBe(200);
  const revealed = (await secretRes.json()) as { password: string; notes: string; totp: { code: string } };
  expect(revealed.password).toBe(syntheticPassword);
  expect(revealed.notes).toBe(syntheticNote);
  expect(revealed.totp.code).toBe(generateTotp(syntheticTotp)!.code);

  // Dedicated TOTP endpoint refreshes the current code.
  const totpRes = await post(`/api/vault-logins/${loginId}/totp`, { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie });
  expect(totpRes.status).toBe(200);
  expect((await totpRes.json() as { code: string }).code).toMatch(/^\d{6}$/);

  // Both imported passkeys (UUID P-256 and b64. Ed25519) sign real verifiable WebAuthn assertions.
  const pkListRes = await handler(new Request(`${origin.origin}/api/agent-passkeys`, {
    method: "GET",
    headers: { Origin: extOrigin, Cookie: ownerCookie },
  }));
  const pks = (await pkListRes.json()) as Array<{ name: string; rp_id: string }>;
  expect(pks).toHaveLength(2);
  const ecPk = pks.find((p) => p.rp_id === "acme.example.test")!;
  const edPk = pks.find((p) => p.rp_id === "ed.example.test")!;

  const challenge = Buffer.from("synthetic-challenge-1234").toString("base64url");
  const ecAssertRes = await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    name: ecPk.name,
    origin: "https://app.acme.example.test",
    rp_id: "acme.example.test",
    challenge,
    allow_credentials: [Buffer.from(ecCredUuid.replaceAll("-", ""), "hex").toString("base64url")],
  });
  expect(ecAssertRes.status).toBe(200);
  const ecAssert = (await ecAssertRes.json()) as { authenticator_data: string; client_data_json: string; signature: string };
  const ecSigned = Buffer.concat([
    Buffer.from(ecAssert.authenticator_data, "base64url"),
    createHash("sha256").update(Buffer.from(ecAssert.client_data_json, "base64url")).digest(),
  ]);
  expect(verify("sha256", ecSigned, ecPair.publicKey, Buffer.from(ecAssert.signature, "base64url"))).toBe(true);

  const edAssertRes = await post("/api/agent-passkeys/assert", { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie }, {
    name: edPk.name,
    origin: "https://ed.example.test",
    rp_id: "ed.example.test",
    challenge,
    allow_credentials: [edCredRaw.toString("base64url")],
  });
  expect(edAssertRes.status).toBe(200);
  const edAssert = (await edAssertRes.json()) as { authenticator_data: string; client_data_json: string; signature: string };
  const edSigned = Buffer.concat([
    Buffer.from(edAssert.authenticator_data, "base64url"),
    createHash("sha256").update(Buffer.from(edAssert.client_data_json, "base64url")).digest(),
  ]);
  expect(verify(null, edSigned, edPair.publicKey, Buffer.from(edAssert.signature, "base64url"))).toBe(true);

  // Unified browser_list_logins exposes the imported nakopass login without leaking secrets.
  const tools = createBrowserAuthTools({
    rootHome,
    vault: runtime.vault(),
    getConfig: () => runtime.config.get(),
  });
  const listTool = tools.find((t) => t.name === "browser_list_logins")!;
  const ctx: ToolContext = { sessionId: "owner-1", accountId: "default", platform: "portal", rootHome, cwd: rootHome };
  const toolOut = (await listTool.execute({ query: "acme.example.test" }, ctx)) as {
    providers: Array<{ id: string }>;
    logins: Array<{ provider: string; id: string; methods: string[] }>;
  };
  expect(JSON.stringify(toolOut)).not.toContain(syntheticPassword);
  expect(JSON.stringify(toolOut)).not.toContain(syntheticTotp);
  expect(toolOut.providers.map((p) => p.id)).toEqual(["nako", "nakopass"]);
  expect(toolOut.logins).toContainEqual(expect.objectContaining({
    provider: "nakopass",
    id: loginId,
    methods: ["password", "totp"],
  }));

  // Remove deletes the login cleanly.
  const rmRes = await post(`/api/vault-logins/${loginId}/remove`, { Origin: extOrigin, "X-Nako-Extension": "1", Cookie: ownerCookie });
  expect(rmRes.status).toBe(200);
  expect(await rmRes.json()).toEqual({ removed: true });
  expect(loginStore.get(loginId)).toBeNull();
});

test("one owner master password unlocks Chrome and Android independently and changing it locks both", async () => {
  let now = 100_000;
  const { handler, origin, ownerToken, memberToken, pkStore } = await makePortalHarness(() => now);
  const chrome = { Origin: PASSKEY_EXTENSION_ORIGIN, "X-Nako-Extension": "1" };
  const android = { Origin: origin.origin, "X-Nako-Client": "android" };
  const owner = { Origin: origin.origin, Cookie: `__Host-portal=${ownerToken}` };
  const api = (path: string, headers: Record<string, string>, payload?: unknown) => handler(new Request(`${origin.origin}/api/${path}`, {
    method: payload === undefined ? "GET" : "POST", body: JSON.stringify(payload),
    headers: { "Content-Type": "application/json", ...headers },
  }));
  const password = randomUUID();
  const next = randomUUID();
  const setup = "nakopass/password";
  const unlock = "nakopass/unlock";
  expect((await api(setup, { ...owner, Cookie: `__Host-portal=${memberToken}` }, { password })).status).toBe(403);
  expect((await api(setup, owner, { password: "short" })).status).toBe(400);
  expect(await (await api(setup, owner)).json()).toEqual({ configured: false });
  expect((await api(setup, owner, { password })).status).toBe(200);
  expect(await (await api(setup, owner)).json()).toEqual({ configured: true });
  expect((await api(setup, owner, { password: next })).status).toBe(403);
  expect((await api(unlock, chrome, { password: next })).status).toBe(403);
  expect((await api(unlock, { ...chrome, Origin: origin.origin }, { password })).status).toBe(403);
  const open = async (client: Record<string, string>, body: unknown) => {
    const result = await api(unlock, client, body);
    expect(result.status).toBe(200);
    expect(result.headers.has("Set-Cookie")).toBe(false);
    const { token } = await result.json();
    return { ...client, "X-Nako-Vault": token };
  };
  const phone = await open(android, { password });
  const browser = await open(chrome, { password });
  for (const session of [phone, browser]) {
    expect((await api("vault-logins", session)).status).toBe(200);
    expect((await api("secrets", session)).status).toBe(401);
    expect((await api(setup, session)).status).toBe(401);
  }
  const site = { origin: origin.origin, rp_id: origin.hostname };
  const passkey = { ...site, credential_id: Buffer.from(randomUUID()).toString("base64"),
    private_key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") };
  const save = { passkey, challenge: "AQID" };
  expect((await api("nakopass/save", phone, save)).status).toBe(403);
  expect((await api("nakopass/save", owner, save)).status).toBe(401);
  const saved = await api("nakopass/save", browser, save);
  expect(saved.status).toBe(200);
  const { name } = await saved.json();
  const assertion = { ...site, name, challenge: "BAUG" };
  expect((await api("nakopass/assert", phone, assertion)).status).toBe(403);
  expect((await api("nakopass/assert", owner, assertion)).status).toBe(401);
  const first = await api("nakopass/assert", browser, assertion);
  expect(first.status).toBe(200);
  expect(Buffer.from((await first.json()).authenticator_data, "base64url")[32]! & 4).toBe(4);
  const second = await api("nakopass/assert", browser, { ...assertion, challenge: "BwgJ" });
  expect(second.status).toBe(200);
  expect(Buffer.from((await second.json()).authenticator_data, "base64url")[32]! & 4).toBe(4);
  // A passkey signs in on its own site and subdomains, never on a lookalike, parent or sibling.
  const parent = { ...passkey, origin: "https://acme.test", rp_id: "acme.test", credential_id: Buffer.from(randomUUID()).toString("base64") };
  const shared = { name: pkStore.saveFromApi(parent).name, rp_id: "acme.test", challenge: "CgsM" };
  const subdomain = await api("nakopass/assert", browser, { ...shared, origin: "https://accounts.acme.test" });
  expect(subdomain.status).toBe(200);
  expect(Buffer.from((await subdomain.json()).authenticator_data, "base64url").subarray(0, 32))
    .toEqual(createHash("sha256").update("acme.test").digest());
  const child = { ...parent, origin: "https://accounts.acme.test", rp_id: "accounts.acme.test", credential_id: Buffer.from(randomUUID()).toString("base64") };
  const narrow = { name: pkStore.saveFromApi(child).name, rp_id: "accounts.acme.test", challenge: "CgsM" };
  for (const refused of [
    { ...shared, origin: "https://evilacme.test" }, { ...shared, origin: "https://acme.test.evil.test" },
    { ...narrow, origin: "https://acme.test" }, { ...narrow, origin: "https://mail.acme.test" },
    { ...assertion, origin: `https://evil.${origin.hostname}` },
  ]) expect((await api("nakopass/assert", browser, refused)).status).toBe(400);
  const broad = { ...parent, origin: "https://accounts.acme.test", credential_id: Buffer.from(randomUUID()).toString("base64") };
  expect((await api("nakopass/save", browser, { ...save, passkey: broad })).status).toBe(400);
  expect(pkStore.list()).toHaveLength(3);
  const locked = await open(chrome, { password });
  expect((await api("nakopass/lock", locked, {})).status).toBe(200);
  expect((await api("vault-logins", locked)).status).toBe(401);
  expect((await api("nakopass/assert", locked, assertion)).status).toBe(401);
  expect((await api(setup, owner, { current: next, password: next })).status).toBe(403);
  expect((await api(setup, owner, { current: password, password: next })).status).toBe(200);
  for (const session of [phone, browser]) {
    expect((await api("vault-logins", { ...session, Cookie: owner.Cookie })).status).toBe(401);
  }
  expect((await api("nakopass/assert", browser, assertion)).status).toBe(401);
  expect((await api(unlock, chrome, { password })).status).toBe(403);
  const fresh = await open(android, { password: next });
  const unlockedAt = now;
  const daily = await open(chrome, { password: next });
  now += 901;
  expect((await api("vault-logins", fresh)).status).toBe(401);
  now = unlockedAt + 86_400 - 1;
  expect((await api("vault-logins", daily)).status).toBe(200);
  const late = await api("nakopass/assert", daily, assertion);
  expect(late.status).toBe(200);
  expect(Buffer.from((await late.json()).authenticator_data, "base64url")[32]! & 4).toBe(4);
  now += 1;
  expect((await api("vault-logins", daily)).status).toBe(401);
  expect((await api("nakopass/assert", daily, assertion)).status).toBe(401);
  for (let i = 0; i < 8; i++) expect((await api(unlock, chrome, { password })).status).toBe(403);
  expect((await api(unlock, android, { password: next })).status).toBe(429);
  now += 61;
  await open(chrome, { password: next });
});

test("Chrome suggestions only offer and fill a login on the site it was saved for", async () => {
  const { handler, origin, ownerToken, loginStore, pkStore } = await makePortalHarness();
  const owner = { Origin: origin.origin, Cookie: `__Host-portal=${ownerToken}` };
  const chrome = { Origin: PASSKEY_EXTENSION_ORIGIN, "X-Nako-Extension": "1" };
  const api = (path: string, headers: Record<string, string>, payload: unknown) => handler(new Request(`${origin.origin}/api/${path}`, {
    method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json", ...headers },
  }));
  const password = randomUUID();
  expect((await api("nakopass/password", owner, { password })).status).toBe(200);
  const { token } = await (await api("nakopass/unlock", chrome, { password })).json();
  const vault = { ...chrome, "X-Nako-Vault": token };
  const acme = loginStore.saveFromApi({ label: "Acme", username: "alice@acme.test", password: "acme-pass", totp_secret: "JBSWY3DPEHPK3PXP", uris: ["https://acme.test"] });
  loginStore.saveFromApi({ label: "Other", username: "bob@other.test", password: "other-pass", uris: ["https://other.test"] });
  pkStore.saveFromApi({
    rp_id: "acme.test", origin: "https://acme.test", account: "alice@acme.test", credential_id: Buffer.from(randomUUID()).toString("base64"),
    private_key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  });

  const onAcme = await (await api("nakopass/suggestions", vault, { url: "https://acme.test/login" })).json();
  expect(onAcme.logins.map((login: { username: string }) => login.username)).toEqual(["alice@acme.test"]);
  expect(onAcme.passkeys.map((passkey: { account: string }) => passkey.account)).toEqual(["alice@acme.test"]);
  expect(JSON.stringify(onAcme)).not.toContain("acme-pass");
  const fill = (url: string, field: string) => api("nakopass/fill", vault, { url, id: acme.id, field });
  expect(await (await fill("https://acme.test/login", "password")).json()).toEqual({ value: "acme-pass" });
  expect(await (await fill("https://acme.test/login", "totp")).json()).toEqual({ value: generateTotp("JBSWY3DPEHPK3PXP")!.code });

  for (const url of ["https://evil.test/login", "https://acme.test.evil.test/login", "http://acme.test/login"]) {
    expect(await (await api("nakopass/suggestions", vault, { url })).json()).toEqual({ logins: [], passkeys: [] });
    const refused = await fill(url, "password");
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("acme-pass");
  }
  expect((await api("nakopass/suggestions", chrome, { url: "https://acme.test/login" })).status).toBe(401);
});

test("a task desktop's token only reaches suggestions, fill and passkey sign-in, and only while the gateway vouches for it", async () => {
  const { handler, origin, loginStore, pkStore, hub } = await makePortalHarness();
  const running = new Set(["desk_running"]);
  hub.desktopCheck = async token => running.has(token);
  const desk = { Origin: PASSKEY_EXTENSION_ORIGIN, "X-Nako-Extension": "1", "X-Nako-Vault": "desk_running" };
  const api = (path: string, payload?: unknown, headers: Record<string, string> = desk) => handler(new Request(`${origin.origin}/api/${path}`, {
    method: payload === undefined ? "GET" : "POST", body: payload === undefined ? undefined : JSON.stringify(payload),
    headers: { "Content-Type": "application/json", ...headers },
  }));
  const acme = loginStore.saveFromApi({ label: "Acme", username: "alice@acme.test", password: "acme-pass", uris: ["https://acme.test"] });
  const { name } = pkStore.saveFromApi({
    rp_id: "acme.test", origin: "https://acme.test", account: "alice@acme.test", credential_id: Buffer.from(randomUUID()).toString("base64"),
    private_key: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  });
  const site = { origin: "https://acme.test", rp_id: "acme.test", name, challenge: "AQID" };

  expect((await (await api("nakopass/suggestions", { url: "https://acme.test/login" })).json()).logins).toHaveLength(1);
  expect(await (await api("nakopass/fill", { url: "https://acme.test/login", id: acme.id, field: "password" })).json()).toEqual({ value: "acme-pass" });
  expect((await api("nakopass/assert", site)).status).toBe(200);
  expect((await api("agent-passkeys/assert", site)).status).toBe(200);

  const refused = [
    await api("vault-logins"),
    await api(`vault-logins/${acme.id}/secret`, {}),
    await api(`vault-logins/${acme.id}/totp`, {}),
    await api("vault-logins", { label: "x", username: "x" }),
    await api("vault-logins/import/bitwarden", { json: "{}" }),
    await api(`vault-logins/${acme.id}/remove`, {}),
    await api("agent-passkeys"),
    await api(`agent-passkeys/${name}/remove`, {}),
  ];
  expect(refused.map(r => r.status)).toEqual(Array(refused.length).fill(401));
  expect(loginStore.list().map(login => login.id)).toEqual([acme.id]);
  expect(pkStore.list().map(passkey => passkey.name)).toEqual([name]);

  running.clear();
  expect((await api("nakopass/suggestions", { url: "https://acme.test/login" })).status).toBe(401);
  expect((await api("nakopass/fill", { url: "https://acme.test/login", id: acme.id, field: "password" })).status).toBe(401);
});
