import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AppConfig } from "../config/index.ts";

type Settings = { accounts?: Array<{ config_dir?: string; enabled?: boolean }> };

export function claudeAccountId(dir: string): string | undefined {
  try {
    const account = JSON.parse(readFileSync(join(dir, ".claude.json"), "utf8")).oauthAccount;
    if (account?.accountUuid) return JSON.stringify([account.accountUuid, account.organizationUuid]);
  } catch { /* A credential-only directory has no identity metadata. */ }
  return undefined;
}

/** Prefer Nako-owned copies of migrated logins, including when the machine login is the same account. */
export function claudeDirectories(home: string, config: AppConfig): string[] {
  const root = join(home, "claude-logins");
  const local = existsSync(root) ? readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name)) : [];
  const plugins = config.plugins as { entries?: Record<string, { settings?: Settings }> } | undefined;
  const configured = plugins?.entries?.["claude-subscription-directsdk-experimental"]?.settings?.accounts ?? [];
  const disabled = new Set<string>();
  const dirs = new Set(local);
  for (const row of configured) {
    if (typeof row.config_dir !== "string") continue;
    const path = row.config_dir.replace(/^~\//, homedir() + "/");
    if (!isAbsolute(path)) continue;
    const copy = join(root, basename(path));
    const dir = basename(dirname(path)) === "claude-logins" && local.includes(copy) ? copy : path;
    if (row.enabled === false) disabled.add(dir);
    else dirs.add(dir);
  }
  const seen = new Set<string>();
  return [...dirs].filter(dir => {
    if (disabled.has(dir) || !existsSync(join(dir, ".credentials.json"))) return false;
    const key = claudeAccountId(dir) ?? dir;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
