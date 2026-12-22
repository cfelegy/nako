import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { ConfigStore } from "../../../agent/src/db/config.ts";
import { activeMemberHome } from "../../../agent/src/providers/member.ts";
import type { SessionRow } from "../../../agent/src/state.ts";
import { ChangeRole, ClaimConnection, InviteUser, SetConnection } from "../contracts/identity.ts";
import { endpoints as machineEndpoints } from "../contracts/machines.ts";
import { admissionContacts } from "../gateway/delegation/admissions.ts";
import { personProfile } from "../gateway/delegation/people.ts";
import { BadRequestError } from "../errors.ts";
import { cookies, httpError, json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool, StateHandle } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import type { Sockets } from "./ws.ts";

export function ownerChat(row: SessionRow | null): row is SessionRow {
  return row?.source === "portal" && row.account_id === "default" && row.user_id !== "member";
}

export function memberChat(row: SessionRow | null, accountId: string) {
  return row?.source === "portal" && row.user_id === "member" && !!accountId && accountId !== "default" && row.account_id === accountId && !!row.chat_id && row.chat_id !== "inbox" && !row.hidden;
}

const vaultRoutes = new Set([
  "GET /api/agent-passkeys", "POST /api/agent-passkeys", "POST /api/agent-passkeys/assert",
  "POST /api/agent-passkeys/{name}/remove", "GET /api/vault-logins", "POST /api/vault-logins",
  "POST /api/vault-logins/{id}/secret", "POST /api/vault-logins/{id}/totp", "POST /api/vault-logins/{id}/remove",
  "POST /api/vault-logins/import/bitwarden", "POST /api/nakopass/suggestions", "POST /api/nakopass/fill",
]);
const publicRoutes = new Set([
  "GET /{path:.*}", "GET /api/me", "POST /api/login/options", "POST /api/register/options",
  "GET /api/me/services/callback/erp", "GET /api/me/services/callback/google", "GET /api/mcp/oauth/callback/{name}", "POST /api/logout",
]);
const loginRoutes = new Set(["POST /api/login/finish", "POST /api/register/finish", "GET /api/desktop/session"]);
const sharedRoutes = new Set([
  ...Object.keys(machineEndpoints),
  "GET /ws", "POST /api/desktop/link", "POST /api/me/name", "GET /api/passkeys", "POST /api/passkeys/{id}/remove",
  "GET /api/me/services", "POST /api/me/services/google/chat", "POST /api/me/services/google/start", "POST /api/me/services/start",
  "POST /api/me/services/disconnect", "POST /api/me/services/application", "POST /api/me/services/github",
  "GET /api/me/connections", "POST /api/me/connections", "POST /api/me/disconnect",
  "GET /api/dictation", "POST /api/dictation/transcribe",
  "GET /api/model-picks", "POST /api/model-picks/presets", "POST /api/model-picks/presets/{id}/remove", "POST /api/model-picks/favorites",
]);

/** New routes are owner-only. Members use dedicated handlers for their own chats. */
export function authorizeRoutes(store: Store, cookie: string, db: StateDbPool, sockets: Sockets, routes: Record<string, Handler>, members: Record<string, Handler>) {
  for (const [key, handler] of Object.entries(routes)) {
    if (publicRoutes.has(key)) continue;
    routes[key] = async (request, params) => {
      if (loginRoutes.has(key)) {
        // Only Rune's native HTTP client redeems desktop handoffs. A link must never
        // install someone else's login in a browser about to authorize a work account.
        if (key === "GET /api/desktop/session" && (request.headers.has("Sec-Fetch-Mode") ||
          !request.headers.get("User-Agent")?.startsWith("NakoDesktop/"))) throw httpError(403);
        const old = cookies(request).get(cookie);
        const response = await handler(request, params);
        if (old && response.headers.has("Set-Cookie")) {
          store.endLogin(old);
          await sockets.revoke(client => client.token === old);
        }
        return response;
      }
      // Only these vault handlers validate vault sessions instead of Portal cookies.
      if (/^POST \/api\/nakopass\/(unlock|lock|save|assert)$/.test(key) ||
          (request.headers.has("X-Nako-Vault") && vaultRoutes.has(key))) {
        return handler(request, params);
      }
      const account = store.account(requireLogin(store, request, cookie));
      if (account.role === "owner") return handler(request, params);
      const sessions = await db.sessions();
      if (await sessions.getKv(`portal:role:${account.account_id}`) !== account.role) throw httpError(403, "Account access changed");
      if (sharedRoutes.has(key)) return handler(request, params);
      const member = members[key];
      if (!member) throw httpError(403, "Owner access required");
      if (params.session && !memberChat(await sessions.getSession(params.session), account.account_id)) throw httpError(404);
      return member(request, params);
    };
  }
}

export function userRoutes(store: Store, origin: Origin, db: StateDbPool, sockets: Sockets, activeHome: () => string): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const actor = (request: Request) => store.account(requireLogin(store, request, cookie));
  const disconnect = (accountId: string) => sockets.revoke(client => !client.revoked && store.account(client.credential).account_id === accountId);

  // Serialize the two stores' updates. A mismatched or missing role denies access until reconciled.
  let pending = Promise.resolve();
  function edit(action: (state: StateHandle) => Promise<Response>) {
    const result = pending.then(async () => action(await db.get()));
    pending = result.then(() => {}, () => {});
    return result;
  }

  function editConnection(
    request: Request,
    target: string | undefined,
    change: (bindings: StateHandle["bindings"], accountId: string) => Promise<boolean>,
  ) {
    return edit(async ({ sessions, bindings }) => {
      const user = actor(request);
      if (target !== undefined && user.role !== "owner") throw httpError(403, "Owner access required");
      const member = target === undefined ? user : store.accounts().find(account => account.account_id === target && account.status === "active");
      if (!member || member.role === "owner" || await sessions.getKv(`portal:role:${member.account_id}`) !== member.role) {
        throw httpError(403, "Active member required");
      }
      if (!await change(bindings, member.account_id)) throw httpError(400, "Could not update connection");
      return json({ ok: true });
    });
  }

  const unlink: Handler = async (request, params) => {
    const { platform, user_id } = await readBody(request, SetConnection);
    return editConnection(request, params.account_id, (bindings, id) => bindings.unlink(id, platform, user_id));
  };

  async function directory({ sessions, bindings }: StateHandle) {
    const admissions = await admissionContacts(sessions);
    const { contacts, connections } = await bindings.directory(admissions.contacts);
    const invited = new Set<string>();
    const users = store.accounts().map(user => {
      const intent = user.status === "invited" && store.inviteConnection(user.account_id);
      if (!intent) return user;
      invited.add(`${intent.platform}:${intent.user_id}`);
      return { ...user, invite_connection: intent };
    });
    return { users, connections, contacts: contacts.filter(c => !invited.has(`${c.platform}:${c.user_id}`)) };
  }

  return {
    "GET /api/users": async () => json(await directory(await db.get())),
    "GET /api/users/{account_id}/prompt": async (_request, { account_id: id }) => {
      const member = store.accounts().find(a => a.account_id === id && a.status === "active" && a.role !== "owner");
      if (!member) throw httpError(404);
      const { sessions, bindings } = await db.get();
      const config = await new ConfigStore(sessions).get();
      const links = await bindings.list(member.account_id);
      const profiles = [{ user_id: member.account_id, platform: undefined }, ...links].flatMap(({ user_id, platform }) => {
        const profile = personProfile(config, platform ?? "portal", user_id);
        if (!profile) return [];
        return [{ platform, permissions: profile.permissions, individual: !!profile.individual, context: profile.context }];
      });
      return json({ profiles, instructions: config.slack?.profile_instructions });
    },
    "POST /api/users/invite": async request => {
      const { name, role, account_id, connection } = await readBody(request, InviteUser);
      return edit(async state => {
        if (connection && (account_id || !(await directory(state)).contacts.some(c =>
          c.platform === connection.platform && c.user_id === connection.user_id))) throw httpError(400, "Choose an unlinked contact");
        const { sessions } = state;
        const { accountId, token, label } = store.invite(name, role, account_id, connection);
        await sessions.setKv(`portal:name:${accountId}`, label);
        await sessions.setKv(`portal:role:${accountId}`, role);
        return json({ url: `${origin.origin}/#setup=${token}` });
      });
    },
    "POST /api/users/{account_id}/role": async (request, { account_id: accountId }) => {
      const { role } = await readBody(request, ChangeRole);
      return edit(async ({ sessions }) => {
        if (!accountId || !store.setRole(accountId, role)) throw httpError(404);
        await sessions.setKv(`portal:role:${accountId}`, role);
        await disconnect(accountId);
        return json({ ok: true });
      });
    },
    "POST /api/users/{account_id}/revoke": (_request, { account_id: accountId }) => edit(async ({ sessions, bindings }) => {
      if (!accountId || !store.accounts().some(user => user.account_id === accountId && user.role !== "owner")) throw httpError(404);
      // A revoked account can be re-invited, so drop its chat access first.
      await sessions.setKv(`portal:role:${accountId}`, "revoked");
      // A re-invite restores normal chat history, never personal Google transcripts or sign-ins.
      await sessions.hideGoogleChats(accountId);
      const oldHome = await activeMemberHome(activeHome(), sessions, accountId);
      await sessions.setKv(`portal:credential-generation:${accountId}`, randomUUID());
      await bindings.clear(accountId);
      const closing = disconnect(accountId);
      store.revokeAccount(accountId);
      await closing;
      await rm(oldHome, { recursive: true, force: true });
      return json({ ok: true });
    }),
    "POST /api/users/{account_id}/connect": async (request, params) => {
      const { platform, user_id } = await readBody(request, SetConnection);
      return editConnection(request, params.account_id, (bindings, id) => bindings.assign(id, platform, user_id));
    },
    "POST /api/users/{account_id}/disconnect": unlink,
    "GET /api/me/connections": async request => {
      const { bindings } = await db.get();
      const user = actor(request);
      const connections = await bindings.list(user.role === "owner" ? undefined : user.account_id);
      return json({ connections: user.role === "owner" ? connections : connections.filter(link => link.platform === "slack") });
    },
    "POST /api/me/connections": async request => {
      const { code } = await readBody(request, ClaimConnection).catch(error => {
        // JSON parse errors can quote the raw code.
        if (error instanceof BadRequestError) throw httpError(400, "Invalid request body");
        throw error;
      });
      return editConnection(request, undefined, (bindings, id) => bindings.claim(id, code, "slack"));
    },
    "POST /api/me/disconnect": unlink,
  };
}
