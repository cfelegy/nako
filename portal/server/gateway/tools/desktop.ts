import { join } from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { assertDesktopAccess, type ChatLiveness, desktopLabels, DesktopManager, type DesktopStatus } from "../desktops/manager.ts";
import { assertVaultDesktopAccess, markVaultDesktop, ownerCall, vaultDesktop } from "../desktops/nakopass.ts";
import { privateAccess, sharedGeneration } from "../desktops/privacy.ts";
import { desktopsConfig } from "../desktops/reaper.ts";
import { defineTool, type ContentResult, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import { scratchDir } from "../../../../agent/src/tools/shared.ts";

function shown(s: DesktopStatus, allowed = false) {
  const { name, state, owner, task, stack, since } = s;
  const details = { name, state, owner, task, stack, since };
  if (allowed) return { ...details, cdp: s.cdp, private: true };
  try { sharedGeneration(s); }
  catch {
    return { ...details, privacy: "Sharing paused. Wait for sign-in to finish. Never use a direct browser connection." };
  }
  return { ...details, viewer: s.viewer, cdp: s.cdp };
}

export function createDesktopTools(deps: {
  rootHome: string;
  config: () => AppConfig | undefined | Promise<AppConfig | undefined>;
  chats?: Pick<ChatLiveness, "live">;
  /** Runs once Chrome answers after an owner's open, before the desktop is handed back. */
  opened?: (manager: DesktopManager, desk: DesktopStatus) => Promise<void>;
}): RegisteredTool[] {
  const manager = async () => new DesktopManager(desktopsConfig(await deps.config()), deps.rootHome);
  return [
    defineTool({
      name: "desktop",
      description:
        "Wayland desktops with separate displays and Chrome profiles, not OS sandboxes. Open by name for a viewer link and CDP URL. Drive Chrome with browser_exec(desktop=name). New desktops belong to this chat (idle stop, deleted when the chat ends) unless you set task for recurring work. Reopen the same name on later runs. Add stack to link a development environment. stop keeps the profile; release deletes only this chat's desktop. screenshot captures the whole screen. list / info.",
      parameters: z.object({
        action: z.enum(["open", "info", "list", "screenshot", "stop", "release"]),
        name: z.string().optional(),
        task: desktopLabels.shape.task.describe("Open: recurring task label, e.g. Weekly reports. Keeps this desktop across chats until explicitly deleted."),
        stack: desktopLabels.shape.stack.describe("Open: attach to this environment name without changing the stack or desktop lifetime."),
      }),
      execute: async ({ action, name, task, stack }, ctx): Promise<unknown> => {
        if (action !== "open" && (task || stack)) return { error: "task and stack are only for open" };
        const m = await manager();
        if (action === "list") {
          const visible = (await m.statuses()).filter(s => ownerCall(ctx) || !vaultDesktop(m, s));
          return { desktops: visible.map(s => shown(s, !!privateAccess(m, s, ctx.sessionId))) };
        }
        if (!name) return { error: `${action} needs a desktop name` };
        const existing = m.read(name);
        if (existing) assertVaultDesktopAccess(m, existing, ctx);
        if (existing && action !== "info") await assertDesktopAccess(existing, ctx.sessionId, deps.chats, m);
        if (action === "open") {
          const opened = await m.open(name, existing ? existing.owner : ctx.sessionId, { task, stack, createOnly: !existing, use: ctx });
          if (ownerCall(ctx)) {
            markVaultDesktop(m, opened);
            if (opened.state === "running") await deps.opened?.(m, opened);
          }
          return { ...shown(opened, !!privateAccess(m, opened, ctx.sessionId)), note: opened.state === "running" ? undefined : "Chrome hasn't opened its CDP port yet; retry info in a few seconds" };
        }
        if (!existing) return { error: `no desktop ${name}` };
        if (action === "info") return shown(await m.status(existing), !!privateAccess(m, existing, ctx.sessionId));
        if (action === "stop") {
          await m.stop(name);
          return { stopped: name };
        }
        if (action === "release") {
          if (!existing.owner) return { error: `${name} isn't owned by a chat; delete it from Desktops or the CLI` };
          await m.purge(name, existing.owner);
          return { released: name };
        }
        m.touch(name, ctx);
        const out = join(scratchDir(deps.rootHome), `desktop-${name}-${Date.now()}.png`);
        await m.screenshot(name, out, ctx.sessionId);
        const png = readFileSync(out);
        rmSync(out, { force: true });
        const result: ContentResult = { content: [{ type: "image", mimeType: "image/png", base64: png.toString("base64") }] };
        return result;
      },
    }),
  ];
}
