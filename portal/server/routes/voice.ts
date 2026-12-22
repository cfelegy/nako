/** Voice settings, cached clip routes, and local Hex dictation routes. */
import { join } from "node:path";
import type { AgentLink } from "../agent-link.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { fileReply } from "../file-reply.ts";
import { DictationQuery, DictationUpdate, VoiceActive, VoiceProviderPut, VoiceSpeed } from "../contracts/voice.ts";
import { httpError, json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";
import { type Dictation, MAX_AUDIO_BYTES } from "../voice/dictation.ts";
import { ClipMissing, kinds, Voice } from "../voice/voice.ts";

const MAX_PENDING_CLIPS = 8;
const WAV_TYPES = new Set(["audio/wav", "audio/wave", "audio/x-wav"]);

export function transcriptionQueue(stt: Dictation) {
  // Calls and dictation share one embedded Hex process. Bound the audio waiting in memory.
  let pending = Promise.resolve();
  let clips = 0;
  return async (bytes: Uint8Array, check: () => void) => {
    if (clips >= MAX_PENDING_CLIPS) throw httpError(429, "Dictation is busy. Try again in a moment.");
    clips++;
    const result = pending.then(() => {
      check();
      return stt.transcribe(bytes);
    });
    pending = result.then(() => {}, () => {});
    try {
      return await result;
    } finally {
      clips--;
    }
  };
}

export function voiceRoutes(
  store: Store,
  origin: Origin,
  data: string,
  link: Pick<AgentLink, "call" | "online">,
  stt: Dictation,
  transcribe: ReturnType<typeof transcriptionQueue>,
): Record<string, Handler> {
  const voice = new Voice(store, join(data, "voice"));
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);
  const settings: Handler = async (request) => {
    signedIn(request);
    const saved = voice.settings();
    const listed = link.online ? await link.call("secrets") : null;
    const stored = Array.isArray(listed)
      ? new Set(listed.filter(isRecord).map((row) => row.name))
      : null;
    const withPresence = (row: { secret: string; [key: string]: unknown }) => ({
      ...row,
      has_key: stored === null ? null : stored.has(row.secret),
    });
    return json({ ...saved, providers: saved.providers.map(withPresence), kinds: kinds().map(withPresence) });
  };
  return {
    "GET /api/voice": settings,
    "POST /api/voice/providers": async (request, params) => {
      signedIn(request);
      voice.putProvider(await readBody(request, VoiceProviderPut, "Unknown voice provider"));
      return settings(request, params);
    },
    "POST /api/voice/providers/{provider}/remove": (request, params) => {
      signedIn(request);
      voice.removeProvider(params.provider!);
      return settings(request, params);
    },
    "POST /api/voice/active": async (request, params) => {
      signedIn(request);
      const { active } = await readBody(request, VoiceActive, "Expected active to be a voice provider ID or null");
      voice.setActive(active);
      return settings(request, params);
    },
    "POST /api/voice/speed": async (request, params) => {
      signedIn(request);
      const { speed } = await readBody(request, VoiceSpeed, "Pick one of the listed speeds");
      voice.setSpeed(speed);
      return settings(request, params);
    },
    "GET /api/voice/clips/{clip}": (request, { clip }) => {
      signedIn(request);
      let path;
      try {
        path = voice.clipPath(clip!);
      } catch (error) {
        if (error instanceof ClipMissing) throw httpError(404, "No such clip");
        throw error;
      }
      return fileReply(request, path, new Headers({ "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=31536000, immutable" }));
    },
    "GET /api/dictation": async (request) => {
      const credential = signedIn(request);
      const includeModels = readQuery(request, DictationQuery).models === "1" && store.account(credential).role === "owner";
      return json(await stt.state({ includeModels }));
    },
    "POST /api/dictation": async (request) => {
      signedIn(request);
      return json(await stt.update(await readBody(request, DictationUpdate, "Invalid dictation settings")));
    },
    "POST /api/dictation/transcribe": async (request) => {
      signedIn(request);
      const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!WAV_TYPES.has(mediaType)) throw new BadRequestError("Expected audio/wav body");
      const lengthHeader = request.headers.get("content-length");
      if (lengthHeader && Number(lengthHeader) > MAX_AUDIO_BYTES) throw httpError(413, "Recording is too large");
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > MAX_AUDIO_BYTES) throw httpError(413, "Recording is too large");
      return json(await transcribe(bytes, () => {
        request.signal.throwIfAborted();
        signedIn(request);
      }));
    },
  };
}
