/** Passkey registration and desktop PKCE login handoff routes. */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { verifyRegistration } from "../auth/register.ts";
import { DesktopLinkRequest, DesktopSessionQuery, RegisterFinish, RegisterOptionsRequest } from "../contracts/identity.ts";
import { BadRequestError } from "../errors.ts";
import { CHALLENGE_TTL, type Ceremonies } from "../login.ts";
import { cookies, httpError, json, readBody, requireLogin, setCookie, type Handler, type Origin } from "../reply.ts";
import type { StateDbPool } from "../state-db.ts";
import { LOGIN_TTL, type Store } from "../store/store.ts";
import { b64url, unb64url } from "../webauthn.ts";

const ES256 = -7;
const RS256 = -257;
const LABEL_MAX = 60;
const HANDOFF_TTL = 120;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function signupRoutes(store: Store, origin: Origin, ceremonies: Ceremonies, db?: StateDbPool): Record<string, Handler> {
  const secure = origin.scheme === "https";
  const cookie = secure ? "__Host-portal" : "portal";
  const origins = new Set([origin.origin]);
  const login = (request: Request) => cookies(request).get(cookie) ?? "";
  const handoffs = new Map<string, { challenge: string; login: string; expires: number }>();
  const clock = store.clock;
  const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location } });

  return {
    "POST /api/register/options": async (request) => {
      const { setup } = await readBody(request, RegisterOptionsRequest);
      const accountId = setup == null ? store.account(requireLogin(store, request, cookie)).account_id : store.setupAccountId(setup);
      if (!accountId) throw httpError(403, "This setup link is invalid or used up.");
      const name = accountId === "default" ? "owner" : store.accounts().find(user => user.account_id === accountId)!.name;
      const key = accountId === "default" ? "user_id" : `user_id:${accountId}`;
      let userId = store.meta(key);
      if (userId === null) {
        userId = b64url(randomBytes(16));
        store.setMeta(key, userId);
      }
      const { id, challenge } = ceremonies.start("register", setup == null ? { accountId, login: login(request) } : { accountId, setup });
      return json({
        challenge_id: id,
        publicKey: {
          challenge: b64url(challenge),
          rp: { id: origin.hostname, name: "Nako" },
          user: { id: userId, name, displayName: accountId === "default" ? "Nako" : `Nako (${name})` },
          pubKeyCredParams: [{ type: "public-key", alg: ES256 }, { type: "public-key", alg: RS256 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          attestation: "none",
          excludeCredentials: store.credentials(accountId).map((c) => ({ type: "public-key", id: b64url(c.id) })),
          timeout: CHALLENGE_TTL * 1000,
        },
      });
    },
    "POST /api/register/finish": async (request) => {
      const body = await readBody(request, RegisterFinish);
      const entry = ceremonies.take(body.challenge_id, "register");
      const registration = entry.registration;
      if (!registration) throw httpError(403);
      const given = body.credential;
      const registered = verifyRegistration({
        clientDataJSON: unb64url(given.clientDataJSON),
        attestationObject: unb64url(given.attestationObject),
        challenge: entry.challenge,
        origins,
        rpId: origin.hostname,
      });
      const label = Array.from(body.label || "passkey").slice(0, LABEL_MAX).join("");
      const { token, connection } = store.transaction(() => {
        const { accountId } = registration;
        if ("setup" in registration) {
          if (!store.useSetupLink(registration.setup, accountId)) throw httpError(403, "This setup link is invalid or used up.");
        } else if (login(request) !== registration.login || !store.login(registration.login)) {
          throw httpError(403);
        }
        const connection = "setup" in registration ? store.inviteConnection(accountId) : null;
        store.addCredential(registered.credentialId, registered.coseKey, registered.signCount, label, accountId);
        return { token: store.startLogin(registered.credentialId), connection };
      });
      // Passkey registration is final. A competing link must never be displaced or prevent sign-in.
      if (connection && db) {
        try {
          const { bindings } = await db.get();
          await bindings.assign(registration.accountId, connection.platform, connection.user_id);
        } catch (error) {
          console.warn("Could not link invited account", error);
        }
      }
      const response = json({ ok: true });
      setCookie(response, cookie, token, { maxAge: LOGIN_TTL, secure });
      return response;
    },
    "POST /api/desktop/link": async (request) => {
      const { challenge } = await readBody(request, DesktopLinkRequest, "That sign-in request is malformed");
      requireLogin(store, request, cookie);
      if (!PKCE_CHALLENGE.test(challenge)) throw new BadRequestError("That sign-in request is malformed");
      const now = clock();
      for (const [code, entry] of handoffs) if (entry.expires < now) handoffs.delete(code);
      const code = randomBytes(32).toString("base64url");
      handoffs.set(code, { challenge, login: login(request), expires: now + HANDOFF_TTL });
      return json({ code });
    },
    "GET /api/desktop/session": (request) => {
      const params = new URL(request.url).searchParams;
      const { code, verifier } = DesktopSessionQuery.parse({ code: params.get("code") ?? "", verifier: params.get("verifier") ?? "" });
      const entry = handoffs.get(code);
      handoffs.delete(code);
      const proof = Buffer.from(b64url(createHash("sha256").update(verifier, "utf8").digest()));
      const challenge = Buffer.from(entry?.challenge ?? "");
      const valid = entry !== undefined && entry.expires >= clock()
        && proof.length === challenge.length && timingSafeEqual(proof, challenge);
      const token = valid && store.transaction(() => {
        const credential = store.login(entry.login);
        return credential && store.startLogin(credential);
      });
      if (!token) return redirect("/#signin=failed");
      const response = redirect("/");
      setCookie(response, cookie, token, { maxAge: LOGIN_TTL, secure });
      return response;
    },
  };
}
