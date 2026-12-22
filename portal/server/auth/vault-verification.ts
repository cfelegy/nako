/** For extension verification, bind the owner proof to the Portal login, operation, site and target. */
import { createHash, randomBytes } from "node:crypto";
import type { z } from "zod";
import type { LoginFinish } from "../contracts/identity.ts";
import { PasskeyVerificationScope } from "../contracts/settings.ts";
import { cookies, httpError, json, PASSKEY_EXTENSION_ORIGIN, readBody, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { b64url, unb64url, verifyAssertion } from "../webauthn.ts";

type Scope = z.infer<typeof PasskeyVerificationScope>;
const TTL = 120;

export function vaultVerification(store: Store, portal: Origin, cookie: string) {
  const pending = new Map<string, { expires: number; challenge: Buffer; binding: string }>();
  function binding(request: Request, scope: Scope) {
    const token = cookies(request).get(cookie);
    const current = store.login(token);
    if (request.headers.get("Origin") !== PASSKEY_EXTENSION_ORIGIN || !current || store.account(current).role !== "owner") {
      throw httpError(403);
    }
    const { action, origin, rp_id, challenge, target } = scope;
    const site = URL.parse(origin);
    if (site?.protocol !== "https:" || site.origin !== origin || site.hostname !== rp_id || rp_id === portal.hostname) {
      throw httpError(400);
    }
    return createHash("sha256").update(JSON.stringify([token, action, origin, rp_id, challenge, target])).digest("hex");
  }

  async function options(request: Request) {
    const scope = await readBody(request, PasskeyVerificationScope);
    const bound = binding(request, scope);
    const now = store.clock();
    for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id);
    if (pending.size >= 64) throw httpError(429);
    const id = b64url(randomBytes(16));
    const challenge = randomBytes(32);
    pending.set(id, { expires: now + TTL, challenge, binding: bound });
    return json({
      challenge_id: id,
      publicKey: {
        challenge: b64url(challenge), rpId: portal.hostname, userVerification: "required", timeout: TTL * 1000,
        allowCredentials: store.credentials().map(c => ({ type: "public-key", id: b64url(c.id) })),
      },
    });
  }

  function finish(request: Request, proof: z.infer<typeof LoginFinish>, scope: Scope) {
    const entry = pending.get(proof.challenge_id);
    pending.delete(proof.challenge_id);
    if (!entry || entry.expires <= store.clock() || entry.binding !== binding(request, scope)) throw httpError(403);
    const given = proof.credential;
    const id = unb64url(given.id);
    store.transaction(() => {
      const stored = store.credential(id);
      if (!stored || store.account(id).role !== "owner") throw httpError(403);
      const count = verifyAssertion({
        clientDataJSON: unb64url(given.clientDataJSON), authenticatorData: unb64url(given.authenticatorData),
        signature: unb64url(given.signature), challenge: entry.challenge, origins: new Set([PASSKEY_EXTENSION_ORIGIN]),
        rpId: portal.hostname, coseKey: stored.cose_key, storedSignCount: stored.sign_count,
      });
      store.usedCredential(id, count);
    });
  }
  return { options, finish };
}
