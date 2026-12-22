import { Database } from "bun:sqlite";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Desktop, DesktopManager } from "./manager.ts";

const helper = (name: string) => join(homedir(), ".local/share/nako-waydesk", name);
const unavailable = () => new Error("Desktop privacy unavailable. Stop and restart this desktop.");

export function privateHost(manager: DesktopManager) {
  if (manager.service !== "nako-waydesk" || manager.prefix !== "nako-desk" || manager.root !== join(homedir(), ".local/share/nako-desks")) return false;
  try {
    for (const file of ["privacy", "capture"]) accessSync(helper(file), constants.X_OK);
    return ["private", "share"].every(unit => existsSync(join(homedir(), `.config/systemd/user/nako-${unit}@.service`)));
  } catch { return false; }
}

function runtime(d: Desktop) {
  const base = process.env.XDG_RUNTIME_DIR;
  if (!base) throw unavailable();
  return join(base, `nako-waydesk-${d.name}`);
}

export function protectedSeat(d: Desktop) {
  return d.target === `nako-private@${d.name}.service`;
}

export function canUpgrade(manager: DesktopManager, d: Desktop) {
  return d.name !== "main" && !d.pinned && d.kind === "wayland" &&
    d.target === `nako-waydesk@${d.name}.service` && privateHost(manager);
}

// Only a legacy seat may skip generation checks. Missing or malformed state
// during a restart, capture failure or sharing transition means no access.
export function privacy(d: Desktop) {
  if (!protectedSeat(d)) return;
  if (!d.instance || d.pinned || d.kind !== "wayland" || d.name === "main") throw unavailable();
  try {
    const dir = runtime(d);
    const match = /^(\S+) (private|shared) ([a-f0-9]{32})\n?$/.exec(readFileSync(join(dir, "privacy"), "utf8"));
    const [id, , stream, viewer, cdp] = readFileSync(join(dir, "identity"), "utf8").trim().split(" ");
    if (match?.[1] === d.instance && id === d.instance && Number(stream) === d.streamPort && Number(viewer) === d.viewerPort && Number(cdp) === d.cdpPort) {
      return { shared: match[2] === "shared", generation: match[3]!, blocked: existsSync(join(dir, "nako-cleanup")) };
    }
  } catch { /* fail closed */ }
  throw unavailable();
}

export function sharedGeneration(d: Desktop) {
  const state = privacy(d);
  if (state && (!state.shared || state.blocked)) throw new Error("Desktop is private. Wait for sign-in to finish or restart the desktop.");
  return state?.generation;
}

function hostEnv() {
  const { XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  return { HOME: homedir(), PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS };
}

type HeldDesktop = {
  instance: string;
  generation: string;
  sessionId: string;
  label: string;
  credentials?: boolean;
  check: () => boolean;
};

const heldDesktops = new Map<string, HeldDesktop>();
const grantedDesktops = new Map<string, Map<symbol, { instance: string; sessionId: string }>>();
const holdKey = (root: string, name: string) => `${root}\0${name}`;

export function activeHold(manager: DesktopManager, d: Desktop) {
  if (!d.instance) return;
  const entry = heldDesktops.get(holdKey(manager.root, d.name));
  if (entry && entry.instance === d.instance && entry.check()) return { label: entry.label, sessionId: entry.sessionId };
}

export function privateAccess(manager: DesktopManager, d: Desktop, sessionId?: string) {
  if (!d.instance || !sessionId) return;
  const entry = heldDesktops.get(holdKey(manager.root, d.name));
  // A sign-in must not grant parallel screenshot or browser tools access to the form.
  if (!entry || entry.credentials || entry.instance !== d.instance || entry.sessionId !== sessionId || !entry.check()) return;
  return { generation: entry.generation, check: entry.check };
}

export function grantDesktopAccess(manager: DesktopManager, d: Desktop, sessionId: string) {
  const key = holdKey(manager.root, d.name);
  const token = Symbol("grant");
  const entry = { instance: d.instance ?? "", sessionId };
  let grants = grantedDesktops.get(key);
  if (!grants) {
    grants = new Map();
    grantedDesktops.set(key, grants);
  }
  grants.set(token, entry);
  return {
    move(next: string) {
      if (grants.get(token) === entry) entry.sessionId = next;
    },
    release() {
      grants.delete(token);
      if (grants.size === 0 && grantedDesktops.get(key) === grants) grantedDesktops.delete(key);
    },
  };
}

export function hasDesktopGrant(manager: DesktopManager, d: Desktop, sessionId?: string) {
  if (!sessionId) return false;
  if (privateAccess(manager, d, sessionId)) return true;
  const grants = grantedDesktops.get(holdKey(manager.root, d.name));
  if (!grants) return false;
  const instance = d.instance ?? "";
  for (const entry of grants.values()) {
    if (entry.instance === instance && entry.sessionId === sessionId) return true;
  }
  return false;
}

export function registerHold(manager: DesktopManager, d: Desktop, entry: Omit<HeldDesktop, "instance">) {
  if (!d.instance) throw unavailable();
  const key = holdKey(manager.root, d.name);
  const record: HeldDesktop = { instance: d.instance, ...entry };
  heldDesktops.set(key, record);
  return {
    move(sessionId: string) {
      if (heldDesktops.get(key) === record) record.sessionId = sessionId;
    },
    release() {
      if (heldDesktops.get(key) === record) heldDesktops.delete(key);
    },
  };
}

// Read the private Wayland display directly while sharing is paused.
export function privateDisplay(d: Desktop) {
  const base = process.env.XDG_RUNTIME_DIR;
  if (!base || !d.streamPort) throw unavailable();
  const socket = readFileSync(join(runtime(d), "display"), "utf8").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(socket)) throw unavailable();
  const dir = join(base, `w${d.streamPort}`);
  const path = realpathSync(join(dir, socket));
  if (path !== join(runtime(d), socket) || !statSync(path).isSocket()) throw unavailable();
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    XDG_RUNTIME_DIR: dir,
    WAYLAND_DISPLAY: socket,
    WAYLAND_SOCKET: undefined,
  };
}

// Scope the entire capture tree, not just the launcher. Don't forward gateway
// credentials or the host service environment to the child.
export function captureCommand(d: Desktop, cmd: string[], env: Record<string, string | undefined>) {
  const generation = sharedGeneration(d);
  if (!generation) return { cmd, env };
  const binary = Bun.which(cmd[0]!);
  if (!binary) throw new Error("Desktop capture unavailable");
  const vars = Object.entries(env).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]);
  return { cmd: [helper("capture"), d.name, d.instance!, generation, "--", "/usr/bin/env", "-i", ...vars, binary, ...cmd.slice(1)], env: hostEnv() };
}

// A lock released by the kernel even when an agent dies during handover.
// A retiring gateway can still be running a browser tool on this allocation.
export function lockSeat(manager: DesktopManager, d: Desktop) {
  if (!protectedSeat(d) && !canUpgrade(manager, d)) return;
  const db = new Database(join(manager.root, d.name, "desktop.lock"), { create: true });
  try {
    db.run("BEGIN EXCLUSIVE");
    const current = manager.read(d.name);
    if (current?.target !== d.target || current.instance !== d.instance) throw unavailable();
    return () => db.close();
  } catch {
    db.close();
    throw new Error("Desktop busy or changed. Try again.");
  }
}

// Hold the desktop's seat lock. Recheck the specific private
// generation so a delayed operation cannot share a replacement desktop.
export async function resume(d: Desktop, expected: string) {
  const state = privacy(d);
  if (!state || state.shared || state.blocked || state.generation !== expected) throw unavailable();
  const child = Bun.spawn([helper("privacy"), "resume", d.name, d.instance!, expected], {
    env: hostEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 25_000,
  });
  if (await child.exited !== 0 || sharedGeneration(d) === expected) throw unavailable();
}

export async function hold(d: Desktop, expected: string, run: (signal: AbortSignal, check: () => boolean, generation: string) => Promise<boolean>) {
  const child = Bun.spawn([helper("privacy"), "hold", d.name, d.instance!, expected], {
    env: hostEnv(), stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const lost = new AbortController();
  void child.exited.then(() => lost.abort());
  let code;
  const timer = setTimeout(() => child.kill(), 25_000);
  try {
    const { value } = await child.stdout.getReader().read();
    if (!value || new TextDecoder().decode(value) !== "private\n") throw unavailable();
    clearTimeout(timer);
    const state = privacy(d);
    if (!state || state.shared || state.blocked || state.generation === expected || lost.signal.aborted) throw unavailable();
    // A crashed gateway must not leave the desktop resumable with a partially filled form.
    const flag = join(runtime(d), "nako-cleanup");
    writeFileSync(flag, "", { flag: "wx", mode: 0o600 });
    const check = () => {
      const current = privacy(d);
      return !lost.signal.aborted && child.exitCode === null && current?.generation === state.generation && !current.shared && current.blocked;
    };
    if (await run(lost.signal, check, state.generation) && check()) unlinkSync(flag);
  } finally {
    clearTimeout(timer);
    const reap = setTimeout(() => child.kill(), 3000);
    try { await child.stdin.end(); }
    finally {
      code = await child.exited;
      clearTimeout(reap);
    }
  }
  if (code !== 0) throw unavailable();
}
