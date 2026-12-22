/** Settings > Providers, as the agent's settings RPC produces them. */
import { z } from "zod";
import { Acknowledged } from "../contracts.ts";

const text = z.string();
const flag = z.boolean();
const integer = z.int();

export const ProviderKind = z.enum(["key", "signin", "cli", "custom"]);
export const ProviderLogin = z.enum(["code", "paste"]);
export const ProviderAccount = z.object({ id: text, label: text, email: text, plan: text, signed_in: flag, removable: flag.optional() });
/** Built-in rows carry the descriptive fields, custom rows the endpoint fields, account providers the logins. */
export const ProviderInfo = z.object({
  slug: text, label: text, kind: ProviderKind, connected: flag,
  description: text.optional(), command: text.optional(), source: text.optional(), env_var: text.optional(),
  env_vars: text.array().optional(), signup_url: text.optional(), login: ProviderLogin.optional(), accounts: ProviderAccount.array().optional(),
  base_url: text.optional(), models: text.array().optional(), icon: text.optional(), has_key: flag.optional(),
});
/** The agent defaults missing models and icon. An empty api_key clears the saved key. */
export const CustomProviderInput = z.object({
  slug: text.optional(), label: text, base_url: text, models: text.array().optional(), icon: text.optional(), api_key: text.optional(),
});
export const ProviderKey = z.object({ value: text });
export const ProviderSigninStarted = z.object({
  session_id: text, verification_url: text, user_code: text, poll_interval: integer, expires_in: integer,
});
export const ProviderSigninState = z.enum(["pending", "approved", "error"]);
export const ProviderSigninStatus = z.object({ status: ProviderSigninState, error: text.nullable() });
export const AccountSigninPrompt = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("paste"), attempt: text, url: text }),
  z.object({ mode: z.literal("code"), attempt: text, user_code: text, verification_url: text, poll_interval: integer }),
]);
export const AccountSigninOutcome = z.enum(["added", "refreshed"]);
export const AccountSigninResult = z.object({ email: text, plan: text, label: text, outcome: AccountSigninOutcome });
export const AccountSigninState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("done"), result: AccountSigninResult }),
  z.object({ status: z.literal("error"), error: text }),
]);
export const AccountSigninStart = z.object({ target: text.nullish() });
export const AccountSigninCode = z.object({ code: text });

export const endpoints = {
  "GET /api/providers": { name: "get_providers", response: ProviderInfo.array() },
  "POST /api/providers/custom": { name: "save_custom_provider", body: CustomProviderInput, response: Acknowledged },
  "POST /api/providers/{slug}/key": { name: "set_provider_key", body: ProviderKey, response: Acknowledged },
  "POST /api/providers/{slug}/remove": { name: "remove_provider_key", response: Acknowledged },
  "POST /api/providers/{slug}/signin": { name: "start_provider_signin", response: ProviderSigninStarted },
  "GET /api/providers/{slug}/signin/{session}": { name: "get_provider_signin", response: ProviderSigninStatus },
  "POST /api/providers/{slug}/accounts/signin": { name: "start_account_signin", body: AccountSigninStart, response: AccountSigninPrompt },
  "GET /api/providers/{slug}/accounts/signin/{attempt}": { name: "get_account_signin", response: AccountSigninState },
  "POST /api/providers/{slug}/accounts/signin/{attempt}/code": { name: "finish_account_signin", body: AccountSigninCode, response: AccountSigninResult },
  "POST /api/providers/{slug}/accounts/signin/{attempt}/cancel": { name: "cancel_account_signin", response: Acknowledged },
  "POST /api/providers/{slug}/accounts/{account}/remove": { name: "remove_provider_account", response: Acknowledged },
} as const;
