/**
 * Onboarding for desktops on a clean machine: what's missing, the exact command to install it, an
 * optional install, then a real test desktop that is opened, checked and purged.
 */
import { run, which } from "../../../../agent/src/tools/shared.ts";
import type { DesktopManager } from "./manager.ts";

export type Check = { name: string; ok: boolean; found?: string; packages: Record<PackageManager, string[]>; note?: string };
export type PackageManager = "apt" | "dnf" | "pacman";

export function packageManager(): PackageManager | null {
  if (which("apt-get")) return "apt";
  if (which("dnf")) return "dnf";
  if (which("pacman")) return "pacman";
  return null;
}

/** Root runs the package manager directly; anyone else goes through sudo. */
const asRoot = (argv: string[]) => (process.getuid?.() === 0 ? argv : ["sudo", ...argv]);

export function installCommand(pm: PackageManager, packages: string[]): string[] {
  if (pm === "apt") return asRoot(["apt-get", "install", "-y", ...packages]);
  if (pm === "dnf") return asRoot(["dnf", "install", "-y", ...packages]);
  return asRoot(["pacman", "-S", "--needed", "--noconfirm", ...packages]);
}

export async function checkDesktopDeps(manager: DesktopManager): Promise<Check[]> {
  const systemd = (await run(["systemctl", "--user", "is-system-running"]).catch(() => null))?.stdout.trim();
  const unit = `${manager.service}@setup-test.service`;
  const state = await run(["systemctl", "--user", "show", "-p", "LoadState", "--value", unit]).catch(() => null);
  const grim = which("grim");
  return [
    {
      name: "systemd user session",
      ok: systemd !== undefined && systemd !== "" && systemd !== "offline",
      found: systemd,
      packages: { apt: [], dnf: [], pacman: [] },
      note: "desktops run as systemd user units; on a server run `sudo loginctl enable-linger $USER` so they survive logout",
    },
    {
      name: "Wayland desktop service",
      ok: state?.stdout.trim() === "loaded",
      found: unit,
      packages: { apt: [], dnf: [], pacman: [] },
      note: `install ${manager.service}@.service for Hyprland, Chrome and Waymote, then run systemctl --user daemon-reload`,
    },
    { name: "screenshots (grim)", ok: Boolean(grim), found: grim ?? undefined, packages: { apt: ["grim"], dnf: ["grim"], pacman: ["grim"] } },
  ];
}

export type SetupReport = { checks: Check[]; installed: string[]; test: { ok: boolean; detail: string } | null; viewer: string };

async function installMissing(manager: DesktopManager, checks: Check[], install: boolean, log: (line: string) => void): Promise<{ checks: Check[]; installed: string[] }> {
  const pm = packageManager();
  const missing = checks.filter((c) => !c.ok);
  if (missing.length === 0) return { checks, installed: [] };
  if (!pm) {
    log("\nno apt, dnf or pacman found; install the missing pieces with your package manager.");
    return { checks, installed: [] };
  }
  const packages = [...new Set(missing.flatMap((c) => c.packages[pm]))];
  if (!packages.length) return { checks, installed: [] };
  const cmd = installCommand(pm, packages);
  if (!install) {
    log(`\ninstall what's missing with:\n  ${cmd.join(" ")}\nor rerun with --install to run it.`);
    return { checks, installed: [] };
  }
  if (pm === "apt") await run(asRoot(["apt-get", "update"]), { timeoutMs: 300_000 });
  log(`\ninstalling: ${cmd.join(" ")}`);
  const res = await run(cmd, { timeoutMs: 900_000 });
  if (res.exitCode !== 0) log(`install failed: ${(res.stderr || res.stdout).trim().split("\n").slice(-5).join("\n")}`);
  const after = await checkDesktopDeps(manager);
  for (const c of after.filter((x) => !x.ok)) log(`still missing  ${c.name}`);
  return { checks: after, installed: res.exitCode === 0 ? packages : [] };
}

/** Opens a throwaway desktop, checks Chrome and the viewer answer, and purges it. */
export async function testDesktop(manager: DesktopManager, log: (line: string) => void): Promise<{ ok: boolean; detail: string }> {
  const name = `setup-test-${Date.now().toString(36)}`;
  log(`\nopening test desktop ${name}...`);
  let test: { ok: boolean; detail: string };
  try {
    const desk = await manager.open(name, null);
    const viewerOk = await fetch(`http://127.0.0.1:${desk.viewerPort}/`).then((r) => r.ok, () => false);
    test = desk.state === "running" && viewerOk
      ? { ok: true, detail: `Chrome answered on ${desk.cdp} and the viewer served on port ${desk.viewerPort}` }
      : { ok: false, detail: `state ${desk.state}, viewer ${viewerOk ? "up" : "down"}; see journalctl --user -u '${manager.service}@${name}.service'` };
  } catch (error) {
    test = { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    if (manager.read(name)) await manager.purge(name).catch(() => undefined);
  }
  log(`${test.ok ? "test desktop works" : "test desktop failed"}: ${test.detail}`);
  return test;
}

/** Runs the onboarding: checks, optional install, re-check, then a real test desktop. */
export async function runSetup(manager: DesktopManager, options: { install: boolean; test: boolean; log: (line: string) => void }): Promise<SetupReport> {
  const { log } = options;
  const first = await checkDesktopDeps(manager);
  for (const c of first) log(`${c.ok ? "ok     " : "missing"}  ${c.name}${c.found ? `  (${c.found})` : ""}${!c.ok && c.note ? `\n         ${c.note}` : ""}`);
  const { checks, installed } = await installMissing(manager, first, options.install, log);
  const viewer = manager.config.viewer_url
    ? `viewer links follow desktops.viewer_url: ${manager.config.viewer_url}`
    : "viewer links are loopback only (http://127.0.0.1:<port>/). To reach them from elsewhere, set desktops.viewer_url (e.g. https://desk-{name}.example.com/) and put an authenticating proxy in front; desktops.expose_command runs after each start to register it.";
  log(`\n${viewer}`);
  const blocking = checks.some((c) => !c.ok && !c.name.startsWith("screenshots"));
  if (!options.test || blocking) return { checks, installed, test: null, viewer };
  return { checks, installed, test: await testDesktop(manager, log), viewer };
}

