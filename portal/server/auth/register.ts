/** Passkey registration verification (attestation "none"). */
import { createHash } from "node:crypto";
import { CborError, CborMap, decode, loads } from "../cbor.ts";
import { BadRequestError } from "../errors.ts";
import { checkClientData, equal, FLAG_UP, FLAG_UV, parseAuthData, publicKey } from "../webauthn.ts";

export type Registered = { credentialId: Uint8Array; coseKey: Uint8Array; signCount: number };

const fail = (message: string): never => {
  throw new BadRequestError(message);
};

export function verifyRegistration(input: {
  clientDataJSON: Uint8Array; attestationObject: Uint8Array; challenge: Uint8Array; origins: Set<string>; rpId: string;
}): Registered {
  checkClientData(input.clientDataJSON, "webauthn.create", input.challenge, input.origins);
  let attestation;
  try {
    attestation = loads(input.attestationObject);
  } catch (error) {
    if (error instanceof CborError) fail("attestation object is not CBOR");
    throw error;
  }
  const raw = attestation instanceof CborMap ? attestation.get("authData") : undefined;
  if (!(raw instanceof Uint8Array)) return fail("attestation object has no authenticator data");
  const data = parseAuthData(raw);
  if (!equal(data.rpIdHash, createHash("sha256").update(input.rpId).digest())) fail("RP ID mismatch");
  if (!(data.flags & FLAG_UP)) fail("user not present");
  if (!(data.flags & FLAG_UV)) fail("user not verified");
  if (!(data.flags & 0x40)) fail("no attested credential");
  const keyStart = 55 + ((raw[53]! << 8) | raw[54]!);
  const [cose, keyEnd] = decode(raw, keyStart);
  publicKey(cose as CborMap);
  return { credentialId: raw.slice(55, keyStart), coseKey: raw.slice(keyStart, keyEnd), signCount: data.signCount };
}
