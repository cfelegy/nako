import type { ModuleContext } from "../api.ts";
import { ownerMessage } from "./freefall.ts";

const frame = 960 * 2; // 20 ms at 48 kHz, mono signed PCM16
const pause = 28;
const maxFrames = 1000;
const floorStep = 50; // 1 s sub-window; two sub-windows track a 2 s noise floor
const tooLong = "Speech was too long. Try again.";

// Hex takes 16 kHz mono WAV. Average each group of three samples as we downsample.
function wav(frames: Buffer[]) {
  const data = Buffer.concat(frames);
  const bytes = data.length / 3;
  const audio = Buffer.alloc(44 + bytes);
  audio.write("RIFF");
  audio.writeUInt32LE(36 + bytes, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(bytes, 40);
  for (let i = 0; i < data.length; i += 6) {
    audio.writeInt16LE(Math.round((data.readInt16LE(i) + data.readInt16LE(i + 2) + data.readInt16LE(i + 4)) / 3), 44 + i / 3);
  }
  return audio;
}

function frameRms(chunk: Buffer) {
  let power = 0;
  for (let i = 0; i < frame; i += 2) power += chunk.readInt16LE(i) ** 2;
  return Math.sqrt(power / (frame / 2));
}

export class GuidedCall {
  notice = "";
  private tail = Buffer.alloc(0);
  private frames: Buffer[] = [];
  private voiced = 0;
  private quiet = 0;
  private peak = 0;
  private noise = 100;
  private floorPrev = Infinity;
  private floorCur = Infinity;
  private floorCount = 0;
  private discarding = false;
  private drainOnIdle = false;
  private generation = 0;
  private working = false;

  get busy() {
    return this.working || this.voiced >= 4;
  }

  constructor(private ctx: ModuleContext, private call: {
    submit(text: string): void;
    onStart(): void;
    onSpeech(): void;
    onIdle?(): void;
  }) {}

  // Typed instructions, takeover and hangup invalidate outstanding speech.
  reset() {
    this.generation++;
    this.tail = Buffer.alloc(0);
    this.frames = [];
    this.voiced = this.quiet = this.peak = 0;
    this.floorPrev = this.floorCur = Infinity;
    this.floorCount = 0;
    this.notice = "";
    this.discarding = false;
    this.drainOnIdle = false;
  }

  // Muting flushes buffered or in-flight speech instead of dropping what Dive already heard.
  flushMute() {
    this.tail = Buffer.alloc(0);
    if (this.discarding) {
      this.discarding = false;
      this.quiet = 0;
      if (this.notice === tooLong) this.notice = "";
      return;
    }
    if (this.voiced >= 4) {
      if (this.working) this.drainOnIdle = true;
      else this.flush(true);
    } else {
      this.frames = [];
      this.voiced = this.quiet = this.peak = 0;
      if (!this.working && !this.notice.startsWith("Couldn’t")) this.notice = "";
    }
  }

  private onsetThreshold() {
    return Math.max(350, this.noise * 2 + 150);
  }

  private holdThreshold() {
    return Math.max(250, this.noise * 1.6 + 100);
  }

  private trackNoise(rms: number, quiet: boolean) {
    if (quiet) this.noise += (rms - this.noise) * (rms < this.noise ? 0.06 : 0.04);
    if (rms < this.floorCur) this.floorCur = rms;
    if (++this.floorCount < floorStep) return;
    const prev = this.floorPrev;
    const cur = this.floorCur;
    this.floorPrev = cur;
    this.floorCur = Infinity;
    this.floorCount = 0;
    if (Number.isFinite(prev)) {
      const floor = Math.min(prev, cur);
      if (floor > this.noise) this.noise += (floor - this.noise) * 0.75;
    }
  }

  listen(pcm: string) {
    if (!pcm) return;
    const bytes = Buffer.concat([this.tail, Buffer.from(pcm, "base64")]);
    let offset = 0;
    for (; offset + frame <= bytes.length; offset += frame) {
      this.capture(bytes.subarray(offset, offset + frame));
    }
    this.tail = bytes.subarray(offset);
  }

  private isSpeaking(rms: number) {
    return rms > (this.voiced ? this.holdThreshold() : this.onsetThreshold());
  }

  private dropCapture() {
    this.frames = this.frames.slice(-10);
    this.voiced = this.quiet = this.peak = 0;
  }

  private discard(rms: number) {
    const speaking = rms > this.onsetThreshold();
    this.trackNoise(rms, !speaking);
    this.quiet = speaking ? 0 : this.quiet + 1;
    if (this.quiet < pause) return;
    this.discarding = false;
    this.quiet = 0;
    if (this.notice === tooLong) this.notice = "";
    if (!this.busy) this.call.onIdle?.();
  }

  private capture(chunk: Buffer) {
    const rms = frameRms(chunk);
    if (this.discarding) return this.discard(rms);
    const prevNoise = this.noise;
    this.trackNoise(rms, !this.isSpeaking(rms));
    if (this.noise > prevNoise && this.voiced && this.peak <= this.onsetThreshold()) {
      this.dropCapture();
      if (this.notice === "Listening…") this.notice = "";
      if (!this.busy) this.call.onIdle?.();
    }
    this.frames.push(chunk);
    if (this.isSpeaking(rms)) {
      if (!this.voiced) this.call.onStart();
      this.voiced++;
      if (rms > this.peak) this.peak = rms;
      if (this.voiced === 4) this.call.onSpeech();
      this.quiet = 0;
      if (this.voiced >= 4) this.notice = "Listening…";
    } else {
      this.quiet++;
      if (this.voiced < 4 && this.quiet >= 4) this.voiced = this.peak = 0;
    }
    if (!this.voiced && this.frames.length > 10) this.frames = this.frames.slice(-10);
    // Never act on a truncated instruction or on its tail.
    if (this.frames.length >= maxFrames) {
      if (this.voiced < 4) this.dropCapture();
      else {
        this.reset();
        this.discarding = true;
        this.notice = tooLong;
      }
    }
    this.flush();
  }

  private flush(force = false) {
    if (this.working || this.voiced < 4 || (!force && this.quiet < pause)) return;
    const clip = wav(this.frames);
    this.frames = [];
    this.voiced = this.quiet = this.peak = 0;
    this.drainOnIdle = false;
    this.working = true;
    const generation = this.generation;
    this.notice = "Transcribing…";
    void this.decide(clip, generation).catch(() => {
      if (this.generation === generation) {
        this.reset();
        this.notice = "Couldn’t process speech. Check dictation in Settings → Models or type instead.";
      }
    }).finally(() => {
      this.working = false;
      this.flush(this.drainOnIdle);
      if (!this.busy) this.call.onIdle?.();
    });
  }

  private async decide(clip: Buffer, generation: number) {
    const line = (await this.ctx.transcribe(clip)).trim();
    if (generation !== this.generation) return;
    if (!line) {
      if (this.voiced < 4) this.notice = "Didn’t catch that.";
      return;
    }
    this.notice = this.voiced >= 4 ? "Listening…" : "";
    try {
      this.call.submit(ownerMessage(line));
    } catch {
      this.notice = "Give a plain message.";
    }
  }
}
