import type { WorkAccess } from "../tools/work-env.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { z } from "zod";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; base64: string };

export type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Opaque provider signature that must be replayed with the call (Gemini thoughtSignature). */
  signature?: string;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  reasoning?: string;
  /** Anthropic thinking signature; replayed so a tool round keeps its thinking block. */
  reasoningSignature?: string;
};

export type UsageStats = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
};

export type ToolSchemaSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

/** A provider can accept one queued user message during the current prompt. */
export type LiveSteer = (message: ChatMessage, save: (confirmed: boolean) => Promise<void>) => Promise<boolean>;

export type AgentToolHost = {
  cwd: string;
  nativeTools: boolean;
  tools: ToolSchemaSpec[];
  execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  approve(title: string, args: Record<string, unknown>, signal: AbortSignal, reads?: Set<string>): Promise<boolean>;
};

export type CompletionRequest = {
  sessionId?: string;
  /** Where the chat lives (portal, slack, cron...). Providers use it to tell people from scheduled work. */
  source?: string;
  setSteer?: (send?: LiveSteer) => void;
  agentHost?: AgentToolHost;
  model: string;
  systemPrompt?: string;
  messages: ChatMessage[];
  tools?: ToolSchemaSpec[];
  maxTokens?: number;
  temperature?: number;
  /** Provider-neutral reasoning effort ("low" | "medium" | "high" | ...); omitted means provider default. */
  reasoningEffort?: string;
  serviceTier?: string;
  signal?: AbortSignal;
};

export type StreamEvent =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "reasoning-signature"; signature: string }
  /** The provider accepted the request and began its reply. */
  | { type: "request-accepted" }
  /** One part of the reply began or ended: hidden thinking, visible text, or a tool call being written. */
  | { type: "block-start"; kind: "thinking" | "text" | "tool"; name?: string }
  | { type: "block-end" }
  | { type: "tool-call"; call: ToolCall }
  | { type: "provider-tool-start"; call: ToolCall }
  | { type: "provider-tool-end"; call: ToolCall; content: string; isError: boolean; durationMs: number }
  | { type: "usage"; usage: UsageStats }
  | { type: "done"; finishReason: string };

export type CompletionResponse = {
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: UsageStats;
};

export interface ProviderClient {
  readonly id: string;
  stream(req: CompletionRequest): AsyncIterable<StreamEvent>;
}

export type ToolContext = {
  sessionId: string;
  accountId: string;
  /** Keep requester attribution and chat delivery separate from host access. */
  restricted?: boolean;
  /** Verified coworker turn using the owner's resources, never an account change. */
  coworkerAccess?: boolean;
  checkAccess?: () => Promise<void>;
  work?: WorkAccess;
  registry?: ToolRegistry;
  checkJob?: () => Promise<void>;
  coworker?: {
    origin: string;
    spawn: (task: { brief: string; title?: string; cwd?: string; to?: string }) => Promise<{ session_id: string }>;
  };
  disabledTools?: ReadonlySet<string>;
  rootHome: string;
  cwd: string;
  platform?: string;
  chatId?: string;
  signal?: AbortSignal;
  onToolProgress?: (line: string) => void;
};

export type ToolDefinition<TInput extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  parameters: TInput;
  deferred?: boolean;
  source?: string;
  execute: (args: z.infer<TInput>, ctx: ToolContext) => Promise<unknown>;
};
