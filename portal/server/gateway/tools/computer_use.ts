import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineTool, type ContentResult, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { run, scratchDir, which } from "../../../../agent/src/tools/shared.ts";

/** Friendly action names mapped to cua-driver tools. */
const ALIASES: Record<string, string> = {
  screenshot: "get_desktop_state",
  type: "type_text",
  key: "press_key",
  move: "move_cursor",
};

function findManagedCuaDriver(rootHome: string): string | null {
  const roots = [join(rootHome, "tools"), join(homedir(), ".nako", "tools"), join(homedir(), ".hermes", "tools")];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root).toSorted().toReversed()) {
      if (!entry.startsWith("cua-driver")) continue;
      const candidate = join(root, entry, "cua-driver");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function createComputerUseTools(deps: { rootHome: string; binary?: string; socket?: string }): RegisteredTool[] {
  const binary = () => deps.binary ?? process.env.CUA_DRIVER_PATH ?? which("cua-driver") ?? findManagedCuaDriver(deps.rootHome);
  return [
    defineTool({
      name: "computer_use",
      description:
        "Drive the desktop through the host's cua-driver: screenshot, click, double_click, right_click, type (type_text), key (press_key), hotkey, scroll, drag, move, list_windows, get_window_state, launch_app, or any other cua-driver tool by name. `args` is that tool's JSON input (see action=list_tools / describe). Screenshots come back as images.",
      parameters: z.object({
        action: z.string().min(1),
        args: z.record(z.string(), z.unknown()).default({}),
      }),
      execute: async ({ action, args }): Promise<unknown> => {
        const bin = binary();
        if (!bin || !existsSync(bin)) return { error: "cua-driver is not installed on this host (set CUA_DRIVER_PATH or put it on PATH)" };
        const socket = deps.socket ? ["--socket", deps.socket] : [];
        if (action === "list_tools") {
          const res = await run([bin, "list-tools"], { timeoutMs: 30_000 });
          return res.exitCode === 0 ? { tools: res.stdout.trim() } : { error: res.stderr.trim() || res.stdout.trim() };
        }
        if (action === "describe") {
          const res = await run([bin, "describe", String(args.tool ?? "")], { timeoutMs: 30_000 });
          return res.exitCode === 0 ? { description: res.stdout.trim() } : { error: res.stderr.trim() || res.stdout.trim() };
        }
        const tool = ALIASES[action] ?? action;
        const shot = join(scratchDir(deps.rootHome), `cua-${Date.now()}.png`);
        const res = await run([bin, "call", ...socket, tool, JSON.stringify(args), "--screenshot-out-file", shot], { timeoutMs: 120_000 });
        const text = (res.stdout.trim() || res.stderr.trim()).replaceAll(/\n?Cua Driver sends content-free.*$/gm, "");
        if (res.exitCode !== 0) {
          rmSync(shot, { force: true });
          return { error: text || `cua-driver exited ${res.exitCode}` };
        }
        if (!existsSync(shot)) return { result: text };
        const png = readFileSync(shot);
        rmSync(shot, { force: true });
        const out: ContentResult = {
          content: [
            { type: "text", text },
            { type: "image", mimeType: "image/png", base64: png.toString("base64") },
          ],
        };
        return out;
      },
    }),
  ];
}
