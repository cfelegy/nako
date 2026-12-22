/** Operations views: slash commands, agent errors, turn timings, provider usage, gateway log and the gateway restart panel. */
import { z } from "zod";

const text = z.string();
const flag = z.boolean();
const time = z.number();
const integer = z.int();

export const CommandItem = z.object({ name: text, description: text, skill: flag });

export const ErrorsQuery = z.object({ before: text.optional(), shell: text.optional() });
export const AgentErrorRow = z.object({
  id: integer, session: text, title: text.nullable(), source: text, at: time, tool: text.nullable(), kind: text, detail: text,
});
export const ErrorPage = z.object({ errors: AgentErrorRow.array(), before: integer.nullable() });

export const TimingsQuery = z.object({ session: text.optional(), before: text.optional() });
export const TurnTimingRow = z.object({
  id: integer, session: text, title: text.nullable(), source: text, at: time, ms: time, model: text.nullable(), rounds: integer,
  outcome: text, phases: z.record(text, time),
});
export const TimingsPage = z.object({ turns: TurnTimingRow.array(), before: time.nullable() });
export const TurnStep = z.object({
  round: integer, phase: text, start: time, ms: time, tool: text.optional(), waitingOn: text.optional(), failed: flag.optional(),
  error: text.optional(),
});
export const TurnTimeline = z.object({
  id: integer, session: text, title: text.nullable(), at: time, ms: time, model: text.nullable(), rounds: integer, outcome: text,
  error: text.nullable(), steps: TurnStep.array(),
});

export const UsageWindow = z.object({ label: text, used_percent: time, resets_at: text.nullable(), scope: text.optional() });
export const UsageCredits = z.object({ balance: time, in_use: flag });
export const UsageResetOption = z.object({ id: text, label: text, usable: flag, available: integer, expires_at: text.optional() });
export const UsageResets = z.object({ account: text, available: integer, usable: flag, options: UsageResetOption.array().optional() });
export const UsageAccount = z.object({
  label: text, windows: UsageWindow.array(), note: text.nullable(), credits: UsageCredits.optional(), resets: UsageResets.optional(),
});
export const UsageProvider = z.object({ provider: text, label: text, accounts: UsageAccount.array() });
export const UsageQuery = z.object({ provider: text.optional() });
export const UsageData = z.object({ providers: UsageProvider.array() });
export const UsageResetRequest = z.object({ provider: text, account: text.optional(), force: flag.nullish(), grant: text.optional() });
export const UsageResetResult = z.object({ message: text, providers: UsageProvider.array() });

export const GatewayLogQuery = z.object({
  platform: text.array().optional(), channel: text.array().optional(), user: text.array().optional(), kind: text.array().optional(),
  text: text.array().optional(), to: text.optional(), before: text.optional(),
});
export const GatewayLogRow = z.object({
  key: text, platform: text, channel: text, channel_name: text.nullable(), message_id: text, user_id: text.nullable(),
  user_name: text.nullable(), nako: flag, text, at: time, outcome: text.nullable(), reactions: text.array(), edited: flag,
  deleted: flag, session: text.nullable(), backfilled: flag,
}).meta({ rustDefault: true });
export const GatewayLogSource = z.object({ id: text, label: text });
export const GatewayLogPage = z.object({ rows: GatewayLogRow.array(), before: time.nullable(), sources: GatewayLogSource.array().optional() });

export const GatewayChannel = z.object({ platform: text, channel: text, name: text.nullable() });
export const GatewayPerson = z.object({ platform: text, user: text, name: text.nullable() });
export const GatewayBot = z.object({ platform: text, user: text });
export const GatewayFilters = z.object({ channels: GatewayChannel.array(), people: GatewayPerson.array(), bots: GatewayBot.array() });

export const GatewayMessageQuery = z.object({ platform: text.optional(), channel: text.optional(), message: text.optional() });
export const GatewayReplySource = z.object({ user_name: text.nullable(), text: text.nullable() });
export const GatewayMessageEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("decision"), at: time, detail: text.nullable(), reason: text.nullable() }),
  z.object({ kind: z.literal("replied"), at: time, text: text.nullable() }),
  z.object({ kind: z.literal("edited"), at: time, text: text.nullable() }),
  z.object({ kind: z.literal("deleted"), at: time }),
]);
export const GatewayReaction = z.object({ emoji: text, user: text.nullable(), removed: flag });
export const GatewayMessage = z.object({
  platform: text, channel: text, channel_name: text.nullable(), message_id: text, user_name: text.nullable(), nako: flag, text,
  at: time, backfilled: flag, session: text.nullable(), in_reply_to: GatewayReplySource.nullable(), events: GatewayMessageEvent.array(),
  reactions: GatewayReaction.array(),
});

export const GatewayContextQuery = z.object({ platform: text.optional(), channel: text.optional(), message: text.optional(), dir: text.optional() });
export const GatewayContextRow = z.object({
  message_id: text, user_name: text.nullable(), nako: flag, text, at: time, edited: flag, deleted: flag,
});
export const GatewayContextPage = z.object({ rows: GatewayContextRow.array(), older: flag, newer: flag, thread: flag });

export const RestartPhase = z.enum(["idle", "waiting", "restarting", "resuming", "done", "failed"]);
export const RestartWork = z.object({ title: text, tool: text, status: text, turn: text.optional() });
export const GatewayRestart = z.object({
  phase: RestartPhase, instance: text.optional(), started: time.optional(), error: text.optional(),
  threads: z.record(text, RestartWork), online: flag, work: RestartWork.array(),
});
export const RestartActionKind = z.enum(["start", "cancel", "pause", "pause-all"]);
export const RestartAction = z.object({ action: RestartActionKind, turn: text.optional() });

export const endpoints = {
  "GET /api/commands": { name: "list_commands", response: CommandItem.array() },
  "GET /api/errors": { name: "list_errors", query: ErrorsQuery, response: ErrorPage },
  "GET /api/timings": { name: "list_timings", query: TimingsQuery, response: TimingsPage },
  "GET /api/timings/{turn}": { name: "get_turn_timeline", response: TurnTimeline },
  "GET /api/usage": { name: "get_usage", query: UsageQuery, response: UsageData },
  "POST /api/usage/reset": { name: "reset_usage", body: UsageResetRequest, response: UsageResetResult },
  "GET /api/gateway/log": { name: "get_gateway_log", query: GatewayLogQuery, response: GatewayLogPage },
  "GET /api/gateway/filters": { name: "get_gateway_filters", response: GatewayFilters },
  "GET /api/gateway/message": { name: "get_gateway_message", query: GatewayMessageQuery, response: GatewayMessage },
  "GET /api/gateway/context": { name: "get_gateway_context", query: GatewayContextQuery, response: GatewayContextPage },
  "GET /api/gateway/restart": { name: "get_gateway_restart", response: GatewayRestart },
  "POST /api/gateway/restart": { name: "update_gateway_restart", body: RestartAction, response: GatewayRestart },
} as const;
