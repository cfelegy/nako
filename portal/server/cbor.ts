/** Decode the subset of CBOR used by WebAuthn. */

export class CborError extends Error {}

/** Boolean and numeric keys compare by numeric value: 1, 1.0 and true are the same key. */
export class CborMap {
  readonly entries = new Map<string, unknown>();
  get(key: unknown) {
    return this.entries.get(hashKey(key));
  }
}
export type CborValue = null | boolean | number | bigint | string | Uint8Array | CborValue[] | CborMap;

const MAX_DEPTH = 32;

function hashKey(key: unknown) {
  if (typeof key === "boolean" || typeof key === "number" || typeof key === "bigint") return `n:${Number(key)}`;
  if (typeof key === "string") return `s:${key}`;
  if (key instanceof Uint8Array) return `b:${Buffer.from(key).toString("hex")}`;
  if (key === null) return "none";
  throw new CborError("unhashable CBOR map key");
}

function argument(data: Uint8Array, offset: number, info: number): [number | bigint, number] {
  if (info < 24) return [info, offset];
  const size = ({ 24: 1, 25: 2, 26: 4, 27: 8 } as Record<number, number>)[info];
  if (size === undefined) throw new CborError("indefinite or reserved CBOR length");
  if (offset + size > data.length) throw new CborError("truncated CBOR length");
  let value = 0n;
  for (let i = 0; i < size; i++) value = (value << 8n) | BigInt(data[offset + i]!);
  return [value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value, offset + size];
}

function half(bits: number) {
  const exp = (bits >> 10) & 0x1f, frac = bits & 0x3ff, sign = bits & 0x8000 ? -1 : 1;
  if (exp === 0) return sign * frac * 2 ** -24;
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

function simple(data: Uint8Array, offset: number, info: number): [CborValue, number] {
  if (info === 20) return [false, offset];
  if (info === 21) return [true, offset];
  if (info === 22 || info === 23) return [null, offset];
  const size = ({ 25: 2, 26: 4, 27: 8 } as Record<number, number>)[info];
  if (size === undefined) throw new CborError("unsupported CBOR simple value");
  if (offset + size > data.length) throw new CborError("truncated CBOR float");
  const view = new DataView(data.buffer, data.byteOffset + offset, size);
  return [size === 2 ? half(view.getUint16(0)) : size === 4 ? view.getFloat32(0) : view.getFloat64(0), offset + size];
}

/** Decodes one item at `offset`; returns it and the offset just past it. */
export function decode(data: Uint8Array, offset = 0, depth = 0): [CborValue, number] {
  if (depth > MAX_DEPTH) throw new CborError("CBOR nesting too deep");
  if (offset >= data.length) throw new CborError("truncated CBOR");
  const initial = data[offset]!;
  const major = initial >> 5, info = initial & 0x1f;
  if (major === 7) return simple(data, offset + 1, info);
  const [length, start] = argument(data, offset + 1, info);
  if (major === 0) return [length, start];
  if (major === 1) return [typeof length === "bigint" ? -1n - length : -1 - length, start];
  if (major === 2 || major === 3) {
    const end = start + Number(length);
    if (end > data.length) throw new CborError("truncated CBOR string");
    const raw = data.slice(start, end);
    if (major === 2) return [raw, end];
    try {
      return [new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw), end];
    } catch {
      throw new CborError("invalid UTF-8 in CBOR text string");
    }
  }
  let at = start;
  if (major === 4) {
    const items: CborValue[] = [];
    for (let i = 0n; i < BigInt(length); i++) {
      const [item, next] = decode(data, at, depth + 1);
      items.push(item);
      at = next;
    }
    return [items, at];
  }
  if (major === 5) {
    const map = new CborMap();
    for (let i = 0n; i < BigInt(length); i++) {
      const [key, afterKey] = decode(data, at, depth + 1);
      const [value, afterValue] = decode(data, afterKey, depth + 1);
      const hashed = hashKey(key);
      map.entries.set(hashed, value);
      at = afterValue;
    }
    return [map, at];
  }
  throw new CborError(`unsupported CBOR major type ${major}`);
}

export function loads(data: Uint8Array) {
  const [value, end] = decode(data);
  if (end !== data.length) throw new CborError("trailing bytes after CBOR item");
  return value;
}
