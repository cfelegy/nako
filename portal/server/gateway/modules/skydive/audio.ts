import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const frame = 960 * 2; // Freefall reads 20 ms of mono 48 kHz s16le at a time.
const capacity = 350 * 48 * 2;

const pacat = `#!/bin/sh
for arg do
  case "$arg" in
    --record) exec /usr/bin/cat < "$HOME/mic" ;;
  esac
done
exit 1
`;

function append(queue: Buffer, chunk: Buffer) {
  const bytes = Buffer.concat([queue, chunk]);
  // Drop old samples in pairs. A split playback sample waits for its high byte.
  return bytes.subarray(Math.max(0, bytes.length - bytes.length % 2 - capacity));
}

// Playback belongs to the call, not the remote driver. It survives private takeovers.
export function nakoVoice(failed: () => void) {
  let playback = Buffer.alloc(0);
  let speech: ChildProcess | undefined;
  let last = "";
  let spoken = 0;
  function interrupt() {
    speech?.kill();
    speech = undefined;
    playback = Buffer.alloc(0);
  }
  const speak = (label: string) => {
    const binary = Bun.which("ffmpeg", { PATH: "/usr/bin" }) ?? Bun.which("ffmpeg");
    if (!binary) return failed();
    // Only plain text inside the filter. No quotes, escapes or filter syntax.
    const text = label.replace(/[^a-zA-Z0-9 .!?-]/g, " ").replace(/ +/g, " ").trim();
    if (!text || (text === last && performance.now() - spoken < 4000)) return;
    last = text;
    spoken = performance.now();
    interrupt();
    const child = spawn(binary, ["-nostdin", "-v", "error", "-filter_complex_script", "pipe:0", "-f", "s16le", "-"], {
      env: {}, cwd: "/", stdio: ["pipe", "pipe", "ignore"],
    });
    speech = child;
    child.stdout.on("data", (chunk: Buffer) => {
      if (speech === child) playback = append(playback, chunk);
    });
    child.on("error", () => { if (speech === child) failed(); });
    child.once("close", code => {
      if (speech !== child) return;
      speech = undefined;
      if (code !== 0) failed();
    });
    child.stdin.on("error", () => { if (speech === child) failed(); });
    child.stdin.end(`flite=text='${text}':voice=slt,aresample=48000,asetnsamples=n=960,arealtime`);
  };

  return {
    speak, interrupt,
    read() {
      const end = playback.length - playback.length % 2;
      const audio = playback.toString("base64", 0, end);
      playback = playback.subarray(end);
      return audio;
    },
  };
}

export function voicePipes(home: string, failed: () => void) {
  const micPath = join(home, "mic");
  execFileSync("/usr/bin/mkfifo", ["-m", "600", micPath], { env: {}, stdio: "ignore", timeout: 2000 });
  writeFileSync(join(home, "pacat"), pacat, { mode: 0o700, flag: "wx" });

  let recorder: number | undefined;
  let closed = false;
  let pending = Buffer.alloc(0);
  const input = Buffer.alloc(frame);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (recorder !== undefined) closeSync(recorder);
  }

  function capture() {
    input.fill(0);
    pending.copy(input);
    pending = pending.subarray(frame);
    // Don't queue silence in the FIFO while Freefall is still starting.
    if (recorder === undefined) {
      try {
        recorder = openSync(micPath, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENXIO") return;
        throw error;
      }
    }
    writeSync(recorder, input); // Below PIPE_BUF, so writes are atomic.
  }

  function tick() {
    try {
      capture();
    } catch {
      close();
      failed();
      return;
    }
    // Anchor to the sample clock so timer jitter doesn't accumulate as latency.
    const now = performance.now();
    next = Math.max(next + 20, now);
    timer = setTimeout(tick, next - now).unref();
  }
  let next = performance.now() + 20;
  let timer = setTimeout(tick, 20).unref();

  return {
    close,
    exchange(mic?: string) {
      if (closed) return "";
      // Mute discards queued speech. A poll between capture frames does not.
      if (mic === undefined) pending = Buffer.alloc(0);
      else if (mic) pending = append(pending, Buffer.from(mic, "base64"));
      return "";
    },
  };
}
