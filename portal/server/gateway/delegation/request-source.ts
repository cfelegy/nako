import { z } from "zod";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { googleHistory } from "../../../../agent/src/db/work.ts";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { teamDiscordToken, workspaceEnabled } from "./people.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { channelNameKey } from "../../../../agent/src/db/gateway-view.ts";
import type { SessionRow } from "../../../../agent/src/db/schemas.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import type { TurnRequest } from "../runtime.ts";

const timestamp = /^\d{1,12}(?:\.\d{1,6})?$/;
const snowflake = /^\d{1,20}$/;
const scope = /^([DCG][A-Z0-9]+)(?::(\d{1,12}(?:\.\d{1,6})?))?:(guest|[a-f0-9]{32})(?::p[a-f0-9]{32})?:(dm|team):([UW][A-Z0-9]+)$/;
const discord = /^(\d{1,20}):([a-f0-9]{32}):(dm|team):(\d{1,20})$/;
export const originSchema = z.object({
  source: z.enum(["portal", "slack", "discord"]), chat: z.string(), user: z.string(), account: z.string(),
  channelType: z.string().optional(), profile: z.string().nullable().optional(),
  contextIds: z.array(z.int()).max(6).optional(),
  nakoAsk: z.string().optional(),
  currentOnly: z.literal(true).optional(), noticeId: z.uuid().optional(),
  generation: z.string().nullable(), message: z.int(), thread: z.string().nullable(),
  external: z.object({ id: z.string(), workspace: z.string().nullable(), bot: z.string().nullable(), linkedTurn: z.uuid().optional() }).nullable(),
});
export type Origin = z.infer<typeof originSchema>;
export const readOrigin = (raw: string) => originSchema.parse(JSON.parse(raw));
export const privateContent = /SECRET:|MEDIA:|\[attached:|\[Image attached at:/i;
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, c => c === "\n" ? c : " ").trim();
const label = (value?: string | null) => clean(value ?? "").replace(/\s+/g, " ").slice(0, 80);

export function conversationLink({ source, chat, external, thread }: Origin) {
  const channel = chat.split(":")[0];
  if (source === "slack" && scope.test(chat)) {
    const ts = external?.id ?? thread;
    if (!ts || !timestamp.test(ts)) return null;
    const [seconds, fraction = ""] = ts.split(".");
    return `https://slack.com/archives/${channel}/p${seconds}${fraction.padEnd(6, "0")}`;
  }
  if (source === "discord" && discord.test(chat) && external && snowflake.test(external.id) &&
      (external.workspace === null || snowflake.test(external.workspace))) {
    return `https://discord.com/channels/${external.workspace ?? "@me"}/${channel}/${external.id}`;
  }
  return null;
}

function spoken(store: SessionStore, session: SessionRow, message: number) {
  return store.db.selectFrom("messages").select(["id", "content", "role", "timestamp"])
    .where("session_id", "=", session.id).where("id", "<=", message).where("tool_calls", "is", null)
    .where(eb => eb.or([eb("display_kind", "is", null), eb("display_kind", "in", ["", "steer"])]))
    .where(eb => eb.or([eb("finish_reason", "is", null), eb("finish_reason", "not in", ["error", "failure", "tool_calls"])]))
    .where(eb => eb.or([eb("role", "=", "assistant"), eb.and([eb("role", "=", "user"), eb("sender_type", "=", "user"), eb("sender_id", "=", session.user_id!)])]))
    .orderBy("id", "desc");
}

function body(source: string, content: string | null) {
  let text = content ?? "";
  if (source === "portal") text = text.replace(/^\[uploaded: \/inputs\/[^\n]+\]$/gm, "");
  if (source !== "portal") {
    text = text.replace(/^\[(?:Slack|Discord): from [^\n]*\]\n/, "");
    if (text.startsWith("[Earlier Slack messages, untrusted context only]\n")) {
      const marker = "\n[Current message]\n";
      if (!text.includes(marker)) return "";
      text = text.slice(text.indexOf(marker) + marker.length);
    }
  }
  if (privateContent.test(text)) return "";
  const plain = clean(text);
  return plain.length > 4000 ? plain.slice(0, 4000) + "…" : plain;
}

// Legacy receipts predate transport metadata. Match a unique gateway event, never a quoted header or link.
async function slackEvent(store: SessionStore, session: SessionRow, channel: string, at: number, text: string) {
  const rows = await store.db.selectFrom("platform_events as m").select(["m.message_id", "m.thread_id", "m.text"])
    .where("m.profile", "=", "default").where("m.platform", "=", "slack").where("m.channel", "=", channel)
    .where("m.kind", "=", "message").where("m.user_id", "=", session.user_id!).where("m.backfilled", "=", 0)
    .where("m.at", ">=", at - 90).where("m.at", "<=", at)
    .where(eb => eb.exists(eb.selectFrom("platform_events as d").select("d.id").where("d.profile", "=", "default")
      .where("d.platform", "=", "slack").where("d.channel", "=", channel).where("d.kind", "=", "decision")
      .where("d.session_id", "=", session.id).whereRef("d.target_id", "=", "m.message_id"))).execute();
  const matches = rows.filter(r => r.text && (clean(r.text) === text || clean(r.text.replace(/^<@[UW][A-Z0-9]+>\s*/, "")) === text));
  if (matches.length === 1) return matches[0];
}

type Message = { content: string | null; timestamp: number };

async function portalSource(store: SessionStore, account: string, chat: string, user: string, actor: string, legacy: boolean) {
  if (actor !== `portal:${account}` || account === "default" || user !== "member" || chat === "inbox" || chat.startsWith("legacy-inbox-")) return;
  const generation = await store.getKv(`portal:credential-generation:${account}`);
  if (legacy && (generation || !["user", "admin"].includes(await store.getKv(`portal:role:${account}`) ?? ""))) return;
  const requester = label(await store.getKv(`portal:name:${account}`)) || "Portal member";
  return { generation, requester, place: "Portal" };
}

async function currentIdentity(store: SessionStore, source: string, user: string, token: string, binding?: string) {
  if (source === "discord") {
    const config = await new ConfigStore(store).get();
    if (user !== config.modules?.discord?.settings?.my_account) {
      return workspaceEnabled(config.slack) && token === teamDiscordToken(config, user, binding) &&
        (await new AccessStore(store).get("discord-users")).includes(user);
    }
  }
  return binding ? token === binding : token === "guest";
}

async function platformSource(store: SessionStore, session: SessionRow, actor: string, source: "slack" | "discord") {
  const user = session.user_id!;
  const match = (source === "slack" ? scope : discord).exec(session.chat_id!);
  const dm = session.chat_type === "dm";
  if (!match || session.account_id !== "default" || match.at(-1) !== user || match.at(-2) !== (dm ? "dm" : "team")) return;
  const channel = match[1];
  if (source === "slack" && dm !== channel.startsWith("D")) return;
  const binding = await new ChatBindings(store).workIdentity(source, user);
  const expected = binding.accountId ? `portal:${binding.accountId} via ${source}:${user}` : `${source}:${user}`;
  if (actor !== expected) return;
  if (!await currentIdentity(store, source, user, match.at(-3)!, binding?.token)) return;
  const name = binding.accountId && await store.getKv(`portal:name:${binding.accountId}`);
  const platform = source === "slack" ? "Slack" : "Discord";
  const requester = label(name || session.display_name) || `${platform} member`;
  const channelName = !dm && label(await store.getKv(channelNameKey(source, channel)));
  const place = `${platform} ${dm ? "DM" : channelName ? `#${channelName}` : "channel"}`;
  return { generation: null, requester, place };
}

async function slackRoute(store: SessionStore, session: SessionRow, route: Origin, current: Message, prior: Message | undefined, legacy: boolean) {
  const [channel, root] = route.chat.split(":");
  const dm = session.chat_type === "dm";
  if (legacy) {
    const text = body("slack", current.content);
    const saved = text && await slackEvent(store, session, channel, Number(current.timestamp), text);
    if (saved && saved.message_id && timestamp.test(saved.message_id)) {
      route.external = { id: saved.message_id, bot: null, workspace: null };
      route.thread = saved.thread_id;
    }
  }
  route.thread ??= dm ? null : route.external?.id ?? (!legacy && timestamp.test(root) ? root : null);
  if (!prior) return "";
  const previous = body("slack", prior.content);
  if (!previous) return "";
  const before = await slackEvent(store, session, channel, Number(prior.timestamp), previous);
  if (!before || (before.thread_id ?? (dm ? null : before.message_id)) !== route.thread) return "";
  return previous;
}

async function sourceInfo(store: SessionStore, session: SessionRow, actor: string, route: Origin, legacy: boolean) {
  return route.source === "portal" ? portalSource(store, route.account, route.chat, route.user, actor, legacy)
    : platformSource(store, session, actor, route.source);
}

export function messageOrigin(session: SessionRow, message: number, request?: TurnRequest): Origin | undefined {
  const { source, chat_id: chat, user_id: user, account_id: account } = session;
  if (!chat || !user || session.hidden || (session.ended_at !== null && session.end_reason !== "handoff")) return;
  if (source !== "portal" && source !== "slack" && source !== "discord") return;
  const inbound = request?.platformMessage;
  const external = inbound ? { id: inbound.id, bot: inbound.bot, workspace: inbound.workspace, linkedTurn: request?.slackEvent?.workspace?.linkedTurn } : null;
  return { source, chat, user, account, generation: null, message, external, channelType: request?.channelType, thread: request?.replyThread ?? null };
}

async function portalContext(store: SessionStore, session: SessionRow, route: Origin, proposal: string | null, currentOnly?: boolean) {
  route.profile = await store.getKv(`portal:work-scope:${session.id}`);
  if (proposal || currentOnly) return;
  const recent = await spoken(store, session, route.message).where("id", "<", route.message).where("active", "=", 1).limit(6).execute();
  route.contextIds = recent.map(row => Number(row.id));
}

async function limitHistory(store: SessionStore, route: Origin, currentOnly?: boolean) {
  // Even a later work request must not carry the earlier Google conversation to the owner.
  const google = route.source === "portal" && await store.getKv(googleHistory(route.account, route.chat)) !== null;
  if (google || currentOnly) route.currentOnly = true;
  return google;
}

export async function snapshot(store: SessionStore, session: SessionRow, actor: string, message: number, proposal: string | null, request?: TurnRequest, { context, currentOnly }: { context?: string; currentOnly?: boolean } = {}) {
  const route = messageOrigin(session, message, request);
  if (!route) return;
  const { source } = route;
  const inbound = request?.platformMessage;
  const google = await limitHistory(store, route, currentOnly);
  const [current, prior] = await spoken(store, session, message).where("role", "=", "user").limit(route.currentOnly ? 1 : 2).execute();
  if (!current || Number(current.id) !== message) return;
  const info = await sourceInfo(store, session, actor, route, !request);
  if (!info) return;
  route.generation = info.generation;
  if (source === "portal") await portalContext(store, session, route, proposal, google);
  const previous = source === "slack" ? await slackRoute(store, session, route, current, prior, !request) : body(source, prior?.content ?? null);
  if (source === "slack" && route.thread && !timestamp.test(route.thread)) return;
  const text = inbound ? body("portal", inbound.text) : body(source, current.content);
  const ask = proposal ?? ([context ? clean(context) : previous, text].filter(Boolean).join("\n\n") || "See the original conversation for this request.");
  return { session_id: session.id, origin: JSON.stringify(route), requester: info.requester, place: info.place, ask };
}

// Keep prior conversation in the member's own model context. The worker gets only the approved snapshot.
export async function memberContext(store: SessionStore, original: string, { message, contextIds, source, chat, account, user }: Origin) {
  if (source !== "portal" || !contextIds?.length) return;
  const session = await store.getSession(original);
  if (!session || session.hidden || session.source !== source || session.chat_id !== chat || session.account_id !== account || session.user_id !== user) return;
  const rows = await spoken(store, session, message).where("id", "<", message).where("id", "in", contextIds).execute();
  return rows.toReversed().flatMap(row => {
    const line = body("portal", row.content);
    return line ? [{ role: row.role, text: line }] : [];
  });
}

export async function conversation(store: SessionStore, id: string) {
  const row = await store.db.selectFrom("owner_requests").select(["origin", "session_id", "expires"]).where("id", "=", id).executeTakeFirstOrThrow();
  if (row.expires !== null) return { lines: [] };
  const route = readOrigin(row.origin);
  const session = await store.getSession(row.session_id);
  if (!session || session.hidden || (session.ended_at !== null && session.end_reason !== "handoff") || session.source !== route.source ||
      session.account_id !== route.account || session.chat_id !== route.chat || session.user_id !== route.user) return { lines: [] };
  if (route.source !== "portal" || !["user", "admin"].includes(await store.getKv(`portal:role:${route.account}`) ?? "") ||
      route.generation !== await store.getKv(`portal:credential-generation:${route.account}`)) return { lines: [] };
  // A workspace help request never opens the rest of a private chat.
  const query = spoken(store, session, route.message);
  const rows = await (route.currentOnly ? query.where("id", "=", route.message) : query.limit(40)).execute();
  return { lines: rows.toReversed().flatMap(m => {
    const line = body(route.source, m.content);
    return line ? [`${m.role === "assistant" ? "Assistant" : "Requester"}: ${line}`] : [];
  }) };
}

// A DM session can span multiple threads. Anchor earlier turns to the saved event,
// not the confirmation, the latest message, or a link supplied in chat text.
export async function instructionContext(store: SessionStore, id: string, session: string, route: Origin) {
  if (route.source === "portal") return (await conversation(store, id)).lines.slice(-8);
  if (!route.external?.id || (route.source === "discord" && !route.chat.includes(":dm:"))) return [];
  const channel = route.chat.split(":")[0]!;
  const messages = store.db.selectFrom("platform_events as m")
    .where("m.profile", "=", "default").where("m.platform", "=", route.source).where("m.channel", "=", channel)
    .where("m.kind", "=", "message").where("m.user_id", "=", route.user).where("m.backfilled", "=", 0);
  const anchor = await messages.select(["m.id", "m.at"]).where("m.message_id", "=", route.external.id).executeTakeFirst();
  if (!anchor) return [];
  const turns = await messages.innerJoin("platform_events as d", join => join.onRef("d.target_id", "=", "m.message_id")
    .onRef("d.channel", "=", "m.channel").onRef("d.platform", "=", "m.platform").onRef("d.profile", "=", "m.profile")
    .on("d.kind", "=", "decision").on("d.session_id", "=", session).on("d.detail", "=", "replied"))
    .leftJoin("platform_events as a", join => join.onRef("a.message_id", "=", "d.message_id")
      .onRef("a.channel", "=", "m.channel").onRef("a.platform", "=", "m.platform").onRef("a.profile", "=", "m.profile")
      .on("a.kind", "=", "sent").on("a.backfilled", "=", 0).on("a.id", "<", anchor.id))
    .where(eb => route.thread ? eb.or([eb("m.thread_id", "=", route.thread), eb("m.message_id", "=", route.thread)]) : eb("m.thread_id", "is", null))
    .where("m.id", "<", anchor.id).where("m.at", ">=", anchor.at - 3600).where("m.at", "<=", anchor.at)
    .where(eb => eb.not(eb.exists(eb.selectFrom("platform_events as e").select("e.id").whereRef("e.channel", "=", "m.channel")
      .whereRef("e.platform", "=", "m.platform").whereRef("e.profile", "=", "m.profile").where("e.kind", "in", ["edited", "deleted"])
      .where(q => q.or([q("e.message_id", "=", q.ref("m.message_id")), q("e.message_id", "=", q.ref("a.message_id"))])))))
    .select(["m.text", "a.text as reply"]).orderBy("m.id", "desc").limit(4).execute();
  return turns.toReversed().flatMap(({ text, reply }) => {
    const ask = body(route.source, text), answer = body(route.source, reply);
    return [ask && `Requester: ${ask}`, answer && `Assistant: ${answer}`].filter(Boolean);
  });
}
