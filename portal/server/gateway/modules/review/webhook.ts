/** GitHub's webhook: starts the first review of a PR, and says which PRs had something happen. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type GitHub, ItemSchema, type Pull, PullSchema } from "./github.ts";
import { eligible, owner, prKey, type Reviewed, startReview, stranger } from "./start.ts";
import type { ReviewContext } from "./watches.ts";

const FIRST_REVIEW = new Set(["opened", "reopened", "ready_for_review"]);
const PayloadSchema = z.object({
  action: z.string().optional(),
  sender: z.object({ id: z.int().positive().optional(), login: z.string(), type: z.string() }).nullish(),
  repository: z.object({ full_name: z.string() }).optional(),
  pull_request: z.unknown().optional(),
  issue: z.object({ number: z.number(), pull_request: z.unknown().optional() }).optional(),
  comment: ItemSchema.optional(),
  check_run: z.object({ head_sha: z.string(), pull_requests: z.array(z.object({ number: z.number() })).default([]) }).optional(),
});
type Payload = z.infer<typeof PayloadSchema>;

/** A PR something happened to, by number, or by head when GitHub didn't say which. */
export type Touched = { repo: string; pr?: number; head?: string };

export function signed(secret: string, body: string, header: string | null): boolean {
  const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const sent = Buffer.from(header ?? "");
  return sent.length === want.length && timingSafeEqual(sent, want);
}

async function firstReview(ctx: ReviewContext, repo: string, pull: Pull) {
  if (!eligible(ctx, repo, pull)) return;
  const done = await ctx.store.get<Reviewed>(`reviewed:${prKey(repo, pull.number)}`);
  if (!done?.session) await startReview(ctx, repo, pull);
}

async function onReady(ctx: ReviewContext, github: GitHub, repo: string, payload: Payload) {
  const pull = PullSchema.parse(payload.pull_request);
  const { sender } = payload;
  if (sender?.type !== "User" || !sender.id || (sender.id !== pull.user?.id && !owner(ctx, sender))) return;
  // GitHub may hide private org membership on the webhook. Verify the same author on the live PR.
  const live = stranger(pull) && !owner(ctx, pull.user) ? await github.pull(repo, pull.number) : pull;
  if (live.number === pull.number && live.user?.id === pull.user?.id) await firstReview(ctx, repo, live);
}

function mentioned(ctx: ReviewContext, payload: Payload): boolean {
  const name = ctx.settings.mention.trim().replace(/^@/, "");
  const { comment } = payload;
  if (!name || payload.action !== "created" || !comment) return false;
  if (comment.user?.type === "Bot" || comment.user?.login.endsWith("[bot]")) return false;
  const escaped = name.replaceAll(/[^\w-]/g, String.raw`\$&`);
  return new RegExp(String.raw`(?<![\w-])@${escaped}(?![\w-])`, "i").test(comment.body ?? "");
}

function touchedBy(event: string, repo: string, payload: Payload): Touched[] {
  if (event === "issue_comment") return payload.issue?.pull_request ? [{ repo, pr: payload.issue.number }] : [];
  if (event === "check_run" && payload.check_run) {
    const { pull_requests: pulls, head_sha: head } = payload.check_run;
    return pulls.length > 0 ? pulls.map((p) => ({ repo, pr: p.number })) : [{ repo, head }];
  }
  const pull = z.object({ number: z.number() }).safeParse(payload.pull_request);
  return pull.success ? [{ repo, pr: pull.data.number }] : [];
}

/** Acts on one delivery. Returns the PRs it touched. */
export async function handleDelivery(ctx: ReviewContext, github: GitHub, event: string, body: string): Promise<Touched[]> {
  const payload = PayloadSchema.parse(JSON.parse(body));
  const repo = payload.repository?.full_name;
  if (!repo || (ctx.settings.repos.length > 0 && !ctx.settings.repos.includes(repo))) return [];
  if (ctx.settings.skip_repos.some((name) => name.toLowerCase() === repo.toLowerCase())) return touchedBy(event, repo, payload);
  if (event === "pull_request" && FIRST_REVIEW.has(payload.action ?? "")) {
    await onReady(ctx, github, repo, payload);
  } else if (owner(ctx, payload.sender) && (event === "issue_comment" || event === "pull_request_review_comment")) {
    const number = touchedBy(event, repo, payload)[0]?.pr;
    if (number && owner(ctx, payload.comment?.user) && mentioned(ctx, payload)) {
      await firstReview(ctx, repo, await github.pull(repo, number));
    }
  }
  return touchedBy(event, repo, payload);
}
