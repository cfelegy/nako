import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { isRecord } from "../../../../agent/src/errors.ts";
import type { SecretsVault } from "../../../../agent/src/vault/vault.ts";
import { CodeWorker, CodeWorkerPool, type ToolHandler } from "../../../../agent/src/tools/execute_code.ts";
import type { ContentPart, ToolContext } from "../../../../agent/src/providers/types.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { headTail, watchJob, which } from "../../../../agent/src/tools/shared.ts";
import { redactLogin, workEnvironment } from "../../../../agent/src/tools/work-env.ts";

type Target = { id: string; type: string; url: string; title: string; webSocketDebuggerUrl: string };

/** Minimal Chrome DevTools Protocol driver: one page connection at a time, Chrome launched on demand. */
export class CdpBrowser {
  #endpoint: string;
  readonly #dynamic: boolean;
  readonly #desktop: boolean;
  readonly #profileDir: string;
  readonly #chromePath: string | undefined;
  #ws: WebSocket | null = null;
  readonly #closed = new AbortController();
  readonly #sockets = new Set<WebSocket>();
  #targetId: string | null = null;
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly #waiters = new Map<string, Set<() => void>>();
  #launched: ReturnType<typeof Bun.spawn> | null = null;

  constructor(options: { endpoint?: string; rootHome: string; chromePath?: string; desktop?: boolean; scope?: string }) {
    this.#desktop = Boolean(options.desktop);
    this.#endpoint = (options.endpoint ?? "http://127.0.0.1:9222").replace(/\/$/, "");
    this.#dynamic = !!options.scope && !this.#desktop;
    const profile = options.scope ? `chrome-${createHash("sha256").update(options.scope).digest("hex")}` : "chrome-profile";
    this.#profileDir = join(options.rootHome, "browser", profile);
    this.#chromePath = options.chromePath;
  }

  async #http<T>(path: string, method = "GET"): Promise<T> {
    const res = await fetch(`${this.#endpoint}${path}`, { method, signal: this.#closed.signal });
    if (!res.ok) throw new Error(`CDP ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async #reachable(): Promise<boolean> {
    try {
      await this.#http("/json/version");
      return true;
    } catch {
      return false;
    }
  }

  #findChrome() {
    let chrome = this.#chromePath ?? ["google-chrome", "chromium", "chromium-browser", "google-chrome-stable"].map(which).find(Boolean);
    if (!chrome) {
      for (const root of [join(this.#profileDir, "..", "..", "tools"), join(homedir(), ".nako", "tools"), join(homedir(), ".hermes", "tools")]) {
        if (!existsSync(root)) continue;
        for (const entry of readdirSync(root).toSorted().toReversed()) {
          if (!entry.startsWith("chromium")) continue;
          const candidate = join(root, entry, "chrome-linux64", "chrome");
          if (existsSync(candidate)) {
            chrome = candidate;
            break;
          }
        }
        if (chrome) break;
      }
    }
    return chrome;
  }

  async #ensureChrome(): Promise<void> {
    if ((!this.#dynamic || this.#launched?.exitCode === null) && await this.#reachable()) return;
    if (this.#desktop) throw new Error("Desktop Chrome is not reachable. Open the desktop first.");
    const chrome = this.#findChrome();
    if (!chrome) throw new Error(`No Chrome reachable at ${this.#endpoint} and none installed to launch`);
    const port = this.#dynamic ? "0" : new URL(this.#endpoint).port || "9222";
    const portFile = join(this.#profileDir, "DevToolsActivePort");
    if (this.#dynamic) rmSync(portFile, { force: true });
    mkdirSync(this.#profileDir, { recursive: true });
    this.#launched = Bun.spawn(
      [chrome, "--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${this.#profileDir}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
      { stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 100; i++) {
      if (this.#dynamic) {
        const active = existsSync(portFile) && readFileSync(portFile, "utf8").split("\n")[0];
        if (!active || !/^\d+$/.test(active)) { await Bun.sleep(100); continue; }
        this.#endpoint = `http://127.0.0.1:${active}`;
      }
      if (await this.#reachable()) return;
      await Bun.sleep(100);
    }
    throw new Error("Chrome did not open its DevTools port");
  }

  async #attach(target: Target): Promise<void> {
    this.#ws?.close();
    this.#closed.signal.throwIfAborted();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    this.#sockets.add(ws);
    ws.addEventListener("close", () => this.#sockets.delete(ws));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("close", () => reject(new Error("CDP connection closed")), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP websocket failed to open")), { once: true });
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; result?: unknown; error?: { message: string } };
      if (msg.method) {
        for (const fire of this.#waiters.get(msg.method) ?? []) fire();
        this.#waiters.delete(msg.method);
      }
      if (msg.id === undefined) return;
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const p of this.#pending.values()) p.reject(new Error("CDP connection closed"));
      this.#pending.clear();
      if (this.#ws === ws) this.#ws = null;
    });
    this.#ws = ws;
    this.#targetId = target.id;
  }

  async #ensurePage(): Promise<void> {
    if (this.#ws) return;
    await this.#ensureChrome();
    const pages = (await this.#http<Target[]>("/json/list")).filter((t) => t.type === "page" && !t.url.startsWith("chrome-extension://"));
    const target = pages.find((t) => t.id === this.#targetId) ?? pages[0] ?? (await this.#http<Target>("/json/new?about:blank", "PUT"));
    await this.#attach(target);
  }

  async cdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    await this.#ensurePage();
    this.#closed.signal.throwIfAborted();
    const id = ++this.#seq;
    const ws = this.#ws!;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Resolves when the page emits `method`, or after `timeoutMs` (resolving false). */
  #nextEvent(method: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      const fire = () => {
        clearTimeout(timer);
        resolve(true);
      };
      let set = this.#waiters.get(method);
      if (!set) {
        set = new Set();
        this.#waiters.set(method, set);
      }
      set.add(fire);
    });
  }

  async newTab(url = "about:blank"): Promise<Record<string, unknown>> {
    await this.#ensureChrome();
    await this.#attach(await this.#http<Target>("/json/new?about:blank", "PUT"));
    return url === "about:blank" ? this.pageInfo() : this.gotoUrl(url);
  }

  async gotoUrl(url: string): Promise<Record<string, unknown>> {
    await this.cdp("Page.enable");
    const loaded = this.#nextEvent("Page.loadEventFired", 30_000);
    const res = (await this.cdp("Page.navigate", { url })) as { errorText?: string };
    if (res.errorText) throw new Error(`Navigation to ${url} failed: ${res.errorText}`);
    await loaded;
    return this.pageInfo();
  }

  async js(expression: string): Promise<unknown> {
    const res = (await this.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result?.value ?? res.result?.description ?? null;
  }

  async waitForLoad(timeoutS = 15): Promise<boolean> {
    const deadline = Date.now() + timeoutS * 1000;
    while (!this.#closed.signal.aborted && Date.now() < deadline) {
      try {
        if ((await this.js("document.readyState")) === "complete") return true;
      } catch {
        // Navigation in flight; the context is being replaced.
      }
      await Bun.sleep(100);
    }
    return false;
  }

  async pageInfo(): Promise<Record<string, unknown>> {
    return (await this.js(
      "({url: location.href, title: document.title, width: innerWidth, height: innerHeight, scrollY: Math.round(scrollY), pageHeight: document.documentElement.scrollHeight})",
    )) as Record<string, unknown>;
  }

  async screenshot(fullPage = false): Promise<Uint8Array> {
    const res = (await this.cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: fullPage })) as { data: string };
    return Buffer.from(res.data, "base64");
  }

  async viewportFrame(): Promise<{ width: number; height: number; top: number } | null> {
    try {
      const info = await this.js("({ w: outerWidth || innerWidth, h: outerHeight || innerHeight, top: Math.max(0, (outerHeight || innerHeight) - innerHeight) })");
      if (info && typeof info === "object") {
        const { w, h, top } = info as Record<string, unknown>;
        if (typeof w === "number" && typeof h === "number" && typeof top === "number" && w >= 2 && h >= 2) {
          return { width: w, height: h, top };
        }
      }
    } catch { /* ignore when page is navigating */ }
    return null;
  }

  async clickAt(x: number, y: number): Promise<void> {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }

  async fill(selector: string, text: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const found = await this.js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.focus(); if ('value' in el) el.value = ''; const r = el.getBoundingClientRect(); const top = Math.max(0, (outerHeight || innerHeight) - innerHeight); return { x: r.left + r.width / 2, y: r.top + r.height / 2 + top, width: outerWidth || innerWidth, height: outerHeight || innerHeight }; })()`);
    if (!found || typeof found !== "object") throw new Error(`No element matches ${selector}`);
    await this.cdp("Input.insertText", { text });
    const pt = found as Record<string, unknown>;
    if (typeof pt.x === "number" && typeof pt.y === "number" && typeof pt.width === "number" && typeof pt.height === "number") {
      return { x: pt.x, y: pt.y, width: pt.width, height: pt.height };
    }
    return null;
  }

  close(): void {
    this.#closed.abort();
    for (const socket of this.#sockets) socket.close();
    this.#ws = null;
    this.#launched?.kill();
  }
}

const HELPER_PARAMS: Record<string, string[]> = {
  new_tab: ["url"],
  goto_url: ["url"],
  wait_for_load: ["timeout_s"],
  page_info: [],
  js: ["expr"],
  cdp: ["method", "params"],
  click_at_xy: ["x", "y"],
  fill_input: ["selector", "text"],
  capture_screenshot: ["full_page"],
  ensure_real_tab: [],
};

export type BrowserDeps = {
  rootHome: string;
  vault?: SecretsVault;
  endpoint?: string;
  chromePath?: string;
  /** The CDP url of a Nako desktop by name (and marks it used), or null when there is none. */
  desktopEndpoint?: (name: string, ctx: ToolContext) => Promise<{
    endpoint: string;
    instance: string;
    acquire?: () => { release: () => void; disconnect: boolean } | undefined;
    reportPointer?: (x: number, y: number, width: number, height: number) => void;
  } | null>;
};

async function trackBrowserPointer(
  browser: CdpBrowser,
  reportPointer: ((x: number, y: number, width: number, height: number) => void) | undefined,
  x: unknown,
  y: unknown,
) {
  if (!reportPointer || typeof x !== "number" || typeof y !== "number") return;
  const frame = await browser.viewportFrame();
  if (frame) reportPointer(x, y + frame.top, frame.width, frame.height);
}

/** Live browser connections and their code workers, so the host can close them on exit. */
export class BrowserSessions {
  readonly browsers = new Map<string, CdpBrowser>();
  readonly pool = new CodeWorkerPool();

  closeAll(): void {
    this.pool.shutdown();
    for (const b of this.browsers.values()) b.close();
    this.browsers.clear();
  }
}

export function createBrowserTools(deps: BrowserDeps & { sessions?: BrowserSessions }): RegisteredTool[] {
  const sessions = deps.sessions ?? new BrowserSessions();
  const browsers = sessions.browsers;
  const pool = sessions.pool;
  const screenshots = new Map<string, string[]>();
  const workspace = join(deps.rootHome, "browser", "workspace");
  const desktopSessions = new Map<string, string>();
  const browserFor = (session: string, endpoint?: string, scope?: string) => {
    const key = endpoint ? `desktop:${session}` : `browser:${session}`;
    let b = browsers.get(key);
    if (!b) {
      b = new CdpBrowser({ scope, desktop: Boolean(endpoint), endpoint: endpoint ?? deps.endpoint ?? process.env.NAKO_BROWSER_CDP_URL, rootHome: deps.rootHome, chromePath: deps.chromePath });
      browsers.set(key, b);
    }
    return b;
  };

  const browserExec = defineTool({
    name: "browser_exec",
    description:
      "Drive a real Chrome over CDP. `code` runs in a persistent Python (default) or Bun worker with helpers: new_tab(url), goto_url(url), wait_for_load(), page_info(), js(expr), cdp(method, **params), click_at_xy(x, y), fill_input(selector, text), capture_screenshot(). Variables persist per session; files go in the workspace dir (cwd). Screenshots taken come back as images. `desktop` drives the Chrome of a desktop opened with the desktop tool instead of the headless one.",
    parameters: z.object({
      code: z.string().min(1),
      language: z.enum(["python", "bun"]).default("python"),
      session: z.string().regex(/^[\w-]{1,64}$/).default("default"),
      desktop: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/).optional(),
      timeout_s: z.number().int().min(1).max(1800).default(300),
    }),
    execute: async ({ code, language, session: named, desktop, timeout_s }, ctx) => {
      const { env, secrets, fingerprint } = await workEnvironment(ctx);
      const prefix = ctx.work ? `${ctx.work.scope}.` : "";
      let session = prefix + named;
      let acquire;
      let endpoint: string | undefined;
      let reportPointer: ((x: number, y: number, width: number, height: number) => void) | undefined;
      if (desktop) {
        const found = await deps.desktopEndpoint?.(desktop, ctx);
        if (!found) return { error: `no desktop ${desktop}; open it with the desktop tool first` };
        // Names and ports can both be reused after deletion. Keep workers only for this allocation.
        acquire = found.acquire;
        endpoint = found.endpoint;
        reportPointer = found.reportPointer;
        session = `${prefix}desktop.${desktop}-${new URL(endpoint).port}-${found.instance}`;
        const previous = desktopSessions.get(prefix + desktop);
        if (previous && previous !== session) {
          browsers.get(`desktop:${previous}`)?.close();
          browsers.delete(`desktop:${previous}`);
          for (const lang of ["python", "bun"]) {
            pool.reset(`${previous}:${lang}`);
            screenshots.delete(`${previous}:${lang}`);
          }
        }
        desktopSessions.set(prefix + desktop, session);
      }
      const browser = browserFor(session, endpoint, ctx.work ? session : undefined);
      const dir = join(workspace, session);
      mkdirSync(dir, { recursive: true });
      const key = `${session}:${language}`;
      let shots = screenshots.get(key);
      if (!shots) {
        shots = [];
        screenshots.set(key, shots);
      }
      const taken = shots;
      let worker = pool.get(key, fingerprint);
      if (!worker) {
        worker = new CodeWorker({
          language,
          rootHome: deps.rootHome,
          cwd: dir,
          params: HELPER_PARAMS,
          globals: Object.keys(HELPER_PARAMS),
          fingerprint, env: { ...env, NAKO_BROWSER_WORKSPACE: dir },
        });
        pool.set(key, worker);
      }
      const handler: ToolHandler = async (name, args) => {
        switch (name) {
          case "new_tab":
            return browser.newTab(typeof args.url === "string" ? args.url : undefined);
          case "goto_url":
            return browser.gotoUrl(String(args.url));
          case "wait_for_load":
            return browser.waitForLoad(typeof args.timeout_s === "number" ? args.timeout_s : undefined);
          case "page_info":
            return browser.pageInfo();
          case "js":
            return browser.js(String(args.expr));
          case "cdp": {
            const { method, params, ...rest } = args;
            const cdpParams = isRecord(params) ? params : rest;
            const res = await browser.cdp(String(method), cdpParams);
            if (method === "Input.dispatchMouseEvent") await trackBrowserPointer(browser, reportPointer, cdpParams.x, cdpParams.y);
            return res;
          }
          case "click_at_xy": {
            const x = Number(args.x), y = Number(args.y);
            await browser.clickAt(x, y);
            await trackBrowserPointer(browser, reportPointer, x, y);
            return true;
          }
          case "fill_input": {
            const pt = await browser.fill(String(args.selector), String(args.text));
            if (reportPointer && pt) reportPointer(pt.x, pt.y, pt.width, pt.height);
            return true;
          }
          case "capture_screenshot": {
            const png = await browser.screenshot(Boolean(args.full_page));
            const path = join(dir, `screenshot-${Date.now()}.png`);
            writeFileSync(path, png);
            taken.push(path);
            return path;
          }
          case "ensure_real_tab":
            return browser.pageInfo();
          default:
            return { error: `Unknown browser helper ${name}` };
        }
      };
      const lock = acquire?.();
      let outcome;
      try {
        const pending = worker.exec(code, { handler, timeoutMs: timeout_s * 1000, maxToolCalls: 500, signal: ctx.signal });
        watchJob(ctx.checkJob, () => worker.kill(), pending);
        outcome = await pending;
      } finally {
        if (lock?.disconnect) {
          browser.close();
          browsers.delete(`desktop:${session}`);
        }
        lock?.release();
      }
      const vault = deps.vault;
      const redact = (t: string) => redactLogin(vault ? vault.redact(t) : t, secrets);
      const text = JSON.stringify({
        stdout: headTail(redact(outcome.stdout), 50_000).text,
        stderr: redact(outcome.stderr),
        error: outcome.error ? redact(outcome.error) : null,
        workspace: dir,
      });
      const images = shots.splice(0).slice(-3);
      if (images.length === 0) return JSON.parse(text) as unknown;
      const content: ContentPart[] = [{ type: "text", text }];
      for (const path of images) content.push({ type: "image", mimeType: "image/png", base64: Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64") });
      return { content };
    },
  });

  const browserVault = defineTool({
    name: "browser_vault",
    description:
      "Saved secrets for browser forms. list: names and notes only. fill: types a saved secret into the element matching selector on the browser session's current page; the value never enters the conversation.",
    parameters: z.object({
      action: z.enum(["list", "fill"]),
      name: z.string().optional(),
      selector: z.string().optional(),
      session: z.string().default("default"),
    }),
    execute: async ({ action, name, selector, session }, ctx) => {
      if (!deps.vault) return { error: "No secrets vault configured" };
      if (action === "list") {
        return { secrets: deps.vault.list().map((s) => ({ name: s.name, note: s.note, origin: s.origin })) };
      }
      if (!name || !selector) return { error: "fill needs name and selector" };
      const value = deps.vault.get(name);
      if (value === null) return { error: `No secret named ${name}` };
      const key = ctx.work ? `${ctx.work.scope}.${session}` : session;
      await browserFor(key, undefined, ctx.work ? key : undefined).fill(selector, value);
      return { filled: true, name, selector };
    },
  });

  return [browserExec, browserVault];
}
