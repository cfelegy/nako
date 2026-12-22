import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ConfigStore } from "../db/config.ts";
import type { SessionStore } from "../db/sessions.ts";
import { GOOGLE_CHAT, workKey, workRevision, type WorkService } from "../db/work.ts";
import { SecretsVault } from "../vault/vault.ts";
import { activeMemberHome, memberHome } from "./member.ts";
import { configuredGoogle, googleLogin } from "./google-oauth.ts";
import { type GoogleConsent, type GoogleProduct, applicationLogin, LoginRefused, oauthLogin, WorkLogin } from "./work-oauth.ts";

export { ERP_ORIGIN } from "./work-oauth.ts";
export { workRevision, type WorkService };
type Store = Pick<SessionStore, "getKv" | "setKv">;

// Portal, the gateway and workers can race to spend the same single-use refresh token.
// SQLite releases this private lock on close (also on crash), without locking the agent DB.
async function exclusive<T>(root: string, account: string, service: WorkService, action: () => Promise<T>) {
  const home = memberHome(root, account);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = new Database(join(home, `${service}.sqlite`));
  try {
    const deadline = performance.now() + 30_000;
    for (;;) {
      try { lock.run("BEGIN IMMEDIATE"); break; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "SQLITE_BUSY" || performance.now() > deadline) throw err;
        await Bun.sleep(30);
      }
    }
    return await action();
  } finally { lock.close(); }
}

function secret(home: string, service: WorkService, revision: string, value?: WorkLogin | null) {
  const vault = new SecretsVault(join(home, "work"));
  const name = `${service}_${revision.replaceAll("-", "")}`;
  try {
    if (value === null) vault.remove(name);
    else if (value) vault.put(name, JSON.stringify(WorkLogin.parse(value)));
    else {
      const saved = vault.get(name);
      if (saved) return WorkLogin.parse(JSON.parse(saved));
    }
  } finally { vault.close(); }
}

async function current(root: string, store: Store, account: string, service: WorkService, home: string, revision: string | null) {
  const role = await store.getKv(`portal:role:${account}`);
  return (role === "user" || role === "admin") && await activeMemberHome(root, store, account) === home &&
    await workRevision(store, account, service) === revision;
}

/** Publish the new login only if the generation and choice that started the request still hold. */
export function switchWork(root: string, store: Store, account: string, service: WorkService,
  home: string, previous: string | null, login: WorkLogin | null, valid: () => boolean,
) {
  return exclusive(root, account, service, async () => {
    if (!await current(root, store, account, service, home, previous) || !valid()) throw new LoginRefused();
    if (!login && previous === null) return;
    const next = randomUUID();
    if (login && login.expires !== null && login.expires <= Date.now()) throw new LoginRefused();
    if (login) secret(home, service, next, login);
    // The revision is the commit point. Even an unreadable/deleted vault never means "shared".
    await store.setKv(workKey(account, service), next);
    if (previous) secret(home, service, previous, null);
  });
}

async function checkGoogle(root: string, store: Store, login: WorkLogin) {
  const client = await configuredGoogle(root, store);
  if (!login.google || !login.refresh || client.client_id !== login.clientId || !client.domains.includes(login.google.domain)) {
    throw new LoginRefused();
  }
  const { google, refresh } = login;
  return () => googleLogin(client, google, { refresh_token: refresh });
}

async function renew(service: WorkService, login: WorkLogin) {
  if (service !== "erp") throw new LoginRefused();
  if (login.application) return applicationLogin(login.application);
  if (!login.clientId || !login.refresh) throw new LoginRefused();
  return oauthLogin(login.clientId, { refresh_token: login.refresh });
}

async function checkErp(store: Store) {
  const erp = (await new ConfigStore(store).get()).modules?.erp;
  if (erp?.enabled === false || erp?.settings?.mcp_enabled === false) throw new LoginRefused();
}

async function activeLogin(root: string, store: Store, account: string, service: WorkService, revision: string) {
  return exclusive(root, account, service, async () => {
    const home = await activeMemberHome(root, store, account);
    const valid = () => current(root, store, account, service, home, revision);
    if (!revision || !await valid()) throw new LoginRefused();
    if (service === "erp") await checkErp(store);
    const login = secret(home, service, revision);
    if (!login) throw new LoginRefused();
    const refreshGoogle = service === "google" ? await checkGoogle(root, store, login) : undefined;
    // ERP OAuth expires_in marks the earliest rotation time, not the end of the session.
    const margin = login.application || refreshGoogle ? 60_000 : 0;
    if (login.expires === null || login.expires > Date.now() + margin) return login;
    let next: WorkLogin;
    try {
      next = refreshGoogle ? await refreshGoogle() : await renew(service, login);
      if (next.id !== login.id || (next.expires !== null && next.expires <= Date.now()) || !await valid()) throw new LoginRefused();
    } catch (err) {
      if (err instanceof LoginRefused && await valid()) secret(home, service, revision, null);
      throw err;
    }
    secret(home, service, revision, next);
    if (service === "erp") await checkErp(store);
    return next;
  });
}

function googleAccess({ products, disclosure }: GoogleConsent) {
  // regularChats records the consent disclosure. It does not control which tools a turn receives.
  return { products, regularChats: disclosure === 2 };
}

export async function workStatus(root: string, store: Store, account: string, service: WorkService) {
  try {
    const revision = await workRevision(store, account, service);
    if (revision === null) return { service, status: "shared" };
    const login = await activeLogin(root, store, account, service, revision);
    if (login.google) {
      return { service, status: "connected", label: login.label, revision, ...googleAccess(login.google) };
    }
    return { service, status: "connected", label: login.label, application: !!login.application };
  } catch { return { service, status: "reconnect" }; }
}

function reconnect(service: WorkService) {
  return new Error(`Reconnect ${service === "github" ? "GitHub" : service === "google" ? "Google" : "the ERP"} in Portal's connected accounts.`);
}

export async function workGithubLogin(root: string, store: Store, account: string, revision: string) {
  const { id, label, access } = await activeLogin(root, store, account, "github", revision);
  return { id, label, access };
}

export async function workGoogleLogin(root: string, store: Store, account: string, revision: string) {
  const login = await activeLogin(root, store, account, "google", revision);
  if (!login.google) throw new LoginRefused();
  return { label: login.label, access: login.access, expires: login.expires, products: login.google.products };
}

/** Read non-secret Google account metadata locally without refreshing tokens on unrelated turns. */
export async function workGoogleInfo(root: string, store: Store, account: string, revision: string) {
  try {
    const home = await activeMemberHome(root, store, account);
    if (!await current(root, store, account, "google", home, revision)) return null;
    const login = secret(home, "google", revision);
    if (!login?.google) return null;
    return { label: login.label, products: login.google.products };
  } catch { return null; }
}

export async function workBearer(root: string, store: Store, account: string, service: WorkService, revision: string): Promise<string> {
  if (service === "google") throw reconnect(service);
  try {
    return (await activeLogin(root, store, account, service, revision)).access;
  } catch { throw reconnect(service); }
}

/** A late 401 cannot invalidate a newer login or a rotated token. */
export async function rejectBearer(root: string, store: Store, account: string, service: WorkService, revision: string, token: string): Promise<void> {
  try {
    await exclusive(root, account, service, async () => {
      const home = await activeMemberHome(root, store, account);
      if (!await current(root, store, account, service, home, revision)) return;
      if (secret(home, service, revision)?.access === token) secret(home, service, revision, null);
    });
  } catch { throw reconnect(service); }
}

/** Check the disclosure locally. An unrelated chat message must never renew a Google token. */
export async function regularGoogle(root: string, store: Store, account: string, revision: string) {
  try {
    const home = await activeMemberHome(root, store, account);
    if (!await current(root, store, account, "google", home, revision)) return false;
    const google = secret(home, "google", revision)?.google;
    return !!google && googleAccess(google).regularChats;
  } catch { return false; }
}

/** The verified Google hosted domain, never inferred from an email suffix. No refresh on behalf of a viewer. */
export async function googleViewerDomain(root: string, store: Store, account: string, email: string) {
  try {
    const home = await activeMemberHome(root, store, account);
    const revision = await workRevision(store, account, "google");
    if (!revision || !await current(root, store, account, "google", home, revision)) return;
    const login = secret(home, "google", revision);
    if (!login?.google || !googleAccess(login.google).regularChats || login.label.toLowerCase() !== email ||
        !login.expires || login.expires <= Date.now()) return;
    await checkGoogle(root, store, login);
    return login.google.domain;
  } catch { return; }
}

/** A chat keeps its original non-secret grant revision, even after disconnect or a new consent. */
export async function googleGrant(root: string, store: Store, account: string, chatId?: string) {
  try {
    const revision = await workRevision(store, account, "google");
    if (!revision || (chatId !== undefined && !chatId.startsWith(`${GOOGLE_CHAT}${revision}-`))) throw new LoginRefused();
    const login = await activeLogin(root, store, account, "google", revision);
    if (!login.google) throw new LoginRefused();
    return { revision, ...googleAccess(login.google) };
  } catch { return null; }
}

export async function googleBearer(root: string, store: Store, account: string, revision: string, product: GoogleProduct) {
  try {
    const login = await activeLogin(root, store, account, "google", revision);
    if (!login.google?.products.includes(product)) throw new LoginRefused();
    return login.access;
  } catch { throw reconnect("google"); }
}
