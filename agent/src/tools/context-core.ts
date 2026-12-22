/** Text search and read-only SQL share one row format with links back to chats, logged events and cached docs. */
import { existsSync } from "node:fs";
import { z } from "zod";
import type { ToolContext } from "../providers/types.ts";
import type { ContextJob, ContextReply } from "./context-worker.ts";
import { docIndexPath, resolveDocStoreRoot } from "../docs/index-reader.ts";
import { logDocOutcome, readDoc } from "./docs.ts";
import { defineTool, type RegisteredTool } from "./registry.ts";

const TIMEOUT_MS = 30_000;

/** The source name doubles as the search channel for its logged events. */
export type ContextSource = {
  name: string;
  /** Rows link to the `url` the integration kept with each item instead of `<source>:<channel>/<id>`. */
  linkFromRawUrl?: boolean;
};

/**
 * `all` selects host history rather than a participant copy. `portal` separately enables
 * eligible messages from member chats. Neither flag is a grant to disclose the results.
 */
export type ContextReader =
  | { all: true; portal?: "owner" }
  | { all: false; portal?: never; userId: string | null };

/** What the application around core supplies: the integration sources, how to describe them, and who may read what. */
export type ContextPolicy = {
  sources: readonly ContextSource[];
  description: string;
  reader: (ctx: ToolContext) => Promise<ContextReader>;
};

const CORE_DESCRIPTION = `Search everything you keep locally in one place: your chats and cached docs. Use it before answering about earlier work, a decision, a person, a doc or anything someone said.
Every source reads as the same row: channel (chat or doc), at (unix seconds, UTC), who (sender, 'nako' for you, or a doc's last editor), place (chat title or doc name), place_id (session id or doc id), thread (the doc section), text, link (session:<id> or the doc URL), id, detail (chat app, or doc type and folder).
- query: plain words, searched across every channel at once and returned as one ranked list. "quoted phrase" matches exactly; uppercase OR/AND/NOT are operators. Narrow with channels, after and before (ISO dates).
- sql: one read-only SQLite query over the view \`context\` (the columns above) for anything freeform: filters by person, place or time, LIKE, GROUP BY. With a query, the ranked matches are also in table \`hits\` (rank plus the same columns, snippet instead of text). Per-source views context_chat and context_doc add rid, the row id in messages_fts or docs.chunks_fts. The raw tables (sessions, messages, docs.docs, docs.chunks) stay readable for anything the view leaves out.
- doc_id: read one cached doc in full. log_outcome (hit or miss) with doc_id records whether a doc search found the right doc.`;

/** Standalone search covers local chats and cached docs. Private desktop chats stay out. */
export const CORE_CONTEXT_POLICY: ContextPolicy = { sources: [], description: CORE_DESCRIPTION, reader: async () => ({ all: true }) };

function run(job: ContextJob): Promise<ContextReply> {
  const worker = new Worker(new URL("./context-worker.ts", import.meta.url).href);
  return new Promise<ContextReply>((resolve) => {
    const timer = setTimeout(() => resolve({ error: `The search ran past ${TIMEOUT_MS / 1000}s and was stopped; narrow it` }), TIMEOUT_MS);
    worker.addEventListener("message", (event: MessageEvent<ContextReply>) => {
      clearTimeout(timer);
      resolve(event.data);
    });
    worker.addEventListener("error", (event) => {
      clearTimeout(timer);
      resolve({ error: event.message });
    });
    worker.postMessage(job, []);
  }).finally(() => worker.terminate());
}

function searchAccount(ctx: ToolContext, reader: ContextReader) {
  if (ctx.coworkerAccess && reader.all) return "default";
  if (ctx.accountId === "default" && !ctx.restricted) return ctx.accountId;
}

function ownerDocIndex(deps: CoreContextDeps): string | undefined {
  const path = docIndexPath(resolveDocStoreRoot(deps.rootHome, deps.env));
  return existsSync(path) ? path : undefined;
}

function seconds(value: string | undefined): number | undefined | null {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms / 1000;
}

export type CoreContextDeps = {
  rootHome: string;
  env?: Record<string, string | undefined>;
  /** SQLite history for chats and logged events. Without it, only cached docs are searchable. */
  path?: string;
  /** Hosts can add event sources and choose a reader for each turn. */
  policy?: ContextPolicy;
};

type DocArgs = { doc_id?: string; log_outcome?: "hit" | "miss"; query?: string; how_found?: string; notes?: string; limit: number };

/** Read up to the chunk limit from a cached document or record a search outcome. */
function docAction(deps: CoreContextDeps, args: DocArgs, skipErp: boolean) {
  if (!args.doc_id) return { error: "doc_id is required with log_outcome" };
  if (skipErp && args.doc_id.startsWith("erp:")) return { error: "Use connected ERP tools for ERP context." };
  if (!args.log_outcome) return readDoc(deps, args.doc_id, args.limit);
  return logDocOutcome(deps, { outcome: args.log_outcome, doc_id: args.doc_id, query: args.query, how_found: args.how_found, notes: args.notes });
}

export function createCoreContextTools(deps: CoreContextDeps): RegisteredTool[] {
  const policy = deps.policy ?? CORE_CONTEXT_POLICY;
  const channels = ["chat", ...policy.sources.map((s) => s.name), "doc"] as [string, ...string[]];
  return [
    defineTool({
      name: "search_context",
      description: policy.description,
      parameters: z.object({
        query: z.string().optional(),
        channels: z.array(z.enum(channels)).min(1).default([...channels]),
        after: z.string().optional(),
        before: z.string().optional(),
        sql: z.string().optional(),
        params: z.array(z.union([z.string(), z.number(), z.null()])).default([]),
        limit: z.number().int().min(1).max(500).default(30),
        max_cell: z.number().int().min(200).max(50_000).default(4_000),
        doc_id: z.string().optional(),
        log_outcome: z.enum(["hit", "miss"]).optional(),
        how_found: z.string().optional(),
        notes: z.string().optional(),
      }),
      execute: async (args, ctx) => {
        const reader = await policy.reader(ctx);
        const accountId = searchAccount(ctx, reader);
        if (!accountId || (!reader.all && !reader.userId)) return { error: "search isn't available in this chat" };
        const skipErp = !!ctx.work?.accounts.erp;
        const searching = Boolean(args.query?.trim() || args.sql);
        if (args.log_outcome || (args.doc_id && !searching)) return reader.all ? docAction(deps, args, skipErp) : { error: "docs are only searchable by the owner" };
        if (!searching) return { error: "Pass a query, sql, or a doc_id to read." };
        const after = seconds(args.after);
        const before = seconds(args.before);
        if (after === null || before === null) return { error: "after and before take ISO dates, like 2026-11-01" };

        const reply = await run({
          path: deps.path,
          accountId,
          chatId: ctx.chatId,
          portal: reader.portal,
          sources: policy.sources.filter(s => !ctx.work?.accounts.github || s.name !== "github"),
          skipErp,
          docsPath: reader.all ? ownerDocIndex(deps) : undefined,
          ...(reader.all ? {} : { onlyUser: reader.userId! }),
          query: args.query,
          channels: args.channels,
          after,
          before,
          sql: args.sql,
          params: args.params,
          limit: args.limit,
          maxCell: args.max_cell,
        });
        if ("error" in reply) return reply;
        return { ...reply, ...(reader.all ? {} : { scope: "only chats you opened or wrote in; no docs" }) };
      },
    }),
    defineTool({
      name: "thread_handoff",
      description:
        "Move this chat to a fresh thread: after this round you write a handoff note, and the work continues in a new thread that starts from it and links back here. Use when the work turns to a new task or the thread is long; it also happens on its own when context fills up.",
      parameters: z.object({ goal: z.string().default("") }),
      execute: async ({ goal }) => ({ ok: true, next: "write the handoff note", ...(goal ? { goal } : {}) }),
    }),
  ];
}
