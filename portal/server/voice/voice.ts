/** Text-to-speech playback: voice provider settings, clip caching, and word timings. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError, decodeBase64, isRecord, squash } from "../errors.ts";
import type { Store } from "../store/store.ts";
import { withoutSignOffForSpeech } from "../../../agent/src/transcript/signoff.ts";

export const PIECE_CHARS = 4500;
export const MAX_CHARS = 20000;
export const SPEEDS = [1.0, 1.25, 1.5, 2.0, 2.5, 3.0];
const CLIP = /^[0-9a-f]{64}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const TIMEOUT_MS = 120_000;

export type Http = (url: string, init: RequestInit) => Promise<Response>;
export type SecretOf = (name: unknown) => Promise<unknown>;
type Option = { value: unknown; label: unknown };
type VoiceProviderRow = { id: string; kind: string; secret: string; model: string; voice: string; voice_name: string };

const fail = (message: string): never => {
  throw new BadRequestError(message);
};

async function responseJson(response: Response): Promise<unknown> {
  const ct = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!/^application\/(?:[\w.+-]+\+)?json/.test(ct)) {
    throw new Error("Attempt to decode JSON with unexpected mimetype");
  }
  const text = (await response.text()).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BadRequestError(error instanceof Error ? error.message : "Invalid JSON");
  }
}

async function providerError(label: string, response: Response) {
  let message: unknown = null;
  try {
    const body = await responseJson(response);
    const detail = isRecord(body) ? body.detail : null;
    message = isRecord(detail) ? detail.message : detail;
  } catch {
    message = null;
  }
  if (response.status === 401) return `${label} didn't accept the API key`;
  return message ? `${label} said: ${String(message)}` : `${label} answered ${response.status}`;
}

class ElevenLabs {
  readonly label = "ElevenLabs";
  readonly secret = "ELEVENLABS_API_KEY";
  readonly model = "eleven_v3_conversational";
  base = "https://api.elevenlabs.io";

  private call(http: Http, url: string, init: RequestInit) {
    return http(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  }

  private async get(http: Http, key: string, path: string) {
    const response = await this.call(http, this.base + path, { method: "GET", headers: { "xi-api-key": key } });
    if (response.status !== 200) fail(await providerError(this.label, response));
    return responseJson(response);
  }

  async models(http: Http, key: string): Promise<Option[]> {
    const rows = await this.get(http, key, "/v1/models");
    return (Array.isArray(rows) ? rows : [])
      .filter((m): m is Record<string, unknown> => isRecord(m) && Boolean(m.can_do_text_to_speech))
      .map((m) => ({ value: m.model_id, label: m.name || m.model_id }));
  }

  async voices(http: Http, key: string): Promise<Option[]> {
    const body = await this.get(http, key, "/v2/voices?page_size=100");
    const rows = isRecord(body) && Array.isArray(body.voices) ? body.voices : [];
    return rows.filter(isRecord).map((v) => ({ value: v.voice_id, label: v.name || v.voice_id }));
  }

  async speak(http: Http, key: string, voice: string, model: string, text: string): Promise<[Uint8Array, Array<[string, number, number]>]> {
    const url = `${this.base}/v1/text-to-speech/${voice}/with-timestamps?output_format=mp3_44100_128`;
    const body = JSON.stringify({ text, model_id: model });
    const response = await this.call(http, url, { method: "POST", body, headers: { "xi-api-key": key, "Content-Type": "application/json" } });
    if (response.status !== 200) fail(await providerError(this.label, response));
    const data = await responseJson(response);
    if (!isRecord(data)) throw new Error("Unexpected ElevenLabs response");
    const timing = isRecord(data.alignment) ? data.alignment : {};
    const characters = Array.isArray(timing.characters) ? timing.characters : [];
    const starts = Array.isArray(timing.character_start_times_seconds) ? timing.character_start_times_seconds : [];
    const ends = Array.isArray(timing.character_end_times_seconds) ? timing.character_end_times_seconds : [];
    const length = Math.min(characters.length, starts.length, ends.length);
    const chars: Array<[string, number, number]> = Array.from({ length }, (_, i) => [String(characters[i]), Number(starts[i]), Number(ends[i])]);
    return [decodeBase64(data.audio_base64), chars];
  }
}

const FENCE = /```[\s\S]*?(?:```|$)/g;
const TAG_LINE = /^[^\S\n]*(?:MEDIA|SECRET):[^\n]*$/gim;
const TABLE_LINE = /^[^\S\n]*\|[^\n]*$/gm;
const LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const URL_TEXT = /<?https?:\/\/\S+?>?(?=\s|\)|[.,;:!?](?:\s|$)|$)/g;
const HEADING = /^[^\S\n]*#{1,6}[^\S\n]+/gm;
const BULLET = /^[^\S\n]*(?:[-*+]|\d+[.)])[^\S\n]+/gm;
const MARKS = /[*_~`>]+/g;
const PARAGRAPH_BREAK = /\n\s*\n/;

export function speakable(text: string): string {
  const out = withoutSignOffForSpeech(text)
    .replace(FENCE, " ")
    .replace(TAG_LINE, "")
    .replace(TABLE_LINE, "")
    .replace(LINK, "$1")
    .replace(URL_TEXT, "")
    .replace(HEADING, "")
    .replace(BULLET, "")
    .replace(MARKS, "");
  return out.split(PARAGRAPH_BREAK).map(squash).filter(Boolean).join("\n\n");
}

export function round3(x: number): number {
  return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x;
}

export function words(chars: Array<[string, number, number]>, offset = 0): Array<[string, number, number]> {
  const out: Array<[string, number, number]> = [];
  let current: [string, number, number] | null = null;
  for (const [char, start, end] of chars) {
    if (/^\s+$/.test(char)) {
      current = null;
      continue;
    }
    if (current === null) {
      current = [char, start + offset, end + offset];
      out.push(current);
    } else {
      current[0] += char;
      current[2] = end + offset;
    }
  }
  return out.map(([w, a, b]) => [w, round3(a), round3(b)]);
}

const UNIT_BREAK = /(?<=\n\n)|(?<=[.!?]) /g;

export function pieces(text: string, size = PIECE_CHARS): string[] {
  const out: string[] = [];
  let current = "";
  for (let unit of text.split(UNIT_BREAK)) {
    while (Array.from(unit).length > size) {
      const chars = Array.from(unit);
      const head = chars.slice(0, size);
      const cut = head.includes(" ") ? head.lastIndexOf(" ") : size;
      out.push(chars.slice(0, cut).join("").trim());
      unit = chars.slice(cut).join("");
    }
    if (current && Array.from(current).length + Array.from(unit).length > size) {
      out.push(current.trim());
      current = "";
    }
    current += !current || current.endsWith("\n") ? unit : ` ${unit}`;
  }
  if (current.trim()) out.push(current.trim());
  return out.filter(Boolean);
}

export type VoiceOptions = { http?: Http; uuidHex?: () => string; base?: string };

export class Voice {
  private readonly http: Http;
  private readonly uuidHex: () => string;
  private readonly kinds: Map<string, ElevenLabs>;

  constructor(readonly store: Store, readonly clips: string, options: VoiceOptions = {}) {
    this.http = options.http ?? ((url, init) => fetch(url, init));
    this.uuidHex = options.uuidHex ?? (() => randomUUID().replaceAll("-", ""));
    const eleven = new ElevenLabs();
    if (options.base !== undefined) eleven.base = options.base;
    this.kinds = new Map([["elevenlabs", eleven]]);
  }

  private kind(name: unknown): ElevenLabs {
    if (typeof name === "string" && this.kinds.has(name)) return this.kinds.get(name)!;
    throw new Error(`no voice provider kind ${String(name)}`);
  }

  settings(): { active: string | null; providers: VoiceProviderRow[]; speed: number } {
    const saved = this.store.meta("voice:default") ?? this.store.meta("voice");
    const rec = isRecord(saved) ? saved : {};
    const providers = Array.isArray(rec.providers) ? (rec.providers.filter(isRecord) as VoiceProviderRow[]) : [];
    const speed = Number(rec.speed ?? 1);
    return {
      active: typeof rec.active === "string" ? rec.active : null,
      providers: [...providers],
      speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
    };
  }

  private save<T>(settings: T): T {
    this.store.setMeta("voice:default", settings);
    return settings;
  }

  private provider(providerId: unknown): VoiceProviderRow {
    for (const row of this.settings().providers) if (row.id === providerId) return row;
    return fail("No such voice provider");
  }

  putProvider(body: unknown) {
    if (!isRecord(body)) return fail("Unknown voice provider");
    const kindName = typeof body.kind === "string" ? body.kind : "";
    if (!this.kinds.has(kindName)) fail("Unknown voice provider");
    const kind = this.kinds.get(kindName)!;
    const secret = typeof body.secret === "string" && body.secret ? body.secret : kind.secret;
    if (!SECRET_NAME.test(secret)) fail("The key's secret name can only use letters, digits and _");
    const settings = this.settings();
    const providerId = typeof body.id === "string" && body.id ? body.id : this.uuidHex().slice(0, 12);
    const old = settings.providers.find((p) => p.id === providerId) ?? null;
    if (body.id && old === null) fail("No such voice provider");
    const kept = (key: "voice" | "voice_name") => (Object.hasOwn(body, key) ? String(body[key] ?? "") : (old?.[key] ?? ""));
    const model = (typeof body.model === "string" && body.model) || old?.model || kind.model;
    const row: VoiceProviderRow = { id: providerId, kind: kindName, secret, model, voice: kept("voice"), voice_name: kept("voice_name") };
    settings.providers = settings.providers.map((p) => (p.id === providerId ? row : p));
    if (old === null) settings.providers.push(row);
    if (settings.active === null) settings.active = providerId;
    return this.save(settings);
  }

  removeProvider(providerId: string) {
    const settings = this.settings();
    settings.providers = settings.providers.filter((p) => p.id !== providerId);
    if (settings.active === providerId) settings.active = null;
    return this.save(settings);
  }

  setActive(providerId: string | null) {
    const settings = this.settings();
    if (providerId !== null) this.provider(providerId);
    settings.active = providerId;
    return this.save(settings);
  }

  setSpeed(value: unknown) {
    const speed = Number(value);
    if (!SPEEDS.includes(speed)) fail("Pick one of the listed speeds");
    const settings = this.settings();
    settings.speed = speed;
    return this.save(settings);
  }

  private async key(provider: VoiceProviderRow, secretOf: SecretOf): Promise<string> {
    const key = await secretOf(provider.secret);
    if (typeof key !== "string" || !key) return fail(`Add ${this.kind(provider.kind).label} in Settings > Providers`);
    return key;
  }

  async options(providerId: string, secretOf: SecretOf) {
    const provider = this.provider(providerId);
    const kind = this.kind(provider.kind);
    const key = await this.key(provider, secretOf);
    return { models: await kind.models(this.http, key), voices: await kind.voices(this.http, key) };
  }

  async speak(text: string, secretOf: SecretOf): Promise<[string, unknown]> {
    const settings = this.settings();
    if (settings.active === null) fail("No voice provider is on");
    const provider = this.provider(settings.active);
    if (!provider.voice) fail("Pick a voice in Settings");
    const spoken = Array.from(speakable(text)).slice(0, MAX_CHARS).join("");
    if (!spoken) fail("Nothing in that reply to read aloud");
    const clip = createHash("sha256").update(JSON.stringify([provider.kind, provider.voice, provider.model, spoken])).digest("hex");
    const path = join(this.clips, `${clip}.mp3`), timing = join(this.clips, `${clip}.json`);
    if (existsSync(path) && existsSync(timing)) return [clip, JSON.parse(readFileSync(timing, "utf8"))];
    const kind = this.kind(provider.kind);
    const key = await this.key(provider, secretOf);
    const audio: Uint8Array[] = [], said: Array<[string, number, number]> = [];
    let offset = 0;
    for (const piece of pieces(spoken)) {
      const [data, chars] = await kind.speak(this.http, key, provider.voice, provider.model, piece);
      audio.push(data);
      said.push(...words(chars, offset));
      offset += chars.reduce((max, c) => Math.max(max, c[2]), 0);
    }
    mkdirSync(this.clips, { recursive: true });
    writeFileSync(timing, JSON.stringify(said));
    const partial = join(this.clips, `${clip}.part`);
    writeFileSync(partial, Buffer.concat(audio));
    renameSync(partial, path);
    return [clip, said];
  }

  clipPath(clip: string): string {
    const path = join(this.clips, `${clip}.mp3`);
    if (!CLIP.test(clip) || !existsSync(path)) throw new ClipMissing(clip);
    return path;
  }
}

export class ClipMissing extends Error {}

export function kinds() {
  return [{ kind: "elevenlabs", label: "ElevenLabs", secret: "ELEVENLABS_API_KEY", model: "eleven_v3_conversational" }];
}
