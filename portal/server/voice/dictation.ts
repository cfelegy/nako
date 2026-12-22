/** Local speech-to-text dictation backed by an embedded `hex service --embedded` child process. */
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BadRequestError, isRecord } from "../errors.ts";
import type { Store } from "../store/store.ts";

export const DEFAULT_MODEL = "cohere_transcribe";
export const DEFAULT_LANGUAGE = "en";
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const STARTUP_TIMEOUT_MS = 15_000;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const SHUTDOWN_TIMEOUT_MS = 1_000;

export type DictationModel = {
  id: string;
  name: string;
  installed: boolean;
  verified: boolean;
  downloadBytes: number;
  languages: string[];
  supportsLanguageDetection: boolean;
};

export type DictationStatus = "idle" | "downloading" | "verifying" | "loading" | "ready" | "error";

export type DictationSettings = {
  enabled: boolean;
  model: string;
  language: string;
};

export type DictationState = DictationSettings & {
  available: boolean;
  status: DictationStatus;
  progress: number | null;
  error: string | null;
  models?: DictationModel[];
};

export type DictationOptions = {
  /** Explicit executable path or full argv array; defaults to `hex` on PATH or `~/.local/bin/hex`. */
  command?: string | string[] | null;
  /** Optional environment overrides for the spawned Hex child process. */
  env?: Record<string, string | undefined>;
};

type RunningHex = {
  proc: ReturnType<typeof Bun.spawn>;
  url: string;
  token: string;
  closed: boolean;
};

const fail = (message: string): never => {
  throw new BadRequestError(message);
};

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHexCommand(configured?: string | string[] | null): string[] | null {
  if (Array.isArray(configured)) {
    const argv = configured.map((s) => s.trim()).filter(Boolean);
    return argv.length ? argv : null;
  }
  if (typeof configured === "string" && configured.trim()) {
    return [configured.trim(), "service", "--embedded"];
  }
  const onPath = Bun.which("hex");
  if (onPath) return [onPath, "service", "--embedded"];
  const localBin = join(homedir(), ".local", "bin", "hex");
  if (isExecutable(localBin)) return [localBin, "service", "--embedded"];
  return null;
}

function isWav(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // RIFF
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45 // WAVE
  );
}

function parseModel(raw: unknown): DictationModel | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  const languages = Array.isArray(raw.languages)
    ? raw.languages.filter((l): l is string => typeof l === "string" && l.length > 0)
    : [];
  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
    installed: Boolean(raw.installed),
    verified: Boolean(raw.verified),
    downloadBytes: typeof raw.downloadBytes === "number" && Number.isFinite(raw.downloadBytes) ? raw.downloadBytes : 0,
    languages,
    supportsLanguageDetection: Boolean(raw.supportsLanguageDetection),
  };
}

function languageForModel(model: DictationModel, preferred: string): string {
  if (model.languages.includes(preferred)) return preferred;
  if (model.languages.includes("*")) return preferred || DEFAULT_LANGUAGE;
  if (model.languages.includes("en")) return "en";
  if (model.supportsLanguageDetection && model.languages.includes("auto")) return "auto";
  return model.languages[0] ?? DEFAULT_LANGUAGE;
}

async function drain(stream: ReadableStream<Uint8Array> | number | undefined) {
  if (!stream || typeof stream === "number") return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  } catch {
    // Ignore stream close errors on shutdown.
  } finally {
    reader.releaseLock();
  }
}

async function readErrorMessage(response: Response): Promise<{ code: string | null; message: string | null }> {
  try {
    const data: unknown = await response.json();
    if (isRecord(data)) {
      const code = typeof data.code === "string" ? data.code : null;
      const message = typeof data.message === "string" ? data.message : null;
      return { code, message };
    }
  } catch {
    // Not JSON.
  }
  return { code: null, message: null };
}

export class Dictation {
  private readonly argv: string[] | null;
  private readonly env?: Record<string, string | undefined>;
  private proc: RunningHex["proc"] | null = null;
  private running: RunningHex | null = null;
  private starting: Promise<RunningHex> | null = null;
  private modelsCache: DictationModel[] | null = null;
  private prepStatus: DictationStatus = "idle";
  private prepProgress: number | null = null;
  private prepError: string | null = null;
  private prepKey: string | null = null;
  private prepTask: Promise<void> | null = null;
  private prepAbort: AbortController | null = null;
  private closing: Promise<void> | null = null;

  constructor(readonly store: Store, options: DictationOptions = {}) {
    this.argv = resolveHexCommand(options.command);
    this.env = options.env;
  }

  get available(): boolean {
    return this.argv !== null;
  }

  settings(): DictationSettings {
    const saved = this.store.meta("dictation", null);
    const rec = isRecord(saved) ? saved : {};
    const enabled = Boolean(rec.enabled);
    const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : DEFAULT_MODEL;
    const language = typeof rec.language === "string" && rec.language.trim() ? rec.language.trim() : DEFAULT_LANGUAGE;
    return { enabled, model, language };
  }

  private save(next: DictationSettings): DictationSettings {
    this.store.setMeta("dictation", next);
    return next;
  }

  private async ensureRunning(): Promise<RunningHex> {
    if (!this.argv) return fail("Hex is not installed on this server");
    if (this.closing) return fail("Dictation is shutting down");
    if (this.running && !this.running.closed) return this.running;
    if (this.starting) return this.starting;
    this.starting = this.spawnHex();
    try {
      const started = await this.starting;
      this.running = started;
      return started;
    } finally {
      this.starting = null;
    }
  }

  private async spawnHex(): Promise<RunningHex> {
    const argv = this.argv!;
    const proc = Bun.spawn(argv, {
      env: this.env ? { ...process.env, ...this.env } : process.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    void drain(proc.stderr);

    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") {
      proc.kill();
      throw new Error("Hex did not provide a stdout pipe");
    }

    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let ready: { url: string; token: string } | null = null;
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;

    try {
      while (!ready) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Hex took too long to start");
        const step = await Promise.race([
          reader.read(),
          Bun.sleep(remaining).then(() => null),
        ]);
        if (step === null) throw new Error("Hex took too long to start");
        if (step.done) throw new Error("Hex exited before reporting ready");
        buffer += decoder.decode(step.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.startsWith("{")) {
            try {
              const parsed: unknown = JSON.parse(line);
              if (isRecord(parsed) && parsed.type === "ready" && typeof parsed.url === "string" && typeof parsed.token === "string") {
                ready = { url: parsed.url.replace(/\/+$/, ""), token: parsed.token };
                break;
              }
            } catch {
              // Ignore non-JSON log lines.
            }
          }
          newline = buffer.indexOf("\n");
        }
      }
    } catch (error) {
      reader.releaseLock();
      try { proc.kill(); } catch {}
      throw error;
    }

    // Keep draining stdout so the child never blocks on pipe writes.
    void (async () => {
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        // Ignore on shutdown.
      } finally {
        reader.releaseLock();
      }
    })();

    const handle: RunningHex = { proc, url: ready.url, token: ready.token, closed: false };
    void proc.exited.then(() => {
      handle.closed = true;
      if (this.running === handle) {
        this.running = null;
        this.modelsCache = null;
      }
    });
    return handle;
  }

  private async fetchModels(force = false): Promise<DictationModel[]> {
    if (this.modelsCache && !force) return this.modelsCache;
    const hex = await this.ensureRunning();
    const response = await fetch(`${hex.url}/models`, {
      headers: { Authorization: `Bearer ${hex.token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Hex models list failed (${response.status})`);
    const raw: unknown = await response.json();
    const list = (Array.isArray(raw) ? raw : []).map(parseModel).filter((m): m is DictationModel => m !== null);
    this.modelsCache = list;
    return list;
  }

  private startPrepare(model: string, language: string) {
    const key = `${model}:${language}`;
    if (this.prepTask && this.prepKey === key && (this.prepStatus === "downloading" || this.prepStatus === "verifying" || this.prepStatus === "loading")) {
      return;
    }
    this.prepAbort?.abort();
    const abort = new AbortController();
    this.prepAbort = abort;
    this.prepKey = key;
    this.prepStatus = "loading";
    this.prepProgress = null;
    this.prepError = null;

    let task!: Promise<void>;
    task = (async () => {
      try {
        const hex = await this.ensureRunning();
        const url = `${hex.url}/models/${encodeURIComponent(model)}/prepare?language=${encodeURIComponent(language)}`;
        const response = await fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${hex.token}` },
          signal: abort.signal,
        });
        if (!response.ok) {
          const err = await readErrorMessage(response);
          throw new Error(err.message || err.code || `Hex prepare failed (${response.status})`);
        }
        const body = response.body;
        if (!body) throw new Error("Hex prepare returned no progress stream");
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let finished = false;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx = buf.indexOf("\n");
          while (idx >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim();
              if (payload) {
                try {
                  const event: unknown = JSON.parse(payload);
                  if (isRecord(event) && typeof event.type === "string") {
                    if (event.type === "downloading") {
                      this.prepStatus = "downloading";
                      const dl = Number(event.downloadedBytes ?? 0);
                      const total = Number(event.totalBytes ?? 0);
                      this.prepProgress = total > 0 ? Math.min(1, Math.max(0, dl / total)) : null;
                    } else if (event.type === "verifying") {
                      this.prepStatus = "verifying";
                      this.prepProgress = null;
                    } else if (event.type === "loading") {
                      this.prepStatus = "loading";
                      this.prepProgress = null;
                    } else if (event.type === "ok") {
                      finished = true;
                    } else if (event.type === "error") {
                      throw new Error(String(event.message || event.code || "Model preparation failed"));
                    }
                  }
                } catch (parseErr) {
                  if (!(parseErr instanceof SyntaxError)) throw parseErr;
                }
              }
            }
            idx = buf.indexOf("\n");
          }
        }
        if (abort.signal.aborted) return;
        if (!finished) throw new Error("Hex ended model preparation unexpectedly");
        this.prepStatus = "ready";
        this.prepProgress = 1;
        this.prepError = null;
        this.modelsCache = null;
        await this.fetchModels(true).catch(() => {});
      } catch (error) {
        if (abort.signal.aborted) return;
        this.prepStatus = "error";
        this.prepProgress = null;
        this.prepError = error instanceof Error ? error.message : String(error);
      } finally {
        if (this.prepTask === task) this.prepTask = null;
      }
    })();
    this.prepTask = task;
  }

  async state(options: { includeModels?: boolean } = {}): Promise<DictationState> {
    const saved = this.settings();
    if (!this.available) {
      return {
        ...saved,
        available: false,
        status: "idle",
        progress: null,
        error: null,
      };
    }

    let models: DictationModel[] | undefined;
    if (options.includeModels || saved.enabled) {
      try {
        models = await this.fetchModels();
      } catch (error) {
        return {
          ...saved,
          available: true,
          status: "error",
          progress: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const key = `${saved.model}:${saved.language}`;
    const selected = models?.find((m) => m.id === saved.model);
    let status: DictationStatus = "idle";
    let progress: number | null = null;
    let error: string | null = null;

    if (this.prepKey === key && this.prepStatus !== "idle") {
      status = this.prepStatus;
      progress = this.prepProgress;
      error = this.prepError;
    } else if (selected?.installed) {
      status = "ready";
    }

    return {
      ...saved,
      available: true,
      status,
      progress,
      error,
      ...(options.includeModels && models ? { models } : {}),
    };
  }

  async update(body: unknown): Promise<DictationState> {
    if (!this.available) return fail("Hex is not installed on this server");
    if (!isRecord(body)) return fail("Invalid dictation settings");
    const current = this.settings();
    const models = await this.fetchModels();

    const enabled = Object.hasOwn(body, "enabled") ? Boolean(body.enabled) : current.enabled;
    let model = current.model;
    let language = current.language;

    if (typeof body.model === "string" && body.model.trim()) {
      const requested = body.model.trim();
      const found = models.find((m) => m.id === requested);
      if (!found) return fail(`Unknown dictation model: ${requested}`);
      model = found.id;
      language = languageForModel(found, typeof body.language === "string" ? body.language.trim() : language);
    } else if (typeof body.language === "string" && body.language.trim()) {
      const found = models.find((m) => m.id === model);
      language = found ? languageForModel(found, body.language.trim()) : body.language.trim();
    } else {
      const found = models.find((m) => m.id === model) ?? models[0];
      if (found) {
        model = found.id;
        language = languageForModel(found, language);
      }
    }

    const next = this.save({ enabled, model, language });
    const changedModel = next.model !== current.model || next.language !== current.language;

    if (next.enabled) {
      const selected = models.find((m) => m.id === next.model);
      const retry = body.prepare === true;
      if (retry || !selected?.installed || changedModel || this.prepStatus === "error") {
        this.startPrepare(next.model, next.language);
      }
    } else if (this.prepAbort) {
      this.prepAbort.abort();
      this.prepAbort = null;
      this.prepStatus = "idle";
      this.prepProgress = null;
      this.prepError = null;
      this.prepKey = null;
    }

    return this.state({ includeModels: true });
  }

  async transcribe(audio: Uint8Array): Promise<{ transcript: string; durationMs: number }> {
    if (!this.available) fail("Hex is not installed on this server");
    const saved = this.settings();
    if (!saved.enabled) fail("Dictation is turned off in Settings > Models");
    if (!audio.byteLength) fail("No audio recorded");
    if (audio.byteLength > MAX_AUDIO_BYTES) fail("Recording is too large");
    if (!isWav(audio)) fail("Expected WAV audio");

    const hex = await this.ensureRunning();
    const url = `${hex.url}/transcriptions?model=${encodeURIComponent(saved.model)}&language=${encodeURIComponent(saved.language)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${hex.token}`,
        "Content-Type": "audio/wav",
      },
      body: Buffer.from(audio),
      signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
    });

    if (!response.ok) {
      const { code, message } = await readErrorMessage(response);
      if (code === "model-not-installed" || code === "model-not-prepared" || response.status === 404) {
        fail("Dictation model isn't ready yet. Check Settings > Models.");
      }
      if (code === "queue-full" || response.status === 429) {
        fail("Hex is busy transcribing another clip. Try again in a moment.");
      }
      fail(message || code || `Hex transcription failed (${response.status})`);
    }

    const data: unknown = await response.json();
    if (!isRecord(data)) throw new Error("Unexpected Hex transcription response");
    const transcript = typeof data.transcript === "string" ? data.transcript.trim() : "";
    const durationMs = typeof data.durationMs === "number" && Number.isFinite(data.durationMs) ? data.durationMs : 0;
    return { transcript, durationMs };
  }

  /** Stops Hex and waits for it. A stop can signal the portal twice, and every caller has to wait:
   * Hex hangs if the portal exits and closes its output pipes before it has shut down. */
  close(): Promise<void> {
    return (this.closing ??= this.stop());
  }

  private async stop(): Promise<void> {
    this.prepAbort?.abort();
    const proc = this.proc;
    if (!proc) return;
    try {
      const stdin = proc.stdin;
      if (stdin && typeof stdin !== "number") void stdin.end();
    } catch {
      // Ignore stdin close errors.
    }
    const timer = setTimeout(() => proc.kill("SIGKILL"), SHUTDOWN_TIMEOUT_MS);
    await proc.exited;
    clearTimeout(timer);
  }
}
