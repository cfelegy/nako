/** Gateway runtime. Standalone callers use CoreRuntime directly. */
import type { AppConfig } from "../../../agent/src/config/index.ts";
import { GOOGLE_CHAT, workAccounts } from "../../../agent/src/db/work.ts";
import { googleGrant } from "../../../agent/src/providers/work.ts";
import { ConfigStore } from "../../../agent/src/db/config.ts";
import { prepareTeamUploads } from "../../../agent/src/agent/team-uploads.ts";
import { audience, portalTeamWorkspace, verifyDiscordEvent } from "./delegation/policy.ts";
import { MEMBER_COMMAND, TEAM_SKILL } from "../../protocol/rpc.ts";
import { ValueError } from "../../protocol/portal-peer.ts";
import { assertTrustedOrigin, privateSlackReply } from "./task-origin.ts";
import { CoreRuntime, freshSender, platformChat, type ActiveTurnSnapshot, type CoreFacade, type CoreRuntimeOptions, type InboundMessage, type TurnSink } from "../../../agent/src/agent/runtime.ts";
import type { SessionRow } from "../../../agent/src/db/schemas.ts";
import { GatewayView } from "../../../agent/src/db/gateway-view.ts";
import { VoteStore } from "../../../agent/src/db/votes.ts";
import { AccessStore } from "../../../agent/src/db/access.ts";

import type { RequestAudience } from "./modules/api.ts";
import type { ModuleHost } from "./modules/host.ts";
import { machineChat, Machines } from "./machines.ts";
import { portalScope } from "./delegation/slack-profiles.ts";
import { LoginStore } from "./auth/logins-store.ts";
import { memberChat } from "./policy.ts";

export * from "../../../agent/src/agent/runtime.ts";

export interface AgentRuntimeFacade extends CoreFacade {
  hasRunningProcesses?: () => boolean;
  prepareSessionModel?: (body: unknown) => ReturnType<import("../../../agent/src/agent/model-service.ts").ModelService["prepareSessionModel"]>;
  providerAuth?: (config: AppConfig) => import("../../../agent/src/providers/auth.ts").AuthLoader;
  restrictedReply?: import("../../../agent/src/agent/facade.ts").CoreAgent["restrictedReply"];
  draftSlackChange?: (config: AppConfig, input: import("./delegation/slack-draft.ts").DraftRequest) => Promise<number | undefined>;
  /** Whether Nako should answer a Slack message; null when the judge couldn't decide. */
  judgeSlack?: (input: SlackJudgeInput) => Promise<SlackVerdict | null>;
  /** The preset the Slack judge runs on (none means each chat's own model) and the names Nako goes by in Slack. */
  slackJudge?: () => Promise<{ presetId?: string; names: string[] }>;
  setSlackJudge?: (body: unknown) => Promise<void>;
  /** Whether Nako should act on a Drive comment; null when the judge couldn't decide. */
  judgeComment?: (input: { sessionId: string; instructions: string; text: string }) => Promise<SlackVerdict | null>;
  /** The preset the Drive comment judge runs on; no preset means it uses the home thread's model. */
  commentJudge?: () => Promise<{ presetId?: string }>;
  setCommentJudge?: (body: unknown) => Promise<void>;
}

/** `sessionId` is null while the message has no chat yet; `chatId` is the one it would get. */
export type SlackJudgeInput = { slackEvent?: InboundMessage["slackEvent"]; userId: string; sessionId: string | null; chatId: string; channel: string; recent: string; message: string; tagged: boolean };
export type SlackVerdict = { respond: boolean; reason: string };

export type RuntimeOptions = CoreRuntimeOptions & { facade?: AgentRuntimeFacade };

function hasRestrictedOverrides(message: InboundMessage) {
  return Boolean(
    message.sender || message.displayKind || message.role || message.workdir ||
    message.provider || message.model || message.preset || message.enabledToolsets ||
    message.reasoningEffort || (message.trigger && message.trigger !== "message"),
  );
}

function verifyPlatformEvent(message: InboundMessage, team: string) {
  if (message.platform === "discord") return verifyDiscordEvent(message, message.chatType === "dm");
  const valid = message.chatType === "dm" ? message.channelType === "im" : ["channel", "group"].includes(message.channelType ?? "");
  if (!valid || message.slackEvent?.team !== team) throw new Error("Missing verified Slack event");
}

export class NakoRuntime extends CoreRuntime {
  declare facade: AgentRuntimeFacade;
  verifyRequest?: ModuleHost["verifyRequest"];
  workSink?: (platform: string, chat: string, replyThread: string | null, account: string, workspace?: RequestAudience["workspace"]) => TurnSink | undefined;
  portalSink?: (chat: string) => TurnSink;
  memberReply?: (account: string, chat: string, text: string) => void;
  readonly machines = new Machines();
  readonly gatewayView: GatewayView;
  readonly votes: VoteStore;
  readonly access: AccessStore;
  #logins?: LoginStore;

  constructor(options: RuntimeOptions) {
    super(options);
    this.gatewayView = new GatewayView(this.store);
    this.votes = new VoteStore(this.store);
    this.access = new AccessStore(this.store);
  }

  logins(): LoginStore {
    return this.#logins ??= new LoginStore(this.rootHome);
  }

  override async close(): Promise<void> {
    this.#logins?.close();
    await super.close();
  }

  // Steering skips the facade. Check before saving files, joining locally or relaying.
  async checkInbound(message: InboundMessage) {
    const accountId = message.accountId ?? "default";
    const member = await memberChat(this, accountId, message.platform, message.userId ?? null, message.chatId);
    await this.machines.checkInbound(this, message, accountId);
    if (platformChat(message.platform)) {
      const config = await new ConfigStore(this.store).get();
      const scope = await audience(this.store, config, message.platform, message.chatId, message.chatType ?? null, message.userId ?? null, message.slackEvent);
      if (!scope) throw new Error("Chat unavailable");
      if (message.platform === "slack" && scope === "owner" && message.chatType !== "dm" &&
          message.channelType && !["channel", "group", "mpim"].includes(message.channelType)) throw new Error("Chat unavailable");
      if (scope !== "owner") {
        if (scope.profile) verifyPlatformEvent(message, scope.profile.team);
        await this.#checkRestricted(message, accountId, scope.teamWorkspace);
      }
    }
    if (!member && message.platform === "portal") {
      const chat = await this.findChat("portal", message.chatId);
      if (chat) {
        try {
          if (!await privateSlackReply(this.store, chat, message.userId, freshSender(message))) await assertTrustedOrigin(this.store, chat.id);
        } catch {
          throw new ValueError("This chat can't accept that message. Start a new Portal chat instead.");
        }
      }
    }
    if (member) await this.#checkRestricted(message, accountId, portalTeamWorkspace(await new ConfigStore(this.store).get(), accountId));
  }

  async #checkRestricted(message: InboundMessage, accountId: string, teamWorkspace = false) {
    const command = message.text.trim();
    if (hasRestrictedOverrides(message) ||
        (command !== "/stop" && MEMBER_COMMAND.test(command) && !(teamWorkspace && TEAM_SKILL.test(command)))) throw new Error("Send text only");
    const session = await this.findChat(message.platform, message.chatId, accountId);
    if (session?.hidden) throw new Error("Chat unavailable");
    if (message.chatId.startsWith(GOOGLE_CHAT)) await this.#checkGoogle(message, accountId, session);
    if (message.files?.length) await this.#checkUploads(message, teamWorkspace);
  }

  async #checkGoogle(message: InboundMessage, accountId: string, session: SessionRow | null) {
    if (message.platform !== "portal") return;
    const command = message.text.trim();
    if (message.files?.length || TEAM_SKILL.test(command)) throw new ValueError("Send text only");
    if (!session || (command !== "/stop" && !await googleGrant(this.rootHome, this.store, accountId, message.chatId))) {
      throw new ValueError("This private Google chat is read-only. Start a new one from Connected accounts.");
    }
  }

  async #checkUploads(message: InboundMessage, teamWorkspace: boolean) {
    if (!teamWorkspace) throw new Error("Send text only");
    if (message.platform === "slack" && !await message.slackEvent?.workspace?.verify()) throw new Error("Chat unavailable");
    await prepareTeamUploads(message.files!);
  }

  override async recordInbound(message: InboundMessage) {
    await this.checkInbound(message);
    return super.recordInbound(message);
  }

  override async acceptInbound(message: InboundMessage, sink?: TurnSink) {
    await this.checkInbound(message);
    if (message.platform === "portal" && message.accountId && message.accountId !== "default" && !machineChat(message.chatId) && message.text.trim() !== "/stop") {
      await this.#refreshMemberChat(message.accountId, message.chatId);
    }
    return super.acceptInbound(message, sink);
  }

  // Slack and Discord already key chats by scope. Move Portal before saving the new
  // human message, without summarizing the old transcript or steering its turn.
  async #refreshMemberChat(accountId: string, chatId: string) {
    const chat = await this.findChat("portal", chatId, accountId);
    if (!chat?.message_count) return;
    const config = await this.config.get();
    const { scope } = portalScope(config, accountId, portalTeamWorkspace(config, accountId), await workAccounts(this.store, accountId));
    if (scope === await this.store.getKv(`portal:work-scope:${chat.id}`)) return;
    const next = await this.store.handOff(chat.id, { workScope: scope });
    if (!next) return;
    this.emit("sessions_changed");
    this.emitThread({ event: "session_moved", accountId, session: chat.id, to: next.id });
  }

  protected override sourcePolicy(platform: string) {
    if (platform === "cron") return { trigger: "cron" as const, resumable: false };
    return { nameChats: platform === "portal" };
  }

  startRequestChat(session: SessionRow, attachments?: string[]) {
    void this.startSavedTurn(session, this.portalSink?.(session.chat_id!) ?? {}, attachments)
      .catch(error => console.error("Could not start private request chat", session.id, error));
    this.emit("sessions_changed");
  }

  activePortalTurns(): ActiveTurnSnapshot[] {
    return this.activeTurnsFor("portal");
  }
}
