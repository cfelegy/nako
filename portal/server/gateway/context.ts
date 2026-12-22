/** Portal supplies logged event sources and a reader policy to the agent's local search. */
import { isOwnerChat } from "./delegation/policy.ts";
import type { AccessStore } from "../../../agent/src/db/access.ts";
import type { SessionRow } from "../../../agent/src/db/schemas.ts";
import type { SessionStore } from "../../../agent/src/db/sessions.ts";
import type { ToolContext } from "../../../agent/src/providers/types.ts";
import { type ContextPolicy, type ContextReader, type ContextSource, createCoreContextTools } from "../../../agent/src/tools/context-core.ts";
import type { RegisteredTool } from "../../../agent/src/tools/registry.ts";

export const CONTEXT_SOURCES: readonly ContextSource[] = [{ name: "slack" }, { name: "discord" }, { name: "github", linkFromRawUrl: true }];
export const CONTEXT_CHANNELS = ["chat", "slack", "discord", "github", "doc"] as const;
export type ContextChannel = (typeof CONTEXT_CHANNELS)[number];

const DESCRIPTION = `Search everything you keep locally in one place: your chats in every app, all Slack and Discord traffic (including messages you never answered), pull requests on GitHub (opened, commented on, reviewed, merged), and cached Google Drive and ERP context docs. Use it before answering about earlier work, a decision, a person, a doc or anything someone said.
Every source reads as the same row: channel (chat, slack, discord, github, doc), at (unix seconds, UTC), who (sender, 'nako' for you, or a doc's last editor), place (chat title, #channel, repo or doc name), place_id (session id, channel id, repo or doc id), thread (Slack/Discord thread ts, PR number, or the doc section), text, link (session:<id>, slack:<channel>/<ts>, or the GitHub or doc URL), id, detail (chat app, event kind, or doc type and folder).
- query: plain words, searched across every channel at once and returned as one ranked list. "quoted phrase" matches exactly; uppercase OR/AND/NOT are operators. Narrow with channels, after and before (ISO dates).
- sql: one read-only SQLite query over the view \`context\` (the columns above) for anything freeform: filters by person, place or time, LIKE, GROUP BY. With a query, the ranked matches are also in table \`hits\` (rank plus the same columns, snippet instead of text). Per-source views context_chat, context_event and context_doc add rid, the row id in messages_fts, the event log or docs.chunks_fts. The raw tables (sessions, messages, platform_events, docs.docs, docs.chunks) stay readable for anything the view leaves out.
- doc_id: read one cached doc in full. log_outcome (hit or miss) with doc_id records whether a doc search found the right doc.
Not here: Gmail, Calendar, GitHub code and CI, GitHub from before logging began, and live data; search those with their own tools.`;

const denied = { all: false, userId: null } as const;

async function readerOf(ctx: ToolContext, sessions: SessionStore, access?: AccessStore): Promise<ContextReader> {
  const session = await sessions.getSession(ctx.sessionId);
  if (session && session.account_id !== ctx.accountId) return denied;
  // Team workspace turns use the Portal owner's reader, not a per-person history filter.
  // Connected service filters still apply, as do the requester's limits on use and disclosure.
  if (ctx.coworkerAccess && session?.source === ctx.platform) return { all: true, portal: "owner" };
  const role = await sessions.getKv(`portal:role:${ctx.accountId}`);
  if (ctx.accountId !== "default" || role !== null || ctx.restricted || (session?.source === "portal" && session.user_id === "member")) {
    return denied;
  }
  if (ctx.platform === "portal") return session?.source === "portal" ? { all: true, portal: "owner" } : denied;
  if (ctx.platform === "cron" || ctx.platform === undefined) return { all: true };
  if (!access) return denied;
  return integrationReader(ctx, sessions, session);
}

async function integrationReader(ctx: ToolContext, sessions: SessionStore, session: SessionRow | null): Promise<ContextReader> {
  if (!session || session.source !== ctx.platform) return denied;
  if (await isOwnerChat(sessions, session)) return { all: true };
  return { all: false, userId: session.user_id };
}

export function portalContextPolicy(sessions?: SessionStore, access?: AccessStore): ContextPolicy {
  return {
    sources: CONTEXT_SOURCES,
    description: DESCRIPTION,
    reader: async (ctx) => (sessions ? readerOf(ctx, sessions, access) : { all: true }),
  };
}

export type ContextDeps = {
  rootHome: string;
  env?: Record<string, string | undefined>;
  /** Chat and event history. Without it, only cached docs are searchable. */
  path?: string;
  sessions?: SessionStore;
  access?: AccessStore;
};

export function createContextTools(deps: ContextDeps): RegisteredTool[] {
  return createCoreContextTools({ rootHome: deps.rootHome, env: deps.env, path: deps.path, policy: portalContextPolicy(deps.sessions, deps.access) });
}
