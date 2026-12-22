import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";

export function expandPath(path: string, cwd: string): string {
  const p = path.trim();
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

export function scratchDir(rootHome: string): string {
  const dir = join(rootHome, "cache", "scratch");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Saves full text that was too large to return inline; returns the file path. */
export function spill(rootHome: string, prefix: string, text: string): string {
  const path = join(scratchDir(rootHome), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(path, text, "utf8");
  return path;
}

/** Keeps the head and tail of `text` within `limit` chars, noting what was cut. */
export function headTail(text: string, limit: number, footer = ""): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const half = Math.floor(limit / 2);
  const omitted = text.length - half * 2;
  return {
    text: `${text.slice(0, half)}\n\n[... ${omitted} characters omitted ...]${footer}\n\n${text.slice(-half)}`,
    truncated: true,
  };
}

export function which(cmd: string): string | null {
  return Bun.which(cmd);
}

/**
 * The bash that runs shell commands. On Windows, `bash` on PATH is WSL's launcher, which fails
 * when the default distro has no bash (Docker Desktop's), so Git for Windows' bash runs them there.
 */
export function bashPath(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  exists: (path: string) => boolean = existsSync,
  find: (cmd: string) => string | null = which,
): string {
  if (platform !== "win32") return "bash";
  const git = find("git");
  const candidates = [
    git && win32.join(win32.dirname(win32.dirname(git)), "bin", "bash.exe"),
    env.ProgramFiles && win32.join(env.ProgramFiles, "Git", "bin", "bash.exe"),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ];
  const bash = candidates.find((path): path is string => Boolean(path) && exists(path as string));
  if (!bash) throw new Error("Shell commands on Windows need Git for Windows (winget install Git.Git), then a Nako restart");
  return bash;
}

export type RunResult = { stdout: string; stderr: string; exitCode: number };

// Login changes can come from a different process. Keep checking while a
// coworker's host command is alive, including after a background turn ends.
export function watchJob(check: (() => Promise<void>) | undefined, stop: () => void, done: Promise<unknown>) {
  if (!check) return;
  let active = true;
  const tick = async () => {
    try { await check(); }
    catch { if (active) stop(); return; }
    if (active) timer = setTimeout(tick, 500);
  };
  let timer = setTimeout(tick, 500);
  const clear = () => { active = false; clearTimeout(timer); };
  void done.then(clear, clear);
}

export async function run(
  argv: string[],
  options?: { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string | undefined> },
): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    cwd: options?.cwd,
    env: options?.env,
    stdin: options?.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = options?.timeoutMs ? setTimeout(() => proc.kill("SIGKILL"), options.timeoutMs) : undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}
