import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { BadRequestError } from "../errors.ts";
import { b64url, FLAG_UP, FLAG_UV } from "../webauthn.ts";
import { verifyRegistration } from "./register.ts";

function encodeCborBytes(bytes: Uint8Array): Buffer {
  const len = bytes.length;
  const head = len < 24 ? Buffer.from([0x40 | len]) : Buffer.from([0x58, len]);
  return Buffer.concat([head, bytes]);
}

function encodeCborText(text: string): Buffer {
  const bytes = Buffer.from(text, "utf8");
  const head = bytes.length < 24 ? Buffer.from([0x60 | bytes.length]) : Buffer.from([0x78, bytes.length]);
  return Buffer.concat([head, bytes]);
}

function makeEs256CoseKey() {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  // CBOR map(5): {1: 2, 3: -7, -1: 1, -2: x, -3: y}
  return Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21]),
    encodeCborBytes(x),
    Buffer.from([0x22]),
    encodeCborBytes(y),
  ]);
}

function makeAttestation(rpId: string, flags: number, credId: Uint8Array, coseKey: Buffer) {
  const rpHash = createHash("sha256").update(rpId).digest();
  const signCount = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16);
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(credId.length);
  const authData = Buffer.concat([rpHash, Buffer.from([flags]), signCount, aaguid, idLen, credId, coseKey]);
  // CBOR map(1): {"authData": authData}
  const lenHead = authData.length < 256 ? Buffer.from([0x58, authData.length]) : Buffer.from([0x59, authData.length >> 8, authData.length & 0xff]);
  return Buffer.concat([Buffer.from([0xa1]), encodeCborText("authData"), lenHead, authData]);
}

test("verifyRegistration accepts valid ES256 passkey and rejects wrong origin or flags", () => {
  const challenge = randomBytes(32);
  const credId = randomBytes(16);
  const coseKey = makeEs256CoseKey();
  const rpId = "portal.example.test";
  const origins = new Set(["https://portal.example.test"]);

  const clientDataJSON = Buffer.from(JSON.stringify({
    type: "webauthn.create",
    challenge: b64url(challenge),
    origin: "https://portal.example.test",
  }));
  const attestationObject = makeAttestation(rpId, FLAG_UP | FLAG_UV | 0x40, credId, coseKey);

  const reg = verifyRegistration({ clientDataJSON, attestationObject, challenge, origins, rpId });
  expect(Buffer.from(reg.credentialId)).toEqual(credId);
  expect(Buffer.from(reg.coseKey)).toEqual(coseKey);
  expect(reg.signCount).toBe(0);

  const wrongOrigin = Buffer.from(JSON.stringify({
    type: "webauthn.create",
    challenge: b64url(challenge),
    origin: "https://evil.example.test",
  }));
  expect(() => verifyRegistration({ clientDataJSON: wrongOrigin, attestationObject, challenge, origins, rpId })).toThrow(BadRequestError);

  const noUv = makeAttestation(rpId, FLAG_UP | 0x40, credId, coseKey);
  expect(() => verifyRegistration({ clientDataJSON, attestationObject: noUv, challenge, origins, rpId })).toThrow(BadRequestError);
});
