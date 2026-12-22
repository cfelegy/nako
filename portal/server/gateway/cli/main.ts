import { dirname, resolve } from "node:path";
import process from "node:process";
import { getRootHome } from "../../../../agent/src/config/index.ts";
import { ACCESS_LISTS } from "../../../../agent/src/db/access.ts";
import { handoffCommand } from "../control.ts";
import {
  accessCommand,
  authCommand,
  configCommand,
  cronCommand,
  desktopCommand,
  docsCommand,
  secretCommand,
  sessionsCommand,
  slackCommand,
  statusCommand,
} from "./admin.ts";
import { fail } from "./helpers.ts";
import { runRouter, startService } from "./serve.ts";
import { traceCommand } from "./trace.ts";

const HELP = `nako-bun: the Nako Bun runtime

  serve [--port <n>] [--no-portal] [--no-cron] [--no-doc-sync] [--no-discord] [--no-slack] [--no-mcp] [--portal-dir <dir>]
  handoff  Hand the running Nako over to this release; its running turns finish where they are
  cron list | run <id-or-name> | pause <id-or-name> | resume <id-or-name>
  docs sync [--bootstrap] [--account <name>] [--drive-only] [--erp-only] | status
  sessions list [--archived] [--source <s>] [--limit <n>]
  sessions search <query> | archive <id> | unarchive <id> | rename <id> <title>
  trace [list] [--session <id>] [--limit <n>]   recent turns: time, rounds, history size
  trace show <turn>                              one turn step by step, with sizes and tokens
  trace summary [--session <id>] [--limit <n>]   each step's share of time across recent turns
  trace report [--days <n>] [--source <s>] [--session <id>]   where turn time goes, why tools fail, time per task
  trace calls [--days <n>] [--tool <name>] [--min-ms <n>] [--failed] [--waiting] [--group] [--json] [--limit <n>]   tool calls with what they ran
  secret list | set <name> [--note <text>] | get <name> | remove <name> | run <name> -- <command...>
  slack post <channel>[:<thread_ts>] [--file <path>]... [--blocks <json file>] [--no-previews] < message   post markdown through the Slack connector; prints the ts
  slack edit <channel> <ts> [--blocks <json file>] < message | delete <channel> <ts> | download <file id or url> [--dir <dir>]
  desktop setup [--install] [--no-test] | list | open <name> | stop <name> | enable-private-sign-in <name> | purge <name>   virtual desktops with a real Chrome
  access [list] | add <list> <id>... | remove <list> <id>...   who may talk to Nako: ${Object.keys(ACCESS_LISTS).join(", ")}
  config show | get <path> | set <path> [<value>] [--string] | unset <path>   read or edit settings in the database
  slack backfill [--channel <id>]... [--dry-run] [--pace <seconds>]   rebuild the gateway log from Slack history for chats the bot posted in; safe to rerun; one call every 3s unless --pace says otherwise
  status
  auth

The home is $NAKO_BUN_HOME or ~/.nako-bun. secret set reads the value from stdin.`;

const SUBCOMMANDS = { cron: cronCommand, docs: docsCommand, sessions: sessionsCommand, secret: secretCommand, desktop: desktopCommand, slack: slackCommand, access: accessCommand, config: configCommand };

/** Old service units and scripts pass --profile default. Leave child command arguments alone. */
function commandArgs(argv: string[]): string[] {
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") return args.concat(argv.slice(i));
    if (arg === "--profile=default") continue;
    if (arg === "--profile" && argv[i + 1] === "default") {
      i++;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) fail("Unknown option --profile");
    args.push(arg);
  }
  return args;
}

/** Runs a command; `serve` keeps running and returns null. */
export async function runCli(argv: string[], entryPath: string): Promise<number | null> {
  const agentDir = resolve(dirname(entryPath), "..");
  try {
    const [cmd = "--help", ...rest] = commandArgs(argv);
    if (Object.hasOwn(SUBCOMMANDS, cmd)) {
      await SUBCOMMANDS[cmd as keyof typeof SUBCOMMANDS](rest);
      return 0;
    }
    switch (cmd) {
      case "--help":
      case "-h":
      case "help":
        console.log(HELP);
        return 0;
      case "router":
        runRouter(rest, entryPath);
        return null;
      case "serve":
        if (process.env.NAKO_GATEWAY_LAUNCHER === "1") {
          console.log(await handoffCommand(getRootHome(), agentDir, true));
          return 0;
        }
        await startService(rest, entryPath, agentDir);
        return null;
      case "handoff":
        console.log(await handoffCommand(getRootHome(), agentDir, true));
        return 0;
      case "status":
        await statusCommand();
        return 0;
      case "trace":
        await traceCommand(rest);
        return 0;
      case "auth":
        authCommand();
        return 0;
      default:
        fail(`Unknown command "${cmd}"\n\n${HELP}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
