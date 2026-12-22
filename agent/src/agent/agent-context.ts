/** Shared types, schemas, and toolset filtering for CoreFacade services. */
import { z } from "zod";
import type { AppConfig } from "../config/index.ts";
import type { McpManager, ModuleMcpServer } from "../mcp/manager.ts";
import type { AuthLoader } from "../providers/auth.ts";
import type { ClaudeResets } from "../providers/claude-resets.ts";
import type { FetchLike } from "../providers/http.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ToolContext, ToolSchemaSpec } from "../providers/types.ts";
import type { RunTurnOptions } from "./loop.ts";
import type { CommandInfo, TurnRequest } from "./runtime.ts";
import type { SkillsStore } from "../skills/store.ts";
import type { RegisteredTool } from "../tools/registry.ts";
import type { CoreToolDeps, BuiltinTools } from "../tools/core.ts";

export const BUILTIN_COMMANDS: CommandInfo[] = [
  { name: "stop", description: "Stop the running turn", skill: false },
  { name: "compact", description: "Summarize older turns to free context space", skill: false },
  { name: "handoff", description: "Continue in a fresh thread from a note Nako writes; add a goal or leave it to her", skill: false },
  { name: "status", description: "Show active model and connected MCP servers", skill: false },
  { name: "model", description: "Switch this chat to a named preset (/model preset name or /model reset)", skill: false },
];

export const PresetsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    instructions: z.string().optional(),
    pick: z.object({ provider: z.string(), model: z.string(), effort: z.string(), speed: z.string() }),
  }),
);
export type PresetEntry = z.infer<typeof PresetsSchema>[number];

export const ModelBodySchema = z.looseObject({
  presetId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  speed: z.enum(["", "normal", "fast", "ultrafast"]).optional(),
  reset: z.boolean().optional(),
});

/** The model a chat left on a switch, kept until its next turn hands off. */
export const SwitchSchema = z.object({ provider: z.string(), model: z.string() });

export type ModelContext = {
  config: AppConfig;
  auth: AuthLoader;
  registry: ProviderRegistry;
};

export type AgentContext = ModelContext & {
  rootHome: string;
  env: Record<string, string | undefined>;
  claudeResets: ClaudeResets;
  skills: SkillsStore;
  tools: BuiltinTools;
  mcp: McpManager;
};

/** Dynamic per-turn context appended at the bottom of history instead of editing the system prompt. */
export type TurnContextUpdate = {
  /** Session/speaker/permissions/account block; appended once and again only when changed or after compaction. */
  stable?: string;
  /** Per-turn additions (uploads, one-turn hints); appended once on this turn. */
  ephemeral?: string;
};

/**
 * The host verifies identity and supplies the turn's instructions, tools and access checks.
 * Permission prompts guide the model; they don't isolate a shared workspace.
 */
export type TurnPolicy = {
  /** Use only these per-turn tools and keep their inputs and results out of storage. */
  machineTools?: RegisteredTool[];
  work?: ToolContext["work"]; coworker?: ToolContext["coworker"]; checkJob?: () => Promise<void>; disabledTools?: ReadonlySet<string>;
  instructions?: string; turnContext?: TurnContextUpdate; sharedPresetId?: string; checkAccess?: () => Promise<void>;
} & (
  | { guest: false; teamWorkspace?: never; turnTools?: RegisteredTool[]; onlyTools?: ReadonlySet<string>; chatOnly?: true; allowSilent?: boolean; checkDelivery?: RunTurnOptions["checkDelivery"] }
  | { teamWorkspace: true; guest?: never; instructions: string; checkAccess: () => Promise<void>; turnTools: RegisteredTool[] }
  | { guest: true; privateTools?: true; reply?: string; teamWorkspace?: never; delegatedTools?: RegisteredTool[] }
);

export type AgentFacadeOptions = {
  connectMcp?: boolean;
  fetch?: FetchLike;
  baseUrls?: Partial<Record<string, string>>;
  agyCommand?: string | null;
  createTools?: (deps: CoreToolDeps) => BuiltinTools;
  policy?: (turn: TurnRequest, config: AppConfig) => Promise<TurnPolicy>;
  autoApprove?: (turn: TurnRequest) => Promise<boolean>;
  channelModel?: (session: Pick<TurnRequest["session"], "source" | "chat_id">, config: AppConfig) => { provider: string; model: string; effort?: string; speed?: string } | undefined;
  presets?: () => Promise<unknown>;
  toolsets?: Readonly<Record<string, string>>;
  onProcessExit?: CoreToolDeps["onProcessExit"];
  /** Tools and MCP servers of enabled modules. */
  moduleMcp?: (config: AppConfig) => ModuleMcpServer[];
  moduleTools?: (config: AppConfig) => RegisteredTool[];
};

export type ContextAccess = {
  getContext: () => Promise<AgentContext>;
  reloadContext: () => Promise<void>;
  reloadAuth: () => void;
};

export const TOOLSET_BY_TOOL: Record<string, string> = {
  read_file: "file",
  write_file: "file",
  patch: "file",
  search_files: "file",
  terminal: "terminal",
  process_manage: "terminal",
  web_search: "web",
  web_extract: "web",
  vision_analyze: "vision",
  execute_code: "code_execution",
  skills_list: "skills",
  skill_view: "skills",
  skill_manage: "skills",
  session_search: "session_search",
  search_context: "session_search",
  todo_list: "todo",
  secret_list: "secrets",
  secret_request: "secrets",
  secret_share: "secrets",
  mcp_signin: "connections",
};

export function filterToolsForToolsets(
  specs: ToolSchemaSpec[],
  enabledToolsets: readonly string[] | null | undefined,
  configuredMcp: readonly string[],
  additional?: Readonly<Record<string, string>>,
): ToolSchemaSpec[] {
  if (enabledToolsets === null || enabledToolsets === undefined) return specs;
  if (enabledToolsets.length === 0) return [];
  const raw = new Set(enabledToolsets.map((s) => s.trim()).filter(Boolean));
  const noMcp = raw.has("no_mcp");
  raw.delete("no_mcp");
  const knownMcp = new Set(configuredMcp);
  const explicitMcp = new Set<string>();
  for (const t of raw) {
    const bare = t.startsWith("mcp-") ? t.slice(4) : t;
    if (knownMcp.has(bare)) explicitMcp.add(bare.replaceAll(/[^A-Za-z0-9_]/g, "_"));
  }
  const allowAllMcp = !noMcp && explicitMcp.size === 0;
  return specs.filter((spec) => {
    if (spec.name === "tool_search" || spec.name === "tool_describe" || spec.name === "tool_call") return true;
    if (spec.name.startsWith("mcp__")) {
      if (noMcp) return false;
      const server = spec.name.slice(5).split("__")[0] ?? "";
      return allowAllMcp || explicitMcp.has(server);
    }
    const ts = TOOLSET_BY_TOOL[spec.name] ?? additional?.[spec.name];
    return Boolean(ts && raw.has(ts));
  });
}

export function toolSummary(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "url", "query", "pattern", "name", "code"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim().split("\n")[0]!.slice(0, 80);
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return (first ?? "").trim().split("\n")[0]!.slice(0, 80);
}
