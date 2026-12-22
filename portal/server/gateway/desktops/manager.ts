/**
 * Each desktop runs a Wayland session, Chrome and a Waymote viewer in a systemd user service.
 * Its folder holds a Chrome profile and the service's `env` file, including the chat owner
 * and last use so idle desktops and desktops of finished chats can be closed.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { run } from "../../../../agent/src/tools/shared.ts";
import { dropDesktopVaultToken } from "./nakopass.ts";
import { canUpgrade, captureCommand, hasDesktopGrant, lockSeat, privacy, privateAccess, privateDisplay, privateHost, resume, sharedGeneration } from "./privacy.ts";

export type DesktopsConfig = {
  root?: string;
  /** Socket names are published in $XDG_RUNTIME_DIR/<prefix>-<name>.wl. */
  unit_prefix?: string;
  /** Host service prefix for new desktops. `<service>@<name>.service` reads the desktop env file. */
  wayland_service?: string;
  /** Viewer link template; `{name}` and `{port}` are filled in. Unset means the loopback viewer address. */
  viewer_url?: string;
  /** Command run after a desktop starts to publish its viewer (e.g. a reverse proxy alias); `{name}` and `{port}` are filled in. */
  expose_command?: string;
  /** Command run when a desktop is purged to take its viewer down again. */
  unexpose_command?: string;
  /** Minutes a chat's desktop may sit unused before it is stopped. 0 turns idle stops off. */
  idle_minutes?: number;
  /** Stream ports start at port_base + 1, viewers at port_base + max_slots + 1, CDP at port_base + 2 * max_slots + 1. */
  port_base?: number;
  max_slots?: number;
};

export const desktopLabels = z.object({
  task: z.string().trim().min(1).max(120).refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), "Use a single line").optional(),
  stack: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/).optional(),
});
type DesktopLabels = z.infer<typeof desktopLabels>;
type DesktopUse = Pick<ToolContext, "sessionId" | "chatId" | "accountId" | "platform">;
type OpenOptions = DesktopLabels & { createOnly?: boolean; use?: DesktopUse };

function chatKey(platform: string, chat: string) {
  return createHash("sha256").update(JSON.stringify([platform, chat])).digest("hex");
}

export type Desktop = {
  name: string;
  instance?: string;
  kind: string;
  streamPort: number | null;
  viewerPort: number;
  cdpPort: number;
  owner: string | null;
  task?: string | null;
  stack?: string | null;
  pinned?: boolean;
  createdAt: number | null;
  lastUsed: number | null;
  target: string;
};

export type DesktopState = "running" | "starting" | "stopped";

export type DesktopStatus = Desktop & {
  state: DesktopState;
  /** Unix seconds the desktop's target came up; null while stopped. */
  since: number | null;
  viewer: string;
  cdp: string;
};

export const DEFAULT_IDLE_MINUTES = 120;
const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function desktopName(name: string): string {
  if (!NAME.test(name)) throw new Error("desktop names are lowercase letters, digits and dashes, up to 31 characters");
  return name;
}

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

const num = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

function lockAlive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, "utf8").trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function portFree(port: number): Promise<boolean> {
  try {
    const server = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

async function reachable(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function fill(template: string, d: Pick<Desktop, "name" | "viewerPort">): string {
  return template.replaceAll("{name}", d.name).replaceAll("{port}", String(d.viewerPort));
}

const previews = new Map<string, Promise<string | null>>();

// A missing socket must never capture the host display instead.
export function waylandEnv(d: Desktop, prefix: string) {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (!dir) throw new Error("XDG_RUNTIME_DIR is not set");
  const socket = readFileSync(join(dir, `${prefix}-${d.name}.wl`), "utf8").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(socket)) throw new Error(`Invalid Wayland socket for ${d.name}`);
  return { WAYLAND_DISPLAY: socket, WAYLAND_SOCKET: undefined };
}

export function grim(d: Desktop, prefix: string, ...args: string[]) {
  const env = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, ...waylandEnv(d, prefix) };
  return captureCommand(d, ["grim", ...args], env);
}

async function capturePreview(d: Desktop, prefix: string): Promise<string | null> {
  const generation = sharedGeneration(d);
  // Some distros build grim without JPEG support.
  const { cmd, env } = grim(d, prefix, "-s", "0.25", "-t", "png", "-");
  const maxBuffer = 1024 * 1024;
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "ignore", timeout: 2_000, killSignal: "SIGKILL", maxBuffer });
  const [bytes, code] = await Promise.all([Bun.readableStreamToBytes(proc.stdout), proc.exited]);
  if (code !== 0 || !bytes.length || bytes.length > maxBuffer) return null;
  const image = new Bun.Image(bytes);
  const { width, height } = await image.metadata();
  const thumbnail = width <= 480 && height <= 480 ? image : image.resize(480, 480, { fit: "inside" });
  const resized = await thumbnail.jpeg({ quality: 65 }).buffer();
  return generation === sharedGeneration(d) && resized.length <= 128 * 1024 ? resized.toString("base64") : null;
}

export class DesktopManager {
  readonly root: string;
  readonly service: string;
  readonly prefix: string;
  readonly config: DesktopsConfig;
  readonly #portBase: number;
  readonly #maxSlots: number;

  constructor(config: DesktopsConfig = {}, rootHome = join(homedir(), ".nako-bun")) {
    this.config = config;
    this.root = config.root ?? join(rootHome, "desktops");
    this.service = config.wayland_service ?? "nako-waydesk";
    this.prefix = config.unit_prefix ?? "nako-desk";
    this.#portBase = config.port_base ?? 16000;
    this.#maxSlots = config.max_slots ?? 400;
  }

  get idleSeconds(): number {
    return (this.config.idle_minutes ?? DEFAULT_IDLE_MINUTES) * 60;
  }

  #dir(name: string) {
    return join(this.root, desktopName(name));
  }

  #envPath(name: string) {
    return join(this.#dir(name), "env");
  }

  read(name: string): Desktop | null {
    const path = this.#envPath(name);
    if (!existsSync(path)) return null;
    const env = parseEnv(readFileSync(path, "utf8"));
    const kind = env.KIND;
    if (kind !== "wayland" && kind !== "hypr") return null;
    const task = env.DESK_TASK_B64 ? Buffer.from(env.DESK_TASK_B64, "base64url").toString() : undefined;
    return {
      name,
      kind,
      instance: z.uuid().safeParse(env.DESK_ID).data,
      streamPort: num(env.STREAM_PORT),
      viewerPort: num(env.VIEWER_PORT) ?? num(env.STREAM_WEB_PORT) ?? 0,
      cdpPort: num(env.CDP_PORT) ?? 0,
      owner: env.OWNER_SESSION || null,
      task: desktopLabels.shape.task.safeParse(task).data ?? null,
      stack: desktopLabels.shape.stack.safeParse(env.DESK_STACK).data ?? null,
      pinned: env.PINNED === "1",
      createdAt: num(env.CREATED_AT),
      lastUsed: num(env.LAST_USED),
      target: env.TARGET || `${this.service}@${name}.service`,
    };
  }

  /** Rewrites only the given keys of a desktop's env file, keeping everything else (main's stream settings, say). */
  #update(name: string, values: Record<string, string | null>) {
    const path = this.#envPath(name);
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "") : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of lines) {
      const key = /^([A-Z_][A-Z0-9_]*)=/.exec(line)?.[1];
      if (key && key in values) {
        seen.add(key);
        if (values[key] !== null) out.push(`${key}=${values[key]}`);
      } else out.push(line);
    }
    for (const [key, value] of Object.entries(values)) if (!seen.has(key) && value !== null) out.push(`${key}=${value}`);
    const temp = `${path}.${crypto.randomUUID()}`;
    writeFileSync(temp, `${out.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  }

  names(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME.test(e.name) && existsSync(join(this.root, e.name, "env")))
      .map((e) => e.name)
      .toSorted();
  }

  list(): Desktop[] {
    return this.names().flatMap((n) => this.read(n) ?? []);
  }

  viewerUrl(d: Desktop): string {
    const own = parseEnv(readFileSync(this.#envPath(d.name), "utf8")).VIEWER_URL;
    if (own) return own;
    if (this.config.viewer_url) return fill(this.config.viewer_url, d);
    return `http://127.0.0.1:${d.viewerPort}/`;
  }

  viewerInstance(d: Desktop) {
    // Older profiles predate DESK_ID. Their directory outlives rewrites of env, but not purge.
    if (d.instance) return d.instance;
    const { ino, birthtimeNs } = statSync(this.#dir(d.name), { bigint: true });
    return `${ino}:${birthtimeNs}`;
  }

  async status(d: Desktop): Promise<DesktopStatus> {
    const res = await run(["systemctl", "--user", "show", "-p", "ActiveState", "-p", "ActiveEnterTimestamp", "--timestamp=unix", d.target]);
    const props = parseEnv(res.stdout.replaceAll(/^(\w+)=/gm, (_, k: string) => `${k.toUpperCase()}=`));
    const active = props.ACTIVESTATE === "active" || props.ACTIVESTATE === "activating";
    const since = active ? num(props.ACTIVEENTERTIMESTAMP?.replace(/^@/, "")) : null;
    const cdp = `http://127.0.0.1:${d.cdpPort}`;
    const state: DesktopState = !active ? "stopped" : (await reachable(`${cdp}/json/version`)) ? "running" : "starting";
    return { ...d, instance: this.viewerInstance(d), state, since, viewer: this.viewerUrl(d), cdp };
  }

  async statuses(): Promise<DesktopStatus[]> {
    return Promise.all(this.list().map((d) => this.status(d)));
  }

  /** Holds the root's allocation lock while `fn` runs, so two chats never get the same slot. */
  async #locked<T>(fn: () => Promise<T>): Promise<T> {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, ".lock");
    for (let i = 0; ; i++) {
      try {
        const fd = openSync(lock, "wx");
        writeSync(fd, String(process.pid));
        closeSync(fd);
        break;
      } catch {
        if (!lockAlive(lock)) {
          rmSync(lock, { force: true });
          continue;
        }
        if (i > 100) throw new Error(`desktop allocation lock ${lock} is held`);
        await Bun.sleep(100);
      }
    }
    try {
      return await fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* already gone */
      }
    }
  }

  async #allocate(name: string, owner: string | null, { task, stack }: DesktopLabels): Promise<Desktop> {
    const ports = new Set(this.list().flatMap((d) => [d.streamPort, d.viewerPort, d.cdpPort]));
    for (let i = 1; i <= this.#maxSlots; i++) {
      const stream = this.#portBase + i;
      const viewer = this.#portBase + this.#maxSlots + i;
      const cdp = this.#portBase + 2 * this.#maxSlots + i;
      if ([stream, viewer, cdp].some((p) => ports.has(p))) continue;
      if (!(await portFree(stream)) || !(await portFree(viewer)) || !(await portFree(cdp))) continue;
      const dir = this.#dir(name);
      mkdirSync(dir, { mode: 0o700 });
      const now = String(Math.floor(Date.now() / 1000));
      const guarded = name !== "main" && privateHost(this);
      if (guarded) writeFileSync(join(dir, "private-seat"), "", { mode: 0o600 });
      this.#update(name, {
        DESK_NAME: name,
        DESK_ID: crypto.randomUUID(),
        KIND: "wayland",
        TARGET: `${guarded ? "nako-private" : this.service}@${name}.service`,
        STREAM_PORT: String(stream),
        VIEWER_PORT: String(viewer),
        CDP_PORT: String(cdp),
        PROFILE: join(dir, "chrome-profile"),
        CREATED_AT: now,
        LAST_USED: now,
        OWNER_SESSION: task ? null : owner,
        DESK_TASK_B64: task ? Buffer.from(task).toString("base64url") : null,
        DESK_STACK: stack ?? null,
      });
      return this.read(name)!;
    }
    throw new Error(`no free desktop slot (${this.#maxSlots} max)`);
  }

  async #systemctl(...args: string[]) {
    const res = await run(["systemctl", "--user", ...args], { timeoutMs: 60_000 });
    if (res.exitCode !== 0) throw new Error(`systemctl --user ${args.join(" ")}: ${res.stderr.trim() || res.stdout.trim()}`);
  }

  async #resolve(name: string, owner: string | null, options: OpenOptions): Promise<Desktop> {
    const { task, stack } = desktopLabels.parse(options);
    const d = this.read(name);
    if (!d) {
      if (options.createOnly === false) throw new Error("No desktop with that name");
      if (existsSync(this.#envPath(name))) throw new Error(`${name} is unsupported. Only Wayland desktops can be opened.`);
      if (name === "web" || existsSync(this.#dir(name))) throw new Error(`Desktop name "${name}" is reserved; choose another name`);
      return this.#allocate(name, owner, { task, stack });
    }
    if (options.createOnly) throw new Error(`Desktop "${name}" already exists`);
    if (owner && !task && owner !== d.owner) throw new Error(`${name} doesn't belong to this chat`);
    if (task && (d.pinned || d.owner || d.task !== task)) throw new Error(`${name} doesn't belong to task "${task}"`);
    if (stack && d.stack !== stack) {
      if (d.stack || d.pinned || (!owner && !task)) throw new Error(`Cannot attach ${name} to stack "${stack}"; open with the matching task or choose a different desktop`);
      this.#update(name, { DESK_STACK: stack });
      d.stack = stack;
    }
    return d;
  }

  // Explicit host-side opt-in only. Never bless an old browser profile as
  // private: the seat service creates a clean profile when first started.
  async enablePrivateSignIn(name: string) {
    return this.#locked(async () => {
      const d = this.read(name);
      if (!d || !canUpgrade(this, d)) throw new Error("Choose an older, unpinned Waydesk desktop on a private sign-in host.");
      const release = lockSeat(this, d);
      if (!release) throw new Error("Private sign-in unavailable.");
      try {
        const state = await run(["systemctl", "--user", "show", "--all", "-p", "LoadState,ActiveState,Job", d.target], { timeoutMs: 5000 });
        const props = state.stdout.split("\n");
        if (state.exitCode || !props.includes("LoadState=loaded") || !props.includes("ActiveState=inactive") || !props.includes("Job=")) {
          throw new Error("Stop the desktop first.");
        }
        const dir = this.#dir(name);
        const profile = join(dir, "chrome-profile");
        const env = parseEnv(readFileSync(this.#envPath(name), "utf8"));
        const ports = [d.streamPort ?? 0, d.viewerPort, d.cdpPort];
        if (env.DESK_NAME !== name || env.PROFILE !== profile || realpathSync(profile) !== profile ||
            !statSync(profile).isDirectory() || !env.VIEWER_PORT || new Set(ports).size !== 3 ||
            ports.some(p => p < 1024 || p > 65535)) throw new Error("Unsupported desktop layout.");
        for (const port of ports) if (!await portFree(port)) throw new Error("Desktop ports still in use.");
        const backup = mkdtempSync(join(this.root, `.before-private-${name}-`));
        const previous = join(backup, "chrome-profile");
        const marker = join(dir, "private-seat");
        writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
        try {
          renameSync(profile, previous);
          try {
            this.#update(name, { DESK_ID: crypto.randomUUID(), TARGET: `nako-private@${name}.service` });
          } catch (error) {
            renameSync(previous, profile);
            throw error;
          }
        } catch (error) {
          unlinkSync(marker);
          throw error;
        }
        return previous;
      } finally { release(); }
    });
  }

  /** Creates the desktop when it doesn't exist, starts it, publishes its viewer and waits for Chrome. */
  async open(name: string, owner: string | null, options: OpenOptions = {}): Promise<DesktopStatus> {
    desktopName(name);
    const d = await this.#locked(() => this.#resolve(name, owner, options));
    const release = lockSeat(this, d);
    try {
      await this.#systemctl("start", d.target);
      const state = privacy(d);
      if (state && !state.shared) await resume(d, state.generation);
    } finally { release?.(); }
    this.touch(name, options.use);
    const ownViewer = Boolean(parseEnv(readFileSync(this.#envPath(name), "utf8")).VIEWER_URL);
    if (this.config.expose_command && !ownViewer) await run(fill(this.config.expose_command, d).split(/\s+/).filter(Boolean), { timeoutMs: 30_000 }).catch(() => null);
    for (let i = 0; i < 60 && !(await reachable(`http://127.0.0.1:${d.cdpPort}/json/version`)); i++) await Bun.sleep(500);
    return this.status(d);
  }

  /** Marks the desktop as used now, which pushes back its idle stop. */
  touch(name: string, use?: DesktopUse) {
    const d = this.read(name);
    if (!d) return;
    this.#metadata(d, { LAST_USED: String(Math.floor(Date.now() / 1000)) });
    if (!use) return;
    // Lives with the allocation, so deletion and reuse of a name never inherit chat links.
    const key = chatKey(use.platform ?? "portal", use.chatId ?? use.sessionId);
    writeFileSync(join(this.#dir(name), `chat-${key}`), "used", { mode: 0o600 });
  }

  /** The chat's desktops, and the one it used last since that desktop started. */
  async forChat(platform: string, chat: string, session: string, capture = false, chats?: ChatLiveness) {
    const marker = `chat-${chatKey(platform, chat)}`;
    const matches: Desktop[] = [];
    for (const d of this.list()) {
      if (d.owner === session || existsSync(join(this.#dir(d.name), marker))) matches.push(d);
      // Older chat-owned desktops predate the marker and can belong to a previous thread.
      else if (d.owner && (await chats?.live(d.owner))?.id === session) matches.push(d);
    }
    const rows = await Promise.all(matches.map(d => this.status(d)));
    // The marker links the chat for good; it only counts as a use until the desktop stops.
    const used = (d: DesktopStatus) => {
      const use = statSync(join(this.#dir(d.name), marker), { throwIfNoEntry: false });
      return use?.size && d.state !== "stopped" && use.mtimeMs / 1000 >= Math.floor(d.since ?? 0) ? use.mtimeMs : null;
    };
    const desk = rows.filter(d => used(d) !== null).toSorted((a, b) => used(b)! - used(a)!)[0];
    if (!desk) return { rows, active: null, preview: null };

    const preview = capture && desk.state === "running" ? await this.preview(desk.name) : null;
    // A deletion or a new desktop under this name invalidates even an in-flight frame.
    const now = this.read(desk.name);
    const current = now && this.viewerInstance(now) === desk.instance && used(desk) !== null;
    return { rows, active: current ? desk.name : null, preview: current ? preview : null };
  }

  setOwner(name: string, owner: string | null) {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    if (d.task || d.pinned) throw new Error(`${name} is persistent`);
    this.#metadata(d, { OWNER_SESSION: owner });
  }

  // Outside the allocation lock a legacy env rewrite must never race an
  // upgrade and restore the old target after the profile has moved.
  #metadata(d: Desktop, values: Record<string, string | null>) {
    const release = canUpgrade(this, d) ? lockSeat(this, d) : undefined;
    try { this.#update(d.name, values); }
    finally { release?.(); }
  }

  async stop(name: string): Promise<void> {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    const release = lockSeat(this, d);
    try { await this.#systemctl("stop", d.target); }
    finally { release?.(); }
    dropDesktopVaultToken(this, d);
    for (const file of readdirSync(this.#dir(name))) if (file.startsWith("chat-")) writeFileSync(join(this.#dir(name), file), "");
  }

  /** Stops the desktop and deletes its folder, Chrome profile included. */
  async purge(name: string, expectedOwner?: string): Promise<void> {
    await this.#locked(async () => {
      const d = this.read(name);
      if (!d) throw new Error(`no desktop ${name}`);
      if (d.pinned) throw new Error(`${name} is pinned`);
      if (expectedOwner && (d.task || d.owner !== expectedOwner)) throw new Error(`${name} no longer belongs to this chat`);
      await this.stop(name);
      if (this.config.unexpose_command) await run(fill(this.config.unexpose_command, d).split(/\s+/).filter(Boolean), { timeoutMs: 30_000 }).catch(() => null);
      rmSync(this.#dir(name), { recursive: true, force: true });
    });
  }

  /** Share concurrent captures but never cache a frame or reset the idle timer. */
  async preview(name: string): Promise<string | null> {
    const d = this.read(name);
    if (!d) return null;
    let generation;
    try { generation = sharedGeneration(d); } catch { return null; }
    const key = `${this.#envPath(name)}:${d.instance ?? "legacy"}:${generation}`;
    const pending = previews.get(key);
    if (pending) return pending;
    const frame = capturePreview(d, this.prefix).catch(() => null).finally(() => previews.delete(key));
    previews.set(key, frame);
    return frame;
  }

  async screenshot(name: string, out: string, privateSession?: string): Promise<string> {
    const d = this.read(name);
    if (!d) throw new Error(`no desktop ${name}`);
    const held = privateAccess(this, d, privateSession);
    if (held) {
      const bin = Bun.which("grim") ?? "grim";
      const res = await run([bin, "-t", "png", out], { env: privateDisplay(d), timeoutMs: 30_000 });
      if (res.exitCode !== 0 || !held.check()) throw new Error("Desktop capture unavailable");
      return out;
    }
    const generation = sharedGeneration(d);
    const { cmd, env } = grim(d, this.prefix, "-t", "png", out);
    const res = await run(cmd, { env, timeoutMs: 30_000 });
    if (res.exitCode !== 0 || generation !== sharedGeneration(d)) throw new Error("Desktop capture unavailable");
    return out;
  }
}

export type ChatLiveness = {
  /** The chat's live session after following handoffs; null when finished, undefined for a non-owner chat. */
  live(sessionId: string): Promise<{ id: string } | null | undefined>;
  /** Unix seconds of the chat's newest message. */
  lastActivity(sessionId: string): Promise<number | null>;
};

export async function assertDesktopAccess(d: Desktop, sessionId: string, chats?: Pick<ChatLiveness, "live">, manager?: DesktopManager) {
  if (manager && hasDesktopGrant(manager, d, sessionId)) return;
  if (d.owner && d.owner !== sessionId && (await chats?.live(d.owner))?.id !== sessionId) {
    throw new Error(`${d.name} belongs to another chat`);
  }
}

export type ReapResult = { stopped: string[]; purged: string[] };

/**
 * Closes chat-owned desktops: purges ones whose chat ended or was archived, stops ones idle past the
 * limit. Desktops nobody owns are left alone.
 */
export async function reapDesktops(manager: DesktopManager, chats: ChatLiveness, now = Date.now() / 1000): Promise<ReapResult> {
  const result: ReapResult = { stopped: [], purged: [] };
  for (const d of manager.list()) {
    if (!d.owner || d.task || d.pinned) continue;
    const live = await chats.live(d.owner);
    if (live === undefined) continue;
    if (!live) {
      await manager.purge(d.name, d.owner).then(() => result.purged.push(d.name), (e: unknown) => console.error(`desktops: couldn't purge ${d.name}`, e));
      continue;
    }
    if (manager.idleSeconds <= 0) continue;
    const last = Math.max(d.lastUsed ?? 0, d.createdAt ?? 0, (await chats.lastActivity(live.id)) ?? 0);
    if (now - last < manager.idleSeconds) continue;
    if ((await manager.status(d)).state === "stopped") continue;
    await manager.stop(d.name).then(() => result.stopped.push(d.name), (e: unknown) => console.error(`desktops: couldn't stop ${d.name}`, e));
  }
  return result;
}
