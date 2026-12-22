import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BadRequestError } from "../errors.ts";
import { type AccountProvider, type LoginResult, isAccountProvider, saveLogin } from "./accounts.ts";
import { memberAgyProcess, requireMemberAgy, saveMemberAgy } from "./member-agy.ts";
import { memberCliEnv } from "./member-cli.ts";

type SigninProvider = AccountProvider | "antigravity";
type Prompt = { attempt: string; mode: "paste"; url: string } |
  { attempt: string; mode: "code"; user_code: string; verification_url: string; poll_interval: number };
type State = { status: "pending" } | { status: "done"; result: LoginResult } | { status: "error"; error: string };
type Attempt = {
  home: string;
  provider: SigninProvider;
  state: State;
  finish: (code: string) => Promise<LoginResult>;
  stop: () => void;
};

function parsePrompt(provider: SigninProvider, attempt: string, output: string): Prompt | undefined {
  const plain = stripVTControlCharacters(output);
  if (provider === "antigravity") {
    const url = plain.match(/(https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?\S+)\s/)?.[1];
    if (url) return { attempt, mode: "paste", url };
  } else if (provider === "claude-subscription") {
    const url = plain.match(/(https:\/\/claude\.ai\/oauth\/authorize\?\S+)\s/)?.[1];
    if (url) return { attempt, mode: "paste", url };
  } else {
    const verification = "https://auth.openai.com/codex/device";
    const code = plain.slice(plain.indexOf(verification)).match(/^\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\s*$/m)?.[1];
    if (plain.includes(verification) && code) {
      return { attempt, mode: "code", user_code: code, verification_url: verification, poll_interval: 3 };
    }
  }
  return undefined;
}

function loginEnvironment(directory: string, provider: SigninProvider, member: boolean) {
  const agy = provider === "antigravity";
  const env: NodeJS.ProcessEnv = !member ? { ...process.env } : agy ? memberAgyProcess(directory).env : memberCliEnv(directory);
  env.BROWSER = "/bin/true";
  if (agy) env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  else env[provider === "claude-subscription" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] = directory;
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN", "OPENAI_API_KEY"]) delete env[name];
  return env;
}

export async function agyAccount(command: string, directory?: string) {
  try {
    const proc = Bun.spawn([command, "login", "--status"], {
      ...(directory ? memberAgyProcess(directory) : { env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } }),
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 3_000, killSignal: "SIGKILL",
    });
    const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (code !== 0) return null;
    const email = stripVTControlCharacters(output).match(/^Signed in as ([^\s@]+@[^\s@]+)(?:\s|$)/im)?.[1] ?? "";
    return { id: "antigravity", label: "Antigravity", email, plan: "", signed_in: true, removable: false };
  } catch {
    return null;
  }
}

/** Only the owner uses the machine-wide agy login. All member sign-ins are staged per attempt. */
export class ProviderSignIns {
  readonly #attempts = new Map<string, Attempt>();
  constructor(
    readonly changed: (home: string) => void,
    readonly commands: Partial<Record<SigninProvider, string | null>> = {},
  ) {}

  async start(home: string, provider: string): Promise<Prompt> {
    if (!isAccountProvider(provider) && provider !== "antigravity") throw new Error("Unsupported sign-in provider");
    return this.#start(home, provider);
  }

  async startMember(home: string, provider: string, canSave: () => Promise<boolean>): Promise<Prompt> {
    if ((!isAccountProvider(provider) && provider !== "antigravity") || typeof canSave !== "function") throw new Error("Unsupported sign-in provider");
    return this.#start(home, provider, canSave);
  }

  #checkMember(home: string, provider: string) {
    for (const attempt of this.#attempts.values()) {
      if (attempt.home === home && attempt.provider === provider && attempt.state.status === "pending") {
        throw new BadRequestError("Finish or cancel the pending sign-in first");
      }
    }
  }

  async #start(home: string, provider: SigninProvider, canSave?: () => Promise<boolean>): Promise<Prompt> {
    const agy = provider === "antigravity";
    const claude = provider === "claude-subscription";
    const command = agy ? (this.commands.antigravity === undefined ? Bun.which("agy") : this.commands.antigravity)
      : this.commands[provider] ?? (claude ? "claude" : "codex");
    if (!command) throw new Error("Install the Antigravity CLI (agy) on the host first.");
    const root = join(home, ".provider-signins");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (canSave && agy) await requireMemberAgy(command, root);
    if (canSave) this.#checkMember(home, provider);
    const directory = mkdtempSync(join(root, "login-"));
    const memberAgy = agy && canSave ? directory : undefined;
    const id = randomUUID();
    const env = loginEnvironment(directory, provider, !!canSave);
    const args = agy ? ["login", "--no-browser"]
      : claude ? ["auth", "login", "--claudeai"]
      : ["login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'];
    if (claude && canSave) args.unshift("--setting-sources", "", "--strict-mcp-config");
    const child = spawn(command, args, { env, cwd: agy || canSave ? directory : undefined, detached: true, stdio: "pipe" });
    const prompt = Promise.withResolvers<Prompt>();
    const completed = Promise.withResolvers<State>();
    let shown = false;
    let submitted = false;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    let output = "";
    const read = (chunk: string) => {
      if (shown) return;
      output = (output + chunk).slice(-16384);
      const match = parsePrompt(provider, id, output);
      if (match) {
        shown = true;
        output = "";
        clearTimeout(startTimer);
        prompt.resolve(match);
      }
    };
    const abort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
    };
    const attempt: Attempt = {
      home, provider, state: { status: "pending" },
      finish: async (value) => {
        if (provider === "openai-codex") throw new Error("Complete the OpenAI sign-in on the provider page");
        const code = value.trim();
        if (!code || /[\r\n]/.test(code)) throw new Error("Paste a single authorization code or callback URL.");
        if (attempt.state.status === "pending" && !submitted) {
          submitted = true;
          finishTimer = setTimeout(abort, 90_000);
          child.stdin.end(code + "\n");
        }
        const state = await completed.promise;
        if (state.status === "done") return state.result;
        throw new Error(state.status === "error" ? state.error : "Sign-in expired");
      },
      stop: () => {
        this.#attempts.delete(id);
        clearTimeout(expiry);
        clearTimeout(startTimer);
        abort();
      },
    };
    this.#attempts.set(id, attempt);
    const expiry = setTimeout(attempt.stop, 15 * 60_000);
    const startTimer = setTimeout(() => {
      prompt.reject(new Error("The provider did not return a sign-in link in time. Try again."));
      attempt.stop();
    }, 25_000);
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
    child.stdin.on("error", abort);
    child.on("error", () => prompt.reject(new Error(`Could not start the ${agy ? "Antigravity (agy)" : claude ? "Claude" : "Codex"} CLI`)));
    child.once("close", async (exitCode) => {
      clearTimeout(startTimer);
      clearTimeout(finishTimer);
      try {
        if (exitCode !== 0 || !shown) throw new Error("Sign-in did not complete. Start it again.");
        const account = agy && submitted ? await agyAccount(command, memberAgy) : null;
        if (agy && !account) throw new Error("Antigravity is not signed in. Try again.");
        if (canSave && !await canSave()) throw new Error("Sign-in expired");
        if (!this.#attempts.has(id)) throw new Error("This sign-in expired or was cancelled");
        if (memberAgy && account) saveMemberAgy(home, memberAgy, account.email);
        const result: LoginResult = agy
          ? { label: "Antigravity", email: account?.email ?? "", plan: "", outcome: "refreshed" }
          : saveLogin(home, provider, directory);
        attempt.state = { status: "done", result };
        if (!canSave) this.changed(home);
      } catch (error) {
        const message = !canSave && error instanceof Error ? error.message : "Sign-in failed";
        attempt.state = { status: "error", error: message };
        if (!shown) {
          prompt.reject(new Error(message));
          attempt.stop();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
        completed.resolve(attempt.state);
      }
    });
    return prompt.promise;
  }

  #get(home: string, provider: string, id: string): Attempt {
    const attempt = this.#attempts.get(id);
    if (!attempt || attempt.home !== home || attempt.provider !== provider) throw new Error("This sign-in expired. Start again.");
    return attempt;
  }

  poll(home: string, provider: string, id: string) {
    return this.#get(home, provider, id).state;
  }

  finish(home: string, provider: string, id: string, code: string) {
    return this.#get(home, provider, id).finish(code);
  }

  cancel(home: string, provider: string, id: string) {
    this.#get(home, provider, id).stop();
  }

  shutdown() {
    for (const attempt of this.#attempts.values()) attempt.stop();
  }
}
