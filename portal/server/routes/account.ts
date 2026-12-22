/** Account settings routes: passkeys, greeting name, model picks, inbox, and push. */
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PushSubscription, OwnerAnswer, RequestConversation, RequestInbox, SetOwnerName } from "../contracts/identity.ts";
import { BadRequestError, squash } from "../errors.ts";
import { json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import { ModelRoute, SaveModelPreset } from "../contracts/models.ts";
import type { Hub } from "../hub/api.ts";
import type { StateDbPool } from "../state-db.ts";
import type { Store } from "../store/store.ts";
import { readInitialModel, readMessageForm } from "./messages.ts";
import { b64url } from "../webauthn.ts";

const NAME_MAX = 40;

function vapidPublicKey(data: string) {
  const jwk = createPrivateKey(readFileSync(join(data, "vapid.pem"))).export({ format: "jwk" });
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]));
}

export type AccountConfig = { data: string; stateDb: StateDbPool; hub?: Pick<Hub, "backend"> };

export function accountRoutes(store: Store, origin: Origin, { data, stateDb, hub }: AccountConfig): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const accountOf = (request: Request) => store.account(signedIn(request)).account_id;
  const validate = async (id: string, pick: { provider: string; model: string }) => {
    if (id === "default") return;
    if (!hub) throw new BadRequestError("Model selection is unavailable");
    await hub.backend("member_model_options", id, pick.provider, pick.model);
  };
  const gateway = () => {
    if (!hub) throw new BadRequestError("Requests unavailable");
    return hub;
  };
  let vapid: string | undefined;

  return {
    "GET /api/passkeys": (request) => {
      const current = signedIn(request);
      return json(store.credentials(store.account(current).account_id).map((c) => ({
        id: b64url(c.id), label: c.label, created_at: c.created_at, last_used_at: c.last_used_at, current: Buffer.from(c.id).equals(current),
      })));
    },
    "POST /api/me/name": async (request) => {
      const body = await readBody(request, SetOwnerName);
      const { account_id: accountId } = store.account(signedIn(request));
      const name = Array.from(squash(body.name)).slice(0, NAME_MAX).join("");
      store.setName(accountId, name);
      return json({ name });
    },
    "GET /api/model-picks": async (request) => {
      const id = accountOf(request);
      return json(await (await stateDb.portalState()).modelPicks(id));
    },
    "POST /api/model-picks/presets": async (request) => {
      const id = accountOf(request);
      const preset = await readBody(request, SaveModelPreset, "A preset needs a name and a model");
      await validate(id, preset.pick);
      return json(await (await stateDb.portalState()).putModelPreset(preset, id));
    },
    "POST /api/model-picks/presets/{id}/remove": async (request, params) => {
      const id = accountOf(request);
      return json(await (await stateDb.portalState()).removeModelPreset(params.id, id));
    },
    "POST /api/model-picks/favorites": async (request) => {
      const id = accountOf(request);
      const pick = await readBody(request, ModelRoute, "A model pick needs a provider and model");
      return json(await (await stateDb.portalState()).toggleModelFavorite(pick, id, () => validate(id, pick)));
    },
    "GET /api/owner-requests": () => gateway().backend("owner_requests").then(items => json(RequestInbox.parse(items))),
    "GET /api/owner-requests/count": () => gateway().backend("request_count").then(count => json(count)),
    "GET /api/owner-requests/{id}/conversation": async (_, { id }) => json(RequestConversation.parse(await gateway().backend("request_conversation", id))),
    "POST /api/owner-requests/{id}/instruction": async (request, { id }) => {
      const { text, files, modelRaw } = await readMessageForm(request);
      const model = readInitialModel(text, modelRaw);
      const uploads = files.map(file => ({ ...file, data: Buffer.from(file.data).toString("base64") }));
      return json(RequestInbox.parse(await gateway().backend("instruct_owner_request", id, text, model, uploads)));
    },
    "POST /api/owner-requests/{id}": async (request, { id }) => {
      const answer = await readBody(request, OwnerAnswer);
      return json(RequestInbox.parse(await gateway().backend("answer_owner_request", id, answer)));
    },
    "GET /api/inbox": (request) => {
      signedIn(request);
      return json(store.inbox());
    },
    "GET /api/push/key": (request) => {
      signedIn(request);
      vapid ??= vapidPublicKey(data);
      return json({ key: vapid });
    },
    "POST /api/push/subscribe": async (request) => {
      signedIn(request);
      const { endpoint, keys } = await readBody(request, PushSubscription, "That isn't a push subscription");
      let scheme: string;
      try {
        scheme = new URL(endpoint).protocol.slice(0, -1);
      } catch {
        throw new BadRequestError("That isn't a push subscription");
      }
      if (scheme !== "https") throw new BadRequestError("That isn't a push subscription");
      store.addPush(endpoint, { p256dh: keys.p256dh, auth: keys.auth });
      return json({ ok: true });
    },
  };
}
