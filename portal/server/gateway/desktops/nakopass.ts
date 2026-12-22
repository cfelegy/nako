/**
 * Nakopass in hosted desktop Chrome: the extension is loaded over CDP each time Chrome starts and
 * gets this desktop's vault token. The token lives in the desktop's folder, so it outlasts Portal
 * and gateway restarts and goes away when the desktop stops or is deleted.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import type { Desktop, DesktopManager } from "./manager.ts";

export const EXTENSION_ID = "cmiedggglgmacmboadhgdcainnfkiego";
export const DESKTOP_TOKEN_PREFIX = "desk_";
const EXTENSION_DIR = resolve(import.meta.dir, "../../../../extensions/nako-passkeys");
const FILE = "nakopass-token";
const OWNER = "nakopass-owner";

const tokenPath = (manager: DesktopManager, d: Pick<Desktop, "name">) => join(manager.root, d.name, FILE);

/** An owner's own turn, not a coworker, guest, work or background job turn. */
export function ownerCall(call: ToolContext) {
  return call.accountId === "default" && !call.restricted && !call.coworker && !call.coworkerAccess && !call.work && !call.checkJob;
}

/** Only desktops an owner opened get Nakopass. Older desktops get the mark on their next owner open. */
export function markVaultDesktop(manager: DesktopManager, d: Pick<Desktop, "name">) {
  writeFileSync(join(manager.root, d.name, OWNER), "", { mode: 0o600 });
}

export function vaultDesktop(manager: DesktopManager, d: Pick<Desktop, "name">) {
  return existsSync(join(manager.root, d.name, OWNER));
}

/** A desktop holding the owner's vault is the owner's alone. */
export function assertVaultDesktopAccess(manager: DesktopManager, d: Pick<Desktop, "name">, call: ToolContext) {
  if (vaultDesktop(manager, d) && !ownerCall(call)) throw new Error(`${d.name} holds the owner's Nakopass and is only for owner chats`);
}

function saved(manager: DesktopManager, d: Pick<Desktop, "name">) {
  try { return readFileSync(tokenPath(manager, d), "utf8").trim(); } catch { return null; }
}

/** The desktop's vault token, made on first use after it starts. */
export function desktopVaultToken(manager: DesktopManager, d: Desktop) {
  const current = saved(manager, d);
  if (current) return current;
  const token = `${DESKTOP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  writeFileSync(tokenPath(manager, d), token, { mode: 0o600 });
  return token;
}

export function dropDesktopVaultToken(manager: DesktopManager, d: Pick<Desktop, "name">) {
  rmSync(tokenPath(manager, d), { force: true });
}

/** Whether the token belongs to a running desktop an owner opened. */
export async function checkDesktopVaultToken(manager: DesktopManager, token: string) {
  const given = Buffer.from(token);
  for (const d of manager.list()) {
    const expected = Buffer.from(saved(manager, d) ?? "");
    if (!vaultDesktop(manager, d) || expected.length !== given.length || !timingSafeEqual(expected, given)) continue;
    return (await manager.status(d)).state !== "stopped";
  }
  return false;
}

/** The loopback address of Portal's public listener, which the extension already may fetch. */
export function portalLoopback(portalDir: string) {
  try {
    const { port } = z.object({ port: z.number().int().min(1).max(65535) }).parse(JSON.parse(readFileSync(join(portalDir, "server.json"), "utf8")));
    return `http://127.0.0.1:${port}`;
  } catch {
    return null;
  }
}

type Reply = { id?: number; result?: Record<string, unknown>; error?: { message: string } };

async function browser(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", () => rej(new Error("CDP websocket failed to open")), { once: true });
  });
  let seq = 0;
  const pending = new Map<number, (reply: Reply) => void>();
  ws.addEventListener("message", ev => {
    const reply = JSON.parse(String(ev.data)) as Reply;
    if (reply.id !== undefined) pending.get(reply.id)?.(reply);
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => new Promise<Record<string, unknown>>((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timed out`)); }, 15_000);
    pending.set(id, reply => {
      clearTimeout(timer);
      pending.delete(id);
      if (reply.error) rej(new Error(`${method}: ${reply.error.message}`));
      else res(reply.result ?? {});
    });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { send, close: () => ws.close() };
}

/** Loads the extension when this Chrome lacks it and stores the Portal address and token in it. */
export async function provisionNakopass(wsUrl: string, values: { portalUrl: string; vaultToken: string }) {
  const cdp = await browser(wsUrl);
  try {
    // A hidden extension page writes storage like the extension itself; Chrome has no tab to show.
    const write = async () => {
      const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/manifest.json`, background: true, hidden: true });
      try {
        const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        // The page starts blank; the extension's APIs appear once it has navigated.
        for (let i = 0; i < 20; i++) {
          const { result } = await cdp.send("Runtime.evaluate", {
            expression: `globalThis.chrome?.storage ? chrome.storage.local.set(${JSON.stringify(values)}).then(() => true) : location.protocol === "chrome-extension:" ? false : null`,
            awaitPromise: true, returnByValue: true,
          }, String(sessionId));
          const value = (result as { value?: unknown } | undefined)?.value;
          if (value !== null) return value === true;
          await Bun.sleep(100);
        }
        return false;
      } finally {
        await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
      }
    };
    if (await write()) return;
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: EXTENSION_DIR });
    if (id !== EXTENSION_ID) throw new Error(`Nakopass loaded as ${String(id)}`);
    if (!await write()) throw new Error("Nakopass storage is not writable");
  } finally {
    cdp.close();
  }
}
