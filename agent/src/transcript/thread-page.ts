import type { SessionStore, TranscriptRow } from "../db/sessions.ts";
import type { SessionRow } from "../db/schemas.ts";
import { storedToolCalls } from "../db/tool-calls.ts";
import { HANDOFF_KIND } from "../agent/loop.ts";
import { PAGE_MESSAGES, PUBLISHED_KINDS, RESTATED, asNotification, forApp, fromThread, isSilenceMarker, markPosts, openedMessages, page, withoutSteerOrigin } from "./transcript.ts";

const RESULT_CHARS = 2000;
const CONTEXT_CHARS = 80;
const RAW_PAGE = 96;

function toolContext(args: Record<string, unknown>): string {
  for (const key of ["command", "path", "url", "query", "pattern", "name", "code"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!.slice(0, CONTEXT_CHARS);
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return (first ?? "").trim().split("\n")[0]!.slice(0, CONTEXT_CHARS);
}

type CallInfo = { name: string | null; args: Record<string, unknown> };

function collectCalls(toolCalls: string, calls: Map<string, CallInfo>): void {
  for (const call of storedToolCalls(toolCalls)) {
    calls.set(call.id, { name: call.name || null, args: call.arguments });
  }
}

function toolMessage(row: TranscriptRow, call: CallInfo | undefined, results: boolean): Record<string, unknown> {
  const args = call?.args ?? {};
  return {
    role: "tool",
    row_id: row.id,
    name: call?.name ?? row.tool_name ?? "tool",
    context: toolContext(args),
    timestamp: row.timestamp,
    ...(row.tool_call_id ? { tool_call_id: row.tool_call_id } : {}),
    ...(results ? { result: (row.content ?? "").slice(0, RESULT_CHARS) } : {}),
  };
}

function isFinishedReply(row: TranscriptRow) {
  return row.role === "assistant" && !row.tool_calls && (row.finish_reason === "stop" || row.finish_reason === "end_turn");
}

/** Where a handed-off thread starts: drawn as a divider with Nako's note, not as a message. */
function handoffMessage(row: TranscriptRow): Record<string, unknown> {
  const note = (row.content ?? "").replace(/^\[[^\n]*\]\n+/, "");
  return { role: "user", text: note, row_id: row.id, timestamp: row.timestamp, origin: { type: "handoff", id: row.sender_id ?? null } };
}

/** One stored row as the portal draws it, or null when it isn't drawn. */
function rowMessage(row: TranscriptRow, calls: Map<string, CallInfo>, results: boolean): Record<string, unknown> | null {
  if (row.role === "tool") return toolMessage(row, row.tool_call_id ? calls.get(row.tool_call_id) : undefined, results);
  if (row.display_kind === HANDOFF_KIND) return handoffMessage(row);
  if (row.display_kind === "owner_response" && row.role === "assistant") return { role: row.role, text: row.content, row_id: row.id, timestamp: row.timestamp };
  if ((row.role !== "user" && row.role !== "assistant") || !row.content?.trim()) return null;
  return {
    role: row.role,
    text: row.content,
    ...(isFinishedReply(row) ? { ended: true } : {}),
    row_id: row.id,
    timestamp: row.timestamp,
    ...(row.display_kind ? { display_kind: row.display_kind } : {}),
    ...(row.role === "user" && row.sender_type ? { origin: { type: row.sender_type, id: row.sender_id ?? null } } : {}),
    ...(row.reasoning ? { reasoning: row.reasoning } : {}),
  };
}

/** A transcript in the portal's display shape: prompts, replies, and tool calls with results.
 * `calls`: the tool calls made before these rows. `results`: keep the start of each tool's result. */
export function projectThread(rows: readonly TranscriptRow[], calls = new Map<string, CallInfo>(), results = true): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row.role === "assistant" && row.tool_calls) collectCalls(row.tool_calls, calls);
    const message = rowMessage(row, calls, results);
    if (message) messages.push(message);
  }
  return messages;
}

// A tool's caller can precede the retained window. Resolve it by id in the same
// session, before this particular result (imported chats can reuse a call id).
async function fillTools(store: SessionStore, session: string, messages: Record<string, unknown>[]) {
  for (const m of messages) {
    if (m.role !== "tool" || m.context || typeof m.tool_call_id !== "string") continue;
    const caller = await store.toolCallBefore(session, Number(m.row_id), m.tool_call_id);
    const call = storedToolCalls(caller).findLast(c => c.id === m.tool_call_id);
    if (call) {
      m.name = call.name || m.name;
      m.context = toolContext(call.arguments);
    }
  }
}

const privatePrompt = (kind: unknown) => !PUBLISHED_KINDS.has((kind || null) as string | null);

async function answersPrivateNotice(store: SessionStore, session: string, m: Record<string, unknown>) {
  if (m.role !== "assistant" || !isSilenceMarker(m.text)) return false;
  const prompt = await store.getMessageWindow(session, { before: Number(m.row_id), after: null, limit: 1, kind: "prompt" });
  return Boolean(prompt.rows[0] && privatePrompt(prompt.rows[0].display_kind));
}

// The most recent raw prompt determines whether a silence marker is hidden. The most
// recent displayed user determines whether a restatement is a duplicate. Seeking only
// prompts keeps both rules independent of the number of intervening replies and tools.
async function promptContext(store: SessionStore, session: string, first: number, projected: Record<string, unknown>[]) {
  const context: Record<string, unknown>[] = [];
  let before = first;
  for (;;) {
    const batch = await store.getMessageWindow(session, { before, after: null, limit: context.length ? 8 : 1, kind: context.length ? "publishedPrompt" : "prompt" });
    for (const row of batch.rows.toReversed()) {
      const [user] = projectThread([row], new Map(), false);
      if (!user) continue;
      const shown = openedMessages([user]) as Record<string, unknown>[];
      if (shown[0]?.role === "user") {
        context.unshift(user);
        return context;
      }
      if (!context.length) {
        context.push(user);
        const restated = projected.some(m => m.role === "user" && RESTATED.test(String((asNotification(fromThread(withoutSteerOrigin(m))) as Record<string, unknown>).text)));
        if (!restated) return context;
      }
    }
    if (!batch.more) return context;
    before = batch.rows[0]!.id;
  }
}

async function followingContext(store: SessionStore, session: string, after: number, previous: Record<string, unknown>[]) {
  let next = after;
  const first: Record<string, unknown>[] = [];
  const user = previous.findLast(m => m.role === "user");
  for (;;) {
    const batch = await store.getMessageWindow(session, { before: null, after: next, limit: 1, kind: "projected" });
    const [m] = projectThread(batch.rows, new Map(), false);
    if (!m) return first;
    if (!first.length) first.push(m); // markPosts examines the immediate neighbor, even a quiet reply.
    if (!user || !privatePrompt(user.display_kind) || m.role !== "assistant" || !isSilenceMarker(m.text)) return first[0] === m ? first : [...first, m];
    if (!batch.more) return first;
    next = batch.rows[0]!.id + 1;
  }
}

async function visibleWindow(store: SessionStore, session: SessionRow, window: TranscriptRow[], hasBefore: boolean, hasAfter: boolean) {
  const first = window[0]?.id, last = window.at(-1)?.id;
  // Match live member delivery: tool names, not arguments, preambles or private reasoning.
  const member = session.account_id !== "default";
  const projected = projectThread(member ? window.filter(row => !row.tool_calls) : window, new Map(), false);
  if (member) for (const message of projected) delete message.reasoning;
  const context = first && hasBefore ? await promptContext(store, session.id, first, projected) : [];
  const following = last && hasAfter
    ? await followingContext(store, session.id, last + 1, [...context, ...projected]) : [];
  let rows: unknown[] = [...projected, ...following];
  if (session.source === "portal" && session.chat_id === "inbox") {
    const prompt = context.at(-1);
    const inTurn = prompt ? await store.postTurnOpen(session.id, Number(prompt.row_id), first!) : false;
    rows = markPosts(rows, inTurn);
  }
  const shown = openedMessages([...context, ...rows]) as Record<string, unknown>[];
  return shown.filter(m => Number(m.row_id) >= first! && Number(m.row_id) <= last!);
}

/** The thread this one was handed off from, whose rows read as the same chat above it. */
async function handedFrom(store: SessionStore, session: SessionRow): Promise<SessionRow | null> {
  if (!session.parent_session_id) return null;
  const parent = await store.getSession(session.parent_session_id);
  if (parent?.end_reason !== "handoff" || !session.chat_id || parent.chat_id !== session.chat_id || parent.source !== session.source ||
      !session.account_id || parent.account_id !== session.account_id) return null;
  const member = session.account_id !== "default";
  if (member && session.source !== "portal") return null;
  if (session.source === "portal" && ((parent.user_id === "member") !== member || (session.user_id === "member") !== member)) return null;
  return parent;
}

/** The storage window bounds tool-only and hidden history too. An empty display page can
 * still carry a cursor. since is inclusive so the previous last reply can lose its ended flag. */
/**
 * A page of a chat. Paging up past a handed-off thread's first row continues in the thread it came
 * from; row ids grow across sessions, so the same cursor reads on in the older one.
 */
export async function readThreadPage(store: SessionStore, session: SessionRow, before: number | null, since: number | null): Promise<ThreadPage> {
  const forward = since !== null && since > 0;
  const parent = await handedFrom(store, session);
  if (forward && parent) {
    const first = (await store.getMessageWindow(session.id, { before: null, after: 1, limit: 1 })).rows[0]?.id;
    if (first !== undefined && since! < first) {
      const older = await readThreadPage(store, parent, null, since);
      return { ...older, next: older.next ?? first };
    }
  }
  const batch = await store.getMessageWindow(session.id, { before, after: since || null, limit: RAW_PAGE });
  if (parent && before !== null && batch.rows.length === 0) return readThreadPage(store, parent, before, null);
  const own = await ownPage(store, session, batch, before, since, parent !== null);
  // A thread that just started shows the end of the one before it too, so it opens as one chat.
  if (!parent || before !== null || forward || own.messages.length >= PAGE_MESSAGES || own.cursor !== (batch.rows[0]?.id ?? 0)) return own;
  const older = await readThreadPage(store, parent, own.cursor || null, null);
  return { ...own, cursor: older.cursor, messages: [...older.messages, ...own.messages] };
}

type ThreadPage = { title: string; source: string; cursor: number; next: number | undefined; refreshFrom: unknown; messages: Record<string, unknown>[]; last_active: number | null };

async function ownPage(store: SessionStore, session: SessionRow, batch: { rows: TranscriptRow[]; more: boolean }, before: number | null,
  since: number | null, continues: boolean): Promise<ThreadPage> {
  const forward = since !== null && since > 0;
  const eligible = await visibleWindow(store, session, batch.rows, forward || batch.more, forward ? batch.more : before !== null);
  const first = batch.rows[0]?.id ?? since ?? 0, last = batch.rows.at(-1)?.id;
  const moreBefore = forward ? await store.hasRowsBefore(session.id, first) : batch.more;
  const [from, selected] = forward ? [0, eligible] : page(eligible);
  const messages = selected as Record<string, unknown>[];
  if (session.account_id === "default") await fillTools(store, session.id, messages);
  return {
    title: await store.displayTitle(session), source: session.source,
    cursor: from ? Number(messages[0]!.row_id) : moreBefore || continues ? first : 0,
    next: forward && batch.more ? last! + 1 : undefined,
    refreshFrom: messages.at(-1)?.row_id ?? last,
    messages: messages.map(forApp), last_active: await store.lastShownTimestamp(session.id),
  };
}

/** The local agent follows spoken messages and optionally the last calls among them.
 * Seek those two kinds separately so a long run of tools cannot bury the last prompt. */
export async function readThreadStatus(store: SessionStore, session: SessionRow, last: number, tools: number) {
  let before: number | null = null;
  const spoken: Record<string, unknown>[] = [];
  while (spoken.length < last) {
    const batch = await store.getMessageWindow(session.id, { before, after: null, limit: last, kind: "spoken" });
    const projected = projectThread(batch.rows);
    // The spoken query excludes host traffic. A silence marker can still answer a
    // hidden notice between two visible rows, so check that marker's own prompt.
    for (const m of projected) {
      if (await answersPrivateNotice(store, session.id, m)) m.display_kind = "hidden";
    }
    const first = batch.rows[0]?.id;
    const context = batch.more && first ? await promptContext(store, session.id, first, projected) : [];
    const processed = openedMessages([...context, ...projected]) as Record<string, unknown>[];
    spoken.unshift(...processed.filter(m => Number(m.row_id) >= first! && String(m.text).trim()));
    if (!batch.more) break;
    before = batch.rows[0]!.id;
  }
  const window = spoken.slice(-last);
  const calls = tools ? await store.recentTools(session.id, Number(window[0]?.row_id ?? 0), tools) : [];
  const selected = projectThread(calls);
  await fillTools(store, session.id, selected);
  return { title: await store.displayTitle(session), source: session.source, last_active: await store.lastShownTimestamp(session.id),
    messages: [...window, ...selected].toSorted((a, b) => Number(a.row_id) - Number(b.row_id)) };
}
