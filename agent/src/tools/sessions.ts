import { z } from "zod";
import { machineChat } from "../db/machine-chat.ts";
import type { SessionStore } from "../db/sessions.ts";
import { defineTool, isContentResult, type RegisteredTool } from "./registry.ts";
import { headTail } from "./shared.ts";

const MAX_MESSAGE_CHARS = 20_000;

/** Past messages read back as text: image data becomes a placeholder and long bodies keep head and tail. */
function readableContent(raw: string | null): string | null {
  if (!raw) return raw;
  let text = raw;
  if (raw.startsWith('{"content":[')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isContentResult(parsed)) text = parsed.content.map((p) => (p.type === "text" ? p.text : `[image ${p.mimeType} omitted]`)).join("\n");
    } catch {}
  }
  return headTail(text, MAX_MESSAGE_CHARS).text;
}

export function createSessionTools(store: SessionStore): RegisteredTool[] {
  return [
    defineTool({
      name: "session_search",
      description:
        "Search past conversations by full-text query, or read one conversation's messages by session_id (paged with offset/limit).",
      parameters: z.object({
        query: z.string().optional(),
        session_id: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        include_archived: z.boolean().default(true),
      }),
      execute: async ({ query, session_id, limit, offset, include_archived }, ctx) => {
        const accountId = ctx.coworkerAccess ? "default" : ctx.accountId;
        if (session_id) {
          const session = await store.getSession(session_id);
          if (!session || session.account_id !== accountId || session.user_id === "member" || (session.source === "portal" && machineChat(session.chat_id)) ||
              (session.temporary && session.chat_id !== ctx.chatId)) return { error: `No session ${session_id}` };
          const messages = await store.getMessages(session_id, { activeOnly: false });
          const page = messages.slice(offset, offset + limit);
          return {
            session: { id: session.id, title: session.title, source: session.source, started_at: session.started_at },
            total: messages.length,
            messages: page.map((m) => ({
              id: m.id,
              role: m.role,
              content: readableContent(m.content),
              tool_name: m.tool_name,
              timestamp: m.timestamp,
            })),
            ...(offset + limit < messages.length ? { next_offset: offset + limit } : {}),
          };
        }
        if (!query?.trim()) return { error: "Pass a query to search, or a session_id to read" };
        const hits = await store.searchMessages(query, { limit, includeArchived: include_archived, accountId, excludeMachines: true, chatId: ctx.chatId });
        return {
          results: hits.map((h) => ({
            session_id: h.sessionId,
            title: h.title,
            source: h.source,
            archived: h.archived,
            role: h.role,
            snippet: h.snippet,
            timestamp: h.timestamp,
          })),
        };
      },
    }),
  ];
}
