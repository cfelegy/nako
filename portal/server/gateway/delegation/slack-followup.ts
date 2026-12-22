import { createHash } from "node:crypto";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import type { TurnRequest } from "../runtime.ts";
import { privateContent } from "./request-source.ts";
import type { DraftRequest } from "./slack-draft.ts";
import type { Delegation } from "./types.ts";

export const ownerOffer = /(?:^|[.!\n]\s*)(?:(?:do you )?want|would you like) me to ask the owner(?: for help)?\?$/i;
export const acceptsOffer = /^(?:please|yes(?:,? please)?|yep|sure|please do|go ahead)[.!]*$/i;
const retry = /^(?:please|(?:(?:can|could|would) you )?(?:please )?(?:retry|try again|get on it)(?:,? please)?)[.!?]*$/i;

export function draftStamp(target: string, question: boolean) {
  return { draft: createHash("sha256").update(target).digest("hex"), question };
}

function draftAttempt(request: TurnRequest, raw: string | null, start: number, end: number) {
  // Before draft metadata was recorded, require a real tool result during that exchange.
  if (raw === null) return request.history.some(m => m.role === "tool" && m.tool_name === "request_code_change" &&
    m.timestamp >= start && m.timestamp <= end);
  const { target } = request.slackEvent!.draft!;
  if (raw === JSON.stringify(draftStamp(target, true))) return true;
  if (raw === JSON.stringify(draftStamp(target, false))) return false;
}

// Match consecutive messages from this requester to actual deliveries, not to quoted Slack history.
async function deliveries(ctx: Delegation, request: TurnRequest) {
  const { draft, ts } = request.slackEvent!;
  const thread = request.replyThread!;
  const base = ctx.runtime.store.db.selectFrom("platform_events").where("profile", "=", "default").where("platform", "=", "slack")
    .where("channel", "=", draft!.channel).where("backfilled", "=", 0);
  const recent = base.where("at", ">", Date.now() / 1000 - 3600);
  const replies = await recent.select(["message_id", "target_id", "raw"]).where("kind", "=", "decision").where("detail", "=", "replied")
    .where("session_id", "=", ctx.sessionId).where("thread_id", "=", thread).orderBy("id", "desc").limit(6).execute();
  if (!replies.length) return;
  const turns = await recent.select("message_id").where("kind", "=", "message").where("user_id", "=", request.requesterId!)
    .where(eb => eb.or([eb("thread_id", "=", thread), eb("message_id", "=", thread)]))
    .orderBy("id", "desc").limit(replies.length + 1).execute();
  const ids = replies.flatMap(row => [row.message_id, row.target_id]).filter((id): id is string => !!id);
  const messages = await base.select(["id", "message_id", "kind", "text", "user_id", "thread_id", "at"]).where("message_id", "in", [...ids, ts])
    .where("kind", "in", ["message", "sent", "edited", "deleted"]).orderBy("id").execute();
  return { replies, turns, latest: new Map(messages.map(m => [m.message_id, m])) };
}

function clarification(attempted: boolean, text: string) {
  return attempted && /[?？]$/.test(text) && !ownerOffer.test(text);
}

type Deliveries = NonNullable<Awaited<ReturnType<typeof deliveries>>>;

function exchange(request: TurnRequest, log: Deliveries, index: number, beforeId: string) {
  const { latest, turns, replies } = log;
  const { bot } = request.slackEvent!;
  const row = replies[index];
  const human = latest.get(row.target_id), reply = latest.get(row.message_id), before = latest.get(beforeId);
  if (human?.kind !== "message" || reply?.kind !== "sent" || before?.kind !== "message" || !human.text || !reply.text) return;
  if (human.user_id !== request.requesterId || turns[index + 1]?.message_id !== human.message_id || reply.user_id !== bot || reply.thread_id !== request.replyThread) return;
  if (!(Number(human.id) < Number(reply.id) && Number(reply.id) < Number(before.id) && Number(human.message_id) < Number(beforeId))) return;
  const attempted = draftAttempt(request, row.raw, Number(human.at), Number(reply.at));
  if (attempted === undefined) return;
  const tag = `<@${bot}>`;
  return { human: human.text.replaceAll(tag, "").trim(), reply: reply.text.trim(), attempted, tagged: human.text.includes(tag) };
}

function exchanges(request: TurnRequest, log: Deliveries) {
  const pairs = [];
  let before = request.slackEvent!.ts;
  for (const [index, row] of log.replies.entries()) {
    const pair = exchange(request, log, index, before);
    if (!pair || (index && !clarification(pair.attempted, pair.reply))) break;
    pairs.unshift(pair);
    if (pair.attempted && pair.tagged) break;
    before = row.target_id!;
  }
  return pairs;
}

async function unsafe(ctx: Delegation, context: string[]) {
  const vault = ctx.runtime.vault();
  return context.join("").length > 20000 || context.some(line => privateContent.test(line) || /!link\b/i.test(line) || vault.redact(line) !== line) ||
    await new ChatBindings(ctx.runtime.store).containsCode(context);
}

const unavailable = { reply: "i couldn’t verify the earlier exchange. what would you like me to do?" };
type Followup = { reply?: string; help?: string; retry?: DraftRequest["retry"] };

export async function draftFollowup(ctx: Delegation, request: TurnRequest): Promise<Followup | undefined> {
  const current = request.platformMessage?.text;
  if (!current || !request.replyThread || !(acceptsOffer.test(current) || retry.test(current))) return;
  const draft = request.slackEvent!.draft!;
  const log = await deliveries(ctx, request);
  const pending = draft.clarification?.at(-1)?.question.trim() ?? "";
  if (!log) return ownerOffer.test(pending) ? unavailable : undefined;
  if (log.turns[0]?.message_id !== request.slackEvent!.ts || log.replies[0].target_id === request.slackEvent!.ts) return unavailable;
  const pairs = exchanges(request, log);
  if (!pairs.length) return unavailable;
  return resolveFollowup(ctx, request, current, pairs);
}

async function resolveFollowup(ctx: Delegation, request: TurnRequest, current: string, pairs: ReturnType<typeof exchanges>) {
  const draft = request.slackEvent!.draft!;
  const first = pairs[0], last = pairs.at(-1)!;
  const escalate = acceptsOffer.test(current) && ownerOffer.test(last.reply);
  if (!first.attempted || !first.tagged || !/[?？]$/.test(first.reply)) return escalate ? unavailable : undefined;
  const context = [draft.root ?? "", ...pairs.flatMap(p => [p.human, p.reply]), current];
  if (await unsafe(ctx, context)) return unavailable;
  if (escalate) {
    const lines = pairs.flatMap(p => [`Requester: ${p.human}`, `Assistant: ${p.reply}`]);
    if (draft.root) lines.unshift(`Feedback: ${draft.root}`);
    return { help: lines.join("\n\n") };
  }
  const retryOffer = /\b(?:retry|try again)\?$/i.test(last.reply) && acceptsOffer.test(current);
  if (!draft.clarification && pairs.length > 1 && (retryOffer || retry.test(current))) {
    return { retry: pairs.slice(0, -1).map((p, i) => ({ human: p.human, question: p.reply, answer: pairs[i + 1].human })) };
  }
}
