import { join } from "node:path";
import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { McpTokenStore, type StoredTokens } from "../../../../agent/src/mcp/oauth.ts";
import { HttpStatusError, type FetchLike } from "./http.ts";

export const DEFAULT_ERP_API_URL = "https://fms-api.fragile.co";
export const DEFAULT_ERP_SESSION_COOKIE = "fragile-fms-session";
export const DEFAULT_ERP_SERVER_NAME = "whim-erp";

export type ErpContextDoc = {
  id: string;
  title?: string;
  body?: string;
  revision?: number | string;
  updatedAt?: string;
  owner?: { id?: string; name?: string } | null;
  updatedBy?: { id?: string; name?: string } | null;
};

export type ErpContextListPage = {
  data: ErpContextDoc[];
  pageInfo: {
    total?: number;
    page?: number;
    limit?: number;
    hasNextPage?: boolean;
    hasPreviousPage?: boolean;
  };
};

export interface ErpContextBackend {
  listDocs(options?: { search?: string; page?: number; limit?: number }): Promise<ErpContextListPage>;
  getDoc(erpId: string): Promise<ErpContextDoc>;
}

export function unwrapFmsItem(payload: unknown): ErpContextDoc {
  if (payload && typeof payload === "object" && "data" in payload) {
    const data = (payload as { data?: unknown }).data;
    if (data && typeof data === "object" && !Array.isArray(data)) return data as ErpContextDoc;
  }
  return (payload ?? {}) as ErpContextDoc;
}

export function unwrapFmsList(payload: unknown): ErpContextListPage {
  if (payload && typeof payload === "object" && "data" in payload) {
    const obj = payload as { data?: unknown; pageInfo?: ErpContextListPage["pageInfo"] };
    if (Array.isArray(obj.data)) {
      return { data: obj.data as ErpContextDoc[], pageInfo: obj.pageInfo ?? {} };
    }
  }
  if (Array.isArray(payload)) return { data: payload as ErpContextDoc[], pageInfo: {} };
  return { data: [], pageInfo: {} };
}

function defaultCookieNameForUrl(baseUrl: string): string {
  return baseUrl.includes("fms-api-staging.fragile.co") ? "fragile-fms-session-staging" : DEFAULT_ERP_SESSION_COOKIE;
}

/** Extract a non-empty rotated session cookie value + optional max-age seconds from Set-Cookie headers. */
function extractRotatedSessionCookie(
  headers: Headers,
  cookieName: string,
): { token: string; maxAgeSeconds?: number } | null {
  const cookies: string[] =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];
  const prefix = `${cookieName}=`;
  for (const raw of cookies) {
    const parts = raw.split(";").map((p) => p.trim());
    const first = parts[0] ?? "";
    if (!first.startsWith(prefix)) continue;
    const value = first.slice(prefix.length).trim();
    if (!value) continue;
    let maxAgeSeconds: number | undefined;
    for (const attr of parts.slice(1)) {
      const lower = attr.toLowerCase();
      if (lower.startsWith("max-age=")) {
        const parsed = Number(attr.slice("max-age=".length).trim());
        if (Number.isFinite(parsed)) {
          if (parsed <= 0) return null;
          maxAgeSeconds = parsed;
        }
      }
    }
    return { token: value, maxAgeSeconds };
  }
  return null;
}

export class RealErpContextBackend implements ErpContextBackend {
  readonly baseUrl: string;
  readonly sessionCookieName: string;
  #token: string;
  readonly #tokenStore: McpTokenStore | null;
  readonly #fetch: FetchLike;
  readonly #now: () => number;

  constructor(options: {
    baseUrl: string;
    token: string;
    tokenStore?: McpTokenStore | null;
    sessionCookieName?: string;
    fetch?: FetchLike;
    now?: () => number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    this.#tokenStore = options.tokenStore ?? null;
    this.sessionCookieName = options.sessionCookieName?.trim() || defaultCookieNameForUrl(this.baseUrl);
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => Date.now());
  }

  get token(): string {
    return this.#token;
  }

  /** Refreshes the stored ERP OAuth token when due (or when forced after a 401). */
  async refreshToken(force = false): Promise<boolean> {
    if (!this.#tokenStore) return false;
    const current = this.#tokenStore.tokens();
    if (!current?.refresh_token) return false;
    const zeroExpiry = current.expires_at === undefined && current.expires_in === 0;
    if (!force && !this.#tokenStore.expiresSoon(this.#now()) && !zeroExpiry) return false;

    const metadata = this.#tokenStore.metadata();
    const clientInformation = this.#tokenStore.clientInformation();
    if (!metadata || !clientInformation) return false;

    try {
      const refreshed = await refreshAuthorization(metadata.issuer, {
        metadata,
        clientInformation,
        refreshToken: current.refresh_token,
        fetchFn: this.#fetch,
      });
      if (!refreshed.access_token) return false;
      const saved = this.#tokenStore.saveTokens(refreshed, this.#now());
      this.#token = saved.access_token;
      return true;
    } catch {
      return false;
    }
  }

  #persistRotatedCookie(headers: Headers): void {
    if (!this.#tokenStore) return;
    const rotated = extractRotatedSessionCookie(headers, this.sessionCookieName);
    if (!rotated || rotated.token === this.#token) return;
    this.#token = rotated.token;
    const current = this.#tokenStore.tokens();
    const next: StoredTokens = {
      ...(current ?? { token_type: "Bearer" }),
      access_token: rotated.token,
      // The rotated ERP session token is also the refresh token.
      refresh_token: rotated.token,
      ...(rotated.maxAgeSeconds ? { expires_in: rotated.maxAgeSeconds } : {}),
    };
    this.#tokenStore.saveTokens(next, this.#now());
  }

  async #request<T>(path: string, retried = false): Promise<T> {
    if (!retried) {
      await this.refreshToken(false);
    }
    const url = `${this.baseUrl}${path}`;
    const res = await this.#fetch(url, {
      method: "GET",
      redirect: "error",
      headers: {
        ...(this.#token ? { Cookie: `${this.sessionCookieName}=${this.#token}` } : {}),
        Accept: "application/json",
      },
    });
    if (res.status === 401 && !retried) {
      const refreshed = await this.refreshToken(true);
      if (refreshed) return this.#request<T>(path, true);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpStatusError(`ERP context API error ${res.status} for ${path}`, {
        status: res.status,
      });
    }
    this.#persistRotatedCookie(res.headers);
    return (await res.json()) as T;
  }

  async listDocs(options: { search?: string; page?: number; limit?: number } = {}): Promise<ErpContextListPage> {
    const params = new URLSearchParams({
      search: options.search ?? "",
      page: String(options.page ?? 1),
      limit: String(options.limit ?? 100),
    });
    return unwrapFmsList(await this.#request<unknown>(`/erp-context?${params.toString()}`));
  }

  async getDoc(erpId: string): Promise<ErpContextDoc> {
    return unwrapFmsItem(await this.#request<unknown>(`/erp-context/${encodeURIComponent(erpId)}`));
  }
}

export function erpBaseUrl(rootHome: string, env: Record<string, string | undefined>, serverName: string): string {
  const store = new McpTokenStore(join(rootHome, "mcp-tokens"), serverName);
  const issuer = store.metadata()?.issuer;
  return env.NAKO_ERP_API_URL?.trim() || (typeof issuer === "string" && issuer.trim()) || DEFAULT_ERP_API_URL;
}

export function buildErpBackend(
  rootHome: string,
  options: {
    env?: Record<string, string | undefined>;
    serverName?: string;
    apiUrl?: string;
    application?: FetchLike;
    fetch?: FetchLike;
    now?: () => number;
  } = {},
): { backend: RealErpContextBackend | null; reason: string } {
  const env = options.env ?? process.env;
  const serverName = options.serverName || DEFAULT_ERP_SERVER_NAME;
  const tokenStore = new McpTokenStore(join(rootHome, "mcp-tokens"), serverName);
  const baseUrl = options.apiUrl || erpBaseUrl(rootHome, env, serverName);
  if (options.application) {
    return { backend: new RealErpContextBackend({ baseUrl, token: "", fetch: options.application }), reason: "" };
  }
  const sessionCookieName = env.FMS_SESSION_COOKIE_NAME?.trim() || defaultCookieNameForUrl(baseUrl);

  const envToken = env.NAKO_ERP_TOKEN?.trim();
  if (envToken) {
    return {
      backend: new RealErpContextBackend({
        baseUrl,
        token: envToken,
        sessionCookieName,
        fetch: options.fetch,
        now: options.now,
      }),
      reason: "",
    };
  }

  const tokens = tokenStore.tokens();
  if (!tokens) {
    return {
      backend: null,
      reason: `ERP OAuth token not found at ${tokenStore.tokensPath} (sign in to ${serverName} MCP or set NAKO_ERP_TOKEN)`,
    };
  }
  const access = (tokens.access_token ?? "").trim();
  if (!access) {
    return { backend: null, reason: `ERP OAuth token file ${tokenStore.tokensPath} has no access_token` };
  }

  return {
    backend: new RealErpContextBackend({
      baseUrl,
      token: access,
      tokenStore,
      sessionCookieName,
      fetch: options.fetch,
      now: options.now,
    }),
    reason: "",
  };
}
