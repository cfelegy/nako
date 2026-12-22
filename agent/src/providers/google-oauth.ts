import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { ConfigStore } from "../db/config.ts";
import type { SessionStore } from "../db/sessions.ts";
import { SecretsVault } from "../vault/vault.ts";
import { type GoogleConsent, type GoogleProduct, LoginRefused, request, WorkLogin } from "./work-oauth.ts";

export const GOOGLE_SCOPES = {
  drive: "https://www.googleapis.com/auth/drive.readonly",
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
  calendar: "https://www.googleapis.com/auth/calendar.events.readonly",
};
const scopes = GOOGLE_SCOPES;
const domain = z.string().trim().toLowerCase().regex(/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/);
export const googleSettings = z.object({
  client: z.string().min(1).nullable().default(null).meta({ label: "Web OAuth client JSON", kind: "secret" }),
  workspace_domains: domain.array().default([]).meta({ label: "Workspace domains", kind: "list" }),
});

export function googleClient(settings: z.output<typeof googleSettings>, secret: string | null) {
  try {
    if (!secret || !settings.workspace_domains.length) throw new LoginRefused();
    const { web } = z.object({ web: z.object({
      client_id: z.string().min(1), client_secret: z.string().min(1), redirect_uris: z.string().array().min(1),
    }) }).parse(JSON.parse(secret));
    return { ...web, domains: settings.workspace_domains };
  } catch { throw new LoginRefused(); }
}

type Client = ReturnType<typeof googleClient>;
export async function configuredGoogle(root: string, store: Pick<SessionStore, "getKv" | "setKv">, callback?: string) {
  const module = (await new ConfigStore(store).get()).modules?.google;
  if (!module?.enabled) throw new LoginRefused();
  const settings = googleSettings.parse(module.settings);
  const vault = new SecretsVault(root);
  try {
    const client = googleClient(settings, settings.client && vault.get(settings.client));
    if (callback && !client.redirect_uris.includes(callback)) throw new LoginRefused();
    return client;
  } finally { vault.close(); }
}

export function googleAuthorization(client: Client, redirect: string, state: string, products: GoogleProduct[]) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: redirect, state,
    access_type: "offline", prompt: "consent", hd: client.domains.length === 1 ? client.domains[0]! : "*",
    scope: ["openid", "email", ...products.map(p => scopes[p])].join(" "),
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return { url: url.href, verifier };
}

const grant = z.object({
  token_type: z.literal("Bearer"), access_token: WorkLogin.shape.access, expires_in: z.int().positive(),
  refresh_token: WorkLogin.shape.refresh, scope: z.string(),
});
const identity = z.object({ sub: z.string().min(1), email: z.email(), email_verified: z.literal(true), hd: domain });

export async function googleLogin(client: Client, { products, disclosure }: GoogleConsent, exchange:
  { code: string; redirect_uri: string; code_verifier: string } | { refresh_token: string },
): Promise<WorkLogin> {
  const refresh = "refresh_token" in exchange;
  const body = new URLSearchParams({ ...exchange, client_id: client.client_id, client_secret: client.client_secret,
    grant_type: refresh ? "refresh_token" : "authorization_code" });
  const now = Date.now();
  const token = grant.safeParse(await request("https://oauth2.googleapis.com/token", { method: "POST", body }));
  if (!token.success) throw new LoginRefused();
  const { access_token: access, expires_in, scope, refresh_token } = token.data;
  const offline = refresh_token ?? (refresh ? exchange.refresh_token : undefined);
  // Never carry over other product grants or accept partial consent.
  const granted = new Set(scope.trim().split(/\s+/));
  granted.delete("openid");
  granted.delete("email");
  granted.delete("https://www.googleapis.com/auth/userinfo.email");
  if (!offline || granted.size !== products.length || products.some(p => !granted.has(scopes[p]))) throw new LoginRefused();
  // Ask Google directly with the issued token. Neither the hd hint nor an email suffix proves membership.
  const user = identity.safeParse(await request("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${access}` },
  }));
  if (!user.success || !client.domains.includes(user.data.hd)) throw new LoginRefused();
  return {
    id: user.data.sub, label: user.data.email, clientId: client.client_id,
    google: { domain: user.data.hd, products, disclosure },
    access, refresh: offline, expires: now + expires_in * 1000,
  };
}
