/** Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291). */
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { createCipheriv, createECDH, createPrivateKey, ECDH, generateKeyPairSync, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { BadRequestError, decodeBase64Url, isRecord } from "../errors.ts";

export const RECORD_SIZE = 4096;
export const PUSH_TIMEOUT = 15;
export const TOKEN_LIFETIME = 12 * 3600;
const JWT_HEAD = JSON.stringify({ typ: "JWT", alg: "ES256" });

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");

function rawPublic(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
}

const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

function receiverPoint(p256dh: unknown): Buffer {
  const encoded = decodeBase64Url(p256dh, "invalid p256dh key");
  if (!encoded.length) throw new BadRequestError("data must not be an empty byte string");
  if (![2, 3, 4].includes(encoded[0]!)) throw new BadRequestError("Unsupported elliptic curve point type");
  try {
    return ECDH.convertKey(encoded, "prime256v1", undefined, undefined, "uncompressed") as Buffer;
  } catch {
    throw new BadRequestError("Invalid EC key.");
  }
}

export type EncryptOptions = { sender?: () => KeyObject; salt?: () => Uint8Array };

export function encrypt(payload: Uint8Array, p256dh: unknown, auth: unknown, options: EncryptOptions = {}): Buffer {
  const receiver = receiverPoint(p256dh);
  const sender = options.sender?.() ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const salt = options.salt?.() ?? randomBytes(16);
  const exchange = createECDH("prime256v1");
  exchange.setPrivateKey(Buffer.from(sender.export({ format: "jwk" }).d!, "base64url"));
  const shared = exchange.computeSecret(receiver);
  const asPublic = rawPublic(sender);
  const ikm = hkdf(decodeBase64Url(auth, "invalid auth secret"), shared, Buffer.concat([Buffer.from("WebPush: info\0"), receiver, asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, size, Buffer.from([asPublic.length]), asPublic, record]);
}

export function schemeAndNetloc(url: string): [string, string] {
  try {
    const parsed = new URL(url);
    return [parsed.protocol.slice(0, -1), parsed.host];
  } catch {
    throw new BadRequestError(`Invalid push endpoint URL: ${url}`);
  }
}

export type VapidOptions = { clock?: () => number; generate?: () => KeyObject };

/** The server's push identity: one P-256 key kept beside the portal database, PKCS#8 PEM, mode 0600. */
export class Vapid {
  readonly key: KeyObject;
  private readonly clock: () => number;

  constructor(path: string, readonly subject: string, options: VapidOptions = {}) {
    this.clock = options.clock ?? (() => Date.now() / 1000);
    if (existsSync(path)) {
      this.key = loadKey(path);
      return;
    }
    this.key = options.generate?.() ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const pem = this.key.export({ type: "pkcs8", format: "pem" });
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, pem);
    } finally {
      closeSync(fd);
    }
  }

  get publicKey(): string {
    return b64(rawPublic(this.key));
  }

  header(endpoint: string): string {
    const [scheme, netloc] = schemeAndNetloc(endpoint);
    const head = b64(Buffer.from(JWT_HEAD));
    const claims = b64(Buffer.from(JSON.stringify({
      aud: `${scheme}://${netloc}`,
      exp: Math.trunc(this.clock()) + TOKEN_LIFETIME,
      sub: this.subject,
    })));
    const signature = sign("sha256", Buffer.from(`${head}.${claims}`), { key: this.key, dsaEncoding: "ieee-p1363" });
    if (signature.length !== 64) throw new RangeError("VAPID key signature must be 64 bytes (P-256)");
    return `vapid t=${head}.${claims}.${b64(signature)}, k=${this.publicKey}`;
  }
}

function loadKey(path: string): KeyObject {
  const pem = readFileSync(path);
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new BadRequestError(`Could not deserialize VAPID key at ${path}`);
  }
  if (key.asymmetricKeyType !== "ec") throw new BadRequestError(`${path} is not a P-256 key`);
  return key;
}

export type PushRequest = { body: Uint8Array; headers: Array<[string, string]>; timeout: number };
export type PushHttp = (url: string, request: PushRequest) => Promise<{ status: number }>;
export type PushStore = { pushes(): Array<{ endpoint: string; keys: unknown }>; removePush(endpoint: string): void };
export type PusherOptions = EncryptOptions & { log?: (line: string) => void };

const fetchPush: PushHttp = async (url, request) => {
  const response = await fetch(url, { method: "POST", body: Buffer.from(request.body), headers: request.headers, signal: AbortSignal.timeout(request.timeout * 1000) });
  await response.arrayBuffer();
  return { status: response.status };
};

export class Pusher {
  private readonly log: (line: string) => void;

  constructor(readonly http: PushHttp = fetchPush, readonly store: PushStore, readonly vapid: Vapid, readonly options: PusherOptions = {}) {
    this.log = options.log ?? ((line) => console.warn(line));
  }

  async notify(title: string, body: string, session: string | null = null): Promise<number> {
    const payload = Buffer.from(JSON.stringify({ title, body, session }));
    const deliver = async ({ endpoint, keys }: { endpoint: string; keys: unknown }) => {
      try {
        if (!isRecord(keys)) throw new BadRequestError("missing subscription keys");
        const data = encrypt(payload, keys.p256dh, keys.auth, this.options);
        const headers: Array<[string, string]> = [
          ["Authorization", this.vapid.header(endpoint)],
          ["Content-Encoding", "aes128gcm"],
          ["Content-Type", "application/octet-stream"],
          ["TTL", "86400"],
          ["Urgency", "high"],
        ];
        const response = await this.http(endpoint, { body: data, headers, timeout: PUSH_TIMEOUT });
        if (response.status === 404 || response.status === 410) {
          this.store.removePush(endpoint);
        } else if (response.status < 300) {
          return 1;
        } else {
          this.log(`Nako portal push got ${response.status} from ${schemeAndNetloc(endpoint)[1]}`);
        }
      } catch (error) {
        this.log(`Nako portal push failed: ${(error as Error).name}`);
      }
      return 0;
    };
    const subscriptions = this.store.pushes();
    if (!subscriptions.length) return 0;
    const delivered = await Promise.all(subscriptions.map(deliver));
    return delivered.reduce<number>((sum, n) => sum + n, 0);
  }
}
