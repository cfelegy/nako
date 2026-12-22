/** Public JSON shared with Rune. Export named schemas for reusable types, not internal RPC data. */
import { z } from "zod";

const text = z.string();
const id = text.min(1);
const flag = z.boolean();
const time = z.number();
const integer = z.int();

export const ApiError = z.object({ error: text, origin: text.optional() });
export const PortalRole = z.enum(["owner", "admin", "user"]);
export const Me = z.object({
  signed_in: flag, has_passkeys: flag, connected: flag, origin: text.optional(),
  name: text.optional(), environments: flag.optional(), machine_load: flag.optional(),
  account_id: text.optional(), role: PortalRole.optional(),
  attachments: flag.optional(),
});
export const RetiringThread = z.object({ id, title: text, platform: text, tools: text.array() });
export const RetiringSlot = z.object({ instance: id, version: text, threads: RetiringThread.array() });
export const AgentBuild = z.object({ version: text, build: text, queued: text.optional(), retiring: RetiringSlot.array().optional() });

export const ChatStatus = z.enum(["working", "needs you", "done", "failed"]);
export const GroupStatus = z.enum(["needs_you", "working", "waiting", "idle", "done"]);
export const ChatGroup = z.object({ id, name: text, color: text, goal: text.optional(), lead_session: id.nullish() });
export const ArchivedSession = z.object({ id, title: text, started_at: time });
export const SnoozedSession = ArchivedSession.extend({ snoozed_until: time });
export const SessionRow = ArchivedSession.extend({
  preview: text, message_count: integer, source: text, notifications: flag, pinned: flag, unread: flag,
  status: ChatStatus.nullable(), finished: flag, group: ChatGroup.nullable(), group_status: GroupStatus.optional(),
  temporary: flag.optional(),
});

export const Sender = z.object({ session: id, title: text });
export const Origin = z.object({ type: text, id: text.nullable() });
export const HistoryMessage = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"), row_id: integer.optional(), text, timestamp: time.optional(), images: text.array().optional(),
    steered: flag.optional(), sender: Sender.optional(), origin: Origin.optional(),
  }),
  z.object({
    role: z.literal("assistant"), row_id: integer.optional(), text, timestamp: time.optional(),
    reasoning: text.optional(), label: text.optional(), post: flag.optional(), ended: flag.optional(),
  }),
  z.object({ role: z.literal("tool"), row_id: integer.optional(), name: text, context: text.optional(), tool_call_id: text.optional() }),
]);

export const ApprovalParams = z.object({ description: text.optional(), command: text.optional(), choices: text.array() });
export const SecretParams = z.object({ name: id, note: text, replace: flag });
export const ClarifyQuestion = z.object({ qid: id, question: text, choices: text.array().optional() });
export const ClarifyParams = z.object({ questions: ClarifyQuestion.array() });
export const PortalRequest = z.discriminatedUnion("method", [
  z.object({ method: z.literal("approval"), id, answerable: flag, params: ApprovalParams }),
  z.object({ method: z.literal("secret"), id, answerable: flag, params: SecretParams }),
  z.object({ method: z.literal("clarify"), id, answerable: flag, params: ClarifyParams }),
]);
export const PullLink = z.object({ key: text, url: text });
export const QueuedMessage = z.object({ id, text, timestamp: time, images: text.array().optional() });
export const LiveMessage = z.object({ id: text, text, after: z.uint32().optional() });
export const ToolState = z.enum(["running", "done", "failed"]);
export const LiveTool = z.object({ id: text, name: text, context: text, state: ToolState });
export const Live = z.object({ messages: LiveMessage.array(), tools: LiveTool.array() });
export const OpenSession = z.object({
  session: id, source: text.optional(), title: text, messages: HistoryMessage.array(), running: flag, status: ChatStatus.nullable(),
  start: integer, cursor: integer.optional(), next: integer.optional(), refreshFrom: integer.optional(), moved_to: id.optional(),
  requests: PortalRequest.array(), live: Live.optional(), queued: QueuedMessage.array().optional(), gateway: flag,
  last_active: time.nullable(), prs: PullLink.array().optional(), chat_titles: z.record(text, text).optional(),
});

export const PinSession = z.object({ pinned: flag });
export const ArchiveSession = z.object({ archived: flag });
export const SnoozeSession = z.object({ until: time.nullable() });
export const RenameSession = z.object({ title: text });
export const Acknowledged = z.object({ ok: z.literal(true) });
export const Delivery = z.discriminatedUnion("status", [
  z.object({ status: z.literal("queued"), id, timestamp: time }),
  z.object({ status: z.literal("started"), id: text, row_id: integer.optional(), timestamp: time.optional() }),
  z.object({ status: z.literal("stopped") }),
  z.object({ status: z.literal("sent") }),
]);

export const CreatedDelivery = z.discriminatedUnion("status", [
  Delivery.options[0].extend({ session: id }), Delivery.options[1].extend({ session: id }),
  Delivery.options[2].extend({ session: id }), Delivery.options[3].extend({ session: id }),
]);
export const CreatedConfirmation = z.object({ session: id, confirmation: id, message: text });
export const CreatedSession = z.union([CreatedDelivery, CreatedConfirmation]);

export const Watch = z.object({ watch: id.nullable(), looking: flag });
export const Mood = z.enum(["needs-you", "working", "idle"]);
export const Completion = z.enum(["complete", "error"]);
export const Started = z.object({});
export const Completed = z.object({ status: Completion });
export const Steered = z.object({ id, row_id: integer.optional() });
export const Synced = z.object({ running: z.literal(true), live: Live, queued: QueuedMessage.array() });
export const TitleChanged = z.object({ title: text });
export const EventError = z.object({ message: text });

function event<const T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z.object({ kind: z.literal("event"), session: id, type: z.literal(type), payload });
}
export const SessionEvent = z.discriminatedUnion("type", [
  event("message.start", Started), event("message.complete", Completed), event("message.queued", QueuedMessage),
  event("message.steered", Steered), event("gateway.message", LiveMessage), event("tool", LiveTool),
  event("turn.synced", Synced), event("session.title", TitleChanged), event("error", EventError),
]);
export const Frame = z.discriminatedUnion("kind", [
  SessionEvent,
  z.object({ kind: z.literal("status"), session: id, status: ChatStatus.nullable(), unread: flag }),
  z.object({ kind: z.literal("sticker"), mood: Mood, working: integer, finished: integer }),
  z.object({ kind: z.literal("alert"), title: text, body: text, session: id }),
  z.object({ kind: z.literal("request"), session: id, request: PortalRequest }),
  z.object({ kind: z.literal("request.closed"), session: id, id }),
  z.object({ kind: z.literal("sessions.changed") }),
  z.object({ kind: z.literal("secrets.changed") }),
  z.object({ kind: z.literal("providers.changed") }),
  z.object({ kind: z.literal("mcp.changed") }),
  z.object({ kind: z.literal("prs.changed") }),
  z.object({ kind: z.literal("model.changed"), session: id }),
  z.object({ kind: z.literal("session.moved"), from: id, to: id }),
  z.object({ kind: z.literal("hub.connected"), hermes: AgentBuild.nullable() }),
  z.object({ kind: z.literal("hub.disconnected") }),
  z.object({ kind: z.literal("status.synced") }),
  z.object({ kind: z.literal("agent.build"), hermes: AgentBuild }),
  z.object({ kind: z.literal("location.request") }),
]);
