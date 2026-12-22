import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { z } from "zod";
import type { ToolContext } from "../providers/types.ts";
import { defineTool, type RegisteredTool, type ToolRegistry } from "./registry.ts";
import { headTail, scratchDir, watchJob } from "./shared.ts";
import { redactLogin, workEnvironment } from "./work-env.ts";

export type WorkerLanguage = "python" | "bun";
export type ToolHandler = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Wire protocol (one JSON object per line). The worker's stdout carries protocol messages only;
 * user prints are captured inside the worker and returned with `done`.
 *   host → worker: {type:"init", params:{tool:[param,...]}, globals:[name,...]}
 *                  {type:"exec", id, code}
 *                  {type:"tool_result", id, result} or {type:"tool_result", id, raise} (handler threw)
 *   worker → host: {type:"tool", id, name, arguments}
 *                  {type:"done", id, stdout, error}
 */
const PYTHON_WORKER = String.raw`
import sys, json, io, shlex, time, traceback, types, contextlib
_out, _in = sys.stdout, sys.stdin
_g = {"__name__": "__main__"}
_seq = [0]
_params = {}

def json_parse(text):
    if not isinstance(text, str):
        return text
    s = text.strip()
    try:
        return json.loads(s)
    except Exception:
        for ch_open, ch_close in (("{", "}"), ("[", "]")):
            i, j = s.find(ch_open), s.rfind(ch_close)
            if i != -1 and j > i:
                try:
                    return json.loads(s[i : j + 1])
                except Exception:
                    pass
        raise

def shell_quote(s):
    return shlex.quote(str(s))

def retry(fn, max_attempts=3, delay=2):
    last = None
    for attempt in range(max_attempts):
        try:
            return fn()
        except Exception as exc:
            last = exc
            if attempt + 1 < max_attempts:
                time.sleep(delay * (2 ** attempt))
    raise last

def _send(msg):
    _out.write(json.dumps(msg, default=str) + "\n")
    _out.flush()

def call_tool(name, *args, **kwargs):
    payload = {}
    if len(args) == 1 and isinstance(args[0], dict) and not kwargs:
        payload = dict(args[0])
    else:
        order = _params.get(name, [])
        if len(args) > len(order):
            raise TypeError(f"{name}() takes at most {len(order)} positional arguments")
        payload = dict(zip(order, args))
    payload.update(kwargs)
    _seq[0] += 1
    _send({"type": "tool", "id": _seq[0], "name": name, "arguments": payload})
    line = _in.readline()
    if not line:
        raise RuntimeError("tool host went away")
    reply = json.loads(line)
    if reply.get("raise"):
        raise RuntimeError(reply["raise"])
    return reply.get("result")

class _Tools(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return lambda *a, **kw: call_tool(name, *a, **kw)

_mod = _Tools("nako_tools")
_mod.call_tool = call_tool
_mod.json_parse = json_parse
_mod.shell_quote = shell_quote
_mod.retry = retry
sys.modules["nako_tools"] = _mod
sys.modules["hermes_tools"] = _mod
_g["call_tool"] = call_tool
_g["json_parse"] = json_parse
_g["shell_quote"] = shell_quote
_g["retry"] = retry

for _line in _in:
    _msg = json.loads(_line)
    if _msg.get("type") == "init":
        _params.update(_msg.get("params", {}))
        for _n in _msg.get("globals", []):
            _g[_n] = (lambda n: lambda *a, **kw: call_tool(n, *a, **kw))(_n)
        continue
    if _msg.get("type") != "exec":
        continue
    _buf, _err = io.StringIO(), None
    with contextlib.redirect_stdout(_buf):
        try:
            exec(compile(_msg["code"], "<execute_code>", "exec"), _g)
        except SystemExit:
            pass
        except BaseException:
            _err = traceback.format_exc()
    _send({"type": "done", "id": _msg["id"], "stdout": _buf.getvalue(), "error": _err})
`;

const BUN_WORKER = String.raw`
const pending = new Map();
let seq = 0;
let params = {};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const call_tool = (name, args = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    send({ type: "tool", id, name, arguments: args });
  });
const tools = new Proxy({}, { get: (_t, name) => (args) => call_tool(String(name), args) });
globalThis.call_tool = call_tool;
globalThis.tools = tools;
globalThis.state ??= {};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let chain = Promise.resolve();
async function runExec(msg) {
  const lines = [];
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const capture = (...a) => lines.push(a.map((v) => (typeof v === "string" ? v : Bun.inspect(v))).join(" "));
  Object.assign(console, { log: capture, info: capture, warn: capture, error: capture });
  let error = null;
  try {
    await new AsyncFunction("tools", "call_tool", "state", msg.code)(tools, call_tool, globalThis.state);
  } catch (e) {
    error = e instanceof Error ? (e.stack ?? e.message) : String(e);
  } finally {
    Object.assign(console, original);
  }
  send({ type: "done", id: msg.id, stdout: lines.length ? lines.join("\n") + "\n" : "", error });
}
for await (const line of console) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "init") {
    params = msg.params ?? {};
    for (const n of msg.globals ?? []) globalThis[n] = (args) => call_tool(n, args);
  } else if (msg.type === "tool_result") {
    const p = pending.get(msg.id);
    if (msg.raise) p?.reject(new Error(msg.raise));
    else p?.resolve(msg.result);
    pending.delete(msg.id);
  } else if (msg.type === "exec") {
    chain = chain.then(() => runExec(msg));
  }
}
`;

type WorkerMessage =
  | { type: "tool"; id: number; name: string; arguments: Record<string, unknown> }
  | { type: "done"; id: number; stdout: string; error: string | null };

type ExecOptions = { handler?: ToolHandler; timeoutMs: number; maxToolCalls: number; signal?: AbortSignal };
export type ExecOutcome = { stdout: string; stderr: string; error: string | null; tool_calls: number; timed_out?: boolean };

/** A long-lived Python or Bun process that runs code and calls back into host tools over JSON lines. */
export class CodeWorker {
  readonly language: WorkerLanguage;
  readonly fingerprint: string;
  readonly #handler?: ToolHandler;
  readonly #proc: Subprocess<"pipe", "pipe", "pipe">;
  #stderr = "";
  #listener: ((msg: WorkerMessage) => void) | null = null;
  #alive = true;
  #execSeq = 0;
  #queue = Promise.resolve();

  constructor(options: {
    language: WorkerLanguage;
    rootHome: string;
    cwd: string;
    handler?: ToolHandler;
    params?: Record<string, string[]>;
    globals?: string[];
    env?: NodeJS.ProcessEnv;
    fingerprint?: string;
  }) {
    this.language = options.language;
    this.fingerprint = options.fingerprint ?? "";
    this.#handler = options.handler;
    const dir = join(scratchDir(options.rootHome), "workers");
    mkdirSync(dir, { recursive: true });
    const script = join(dir, options.language === "python" ? "nako_worker.py" : "nako_worker.mjs");
    writeFileSync(script, options.language === "python" ? PYTHON_WORKER : BUN_WORKER, "utf8");
    const argv = options.language === "python" ? ["python3", "-u", "-P", script] : [process.execPath, script];
    this.#proc = Bun.spawn(argv, {
      cwd: options.cwd,
      env: { ...(options.env ?? process.env), PYTHONUNBUFFERED: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.#readLines();
    void this.#readStderr();
    void this.#watchExit();
    this.#send({ type: "init", params: options.params ?? {}, globals: options.globals ?? [] });
  }

  get alive(): boolean {
    return this.#alive;
  }

  #send(msg: unknown): void {
    this.#proc.stdin.write(`${JSON.stringify(msg)}\n`);
    this.#proc.stdin.flush();
  }

  async #watchExit(): Promise<void> {
    const code = await this.#proc.exited;
    this.#alive = false;
    this.#listener?.({ type: "done", id: this.#execSeq, stdout: "", error: `Worker exited with code ${code}` });
  }

  async #readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.#proc.stderr) this.#stderr += decoder.decode(chunk, { stream: true });
  }

  async #readLines(): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of this.#proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          this.#listener?.(JSON.parse(line) as WorkerMessage);
        } catch {
          // Not a protocol line (should not happen: user prints are captured in the worker).
        }
      }
    }
    this.#alive = false;
  }

  exec(code: string, options: ExecOptions): Promise<ExecOutcome> {
    // Each snippet owns the worker's input and listener until it finishes, including tool round trips.
    const result = this.#queue.then(() => this.#run(code, options));
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  #run(code: string, options: ExecOptions): Promise<ExecOutcome> {
    options.signal?.throwIfAborted();
    if (!this.#alive) throw new Error("worker has exited");
    const id = ++this.#execSeq;
    const stderrStart = this.#stderr.length;
    let calls = 0;
    return new Promise<ExecOutcome>((resolve) => {
      const finish = (outcome: Omit<ExecOutcome, "stderr" | "tool_calls">) => {
        clearTimeout(timer);
        this.#listener = null;
        resolve({ ...outcome, stderr: this.#stderr.slice(stderrStart), tool_calls: calls });
      };
      const timer = setTimeout(() => {
        this.kill();
        finish({ stdout: "", error: `Timed out after ${options.timeoutMs / 1000}s; the worker was restarted and its state is gone`, timed_out: true });
      }, options.timeoutMs);
      this.#listener = (msg) => {
        if (msg.type === "done" && msg.id === id) {
          finish({ stdout: msg.stdout, error: msg.error });
          return;
        }
        if (msg.type !== "tool") return;
        calls++;
        if (calls > options.maxToolCalls) {
          this.#send({ type: "tool_result", id: msg.id, result: { error: `Tool call budget of ${options.maxToolCalls} exceeded` } });
          return;
        }
        void (async () => {
          let reply: Record<string, unknown>;
          try {
            const handler = options.handler ?? this.#handler;
            if (!handler) throw new Error("Tool calls unavailable");
            reply = { result: (await handler(msg.name, msg.arguments ?? {})) ?? null };
          } catch (err) {
            reply = { raise: err instanceof Error ? err.message : String(err) };
          }
          if (this.#alive) this.#send({ type: "tool_result", id: msg.id, ...reply });
        })();
      };
      this.#send({ type: "exec", id, code });
    });
  }

  kill(): void {
    this.#alive = false;
    this.#proc.kill("SIGKILL");
  }
}

function paramOrder(registry: ToolRegistry): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const tool of registry.list()) {
    const props = registry.jsonSchema(tool).properties;
    out[tool.name] = props && typeof props === "object" ? Object.keys(props) : [];
  }
  return out;
}

export class CodeWorkerPool {
  readonly #workers = new Map<string, CodeWorker>();

  get(key: string, fingerprint = ""): CodeWorker | undefined {
    const w = this.#workers.get(key);
    if (w && w.fingerprint !== fingerprint) {
      this.reset(key);
      return;
    }
    return w?.alive ? w : undefined;
  }

  set(key: string, worker: CodeWorker): void {
    this.#workers.set(key, worker);
  }

  reset(key: string): void {
    this.#workers.get(key)?.kill();
    this.#workers.delete(key);
  }

  shutdown(): void {
    for (const w of this.#workers.values()) w.kill();
    this.#workers.clear();
  }
}

export function createExecuteCodeTools(deps: {
  registry: ToolRegistry;
  rootHome: string;
  pool?: CodeWorkerPool;
  maxToolCalls?: number;
}): RegisteredTool[] {
  const pool = deps.pool ?? new CodeWorkerPool();
  const maxToolCalls = deps.maxToolCalls ?? 50;
  return [
    defineTool({
      name: "execute_code",
      description:
        "Run Python (default) or Bun code in a persistent per-session worker that can call registered tools: `from nako_tools import web_search; web_search(query='x')` in Python, `await tools.web_search({query: 'x'})` in Bun (keep Bun values on `state`). Variables survive between calls; budget of 50 tool calls per call; print results to stdout.",
      parameters: z.object({
        code: z.string().min(1),
        language: z.enum(["python", "bun"]).default("python"),
        reset: z.boolean().default(false),
        timeout_s: z.number().int().min(1).max(300).default(300),
      }),
      execute: async ({ code, language, reset, timeout_s }, ctx: ToolContext) => {
        const registry = ctx.registry ?? deps.registry;
        const { env, secrets, fingerprint } = await workEnvironment(ctx);
        const key = `${ctx.sessionId}:${language}:${ctx.work?.scope ?? ""}`;
        if (reset) pool.reset(key);
        let worker = pool.get(key, fingerprint);
        if (!worker) {
          worker = new CodeWorker({
            language,
            rootHome: deps.rootHome,
            cwd: ctx.cwd,
            env, fingerprint, params: paramOrder(registry),
          });
          pool.set(key, worker);
        }
        // A persistent interpreter can serve several messages. Reply to the one that started this work.
        const pending = worker.exec(code, {
          timeoutMs: timeout_s * 1000, maxToolCalls, signal: ctx.signal,
          handler: (name, args) => name === "execute_code"
            ? Promise.resolve({ error: "execute_code cannot call itself" })
            : registry.call(name, args, ctx),
        });
        watchJob(ctx.checkJob, () => worker.kill(), pending);
        const outcome = await pending;
        return { ...outcome, stdout: headTail(redactLogin(outcome.stdout, secrets), 50_000).text,
          stderr: redactLogin(outcome.stderr, secrets), error: outcome.error && redactLogin(outcome.error, secrets) };
      },
    }),
  ];
}
