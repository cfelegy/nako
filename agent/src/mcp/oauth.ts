import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refreshAuthorization, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Tokens as stored on disk: the OAuth response plus an absolute expiry (epoch seconds). */
export type StoredTokens = OAuthTokens & { expires_at?: number };

const REFRESH_SKEW_S = 60;

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * The files for one server under `<rootHome>/mcp-tokens/`:
 * `<name>.json` tokens, `<name>.client.json` registered client, `<name>.meta.json` auth-server metadata.
 */
export class McpTokenStore {
  readonly dir: string;
  readonly name: string;

  constructor(dir: string, name: string) {
    this.dir = dir;
    this.name = name;
  }

  get tokensPath(): string {
    return join(this.dir, `${this.name}.json`);
  }

  get clientPath(): string {
    return join(this.dir, `${this.name}.client.json`);
  }

  get metaPath(): string {
    return join(this.dir, `${this.name}.meta.json`);
  }

  tokens(): StoredTokens | null {
    return readJson<StoredTokens>(this.tokensPath);
  }

  saveTokens(tokens: OAuthTokens, now = Date.now()): StoredTokens {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const previous = this.tokens();
    const stored: StoredTokens = {
      ...tokens,
      // Servers often omit the refresh token on refresh; keep the one we had.
      ...(tokens.refresh_token || !previous?.refresh_token ? {} : { refresh_token: previous.refresh_token }),
      ...(tokens.expires_in ? { expires_at: now / 1000 + tokens.expires_in } : {}),
    };
    writeJson(this.tokensPath, stored);
    return stored;
  }

  clientInformation(): OAuthClientInformationMixed | null {
    return readJson<OAuthClientInformationMixed>(this.clientPath);
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeJson(this.clientPath, info);
  }

  metadata(): AuthorizationServerMetadata | null {
    return readJson<AuthorizationServerMetadata>(this.metaPath);
  }

  saveMetadata(metadata: AuthorizationServerMetadata): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeJson(this.metaPath, metadata);
  }

  hasTokens(): boolean {
    return this.tokens()?.access_token !== undefined;
  }

  expiresSoon(now = Date.now()): boolean {
    const exp = this.tokens()?.expires_at;
    return exp !== undefined && exp - REFRESH_SKEW_S <= now / 1000;
  }

  clear(): void {
    rmSync(this.tokensPath, { force: true });
  }
}

const inflight = new Map<string, Promise<StoredTokens | null>>();

/**
 * Refreshes the stored access token when it is expired or about to expire, using the saved
 * refresh token, client registration and token endpoint. Returns the tokens to use (or null).
 */
export async function refreshIfNeeded(store: McpTokenStore, fetchFn?: FetchLike): Promise<StoredTokens | null> {
  const current = store.tokens();
  if (!current?.access_token || !store.expiresSoon()) return current;
  if (!current.refresh_token) return current;
  const key = store.tokensPath;
  const existing = inflight.get(key);
  if (existing) return existing;
  const job = (async () => {
    const metadata = store.metadata();
    const clientInformation = store.clientInformation();
    if (!metadata || !clientInformation) throw new Error(`Cannot refresh ${store.name}: missing ${metadata ? "client" : "metadata"} file`);
    const tokens = await refreshAuthorization(metadata.issuer, {
      metadata,
      clientInformation,
      refreshToken: current.refresh_token!,
      fetchFn,
    });
    return store.saveTokens(tokens);
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/**
 * OAuth provider for the MCP SDK backed by the token files. Interactive authorization is not
 * done here: when the server needs a fresh login, the URL is recorded for the Portal to show.
 */
export class FileOAuthProvider implements OAuthClientProvider {
  readonly store: McpTokenStore;
  readonly #redirectUrl: string;
  pendingAuthorizationUrl: URL | null = null;
  #verifier = "";

  constructor(store: McpTokenStore, redirectUrl = "http://127.0.0.1:8765/mcp/oauth/callback") {
    this.store = store;
    this.#redirectUrl = redirectUrl;
  }

  get redirectUrl(): string {
    return this.#redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Nako",
      redirect_uris: [this.#redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.store.clientInformation() ?? undefined;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.store.saveClientInformation(info);
  }

  tokens(): OAuthTokens | undefined {
    return this.store.tokens() ?? undefined;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.store.saveTokens(tokens);
  }

  redirectToAuthorization(url: URL): void {
    this.pendingAuthorizationUrl = url;
  }

  saveCodeVerifier(verifier: string): void {
    this.#verifier = verifier;
  }

  codeVerifier(): string {
    return this.#verifier;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "all" || scope === "tokens") this.store.clear();
    if (scope === "all" || scope === "verifier") this.#verifier = "";
  }
}
