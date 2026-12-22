/** Puts what happens on pull requests in the gateway log: a repo is a channel, and each PR a thread in it. */
import { z } from "zod";
import type { LogEvent } from "../api.ts";
import { ItemSchema } from "./github.ts";
import { type ReviewContext, Watches } from "./watches.ts";
import { prKey, type Reviewed } from "./start.ts";

const Person = z.object({ login: z.string(), type: z.string().optional() });
const Pr = z.object({ number: z.number(), title: z.string(), html_url: z.string(), body: z.string().nullish(), merged: z.boolean().optional() });
const PayloadSchema = z.object({
  action: z.string(),
  repository: z.object({ full_name: z.string() }),
  sender: Person,
  pull_request: Pr.optional(),
  issue: Pr.extend({ pull_request: z.unknown().optional() }).optional(),
  review: ItemSchema.optional(),
  comment: ItemSchema.extend({ path: z.string().nullish(), line: z.number().nullish() }).optional(),
});
type Payload = z.infer<typeof PayloadSchema>;

const PR_VERBS: Record<string, string> = { opened: "opened", reopened: "reopened", ready_for_review: "marked ready", closed: "closed" };
const REVIEW_VERBS: Record<string, string> = { approved: "approved", changes_requested: "requested changes on", commented: "reviewed" };
const WRITTEN: Record<string, LogEvent["kind"]> = { submitted: "message", created: "message", edited: "edited", deleted: "deleted" };

type Entry = { kind: LogEvent["kind"]; id: string; who: z.infer<typeof ItemSchema>["user"]; did: string; body?: string | null; url: string };

/** Markdown as a person reads it: no hidden comments, and an image as its alt text. */
function readable(body: string): string {
  return body.replaceAll(/<!--[\s\S]*?-->/g, "").replaceAll(/<img\b[^>]*?>/g, (tag) => /\balt="([^"]*)"/.exec(tag)?.[1] ?? "").trim();
}

type Pull = z.infer<typeof Pr>;

function pullEntry({ action, sender }: Payload, pr: Pull, delivery: string): Entry | null {
  const verb = action === "closed" && pr.merged ? "merged" : PR_VERBS[action];
  return verb ? { kind: "message", id: delivery, who: sender, did: verb, body: action === "opened" ? pr.body : null, url: pr.html_url } : null;
}

function reviewEntry({ action, sender, review }: Payload, delivery: string): Entry | null {
  if (!review) return null;
  if (action === "dismissed") return { kind: "message", id: delivery, who: sender, did: `dismissed ${review.user?.login ?? "someone"}'s review of`, url: review.html_url };
  const kind = WRITTEN[action];
  const verb = REVIEW_VERBS[review.state?.toLowerCase() ?? ""];
  // GitHub wraps inline comments in an empty review; the comments say it all.
  if (!kind || !verb || (verb === REVIEW_VERBS.commented && !review.body?.trim())) return null;
  return { kind, id: `review:${review.id}`, who: review.user, did: verb, body: review.body, url: review.html_url };
}

function commentEntry({ action, comment }: Payload, type: string): Entry | null {
  const kind = WRITTEN[action];
  if (!kind || !comment) return null;
  const place = comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""}\n` : "";
  return { kind, id: `${type}:${comment.id}`, who: comment.user, did: "commented on", body: place + (comment.body ?? ""), url: comment.html_url };
}

function entryFor(event: string, payload: Payload, pr: Pull, delivery: string): Entry | null {
  switch (event) {
    case "pull_request": return pullEntry(payload, pr, delivery);
    case "pull_request_review": return reviewEntry(payload, delivery);
    case "issue_comment": return commentEntry(payload, "comment");
    case "pull_request_review_comment": return commentEntry(payload, "reply");
    default: return null;
  }
}

/** The thread that owns a PR's review, if there is one. */
async function ownerOf(ctx: ReviewContext, repo: string, pr: number): Promise<string | null> {
  const watch = await new Watches(ctx).get(repo, pr);
  return watch?.session ?? (await ctx.store.get<Reviewed>(`reviewed:${prKey(repo, pr)}`))?.session ?? null;
}

/** Logs one delivery, when it's something a person would want to read back. */
export async function logDelivery(ctx: ReviewContext, event: string, delivery: string, body: string): Promise<void> {
  const parsed = PayloadSchema.safeParse(JSON.parse(body));
  if (!parsed.success) return;
  const payload = parsed.data;
  const pr = payload.pull_request ?? (payload.issue?.pull_request ? payload.issue : undefined);
  const entry = pr ? entryFor(event, payload, pr, delivery) : null;
  if (!pr || !entry) return;
  const repo = payload.repository.full_name;
  const login = entry.who?.login ?? null;
  const ours = entry.kind === "message" && entry.who?.type === "Bot" && ctx.settings.me.includes(login ?? "");
  const session = await ownerOf(ctx, repo, pr.number);
  const text = readable(entry.body ?? "");
  await ctx.log({
    platform: "github", kind: ours ? "sent" : entry.kind, channel: repo, threadId: String(pr.number), messageId: entry.id, userId: login, userName: login,
    text: `${entry.did} #${pr.number}: ${pr.title}${text ? `\n\n${text}` : ""}`, sessionId: session, raw: { url: entry.url },
  });
}
