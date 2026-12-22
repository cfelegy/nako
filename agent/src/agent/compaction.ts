/** Token estimates, session-history conversion, and summarizing older turns when the context fills up. */
import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SessionStore } from "../db/sessions.ts";
import { storedToolCalls } from "../db/tool-calls.ts";
import type { MessageRow } from "../db/schemas.ts";
import { messageText } from "../providers/http.ts";
import { type ModelRoute, streamWithFallback } from "../providers/registry.ts";
import type { ChatMessage, ContentPart, UsageStats } from "../providers/types.ts";
import { isContentResult } from "../tools/registry.ts";
import { fitImageForModelSync, sniffImageType } from "../tools/vision.ts";

/** The end-of-turn question to a thread that owes its requester a message; private like other notices. */
export const DELIVERY_CHECK_KIND = "delivery_check";
export const TURN_CONTEXT_KIND = "turn_context";
export const COMPACTION_FINISH_REASON = "compaction";
/** Compact once the estimate passes this share of the context window. */
export const COMPACTION_THRESHOLD = 0.8;
const SUMMARY_PREFIX = "[Compacted conversation summary]\n";
const IMAGE_ATTACH_RE = /\[Image attached at:\s*([^\n\]]+)\]/g;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

/** Rough count: ~4 chars per token plus per-message framing. Good enough to decide when to compact. */
export function estimateTokens(messages: ChatMessage[], systemPrompt = ""): number {
  let chars = systemPrompt.length;
  for (const msg of messages) {
    chars += messageText(msg.content).length + 16;
    for (const call of msg.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.arguments).length;
    if (msg.reasoning) chars += msg.reasoning.length;
  }
  return Math.ceil(chars / 4);
}

/** Chars per token for the handoff check: low on purpose, so code, JSON and non-English text don't run past it. */
const SAFE_CHARS_PER_TOKEN = 3;
/** What one image may cost; most providers charge well under this. */
const SAFE_IMAGE_TOKENS = 2_000;

/**
 * A count of what a request will cost that errs high: the system prompt, every message with its
 * images, tool calls and reasoning, and the tool definitions sent with it.
 */
export function generousTokens(messages: ChatMessage[], systemPrompt = "", tools: unknown[] = []): number {
  let chars = systemPrompt.length + (tools.length ? JSON.stringify(tools).length : 0);
  let images = 0;
  for (const msg of messages) {
    chars += messageText(msg.content).length + 32;
    if (Array.isArray(msg.content)) images += msg.content.filter((part) => part.type === "image").length;
    for (const call of msg.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.arguments).length;
    if (msg.reasoning) chars += msg.reasoning.length;
  }
  return Math.ceil(chars / SAFE_CHARS_PER_TOKEN) + images * SAFE_IMAGE_TOKENS;
}

export function isSummaryRow(row: MessageRow): boolean {
  return row.role === "system" && row.finish_reason === COMPACTION_FINISH_REASON;
}

export function summaryText(row: MessageRow): string {
  return (row.content ?? "").replace(SUMMARY_PREFIX, "");
}

export function hydrateUserImages(text: string, attachmentDir: string): string | ContentPart[] {
  const parts: ContentPart[] = [];
  let matched = false;
  for (const m of text.matchAll(IMAGE_ATTACH_RE)) {
    const filePath = m[1]?.trim();
    if (!filePath || dirname(resolve(filePath)) !== resolve(attachmentDir)) continue;
    try {
      const info = lstatSync(filePath);
      if (!info.isFile() || !info.size || info.size > MAX_INLINE_IMAGE_BYTES) continue;
      const bytes = readFileSync(filePath);
      const mimeType = sniffImageType(bytes);
      if (!mimeType) continue;
      const fitted = fitImageForModelSync(bytes, mimeType);
      if (!fitted) continue;
      if (!matched) {
        parts.push({ type: "text", text });
        matched = true;
      }
      parts.push({ type: "image", ...fitted });
    } catch {
      // Unreadable image path; keep text as-is.
    }
  }
  return matched ? parts : text;
}

/** Image tool results are stored as JSON content parts; hand them back as parts so providers send real images. */
function toolResultContent(raw: string): string | ContentPart[] {
  if (!raw.startsWith('{"content":[')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isContentResult(parsed) && parsed.content.some((p) => p.type === "image") ? parsed.content : raw;
  } catch {
    return raw;
  }
}

export function rowToMessage(row: MessageRow): ChatMessage {
  const role = row.role === "assistant" || row.role === "tool" || row.role === "system" ? row.role : "user";
  const raw = row.content ?? "";
  let content = role === "tool" ? toolResultContent(raw) : raw;
  if (role === "user" && row.prompt_images) {
    const images: ContentPart[] = JSON.parse(row.prompt_images);
    if (images.length) content = [{ type: "text", text: raw }, ...images];
  }
  const msg: ChatMessage = { role, content };
  const calls = storedToolCalls(row.tool_calls).filter(call => call.name);
  if (calls.length) msg.toolCalls = calls;
  if (row.tool_call_id) msg.toolCallId = row.tool_call_id;
  if (row.tool_name) msg.toolName = row.tool_name;
  if (row.reasoning) msg.reasoning = row.reasoning;
  if (row.reasoning_signature) msg.reasoningSignature = row.reasoning_signature;
  return msg;
}

/**
 * Puts each tool result right after the message that called it, as providers require. A message
 * saved between a call and its result moves after the results, except an assistant message (a
 * job report posted into the chat), which moves before the call so the history still ends on the
 * results. A call whose result never got saved gets one saying so.
 */
export function pairToolResults(messages: ChatMessage[]): ChatMessage[] {
  const results = new Map<string, ChatMessage>();
  for (const msg of messages) if (msg.role === "tool" && msg.toolCallId && !results.has(msg.toolCallId)) results.set(msg.toolCallId, msg);
  const out: ChatMessage[] = [];
  const waiting = new Set<string>();
  let callAt = -1;
  for (const msg of messages) {
    if (msg.role === "tool") {
      waiting.delete(msg.toolCallId ?? "");
      continue;
    }
    if (msg.role === "assistant" && !msg.toolCalls?.length && waiting.size) {
      out.splice(callAt++, 0, msg);
      continue;
    }
    out.push(msg);
    if (!msg.toolCalls?.length) continue;
    waiting.clear();
    callAt = out.length - 1;
    for (const call of msg.toolCalls) {
      if (results.has(call.id)) waiting.add(call.id);
      out.push(results.get(call.id) ?? { role: "tool", toolCallId: call.id, toolName: call.name, content: "[No result was saved for this call.]" });
    }
  }
  return out;
}

/** Active rows split into compaction summaries (oldest first) and the live conversation. */
export function splitHistory(rows: MessageRow[], restricted = false): { summaries: MessageRow[]; conversation: MessageRow[] } {
  return { summaries: rows.filter(isSummaryRow), conversation: rows.filter(r => !isSummaryRow(r) && !(restricted && r.display_kind === DELIVERY_CHECK_KIND)) };
}

/** A compaction replaces older history. Keep its summary at conversation priority. */
export function summaryMessages(summaries: MessageRow[]): ChatMessage[] {
  return summaries.map(row => ({ role: "user", content: row.content ?? "" }));
}

const SUMMARIZER_PROMPT = [
  "You compress an agent conversation so it can continue with less context.",
  "Write a dense summary that keeps: the user's goals and standing instructions, decisions made, facts learned",
  "(paths, ids, commands, numbers), tool results that still matter, work completed, and work still open.",
  "Drop chit-chat and anything superseded. Output only the summary.",
].join(" ");

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[… excerpt …]\n";
  if (limit <= marker.length) return text.slice(0, limit);
  const half = Math.floor((limit - marker.length) / 2);
  return text.slice(0, half) + marker + text.slice(text.length - (limit - marker.length - half));
}

function transcriptFor(summaries: MessageRow[], rows: MessageRow[], budget: number): string {
  const parts = summaries.map((s) => `[Earlier summary]\n${summaryText(s)}`);
  for (const row of rows) {
    const msg = rowToMessage(row);
    const calls = (msg.toolCalls ?? []).map((c) => `\n[tool call ${c.name} ${JSON.stringify(c.arguments)}]`).join("");
    const label = msg.role === "tool" ? `tool result (${msg.toolName ?? msg.toolCallId ?? ""})` : msg.role;
    parts.push(`[${label}]\n${messageText(msg.content)}${calls}`);
  }
  // Share the space among entries so a minified file cannot crowd out later decisions.
  const share = Math.max(64, Math.floor(budget / parts.length) - 2);
  return excerpt(parts.map(part => excerpt(part, share)).join("\n\n"), budget);
}

export type CompactionOptions = {
  store: SessionStore;
  sessionId: string;
  routes: ModelRoute[];
  systemPrompt: string;
  restricted?: boolean;
  contextWindow: number;
  /** Compact once the estimate passes this share of the window. */
  thresholdRatio?: number;
  /** The provider rejected the request, or the user explicitly requested compaction. */
  force?: boolean;
  /** Share of the window the kept recent turns may use after compacting. */
  keepRatio?: number;
  /** Prompt size the model reported for the last round; the estimate is scaled up to it when it runs low. */
  measuredTokens?: number;
  signal?: AbortSignal;
};

export type CompactionResult = {
  compacted: boolean;
  tokensBefore: number;
  compactedThroughId?: number;
  summary?: string;
  usage?: UsageStats;
};

// Keep the untrusted context and the actual owner instruction together across a handoff.
export function requestInput(rows: MessageRow[], index: number) {
  const row = rows[index]!;
  if (row.sender_type === "agent") return row.sender_id === "accepted-help" || row.sender_id === "request-context";
  const prior = rows[index - 1];
  return prior?.sender_type === "agent" && prior.sender_id === "request-context" && row.sender_type === "user" && row.sender_id === "owner";
}

// Preserve the approved input and the latest returned findings and answer verbatim.
function helpContext(conversation: MessageRow[]) {
  const preserve = new Set<number>();
  const result = conversation.findLastIndex(row => row.sender_type === "agent" && row.sender_id === "help-result");
  if (result >= 0) {
    preserve.add(conversation[result]!.id);
    const reply = conversation[result + 1];
    if (reply?.role === "assistant" && !reply.tool_calls) preserve.add(reply.id);
  }
  for (const [index, row] of conversation.entries()) if (requestInput(conversation, index)) preserve.add(row.id);
  return preserve;
}

export async function compactIfNeeded(opts: CompactionOptions): Promise<CompactionResult> {
  const rows = await opts.store.getMessages(opts.sessionId, { activeOnly: true });
  const { summaries, conversation } = splitHistory(rows, opts.restricted);
  const messages = conversation.map((r) => rowToMessage(r));
  const estimated = estimateTokens([...summaryMessages(summaries), ...messages], opts.systemPrompt);
  const scale = Math.max(1, (opts.measuredTokens ?? 0) / estimated);
  const tokensBefore = Math.ceil(estimated * scale);
  const threshold = opts.contextWindow * (opts.thresholdRatio ?? COMPACTION_THRESHOLD);
  if (!opts.force && tokensBefore <= threshold) return { compacted: false, tokensBefore };

  const latestUser = conversation.findLastIndex(row => row.role === "user" && row.display_kind !== TURN_CONTEXT_KIND);
  const keepBudget = Math.min(opts.contextWindow * (opts.keepRatio ?? 0.3), tokensBefore / 2);
  let cut = conversation.length;
  let kept = 0;
  // Walk backwards in complete rounds. A retained tool result must have its assistant call.
  for (let i = conversation.length - 1; i >= 0; i--) {
    kept += estimateTokens([messages[i]!]) * scale;
    if (kept > keepBudget) break;
    if (conversation[i]!.role !== "tool") cut = i;
  }
  if (cut === 0 && opts.force) {
    cut = conversation.findIndex((row, i) => i > 0 && row.role !== "tool");
    if (cut < 0) cut = conversation.length;
  }
  const preserve = helpContext(conversation);
  if (latestUser >= 0 && latestUser < cut) preserve.add(conversation[latestUser]!.id);
  const region = conversation.slice(0, cut);
  if (!region.some(row => !preserve.has(row.id))) return { compacted: false, tokensBefore };
  const throughId = region.at(-1)!.id;
  const transcript = transcriptFor(summaries, region, Math.max(128, Math.min(64_000, Math.floor(opts.contextWindow * 0.6))));

  let summary = "";
  let usage: UsageStats | undefined;
  for await (const { route, event } of streamWithFallback(opts.routes, {
    sessionId: opts.sessionId,
    systemPrompt: SUMMARIZER_PROMPT,
    messages: [{ role: "user", content: transcript }],
    maxTokens: Math.max(64, Math.min(4_000, Math.floor(opts.contextWindow * 0.15))),
    signal: opts.signal,
  })) {
    if (event.type === "text-delta") summary += event.text;
    else if (event.type === "usage") {
      usage = event.usage;
      await opts.store.recordUsage({ sessionId: opts.sessionId, model: route.model, provider: route.provider, ...event.usage, cacheable: false });
    }
  }
  summary = summary.trim();
  if (!summary) throw new Error("Compaction produced an empty summary");

  await opts.store.markMessagesCompacted(opts.sessionId, throughId, summary, [...preserve], summaries.map(row => row.id));
  return { compacted: true, tokensBefore, compactedThroughId: throughId, summary, usage };
}
