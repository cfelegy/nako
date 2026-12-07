import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { type AppConfig, type McpServerConfig, foldMemoryIntoSoul, liveProfileConfig, loadProfileConfig, loadProfileEnv, OWNER_ONLY_MARK, slackSettings } from "../config/index.ts";
import { McpManager, type McpServerStatus } from "../mcp/manager.ts";
import { McpTokenStore } from "../mcp/oauth.ts";
import { type McpSignInSnapshot, McpSignIns } from "../mcp/signin.ts";
import { accountSettings, claudeInfo } from "../providers/accounts.ts";
import { ProviderSignIns } from "../providers/signin.ts";
import { ClaudeResets, claudeResetLogin } from "../providers/claude-resets.ts";
import { agyUsage, codexResetAccount, codexUsage, elevenLabsUsage, openRouterUsage, redeemCodexReset } from "../providers/usage.ts";
import { AuthLoader } from "../providers/auth.ts";
import type { FetchLike } from "../providers/http.ts";
import { canonicalProviderId, contextWindowFor, type ModelRoute, PROVIDERS, ProviderRegistry, streamWithFallback } from "../providers/registry.ts";
import type { AgentToolHost, ToolCall, ToolContext, ToolSchemaSpec } from "../providers/types.ts";
import type { AgentRuntimeFacade, CommandInfo, NakoRuntime, SlackJudgeInput, SlackVerdict, TurnCallbacks, TurnOutput, TurnRequest } from "../runtime.ts";
import { SkillsStore } from "../skills/store.ts";
import { isPostgresUrl } from "../db/database.ts";
import type { CronJob } from "../tools/cron.ts";
import { makePortalCaller, type PortalApiCall } from "../tools/groups.ts";
import { type BuiltinToolDeps, type BuiltinTools, createBuiltinTools, ToolRegistry } from "../tools/index.ts";
import type { SendMessageFn, SlackActions } from "../tools/messaging.ts";
import { COMPACTION_THRESHOLD, compactIfNeeded, estimateTokens, rowToMessage, splitHistory, summaryMessages } from "./compaction.ts";
import { MACHINE_SOURCES } from "../providers/claude-cache-warmer.ts";
import { runAgentTurn } from "./loop.ts";
import { describeTaskOrigin, readTaskOrigin } from "./task-origin.ts";
import { slackSenderHint, slackSilenceHint } from "../transports/slack-silence.ts";
import { discordGuest, discordGuestHint, discordSenderHint } from "../transports/discord.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { span } from "../trace.ts";

/** A chat compacts at its cache edge once its context is at least this share of the compaction threshold. */
const CACHE_EDGE_CONTEXT_SHARE = 0.5;

const SLACK_JUDGE_TIMEOUT_MS = 20_000;
const SLACK_JUDGE_PROMPT = [
  "You are the judge who decides whether Nako, an AI assistant in a Slack workspace, should respond to or take action on a message.",
  "The message didn't tag Nako; it reached Nako because it was posted in a channel Nako watches or in a thread Nako is part of.",
  "You see the instructions Nako follows in this channel, the recent messages, and the new message. Answer RESPOND when the message asks Nako something, follows up on Nako's work or reply, needs an action Nako owns, or the channel instructions say Nako should speak up. Answer SKIP for acknowledgments, people talking to each other, and anything Nako would only echo.",
  "When unsure, answer RESPOND: Nako can still stay silent after reading it.",
  "Reply with RESPOND or SKIP alone on the first line, then one short line giving the reason.",
].join("\n");

const BUILTIN_COMMANDS: CommandInfo[] = [
  { name: "stop", description: "Stop the running turn", skill: false },
  { name: "compact", description: "Summarize older turns to free context space", skill: false },
  { name: "handoff", description: "Continue in a fresh thread from a note Nako writes; add a goal or leave it to her", skill: false },
  { name: "status", description: "Show profile, active model, and connected MCP servers", skill: false },
  { name: "model", description: "Switch this chat to a named preset (/model preset name or /model reset)", skill: false },
];

/** `/skill:<name>` at the start of the text or after whitespace. */
const SKILL_REF = /(?:^|\s)\/skill:([a-z0-9][a-z0-9_-]*)/g;

const PROVIDER_META: Record<
  string,
  { description: string; kind: "key" | "signin" | "cli"; envVar: string; envVars: string[]; signupUrl: string; command: string }
> = {
  "claude-subscription": {
    description: "Claude Max / Pro subscription OAuth credentials",
    kind: "signin",
    envVar: "",
    envVars: [],
    signupUrl: "https://claude.ai",
    command: "claude login",
  },
  anthropic: {
    description: "Anthropic Messages API",
    kind: "key",
    envVar: "ANTHROPIC_API_KEY",
    envVars: ["ANTHROPIC_API_KEY"],
    signupUrl: "https://console.anthropic.com",
    command: "",
  },
  "openai-codex": {
    description: "ChatGPT / Codex subscription OAuth",
    kind: "signin",
    envVar: "",
    envVars: [],
    signupUrl: "https://chatgpt.com",
    command: "codex login",
  },
  openai: {
    description: "OpenAI Responses API",
    kind: "key",
    envVar: "OPENAI_API_KEY",
    envVars: ["OPENAI_API_KEY"],
    signupUrl: "https://platform.openai.com/api-keys",
    command: "",
  },
  openrouter: {
    description: "OpenRouter unified model gateway",
    kind: "key",
    envVar: "OPENROUTER_API_KEY",
    envVars: ["OPENROUTER_API_KEY"],
    signupUrl: "https://openrouter.ai/keys",
    command: "",
  },
  fireworks: {
    description: "Fireworks Nexus Auto",
    kind: "key",
    envVar: "FIREWORKS_API_KEY",
    envVars: ["FIREWORKS_API_KEY"],
    signupUrl: "https://nexus.fireworks.ai/settings/api-keys",
    command: "",
  },
  gemini: {
    description: "Google Gemini API",
    kind: "key",
    envVar: "GEMINI_API_KEY",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    signupUrl: "https://aistudio.google.com/apikey",
    command: "",
  },
  antigravity: {
    description: "Google Antigravity CLI (agy)",
    kind: "cli",
    envVar: "",
    envVars: [],
    signupUrl: "https://antigravity.google",
    command: "agy",
  },
};

/** ElevenLabs reads replies aloud; its key lives in the profile's vault, where the portal's voice reads it. */
const ELEVENLABS = {
  slug: "elevenlabs",
  label: "ElevenLabs",
  description: "ElevenLabs text to speech, for reading replies aloud",
  kind: "key" as const,
  command: "",
  env_var: "ELEVENLABS_API_KEY",
  env_vars: ["ELEVENLABS_API_KEY"],
  signup_url: "https://elevenlabs.io/app/settings/api-keys",
};

const EFFORT_PROVIDERS = new Set(["anthropic", "claude-subscription", "openai", "openai-codex"]);
const MODELS_TTL_MS = 60_000;

const PresetsSchema = z.array(z.object({ id: z.string(), name: z.string(), instructions: z.string().optional(), pick: z.object({ provider: z.string(), model: z.string(), effort: z.string(), speed: z.string() }) }));

const ModelBodySchema = z.looseObject({
  presetId: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  speed: z.enum(["", "normal", "fast", "ultrafast"]).optional(),
  reset: z.boolean().optional(),
});

/** The model a chat left on a switch, kept until its next turn hands off. */
const SwitchSchema = z.object({ provider: z.string(), model: z.string() });

const SecretResolveSchema = z.looseObject({
  value: z.string().optional(),
  cancelled: z.boolean().optional(),
});

type ProfileContext = {
  profile: string;
  profileHome: string;
  config: AppConfig;
  env: Record<string, string | undefined>;
  auth: AuthLoader;
  registry: ProviderRegistry;
  claudeResets: ClaudeResets;
  skills: SkillsStore;
  tools: BuiltinTools;
  mcp: McpManager;
  modelsCache: { at: number; rows: Array<{ provider: string; label: string; models: string[] }> } | null;
};

export type AgentFacadeOptions = {
  connectMcp?: boolean;
  fetch?: FetchLike;
  baseUrls?: Partial<Record<string, string>>;
  agyCommand?: string | null;
  portalDir?: string;
  portalApiCall?: PortalApiCall;
  onSendMessage?: SendMessageFn;
  slackActions?: () => SlackActions | null;
  runCronJob?: (job: CronJob, ctx: ToolContext) => Promise<unknown>;
  onProcessExit?: BuiltinToolDeps["onProcessExit"];
};

/** The live tool id a turn sends while it writes a handoff note. */
const HANDOFF_LIVE_ID = "handoff";

/** How to find earlier context; history_query's own description holds the tables. */
const LOOKUP_HINT = "Past context: before answering about earlier work, a person, a decision, or anything Slack or Discord said, look it up with history_query (read-only SQL over every chat, tool call and Slack/Discord message) instead of guessing. Search wide first (FTS or LIKE), then read the matching thread.";

/** What a Discord guest may use: searching the web, and nothing that reads this machine or the network behind it. */
const GUEST_TOOLS = new Set(["web_search"]);

const TOOLSET_BY_TOOL: Record<string, string> = {
  read_file: "file",
  write_file: "file",
  patch: "file",
  search_files: "file",
  terminal: "terminal",
  process_manage: "terminal",
  web_search: "web",
  web_extract: "web",
  vision_analyze: "vision",
  browser_exec: "browser",
  browser_vault: "browser",
  computer_use: "computer_use",
  execute_code: "code_execution",
  image_generate: "image_gen",
  cronjob_manage: "cronjob",
  skills_list: "skills",
  skill_view: "skills",
  skill_manage: "skills",
  session_search: "session_search",
  history_query: "session_search",
  todo_list: "todo",
  secret_list: "secrets",
  secret_request: "secrets",
  secret_share: "secrets",
  access_manage: "access",
  send_message: "messaging",
  slack_message: "messaging",
  slack_file_download: "messaging",
  mcp_signin: "connections",
  preset_manage: "presets",
  spawn_thread: "groups",
  group_list: "groups",
  group_overview: "groups",
  group_create: "groups",
  group_update: "groups",
  group_thread_update: "groups",
  group_delete: "groups",
  group_add: "groups",
  group_remove: "groups",
};

const McpAddBodySchema = z.looseObject({
  name: z.string().min(1),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  auth: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  token: z.string().optional(),
});

function filterToolsForToolsets(
  specs: ToolSchemaSpec[],
  enabledToolsets: readonly string[] | null | undefined,
  configuredMcp: readonly string[],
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
    if (knownMcp.has(bare)) explicitMcp.add(bare);
  }
  const allowAllMcp = !noMcp && explicitMcp.size === 0;
  return specs.filter((spec) => {
    if (spec.name === "tool_search" || spec.name === "tool_describe" || spec.name === "tool_call") return true;
    if (spec.name.startsWith("mcp__")) {
      if (noMcp) return false;
      const server = spec.name.slice(5).split("__")[0] ?? "";
      return allowAllMcp || explicitMcp.has(server);
    }
    const ts = TOOLSET_BY_TOOL[spec.name];
    return Boolean(ts && raw.has(ts));
  });
}

function optionsFor(provider: string, model: string): { efforts: string[]; speeds: string[] } {
  return {
    efforts: EFFORT_PROVIDERS.has(canonicalProviderId(provider)) ? ["low", "medium", "high"] : [],
    speeds: canonicalProviderId(provider) === "openai-codex" && /^gpt-6\.2-(sol|astra)$/.test(model) ? ["normal", "fast", "ultrafast"] : [],
  };
}

function toolSummary(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "url", "query", "pattern", "name", "code"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim().split("\n")[0]!.slice(0, 80);
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return (first ?? "").trim().split("\n")[0]!.slice(0, 80);
}

function updateDotEnv(envPath: string, key: string, value: string | null): void {
  const existing = existsSync(envPath) ? readFileSync(envPath, "utf8").split(/\r?\n/) : [];
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${key}=`);
  const kept = existing.filter((line) => !matcher.test(line));
  if (value !== null) {
    const safe = /[\s#"'\\]/.test(value) ? JSON.stringify(value) : value;
    kept.push(`${key}=${safe}`);
  }
  const text = `${kept.filter((l, i, arr) => i < arr.length - 1 || l !== "").join("\n")}\n`;
  const tmp = `${envPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, envPath);
}

function updateConfigModel(profileHome: string, provider: string, model: string, effort?: string, speed?: string): void {
  const cfgPath = join(profileHome, "config.yaml");
  const doc = existsSync(cfgPath) ? YAML.parseDocument(readFileSync(cfgPath, "utf8")) : new YAML.Document({});
  doc.setIn(["model", "provider"], provider);
  doc.setIn(["model", "default"], model);
  if (effort !== undefined) {
    if (effort) doc.setIn(["model", "reasoning_effort"], effort);
    else doc.deleteIn(["model", "reasoning_effort"]);
  }
  if (speed !== undefined) {
    if (speed) doc.setIn(["model", "service_tier"], speed === "fast" ? "priority" : speed);
    else doc.deleteIn(["model", "service_tier"]);
  }
  const tmp = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, doc.toString(), "utf8");
  renameSync(tmp, cfgPath);
}

function editProfileConfig(profileHome: string, mutate: (doc: YAML.Document) => void): void {
  const cfgPath = join(profileHome, "config.yaml");
  const doc = existsSync(cfgPath) ? YAML.parseDocument(readFileSync(cfgPath, "utf8")) : new YAML.Document({});
  mutate(doc);
  const tmp = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, doc.toString(), "utf8");
  renameSync(tmp, cfgPath);
}

function mapMcpStatus(state: string): "connected" | "connecting" | "failed" | "disabled" | "lazy" | "configured" | "installing" {
  switch (state) {
    case "connected":
      return "connected";
    case "connecting":
      return "connecting";
    case "disabled":
      return "disabled";
    case "error":
    case "needs_auth":
      return "failed";
    default:
      return "configured";
  }
}

function mcpAuthKind(rawCfg: McpServerConfig | undefined): "none" | "header" | "oauth" {
  if (rawCfg?.auth === "oauth" || (rawCfg?.auth && typeof rawCfg.auth === "object")) return "oauth";
  if (rawCfg?.headers && Object.keys(rawCfg.headers).length > 0) return "header";
  return "none";
}

function formatMcpServer(
  item: ReturnType<McpManager["list"]>[number],
  st: McpServerStatus | undefined,
  rawCfg: McpServerConfig | undefined,
  profileHome: string,
) {
  const auth = mcpAuthKind(rawCfg);
  const state = st?.state ?? (item.enabled ? "stopped" : "disabled");
  const hasOauthToken = auth === "oauth" && existsSync(join(profileHome, "mcp-tokens", `${item.name}.json`));
  return {
    name: item.name,
    url: item.url ?? "",
    command: item.command ?? "",
    args: item.args ?? [],
    env: Object.keys(rawCfg?.env ?? {}),
    auth,
    enabled: item.enabled,
    plugin: "",
    status: mapMcpStatus(state),
    error: st?.error ?? "",
    signed_in: auth !== "oauth" || st?.state === "connected" || hasOauthToken,
    picked: Boolean(rawCfg?.tools?.length || rawCfg?.disabled_tools?.length),
    codex: "",
    installing: false,
  };
}

class WiredAgentFacade implements AgentRuntimeFacade {
  readonly #runtime: NakoRuntime;
  readonly #options: AgentFacadeOptions;
  readonly #pendingResets = new Set<string>();
  readonly #contexts = new Map<string, ProfileContext>();
  readonly signIns = new ProviderSignIns((home) => {
    for (const ctx of this.#contexts.values()) {
      if (ctx.profileHome === home) {
        ctx.modelsCache = null;
        ctx.registry.claude.pool.invalidate();
      }
    }
    this.#runtime.emit("providers_changed");
  });
  readonly #activeAsks = new Map<string, TurnCallbacks["ask"]>();
  #mcpSignIns: McpSignIns | null = null;

  get #signInsMcp(): McpSignIns {
    this.#mcpSignIns ??= new McpSignIns(this.#options.fetch);
    return this.#mcpSignIns;
  }

  constructor(runtime: NakoRuntime, options: AgentFacadeOptions = {}) {
    this.#runtime = runtime;
    this.#options = options;
  }

  #getContext(profile: string): ProfileContext {
    let ctx = this.#contexts.get(profile);
    if (ctx) {
      // Edits to config.yaml reach the next turn without a restart.
      const config = liveProfileConfig(ctx.profileHome);
      if (config !== ctx.config) {
        ctx.config = config;
        ctx.registry.useConfig(config);
      }
      return ctx;
    }

    const profileHome = this.#runtime.profileHome(profile);
    const config = liveProfileConfig(profileHome);
    const env: Record<string, string | undefined> = { ...process.env, ...loadProfileEnv(profileHome) };
    const auth = new AuthLoader({
      config, profileHome,
      env,
      fetch: this.#options.fetch,
      agyCommand: this.#options.agyCommand,
    });
    const registry = new ProviderRegistry({
      auth,
      claudeAccountStore: this.#runtime.store,
      config,
      fetch: this.#options.fetch,
      baseUrls: this.#options.baseUrls,
    });
    registry.claude.warmer.onEdge = (sessionId) => void this.#runtime.whenIdle(sessionId, () => this.#compactAtCacheEdge(profile, sessionId));
    foldMemoryIntoSoul(profileHome);
    const skills = new SkillsStore(profileHome);
    const vault = this.#runtime.vault(profile);

    const tools = createBuiltinTools({
      profileHome,
      config,
      env,
      skills,
      sessions: this.#runtime.store,
      access: this.#runtime.access,
      historyPath: this.#historyPath(),
      vault,
      portalDir: this.#options.portalDir,
      portalApiCall: this.#options.portalApiCall,
      onSendMessage: this.#options.onSendMessage,
      slackActions: this.#options.slackActions,
      mcpSignIn: {
        // A pasted link finishes the sign-in, so a loopback address works for any server.
        start: (p, server) => this.mcpStartSignin(p, server, "http://127.0.0.1:8765/mcp/oauth/callback") as Promise<McpSignInSnapshot>,
        finish: (server, code, state, error, iss) => this.mcpOauthCallback(server, code, state, error, iss),
      },
      runCronJob: this.#options.runCronJob,
      onProcessExit: this.#options.onProcessExit,
      onSecretRequest: async (req) => {
        const ask = this.#activeAsks.get(req.sessionId);
        if (!ask) throw new Error("No portal client is attached to this turn");
        const already = vault.about(req.name) !== null;
        const raw = await ask({
          method: "secret",
          params: { name: req.name, note: req.note, replace: already },
          private: { name: req.name },
        });
        const parsed = SecretResolveSchema.safeParse(raw);
        const value = parsed.success ? parsed.data.value : typeof raw === "string" ? raw : undefined;
        if (value) {
          vault.put(req.name, value, { note: req.note || undefined, origin: "you" });
          this.#runtime.emit("secrets_changed");
        }
      },
    });

    const mcp = new McpManager({
      registry: tools.registry,
      profileHome,
      servers: config.mcp_servers,
      env,
      fetch: this.#options.fetch,
    });

    ctx = { profile, profileHome, config, env, auth, registry, claudeResets: new ClaudeResets(this.#options.fetch ?? fetch), skills, tools, mcp, modelsCache: null };
    this.#contexts.set(profile, ctx);

    if ((this.#options.connectMcp ?? true) && Object.keys(config.mcp_servers ?? {}).length > 0) {
      void mcp
        .startAll()
        .then(() => this.#runtime.emit("mcp_changed"))
        .catch(() => undefined);
    }

    return ctx;
  }

  async #reloadProfile(profile: string): Promise<void> {
    const existing = this.#contexts.get(profile);
    if (!existing) return;
    this.#contexts.delete(profile);
    existing.tools.shutdown();
    await existing.registry.close().catch(() => undefined);
    await existing.mcp.shutdown().catch(() => undefined);
  }

  #resolveRoutes(ctx: ProfileContext, overrideProvider?: string | null, overrideModel?: string | null): ModelRoute[] {
    const base = ctx.registry.routes();
    const out: ModelRoute[] = [];
    if (overrideModel) {
      const requested = overrideProvider || ctx.config.model?.provider || ctx.registry.autoProvider();
      if (requested) {
        const canonical = canonicalProviderId(requested === "auto" ? (ctx.registry.autoProvider() ?? requested) : requested);
        try {
          out.push({ provider: canonical, model: overrideModel, client: ctx.registry.client(canonical) });
        } catch {
          // Fall back to profile routes below if override provider is unavailable.
        }
      }
    }
    for (const route of base) {
      if (!out.some((r) => r.provider === route.provider && r.model === route.model)) out.push(route);
    }
    if (out.length === 0) {
      const auto = ctx.registry.autoProvider();
      const firstModel = auto ? PROVIDERS.find((p) => p.id === auto)?.models[0]?.id : undefined;
      if (auto && firstModel) out.push({ provider: auto, model: firstModel, client: ctx.registry.client(auto) });
    }
    return out;
  }

  #defaultModelOf(ctx: ProfileContext): { provider: string; model: string } {
    const route = this.#resolveRoutes(ctx)[0];
    if (route) return { provider: route.provider, model: route.model };
    const provider = canonicalProviderId(ctx.config.model?.provider || ctx.registry.autoProvider() || "anthropic");
    return { provider, model: ctx.config.model?.default || "" };
  }

  async #presets(profile: string) {
    const call = this.#options.portalApiCall ?? makePortalCaller(this.#options.portalDir ?? join(this.#runtime.profileHome("default"), "nako-portal"));
    return PresetsSchema.parse(await call("GET", `/profiles/${encodeURIComponent(profile)}/presets`));
  }

  async #presetSelection(profile: string, body: unknown) {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.presetId) return parsed;
    const preset = (await this.#presets(profile)).find(p => p.id === parsed.presetId);
    if (!preset) throw new Error("No preset with that ID");
    return ModelBodySchema.parse({ ...preset.pick, presetId: preset.id });
  }

  async #presetId(profile: string, sessionId: string, overridden: boolean) {
    return await this.#runtime.store.getKv(`session_preset:${sessionId}`) || (!overridden && await this.#runtime.store.getKv(`profile_preset:${profile}`)) || undefined;
  }

  async #handleSlashCommand(request: TurnRequest, ctx: ProfileContext): Promise<TurnOutput | null> {
    const trimmed = request.text.trim().replace(/^!model(?=\s|$)/, "/model");
    if (!trimmed.startsWith("/")) return null;
    const [cmd, ...rest] = trimmed.split(/\s+/);
    const arg = rest.join(" ").trim();

    if (cmd === "/status") {
      const active = this.#resolveRoutes(ctx, request.session.provider, request.session.model)[0];
      const mcpCount = ctx.mcp.status().filter((s) => s.state === "connected").length;
      return {
        text: [
          `profile: ${request.profile}`,
          `model: ${active ? `${active.model} via ${active.provider}` : "none configured"}`,
          `messages: ${request.history.length}`,
          `mcp connected: ${mcpCount}/${ctx.mcp.status().length}`,
        ].join("\n"),
        outcome: "success",
      };
    }

    if (cmd === "/compact") {
      const routes = this.#resolveRoutes(ctx, request.session.provider, request.session.model);
      if (routes.length === 0) return { text: "no model configured to summarize history.", outcome: "failure" };
      const rows = await this.#runtime.store.getMessages(request.session.id, { activeOnly: true });
      if (splitHistory(rows).conversation.length < 4) {
        return { text: "conversation is already short; nothing to compact.", outcome: "success" };
      }
      const summary = await compactIfNeeded({
        store: this.#runtime.store,
        sessionId: request.session.id,
        routes,
        systemPrompt: await this.#sessionPrompt(request, ctx),
        contextWindow: Math.min(...routes.map(route => contextWindowFor(route.model))),
        force: true,
        keepRatio: 0.25,
        signal: request.signal,
      });
      return { text: summary.compacted ? "compacted older turns into a summary." : "nothing needed compaction.", outcome: "success" };
    }

    if (cmd === "/handoff" && !this.#handoffSettings(ctx, request.session.source, await this.#guest(request))) {
      return { text: "handoff is off for this chat.", outcome: "failure" };
    }

    if (cmd === "/model") {
      if (await this.#guest(request)) return { text: "preset selection is owner-only.", outcome: "failure" };
      if (arg.toLowerCase() === "reset") {
        await this.setSessionModel(request.profile, request.session.id, { reset: true });
        return { text: "reset this chat to the profile default.", outcome: "success" };
      }
      const presets = await this.#presets(request.profile);
      if (!arg) {
        const id = await this.#presetId(request.profile, request.session.id, Boolean(request.session.model || request.session.provider));
        return { text: `current preset: ${presets.find(p => p.id === id)?.name ?? "none"}. available presets: ${presets.map(p => p.name).join(", ") || "none"}.`, outcome: "success" };
      }
      const matches = presets.filter(p => p.name.toLowerCase() === arg.toLowerCase());
      if (matches.length !== 1) return { text: `unknown or ambiguous preset: ${arg}. use !model to list presets.`, outcome: "failure" };
      const preset = matches[0]!;
      await this.setSessionModel(request.profile, request.session.id, { presetId: preset.id });
      return { text: `switched this chat to ${preset.name}.`, outcome: "success" };
    }

    return null;
  }

  /** Each `/skill:<name>` in the message loads that skill into the turn, kept out of the chat's view. */
  async #loadNamedSkills(request: TurnRequest, ctx: ProfileContext): Promise<void> {
    if (await this.#guest(request)) return;
    const names = new Set([...request.text.matchAll(SKILL_REF)].map(m => m[1]!));
    for (const name of names) {
      if (!ctx.skills.find(name)) continue;
      const skill = ctx.skills.view(name);
      await this.#runtime.store.appendMessage({
        sessionId: request.session.id,
        role: "user",
        content: `[The user loaded the "${name}" skill with /skill:${name}. Follow it. Its folder is ${skill.dir}.]\n\n${skill.content}`,
        displayKind: "skill",
      });
    }
  }

  /** Whether a chat hands off to a fresh thread when full; off for scheduled work and guests, or with compression.handoff: false. */
  #handoffSettings(ctx: ProfileContext, source: string, guest: boolean): boolean {
    return !guest && !MACHINE_SOURCES.has(source) && ctx.config.compression?.handoff !== false;
  }

  /**
   * This turn's handoff settings. A `/handoff [goal]` message hands off right away, and so does the
   * first turn after a model switch, with the note written by the model the chat is leaving.
   */
  async #handoffFor(request: TurnRequest, ctx: ProfileContext, guest: boolean) {
    if (!this.#handoffSettings(ctx, request.session.source, guest)) return false;
    const text = request.text.trim();
    if (/^\/handoff(?:\s|$)/.test(text)) {
      const goal = text.slice("/handoff".length).trim();
      return { now: goal ? `the user asked to continue in a fresh thread; next: ${goal}` : "the user asked to continue in a fresh thread; carry on with the latest task" };
    }
    const left = SwitchSchema.safeParse(JSON.parse(await this.#runtime.store.getKv(`handoff_from:${request.session.id}`) || "null"));
    if (!left.success) return {};
    const now = this.#turnModel(request, ctx);
    const noteRoutes = this.#resolveRoutes(ctx, left.data.provider, left.data.model);
    return {
      now: `the user switched this chat from ${left.data.model} to ${now.model ?? "another model"}, and the next thread runs on that model`,
      ...(noteRoutes.length > 0 ? { noteRoutes } : {}),
    };
  }

  /** The model a chat runs on now, for spotting a switch. */
  #chatModel(ctx: ProfileContext, session: { provider: string | null; model: string | null }) {
    const def = this.#defaultModelOf(ctx);
    return { provider: session.provider ?? def.provider, model: session.model ?? def.model };
  }

  /** The SQLite file this Nako keeps chats in; none on Postgres or in memory. */
  #historyPath(): string | undefined {
    const target = loadProfileConfig(this.#runtime.rootHome).database?.url ?? join(this.#runtime.rootHome, "state.db");
    return isPostgresUrl(target) || !existsSync(target) ? undefined : target;
  }

  /** A Discord chat a guest opened; it gets no tools, skills or owner-only instructions. */
  async #guest(request: TurnRequest): Promise<boolean> {
    return request.session.source === "discord" && discordGuest(request.session.user_id, await this.#runtime.access.get(request.profile, "discord-owners"));
  }

  /** The turn as it runs: a guest's turn has every toolset removed. */
  #scoped(turn: TurnRequest, guest: boolean): TurnRequest {
    return guest ? { ...turn, enabledToolsets: [] } : turn;
  }

  /** The tools a turn may see and call: a guest gets only GUEST_TOOLS, by name. */
  #toolSpecs(request: TurnRequest, ctx: ProfileContext, specs: ToolSchemaSpec[], guest: boolean): ToolSchemaSpec[] {
    if (!guest) return filterToolsForToolsets(specs, request.enabledToolsets, Object.keys(ctx.config.mcp_servers ?? {}));
    return specs.filter(spec => GUEST_TOOLS.has(spec.name));
  }

  async #sessionPrompt(request: TurnRequest, ctx: ProfileContext): Promise<string> {
    const slack = slackSettings(ctx.config);
    const channel = (request.session.chat_id ?? "").split(":")[0]!;
    const guest = await this.#guest(request);
    const extra =
      request.session.source === "portal"
        ? "You are chatting in the user's private Nako Portal app. End every reply with <signoff>...</signoff> on its own line: a 3-9 word lowercase aside about the specific thing you just did. The user tags chats as @session:<id> (read it with session_search session_id) and chat groups as @group:<id> (read it with group_overview)."
        : request.session.source === "slack"
          ? [slackSilenceHint, slackSenderHint, slack.append, slack.channelPrompts[channel]].filter(Boolean).join("\n\n")
          : request.session.source === "discord"
            ? [discordSenderHint, guest ? discordGuestHint : ""].filter(Boolean).join("\n\n")
            : undefined;
    return this.#runtime.store.sessionPrompt(request.session.id, request.profile, () => buildSystemPrompt({
      profileHome: request.profileHome,
      soul: guest ? request.systemPrompt.split(OWNER_ONLY_MARK)[0]!.trimEnd() : request.systemPrompt,
      skills: guest ? undefined : ctx.skills,
      extra: guest ? extra : [extra, LOOKUP_HINT].filter(Boolean).join("\n\n"),
    }));
  }

  /**
   * An idle chat whose cache keep-alives ran out compacts now, while its next message has to write the
   * prompt again anyway. Only a chat someone types into, with at least half the compaction threshold
   * in context, as Hermes does at its cache edge.
   */
  async #compactAtCacheEdge(profile: string, sessionId: string): Promise<void> {
    const ctx = this.#getContext(profile);
    const session = await this.#runtime.store.getSession(sessionId);
    // A chat that hands off keeps its full history until then.
    if (!session || MACHINE_SOURCES.has(session.source) || this.#handoffSettings(ctx, session.source, false)) return;
    const routes = this.#resolveRoutes(ctx, session.provider, session.model);
    if (routes.length === 0) return;
    const contextWindow = Math.min(...routes.map(route => contextWindowFor(route.model)));
    const systemPrompt = await this.#runtime.store.getKv(`nako_prompt:${JSON.stringify([profile, sessionId])}`) ?? "";
    const { summaries, conversation } = splitHistory(await this.#runtime.store.getMessages(sessionId, { activeOnly: true }));
    const tokens = estimateTokens([...summaryMessages(summaries), ...conversation.map(row => rowToMessage(row))], systemPrompt);
    if (tokens < contextWindow * COMPACTION_THRESHOLD * CACHE_EDGE_CONTEXT_SHARE) return;
    await compactIfNeeded({ store: this.#runtime.store, sessionId, routes, systemPrompt, contextWindow, force: true, keepRatio: 0.25 })
      .catch(() => undefined);
  }

  /** The turn's model: the request's, else the chat's, else the one `slack.channel_models` pins for its channel. */
  #turnModel(request: Pick<TurnRequest, "session" | "provider" | "model">, ctx: ProfileContext) {
    const { session } = request;
    const pinned = session.source === "slack" && !session.model && !session.provider
      ? slackSettings(ctx.config).channelModels[(session.chat_id ?? "").split(":")[0]!]
      : undefined;
    return {
      provider: request.provider ?? session.provider ?? pinned?.provider,
      model: request.model ?? session.model ?? pinned?.model,
      effort: pinned?.effort,
      speed: pinned?.speed,
    };
  }

  async #resolveEffort(request: Pick<TurnRequest, "session" | "reasoningEffort">, ctx: ProfileContext, channelEffort?: string): Promise<string | undefined> {
    if (request.reasoningEffort) return request.reasoningEffort;
    const saved = await this.#runtime.store.getKv(`session_effort:${request.session.id}`);
    if (saved) return saved;
    if (channelEffort) return channelEffort;
    const configured = ctx.config.model?.reasoning_effort;
    return typeof configured === "string" && configured ? configured : undefined;
  }

  #agyHost(request: TurnRequest, ctx: ProfileContext, cwd: string, callbacks: TurnCallbacks, guest: boolean): AgentToolHost {
    // A restricted turn runs its selected tools through MCP. The ordinary coding turn
    // gives the provider its workspace and only publishes Nako capabilities over MCP.
    const nativeTools = request.enabledToolsets == null;
    const providerTools = new ToolRegistry();
    const all = ctx.tools.registry.list();
    const enabled = this.#toolSpecs(request, ctx, all.map(t => ctx.tools.registry.spec(t)), guest);
    const names = new Set(enabled.map(t => t.name));
    const native = new Set(["file", "terminal", "web", "vision", "code_execution", "todo"]);
    providerTools.registerAll(all.filter(t => names.has(t.name) && !(nativeTools && native.has(TOOLSET_BY_TOOL[t.name] ?? ""))));
    return {
      cwd, nativeTools, tools: providerTools.specs(),
      execute: (name, args, signal) => providerTools.call(name, args, {
        sessionId: request.session.id, profileName: request.profile, profileHome: request.profileHome,
        cwd, platform: request.session.source, chatId: request.session.chat_id ?? request.session.id, signal,
      }),
      approve: async (title, args, signal) => {
        if (request.session.source === "portal" && await this.#runtime.store.getKv(`yolo:portal:${request.profile}:${request.session.chat_id ?? request.session.id}`) === "1") return true;
        const answer = await callbacks.ask({ method: "approval", params: {
          description: title, command: JSON.stringify(args), choices: ["once", "deny"],
        } }, signal) as { choice?: string } | null;
        return answer?.choice === "once";
      },
    };
  }

  #instructionsFor(preset: z.infer<typeof PresetsSchema>[number] | undefined, route: ModelRoute) {
    return preset && canonicalProviderId(preset.pick.provider) === route.provider && preset.pick.model === route.model ? preset.instructions : undefined;
  }

  async #turnPreset(request: TurnRequest, ctx: ProfileContext) {
    const pick = this.#turnModel(request, ctx);
    if (await this.#guest(request)) return { pick };
    if (request.preset) {
      const presets = await this.#presets(request.profile);
      const matches = presets.filter(p => p.id === request.preset || p.name.toLowerCase() === request.preset!.toLowerCase());
      if (matches.length !== 1) throw new Error(`Unknown or ambiguous preset: ${request.preset}`);
      const preset = matches[0]!;
      return { pick: preset.pick, preset };
    }
    const id = await this.#presetId(request.profile, request.session.id, Boolean(pick.model || pick.provider));
    return { pick, preset: id ? (await this.#presets(request.profile)).find(p => p.id === id) : undefined };
  }

  async runTurn(turn: TurnRequest, callbacks: TurnCallbacks): Promise<TurnOutput> {
    const ctx = this.#getContext(turn.profile);
    const guest = await this.#guest(turn);
    const request = this.#scoped(turn, guest);
    const slash = await this.#handleSlashCommand(request, ctx);
    if (slash) return slash;
    await this.#loadNamedSkills(request, ctx);

    const { pick, preset } = await this.#turnPreset(request, ctx);
    const routes = this.#resolveRoutes(ctx, pick.provider, pick.model);
    if (routes.length === 0) {
      return {
        text: "no model provider is configured for this profile yet. check .env, auth.json, or claude-logins.",
        outcome: "failure",
      };
    }

    const cwd = request.workdir || request.session.cwd || ctx.config.terminal?.cwd || process.cwd();
    const origin = guest ? null : await readTaskOrigin(this.#runtime.store, request.session.id);
    // Read every turn rather than frozen in the prompt snapshot, so a later rule from the requester applies.
    const systemPrompt = [await span("build prompt", () => this.#sessionPrompt(request, ctx)), origin ? describeTaskOrigin(origin) : ""].filter(Boolean).join("\n\n");
    const reasoningEffort = await span("read chat settings", () => this.#resolveEffort(request, ctx, pick.effort));
    const serviceTier = await span("read chat settings", () => this.#sessionTier(ctx, request.session.id, routes[0]!, pick.speed));
    const specs = this.#toolSpecs(request, ctx, ctx.tools.registry.specs(), guest);
    const callable = new Set(specs.map(spec => spec.name));

    const handoff = await this.#handoffFor(request, ctx, guest);
    let roundText = "";
    this.#activeAsks.set(request.session.id, callbacks.ask);
    try {
      const result = await runAgentTurn({
        store: this.#runtime.store,
        sessionId: request.session.id,
        routes,
        systemPrompt,
        presetInstructions: this.#instructionsFor(preset, routes[0]!),
        tools: specs,
        agentHost: routes.some(route => route.provider === "antigravity") ? this.#agyHost(request, ctx, cwd, callbacks, guest) : undefined,
        executor: {
          // A call to a tool the turn wasn't given never runs (tool_call reaches the rest through itself).
          execute: (call: ToolCall, toolCtx) => callable.has(call.name) || !guest
            ? ctx.tools.registry.call(call.name, call.arguments, toolCtx)
            : Promise.resolve({ error: `"${call.name}" isn't available here` }),
        },
        toolContext: {
          profileName: request.profile,
          profileHome: request.profileHome,
          cwd,
          platform: request.session.source,
          chatId: request.session.chat_id ?? request.session.id,
        },
        steering: request.steering,
        shouldPause: request.shouldPause,
        reasoningEffort,
        serviceTier,
        signal: request.signal,
        maxTurns: ctx.config.agent?.max_turns ?? 60,
        handoff,
        checkDelivery: !guest,
        callbacks: {
          onTextDelta: (delta) => {
            roundText += delta;
          },
          onToolStart: (call) => {
            if (roundText) callbacks.text(roundText);
            roundText = "";
            callbacks.tool({ callId: call.id, name: call.name, context: toolSummary(call.arguments), state: "running" });
          },
          onToolEnd: (call, outcome) => {
            callbacks.tool({
              callId: call.id,
              name: call.name,
              context: toolSummary(call.arguments),
              state: outcome.isError ? "failed" : "done",
            });
          },
          onSteer: (text, id, rowId) => {
            callbacks.steer?.({ id, text, rowId });
          },
          // Sent as a live tool so every surface that follows tools hears it; the portal shows it as a label.
          onHandoffStart: () => {
            callbacks.tool({ callId: HANDOFF_LIVE_ID, name: HANDOFF_LIVE_ID, context: "", state: "running" });
          },
        },
      });

      if (result.status === "handoff") return { text: "", outcome: "success", persisted: true, handoff: result.handoff };
      if (result.status === "paused") return { text: "", outcome: "cancelled", persisted: true, paused: true };
      const outcome = result.status === "completed" ? "success" : result.status === "interrupted" ? "cancelled" : "failure";
      if (outcome === "failure") {
        const reason = result.error ?? (result.status === "max-turns" ? "Reached the tool-round limit" : result.status);
        return { text: `The turn failed: ${reason}`, outcome, persisted: false };
      }
      return { text: result.text, outcome, persisted: true };
    } finally {
      this.#activeAsks.delete(request.session.id);
      ctx.registry.claude.warmer.endTurn(request.session.id);
    }
  }

  async usage(profile: string) {
    const ctx = this.#getContext(profile);
    const claude = Promise.all(ctx.auth.claudeCredentials().map(async credential => {
      // A model-scoped cap (Fable's own week) never says whether the account itself is out.
      const windows = (await ctx.registry.claude.pool.windows(credential)).filter(window => !window.scope)
        .map(({ label, used_percent, resets_at }) => ({ label, used_percent, resets_at }));
      const dir = dirname(credential.source);
      const label = credential.source.startsWith("env:") ? "Claude" : claudeInfo(dir, basename(dir)).account.label;
      const login = claudeResetLogin(credential, ctx.config, ctx.env);
      const resets = login ? await ctx.claudeResets.availability(login) : undefined;
      return Object.assign({ label, windows, note: windows.length ? null : "Usage could not be read from Claude Code" }, resets && { resets });
    }));
    const codex = ctx.auth.peek("openai-codex") ? ctx.auth.resolve("openai-codex")
      .then(credential => codexUsage(credential, this.#options.fetch ?? fetch, this.#options.baseUrls?.["openai-codex"]))
      .catch(() => ({ windows: [] })) : Promise.resolve(null);
    const agy = ctx.auth.peek("antigravity");
    const antigravity = agy?.kind === "cli" ? agyUsage(agy.command) : Promise.resolve(null);
    const routerKey = ctx.auth.peek("openrouter");
    const router = routerKey ? openRouterUsage(routerKey, this.#options.fetch ?? fetch, this.#options.baseUrls?.openrouter) : null;
    const voiceKey = this.#runtime.vault(profile).get(ELEVENLABS.env_var);
    const voice = voiceKey ? elevenLabsUsage(voiceKey, this.#options.fetch ?? fetch, this.#options.baseUrls?.elevenlabs) : null;
    const [claudeAccounts, codexAccount, agyWindows, routerAccount, voiceAccount] = await Promise.all([claude, codex, antigravity, router, voice]);
    const rows = [];
    if (claudeAccounts.length) rows.push({ provider: "claude-subscription", label: "Claude subscription", accounts: claudeAccounts });
    if (codexAccount) rows.push({ provider: "openai-codex", label: "ChatGPT (Codex)", accounts: [{ label: "", ...codexAccount,
      note: codexAccount.windows.length ? null : "Usage could not be read from ChatGPT" }] });
    if (agyWindows?.length) rows.push({ provider: "antigravity", label: "Antigravity", accounts: [{ label: "", windows: agyWindows, note: null }] });
    if (routerAccount) rows.push({ provider: "openrouter", label: "OpenRouter", accounts: [routerAccount] });
    if (voiceAccount) rows.push({ provider: "elevenlabs", label: "ElevenLabs", accounts: [voiceAccount] });
    return rows;
  }

  async useReset(profile: string, provider: string, account: string, force: boolean, grant: string) {
    const ctx = this.#getContext(profile);
    const key = JSON.stringify([profile, provider, account]);
    if (this.#pendingResets.has(key)) throw new Error("A reset request is already in progress for this account");
    this.#pendingResets.add(key);
    try {
      if (provider === "openai-codex") {
        const credential = await ctx.auth.resolve(provider);
        if (credential.kind !== "oauth" || codexResetAccount(credential) !== account || grant) throw new Error("Refresh usage and select the current ChatGPT account");
        return await redeemCodexReset(credential, this.#options.fetch ?? fetch, this.#options.baseUrls?.[provider], force);
      }
      if (provider !== "claude-subscription") throw new Error("This provider does not support usage resets");
      const accounts = ctx.auth.claudeCredentials().map(c => ({ source: c.source, login: claudeResetLogin(c, ctx.config, ctx.env) }));
      const selected = accounts.find(({ login }) => login?.key === account);
      if (!selected?.login) throw new Error("Refresh usage and select a linked Claude account");
      const result = await ctx.claudeResets.redeem(selected.login, grant);
      ctx.registry.claude.pool.invalidateAccount(selected.source);
      return result;
    } finally {
      this.#pendingResets.delete(key);
    }
  }

  providers(profile: string): Promise<unknown[]> {
    const ctx = this.#getContext(profile);
    const voice = this.#runtime.vault(profile).about(ELEVENLABS.env_var) !== null;
    return Promise.resolve([
      ...ctx.registry.status().map((s) => {
        const meta = PROVIDER_META[s.id];
        return Object.assign({
          slug: s.id,
          label: s.label,
          description: meta?.description ?? s.label,
          kind: meta?.kind ?? "key",
          command: meta?.command ?? "",
          connected: s.configured,
          source: s.source ?? "",
          env_var: meta?.envVar ?? "",
          env_vars: meta?.envVars ?? [],
          signup_url: meta?.signupUrl ?? "",
        }, accountSettings(ctx.profileHome, s.id));
      }),
      { ...ELEVENLABS, connected: voice, source: voice ? ELEVENLABS.env_var : "" },
    ]);
  }

  async setProviderKey(profile: string, slug: string, value: string): Promise<void> {
    if (slug === ELEVENLABS.slug) {
      if (!value.trim()) throw new Error("API key cannot be empty");
      this.#runtime.vault(profile).put(ELEVENLABS.env_var, value.trim(), { note: "ElevenLabs key for reading replies aloud", origin: "you" });
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.kind !== "key" || !meta.envVar) {
      throw new Error(`Provider "${slug}" does not take an API key`);
    }
    if (!value.trim()) throw new Error("API key cannot be empty");
    updateDotEnv(join(this.#runtime.profileHome(profile), ".env"), meta.envVar, value.trim());
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async removeProviderKey(profile: string, slug: string): Promise<void> {
    if (slug === ELEVENLABS.slug) {
      this.#runtime.vault(profile).remove(ELEVENLABS.env_var);
      this.#runtime.emit("secrets_changed");
      this.#runtime.emit("providers_changed");
      return;
    }
    const canonical = canonicalProviderId(slug);
    const meta = PROVIDER_META[canonical];
    if (!meta || meta.envVars.length === 0) {
      throw new Error(`Provider "${slug}" does not store an API key`);
    }
    const envPath = join(this.#runtime.profileHome(profile), ".env");
    for (const envVar of meta.envVars) updateDotEnv(envPath, envVar, null);
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async models(profile: string): Promise<Array<{ provider: string; label: string; models: string[] }>> {
    const ctx = this.#getContext(profile);
    if (ctx.modelsCache && Date.now() - ctx.modelsCache.at < MODELS_TTL_MS) {
      return ctx.modelsCache.rows;
    }
    const configured = ctx.registry.status().filter((p) => p.configured);
    const rows = await Promise.all(
      configured.map(async (p) => {
        let models = p.models.map((m) => m.id);
        if (models.length === 0) {
          try {
            const fetched = await Promise.race([ctx.registry.listModels(p.id), Bun.sleep(4000).then(() => [])]);
            models = fetched.map((m) => m.id).slice(0, 60);
          } catch {
            models = [];
          }
        }
        return { provider: p.id, label: p.label, models };
      }),
    );
    const nonEmpty = rows.filter((r) => r.models.length > 0);
    ctx.modelsCache = { at: Date.now(), rows: nonEmpty };
    return nonEmpty;
  }

  #profileSpeed(ctx: ProfileContext): string {
    const tier = ctx.config.model?.service_tier;
    return tier === "priority" ? "fast" : typeof tier === "string" ? tier : "";
  }

  async #sessionSpeed(ctx: ProfileContext, sessionId: string, channelSpeed?: string) {
    return await this.#runtime.store.getKv(`session_speed:${sessionId}`) || channelSpeed || this.#profileSpeed(ctx);
  }

  async #sessionTier(ctx: ProfileContext, sessionId: string, route: ModelRoute, channelSpeed?: string) {
    const speed = await this.#sessionSpeed(ctx, sessionId, channelSpeed);
    if (!optionsFor(route.provider, route.model).speeds.includes(speed) || speed === "normal") return undefined;
    return speed === "fast" ? "priority" : speed;
  }

  async model(profile: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const cur = this.#defaultModelOf(ctx);
    const effort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    return { ...cur, presetId: await this.#runtime.store.getKv(`profile_preset:${profile}`) || undefined, ...(effort ? { effort } : {}), speed: this.#profileSpeed(ctx), ...optionsFor(cur.provider, cur.model),
      cacheRates6h: await this.#runtime.store.portalCacheRates(profile) };
  }

  modelOptions(_profile: string, provider: string, model: string): Promise<unknown> {
    return Promise.resolve(optionsFor(provider, model));
  }

  async setModelOptions(profile: string, body: unknown): Promise<void> {
    const parsed = await this.#presetSelection(profile, body);
    const ctx = this.#getContext(profile);
    const cur = this.#defaultModelOf(ctx);
    const provider = canonicalProviderId(parsed.provider ?? cur.provider);
    const model = parsed.model ?? cur.model;
    if (!provider || !model) throw new Error("Pick a provider and model");
    updateConfigModel(ctx.profileHome, provider, model, parsed.effort, parsed.speed);
    await this.#runtime.store.setKv(`profile_preset:${profile}`, parsed.presetId ?? "");
    await this.#reloadProfile(profile);
    this.#runtime.emit("providers_changed");
  }

  async sessionModel(profile: string, sessionId: string) {
    const ctx = this.#getContext(profile);
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || (session.profile_name ?? "default") !== profile) throw new Error("No chat with that id");
    const id = session.id;
    const def = this.#defaultModelOf(ctx);
    const provider = session.provider ? canonicalProviderId(session.provider) : def.provider;
    const model = session.model ?? def.model;
    const savedEffort = await this.#runtime.store.getKv(`session_effort:${id}`);
    const defaultEffort = typeof ctx.config.model?.reasoning_effort === "string" ? ctx.config.model.reasoning_effort : "";
    const effort = savedEffort || defaultEffort;
    return {
      provider,
      model,
      ...(effort ? { effort } : {}),
      cacheRates6h: await this.#runtime.store.portalCacheRates(profile),
      presetId: await this.#presetId(profile, id, Boolean(session.model || session.provider)),
      overridden: Boolean(session.model || session.provider || savedEffort),
      speed: await this.#sessionSpeed(ctx, id),
      ...optionsFor(provider, model),
    };
  }

  /** Keeps `model` when `provider` offers it, otherwise that provider's first model. */
  async #modelOffered(profile: string, provider: string, model: string): Promise<string> {
    const offered = (await this.models(profile)).find((row) => row.provider === provider)?.models ?? [];
    return offered.length === 0 || offered.includes(model) ? model : offered[0]!;
  }

  async setSessionModel(profile: string, sessionId: string, body: unknown): Promise<unknown> {
    const parsed = await this.#presetSelection(profile, body);
    const raw = await this.#runtime.store.getSession(sessionId);
    const session = raw ? await this.#runtime.store.liveSession(raw) : null;
    if (!session || (session.profile_name ?? "default") !== profile) throw new Error("No chat with that id");
    const id = session.id;
    const ctx = this.#getContext(profile);
    const def = this.#defaultModelOf(ctx);
    const before = this.#chatModel(ctx, session);
    if (parsed.reset) {
      await this.#runtime.store.setSessionModel(id, null, null);
      await this.#runtime.store.setKv(`session_effort:${id}`, "");
      await this.#runtime.store.setKv(`session_speed:${id}`, "");
    } else {
      const provider = parsed.provider ? canonicalProviderId(parsed.provider) : (session.provider ?? def.provider);
      const kept = session.model ?? def.model;
      const model = parsed.model ?? (parsed.provider ? await this.#modelOffered(profile, provider, kept) : kept);
      if (!model) throw new Error("Pick a model");
      await this.#runtime.store.setSessionModel(id, model, provider);
      if (parsed.speed !== undefined) await this.#runtime.store.setKv(`session_speed:${id}`, parsed.speed);
      if (parsed.effort !== undefined) {
        await this.#runtime.store.setKv(`session_effort:${id}`, parsed.effort);
      }
    }
    await this.#runtime.store.setKv(`session_preset:${id}`, parsed.presetId ?? "");
    await this.#noteSwitch(ctx, id, before);
    return this.sessionModel(profile, id);
  }

  /**
   * A chat with history that moves to another model hands off on its next turn, so the new model starts
   * from a note instead of a transcript it may not fit or read the same way. Switching back undoes it.
   */
  async #noteSwitch(ctx: ProfileContext, sessionId: string, before: { provider: string; model: string }): Promise<void> {
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session || session.message_count === 0) return;
    const key = `handoff_from:${sessionId}`;
    const left = SwitchSchema.safeParse(JSON.parse(await this.#runtime.store.getKv(key) || "null"));
    const from = left.success ? left.data : before;
    const after = this.#chatModel(ctx, session);
    if (canonicalProviderId(after.provider) === canonicalProviderId(from.provider) && after.model === from.model) await this.#runtime.store.deleteKv(key);
    else await this.#runtime.store.setKv(key, JSON.stringify(from));
  }

  mcpServers(profile: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const statuses = new Map(ctx.mcp.status().map((s) => [s.name, s]));
    const servers = ctx.mcp
      .list()
      .map((item) => formatMcpServer(item, statuses.get(item.name), ctx.config.mcp_servers?.[item.name], ctx.profileHome));
    return Promise.resolve({ servers, codex: false });
  }

  async mcpAdd(profile: string, body: unknown): Promise<{ name: string }> {
    const parsed = McpAddBodySchema.parse(body ?? {});
    const name = parsed.name.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
      throw new Error("MCP server names may only use letters, digits, dots, hyphens, and underscores");
    }
    if (!parsed.url && !parsed.command) throw new Error("Provide either a URL or a command for the MCP server");
    const entry: Record<string, unknown> = { enabled: true };
    if (parsed.url) entry.url = parsed.url.trim();
    if (parsed.command) entry.command = parsed.command.trim();
    if (parsed.args && parsed.args.length > 0) entry.args = parsed.args;
    if (parsed.env && Object.keys(parsed.env).length > 0) entry.env = parsed.env;
    if (parsed.auth) entry.auth = parsed.auth;
    if (parsed.token) entry.headers = { Authorization: `Bearer ${parsed.token}` };
    editProfileConfig(this.#runtime.profileHome(profile), (doc) => {
      doc.setIn(["mcp_servers", name], entry);
    });
    await this.#reloadProfile(profile);
    this.#runtime.emit("mcp_changed");
    return { name };
  }

  async mcpSetEnabled(profile: string, name: string, enabled: boolean): Promise<void> {
    const ctx = this.#getContext(profile);
    if (enabled) await ctx.mcp.enable(name);
    else await ctx.mcp.disable(name);
    this.#runtime.emit("mcp_changed");
  }

  async mcpRemove(profile: string, name: string): Promise<void> {
    const ctx = this.#getContext(profile);
    if (!ctx.config.mcp_servers?.[name]) throw new Error(`No MCP server named "${name}"`);
    editProfileConfig(ctx.profileHome, (doc) => {
      doc.deleteIn(["mcp_servers", name]);
    });
    await this.#reloadProfile(profile);
    this.#runtime.emit("mcp_changed");
  }

  async mcpTest(profile: string, name: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const res = await ctx.mcp.test(name);
    const disabled = new Set(ctx.config.mcp_servers?.[name]?.disabled_tools ?? []);
    return {
      ok: res.ok,
      error: res.error ?? "",
      tools: res.tools.map((toolName) => ({ name: toolName, description: "", on: !disabled.has(toolName) })),
    };
  }

  async mcpSetTools(profile: string, name: string, tools: string[], on: string[]): Promise<void> {
    const ctx = this.#getContext(profile);
    if (!ctx.config.mcp_servers?.[name]) throw new Error(`No MCP server named "${name}"`);
    const onSet = new Set(on);
    const disabled = tools.filter((t) => !onSet.has(t));
    editProfileConfig(ctx.profileHome, (doc) => {
      if (disabled.length > 0) doc.setIn(["mcp_servers", name, "disabled_tools"], disabled);
      else doc.deleteIn(["mcp_servers", name, "disabled_tools"]);
    });
    await this.#reloadProfile(profile);
    this.#runtime.emit("mcp_changed");
  }

  async mcpStartSignin(profile: string, name: string, redirectUri: string): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const cfg = ctx.config.mcp_servers?.[name];
    if (!cfg) throw new Error(`No MCP server named "${name}"`);
    if (!cfg.url) throw new Error("Servers run by a command sign in with keys, not a browser");
    const store = new McpTokenStore(join(ctx.profileHome, "mcp-tokens"), name);
    // `auth: {type: oauth, client_id_secret, client_secret_secret, scope, params}` reads a
    // pre-registered OAuth client from the vault, for servers without dynamic client registration (Google).
    const auth = typeof cfg.auth === "object" ? (cfg.auth as Record<string, unknown>) : null;
    if (auth && typeof auth.client_id_secret === "string") {
      const vault = this.#runtime.vault(profile);
      const clientId = vault.get(auth.client_id_secret);
      const clientSecret = typeof auth.client_secret_secret === "string" ? vault.get(auth.client_secret_secret) : null;
      if (!clientId) throw new Error(`Vault has no ${auth.client_id_secret}`);
      return this.#signInsMcp.start(profile, name, cfg.url, store, redirectUri, {
        client: { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) },
        scope: typeof auth.scope === "string" ? auth.scope : undefined,
        extraParams: (auth.params as Record<string, string> | undefined) ?? undefined,
      });
    }
    return this.#signInsMcp.start(profile, name, cfg.url, store, redirectUri);
  }

  mcpSignin(flowId: string): unknown {
    return this.#signInsMcp.poll(flowId);
  }

  mcpCancelSignin(flowId: string): void {
    this.#signInsMcp.cancel(flowId);
  }

  async mcpOauthCallback(name: string, code: string | null, state: string | null, error: string | null, iss: string | null): Promise<string> {
    const { outcome, flow } = await this.#signInsMcp.callback(name, { code, state, error, iss });
    if (flow) {
      // The new tokens are on disk: reconnect so its tools come back without a restart.
      await this.#getContext(flow.profile).mcp.start(flow.name).catch(() => undefined);
      this.#runtime.emit("mcp_changed");
    }
    return outcome;
  }

  async judgeSlack(profile: string, input: SlackJudgeInput): Promise<SlackVerdict | null> {
    const ctx = this.#getContext(profile);
    const slack = slackSettings(ctx.config);
    const pick = await this.#judgePick(profile, ctx, input.sessionId);
    const routes = this.#resolveRoutes(ctx, pick.provider, pick.model);
    if (routes.length === 0) return null;
    const rules = [slack.append, slack.channelPrompts[input.channel]].filter(Boolean).join("\n\n");
    const prompt = [
      `[Channel instructions Nako follows here]\n${rules || "(none)"}`,
      `[Recent messages, oldest first]\n${input.recent || "(none)"}`,
      `[New message]\n${input.message}`,
    ].join("\n\n");
    let text = "";
    try {
      for await (const { route, event } of streamWithFallback(routes, {
        sessionId: input.sessionId,
        source: "slack",
        systemPrompt: SLACK_JUDGE_PROMPT,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 200,
        reasoningEffort: pick.effort || undefined,
        signal: AbortSignal.timeout(SLACK_JUDGE_TIMEOUT_MS),
      })) {
        if (event.type === "text-delta") text += event.text;
        else if (event.type === "usage") await this.#runtime.store.recordUsage({ sessionId: input.sessionId, model: route.model, provider: route.provider, ...event.usage, cacheable: false });
      }
    } catch (error) {
      console.error("slack judge: couldn't decide", error);
      return null;
    }
    const [first = "", ...rest] = text.trim().split("\n");
    const verdict = first.trim().toUpperCase();
    if (verdict !== "RESPOND" && verdict !== "SKIP") return null;
    return { respond: verdict === "RESPOND", reason: rest.join(" ").trim() };
  }

  /** The judge's model: the preset picked in Settings, else whatever the chat itself runs on. */
  async #judgePick(profile: string, ctx: ProfileContext, sessionId: string): Promise<{ provider?: string; model?: string; effort?: string }> {
    const { presetId } = await this.slackJudge(profile);
    if (presetId) {
      const preset = (await this.#presets(profile)).find(p => p.id === presetId);
      if (preset) return preset.pick;
      console.error(`slack judge: preset ${presetId} is gone; using the chat's model`);
    }
    const session = await this.#runtime.store.getSession(sessionId);
    if (!session) return {};
    const pick = this.#turnModel({ session }, ctx);
    return { provider: pick.provider, model: pick.model, effort: await this.#resolveEffort({ session }, ctx, pick.effort) };
  }

  async slackJudge(profile: string): Promise<{ presetId?: string }> {
    return { presetId: await this.#runtime.store.getKv(`slack_judge_preset:${profile}`) || undefined };
  }

  async setSlackJudge(profile: string, body: unknown): Promise<void> {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.reset && !parsed.presetId) throw new Error("Pick a preset for the judge");
    if (parsed.presetId && !(await this.#presets(profile)).some(p => p.id === parsed.presetId)) throw new Error("No preset with that ID");
    await this.#runtime.store.setKv(`slack_judge_preset:${profile}`, parsed.reset ? "" : parsed.presetId!);
  }

  commands(profile: string): Promise<CommandInfo[]> {
    const ctx = this.#getContext(profile);
    const skillCommands: CommandInfo[] = ctx.skills.list().map((s) => ({
      name: s.name,
      description: s.description,
      skill: true,
    }));
    return Promise.resolve([...BUILTIN_COMMANDS, ...skillCommands]);
  }

  processes(profile: string, sessionId: string): Promise<unknown[]> {
    const ctx = this.#getContext(profile);
    return Promise.resolve(
      ctx.tools.terminal
        .list()
        .filter((p) => p.sessionId === sessionId)
        .map((p) => ({
          id: p.id,
          command: p.command,
          label: p.command.slice(0, 60),
          cwd: p.cwd,
          running: p.exitCode === null,
          ended: p.exitCode === null ? null : "exited",
          started_at: Math.floor(p.startedAt / 1000),
          exited_at: p.exitCode === null ? null : Math.floor(Date.now() / 1000),
          exit_code: p.exitCode,
          notify: false,
        })),
    );
  }

  processLog(profile: string, sessionId: string, procId: string, lines = 200): Promise<unknown> {
    const ctx = this.#getContext(profile);
    const proc = ctx.tools.terminal.get(procId);
    if (!proc || proc.sessionId !== sessionId) return Promise.resolve(null);
    const redacted = ctx.tools.terminal.redact(proc.output);
    const tail = redacted.split("\n").slice(-Math.max(1, lines)).join("\n");
    return Promise.resolve({ lines: tail, total_chars: redacted.length });
  }

  async shutdown(): Promise<void> {
    this.signIns.shutdown();
    for (const ctx of this.#contexts.values()) {
      ctx.tools.shutdown();
      await ctx.registry.close().catch(() => undefined);
      await ctx.mcp.shutdown().catch(() => undefined);
    }
    this.#contexts.clear();
  }
}

export function createAgentFacade(runtime: NakoRuntime, options: AgentFacadeOptions = {}): AgentRuntimeFacade {
  return new WiredAgentFacade(runtime, options);
}
