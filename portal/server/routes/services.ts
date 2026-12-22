import { randomUUID } from "node:crypto";
import { configuredGoogle, googleAuthorization, googleLogin } from "../../../agent/src/providers/google-oauth.ts";
import type { Hub } from "../hub/api.ts";
import { activeMemberHome } from "../../../agent/src/providers/member.ts";
import { ERP_ORIGIN, switchWork, workRevision, workStatus, type WorkService } from "../../../agent/src/providers/work.ts";
import { applicationLogin, authorization, githubLogin, oauthLogin, registerErp, type GoogleConsent, type WorkLogin } from "../../../agent/src/providers/work-oauth.ts";
import { GithubToken, GoogleAccess, SelectService, ServiceApplication, WorkService as Services } from "../contracts/identity.ts";
import type { StateDbPool } from "../state-db.ts";
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import type { AgentCall } from "../agent-link.ts";
import { ReleaseQuery, SearchQuery } from "../contracts/workspace.ts";
import { BadRequestError } from "../errors.ts";
import { EnvironmentNotFoundError, EnvironmentsError, type Environments } from "../machine/environments.ts";
import type { ReleaseUpdate } from "../machine/release_update.ts";
import type { Offline } from "../overview/offline.ts";
import { cookies, httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export type ServicesConfig = { environments: Environments | null; releaseUpdate: ReleaseUpdate | null; call: AgentCall; offline: Offline };

const NO_RELEASE = "this portal doesn't run from an installed release";

export function servicesRoutes(store: Store, origin: Origin, { environments, releaseUpdate, call, offline }: ServicesConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };

  return {
    "GET /api/search": auth(async (request) => {
      const text = readQuery(request, SearchQuery).q ?? "";
      if (Array.from(text.trim()).length < 2) return json([]);
      try {
        return json(await call("search_sessions", text));
      } catch (error) {
        if (error instanceof LinkConnectionError && error.message === "Nako is offline") {
          return json(await offline.searchSessions(text));
        }
        throw error;
      }
    }),
    "GET /api/environments": auth(async () => {
      if (environments === null) throw httpError(404, "no environments command is set");
      try {
        const listed = await environments.read();
        return json({ ...listed, can_stop: environments.stopArgs !== null });
      } catch (error) {
        if (error instanceof EnvironmentsError) return json({ error: error.message }, 502);
        throw error;
      }
    }),
    "POST /api/environments/{name}/stop": auth(async (_request, { name }) => {
      if (environments === null || environments.stopArgs === null) throw httpError(404, "no stop command is set");
      try {
        await environments.stop(name!);
      } catch (error) {
        if (error instanceof EnvironmentsError) return json({ error: error.message }, 502);
        if (error instanceof EnvironmentNotFoundError) throw httpError(404, `${name} isn't running`);
        throw error;
      }
      return json({ stopped: name });
    }),
    "GET /api/release": auth(async (request) => {
      const fresh = readQuery(request, ReleaseQuery).check === "1";
      const view = releaseUpdate === null ? null : await releaseUpdate.view(fresh);
      if (view === null) throw httpError(404, NO_RELEASE);
      return json(view);
    }),
    "POST /api/release/update": auth(async () => {
      if (releaseUpdate === null) throw httpError(404, NO_RELEASE);
      try {
        return json(await releaseUpdate.start());
      } catch (error) {
        if (error instanceof BadRequestError) return json({ error: error.message }, 409);
        throw error;
      }
    }),
  };
}

const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
const failed = () => redirect("/?services=failed");
const FLOW_SECONDS = 600;
type Attempt = {
  service: WorkService; account: string; root: string; home: string; previous: string | null;
  login: string; expires: number; launch: string;
  google?: GoogleConsent;
  browser?: { login: string; nonce: string; state: string; clientId: string; verifier: string };
};

export function workRoutes(store: Store, origin: Origin, db: StateDbPool, activeHome: () => string, hub: Hub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const attempts = new Map<string, Attempt>();
  const callback = (service: WorkService) => `${origin.origin}/api/me/services/callback/${service}`;
  const loggedIn = (token: string, account: string) => {
    const credential = store.login(token);
    return credential !== null && store.account(credential).account_id === account;
  };
  const attemptKey = (flow: Attempt) => `${flow.account}:${flow.service}`;
  const valid = (flow: Attempt) => attempts.get(attemptKey(flow)) === flow && flow.expires > store.clock() && flow.root === activeHome()
    && loggedIn(flow.login, flow.account) && (!flow.browser || loggedIn(flow.browser.login, flow.account));

  async function begin(request: Request, service: WorkService) {
    const account = store.account(requireLogin(store, request, cookie)).account_id;
    const root = activeHome();
    const sessions = await db.sessions();
    const home = await activeMemberHome(root, sessions, account);
    const previous = await workRevision(sessions, account, service);
    const login = cookies(request).get(cookie)!;
    const flow: Attempt = { service, account, root, home, previous, login, expires: store.clock() + FLOW_SECONDS, launch: "" };
    for (const [id, other] of attempts) if (other.expires <= store.clock()) attempts.delete(id);
    // A newer attempt cancels even a callback already exchanging its code.
    attempts.set(attemptKey(flow), flow);
    return flow;
  }

  function launchLink(flow: Attempt) {
    flow.launch = randomUUID();
    return json({ url: `${callback(flow.service)}?launch=${flow.launch}` });
  }

  async function save(flow: Attempt, login: WorkLogin | null) {
    const { root, account, home, previous, service } = flow;
    try {
      await switchWork(root, await db.sessions(), account, service, home, previous, login, () => valid(flow));
    } finally {
      if (attempts.get(attemptKey(flow)) === flow) attempts.delete(attemptKey(flow));
    }
  }

  async function erpClient() {
    const key = `erp-client:${callback("erp")}`;
    const saved = store.meta(key);
    if (typeof saved === "string" && saved) return saved;
    const id = await registerErp(callback("erp"));
    store.setMeta(key, id);
    return id;
  }

  // Native clients open this link in a separate browser. Require its own Portal login,
  // not just possession of the launch URL, before issuing any provider URL.
  async function launch(request: Request, flow: Attempt, name: string) {
    const browser = cookies(request).get(cookie);
    const { service, account } = flow;
    if (!browser || !store.login(browser)) return redirect(`/?services=login#service_launch=${service}:${flow.launch}`);
    if (!loggedIn(browser, account)) return failed();
    flow.launch = "";
    const redirectUri = callback(service);
    const google = service === "google" ? await configuredGoogle(flow.root, await db.sessions(), redirectUri) : undefined;
    const clientId = google?.client_id ?? await erpClient();
    if (!valid(flow)) return failed();
    const state = randomUUID();
    if (google && !flow.google) return failed();
    const { url, verifier } = google && flow.google ? googleAuthorization(google, redirectUri, state, flow.google.products)
      : authorization(clientId, redirectUri, state);
    const nonce = randomUUID();
    flow.browser = { login: browser, nonce, state, clientId, verifier };
    const response = redirect(url);
    // The Strict session cookie won't be sent from the provider. Bind the return
    // to this browser with a separate, short-lived proof, never the OAuth state.
    response.headers.set("Set-Cookie", `${name}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${FLOW_SECONDS}`);
    return response;
  }

  async function finish(request: Request, service: "erp" | "google") {
    const query = new URL(request.url).searchParams;
    const id = query.get("launch");
    const state = query.get("state");
    const flow = [...attempts.values()].find(item => item.service === service &&
      (id ? item.launch === id : state && item.browser?.state === state));
    if (!flow || !valid(flow) || request.method !== "GET") return failed();
    const name = `__Host-work-${service}`;
    if (id) return launch(request, flow, name);
    const browser = flow.browser;
    const jar = cookies(request);
    if (!browser || jar.get(name) !== browser.nonce || (jar.has(cookie) && jar.get(cookie) !== browser.login)) return failed();
    browser.state = "";
    const code = query.get("code");
    if (!code || query.has("error")) return failed();
    const exchange = { code, redirect_uri: callback(service), code_verifier: browser.verifier };
    if (service === "google") {
      if (query.has("iss") && query.get("iss") !== "https://accounts.google.com") return failed();
      const client = await configuredGoogle(flow.root, await db.sessions(), exchange.redirect_uri);
      if (client.client_id !== browser.clientId || !flow.google) return failed();
      await save(flow, await googleLogin(client, flow.google, exchange));
    } else {
      if (query.get("iss") !== ERP_ORIGIN) return failed();
      await save(flow, await oauthLogin(browser.clientId, exchange));
    }
    const response = redirect("/?services=connected");
    response.headers.set("Set-Cookie", `${name}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`);
    return response;
  }

  function member(handler: Handler): Handler {
    return (request, params) => {
      if (store.account(requireLogin(store, request, cookie)).role === "owner") throw httpError(403, "Active member required");
      if (origin.scheme !== "https") throw httpError(403, "Connected accounts require HTTPS");
      return handler(request, params);
    };
  }

  return {
    "GET /api/me/services": member(async request => {
      const account = store.account(requireLogin(store, request, cookie)).account_id;
      const sessions = await db.sessions();
      const services = await Promise.all(Services.options.map(service => workStatus(activeHome(), sessions, account, service)));
      const enabled = await configuredGoogle(activeHome(), sessions, callback("google")).then(() => true, () => false);
      return json({ services: services.filter(item => item.service !== "google" || item.status !== "shared" || enabled) });
    }),
    "POST /api/me/services/start": member(async request => {
      const { service } = await readBody(request, SelectService);
      if (service === "google") throw httpError(400, "Update your Portal client before connecting Google.");
      if (service !== "erp") throw httpError(400, "GitHub requires a personal access token.");
      return launchLink(await begin(request, service));
    }),
    "POST /api/me/services/google/start": member(async request => {
      const { products } = await readBody(request, GoogleAccess);
      if (!products.length || new Set(products).size !== products.length) throw httpError(400, "Choose Google services");
      try { await configuredGoogle(activeHome(), await db.sessions(), callback("google")); }
      catch { throw httpError(400, "Google isn't configured for this Portal"); }
      const flow = await begin(request, "google");
      flow.google = { products, disclosure: 2 };
      return launchLink(flow);
    }),
    "GET /api/me/services/callback/erp": async request => {
      try { return await finish(request, "erp"); }
      catch { return failed(); }
    },
    "GET /api/me/services/callback/google": async request => {
      try { return await finish(request, "google"); }
      catch { return failed(); }
    },
    "POST /api/me/services/google/chat": member(async request => {
      const account = store.account(requireLogin(store, request, cookie)).account_id;
      const session = await hub.backend("member_google_chat", account);
      return json({ session });
    }),
    "POST /api/me/services/github": member(async request => {
      try {
        const { token } = await readBody(request, GithubToken);
        const flow = await begin(request, "github");
        await save(flow, await githubLogin(token.trim()));
        return json({ ok: true });
      } catch { throw httpError(400, "Could not verify this GitHub token. Check the token and try again."); }
    }),
    "POST /api/me/services/application": member(async request => {
      try {
        const { client_id, client_secret } = await readBody(request, ServiceApplication);
        const flow = await begin(request, "erp");
        await save(flow, await applicationLogin({ clientId: client_id, clientSecret: client_secret }));
        return json({ ok: true });
      } catch { throw httpError(400, "Could not connect the ERP application. Check the credentials and try again."); }
    }),
    "POST /api/me/services/disconnect": member(async request => {
      const { service } = await readBody(request, SelectService);
      const flow = await begin(request, service);
      await save(flow, null);
      return json({ ok: true });
    }),
  };
}
