import { randomBytes, timingSafeEqual } from "node:crypto";
import { discoverOAuthServerInfo, exchangeAuthorization, registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata, OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpTokenStore } from "./oauth.ts";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** How long a started sign-in waits for the browser to come back. */
const SIGNIN_TTL_MS = 15 * 60 * 1000;

export type McpSignInStatus = "authorization_required" | "approved" | "error" | "cancelled";

/** What the Portal shows for a sign-in (the same shape the Python backend returned). */
export type McpSignInSnapshot = {
  flow_id: string;
  server_name: string;
  status: McpSignInStatus;
  authorization_url: string | null;
  error: string | null;
  /** The server sends the browser to an address on this machine: the Portal takes the link pasted back instead. */
  paste: boolean;
};

/** What the browser tab says after the server sends it back. */
export type McpCallbackOutcome = "ok" | "failed" | "rejected" | "expired";

type Flow = {
  id: string;
  profile: string;
  name: string;
  store: McpTokenStore;
  createdAt: number;
  status: McpSignInStatus;
  /** A callback took this flow (its one-time state is spent). */
  taken: boolean;
  error: string | null;
  authorizationUrl: string;
  state: string;
  verifier: string;
  redirectUri: string;
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata | undefined;
  client: OAuthClientInformationMixed;
  resource: string | undefined;
};

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function isLoopback(uri: string): boolean {
  const url = URL.parse(uri);
  return url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Browser sign-ins for OAuth MCP servers started from the Portal. The server's sign-in page sends
 * the browser back with a code; the Portal hands it to `callback`, which trades it for tokens.
 */
export class McpSignIns {
  readonly #flows = new Map<string, Flow>();
  readonly #fetch: FetchLike | undefined;

  constructor(fetchFn?: FetchLike) {
    this.#fetch = fetchFn;
  }

  /**
   * Opens a sign-in. A client this server already registered keeps its registered address (a
   * server may only accept addresses on this machine); otherwise a new client is registered with
   * the Portal's callback.
   */
  async start(
    profile: string,
    name: string,
    serverUrl: string,
    store: McpTokenStore,
    portalRedirect: string,
    // A pre-registered OAuth client (servers without dynamic registration, e.g. Google), scopes and extra auth params.
    opts: { client?: OAuthClientInformationMixed; scope?: string; extraParams?: Record<string, string> } = {},
  ): Promise<McpSignInSnapshot> {
    this.#expire();
    if ([...this.#flows.values()].some((f) => f.profile === profile && f.name === name && f.status === "authorization_required")) {
      throw new Error(`A sign-in for ${name} is already open`);
    }
    const info = await discoverOAuthServerInfo(serverUrl, { fetchFn: this.#fetch });
    const metadata = info.authorizationServerMetadata;
    if (opts.client) store.saveClientInformation({ ...opts.client, redirect_uris: [portalRedirect] } as OAuthClientInformationMixed);
    let client = store.clientInformation();
    let redirectUri: string;
    const registered = client && "redirect_uris" in client ? (client.redirect_uris as string[]) : [];
    if (opts.client) {
      client = { ...opts.client, redirect_uris: [portalRedirect] } as OAuthClientInformationMixed;
      redirectUri = portalRedirect;
    } else if (client && registered.length > 0) {
      redirectUri = registered.includes(portalRedirect) ? portalRedirect : registered[0]!;
    } else {
      client = await registerClient(info.authorizationServerUrl, {
        metadata,
        clientMetadata: {
          client_name: "Nako",
          redirect_uris: [portalRedirect],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        fetchFn: this.#fetch,
      });
      store.saveClientInformation(client);
      redirectUri = portalRedirect;
    }
    const resource = info.resourceMetadata?.resource;
    const state = randomBytes(24).toString("base64url");
    const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
      metadata,
      clientInformation: client,
      redirectUrl: redirectUri,
      scope: opts.scope,
      state,
      resource,
    });
    for (const [k, v] of Object.entries(opts.extraParams ?? {})) authorizationUrl.searchParams.set(k, v);
    const flow: Flow = {
      id: randomBytes(18).toString("base64url"),
      profile,
      name,
      store,
      createdAt: Date.now(),
      status: "authorization_required",
      taken: false,
      error: null,
      authorizationUrl: authorizationUrl.toString(),
      state,
      verifier: codeVerifier,
      redirectUri,
      authorizationServerUrl: info.authorizationServerUrl,
      metadata,
      client,
      resource,
    };
    this.#flows.set(flow.id, flow);
    return this.#snapshot(flow);
  }

  poll(flowId: string): McpSignInSnapshot {
    const flow = this.#flows.get(flowId);
    if (!flow) throw new Error("That sign-in expired. Start it again");
    return this.#snapshot(flow);
  }

  cancel(flowId: string): void {
    const flow = this.#flows.get(flowId);
    if (flow?.status === "authorization_required") flow.status = "cancelled";
  }

  /** The browser came back. Only the open flow whose one-time state matches takes it. */
  async callback(
    name: string,
    params: { code?: string | null; state?: string | null; error?: string | null; iss?: string | null },
  ): Promise<{ outcome: McpCallbackOutcome; flow?: { profile: string; name: string } }> {
    this.#expire();
    const state = params.state ?? "";
    const flow = state ? [...this.#flows.values()].find((f) => f.name === name && sameSecret(f.state, state)) : undefined;
    if (!flow) return { outcome: "expired" };
    if (flow.taken || flow.status !== "authorization_required") return { outcome: "rejected" };
    flow.taken = true;
    const fail = (message: string) => {
      flow.status = "error";
      flow.error = message;
      return { outcome: "failed" as const };
    };
    if (params.error) return fail(`The server said no: ${params.error}`);
    if (!params.code) return fail("The server sent no sign-in code");
    if (params.iss && flow.metadata?.issuer && params.iss !== flow.metadata.issuer) return fail("The sign-in came back from a different server");
    try {
      const tokens = await exchangeAuthorization(flow.authorizationServerUrl, {
        metadata: flow.metadata,
        clientInformation: flow.client,
        authorizationCode: params.code,
        codeVerifier: flow.verifier,
        redirectUri: flow.redirectUri,
        resource: flow.resource,
        fetchFn: this.#fetch,
      });
      if (flow.metadata) flow.store.saveMetadata(flow.metadata);
      flow.store.saveTokens(tokens);
    } catch (err) {
      return fail(errorText(err));
    }
    flow.status = "approved";
    return { outcome: "ok", flow: { profile: flow.profile, name: flow.name } };
  }

  #snapshot(flow: Flow): McpSignInSnapshot {
    return {
      flow_id: flow.id,
      server_name: flow.name,
      status: flow.status,
      authorization_url: flow.status === "authorization_required" ? flow.authorizationUrl : null,
      error: flow.error,
      paste: isLoopback(flow.redirectUri),
    };
  }

  #expire(): void {
    const cutoff = Date.now() - SIGNIN_TTL_MS;
    for (const [id, flow] of this.#flows) if (flow.createdAt < cutoff) this.#flows.delete(id);
  }
}
