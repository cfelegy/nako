import { z } from "zod";
import { isOwnerChat } from "./delegation/policy.ts";
import type { SessionRow } from "../../../agent/src/db/schemas.ts";
import type { MessageSender, SessionStore } from "../../../agent/src/db/sessions.ts";

/**
 * Who a thread works for: the chat a request came from and the rules whoever started the thread set.
 * Kept beside the thread, not in its transcript, so a handoff note can't drop or rewrite it.
 */
export const TaskOriginSchema = z.object({
  /** Where questions, blockers and results go, e.g. `slack:C123:1700000000.000001`. */
  replyTo: z.string().min(1),
  /** Standing rules from the person who asked, word for word (approvals, review holds, where to ask). */
  rules: z.string().optional(),
});
export type TaskOrigin = z.infer<typeof TaskOriginSchema>;

export const TASK_ORIGIN_KEY = (sessionId: string) => `task_origin:${sessionId}`;

// Old records identify only a reply address. They cannot prove who started the work.
const OwnerTask = TaskOriginSchema.extend({ requester: z.literal("owner") });
const LegacySlackTask = TaskOriginSchema.strict().extend({ replyTo: z.string().regex(/^slack:[CDG][A-Z0-9]+(?::\d+(?:\.\d+)?)?$/) });

function parseOrigin(raw: string): unknown {
  try { return JSON.parse(raw); }
  catch { throw new Error("Unverified thread origin"); }
}

/** Only fresh owner input can discuss old Slack work. This never authorizes a worker or a relay. */
export async function privateSlackReply(store: SessionStore, row: SessionRow, requester: string | null | undefined, sender?: MessageSender) {
  if (requester !== "owner" || sender?.type !== "user" || sender.id !== "owner" || row.source !== "portal" ||
      row.account_id !== "default" || (row.user_id !== null && row.user_id !== "owner") || row.ended_at !== null || row.hidden) return false;
  const raw = await store.getKv(TASK_ORIGIN_KEY(row.id));
  return raw !== null && LegacySlackTask.safeParse(parseOrigin(raw)).success;
}

export async function readTaskOrigin(store: SessionStore, sessionId: string): Promise<TaskOrigin | null> {
  const raw = await store.getKv(TASK_ORIGIN_KEY(sessionId));
  if (raw === null) return null;
  const result = OwnerTask.safeParse(parseOrigin(raw));
  if (!result.success) throw new Error("Unverified thread origin");
  const { replyTo, rules } = result.data;
  return { replyTo, rules };
}

export async function writeTaskOrigin(store: SessionStore, sessionId: string, origin: TaskOrigin): Promise<void> {
  await store.setKv(TASK_ORIGIN_KEY(sessionId), JSON.stringify({ ...origin, requester: "owner" }));
}

/** Follow handoffs and the thread that started the work, not every thread that reported back. */
export async function assertTrustedOrigin(store: SessionStore, sessionId: string, purpose: "work" | "review-notice" = "work"): Promise<void> {
  if (await store.getKv("portal:role:default") !== null) throw new Error("Not an owner account");
  const pending = new Set([sessionId]);
  for (const id of pending) {
    const row = await store.getSession(id);
    if (!row || row.account_id !== "default") throw new Error("Unknown thread");
    if (row.source === "portal" || row.source === "cli" || row.source === "cron") {
      if (row.user_id !== null && row.user_id !== "owner") throw new Error("Not an owner thread");
    } else if (!await isOwnerChat(store, row)) throw new Error("Not an owner chat");
    await readTaskOrigin(store, id);
    if (row.parent_session_id) pending.add(row.parent_session_id);
    else {
      // New relays are checked at ingress. An old reply isn't the origin of this chat.
      const first = await store.db.selectFrom("messages").select(["sender_type", "sender_id"])
        .where("session_id", "=", id).where("role", "=", "user").orderBy("id").limit(1).executeTakeFirst();
      if (first?.sender_type === "thread") {
        if (!first.sender_id) throw new Error("Unknown thread");
        pending.add(first.sender_id);
      }
    }
    await checkSenders(store, id, row.user_id ?? "owner", purpose === "review-notice");
  }
}

async function checkSenders(store: SessionStore, id: string, user: string, reviewNotice: boolean) {
  // Old automatic reviews could be started or steered by strangers. Reject the
  // legacy watcher's sender and the module's exact delivery suffix, never grant by text.
  const messages = await store.db.selectFrom("messages").select(["sender_type", "sender_id"])
    .select(eb => eb.case().when("sender_type", "=", "thread").then(null).else(eb.ref("content")).end().as("text"))
    .where("session_id", "=", id).where("role", "=", "user")
    .where(eb => eb.or([
      eb.and([eb("sender_type", "=", "user"), eb("sender_id", "!=", user)]),
      eb.and([eb("sender_type", "=", "process"), eb("sender_id", "=", "review-followups")]),
      eb("content", "like", "%\n\n(review:________________________)"),
    ])).execute();
  for (const { sender_type: type, sender_id: sender, text } of messages) {
    if (type === "user" && sender !== null && sender !== user) throw new Error("Unverified thread origin");
    // A passive review update can land in an old review without authorizing a turn there.
    if (reviewNotice) continue;
    if ((type === "process" && sender === "review-followups") || /\n\n\(review:[0-9a-f]{24}\)$/.test(text ?? "")) throw new Error("Unverified thread origin");
  }
}

/** The record as the thread reads it. */
export function describeTaskOrigin(origin: TaskOrigin): string {
  return [
    `This thread works for the request in ${origin.replyTo}. Questions, blockers and results for the requester go there with send_message; this chat is private.`,
    origin.rules ? `Standing rules from the requester, kept outside any handoff note:\n${origin.rules}` : "",
  ].filter(Boolean).join("\n");
}

/** Asked once when a turn ends without posting to the request's chat. Not shown in the Portal. */
export function deliveryCheck(origin: TaskOrigin): string {
  return `[${describeTaskOrigin(origin)}\nThis turn posted nothing to ${origin.replyTo}. If the requester should hear something now (a question or decision you need, a blocker, or a finished result), post it there once with send_message, written for them, with no private reasoning or transcript. If nothing is owed yet, reply NO_REPLY.]`;
}

const normalize = (target: string) => target.trim();

/** True when a tool call that succeeded posted to `target`, directly or through tool_call. */
export function postedTo(name: string, args: unknown, result: unknown, target: string): boolean {
  if (name === "tool_call") {
    const calls = (args as { calls?: Array<{ name?: string; arguments?: unknown }> } | null)?.calls ?? [];
    const results = (result as { results?: unknown[] } | null)?.results ?? [];
    return calls.some((call, i) => postedTo(call.name ?? "", call.arguments, results[i], target));
  }
  if (name !== "send_message") return false;
  const sent = (args as { target?: unknown } | null)?.target;
  return typeof sent === "string" && normalize(sent) === normalize(target);
}
