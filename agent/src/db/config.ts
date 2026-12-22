/**
 * Settings kept in the kv table so changes take effect on the next turn or message without
 * a restart.
 */
import {
  type AppConfig,
  AppConfigSchema,
} from "../config/index.ts";
import type { SessionStore } from "./sessions.ts";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const KEY = "config:default";

export function splitConfigPath(path: string): string[] {
  const segments = path.split(".");
  if (segments.length === 0 || segments.some((s) => !s || FORBIDDEN_KEYS.has(s))) {
    throw new Error(`Invalid config path "${path}"`);
  }
  return segments;
}

export function getConfigPath(config: AppConfig, path: string): unknown {
  let cur: unknown = config;
  for (const segment of splitConfigPath(path)) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

export function setConfigPath(config: AppConfig, path: string, value: unknown): AppConfig {
  const segments = splitConfigPath(path);
  const root = structuredClone(config) as Record<string, unknown>;
  let cur = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[segments.at(-1)!] = value;
  return AppConfigSchema.parse(root);
}

export function unsetConfigPath(config: AppConfig, path: string): { config: AppConfig; removed: boolean } {
  const segments = splitConfigPath(path);
  const root = structuredClone(config) as Record<string, unknown>;
  const trail: Array<{ obj: Record<string, unknown>; key: string }> = [];
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cur[seg];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      return { config, removed: false };
    }
    trail.push({ obj: cur, key: seg });
    cur = next as Record<string, unknown>;
  }
  const leaf = segments.at(-1)!;
  if (!Object.hasOwn(cur, leaf)) return { config, removed: false };
  delete cur[leaf];
  for (let i = trail.length - 1; i >= 0; i -= 1) {
    const { obj, key: k } = trail[i]!;
    const child = obj[k];
    if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete obj[k];
    } else {
      break;
    }
  }
  return { config: AppConfigSchema.parse(root), removed: true };
}

type ConfigStorage = Pick<SessionStore, "getKv" | "setKv">;

export class ConfigStore {
  readonly #store: ConfigStorage;
  #cache?: { raw: string; config: AppConfig };
  #write: Promise<unknown> = Promise.resolve();

  constructor(store: ConfigStorage) {
    this.#store = store;
  }

  async has(): Promise<boolean> {
    return (await this.#store.getKv(KEY)) !== null;
  }

  async getStored(): Promise<AppConfig | null> {
    const raw = await this.#store.getKv(KEY);
    if (raw === null) {
      this.#cache = undefined;
      return null;
    }
    const cached = this.#cache;
    if (cached?.raw === raw) return cached.config;
    let config: AppConfig;
    try {
      const parsed = JSON.parse(raw) as unknown;
      config = AppConfigSchema.parse(parsed && typeof parsed === "object" ? parsed : {});
    } catch (error) {
      if (!cached) throw error;
      console.error(`config: database entry doesn't parse, keeping the last good copy`, error);
      return cached.config;
    }
    this.#cache = { raw, config };
    return config;
  }

  async get(): Promise<AppConfig> {
    return (await this.getStored()) ?? {};
  }

  async set(config: AppConfig): Promise<AppConfig> {
    const validated = AppConfigSchema.parse(config);
    const raw = JSON.stringify(validated);
    await this.#store.setKv(KEY, raw);
    this.#cache = { raw, config: validated };
    return validated;
  }

  async update(mutate: (draft: AppConfig) => AppConfig | void): Promise<AppConfig> {
    const run = this.#write.catch(() => undefined).then(async () => {
      const draft = structuredClone(await this.get());
      return this.set(mutate(draft) ?? draft);
    });
    this.#write = run;
    return run;
  }
}
