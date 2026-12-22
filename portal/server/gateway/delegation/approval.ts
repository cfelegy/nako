import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { TurnRequest } from "../runtime.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { type Origin, privateContent, readOrigin, snapshot } from "./request-source.ts";
import type { Delegation } from "./types.ts";

// Exact action proposals use identifiers, not free-form instructions. Help requests have a separate schema.
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
const repo = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/).toLowerCase();
const sha = z.string().regex(/^[a-fA-F0-9]{40}$/).toLowerCase();
const actionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("merge"), repo, pr: z.int().positive(), base: identifier, sha }),
  z.strictObject({ kind: z.literal("deploy"), repo, sha, target: identifier }),
  z.strictObject({ kind: z.literal("production"), target: identifier, field: identifier, from: identifier, to: identifier }),
  z.strictObject({
    kind: z.literal("spend"), payee: identifier, reference: identifier, currency: z.string().regex(/^[A-Z]{3}$/),
    amount: z.string().regex(/^(?:0|[1-9][0-9]{0,11})\.[0-9]{2}$/).refine(value => value !== "0.00"),
  }),
]);
const receiptSchema = z.object({ id: z.uuid(), expires: z.iso.datetime(), posted: z.boolean() });
const unconfirmed = () => ({ error: "Owner notification unconfirmed. Do not repeat or proceed." });

const day = 86_400_000;
const helpSchema = z.strictObject({
  kind: z.enum(["review_slack_request", "review_portal_request", "review_discord_request"]), session: identifier, message: z.int().positive(),
});
const legacy = receiptSchema.extend({ requester: z.string(), action: helpSchema });
type Action = z.infer<typeof actionSchema> | z.infer<typeof helpSchema>;

function receiptKey(requester: string, action: Action) {
  return "approval:" + createHash("sha256").update(JSON.stringify([requester, action])).digest("hex");
}

function proposal(a: Action) {
  switch (a.kind) {
    case "merge": return `Merge ${a.repo}#${a.pr} into ${a.base}\nCommit: ${a.sha}`;
    case "deploy": return `Deploy ${a.repo} to ${a.target}\nCommit: ${a.sha}`;
    case "production": return `Change ${a.target} in production\n${a.field}: ${a.from} → ${a.to}`;
    case "spend": return `Pay ${a.payee} ${a.currency} ${a.amount}\nReference: ${a.reference}`;
    default: return null;
  }
}

// Old exact proposals have no origin. Only an intact help receipt names a specific human message.
export async function importHelp(store: SessionStore) {
  for (const { key, value } of await store.kvWithPrefix("approval:")) {
    let raw: unknown;
    try { raw = JSON.parse(value); } catch { continue; }
    const parsed = legacy.safeParse(raw);
    if (!parsed.success) continue;
    const { requester, action, id, expires } = parsed.data;
    if (key !== receiptKey(requester, action)) continue;
    if (await store.db.selectFrom("owner_requests").select("id").where("id", "=", id).executeTakeFirst()) continue;
    const session = await store.getSession(action.session);
    if (!session || action.kind !== `review_${session.source}_request`) continue;
    const row = await snapshot(store, session, requester, action.message, null);
    if (!row) continue;
    await store.db.insertInto("owner_requests").values({ ...row, id, created: Date.parse(expires) / 1000 - day / 1000 })
      .onConflict(oc => oc.column("id").doNothing()).execute();
  }
}

const offerSchema = z.object({
  ask: z.string(), origin: z.string(), inputs: z.string().optional(),
});
type Offer = z.infer<typeof offerSchema> & { message: number };

function files(request: TurnRequest) {
  if (request.inputs?.length) return JSON.stringify(request.inputs.map(file => ({
    name: file.filename, data: Buffer.from(file.data).toString("base64"),
  })));
}

function offerKey(ctx: Delegation, request: TurnRequest, row: TurnRequest["history"][number]) {
  const { session, platformMessage } = request;
  const scope = [ctx.requester, session.id, session.chat_id, session.account_id, session.source, row.id,
    platformMessage?.bot, platformMessage?.workspace];
  return `help-offer:${Math.floor(row.timestamp * 1000) + day}:` + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

// Slack DMs can share a session across threads. An offer posted at the top level can start its own thread.
async function sameSlackThread(store: SessionStore, session: string, origin: Origin, thread: string | null) {
  if (origin.thread === thread) return true;
  const source = origin.external?.id;
  if (!source || (origin.thread && origin.thread !== source)) return false;
  if (thread === source || !thread) return true;
  const posted = await store.db.selectFrom("platform_events").select("id").where("platform", "=", "slack")
    .where("channel", "=", origin.chat.split(":")[0]).where("session_id", "=", session)
    .where("kind", "=", "decision").where("detail", "=", "replied").where("target_id", "=", source)
    .where("message_id", "=", thread).where("thread_id", "is", null).executeTakeFirst();
  return !!posted;
}

// Only keep the offered message for the sender's next reply. No chat text selects a message or file.
export async function takeHelpOffer(ctx: Delegation, request: TurnRequest) {
  if (!request.freshHuman) return;
  const prior = request.history.slice(0, -1).findLast(row => row.role === "user" && row.sender_type === "user");
  if (!prior || prior.sender_id !== request.requesterId || prior.session_id !== ctx.sessionId || prior.timestamp * 1000 + day <= Date.now()) return;
  const { store } = ctx.runtime;
  const saved = await store.db.deleteFrom("kv").where("key", "=", offerKey(ctx, request, prior)).returning("value").executeTakeFirst();
  if (!saved) return;
  const offer = offerSchema.parse(JSON.parse(saved.value));
  const origin = readOrigin(offer.origin);
  if (origin.message !== prior.id || origin.user !== request.requesterId) return;
  if (origin.source === "slack" && !await sameSlackThread(store, ctx.sessionId, origin, request.replyThread ?? null)) return;
  if (origin.source === "portal" && (origin.profile !== await store.getKv(`portal:work-scope:${ctx.sessionId}`) ||
      origin.generation !== await store.getKv(`portal:credential-generation:${origin.account}`))) return;
  return { ...offer, message: prior.id };
}

function currentMessage(ctx: Delegation, request: TurnRequest) {
  const last = request.history.at(-1);
  if (last?.role === "user" && last.sender_type === "user" && last.sender_id === request.requesterId &&
      last.session_id === ctx.sessionId && request.session.id === ctx.sessionId && request.session.user_id === request.requesterId) return last;
}

async function prepareHelp(ctx: Delegation, request: TurnRequest, message: number) {
  await ctx.check();
  const current = currentMessage(ctx, request);
  if (!request.freshHuman || current?.id !== message) return { error: "No current request. Nothing sent." };
  const { store } = ctx.runtime;
  const row = await snapshot(store, request.session, ctx.requester, message, null, request, { currentOnly: true });
  if (!row) return { error: "Request unavailable. Nothing sent." };
  const offer = { ask: row.ask, origin: row.origin, inputs: files(request) };
  await store.setKv(offerKey(ctx, request, current), JSON.stringify(offer));
  return { status: "prepared", next: "Nothing sent. Ask whether to send this request and any uploads to the owner, then wait." };
}

async function requestApproval(ctx: Delegation, request: TurnRequest, action: Action, { context, offer, question }: { context?: string; offer?: Offer; question?: string } = {}) {
  await ctx.check();
  const { requester, runtime: { store } } = ctx;
  const last = currentMessage(ctx, request);
  if (!last || ("message" in action && last.id !== action.message)) return unconfirmed();
  if (offer && "message" in action) action = { ...action, message: offer.message };
  const ask = proposal(action);
  const key = receiptKey(requester, action);
  const previous = await store.getKv(key);
  if (previous !== null) {
    const { expires, posted } = receiptSchema.parse(JSON.parse(previous));
    if (!ask || Date.parse(expires) > Date.now()) return !posted ? unconfirmed() :
      ask ? { status: "requested", expires } : { status: "requested" };
  }
  const row = await snapshot(store, request.session, requester, last.id, ask, request, { context, currentOnly: ctx.teamWorkspace });
  if (!row) return unconfirmed();
  if (offer) {
    row.origin = offer.origin;
    row.ask = offer.ask;
  }
  if (question) row.origin = JSON.stringify({ ...readOrigin(row.origin), nakoAsk: question });
  await (ctx.checkWrite ?? ctx.check)();
  const id = randomUUID();
  const created = Date.now();
  const expires = new Date(created + day).toISOString();
  const value = JSON.stringify({ id, expires, requester, action, posted: true });
  return store.db.transaction().execute(async db => {
    const claim = await db.insertInto("kv").values({ key, value })
      .onConflict(oc => previous === null ? oc.column("key").doNothing()
        : oc.column("key").doUpdateSet({ value }).where("kv.value", "=", previous))
      .returning("key").executeTakeFirst();
    if (!claim) return unconfirmed();
    const inputs = !ask && ctx.teamWorkspace && (offer ? offer.inputs : files(request));
    if (inputs) {
      await db.insertInto("kv").values({ key: `request-inputs:${id}`, value: inputs }).execute();
    }
    await db.insertInto("owner_requests").values({ ...row, id, created: created / 1000, expires: ask ? (created + day) / 1000 : null }).execute();
    return ask ? { status: "requested", expires } : { status: "requested" };
  });
}

const requesterPattern = /^(?:portal:[A-Za-z0-9_-]{1,128} via )?(?:portal|slack|discord):[A-Za-z0-9_-]{1,128}$/;

export async function draftHelp(ctx: Delegation, request: TurnRequest, message: number, context: string) {
  if (!requesterPattern.test(ctx.requester) || !identifier.safeParse(ctx.sessionId).success) return "i couldn’t verify the request.";
  const result = await requestApproval(ctx, request, { kind: "review_slack_request", session: ctx.sessionId, message }, {
    context, question: "Can I prepare a draft PR for this change and share the link in this Slack thread?",
  }).catch(unconfirmed);
  return "status" in result ? "sent the request to the owner’s inbox with a link to this thread." : "i couldn’t confirm the owner got the request.";
}

export function approvalTools(ctx: Delegation, request: TurnRequest, message?: number, offer?: Offer): RegisteredTool[] {
  const { requester } = ctx;
  const { source } = request.session;
  if (!requesterPattern.test(requester)) return [];
  const tools = [defineTool({
    name: "request_owner_approval",
    description: "Only after the sender consents to sending this exact merge, deploy, production change or payment for manual review. Submit once, text only. Never approves or executes. Not for authorized work or normal review queues. Use IDs, not secrets. For spend, use a positive decimal string with two places and an order reference.",
    parameters: z.strictObject({ action: actionSchema }),
    execute: async ({ action }, caller) => {
      if (request.continuation || !ctx.sessionId || caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      return requestApproval(ctx, request, action).catch(unconfirmed);
    },
  })];
  const canHelp = Boolean(message) && !request.continuation;
  if (!identifier.safeParse(ctx.sessionId).success || (!canHelp && !ctx.teamWorkspace)) return tools;
  if (ctx.teamWorkspace) tools.push(defineTool({
    name: "prepare_owner_help",
    description: "Before offering owner help for a permission block, privately save this message and its uploads for the next reply. Sends nothing. Not for exact action proposals, missing information or tool errors.",
    parameters: z.strictObject({}),
    execute: async (_, caller) => {
      if (caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      if (!canHelp || !message) return { error: "No current request. Nothing sent." };
      return prepareHelp(ctx, request, message);
    },
  }));
  tools.push(defineTool({
    name: "request_owner_help",
    description: "Only after the sender agrees to involve the owner, send one permission-blocked request. No access or approval is granted. Use request_owner_approval for exact merges, deploys, production changes or spend instead.",
    parameters: z.strictObject({
      offered: z.boolean().describe("True for acceptance of a prepared help offer. False for a new complete request the sender explicitly asks to send."),
      question: z.string().trim().min(1).max(350).describe("Ask the owner one short ‘Can I …?’ question in your own words. State the specific action, what you need to access, and what you would share with whom and where. Use only the agreed request. No secrets or unrelated chat details."),
    }),
    execute: async ({ offered, question }, caller) => {
      if (caller.sessionId !== ctx.sessionId) return { error: "Session mismatch" };
      if (!canHelp || !message) return unconfirmed();
      if (offered && !offer) return { error: "No matching help offer. Ask the sender to restate the request with any relevant uploads. Do not forward the reply." };
      if (privateContent.test(question) || /[\p{Cc}\p{Cf}]/u.test(question) || ctx.runtime.vault().redact(question) !== question ||
          await new ChatBindings(ctx.runtime.store).containsCode(question)) return { error: "Use one plain question without secrets or private markers. Nothing sent." };
      const kind = source === "portal" ? "review_portal_request" : source === "discord" ? "review_discord_request" : "review_slack_request";
      return requestApproval(ctx, request, { kind, session: ctx.sessionId, message }, { question, offer: offered ? offer : undefined }).catch(unconfirmed);
    },
  }));
  return tools;
}
