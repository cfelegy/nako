import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsVault } from "../../../agent/src/vault/vault.ts";
import { PasskeyStore } from "../gateway/auth/passkeys-store.ts";
import { Hub } from "../hub/hub.ts";
import { PASSKEY_EXTENSION_ORIGIN, portal, portalOrigin } from "../reply.ts";
import { secretsRoutes } from "../routes/secrets.ts";
import { Store } from "../store/store.ts";
import { b64url, FLAG_UP, FLAG_UV, unb64url } from "../webauthn.ts";

function device() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([
    Buffer.from("a5010203262001215820", "hex"), unb64url(x), Buffer.from("225820", "hex"), unb64url(y),
  ]);
  return { id: randomBytes(16), cose, privateKey };
}

const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

test("verified save and sign-in require a fresh owner assertion for that operation and session", async () => {
  const root = mkdtempSync(join(tmpdir(), "verified-passkey-"));
  let now = 1000;
  const store = new Store(join(root, "portal.db"), { clock: () => now });
  const vault = new SecretsVault(root);
  try {
    const owner = device(), member = device();
    store.addCredential(owner.id, owner.cose, 0, "owner");
    store.addCredential(member.id, member.cose, 0, "member", store.invite("Member", "user").accountId);
    const session = store.startLogin(owner.id);
    const keys = new PasskeyStore(vault);
    const hub = new Hub(async (method, ...args) => {
      if (method === "secrets") return vault.list();
      if (method === "save_agent_passkey") return keys.saveFromApi(args[0]);
      if (method === "assert_agent_passkey") return keys.assertFromApi(args[0], args[1] === true);
      throw Error(`Unexpected ${method}`);
    });
    const origin = portalOrigin("https://portal.example.test");
    const handler = portal(origin, secretsRoutes(store, origin, hub));
    const post = (path: string, body: unknown, token = session) => handler(new Request(`${origin.origin}/api/agent-passkeys/${path}`, {
      method: "POST", body: JSON.stringify(body), headers: {
        Origin: PASSKEY_EXTENSION_ORIGIN, "X-Nako-Extension": "1", Cookie: `__Host-portal=${token}`, "Content-Type": "application/json",
      },
    }));
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const site = { origin: "https://studio.example.test", rp_id: "studio.example.test" };
    const challenge = b64url(randomBytes(32));
    const passkey = {
      ...site, credential_id: randomBytes(32).toString("base64"),
      private_key: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    };
    const save = { ...site, action: "save", challenge, target: passkey.credential_id };
    async function proof(scope = save, signer = owner, flags = FLAG_UP | FLAG_UV, source = PASSKEY_EXTENSION_ORIGIN) {
      const options = await post("verify/options", scope);
      expect(options.status).toBe(200);
      const { challenge_id, publicKey: pk } = await options.json();
      expect(pk.allowCredentials).toEqual([{ type: "public-key", id: b64url(owner.id) }]);
      const client = Buffer.from(JSON.stringify({ type: "webauthn.get", origin: source, challenge: pk.challenge }));
      const auth = Buffer.concat([digest(origin.hostname), Buffer.from([flags, 0, 0, 0, 0])]);
      const signature = sign("sha256", Buffer.concat([auth, digest(client)]), signer.privateKey);
      return { challenge_id, credential: {
        id: b64url(signer.id), clientDataJSON: b64url(client), authenticatorData: b64url(auth), signature: b64url(signature),
      } };
    }
    const body = { passkey, challenge };
    expect((await post("verify/options", save, store.startLogin(member.id))).status).toBe(403);
    expect((await post("verify/save", { ...body, proof: await proof(save, member) })).status).toBe(403);
    expect((await post("verify/save", { ...body, proof: await proof(save, owner, FLAG_UP) })).status).toBe(400);
    expect((await post("verify/save", { ...body, proof: await proof(save, owner, FLAG_UP | FLAG_UV, origin.origin) })).status).toBe(400);
    expect((await post("verify/save", { ...body, proof: await proof() }, store.startLogin(owner.id))).status).toBe(403);
    expect((await post("verify/save", { ...body, challenge: "other", proof: await proof() })).status).toBe(403);
    const expired = await proof();
    now += 121;
    expect((await post("verify/save", { ...body, proof: expired })).status).toBe(403);
    expect(keys.list()).toHaveLength(0);

    const approved = { ...body, proof: await proof() };
    const saved = await post("verify/save", approved);
    expect(saved.status).toBe(200);
    expect((await post("verify/save", approved)).status).toBe(403);
    const { name, credential_digest } = await saved.json();
    expect(credential_digest).toBe(b64url(digest(Buffer.from(passkey.credential_id, "base64"))));
    const assertion = { ...site, name, challenge: b64url(randomBytes(32)) };
    const normal = await post("assert", { ...assertion, verified: true });
    expect(unb64url((await normal.json()).authenticator_data)[32]! & FLAG_UV).toBe(0);
    expect((await post("verify/assert", { assertion, proof: await proof() })).status).toBe(403);
    const signIn = { assertion, proof: await proof({ ...site, target: name, challenge: assertion.challenge, action: "assert" }) };
    const signed = await post("verify/assert", signIn);
    expect(signed.status).toBe(200);
    const result = await signed.json();
    const auth = unb64url(result.authenticator_data);
    expect(auth[32]! & FLAG_UV).toBe(FLAG_UV);
    expect(verify("sha256", Buffer.concat([auth, digest(unb64url(result.client_data_json))]), publicKey, unb64url(result.signature))).toBe(true);
    expect((await post("verify/assert", signIn)).status).toBe(403);
  } finally {
    vault.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
