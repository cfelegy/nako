/** Settings > Secrets, Modules and MCP servers routes shared with Rune. */
import { z } from "zod";
import { LoginFinish, LoginOptions } from "./identity.ts";
import { Acknowledged } from "../contracts.ts";

const text = z.string();
const id = text.min(1);
const flag = z.boolean();
const time = z.number();

export const SecretInfo = z.object({ name: text, note: text, origin: text, created_at: time, updated_at: time });
export const SecretValue = z.object({ name: text, value: text });
export const SecretWrite = z.object({ value: text, note: text.nullish() });
export const SecretRemoval = z.object({ removed: flag });
export const AgentPasskeyInfo = z.object({
  name: id,
  rp_id: id,
  origin: id,
  account: text.nullable(),
  label: id,
  sign_count: z.int(),
  is_resident: flag,
  credential_digest: id.optional(),
  created_at: time,
  last_used_at: time.nullable(),
  note: text,
});
export const AgentPasskeyWrite = z.object({
  name: id.optional(),
  rp_id: id,
  origin: id,
  account: text.nullish(),
  label: text.optional(),
  credential_id: id,
  private_key: id,
  user_handle: text.nullish(),
  is_resident_credential: flag.optional(),
  sign_count: z.int().optional(),
  backup_eligibility: flag.optional(),
  backup_state: flag.optional(),
  user_name: text.optional(),
  user_display_name: text.optional(),
});
export const AgentPasskeyAssert = z.object({
  name: id,
  origin: id,
  rp_id: id.optional(),
  challenge: id,
  cross_origin: flag.optional(),
  allow_credentials: text.array().optional(),
});
export const MasterPasswordStatus = z.object({ configured: flag });
export const MasterPasswordWrite = z.object({ current: text.optional(), password: id });
export const PasskeyVerificationAction = z.enum(["save", "assert"]);
export const VaultScope = z.object({ action: PasskeyVerificationAction, origin: id, rp_id: id, challenge: id });
export const VaultUnlock = z.object({ password: id, scope: VaultScope.optional() });
export const VaultSession = z.object({ token: id });
export const VaultPasskeySave = z.object({ passkey: AgentPasskeyWrite, challenge: id });
export const PasskeyVerificationScope = z.object({
  action: PasskeyVerificationAction, origin: id, rp_id: id, challenge: id, target: id,
});
export const VerifiedPasskeyWrite = z.object({ proof: LoginFinish, challenge: id, passkey: AgentPasskeyWrite });
export const VerifiedPasskeyAssert = z.object({ proof: LoginFinish, assertion: AgentPasskeyAssert });
export const AgentPasskeyAssertion = z.object({
  passkey: AgentPasskeyInfo,
  credential_id: id,
  client_data_json: id,
  authenticator_data: id,
  signature: id,
  user_handle: text.nullable(),
  authenticator_attachment: id,
});
export const VaultTotpCode = z.object({
  code: id,
  remaining_ms: z.int(),
  period_ms: z.int(),
});
export const VaultLoginInfo = z.object({
  id,
  label: id,
  username: text.nullable(),
  uris: text.array(),
  folder: text.nullable(),
  has_password: flag,
  has_totp: flag,
  has_notes: flag,
  created_at: time,
  updated_at: time,
});
export const NakopassSite = z.object({ url: id });
export const NakopassLogin = z.object({ id, label: id, username: text.nullable(), has_password: flag, has_totp: flag });
export const NakopassSuggestions = z.object({ logins: NakopassLogin.array(), passkeys: AgentPasskeyInfo.array() });
export const NakopassField = z.enum(["username", "password", "totp"]);
export const NakopassFill = z.object({ url: id, id, field: NakopassField });
export const NakopassFillValue = z.object({ value: id });
export const VaultLoginWrite = z.object({
  id: id.optional(),
  label: text.optional(),
  username: text.nullish(),
  password: text.nullish(),
  totp_secret: text.nullish(),
  uris: text.array().optional(),
  folder: text.nullish(),
  notes: text.nullish(),
});
export const VaultLoginSecret = z.object({
  id,
  username: text.nullable(),
  password: text.nullable(),
  notes: text.nullable(),
  has_totp: flag,
  totp: VaultTotpCode.nullable(),
});
export const BitwardenImportWrite = z.object({
  json: id,
});
export const BitwardenImportResult = z.object({
  logins_imported: z.int(),
  logins_updated: z.int(),
  passkeys_imported: z.int(),
  passkeys_updated: z.int(),
  skipped_other: z.int(),
});

export const ModuleFieldKind = z.enum(["text", "longtext", "number", "switch", "list", "secret", "preset"]);
export const ModuleDestination = z.object({ target: text, label: text });
export const ModuleAccount = z.object({ id, label: text });
export const ModuleAccountLookup = z.object({ id });
export const ModuleChoice = z.object({ id, label: text });
export const ModuleField = z.object({ key: text, label: text, kind: ModuleFieldKind, setup_prompt: text.optional(), destinations: ModuleDestination.array().optional(), accounts: ModuleAccount.array().optional(), choices: ModuleChoice.array().optional() });
/** A module setting's value: text, longtext, secret and preset are text, switch a flag, list a list of text. */
export const ModuleValue = z.union([text, z.number(), flag, text.array()]);
/** `settings` holds null for a setting with no saved value and no default. */
export const ModuleInfo = z.object({
  name: text, title: text, enabled: flag, error: text.nullable(), fields: ModuleField.array(),
  settings: z.record(text, ModuleValue.nullable()),
});
export const ModuleChange = z.object({ enabled: flag.optional(), settings: z.record(text, ModuleValue).optional() });

export const McpAuth = z.enum(["none", "header", "oauth"]);
export const McpStatus = z.enum(["connected", "connecting", "failed", "disabled", "lazy", "configured", "installing"]);
export const McpServer = z.object({
  name: text, url: text, command: text, args: text.array(), env: text.array(), auth: McpAuth, enabled: flag, plugin: text,
  status: McpStatus, error: text, signed_in: flag, picked: flag, codex: text, installing: flag,
});
export const McpList = z.object({ servers: McpServer.array(), codex: flag });
export const McpCatalogEnv = z.object({ name: text, prompt: text, required: flag, secret: flag, saved: flag });
export const McpCatalogEntry = z.object({
  name: text, description: text, transport: text, url: text, command: text, args: text.array(), auth: text,
  env: McpCatalogEnv.array(), source: text, post_install: text, installed: flag,
});
export const McpInstall = z.object({ env: z.record(text, text).optional() });
export const McpAuthOptions = z.object({ type: text });
export const McpAuthInput = z.union([text, McpAuthOptions]);
/** `token` becomes a bearer Authorization header; `auth` is the server config's auth mode, like "oauth". */
export const McpServerSpec = z.object({
  name: id, url: text.optional(), command: text.optional(), args: text.array().optional(), env: z.record(text, text).optional(),
  auth: McpAuthInput.optional(), token: text.optional(),
});
export const McpServerName = z.object({ name: text });
export const McpEnabled = z.object({ enabled: flag });
export const McpToolSelection = z.object({ tools: text.array(), on: text.array() });
export const McpTool = z.object({ name: text, description: text, on: flag });
export const McpTestResult = z.object({ ok: flag, error: text, tools: McpTool.array() });
export const McpSigninStatus = z.enum(["authorization_required", "approved", "error", "cancelled"]);
/** `paste`: the server redirects to this machine, so the Portal takes the pasted-back link instead. */
export const McpSignin = z.object({
  flow_id: text, server_name: text, status: McpSigninStatus, authorization_url: text.nullable(), error: text.nullable(), paste: flag,
});
export const McpOauthCallbackQuery = z.object({ code: text.optional(), state: text.optional(), error: text.optional(), iss: text.optional() });

export const endpoints = {
  "GET /api/secrets": { name: "list_secrets", response: SecretInfo.array() },
  "GET /api/secrets/{name}": { name: "get_secret", response: SecretValue },
  "POST /api/secrets/{name}": { name: "set_secret", body: SecretWrite, response: Acknowledged },
  "POST /api/secrets/{name}/create": { name: "create_secret", body: SecretWrite, response: Acknowledged },
  "POST /api/secrets/{name}/remove": { name: "remove_secret", response: SecretRemoval },
  "GET /api/nakopass/password": { name: "master_password_status", response: MasterPasswordStatus },
  "POST /api/nakopass/password": { name: "set_master_password", body: MasterPasswordWrite, response: Acknowledged },
  "POST /api/nakopass/unlock": { name: "unlock_vault", body: VaultUnlock, response: VaultSession },
  "POST /api/nakopass/lock": { name: "lock_vault", response: Acknowledged },
  "POST /api/nakopass/save": { name: "vault_save_passkey", body: VaultPasskeySave, response: AgentPasskeyInfo },
  "POST /api/nakopass/assert": { name: "vault_assert_passkey", body: AgentPasskeyAssert, response: AgentPasskeyAssertion },
  "POST /api/nakopass/suggestions": { name: "vault_site_suggestions", body: NakopassSite, response: NakopassSuggestions },
  "POST /api/nakopass/fill": { name: "vault_fill_login", body: NakopassFill, response: NakopassFillValue },
  "GET /api/agent-passkeys": { name: "list_agent_passkeys", response: AgentPasskeyInfo.array() },
  "POST /api/agent-passkeys": { name: "save_agent_passkey", body: AgentPasskeyWrite, response: AgentPasskeyInfo },
  "POST /api/agent-passkeys/verify/options": { name: "agent_passkey_verification", body: PasskeyVerificationScope, response: LoginOptions },
  "POST /api/agent-passkeys/verify/save": { name: "save_verified_passkey", body: VerifiedPasskeyWrite, response: AgentPasskeyInfo },
  "POST /api/agent-passkeys/verify/assert": { name: "assert_verified_passkey", body: VerifiedPasskeyAssert, response: AgentPasskeyAssertion },
  "POST /api/agent-passkeys/assert": { name: "assert_agent_passkey", body: AgentPasskeyAssert, response: AgentPasskeyAssertion },
  "POST /api/agent-passkeys/{name}/remove": { name: "remove_agent_passkey", response: SecretRemoval },
  "GET /api/vault-logins": { name: "list_vault_logins", response: VaultLoginInfo.array() },
  "POST /api/vault-logins": { name: "save_vault_login", body: VaultLoginWrite, response: VaultLoginInfo },
  "POST /api/vault-logins/{id}/secret": { name: "reveal_vault_login", response: VaultLoginSecret },
  "POST /api/vault-logins/{id}/totp": { name: "vault_login_totp", response: VaultTotpCode },
  "POST /api/vault-logins/{id}/remove": { name: "remove_vault_login", response: SecretRemoval },
  "POST /api/vault-logins/import/bitwarden": { name: "import_bitwarden", body: BitwardenImportWrite, response: BitwardenImportResult },
  "GET /api/modules": { name: "list_modules", response: ModuleInfo.array() },
  "POST /api/modules/{name}": { name: "set_module", body: ModuleChange, response: ModuleInfo.array() },
  "POST /api/modules/{name}/account": { name: "module_account", body: ModuleAccountLookup, response: ModuleAccount },
  "GET /api/mcp": { name: "list_mcp_servers", response: McpList },
  "GET /api/mcp/catalog": { name: "list_mcp_catalog", response: McpCatalogEntry.array() },
  "POST /api/mcp/catalog/{name}/install": { name: "install_mcp_catalog", body: McpInstall, response: McpServerName },
  "POST /api/mcp/servers": { name: "add_mcp_server", body: McpServerSpec, response: McpServerName },
  "POST /api/mcp/servers/{name}/enabled": { name: "set_mcp_server_enabled", body: McpEnabled, response: Acknowledged },
  "POST /api/mcp/servers/{name}/remove": { name: "remove_mcp_server", response: Acknowledged },
  "POST /api/mcp/servers/{name}/tools": { name: "set_mcp_server_tools", body: McpToolSelection, response: Acknowledged },
  "POST /api/mcp/servers/{name}/test": { name: "test_mcp_server", response: McpTestResult },
  "POST /api/mcp/servers/{name}/signin": { name: "start_mcp_signin", response: McpSignin },
  "GET /api/mcp/signin/{flow}": { name: "get_mcp_signin", response: McpSignin },
  "POST /api/mcp/signin/{flow}/cancel": { name: "cancel_mcp_signin", response: Acknowledged },
  "GET /api/mcp/oauth/callback/{name}": { name: "finish_mcp_oauth", query: McpOauthCallbackQuery, response: "html" },
} as const;
