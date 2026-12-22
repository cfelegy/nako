/** Subprocess execution helper for machine jobs and release updates. */
import { closeSync, openSync, statSync } from "node:fs";
import { constants } from "node:os";

export type RunMode = { log: string } | { capture: "text" | "bytes" };
export type RunResult = { returncode: number; stdout: string | null };
export type Runner = (argv: unknown[], timeout: number, mode: RunMode) => Promise<RunResult>;

export class ProcessError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ProcessError";
  }
}

export class ProcessTimeoutError extends Error {
  override name = "ProcessTimeoutError";
}

export const isOSError = (error: unknown): boolean =>
  error instanceof ProcessError || (error instanceof Error && typeof (error as { code?: unknown }).code === "string");
export const isTimeout = (error: unknown): boolean => error instanceof ProcessTimeoutError;

export function checkArgv(argv: unknown[]): string[] {
  if (!argv.length) throw new RangeError("argv must not be empty");
  for (const arg of argv) {
    if (typeof arg !== "string") throw new TypeError(`expected string argument, got ${typeof arg}`);
    if (arg.includes("\0")) throw new Error("embedded null byte in argument");
  }
  return argv as string[];
}

function resolveExecutable(name: string): string {
  if (!name) throw new ProcessError("EACCES", "empty program name");
  if (name.includes("/")) return name;
  let denied = false;
  for (const dir of (process.env.PATH ?? "/bin:/usr/bin").split(":")) {
    const path = dir ? `${dir}/${name}` : name;
    try {
      const st = statSync(path);
      if (st.isFile() && (st.mode & 0o111) !== 0) return path;
      denied = true;
    } catch {
      continue;
    }
  }
  throw new ProcessError(denied ? "EACCES" : "ENOENT", `${denied ? "Permission denied" : "No such file or directory"}: ${name}`);
}

const universal = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

export const runProcess: Runner = async (argv, timeout, mode) => {
  const args = checkArgv(argv);
  let logFd: number | undefined;
  if ("log" in mode) logFd = openSync(mode.log, "a");
  try {
    const out = logFd ?? "pipe";
    const proc = Bun.spawn([resolveExecutable(args[0]!), ...args.slice(1)], {
      argv0: args[0], stdin: "ignore", stdout: out, stderr: out, env: { ...process.env },
    });
    const reads = logFd === undefined
      ? [new Response(proc.stdout as ReadableStream).bytes(), new Response(proc.stderr as ReadableStream).bytes()]
      : [Promise.resolve(new Uint8Array()), Promise.resolve(new Uint8Array())];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((done) => (timer = setTimeout(() => done("timeout"), Math.max(0, timeout * 1000))));
    const finished = await Promise.race([Promise.all([...reads, proc.exited]), expired]);
    clearTimeout(timer);
    if (finished === "timeout") {
      proc.kill("SIGKILL");
      await proc.exited;
      throw new ProcessTimeoutError(`Command ${JSON.stringify(args)} timed out after ${timeout} seconds`);
    }
    const [stdout] = finished as unknown as [Uint8Array, Uint8Array];
    const text = "capture" in mode && mode.capture === "text" ? universal(new TextDecoder().decode(stdout)) : null;
    const signal = proc.signalCode as keyof typeof constants.signals | null;
    return { returncode: proc.exitCode ?? -(signal ? constants.signals[signal] : 0), stdout: text };
  } finally {
    if (logFd !== undefined) closeSync(logFd);
  }
};
