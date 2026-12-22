import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export const ERP_ORIGIN = "https://fms-api.fragile.co";
const MCP = `${ERP_ORIGIN}/erp-gpt/mcp`;
const token = z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/);
const positive = z.int().positive();
const client = z.string().trim().min(1).max(4096);
const application = z.object({ clientId: client, clientSecret: client });
export const GoogleProduct = z.enum(["drive", "gmail", "calendar"]);
export type GoogleProduct = z.infer<typeof GoogleProduct>;
const GoogleConsent = z.object({ products: GoogleProduct.array().min(1), disclosure: z.literal(2).optional() });
export type GoogleConsent = z.infer<typeof GoogleConsent>;
export const WorkLogin = z.object({
  label: z.string().min(1), id: z.string().min(1), clientId: client.optional(),
  access: token, expires: positive.nullable(), refresh: token.optional(), application: application.optional(),
  google: GoogleConsent.extend({ domain: z.string() }).optional(),
});
export type WorkLogin = z.infer<typeof WorkLogin>;

// Never pass upstream bodies, request parameters or parsing errors through to the caller.
export class LoginRefused extends Error {}

async function send(url: string, init: RequestInit) {
  const options: BunFetchRequestInit = {
    ...init, headers: { Accept: "application/json", "User-Agent": "Nako", ...init.headers },
    proxy: false, verbose: false, redirect: "error", signal: AbortSignal.timeout(12_000),
  };
  const response = await fetch(url, options);
  if ([400, 401].includes(response.status)) throw new LoginRefused();
  if (!response.ok) throw new Error("Service unavailable");
  return response;
}

export async function request(url: string, init: RequestInit): Promise<unknown> {
  return (await send(url, init)).json();
}

function post(url: string, data: unknown) {
  return request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

export async function githubLogin(access: string): Promise<WorkLogin> {
  if (access.length > 255 || !/^(?:github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)$/.test(access)) throw new LoginRefused();
  const reply = await send("https://api.github.com/user", { headers: { Authorization: `Bearer ${access}` } });
  const { id, login } = z.object({ id: positive, login: z.string().min(1) }).parse(await reply.json());
  const expiration = reply.headers.get("github-authentication-token-expiration");
  const expires = expiration ? Date.parse(expiration) : null;
  if (expires !== null && !Number.isFinite(expires)) throw new LoginRefused();
  return { id: String(id), label: `@${login}`, access, expires };
}

export async function registerErp(redirect: string) {
  const reply = await post(`${MCP}/oauth/register`, {
    client_name: "Nako", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], token_endpoint_auth_method: "none",
  });
  return z.object({ client_id: client }).parse(reply).client_id;
}

export function authorization(clientId: string, redirect: string, state: string) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(`${MCP}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirect, state, resource: MCP,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return { url: url.href, verifier };
}

async function identity(access: string, expires: number, personal = false) {
  // The ERP accepts a personal bearer on MCP only. Its passive session route doesn't rotate the token.
  const reply = await request(`${ERP_ORIGIN}/auth/session`, { headers: { Cookie: `fragile-fms-session=${access}` } });
  const user = z.object({ id: z.string().min(1), userName: z.string().min(1) });
  const auth = z.object({ refreshAvailableAt: z.iso.datetime().nullable(), expiresAt: z.iso.datetime().nullable() });
  const session = z.object({ application: z.object({ user }), auth: auth.optional() }).parse(reply);
  const { id, userName } = session.application.user;
  // OAuth rounds the refresh interval down to seconds. Asking too early returns
  // the same token, so use the issuer's precise rotation time when available.
  if (personal && session.auth?.refreshAvailableAt) {
    const refresh = Date.parse(session.auth.refreshAvailableAt);
    if (refresh > Date.now() && session.auth.expiresAt && refresh < Date.parse(session.auth.expiresAt)) expires = refresh;
  }
  return { id, label: userName, expires };
}

export async function applicationLogin(credentials: z.infer<typeof application>): Promise<WorkLogin> {
  const app = application.parse(credentials);
  const now = Date.now();
  const reply = await post(`${ERP_ORIGIN}/auth/token/application`, app);
  const { data } = z.object({ data: z.object({ token, sessionTtlSeconds: positive }) }).parse(reply);
  const user = await identity(data.token, now + data.sessionTtlSeconds * 1000);
  return { ...user, application: app, clientId: app.clientId, access: data.token };
}

export async function oauthLogin(clientId: string,
  grant: { code: string; redirect_uri: string; code_verifier: string } | { refresh_token: string },
): Promise<WorkLogin> {
  const body = new URLSearchParams({ ...grant, client_id: clientId, resource: MCP,
    grant_type: "code" in grant ? "authorization_code" : "refresh_token" });
  const now = Date.now();
  const reply = await request(`${MCP}/oauth/token`, { method: "POST", body });
  if (z.object({ error: z.string() }).safeParse(reply).success) throw new LoginRefused();
  const tokens = z.object({
    access_token: token, token_type: z.string().regex(/^bearer$/i),
    expires_in: positive, refresh_token: token.optional(),
  }).parse(reply);
  const user = await identity(tokens.access_token, now + tokens.expires_in * 1000, true);
  return { ...user, clientId, access: tokens.access_token, refresh: tokens.refresh_token };
}
