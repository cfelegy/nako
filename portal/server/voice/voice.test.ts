import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "../errors.ts";
import { Store } from "../store/store.ts";
import { ClipMissing, Voice, pieces, speakable, words } from "./voice.ts";

test("speakable strips code, tags, markdown and signoff; pieces splits cleanly; words groups timings", () => {
  expect(speakable("Hi **there**\n```ts\ncode()\n```\nMEDIA:/tmp/a.png\n<signoff>done</signoff>")).toBe("Hi there");
  expect(pieces("One. Two. Three.", 10)).toEqual(["One. Two.", "Three."]);
  expect(words([["h", 0, 0.1], ["i", 0.1, 0.2], [" ", 0.2, 0.3], ["!", 0.3, 0.4]], 1)).toEqual([["hi", 1, 1.2], ["!", 1.3, 1.4]]);
});

test("Voice manages provider settings, caches synthesized clips, and throws ClipMissing for unknown ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-voice-test-"));
  const store = new Store(join(dir, "portal.db"));
  let calls = 0;
  const voice = new Voice(store, join(dir, "clips"), {
    http: async () => {
      calls++;
      return new Response(JSON.stringify({
        audio_base64: Buffer.from("fake-mp3").toString("base64"),
        alignment: {
          characters: ["o", "k"],
          character_start_times_seconds: [0, 0.1],
          character_end_times_seconds: [0.1, 0.2],
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  try {
    const added = voice.putProvider({ kind: "elevenlabs", voice: "v1", voice_name: "Aria" });
    expect(added.active).toBeTruthy();
    expect(voice.setSpeed(1.5).speed).toBe(1.5);
    expect(() => voice.setSpeed(9)).toThrow(BadRequestError);

    const [clip1, timing1] = await voice.speak("Hello world", async () => "sk-secret");
    const [clip2, timing2] = await voice.speak("Hello world", async () => "sk-secret");
    expect(clip1).toBe(clip2);
    expect(timing1).toEqual([["ok", 0, 0.2]]);
    expect(timing2).toEqual(timing1);
    expect(calls).toBe(1);
    expect(voice.clipPath(clip1)).toEndWith(`${clip1}.mp3`);
    expect(() => voice.clipPath("bad")).toThrow(ClipMissing);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
