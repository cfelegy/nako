import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Fernet, type FetchLike } from "../api.ts";

const Token = z.object({ token: z.string().min(1), renewAt: z.number() });
type Token = z.output<typeof Token>;
const pending = new Map<string, Promise<Token>>();

async function issue(origin: string, clientId: string, clientSecret: string): Promise<Token> {
  const now = Date.now();
  const res = await fetch(`${origin}/auth/token/application`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (!res.ok) throw new Error(`ERP application sign-in failed (${res.status})`);
  try {
    const { data } = z.object({ data: z.object({ token: z.string().min(1), sessionTtlSeconds: z.number().positive().optional() }) }).parse(await res.json());
    const claims = JSON.parse(Buffer.from(data.token.split(".")[1]!, "base64url").toString());
    const { exp } = z.object({ exp: z.number() }).parse(claims);
    const ttl = Math.min(exp * 1000 - now, (data.sessionTtlSeconds ?? Infinity) * 1000);
    if (ttl <= 0) throw new Error();
    return { token: data.token, renewAt: now + ttl - Math.min(30 * 86400_000, ttl / 10) };
  } catch {
    throw new Error("ERP returned an invalid application token");
  }
}

/** The two transports and manual sync reuse a token across restarts. Changing either credential or the endpoint invalidates it. */
export function applicationFetch(home: string, origin: string, credentials: () => [string | null, string | null], check?: () => Promise<void>): FetchLike {
  const path = join(home, "erp-application.token");
  function access(rejected?: string): Promise<Token> {
    const [id, secret] = credentials();
    if (!id || !secret) throw new Error("Select both ERP application secrets");
    const key = createHash("sha256").update(JSON.stringify([home, origin, id, secret])).digest("base64url");
    const existing = pending.get(key);
    if (existing) return existing;
    const cipher = new Fernet(key);
    if (existsSync(path)) {
      try {
        const saved = Token.parse(JSON.parse(cipher.decrypt(readFileSync(path)).toString()));
        if (saved.token !== rejected && saved.renewAt > Date.now()) return Promise.resolve(saved);
      } catch { /* The credentials changed or the cache was lost. */ }
    }
    const next = issue(origin, id, secret).then((token) => {
      const temp = `${path}.${randomUUID()}`;
      writeFileSync(temp, cipher.encrypt(JSON.stringify(token)), { mode: 0o600 });
      renameSync(temp, path);
      return token;
    }).finally(() => pending.delete(key));
    pending.set(key, next);
    return next;
  }

  return async (url, init) => {
    if (new URL(url).origin !== origin) throw new Error("Unexpected ERP origin");
    const headers = new Headers(init?.headers);
    const send = async ({ token }: Token) => {
      await check?.();
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(url, { ...init, headers, redirect: "error" });
    };
    const current = await access();
    let res = await send(current);
    if (res.status === 401 && (!check || !init?.method || init.method === "GET")) {
      await res.body?.cancel();
      res = await send(await access(current.token));
    }
    if (!res.ok) return new Response(null, { status: res.status });
    return res;
  };
}
