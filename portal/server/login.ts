/** Passkey sign-in (`POST /api/login/options`, `POST /api/login/finish`). */
import { randomBytes } from "node:crypto";
import { LoginFinish } from "./contracts/identity.ts";
import { BadRequestError } from "./errors.ts";
import { httpError, json, portalOrigin, readBody, setCookie, type Handler } from "./reply.ts";
import { LOGIN_TTL, type Store } from "./store/store.ts";
import { b64url, unb64url, verifyAssertion } from "./webauthn.ts";

export const CHALLENGE_TTL = 300;

type Registration = { accountId: string } & ({ setup: string } | { login: string });

export type Ceremony = { kind: "login" | "register"; challenge: Uint8Array; expires: number; registration?: Registration };

/**
 * Pending passkey ceremonies, held in memory: a restart forgets them. Sign-in and registration
 * share one table, and each entry only finishes the kind of ceremony that started it.
 */
export class Ceremonies {
  private readonly entries = new Map<string, Ceremony>();
  constructor(private readonly clock: () => number) {}

  start(kind: Ceremony["kind"], registration?: Registration) {
    const now = this.clock();
    for (const [id, entry] of this.entries) if (entry.expires < now) this.entries.delete(id);
    const id = randomBytes(16).toString("base64url");
    const challenge = randomBytes(32);
    this.entries.set(id, { kind, challenge, expires: now + CHALLENGE_TTL, registration });
    return { id, challenge };
  }

  /** Take and consume the ceremony `cid` once: missing, expired, or wrong kind throws 400. */
  take(cid: unknown, kind: Ceremony["kind"]) {
    const key = typeof cid === "string" ? cid : "";
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || entry.kind !== kind || entry.expires < this.clock()) {
      throw new BadRequestError("That sign-in attempt expired. Try again.");
    }
    return entry;
  }
}

export function loginRoutes(
  store: Store,
  configuredOrigin: string,
  clock = () => Date.now() / 1000,
  ceremonies = new Ceremonies(clock),
): Record<string, Handler> {
  const origin = portalOrigin(configuredOrigin);
  const origins = new Set([origin.origin]);
  const secure = origin.scheme === "https";
  const cookie = secure ? "__Host-portal" : "portal";

  return {
    "POST /api/login/options": () => {
      const { id, challenge } = ceremonies.start("login");
      return json({
        challenge_id: id,
        publicKey: { challenge: b64url(challenge), rpId: origin.hostname, userVerification: "required", allowCredentials: [], timeout: CHALLENGE_TTL * 1000 },
      });
    },
    "POST /api/login/finish": async (request) => {
      const body = await readBody(request, LoginFinish);
      const entry = ceremonies.take(body.challenge_id, "login");
      const given = body.credential;
      const id = unb64url(given.id);
      const token = store.transaction(() => {
        const stored = store.credential(id);
        if (!stored) throw httpError(403, "This passkey isn't registered here.");
        const count = verifyAssertion({
          clientDataJSON: unb64url(given.clientDataJSON),
          authenticatorData: unb64url(given.authenticatorData),
          signature: unb64url(given.signature),
          challenge: entry.challenge,
          origins,
          rpId: origin.hostname,
          coseKey: stored.cose_key,
          storedSignCount: stored.sign_count,
        });
        store.usedCredential(id, count);
        return store.startLogin(id);
      });
      const response = json({ ok: true });
      setCookie(response, cookie, token, { maxAge: LOGIN_TTL, secure });
      return response;
    },
  };
}
