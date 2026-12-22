import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BadRequestError } from "../errors.ts";
import { listAgyModels, streamMemberAgy } from "./gemini.ts";
import { memberCliBusy, trackMemberCli } from "./member-cli.ts";
import type { ProviderClient } from "./types.ts";

// agy normally owns a machine login. Never let a member consult the system keyring or a host config.
export function memberAgyProcess(directory: string) {
  return { cwd: directory, env: {
    HOME: directory, TMPDIR: directory, PATH: "/usr/bin:/bin",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  } };
}

async function probe(command: string, argument: string, directory: string) {
  const proc = Bun.spawn([command, argument], {
    ...memberAgyProcess(directory), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 3_000, killSignal: "SIGKILL",
  });
  const output = await new Response(proc.stdout).text();
  return await proc.exited === 0 ? output.trim() : "";
}

export async function requireMemberAgy(command: string, directory: string) {
  if (existsSync("/etc/antigravity/admin_settings.json")) throw new BadRequestError("Cannot isolate system-wide Antigravity settings.");
  if (process.platform !== "linux" || !Bun.semver.satisfies(await probe(command, "--version", directory), ">=1.5.32")) {
    throw new BadRequestError("Personal Antigravity requires agy 1.5.32 or newer on Linux.");
  }
}

export function memberAgyAccount(home: string) {
  const directory = join(home, "antigravity");
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return null;
  const account = join(directory, "account");
  if (!lstatSync(account, { throwIfNoEntry: false })?.isFile()) return null;
  const email = readFileSync(account, "utf8");
  return { id: "antigravity", label: "Antigravity", email, plan: "", signed_in: true, removable: true };
}

function unusedLogin(home: string) {
  const directory = join(home, "antigravity");
  if (memberCliBusy(directory)) throw new BadRequestError("Antigravity is using this login. Try again when it finishes.");
  return directory;
}

export function removeMemberAgy(home: string, id: string) {
  if (id !== "antigravity" || !memberAgyAccount(home)) throw new Error("Account not found");
  rmSync(unusedLogin(home), { recursive: true });
}

export function saveMemberAgy(home: string, directory: string, email: string) {
  const target = unusedLogin(home);
  const config = join(directory, ".gemini", "config");
  mkdirSync(join(config, "agents"), { recursive: true, mode: 0o700 });
  writeFileSync(join(config, "agents", "nako.md"), chatAgent, { mode: 0o600 });
  writeFileSync(join(config, "hooks.json"), hooks, { mode: 0o600 });
  writeFileSync(join(directory, "account"), email, { mode: 0o600 });
  rmSync(target, { recursive: true, force: true });
  renameSync(directory, target);
}

// The CLI can refresh a token until it exits. Don't replace or remove the directory underneath it.
function useLogin(home: string) {
  if (!memberAgyAccount(home)) throw new Error("Antigravity login unavailable");
  const directory = join(home, "antigravity");
  const done = Promise.withResolvers<void>();
  trackMemberCli(directory, done.promise);
  return { directory, release: done.resolve };
}

export async function withMemberAgy<T>(home: string, command: string, read: (directory: string) => Promise<T>) {
  const { directory, release } = useLogin(home);
  try {
    await requireMemberAgy(command, directory);
    return await read(directory);
  } finally {
    release();
  }
}

export function listMemberAgyModels(home: string, command: string) {
  return withMemberAgy(home, command, directory => listAgyModels(command, 8000, memberAgyProcess(directory)));
}

// No inherited MCP or default agent components. agy still adds a task manager, so deny every tool too.
const chatAgent = `---
name: nako
description: Nako chat
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: []
---
# Instructions
Answer directly without tools.
`;
const deny = { type: "command", command: `echo '{"decision":"deny"}'` };
const hooks = JSON.stringify({ chat: { PreToolUse: [{ matcher: ".*", hooks: [deny] }] } });

export function memberAgyClient(home: string, command: string): ProviderClient {
  return {
    id: "antigravity",
    async *stream(req) {
      const { directory, release } = useLogin(home);
      let cwd: string | undefined;
      try {
        await requireMemberAgy(command, directory);
        // ACP silently uses its coding agent when the requested agent can't be found.
        const config = join(directory, ".gemini", "config");
        if (readFileSync(join(config, "agents", "nako.md"), "utf8") !== chatAgent ||
            readFileSync(join(config, "hooks.json"), "utf8") !== hooks || await probe(command, "agents", directory) !== "nako") {
          throw new Error("Antigravity chat agent unavailable");
        }
        cwd = mkdtempSync(join(directory, "workspace-"));
        yield* streamMemberAgy(req, command, memberAgyProcess(directory).env, cwd);
      } finally {
        release();
        if (cwd) rmSync(cwd, { recursive: true, force: true });
      }
    },
  };
}
