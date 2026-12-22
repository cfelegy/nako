/** Plan limits for the ChatGPT (Codex) and Antigravity subscriptions, shaped like the Claude pool's windows. */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memberAgyProcess, withMemberAgy } from "./member-agy.ts";
import { agyAccount } from "./signin.ts";
import type { Credential } from "./auth.ts";
import type { FetchLike } from "./http.ts";
import { CODEX_BASE_URL, OPENROUTER_BASE_URL } from "./openai.ts";
import type { UsageWindow } from "./claude-pool.ts";

type Json = Record<string, unknown>;

const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** An ISO reset time, or null for a missing or epoch-zero one (agy reports 1970 for an untouched bucket). */
function resetAt(value: Date): string | null {
  return value.getTime() > 0 ? value.toISOString() : null;
}

const CODEX_WINDOWS_BY_SECONDS: Record<number, string> = { 18000: "Current session", 604800: "Current week" };

/** The usage endpoint beside a Codex base URL: ChatGPT `/backend-api` bases use `/wham/`, others `/api/codex/`. */
function codexUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, "").replace(/\/codex$/, "");
  return base + (base.includes("/backend-api") ? "/wham/" : "/api/codex/") + path;
}

/** Windows are labelled by their published length, since a weekly-only plan reports its week as `primary_window`. */
export function codexWindows(body: Json): UsageWindow[] {
  const rateLimit = object(body.rate_limit);
  const windows: UsageWindow[] = [];
  for (const [key, fallback] of [["primary_window", "Current session"], ["secondary_window", "Current week"]] as const) {
    const window = object(rateLimit[key]);
    const used = number(window.used_percent);
    if (used === null) continue;
    const seconds = number(window.limit_window_seconds);
    const reset = number(window.reset_at);
    windows.push({
      label: (seconds !== null && CODEX_WINDOWS_BY_SECONDS[seconds]) || fallback,
      used_percent: used,
      resets_at: reset === null ? null : resetAt(new Date(reset * 1000)),
    });
  }
  return windows;
}

/** Bind a confirmed action to the login the page displayed, even when the token has no workspace ID. */
export function codexResetAccount(credential: Credential): string {
  if (credential.kind !== "oauth") throw new Error("Sign in with your ChatGPT account");
  return credential.accountId ?? createHash("sha256").update(credential.accessToken).digest("hex");
}

function codexHeaders(credential: Credential): Record<string, string> {
  if (credential.kind !== "oauth") throw new Error("Sign in with your ChatGPT account");
  const headers: Record<string, string> = { authorization: `Bearer ${credential.accessToken}`, accept: "application/json", "user-agent": "nako-bun" };
  if (credential.accountId) headers["ChatGPT-Account-ID"] = credential.accountId;
  return headers;
}

function codexCredits(body: Json) {
  const credits = object(body.credits);
  const raw = credits.balance;
  const balance = number(typeof raw === "string" && raw.trim() ? Number(raw) : raw);
  if (balance === null || balance < 0 || credits.unlimited === true) return undefined;
  const in_use = object(body.rate_limit).limit_reached === true && balance > 0 && credits.has_credits !== false
    && credits.overage_limit_reached !== true && object(body.spend_control).reached !== true;
  return { balance, in_use };
}

export async function codexUsage(credential: Credential, fetchImpl: FetchLike, baseUrl = CODEX_BASE_URL) {
  const res = await fetchImpl(codexUrl(baseUrl, "usage"), { headers: codexHeaders(credential), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`ChatGPT usage request failed (HTTP ${res.status})`);
  const body = object(await res.json());
  const available = number(object(body.rate_limit_reset_credits).available_count);
  return {
    windows: codexWindows(body),
    credits: codexCredits(body),
    ...(available !== null && Number.isSafeInteger(available) && available >= 0
      ? { resets: { available, usable: available > 0, account: codexResetAccount(credential) } } : {}),
  };
}

export async function redeemCodexReset(credential: Credential, fetchImpl: FetchLike, baseUrl: string | undefined, force: boolean) {
  const { windows, resets } = await codexUsage(credential, fetchImpl, baseUrl);
  if (!resets?.usable) throw new Error("No ChatGPT reset credits are available");
  if (!force && !windows.some(window => window.used_percent >= 100)) throw new Error("Confirm before using a reset on a window with allowance remaining");
  const res = await fetchImpl(codexUrl(baseUrl ?? CODEX_BASE_URL, "rate-limit-reset-credits/consume"), {
    method: "POST", headers: { ...codexHeaders(credential), "content-type": "application/json" },
    body: JSON.stringify({ redeem_request_id: crypto.randomUUID() }), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`ChatGPT reset request failed (HTTP ${res.status})`);
  const reply = object(await res.json());
  if (reply.code !== "reset") {
    const messages: Record<string, string> = {
      nothing_to_reset: "ChatGPT reported no limits to reset", no_credit: "No ChatGPT reset credits remain",
      already_redeemed: "ChatGPT already processed this reset",
    };
    throw new Error(messages[String(reply.code)] ?? "ChatGPT did not confirm the reset");
  }
  return { status: "reset", redeemed: true, message: "ChatGPT limits reset." };
}

/** OpenRouter reports dollar balances and key spending rather than a five-hour or weekly window. */
export async function openRouterUsage(credential: Credential, fetchImpl: FetchLike, baseUrl = OPENROUTER_BASE_URL) {
  if (credential.kind !== "api-key") throw new Error("OpenRouter usage needs an API key");
  const getData = async (path: string) => {
    const res = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/" + path, {
      headers: { authorization: `Bearer ${credential.apiKey}`, accept: "application/json" }, signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? object(object(await res.json()).data) : {};
  };
  const [credits, key] = await Promise.all([getData("credits").catch(() => ({} as Json)), getData("key").catch(() => ({} as Json))]);
  const total = number(credits.total_credits), spent = number(credits.total_usage);
  const limit = number(key.limit), remaining = number(key.limit_remaining), usage = number(key.usage);
  const details: string[] = [];
  if (total !== null && spent !== null) details.push(`Credit balance $${(total - spent).toFixed(2)}`);
  if (limit !== null && remaining !== null) details.push(`Key allowance $${remaining.toFixed(2)} of $${limit.toFixed(2)} remaining`);
  if (usage !== null) details.push(`Key spending $${usage.toFixed(2)} total`);
  return { label: "", windows: [], note: details.join(" · ") || "OpenRouter usage could not be read" };
}

const ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";

/** ElevenLabs counts characters per billing month: one window, used share of the limit and when it resets. */
export async function elevenLabsUsage(apiKey: string, fetchImpl: FetchLike, baseUrl = ELEVENLABS_BASE_URL) {
  const res = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/v1/user/subscription", {
    headers: { "xi-api-key": apiKey, accept: "application/json" }, signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const body = res?.ok ? object(await res.json().catch(() => ({}))) : {};
  const used = number(body.character_count), limit = number(body.character_limit), reset = number(body.next_character_count_reset_unix);
  if (used === null || !limit) return { label: "", windows: [], note: "ElevenLabs usage could not be read" };
  return {
    label: "",
    windows: [{ label: "Current month", used_percent: Math.min(100, (used / limit) * 100), resets_at: reset ? resetAt(new Date(reset * 1000)) : null }],
    note: `${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters`,
  };
}

/** "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude/GPT". */
function agyGroup(name: unknown): string {
  const words = String(name ?? "").split(/\s+/).filter(Boolean);
  if (words.at(-1)?.toLowerCase() === "models") words.pop();
  return words.join(" ").replace(" and ", "/");
}

/** One window per agy quota bucket; a bucket without a remaining fraction is skipped, never zero-filled. */
export function agyWindows(body: Json): UsageWindow[] {
  const command = object(body.command);
  const data = body.command ? object(command.data) : body;
  if (body.command && (body.status !== "SUCCESS" || body.num_turns !== 0 || command.name !== "usage")) return [];
  const windows: UsageWindow[] = [];
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    const name = agyGroup(object(group).name);
    for (const item of Array.isArray(object(group).buckets) ? (object(group).buckets as unknown[]) : []) {
      const bucket = object(item);
      const remaining = number(bucket.remaining_fraction);
      if (remaining === null) continue;
      const period = bucket.window === "weekly" ? "7d" : String(bucket.window ?? "");
      const reset = typeof bucket.reset_time === "string" ? new Date(bucket.reset_time) : null;
      windows.push({
        label: [name, period].filter(Boolean).join(" "),
        used_percent: (1 - Math.min(1, Math.max(0, remaining))) * 100,
        resets_at: reset && !Number.isNaN(reset.getTime()) ? resetAt(reset) : null,
      });
    }
  }
  return windows;
}

function parseAgyWindows(text: string): UsageWindow[] {
  try {
    return agyWindows(object(JSON.parse(text)));
  } catch {
    return [];
  }
}

async function runAgy(command: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env) {
  const proc = Bun.spawn([command, ...args], {
    cwd, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    timeout: timeoutMs, killSignal: "SIGKILL",
  });
  const stderr = new Response(proc.stderr).text();
  try {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      text += decoder.decode(chunk, { stream: true });
      // agy can keep running after printing its single JSON response.
      if (args[0] === "usage" && text.trimEnd().endsWith("}")) {
        const windows = parseAgyWindows(text);
        if (windows.length) return { text, windows, signedOut: false };
      }
    }
    const code = await proc.exited;
    const signedOut = code === 1 && /please sign in|not signed in/i.test(await stderr);
    text = code === 0 ? text + decoder.decode() : "";
    return { text, windows: args[0] === "-p" ? parseAgyWindows(text) : [], signedOut };
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await Promise.all([proc.exited, stderr]);
  }
}

async function readAgyUsage(command: string, args: string[], cwd: string, member: boolean) {
  const env = member ? memberAgyProcess(cwd).env : process.env;
  const [{ windows, signedOut }, account] = await Promise.all([runAgy(command, args, cwd, 8_000, env), agyAccount(command, member ? cwd : undefined)]);
  if (signedOut) return { label: "", windows: [], note: "Signed out. Go to Settings > Providers > Add > Antigravity to reconnect." };
  return { label: account?.email ?? "", windows, note: windows.length ? null : "Usage could not be read from Antigravity" };
}

export function memberAgyUsage(home: string, command: string) {
  return withMemberAgy(home, command, dir => readAgyUsage(command, ["usage", "--json"], dir, true));
}

/** The dedicated quota command never opens an interactive login on a signed-out machine. */
export async function agyUsage(command: string) {
  const cwd = mkdtempSync(join(tmpdir(), "nako-agy-usage-"));
  try {
    const version = (await runAgy(command, ["--version"], cwd, 3_000)).text.match(/\d+\.\d+\.\d+/)?.[0];
    // Before 1.1.11 print mode would send "/usage" to the model and spend quota.
    if (!version || !Bun.semver.satisfies(version, ">=1.1.11")) throw new Error("Unsupported agy version");
    const args = Bun.semver.satisfies(version, ">=1.5.22") ? ["usage", "--json"]
      : ["-p", "/usage", "--output-format", "json", "--print-timeout", "6s"];
    return await readAgyUsage(command, args, cwd, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
