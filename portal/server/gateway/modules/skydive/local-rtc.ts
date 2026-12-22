import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

export type Peer = { stdin: Writable; stdout: Readable; kill(): void };

function binary() {
  const local = join(homedir(), ".local/share/nako/skydive");
  return Bun.which("freefall-rtc", { PATH: local }) ?? Bun.which("freefall-rtc");
}

export function hasLocalDive() { return !!binary(); }

function launch(failed: () => void, home?: string): Peer {
  const file = binary();
  if (!file) throw new Error("Install Freefall RTC on the gateway first.");
  // The only pacat the worker may run is the session's FIFO adapter.
  if (home !== undefined && (!home.startsWith("/") || home.includes(":"))) throw new Error("Invalid Dive audio directory");
  const env = home ? { HOME: home, PATH: home } : { PATH: "/dev/null" };
  const child = spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], env, cwd: "/", detached: !!home });
  child.on("error", failed).on("exit", failed);
  return {
    stdin: child.stdin, stdout: child.stdout,
    kill() {
      // The adapter can still be blocked opening a FIFO when the worker exits.
      if (home && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* already gone */ }
      }
      child.kill("SIGKILL");
    },
  };
}

export function openRtc(onPacket: (packet: unknown) => void, failed: () => void, start = launch, home?: string) {
  let stopped = false;
  const peer = start(fail, home);
  const { stdin, stdout } = peer;
  let pending = 0;
  let sendingFrame = false;
  let partial = "";

  function close() {
    if (stopped) return;
    stopped = true;
    peer.kill();
    stdin.destroy();
    stdout.destroy();
  }

  function fail() {
    if (stopped) return;
    close();
    failed();
  }

  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    try {
      partial += chunk;
      if (partial.length > 512 * 1024) return fail();
      const lines = partial.split("\n");
      partial = lines.pop()!;
      for (const line of lines) if (!stopped) onPacket(JSON.parse(line));
    } catch { fail(); }
  });
  stdout.on("error", fail).on("close", fail).on("end", fail);
  stdin.on("error", fail);
  return {
    close,
    write(message: object, delivered?: () => void) {
      if (stopped) return;
      const image = Buffer.isBuffer(message);
      // Bun child stdin can report zero writableLength even while a write is blocked.
      if (image && sendingFrame) return;
      const payload = image ? message : Buffer.from(JSON.stringify(message));
      const bytes = 4 + payload.length;
      if (!stdin.writable || pending + bytes > 4 * 1024 * 1024) return fail();
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(payload.length);
      pending += bytes;
      if (image) sendingFrame = true;
      stdin.write(Buffer.concat([size, payload]), error => {
        pending -= bytes;
        if (image) sendingFrame = false;
        if (error) fail();
        else if (!stopped) delivered?.();
      });
    },
  };
}
