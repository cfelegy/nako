/** Settings > Secrets: list, reveal, set, and remove routes. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { vaultPassword } from "../auth/vault-password.ts";
import { vaultVerification } from "../auth/vault-verification.ts";
import { privateWrite } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import {
  AgentPasskeyAssert, AgentPasskeyInfo, AgentPasskeyWrite, BitwardenImportWrite, NakopassFill, NakopassSite, SecretWrite, VaultLoginInfo,
  VaultLoginSecret, VaultLoginWrite, VaultPasskeySave, VaultTotpCode, VerifiedPasskeyAssert, VerifiedPasskeyWrite,
} from "../contracts/settings.ts";
import { matchesSignInSite, originAllowedForItem } from "../gateway/auth/flows.ts";
import { rpIdMatchesHost } from "../gateway/auth/passkeys-store.ts";
import { httpError, json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

export const MISSING_SECRETS = "The agent-secrets plugin isn't installed";

type SecretsHub = Pick<
  Hub,
  | "connected"
  | "secrets"
  | "secret"
  | "setSecret"
  | "createSecret"
  | "removeSecret"
  | "agentPasskeys"
  | "saveAgentPasskey"
  | "assertAgentPasskey"
  | "removeAgentPasskey"
  | "vaultLogins"
  | "saveVaultLogin"
  | "vaultLoginSecret"
  | "vaultLoginTotp"
  | "removeVaultLogin"
  | "importBitwarden"
  | "desktopVaultCheck"
>;

export function secretsRoutes(store: Store, origin: Origin, hub: SecretsHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const verification = vaultVerification(store, origin, cookie);
  const vault = vaultPassword(store, origin, cookie, token => hub.connected ? hub.desktopVaultCheck(token) : Promise.resolve(false));
  function requireSite(site: { origin: string; rp_id?: string | undefined; cross_origin?: boolean | undefined }, matches: (rpId: string, host: string) => boolean) {
    const url = URL.parse(site.origin);
    if (site.cross_origin || url?.protocol !== "https:" || url.origin !== site.origin || !site.rp_id || !matches(site.rp_id, url.hostname) ||
        (site.rp_id === origin.hostname && url.origin !== origin.origin)) throw httpError(400);
  }
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const available = async () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    const listed = await hub.secrets();
    if (listed === null) throw httpError(404, MISSING_SECRETS);
    return listed;
  };

  return {
    "GET /api/secrets": auth(async () => json(await available())),
    "GET /api/secrets/{name}": auth(async (_request, { name }) => {
      await available();
      const value = await hub.secret(name!);
      if (value === null) return json({ error: `No secret named ${name}` }, 404);
      return json({ name, value });
    }),
    "POST /api/secrets/{name}": auth(async (request, { name }) => {
      await available();
      const body = await readBody(request, SecretWrite);
      await privateWrite(() => hub.setSecret(name, body.value, body.note ?? null), body.value);
      return json({ ok: true });
    }),
    "POST /api/secrets/{name}/create": auth(async (request, { name }) => {
      await available();
      const body = await readBody(request, SecretWrite);
      const created = await privateWrite(() => hub.createSecret(name, body.value, body.note ?? null), body.value);
      if (!created) throw httpError(409, "Secret already exists");
      return json({ ok: true });
    }),
    "POST /api/secrets/{name}/remove": auth(async (_request, { name }) => {
      await available();
      return json({ removed: await hub.removeSecret(name) });
    }),
    ...vault.routes,
    "POST /api/nakopass/save": async request => {
      await vault.verify(request);
      const { passkey } = await readBody(request, VaultPasskeySave);
      requireSite(passkey, (rpId, host) => rpId === host);
      await available();
      return json(await privateWrite(() => hub.saveAgentPasskey(passkey), passkey.private_key));
    },
    "POST /api/nakopass/assert": async request => {
      await vault.verify(request, true);
      const body = await readBody(request, AgentPasskeyAssert);
      requireSite(body, rpIdMatchesHost);
      await available();
      return json(await hub.assertAgentPasskey(body, true));
    },
    // Chrome suggestions only ever see logins saved for the page they are drawn on.
    "POST /api/nakopass/suggestions": vault.auth(async request => {
      const { url } = await readBody(request, NakopassSite);
      const page = URL.parse(url);
      if (!page) throw httpError(400);
      await available();
      const logins = VaultLoginInfo.array().parse(await hub.vaultLogins()).filter(item => originAllowedForItem(url, item));
      const passkeys = AgentPasskeyInfo.array().parse(await hub.agentPasskeys())
        .filter(passkey => matchesSignInSite(page, { uris: [passkey.origin], passkey_rp_ids: [passkey.rp_id] }));
      return json({
        logins: logins.map(({ id, label, username, has_password, has_totp }) => ({ id, label, username, has_password, has_totp })),
        passkeys,
      });
    }, true),
    "POST /api/nakopass/fill": vault.auth(async request => {
      const { url, id, field } = await readBody(request, NakopassFill);
      await available();
      const item = VaultLoginInfo.array().parse(await hub.vaultLogins()).find(login => login.id === id);
      if (!item || !originAllowedForItem(url, item)) throw httpError(403, "This login is not saved for this site");
      const value = field === "username" ? item.username
        : field === "password" ? item.has_password && VaultLoginSecret.parse(await hub.vaultLoginSecret(id)).password
        : item.has_totp && VaultTotpCode.parse(await hub.vaultLoginTotp(id)).code;
      if (!value) throw httpError(404, `This login has no ${field}`);
      return json({ value });
    }, true),
    "GET /api/agent-passkeys": vault.auth(async () => {
      await available();
      return json(await hub.agentPasskeys());
    }),
    "POST /api/agent-passkeys": vault.auth(async (request) => {
      await available();
      const body = await readBody(request, AgentPasskeyWrite);
      const saved = await privateWrite(() => hub.saveAgentPasskey(body), body.private_key);
      return json(saved);
    }),
    "POST /api/agent-passkeys/verify/options": auth(verification.options),
    "POST /api/agent-passkeys/verify/save": auth(async (request) => {
      await available();
      const { proof, challenge, passkey } = await readBody(request, VerifiedPasskeyWrite);
      verification.finish(request, proof, { action: "save", origin: passkey.origin, rp_id: passkey.rp_id, challenge, target: passkey.credential_id });
      return json(await privateWrite(() => hub.saveAgentPasskey(passkey), passkey.private_key));
    }),
    "POST /api/agent-passkeys/verify/assert": auth(async (request) => {
      await available();
      const { proof, assertion } = await readBody(request, VerifiedPasskeyAssert);
      const { origin, rp_id, challenge, name, cross_origin } = assertion;
      if (!rp_id || cross_origin) throw httpError(400);
      verification.finish(request, proof, { action: "assert", origin, rp_id, challenge, target: name });
      return json(await hub.assertAgentPasskey(assertion, true));
    }),
    "POST /api/agent-passkeys/assert": vault.auth(async (request) => {
      await available();
      const body = await readBody(request, AgentPasskeyAssert);
      return json(await hub.assertAgentPasskey(body));
    }, true),
    "POST /api/agent-passkeys/{name}/remove": vault.auth(async (_request, { name }) => {
      await available();
      return json({ removed: await hub.removeAgentPasskey(name) });
    }),
    "GET /api/vault-logins": vault.auth(async () => {
      await available();
      return json(await hub.vaultLogins());
    }),
    "POST /api/vault-logins": vault.auth(async (request) => {
      await available();
      const body = await readBody(request, VaultLoginWrite);
      const saved = await privateWrite(() => hub.saveVaultLogin(body), body.password, body.totp_secret, body.notes);
      return json(saved);
    }),
    "POST /api/vault-logins/{id}/secret": vault.auth(async (_request, { id }) => {
      await available();
      const secret = await hub.vaultLoginSecret(id);
      if (secret === null) return json({ error: "Login not found" }, 404);
      return json(secret);
    }),
    "POST /api/vault-logins/{id}/totp": vault.auth(async (_request, { id }) => {
      await available();
      const totp = await hub.vaultLoginTotp(id);
      if (totp === null) return json({ error: "No OTP configured for this login" }, 404);
      return json(totp);
    }),
    "POST /api/vault-logins/{id}/remove": vault.auth(async (_request, { id }) => {
      await available();
      return json({ removed: await hub.removeVaultLogin(id) });
    }),
    "POST /api/vault-logins/import/bitwarden": vault.auth(async (request) => {
      await available();
      const body = await readBody(request, BitwardenImportWrite);
      const imported = await privateWrite(() => hub.importBitwarden(body.json), body.json);
      return json(imported);
    }),
  };
}
