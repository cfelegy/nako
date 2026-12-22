/** Shared types for the Portal Hub, client WebSocket frames, and backend RPC methods. */
import type { z } from "zod";
import type * as wire from "../contracts.ts";
import type { BackendMethod, HubEventCall, McpWrite } from "../../protocol/rpc.ts";
export type { BackendMethod, McpWrite } from "../../protocol/rpc.ts";
export type HubCall = HubEventCall;

export type Json = unknown;
export type JsonObject = Record<string, unknown>;

export type AgentCall = (method: BackendMethod, ...args: unknown[]) => Promise<unknown>;

export interface HubClient {
  sendText(raw: string): Promise<void>;
  close?(code: number, reason: string): Promise<void> | void;
}

export type Alert = (session: string, title: string, text: string) => void;
export type Frame = z.infer<typeof wire.Frame>;
export type Published = Extract<Frame, { kind: "event" | "request" | "request.closed" }>;
export type StatusFrame = Extract<Frame, { kind: "status" }>;
export type StickerFrame = Extract<Frame, { kind: "sticker" }>;
export type ChatStatus = z.infer<typeof wire.ChatStatus>;
export type AgentBuild = z.infer<typeof wire.AgentBuild>;
export type LiveMessage = z.infer<typeof wire.LiveMessage>;
export type LiveTool = z.infer<typeof wire.LiveTool>;
export type QueuedMessage = z.infer<typeof wire.QueuedMessage>;
export type Sent = z.infer<typeof wire.Delivery>;

export type HubRequest = { id: string; method: string; params: JsonObject; private?: Json; session: string } & JsonObject;

export type ListedSession = Omit<z.infer<typeof wire.SessionRow>, "group" | "unread" | "group_status"> & { chat: unknown };
export type SessionPage = z.infer<typeof wire.OpenSession>;
type Opened = Omit<SessionPage, "start" | "messages"> & { messages: JsonObject[] };

export type Upload = { filename: string; content_type?: string; data: Uint8Array };

export type SyncedTurn = { session?: Json; chat?: Json; tools?: JsonObject[]; queued?: JsonObject[] } & JsonObject;

export interface Hub {
  backend: AgentCall;
  alert: Alert;
  readonly clients: Set<HubClient>;
  readonly subscribers: Map<string, Set<HubClient>>;
  readonly viewing: Map<HubClient, string>;
  readonly looking: Set<HubClient>;
  readonly status: Map<string, ChatStatus>;
  readonly unread: Set<string>;
  readonly requests: Map<string, HubRequest>;
  readonly running: Set<string>;
  readonly titles: Map<string, string>;
  inboxes: Set<string> | null;
  readonly progress: Map<string, { messages: Map<string, LiveMessage>; tools: Map<string, LiveTool> }>;
  readonly queued: Map<string, QueuedMessage[]>;
  connected: boolean;
  hermesBuild: AgentBuild | null;
  readonly turnSessions: Map<string, [string, number]>;
  readonly commandTurns: Set<string>;

  notify(session: string, title: string, text: string): void;

  join(client: HubClient): void;
  leave(client: HubClient): void;
  watch(client: HubClient, session: string | null): void;
  look(client: HubClient, looking: boolean): void;
  seen(session: string | null | undefined): boolean;
  broadcast(message: Frame): Promise<void>;
  sticker(): StickerFrame;
  statusFrames(): StatusFrame[];

  searchSessions(query: string): Promise<unknown>;
  sessions(memberAccountId?: string): Promise<ListedSession[]>;
  archived(memberAccountId?: string): Promise<{ id: string; title: Json; started_at: Json }[]>;
  snoozed(): Promise<{ id: string; title: Json; started_at: Json; snoozed_until: number }[]>;
  threadStatus(session: string, last: number, tools: number): Promise<Opened>;
  openPage(session: string, before: number | null, since: number | null): Promise<SessionPage>;
  create(text: unknown, files?: Upload[], title?: string | null, cwd?: string | null, yolo?: boolean, archived?: boolean, sender?: unknown, model?: unknown, actor?: "owner", temporary?: boolean): Promise<{ session: string } & JsonObject>;
  adopt(session: string): Promise<{ session: unknown }>;
  send(session: string, text: unknown, files?: Upload[], sender?: unknown, clientId?: string | null, actor?: "owner"): Promise<Sent>;
  memberSend(accountId: string, session: string | null, text: string, clientId: string | null, model: unknown, files?: Upload[], privateGoogle?: boolean): Promise<Sent & { session: string }>;
  interrupt(session: string, actor?: "owner"): Promise<{ ok: true }>;
  answer(requestId: unknown, result: JsonObject): Promise<{ ok: true }>;
  archive(session: string, archived?: boolean): Promise<{ ok: true }>;
  deleteChat(session: string): Promise<{ ok: true }>;
  forget(sessions: unknown): Promise<void>;
  snooze(session: string, until: number | null): Promise<{ ok: true }>;
  snoozeWoke(session: string, title: unknown): Promise<void>;
  rename(session: string, title: unknown): Promise<{ ok: true }>;
  pin(session: string, pinned: unknown): Promise<void>;
  commands(): Promise<unknown>;
  processes(session: string): Promise<JsonObject[]>;
  processLog(session: string, procId: string, lines?: number): Promise<unknown>;
  sessionModel(session: string): Promise<JsonObject>;
  setSessionModel(session: string, body: unknown): Promise<JsonObject>;
  command(session: string, text: unknown): Promise<{ output: null; sent: true }>;

  secrets(): Promise<unknown>;
  secret(name: unknown): Promise<unknown>;
  setSecret(name: unknown, value: unknown, note?: unknown): Promise<void>;
  createSecret(name: string, value: string, note: string | null): Promise<boolean>;
  removeSecret(name: unknown): Promise<unknown>;
  agentPasskeys(): Promise<unknown>;
  saveAgentPasskey(input: unknown): Promise<unknown>;
  assertAgentPasskey(input: unknown, verified?: boolean): Promise<unknown>;
  removeAgentPasskey(name: unknown): Promise<unknown>;
  vaultLogins(): Promise<unknown>;
  desktopVaultCheck(token: string): Promise<unknown>;
  saveVaultLogin(input: unknown): Promise<unknown>;
  vaultLoginSecret(id: unknown): Promise<unknown>;
  vaultLoginTotp(id: unknown): Promise<unknown>;
  removeVaultLogin(id: unknown): Promise<unknown>;
  importBitwarden(json: unknown): Promise<unknown>;
  secretsChanged(): Promise<void>;

  providers(): Promise<unknown>;
  setProviderKey(slug: unknown, value: unknown): Promise<void>;
  removeProviderKey(slug: unknown): Promise<void>;
  startProviderSignin(slug: unknown): Promise<unknown>;
  providerSignin(slug: unknown, session: unknown): Promise<unknown>;
  startAccountSignin(slug: unknown, target?: unknown): Promise<unknown>;
  finishAccountSignin(slug: unknown, attempt: unknown, code: unknown): Promise<unknown>;
  accountSignin(slug: unknown, attempt: unknown): Promise<unknown>;
  cancelAccountSignin(slug: unknown, attempt: unknown): Promise<void>;
  removeAccount(slug: unknown, account: unknown): Promise<void>;
  providersChanged(): Promise<void>;
  models(forceRefresh?: boolean): Promise<unknown>;

  mcpServers(): Promise<unknown>;
  mcpCatalog(): Promise<unknown>;
  mcpTest(name: unknown): Promise<unknown>;
  mcpChange(method: McpWrite, ...args: unknown[]): Promise<unknown>;
  mcpSignin(flow: unknown): Promise<unknown>;
  mcpOauthCallback(name: unknown, code: unknown, state: unknown, error: unknown, iss: unknown): Promise<unknown>;
  mcpChanged(): Promise<void>;

  turnStarted(chat: string): Promise<void>;
  turnFinished(chat: string, outcome: string): Promise<void>;
  tool(session: string, callId: string, name: string, context: string, state: LiveTool["state"]): Promise<void>;
  messageSteered(chat: string, messageId: unknown, rowId?: Json): Promise<void>;
  syncTurns(turns: SyncedTurn[] | null | undefined): Promise<void>;
  outgoing(chat: string, messageId: string, text: string): Promise<void>;
  ask(chat: string, request: { id: string; method: string; params: JsonObject } & JsonObject): Promise<void>;
  settle(requestId: string): Promise<void>;
}
