import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError } from "../errors.ts";
import { type AuthJson, decodeJwtPayload, writePrivateJson } from "./auth.ts";
import { memberCliBusy } from "./member-cli.ts";

export type AccountProvider = "openai-codex" | "claude-subscription";
type Fields = Record<string, unknown>;
type Account = { id: string; email: string; plan: string; label: string; signed_in: boolean };
export type LoginResult = Pick<Account, "email" | "plan" | "label"> & { outcome: "added" | "refreshed" };

function object(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function read(path: string): Fields {
  if (!existsSync(path)) return {};
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return object(data);
  } catch {
    throw new Error("Could not read the provider credential file");
  }
}

function codexInfo(row: Fields) {
  const token = string(row.access_token);
  const claims = decodeJwtPayload(token) ?? {};
  const auth = object(claims["https://api.openai.com/auth"]);
  const email = string(object(claims["https://api.openai.com/profile"]).email) || string(claims.email);
  const principal = string(auth.chatgpt_user_id) || string(claims.sub) || email.toLowerCase();
  const org = string(auth.chatgpt_account_id) || string(row.account_id);
  const identity = principal || org ? JSON.stringify([principal, org]) : token;
  const id = string(row.id) || "primary";
  const label = email || string(row.label) || "ChatGPT";
  return { identity, account: { id, label, email, plan: string(auth.chatgpt_plan_type), signed_in: Boolean(token) } };
}

function codexRows(auth: AuthJson): Fields[] {
  const rows = [...(auth.credential_pool?.["openai-codex"] ?? [])];
  const primary = auth.providers?.["openai-codex"]?.tokens;
  if (primary?.access_token && !rows.some(row => codexInfo(row).identity === codexInfo(primary).identity)) {
    rows.unshift({ ...primary, id: "primary", source: "device_code" });
  }
  return rows;
}

export function claudeInfo(dir: string, id: string) {
  const info = object(read(join(dir, ".claude.json")).oauthAccount);
  const oauth = object(read(join(dir, ".credentials.json")).claudeAiOauth);
  const email = string(info.emailAddress);
  const principal = string(info.accountUuid) || email.toLowerCase();
  const identity = principal ? JSON.stringify([principal, string(info.organizationUuid)]) : "";
  return { identity, organizationId: string(info.organizationUuid), account: { id, label: email || "Claude", email,
    plan: string(info.planDisplayName) || string(oauth.subscriptionType), signed_in: Boolean(string(oauth.accessToken)) } };
}

function claudeAccounts(home: string) {
  const root = join(home, "claude-logins");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => claudeInfo(join(root, entry.name), entry.name));
}

export function isAccountProvider(id: string): id is AccountProvider {
  return id === "claude-subscription" || id === "openai-codex";
}

export function accountSettings(home: string, provider: string) {
  if (provider === "openai-codex") {
    return { login: "code" as const, accounts: codexRows(read(join(home, "auth.json"))).map(row => codexInfo(row).account) };
  }
  if (provider === "claude-subscription") {
    return { login: "paste" as const, accounts: claudeAccounts(home).map(row => row.account) };
  }
  return {};
}

export function removeMemberAccount(home: string, slug: string, id: string): void {
  if (slug === "claude-subscription") {
    // Use a real directory entry, never a path from the request (or a symlink).
    const root = join(home, "claude-logins");
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Account not found");
    const entry = claudeAccounts(home).find(row => row.account.id === id);
    if (!entry) throw new Error("Account not found");
    const directory = join(root, entry.account.id);
    if (memberCliBusy(directory)) throw new BadRequestError("Claude is using this login. Try again when it finishes.");
    rmSync(directory, { recursive: true });
    return;
  }
  if (slug !== "openai-codex") throw new Error("Unsupported provider");
  const path = join(home, "auth.json");
  const auth: AuthJson = read(path);
  const rows = codexRows(auth);
  const removed = rows.find(row => codexInfo(row).account.id === id);
  if (!removed) throw new Error("Account not found");
  const active = auth.providers?.[slug]?.tokens;
  const remaining = rows.filter(row => row !== removed);
  if (active && auth.providers && codexInfo(active).identity === codexInfo(removed).identity) {
    const next = remaining.find(row => string(row.access_token));
    if (next) auth.providers[slug] = { tokens: next };
    else delete auth.providers[slug];
  }
  auth.credential_pool = { ...auth.credential_pool, [slug]: remaining };
  writePrivateJson(path, auth);
}

export function saveLogin(home: string, provider: AccountProvider, directory: string): LoginResult {
  if (provider === "claude-subscription") {
    const fresh = claudeInfo(directory, "");
    if (!fresh.account.signed_in || !fresh.identity) throw new Error("Claude did not return a signed-in account");
    const existing = claudeAccounts(home).find(row => row.identity === fresh.identity);
    const root = join(home, "claude-logins");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existing) {
      const target = join(root, existing.account.id);
      writePrivateJson(join(target, ".credentials.json"), read(join(directory, ".credentials.json")));
    } else {
      renameSync(directory, join(root, randomUUID()));
    }
    const { label, email, plan } = fresh.account;
    return { outcome: existing ? "refreshed" : "added", label, email, plan };
  }
  const tokens = object(read(join(directory, "auth.json")).tokens);
  if (!string(tokens.access_token) || !string(tokens.refresh_token)) throw new Error("OpenAI did not return a renewable login");
  const path = join(home, "auth.json");
  const auth: AuthJson = read(path);
  const rows = codexRows(auth);
  const fresh = codexInfo(tokens);
  const existing = rows.find(row => codexInfo(row).identity === fresh.identity);
  const lastRefresh = new Date().toISOString();
  const updated = { ...tokens, last_refresh: lastRefresh, last_status: null, label: fresh.account.label };
  if (existing) Object.assign(existing, updated);
  else rows.push({ ...updated, id: randomUUID(), source: "manual_device_code", auth_type: "oauth" });
  auth.credential_pool ??= {};
  auth.credential_pool["openai-codex"] = rows;
  auth.providers ??= {};
  auth.providers["openai-codex"] = { ...auth.providers["openai-codex"], tokens, last_refresh: lastRefresh, auth_mode: "chatgpt" };
  writePrivateJson(path, auth);
  const { label, email, plan } = fresh.account;
  return { outcome: existing ? "refreshed" : "added", label, email, plan };
}
