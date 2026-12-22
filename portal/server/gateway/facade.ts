/** Compose the headless application with the core. No UI connection is required. */
import { z } from "zod";
import { CoreAgent, type AgentFacadeOptions } from "../../../agent/src/agent/facade.ts";
import type { ModelService } from "../../../agent/src/agent/model-service.ts";
import { ModelBodySchema, type ModelContext } from "../../../agent/src/agent/agent-context.ts";
import { type AppConfig, OWNER_ONLY_MARK, slackSettings } from "../../../agent/src/config/index.ts";
import { ConfigStore } from "../../../agent/src/db/config.ts";
import { draftSlackChange, type DraftRequest } from "./delegation/slack-draft.ts";
import type { GitFetch } from "./delegation/git.ts";
import { audience, portalTeamWorkspace } from "./delegation/policy.ts";
import { PortalStateStore } from "../../../agent/src/db/portal-state.ts";
import { streamWithFallback } from "../../../agent/src/providers/registry.ts";
import type { AgentRuntimeFacade, NakoRuntime, SlackJudgeInput, SlackVerdict, TurnCallbacks, TurnOutput, TurnRequest } from "./runtime.ts";
import { makePortalCaller } from "./tools/groups.ts";
import { createPortalToolsFactory, type PortalToolDeps } from "./tools.ts";
import { setSlackNames, slackNames } from "./transports/slack-names.ts";
import { type ModulePolicy, turnPolicy } from "./policy.ts";

const SLACK_JUDGE_TIMEOUT_MS = 20_000;
const SLACK_JUDGE_PROMPT = [
  "You are the judge who decides whether Nako, an AI assistant in a Slack workspace, should respond to or take action on a message.",
  "You see how the message reached Nako, the instructions Nako follows in this channel, the recent messages, and the new message. Answer RESPOND when the message asks Nako something, follows up on Nako's work or reply, needs an action Nako owns, or the channel instructions say Nako should speak up. Answer SKIP for acknowledgments, people talking to each other or about Nako without wanting anything from it, and anything Nako would only echo.",
  "When unsure whether the message is for Nako, answer SKIP.",
  "Reply with RESPOND or SKIP alone on the first line, then one short line giving the reason.",
].join("\n");

type JudgeKey = "slack_judge_preset" | "comment_judge_preset";

export type PortalOptions = Pick<AgentFacadeOptions, "connectMcp" | "fetch" | "baseUrls" | "agyCommand" | "onProcessExit" | "moduleTools" | "moduleMcp"> &
  Omit<PortalToolDeps, "access"> & { modules?: ModulePolicy; githubFetch?: GitFetch };

const TOOLSETS = {
  browser_vault: "browser",
  browser_list_logins: "browser",
  browser_sign_in: "browser",
  browser_register_passkey: "browser",
  preset_manage: "presets",
  browser_exec: "browser",
  desktop: "browser",
  computer_use: "computer_use",
  image_generate: "image_gen",
  cronjob_manage: "cronjob",
  access_manage: "access",
  send_message: "messaging",
  slack_message: "messaging",
  slack_file_download: "messaging",
  spawn_thread: "groups",
  group_list: "groups",
  group_overview: "groups",
  group_create: "groups",
  group_update: "groups",
  group_thread_update: "groups",
  group_delete: "groups",
  group_add: "groups",
  group_remove: "groups",
  user_location: "location",
  wake_owner: "messaging",
};

export function createAgentFacade(runtime: NakoRuntime, options: PortalOptions = {}): AgentRuntimeFacade {
  const { portalDir, portalApiCall, onSendMessage, slackHistory, runCronJob, modules, githubFetch, ...core } = options;
  const state = new PortalStateStore(runtime.database);
  const createTools = createPortalToolsFactory({
    access: runtime.access,
    portalDir,
    portalApiCall,
    onSendMessage,
    slackHistory,
    runCronJob,
  });
  const portal = portalApiCall ?? (portalDir ? makePortalCaller(portalDir) : undefined);
  const workServers = core.connectMcp === false ? undefined : core.moduleMcp ?? (() => []);
  return new PortalAgent(runtime, {
    ...core,
    createTools,
    toolsets: TOOLSETS,
    policy: (turn, config) => turnPolicy(runtime, turn, config, modules, onSendMessage, workServers, portal),
    autoApprove: async ({ session, accountId }) => accountId === "default" && session.user_id !== "member" && session.source === "portal" && await runtime.store.getKv(`yolo:portal:default:${session.chat_id ?? session.id}`) === "1",
    channelModel: (session, config) => session.source === "slack" ? slackSettings(config).channelModels[(session.chat_id ?? "").split(":")[0]!] : undefined,
    presets: async () => portalApiCall ? portalApiCall("GET", "/presets") : (await state.modelPicks()).presets,
  }, githubFetch);
}

class PortalAgent extends CoreAgent {
  constructor(runtime: NakoRuntime, options: AgentFacadeOptions, private readonly githubFetch?: GitFetch) {
    super(runtime, options);
  }

  providerAuth(config: AppConfig) {
    return this.getModelContext(config).auth;
  }

  async prepareSessionModel(body: unknown) {
    return this.modelsService.prepareSessionModel(await this.getContext(), body);
  }

  override async memberModel(accountId?: string) {
    const config = await new ConfigStore(this.runtime.store).get();
    if (!accountId || !config.slack?.team_preset || !portalTeamWorkspace(config, accountId)) return super.memberModel();
    const { provider, model } = await this.sharedPick(config.slack.team_preset, config, "portal");
    return { provider, model };
  }

  async draftSlackChange(config: AppConfig, input: DraftRequest) {
    const pick = await this.sharedPick(input.target.preset, config, "slack");
    const { registry } = this.getModelContext(config);
    if (registry.custom(pick.provider)) throw Error();
    return draftSlackChange(input, registry.gatewayCompletionRoutes({ preset: pick }), this.githubFetch);
  }

  override async runTurn(turn: TurnRequest, callbacks: TurnCallbacks): Promise<TurnOutput> {
    if (turn.accountId === "default" && turn.session.account_id === "default" && turn.session.user_id !== "member") return super.runTurn(turn, callbacks);
    try {
      return await super.runTurn(turn, callbacks);
    } catch {
      return { text: "The chat could not complete this request.", outcome: "failure" };
    }
  }

  // Slack free-response judge

  async judgeSlack(input: SlackJudgeInput): Promise<SlackVerdict | null> {
    const ctx = this.getModelContext(await new ConfigStore(this.runtime.store).get());
    const slack = slackSettings(ctx.config);
    const pick = await this.#judgePick(ctx, input.sessionId, "slack_judge_preset", input.chatId);
    const names = await slackNames(this.runtime.store);
    const routes = ctx.registry.gatewayCompletionRoutes({ judge: pick });
    if (routes.length === 0) {
      console.warn("slack judge: no eligible model. Pick a model for the Slack judge in Settings. Using local rules.");
      return null;
    }
    const channel = slack.channelPrompts[input.channel];
    const rules = input.slackEvent?.workspace ? this.runtime.vault().redact(channel?.split(OWNER_ONLY_MARK)[0] ?? "")
      : [slack.append, channel].filter(Boolean).join("\n\n");
    const prompt = [
      `[How it reached Nako]\n${input.tagged ? "It tagged Nako." : `It didn't tag Nako. It says one of Nako's names (${names.join(", ") || "none set"}), or it's in a channel Nako watches or a thread Nako is part of.`}`,
      `[Channel instructions Nako follows here]\n${rules || "(none)"}`,
      `[Recent messages, oldest first]\n${input.recent || "(none)"}`,
      `[New message]\n${input.message}`,
    ].join("\n\n");
    if (!input.chatId.startsWith(`${input.channel}:`)) return null;
    const checkAccess = async () => {
      const config = await new ConfigStore(this.runtime.store).get();
      if (!await audience(this.runtime.store, config, "slack", input.chatId, "channel", input.userId, input.slackEvent)) throw new Error("Chat unavailable");
    };
    for (const route of routes) route.checkAccess = checkAccess;
    return this.#verdict(routes, pick.effort, input.sessionId, "slack", SLACK_JUDGE_PROMPT, prompt);
  }

  async judgeComment(input: { sessionId: string; instructions: string; text: string }): Promise<SlackVerdict | null> {
    const ctx = this.getModelContext(await this.runtime.config.get());
    const pick = await this.#judgePick(ctx, input.sessionId, "comment_judge_preset");
    const routes = ctx.registry.gatewayCompletionRoutes({ judge: pick });
    if (routes.length === 0) return null;
    return this.#verdict(routes, pick.effort, input.sessionId, "drive", input.instructions, input.text);
  }

  async #verdict(routes: ReturnType<ModelService["resolveRoutes"]>, effort: string | undefined, sessionId: string | null, source: string, systemPrompt: string, prompt: string): Promise<SlackVerdict | null> {
    let text = "";
    try {
      for await (const { route, event } of streamWithFallback(routes, {
        sessionId: sessionId ?? crypto.randomUUID(),
        source,
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 2048,
        reasoningEffort: effort || undefined,
        signal: AbortSignal.timeout(SLACK_JUDGE_TIMEOUT_MS),
      })) {
        if (event.type === "text-delta") text += event.text;
        else if (event.type === "usage" && sessionId) await this.runtime.store.recordUsage({ sessionId, model: route.model, provider: route.provider, ...event.usage, cacheable: false });
      }
    } catch (error) {
      console.error(`${source} judge: couldn't decide`, error);
      return null;
    }
    const [first = "", ...rest] = text.trim().split("\n");
    const verdict = first.trim().toUpperCase();
    if (verdict !== "RESPOND" && verdict !== "SKIP") return null;
    return { respond: verdict === "RESPOND", reason: rest.join(" ").trim() };
  }

  /** The judge's model: the preset picked in Settings, else whatever the chat itself runs on. */
  async #judgePick(ctx: ModelContext, sessionId: string | null, key: JudgeKey, chatId?: string): Promise<{ provider?: string; model?: string; effort?: string }> {
    const session = sessionId ? await this.runtime.store.getSession(sessionId) : null;
    if (sessionId && (!session || session.account_id !== "default" || session.user_id === "member" ||
        (chatId ? session.source !== "slack" || session.chat_id !== chatId : session.source !== "portal"))) throw new Error("Chat unavailable");
    const { presetId } = await this.#judge(key);
    if (presetId) {
      const preset = (await this.modelsService.presets()).find(p => p.id === presetId);
      if (preset) return preset.pick;
      console.error(`judge: preset ${presetId} is gone; using the chat's model`);
    }
    if (!session) return chatId ? this.modelsService.turnModel({ session: { source: "slack", chat_id: chatId, provider: null, model: null } }, ctx) : {};
    const pick = this.modelsService.turnModel({ session }, ctx);
    return { provider: pick.provider, model: pick.model, effort: await this.modelsService.resolveEffort({ session }, ctx, pick.effort) };
  }

  async #judge(key: JudgeKey): Promise<{ presetId?: string }> {
    return { presetId: await this.runtime.store.getKv(`${key}:default`) || undefined };
  }

  async #setJudge(key: JudgeKey, body: unknown): Promise<void> {
    const parsed = ModelBodySchema.parse(body ?? {});
    if (!parsed.reset && !parsed.presetId) throw new Error("Pick a preset for the judge");
    if (parsed.presetId && !(await this.modelsService.presets()).some(p => p.id === parsed.presetId)) throw new Error("No preset with that ID");
    await this.runtime.store.setKv(`${key}:default`, parsed.reset ? "" : parsed.presetId!);
  }

  async slackJudge() {
    return { ...await this.#judge("slack_judge_preset"), names: await slackNames(this.runtime.store) };
  }
  async setSlackJudge(body: unknown) {
    const { names } = z.looseObject({ names: z.unknown().optional() }).parse(body ?? {});
    if (names !== undefined) return setSlackNames(this.runtime.store, names);
    return this.#setJudge("slack_judge_preset", body);
  }
  commentJudge() { return this.#judge("comment_judge_preset"); }
  setCommentJudge(body: unknown) { return this.#setJudge("comment_judge_preset", body); }
}
