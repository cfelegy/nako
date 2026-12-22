import type { Generated } from "kysely";
import { z } from "zod";

export const SessionRowSchema = z.object({
  id: z.string(),
  source: z.string(),
  user_id: z.string().nullable(),
  chat_id: z.string().nullable(),
  chat_type: z.string().nullable(),
  thread_id: z.string().nullable(),
  display_name: z.string().nullable(),
  model: z.string().nullable(),
  provider: z.string().nullable(),
  system_prompt: z.string().nullable(),
  parent_session_id: z.string().nullable(),
  started_at: z.coerce.number(),
  ended_at: z.coerce.number().nullable(),
  end_reason: z.string().nullable(),
  message_count: z.coerce.number(),
  tool_call_count: z.coerce.number(),
  input_tokens: z.coerce.number(),
  output_tokens: z.coerce.number(),
  cache_read_tokens: z.coerce.number(),
  cache_write_tokens: z.coerce.number(),
  reasoning_tokens: z.coerce.number(),
  cwd: z.string().nullable(),
  title: z.string().nullable(),
  last_activity_at: z.coerce.number().nullable(),
  last_activity_description: z.string().nullable().default(null),
  git_branch: z.string().nullable().default(null),
  account_id: z.string(),
  archived: z.coerce.number(),
  auto_archived: z.coerce.number().default(0),
  pinned: z.coerce.number(),
  hidden: z.coerce.number(),
  temporary: z.coerce.number().default(0),
  snoozed_until: z.coerce.number().nullable().default(null),
  woke_at: z.coerce.number().nullable().default(null),
});

export type SessionRow = z.infer<typeof SessionRowSchema>;

export const MessageRowSchema = z.object({
  id: z.coerce.number(),
  session_id: z.string(),
  role: z.string(),
  content: z.string().nullable(),
  tool_call_id: z.string().nullable(),
  tool_calls: z.string().nullable(),
  tool_name: z.string().nullable(),
  timestamp: z.coerce.number(),
  token_count: z.coerce.number().nullable(),
  finish_reason: z.string().nullable(),
  reasoning: z.string().nullable(),
  reasoning_signature: z.string().nullable().optional(),
  prompt_images: z.string().nullable().optional(),
  display_kind: z.string().nullable().optional(),
  /** Who sent a user-role row: user, thread, cron, process or agent; `sender_id` names which one. */
  sender_type: z.string().nullable().optional(),
  sender_id: z.string().nullable().optional(),
  compacted: z.coerce.number(),
  active: z.coerce.number(),
  observed: z.coerce.number().default(0),
});

export type MessageRow = z.infer<typeof MessageRowSchema>;

export const SessionUsageRowSchema = z.object({
  session_id: z.string(),
  model: z.string(),
  provider: z.string(),
  api_call_count: z.coerce.number(),
  input_tokens: z.coerce.number(),
  output_tokens: z.coerce.number(),
  cache_read_tokens: z.coerce.number(),
  cache_write_tokens: z.coerce.number(),
  reasoning_tokens: z.coerce.number(),
  estimated_cost_usd: z.coerce.number(),
  first_seen: z.coerce.number().nullable(),
  last_seen: z.coerce.number().nullable(),
});

export type SessionUsageRow = z.infer<typeof SessionUsageRowSchema>;

export const KvRowSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export type KvRow = z.infer<typeof KvRowSchema>;

export const TurnTraceRowSchema = z.object({
  id: z.coerce.number(),
  session_id: z.string(),
  account_id: z.string(),
  source: z.string(),
  started_by: z.string().nullable(),
  started_at: z.coerce.number(),
  duration_ms: z.coerce.number(),
  outcome: z.string(),
  status: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  rounds: z.coerce.number(),
  history_messages: z.coerce.number(),
  input_tokens: z.coerce.number(),
  output_tokens: z.coerce.number(),
  cache_read_tokens: z.coerce.number(),
  cache_write_tokens: z.coerce.number(),
  max_loop_lag_ms: z.coerce.number(),
  version: z.string().nullable(),
  error: z.string().nullable(),
});

export type TurnTraceRow = z.infer<typeof TurnTraceRowSchema>;

export const TurnSpanRowSchema = z.object({
  turn_id: z.coerce.number(),
  seq: z.coerce.number(),
  round: z.coerce.number(),
  name: z.string(),
  start_ms: z.coerce.number(),
  duration_ms: z.coerce.number(),
  count: z.coerce.number(),
  max_ms: z.coerce.number().nullable(),
  attrs: z.string().nullable(),
});

export type TurnSpanRow = z.infer<typeof TurnSpanRowSchema>;

export const ReplyVoteRowSchema = z.object({
  platform: z.string(),
  channel: z.string(),
  message_id: z.string(),
  voter: z.string(),
  voter_name: z.string().nullable(),
  profile: z.string(),
  vote: z.coerce.number(),
  session_id: z.string().nullable(),
  row_id: z.coerce.number().nullable(),
  text: z.string().nullable(),
  voted_at: z.coerce.number(),
});

export type ReplyVoteRow = z.infer<typeof ReplyVoteRowSchema>;

export interface ChatGroupRow {
  id: string;
  name: string;
  color: string;
  goal: string;
  lead_session: string | null;
  created_at: number;
}

export interface ChatGroupMemberRow {
  chat: string;
  group_id: string;
}

export interface ChatThreadMetaRow {
  chat: string;
  task_state: string | null;
  summary: string;
  links_json: string;
  updated_at: number;
}

export interface SessionPrRow {
  session: string;
  repo: string;
  number: number;
  url: string;
  title: string;
  branch: string;
  base: string;
  state: string;
  linked_at: number;
}

export interface Database {
  // Keep the physical columns used by a retiring gateway during handover.
  sessions: SessionRow & { profile_name: Generated<string | null> };
  messages: Omit<MessageRow, "id"> & { id: Generated<number> };
  portal_cache_usage: { profile_name: string; provider: string; recorded_at: number; input_tokens: number; cache_read_tokens: number };
  session_model_usage: SessionUsageRow;
  kv: KvRow;
  owner_requests: {
    id: string; session_id: string; origin: string; requester: string; place: string; ask: string;
    created: number; expires: number | null; decision: string | null; response: string | null; answered: number | null;
    handback: string | null;
    delivery: "private" | "direct" | "compose" | "composing" | "notice" | "notifying" | "result" | "queued" | "sending" | "sent" | "blocked" | "uncertain" | null; attempt: number | null;
  };
  turn_traces: Omit<TurnTraceRow, "id" | "account_id"> & { id: Generated<number>; profile: string };
  turn_spans: TurnSpanRow;
  reply_messages: { platform: string; channel: string; message_id: string; session_id: string; row_id: number | null };
  reply_votes: ReplyVoteRow;
  platform_events: {
    id: Generated<number>; at: number; profile: string; platform: string; kind: string; channel: string;
    message_id: string | null; thread_id: string | null; user_id: string | null; user_name: string | null; text: string | null;
    detail: string | null; reason: string | null; target_id: string | null; session_id: string | null; raw: string | null;
    /** 1 when the row was rebuilt from platform history rather than logged as it happened. */
    backfilled: Generated<number>;
  };
  chat_groups: ChatGroupRow;
  chat_group_members: ChatGroupMemberRow;
  chat_thread_meta: ChatThreadMetaRow;
  session_prs: SessionPrRow;
}
