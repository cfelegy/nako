/** Settings > Providers: list, API keys, OAuth/account sign-in, and removal routes. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { AccountSigninCode, AccountSigninStart, CustomProviderInput, ProviderKey } from "../contracts/providers.ts";
import { BadRequestError, privateWrite, scrubSecretMessage } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

type ProvidersHub = Pick<Hub, "connected" | "backend" | "providersChanged" | "setProviderKey" | "removeProviderKey"
  | "startProviderSignin" | "providerSignin" | "finishAccountSignin" | "accountSignin" | "removeAccount">;

const hasBody = (request: Request) => request.headers.has("transfer-encoding") || Number(request.headers.get("content-length") ?? 0) > 0;

async function poll(work: () => Promise<unknown>) {
  try {
    return json(await work());
  } catch (error) {
    if (error instanceof BadRequestError) return json({ error: error.message }, 404);
    throw error;
  }
}

async function signin(work: () => Promise<unknown>, logAction: string, fallback: string, values: unknown[] = []) {
  try {
    return json(await privateWrite(work, ...values));
  } catch (error) {
    if (error instanceof BadRequestError || error instanceof LinkConnectionError) throw error;
    const message = scrubSecretMessage(error instanceof Error ? error.message : String(error), values);
    console.warn(`portal: ${logAction}: ${message}`);
    return json({ error: message || fallback }, 502);
  }
}

export function providersRoutes(store: Store, origin: Origin, hub: ProvidersHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const online = () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub;
  };

  return {
    "GET /api/providers": auth(async () => json(await hub.backend("providers"))),
    "POST /api/providers/custom": auth(async request => {
      const active = online();
      const body = await readBody(request, CustomProviderInput, "Check the provider name, HTTP(S) base URL, API key, model IDs and PNG icon.");
      await privateWrite(() => active.backend("set_custom_provider", body), body.api_key);
      await active.providersChanged();
      return json({ ok: true });
    }),
    "POST /api/providers/{slug}/key": auth(async (request, { slug }) => {
      const active = online();
      const { value } = await readBody(request, ProviderKey, "API key cannot be empty");
      await privateWrite(() => active.setProviderKey(slug, value), value);
      return json({ ok: true });
    }),
    "POST /api/providers/{slug}/remove": auth(async (_request, { slug }) => {
      await online().removeProviderKey(slug);
      return json({ ok: true });
    }),
    "POST /api/providers/{slug}/signin": auth((_request, { slug }) => {
      const active = online();
      return signin(() => active.startProviderSignin(slug), "provider sign-in failed", "That sign-in didn't start");
    }),
    "GET /api/providers/{slug}/signin/{session}": auth((_request, { slug, session }) => {
      const active = online();
      return poll(() => active.providerSignin(slug, session));
    }),
    "POST /api/providers/{slug}/accounts/signin": auth(async (request, { slug }) => {
      const body = hasBody(request) ? await readBody(request, AccountSigninStart) : null;
      const target = body?.target ?? null;
      return signin(() => hub.backend("start_account_signin", slug!, target), "account sign-in failed to start", "That sign-in didn't start");
    }),
    "GET /api/providers/{slug}/accounts/signin/{attempt}": auth((_request, { slug, attempt }) => {
      const active = online();
      return poll(() => active.accountSignin(slug, attempt));
    }),
    "POST /api/providers/{slug}/accounts/signin/{attempt}/code": auth(async (request, { slug, attempt }) => {
      const active = online();
      const { code } = await readBody(request, AccountSigninCode, "Paste the authorization code");
      return signin(() => active.finishAccountSignin(slug, attempt, code), "account sign-in failed", "That sign-in failed", [code]);
    }),
    "POST /api/providers/{slug}/accounts/signin/{attempt}/cancel": auth(async (_request, { slug, attempt }) => {
      await hub.backend("cancel_account_signin", slug!, attempt!);
      return json({ ok: true });
    }),
    "POST /api/providers/{slug}/accounts/{account}/remove": auth(async (_request, { slug, account }) => {
      await online().removeAccount(slug, account);
      return json({ ok: true });
    }),
  };
}

function invalidBody(error: unknown): never {
  if (error instanceof BadRequestError) throw new BadRequestError("Invalid provider details");
  throw error;
}

/** Personal providers never call the owner's provider methods or broadcast account changes. */
export function memberProviderRoutes(hub: Pick<Hub, "backend">, accountOf: (request: Request) => string): Record<string, Handler> {
  return {
    "GET /api/providers": async request => json(await hub.backend("member_providers", accountOf(request))),
    "POST /api/providers/custom": async request => {
      const id = accountOf(request);
      const body = await readBody(request, CustomProviderInput).catch(invalidBody);
      await privateWrite(() => hub.backend("member_set_custom_provider", id, body), body.api_key);
      return json({ ok: true });
    },
    "POST /api/providers/{slug}/key": async (request, { slug }) => {
      const id = accountOf(request);
      const { value } = await readBody(request, ProviderKey).catch(invalidBody);
      await privateWrite(() => hub.backend("member_set_provider_key", id, slug, value), value);
      return json({ ok: true });
    },
    "POST /api/providers/{slug}/remove": async (request, { slug }) => {
      await hub.backend("member_remove_provider_key", accountOf(request), slug);
      return json({ ok: true });
    },
    "POST /api/providers/{slug}/accounts/signin": async (request, { slug }) => {
      const id = accountOf(request);
      return signin(() => hub.backend("member_start_signin", id, slug), "member sign-in failed to start", "That sign-in didn't start");
    },
    "GET /api/providers/{slug}/accounts/signin/{attempt}": (request, { slug, attempt }) => {
      const id = accountOf(request);
      return poll(() => hub.backend("member_signin", id, slug, attempt));
    },
    "POST /api/providers/{slug}/accounts/signin/{attempt}/code": async (request, { slug, attempt }) => {
      const id = accountOf(request);
      const { code } = await readBody(request, AccountSigninCode).catch(error => {
        if (error instanceof BadRequestError) throw new BadRequestError("Paste the authorization code");
        throw error;
      });
      return signin(() => hub.backend("member_finish_signin", id, slug, attempt, code), "member sign-in failed", "That sign-in failed", [code]);
    },
    "POST /api/providers/{slug}/accounts/signin/{attempt}/cancel": async (request, { slug, attempt }) => {
      await hub.backend("member_cancel_signin", accountOf(request), slug, attempt);
      return json({ ok: true });
    },
    "POST /api/providers/{slug}/accounts/{account}/remove": async (request, { slug, account }) => {
      await hub.backend("member_remove_account", accountOf(request), slug, account);
      return json({ ok: true });
    },
  };
}
