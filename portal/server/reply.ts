/**
 * HTTP response helpers, security headers, origin/cookie guards, JSON body parsing,
 * and route dispatching for the portal server.
 */
import { brotliDecompressSync, constants, gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import { routes as contracts, type Endpoint } from "./contracts/index.ts";
import { ApiError } from "./contracts.ts";
import { LinkConnectionError, ValueError } from "../protocol/portal-peer.ts";
import { BadRequestError, GatewayTimeoutError, isRecord, type JsonObject } from "./errors.ts";

export const MAX_BODY = 60 * 1024 * 1024;
export const CSP =
  "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; " +
  "connect-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const JSON_TYPE = "application/json; charset=utf-8";
const TEXT_TYPE = "text/plain; charset=utf-8";
const REASONS: Record<number, string> = {
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 409: "Conflict", 413: "Content Too Large",
};

/** A route handler; `params` holds decoded `{name}` path parameters. */
export type Handler = (request: Request, params: Record<string, string>) => Response | Promise<Response>;

/** An HTTP response thrown from a handler, returned with security headers applied. */
export class HttpError extends Error {
  constructor(readonly response: Response) {
    super(`HTTP ${response.status}`);
  }
}

/** Raised when the server should drop the connection without sending a response. */
export class DropConnection extends Error {}

export function bareResponse(request: Request, status: number, headers: Record<string, string>) {
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const body = new ReadableStream({
    type: "direct",
    async pull(controller: { flush(): Promise<void>; close(): void }) {
      await controller.flush();
      controller.close();
    },
  } as unknown as UnderlyingDefaultSource);
  const typed = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
  return new Response(body, { status, headers: typed ? headers : { ...headers, "Content-Type": "application/octet-stream" } });
}

// Keep the original value until dispatch checks it. Don't buffer streams, decode
// the response a second time, or replace the wire data with Zod's projection.
const replies = new WeakMap<Response, unknown>();
const requests = new WeakMap<Request, Endpoint>();

export function json(value: unknown, status = 200) {
  const response = new Response(JSON.stringify(value), { status, headers: { "Content-Type": JSON_TYPE } });
  replies.set(response, value);
  return response;
}

export function readQuery<T extends z.ZodObject>(request: Request, contract: T, invalid?: () => Error): z.infer<T> {
  const endpoint = requests.get(request);
  if (endpoint && endpoint.query !== contract) throw Error(`Wrong query schema for ${endpoint.name}`);
  const params = new URL(request.url).searchParams;
  const query: Record<string, string | string[]> = {};
  for (const [key, schema] of Object.entries(contract.shape)) {
    if (!params.has(key)) continue;
    const field = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    query[key] = field instanceof z.ZodArray ? params.getAll(key) : params.get(key)!;
  }
  const result = contract.safeParse(query);
  if (!result.success) throw invalid?.() ?? new BadRequestError("Invalid query");
  return result.data;
}

function checkResponse(request: Request, endpoint: Endpoint, response: Response) {
  if (!response.ok) return;
  let schema = endpoint.response;
  if (endpoint.variants) {
    const params = new URL(request.url).searchParams;
    for (const [filter, variant] of Object.entries(endpoint.variants)) {
      const [key, value] = filter.split("=");
      if (params.get(key!) === value) {
        schema = variant.response;
        break;
      }
    }
  }
  if (typeof schema === "string") return;
  const result = schema.safeParse(replies.get(response));
  if (!result.success) {
    // Never log payloads or validation messages containing credentials.
    console.error(`portal: invalid ${endpoint.name} reply (${result.error.issues[0]?.code})`);
    throw Error("Invalid Portal response");
  }
}

export function httpError(status: number, message?: string, headers: Record<string, string> = {}) {
  const body = message === undefined ? `${status}: ${REASONS[status] ?? "Error"}` : JSON.stringify(ApiError.parse({ error: message }));
  return new HttpError(new Response(body, { status, headers: { "Content-Type": message === undefined ? TEXT_TYPE : JSON_TYPE, ...headers } }));
}

export function setCookie(response: Response, name: string, value: string, options: { maxAge: number; secure: boolean }) {
  const attributes: [string, string | true][] = [
    ["HttpOnly", true],
    ["Max-Age", String(options.maxAge)],
    ["Path", "/"],
    ["SameSite", "Strict"],
  ];
  if (options.secure) attributes.push(["Secure", true]);
  response.headers.append("Set-Cookie", [`${name}=${value}`, ...attributes.map(([key, v]) => (v === true ? key : `${key}=${v}`))].join("; "));
}

function secure(path: string, response: Response) {
  const defaults: [string, string][] = [
    ["Content-Security-Policy", CSP],
    ["Referrer-Policy", "no-referrer"],
    ["X-Content-Type-Options", "nosniff"],
    ["X-Robots-Tag", "noindex, nofollow, noarchive"],
  ];
  if (path.startsWith("/api/")) defaults.push(["Cache-Control", "no-store"]);
  for (const [name, value] of defaults) if (!response.headers.has(name)) response.headers.set(name, value);
  return response;
}

const gatewayTimeout = () => new Response("", { status: 504, headers: { "Content-Type": "text/plain", Connection: "close" } });

export function serverError(request: Request) {
  const title = "500 Internal Server Error";
  const html = request.headers.get("Accept")?.includes("text/html");
  const body = html
    ? `<html><head><title>${title}</title></head><body>\n<h1>${title}</h1>\nServer got itself in trouble\n</body></html>\n`
    : `${title}\n\nServer got itself in trouble`;
  return new Response(body, { status: 500, headers: { "Content-Type": html ? "text/html; charset=utf-8" : TEXT_TYPE, Connection: "close" } });
}

export function portalOrigin(configured: string) {
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error("origin must be an http(s) URL");
  }
  const scheme = parsed.protocol.slice(0, -1);
  if ((scheme !== "https" && scheme !== "http") || !parsed.hostname) throw new Error("origin must be an http(s) URL");
  return { origin: parsed.origin, scheme, hostname: parsed.hostname };
}
export type Origin = ReturnType<typeof portalOrigin>;

function sameHost(request: Request, portal: Origin) {
  const origin = request.headers.get("Origin");
  const host = request.headers.get("Host") ?? new URL(request.url).host;
  if (!origin || !host) return false;
  try {
    const theirs = new URL(origin);
    if (theirs.protocol !== `${portal.scheme}:` || theirs.pathname !== "/" || theirs.search || theirs.hash) return false;
    const ours = new URL(`${portal.scheme}://${host}`);
    const fallback = portal.scheme === "https" ? "443" : "80";
    return theirs.hostname.toLowerCase() === ours.hostname.toLowerCase() && (theirs.port || fallback) === (ours.port || fallback);
  } catch {
    return false;
  }
}

// Stable across installations via the public key in extensions/nako-passkeys/manifest.json.
export const PASSKEY_EXTENSION_ORIGIN = "chrome-extension://cmiedggglgmacmboadhgdcainnfkiego";

function isExtensionPasskeyPath(path: string) {
  return /^\/api\/nakopass\/(unlock|lock|save|assert|suggestions|fill)$/.test(path)
    || path === "/api/agent-passkeys"
    || path === "/api/agent-passkeys/assert"
    || path === "/api/agent-passkeys/verify/options"
    || path === "/api/agent-passkeys/verify/save"
    || path === "/api/agent-passkeys/verify/assert"
    || /^\/api\/agent-passkeys\/PASSKEY_[A-Z0-9_]+\/remove$/.test(path)
    || path === "/api/vault-logins"
    || path === "/api/vault-logins/import/bitwarden"
    || /^\/api\/vault-logins\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(?:secret|totp|remove)$/.test(path);
}

function guard(request: Request, path: string, portal: Origin) {
  const unsafe = !["GET", "HEAD"].includes(request.method) || path === "/ws";
  if (!unsafe || request.headers.get("Origin") === portal.origin) return null;
  if (
    request.method === "POST"
    && isExtensionPasskeyPath(path)
    && request.headers.get("Origin") === PASSKEY_EXTENSION_ORIGIN
    && request.headers.get("X-Nako-Extension") === "1"
  ) return null;
  const same = sameHost(request, portal);
  if (request.method === "POST" && path === "/api/logout" && same) return null;
  return same ? json(ApiError.parse({ error: `This portal moved to ${portal.origin}`, origin: portal.origin }), 403) : json(ApiError.parse({ error: "bad origin" }), 403);
}

function encoding(request: Request) {
  const lower = (request.headers.get("Content-Encoding") ?? "").trim().toLowerCase();
  return ["gzip", "deflate", "br", "zstd"].includes(lower) ? lower : null;
}

function inflate(raw: Uint8Array, kind: string): Uint8Array {
  const limit = { maxOutputLength: MAX_BODY + 1 };
  try {
    if (kind === "gzip") return gunzipSync(raw, { ...limit, finishFlush: constants.Z_SYNC_FLUSH });
    if (kind === "zstd") return zstdDecompressSync(raw, limit);
    if (kind === "br") return brotliDecompressSync(raw, limit);
    return (raw[0]! & 0xf) === 8 ? inflateSync(raw, limit) : inflateRawSync(raw, limit);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return new Uint8Array(MAX_BODY + 1);
    throw new BadRequestError("Can not decode content-encoding");
  }
}

export async function readBody<T>(request: Request, schema: z.ZodType<T>, message = "Invalid request body"): Promise<T> {
  const endpoint = requests.get(request);
  if (endpoint && endpoint.body !== schema) throw Error(`Wrong request schema for ${endpoint.name}`);
  const result = schema.safeParse(await readJson(request));
  if (!result.success) throw new BadRequestError(message);
  return result.data;
}

export async function readJson(request: Request): Promise<unknown> {
  let body: Uint8Array = new Uint8Array(await request.arrayBuffer());
  const kind = encoding(request);
  if (kind && body.length) body = inflate(body, kind);
  if (body.length > MAX_BODY) {
    throw new HttpError(new Response(`Maximum request body size ${MAX_BODY} exceeded.`, { status: 413, headers: { "Content-Type": TEXT_TYPE } }));
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new BadRequestError("Invalid UTF-8 in JSON body");
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BadRequestError(error instanceof Error ? error.message : "Invalid JSON");
  }
}

export function jsonObject(body: unknown): JsonObject {
  if (!isRecord(body)) throw new BadRequestError("body is not an object");
  return body;
}

export function cookies(request: Request) {
  const header = request.headers.get("Cookie") ?? "";
  const out = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') value = value.slice(1, -1);
    out.set(key, value);
  }
  return out;
}

export function requireLogin(store: { login(token: string | undefined): Uint8Array | null }, request: Request, cookie: string) {
  const credential = store.login(cookies(request).get(cookie));
  if (credential === null) throw httpError(401, "sign in");
  return credential;
}

const hexByte = (byte: number) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;

export function unquotePath(raw: string, safe: boolean) {
  let out = "";
  for (let i = 0; i < raw.length;) {
    const bytes: number[] = [];
    while (raw[i] === "%" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 3;
    }
    if (!bytes.length) {
      out += raw[i++];
      continue;
    }
    for (let k = 0; k < bytes.length;) {
      const lead = bytes[k]!;
      const need = lead < 0x80 ? 0 : lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
      const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
      const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
      const valid = need >= 0 && k + need < bytes.length
        && bytes.slice(k + 1, k + 1 + need).every((byte, j) => (j === 0 ? byte >= low && byte <= high : byte >= 0x80 && byte <= 0xbf));
      if (!valid) {
        out += hexByte(lead);
        k++;
      } else if (safe && (lead === 0x2f || lead === 0x25)) {
        out += hexByte(lead);
        k++;
      } else {
        out += Buffer.from(bytes.slice(k, k + need + 1)).toString("utf8");
        k += need + 1;
      }
    }
  }
  return out;
}

export const routePath = (request: Request) => unquotePath(new URL(request.url).pathname, true);

export type Compiled = { key: string; method: string; pattern: RegExp; names: string[]; handler: Handler };

export function compile(routes: Record<string, Handler>): Compiled[] {
  return Object.entries(routes).map(([key, handler]) => {
    const [method, template] = key.split(" ", 2) as [string, string];
    const names: string[] = [];
    const source = template.split(/(\{\w+(?::[^{}]+)?\})/).map((part) => {
      const [, name, regex] = /^\{(\w+)(?::([^{}]+))?\}$/.exec(part) ?? [];
      if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(name);
      return `(${regex ?? "[^{}/]+"})`;
    }).join("");
    return { key, method, pattern: new RegExp(`^${source}$`), names, handler };
  });
}

export function keepClose(request: Request, response: Response | undefined) {
  if (response && /(^|,)\s*close\s*(,|$)/i.test(request.headers.get("Connection") ?? "") && !response.headers.has("Connection")) {
    response.headers.set("Connection", "close");
  }
  return response;
}

export function unrouted(table: Compiled[], safePath: string) {
  const allowed = new Set<string>();
  for (const route of table) {
    if (!route.pattern.test(safePath)) continue;
    allowed.add(route.method);
    if (route.method === "GET") allowed.add("HEAD");
  }
  const headers = { "Content-Type": TEXT_TYPE };
  if (!allowed.size) return new Response("404: Not Found", { status: 404, headers });
  return new Response("405: Method Not Allowed", { status: 405, headers: { ...headers, Allow: [...allowed].sort().join(",") } });
}

const catchAll = (route: Compiled) => route.pattern.source.endsWith("(.*)$");

export function find(table: Compiled[], method: string, safePath: string) {
  for (const want of method === "HEAD" ? ["HEAD", "GET"] : [method]) {
    for (const route of table) {
      const match = route.method === want ? route.pattern.exec(safePath) : null;
      if (match) return { key: route.key, handler: route.handler, params: Object.fromEntries(route.names.map((name, i) => [name, match[i + 1]!.replaceAll("%2F", "/").replaceAll("%25", "%")])) };
    }
  }
  return null;
}

export function portal(origin: Origin, routes: Record<string, Handler>) {
  const table = compile(routes).sort((a, b) => Number(catchAll(a)) - Number(catchAll(b)));
  return async (request: Request) => {
    const raw = new URL(request.url).pathname;
    const path = unquotePath(raw, false);
    const safePath = unquotePath(raw, true);
    const route = find(table, request.method, safePath);
    let response: Response;
    try {
      const refused = guard(request, path, origin);
      if (refused) return refused;
      const endpoint = route && contracts.get(route.key);
      if (endpoint) requests.set(request, endpoint);
      response = route ? await route.handler(request, route.params) : unrouted(table, safePath);
      if (endpoint) checkResponse(request, endpoint, response);
    } catch (error) {
      if (error instanceof HttpError) response = error.response;
      else if (error instanceof BadRequestError || error instanceof ValueError) response = json(ApiError.parse({ error: error.message }), 400);
      else if (error instanceof LinkConnectionError) response = json(ApiError.parse({ error: "Nako is offline right now" }), 503);
      else if (error instanceof GatewayTimeoutError) return gatewayTimeout();
      else if (error instanceof DropConnection) throw error;
      else return serverError(request);
    }
    if (request.method === "HEAD" && !response.headers.has("Date")) response.headers.set("Date", new Date().toUTCString());
    return secure(path, response);
  };
}

export type SocketPeer = { send(text: string): number; close(code?: number, reason?: string): void; terminate(): void; readonly readyState: number };
export interface NativeSocket {
  open(peer: SocketPeer): void | Promise<void>;
  message(data: string | Buffer): void | Promise<void>;
  closed(): void;
}
export class SocketUpgrade extends Response {
  constructor(readonly socket: NativeSocket) {
    super(null, { status: 200 });
  }
}
