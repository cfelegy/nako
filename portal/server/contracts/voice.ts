/** Voice playback settings, read-aloud clips, and local dictation shared with Rune. */
import { z } from "zod";

const text = z.string();
const id = text.min(1);
const flag = z.boolean();
const seconds = z.number();

export const VoiceKindInfo = z.object({ kind: id, label: text, secret: text, model: text, has_key: flag.nullable() });
export const VoiceProviderInfo = z.object({
  id, kind: text, secret: text, model: text, voice: text, voice_name: text, has_key: flag.nullable(),
});
export const VoiceSettings = z.object({
  active: text.nullable(), providers: VoiceProviderInfo.array(), speed: z.number(), kinds: VoiceKindInfo.array(),
});
export const VoiceProviderPut = z.object({
  kind: text, id: text.optional(), secret: text.optional(), model: text.optional(), voice: text.optional(), voice_name: text.optional(),
});
export const VoiceActive = z.strictObject({ active: text.nullable() });
export const VoiceSpeed = z.object({ speed: z.number() });
export const SpeakText = z.object({ text });
export const WordTiming = z.tuple([text, seconds, seconds]);
export const SpokenClip = z.object({ clip: id, words: WordTiming.array() });
export const VoiceOption = z.object({ value: text, label: text });
export const VoiceOptions = z.object({ models: VoiceOption.array(), voices: VoiceOption.array() });

export const DictationQuery = z.object({ models: text.optional() });
export const DictationStatus = z.enum(["idle", "downloading", "verifying", "loading", "ready", "error"]);
export const DictationModel = z.object({
  id, name: text, installed: flag, verified: flag, downloadBytes: z.int(), languages: text.array(), supportsLanguageDetection: flag,
});
export const DictationState = z.object({
  enabled: flag, model: text, language: text, available: flag, status: DictationStatus,
  progress: z.number().nullable(), error: text.nullable(), models: DictationModel.array().optional(),
});
export const DictationUpdate = z.object({
  enabled: flag.optional(), model: text.optional(), language: text.optional(), prepare: flag.optional(),
}).meta({ rustDefault: true });
export const TranscribeResponse = z.object({ transcript: text, durationMs: z.number() });

export const endpoints = {
  "GET /api/voice": { name: "get_voice", response: VoiceSettings },
  "POST /api/voice/providers": { name: "put_voice_provider", body: VoiceProviderPut, response: VoiceSettings },
  "POST /api/voice/providers/{provider}/remove": { name: "remove_voice_provider", response: VoiceSettings },
  "POST /api/voice/active": { name: "set_voice_active", body: VoiceActive, response: VoiceSettings },
  "POST /api/voice/speed": { name: "set_voice_speed", body: VoiceSpeed, response: VoiceSettings },
  "GET /api/voice/clips/{clip}": { name: "get_voice_clip", response: "binary" },
  "POST /api/voice/speak": { name: "speak", body: SpeakText, response: SpokenClip },
  "GET /api/voice/providers/{provider}/options": { name: "get_voice_options", response: VoiceOptions },
  "GET /api/dictation": { name: "get_dictation", query: DictationQuery, response: DictationState },
  "POST /api/dictation": { name: "update_dictation", body: DictationUpdate, response: DictationState },
  "POST /api/dictation/transcribe": { name: "transcribe", body: "wav", response: TranscribeResponse },
} as const;
