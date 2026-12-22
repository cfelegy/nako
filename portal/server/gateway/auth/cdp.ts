/** Unified lightweight CDP driver scoped to a single desktop Chrome sign-in or passkey run. */
import { z } from "zod";

const TargetSchema = z.object({
  id: z.string(),
  type: z.string(),
  url: z.string(),
  title: z.string().default(""),
  webSocketDebuggerUrl: z.string().optional(),
});

const CdpMessageSchema = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

const RuntimeEvalResultSchema = z.object({
  result: z.object({ value: z.unknown().optional() }).optional(),
  exceptionDetails: z.object({
    text: z.string(),
    exception: z.object({ description: z.string().optional() }).optional(),
  }).optional(),
});

const FrameTreeSchema = z.object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) });
const FrameSchema = z.object({ id: z.string(), loaderId: z.string() });

const NavigateResultSchema = z.object({
  errorText: z.string().optional(),
});

const ClickTextResultSchema = z.object({
  clicked: z.boolean(),
  ambiguous: z.boolean().optional(),
});

export class SignInCdp {
  readonly #endpoint: string;
  readonly #signal?: AbortSignal;
  #ws: WebSocket | null = null;
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly #waiters = new Map<string, Set<() => void>>();
  readonly #listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  constructor(endpoint: string, signal?: AbortSignal) {
    this.#endpoint = endpoint.replace(/\/$/, "");
    this.#signal = signal;
  }

  async #httpJson(path: string, method = "GET"): Promise<unknown> {
    const timeout = AbortSignal.timeout(5000);
    const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;
    const res = await fetch(`${this.#endpoint}${path}`, { method, signal });
    if (!res.ok) throw new Error(`CDP ${path}: HTTP ${res.status}`);
    return res.json();
  }

  async waitUntilReachable(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.#signal?.throwIfAborted();
      try {
        await this.#httpJson("/json/version");
        return;
      } catch {
        await Bun.sleep(100);
      }
    }
    throw new Error("Desktop Chrome is not reachable. Open the desktop first.");
  }

  async connect(preferredUrl?: string): Promise<void> {
    if (this.#ws?.readyState === WebSocket.OPEN) return;
    const rawTargets = await this.#httpJson("/json/list");
    const pages = z.array(TargetSchema).parse(rawTargets).filter(
      (t) => t.type === "page" && t.webSocketDebuggerUrl && !t.url.startsWith("chrome-extension://") && !t.url.startsWith("devtools://"),
    );
    let target: z.infer<typeof TargetSchema> | undefined;
    if (preferredUrl) {
      const wantOrigin = URL.parse(preferredUrl)?.origin;
      if (wantOrigin) target = pages.find((t) => URL.parse(t.url)?.origin === wantOrigin);
    }
    if (!target) {
      target = pages.find((t) => t.url !== "about:blank" && !t.url.startsWith("chrome://")) ?? pages[0];
    }
    if (!target) {
      target = TargetSchema.parse(await this.#httpJson("/json/new?about:blank", "PUT"));
    }
    if (!target.webSocketDebuggerUrl) throw new Error("Desktop Chrome target has no debugger socket");
    await this.#attach(target.webSocketDebuggerUrl);
    await this.cdp("Page.enable").catch(() => undefined);
    await this.cdp("Page.bringToFront").catch(() => undefined);
    await this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  }

  async #attach(wsUrl: string): Promise<void> {
    this.close();
    this.#signal?.throwIfAborted();
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        ws.close();
        reject(new Error("Sign-in cancelled"));
      };
      this.#signal?.addEventListener("abort", abort, { once: true });
      ws.addEventListener("open", () => {
        this.#signal?.removeEventListener("abort", abort);
        resolve();
      }, { once: true });
      ws.addEventListener("close", () => {
        this.#signal?.removeEventListener("abort", abort);
        reject(new Error("CDP connection closed"));
      }, { once: true });
      ws.addEventListener("error", () => {
        this.#signal?.removeEventListener("abort", abort);
        reject(new Error("CDP websocket failed to open"));
      }, { once: true });
    });
    ws.addEventListener("message", (ev) => {
      const parsed = CdpMessageSchema.safeParse(JSON.parse(String(ev.data)));
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.method) {
        for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params ?? {});
        const set = this.#waiters.get(msg.method);
        if (set) {
          for (const fire of set) fire();
          this.#waiters.delete(msg.method);
        }
      }
      if (msg.id === undefined) return;
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const pending of this.#pending.values()) pending.reject(new Error("CDP connection closed"));
      this.#pending.clear();
      if (this.#ws === ws) this.#ws = null;
    });
    this.#ws = ws;
  }

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.#listeners.get(method);
    if (!set) {
      set = new Set();
      this.#listeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.#listeners.delete(method);
    };
  }

  // The connection belongs to one sign-in run. close() removes these listeners.
  async watchMainFrame(timeoutMs: number) {
    const tree = FrameTreeSchema.parse(await this.cdp("Page.getFrameTree", {}, { timeoutMs }));
    const id = tree.frameTree.frame.id;
    let pending: string | undefined;
    let revision = 0;
    let wake: (() => void) | undefined;
    const changed = () => {
      revision++;
      wake?.();
    };
    this.onEvent("Page.frameStartedNavigating", ({ frameId, loaderId, navigationType }) => {
      if (frameId !== id || typeof loaderId !== "string") return;
      // History and fragment updates do not commit a new loader.
      if (navigationType !== "sameDocument" && navigationType !== "historySameDocument") pending = loaderId;
      changed();
    });
    this.onEvent("Page.frameNavigated", ({ frame }) => {
      const parsed = FrameSchema.safeParse(frame);
      if (!parsed.success || parsed.data.id !== id) return;
      // An older document can commit after the next navigation has started.
      if (parsed.data.loaderId === pending) pending = undefined;
      changed();
    });
    this.onEvent("Page.navigatedWithinDocument", ({ frameId }) => {
      if (frameId === id) changed();
    });
    this.onEvent("Page.frameStoppedLoading", ({ frameId }) => {
      if (frameId !== id || !pending) return;
      pending = undefined;
      changed();
    });
    return {
      get revision() { return revision; },
      get pending() { return pending !== undefined; },
      waitForChange(ms: number) {
        return new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
          const timer = setTimeout(done, ms);
          wake = done;
        });
      },
    };
  }

  async cdp(method: string, params: Record<string, unknown> = {}, options: { ignoreAbort?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    if (!options.ignoreAbort) this.#signal?.throwIfAborted();
    const ws = this.#ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("CDP connection closed");
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        reject(new Error("Sign-in cancelled"));
      };
      const timer = setTimeout(() => {
        if (!options.ignoreAbort) this.#signal?.removeEventListener("abort", abort);
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, options.timeoutMs ?? 15_000);
      if (!options.ignoreAbort) this.#signal?.addEventListener("abort", abort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          if (!options.ignoreAbort) this.#signal?.removeEventListener("abort", abort);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          if (!options.ignoreAbort) this.#signal?.removeEventListener("abort", abort);
          reject(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  #nextEvent(method: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiters.get(method)?.delete(fire);
        resolve(false);
      }, timeoutMs);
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

  async navigate(url: string, timeoutMs = 15_000): Promise<void> {
    const loaded = this.#nextEvent("Page.loadEventFired", timeoutMs);
    const res = NavigateResultSchema.parse(await this.cdp("Page.navigate", { url }));
    if (res.errorText) throw new Error(`Navigation failed: ${res.errorText}`);
    await loaded;
  }

  async evalRaw(expression: string, timeoutMs?: number): Promise<unknown> {
    const res = RuntimeEvalResultSchema.parse(await this.cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, { timeoutMs }));
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async evalBool(expression: string): Promise<boolean> {
    return Boolean(await this.evalRaw(expression));
  }

  async evalString(expression: string): Promise<string | null> {
    const value = await this.evalRaw(expression);
    return typeof value === "string" ? value : null;
  }

  async currentUrl(): Promise<string> {
    return (await this.evalString("location.href")) ?? "";
  }

  /**
   * Focus and clear a visible input via DOM, then inject text via CDP Input.insertText
   * so credentials never appear inside evaluated JavaScript source.
   */
  async fillSelector(selector: string, value: string, options: { passwordOnly?: boolean } = {}): Promise<boolean> {
    const focused = await this.evalBool(`(() => {
      const list = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
      const visible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.disabled || el.readOnly) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const el = list.find((candidate) => {
        if (!visible(candidate)) return false;
        if (${Boolean(options.passwordOnly)} && candidate instanceof HTMLInputElement && candidate.type !== 'password') return false;
        return true;
      });
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus();
      if ('select' in el && typeof el.select === 'function') el.select();
      if ('value' in el) el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return document.activeElement === el;
    })()`);
    if (!focused) return false;
    await this.cdp("Input.insertText", { text: value });
    return true;
  }

  async clickSelector(selector: string): Promise<boolean> {
    return this.evalBool(`(() => {
      const visible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(visible);
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return true;
    })()`);
  }

  async clickText(text: string): Promise<{ clicked: boolean; ambiguous?: boolean }> {
    const raw = await this.evalRaw(`(() => {
      const want = ${JSON.stringify(text.trim().toLowerCase())};
      const visible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const labelOf = (el) => ((el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '').replace(/\\s+/g, ' ').trim().toLowerCase());
      const els = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')).filter(visible);
      const exact = els.filter((el) => labelOf(el) === want);
      const matches = exact.length ? exact : els.filter((el) => labelOf(el).includes(want));
      if (matches.length !== 1) return { clicked: false, ambiguous: matches.length > 1 };
      matches[0].scrollIntoView({ block: 'center', inline: 'center' });
      matches[0].click();
      return { clicked: true };
    })()`);
    return ClickTextResultSchema.parse(raw);
  }

  async clickAutoPasskeyButton(kind: "register" | "signin"): Promise<boolean> {
    const pattern = kind === "register"
      ? "^(?:add(?: a)? passkey|create(?: a)? passkey|register(?: a)? passkey|new passkey|set up passkey|register)$"
      : "^(?:sign in with(?: a)? passkey|log in with(?: a)? passkey|use(?: a| your)? passkey|continue with(?: a)? passkey|passkey|authenticate)$";
    return this.evalBool(`(() => {
      const re = new RegExp(${JSON.stringify(pattern)}, 'i');
      const visible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const labelOf = (el) => ((el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '').replace(/\\s+/g, ' ').trim());
      const els = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')).filter(visible);
      const matches = els.filter((el) => re.test(labelOf(el)));
      if (matches.length !== 1) return false;
      matches[0].scrollIntoView({ block: 'center', inline: 'center' });
      matches[0].click();
      return true;
    })()`);
  }

  async pressEnter(): Promise<void> {
    await this.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  }

  async pressEscape(): Promise<void> {
    await this.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  close(): void {
    const ws = this.#ws;
    this.#ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    for (const pending of this.#pending.values()) pending.reject(new Error("CDP connection closed"));
    this.#pending.clear();
    this.#waiters.clear();
    this.#listeners.clear();
  }
}
