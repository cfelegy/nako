/** Reviews pull requests: GitHub's webhook starts a review thread, and the thread hears what happens on the PR after. */
import { prKey } from "./start.ts";
import { defineModule } from "../api.ts";
import { type GitHub, GitHubClient, RateLimited } from "./github.ts";
import { logDelivery } from "./log.ts";
import { ReviewSettings } from "./settings.ts";
import { reviewTools } from "./tools.ts";
import { checkWatch, type Watch, Watches } from "./watches.ts";
import { handleDelivery, signed, type Touched } from "./webhook.ts";

const SWEEP_MS = 15 * 60_000;
const DUE_MS = 10_000;
/** A burst of webhooks on one PR is one check. */
const GAP_MS = 60_000;
/** Consecutive failed watch checks before notifying the inbox. */
const READ_FAILS = 3;

export function createReview(github: GitHub) {
  return defineModule({
    name: "review",
    logSource: { id: "github", label: "GitHub" },
    title: "Pull request reviews",
    settings: ReviewSettings,
    tools: (ctx) => reviewTools(ctx, github),
    start: async (ctx) => {
      const watches = new Watches(ctx);
      const checkedAt = new Map<string, number>();
      const due = new Map<string, number>();
      let work: Promise<unknown> = Promise.resolve();
      let stopped = false;

      const check = async (list: Watch[]) => {
        const unread: string[] = [];
        for (const listed of list) {
          if (stopped) return;
          const watch = await watches.get(listed.repo, listed.pr);
          if (!watch) continue;
          const key = prKey(watch.repo, watch.pr);
          checkedAt.set(key, Date.now());
          let problem: string | null;
          let limited = false;
          try {
            problem = await checkWatch(ctx, github, watch, Date.now());
          } catch (error) { // one unreadable PR must not stop the others
            problem = error instanceof Error ? error.message : String(error);
            limited = error instanceof RateLimited;
          }
          const fails = problem ? watch.read_fails + 1 : 0;
          if (fails !== watch.read_fails) await watches.update(watch, (live) => { live.read_fails = fails; });
          if (fails === READ_FAILS) unread.push(`${key}: ${problem?.slice(-160)}`);
          if (limited) break;
        }
        if (unread.length > 0) await ctx.notify(`Review follow-ups: couldn't read ${unread.length === 1 ? "a PR" : `${unread.length} PRs`} ${READ_FAILS} times in a row, still retrying. ${unread[0]}`);
      };
      /** Checks run one at a time, so two can't report the same thing. */
      const run = (list: () => Promise<Watch[]>) => {
        const next = work.catch(() => undefined).then(async () => check(await list()));
        work = next;
        return next;
      };

      ctx.webhook("github", async (request) => {
        const body = await request.text();
        const secret = ctx.secret(ctx.settings.webhook_secret);
        if (!secret || !signed(secret, body, request.headers.get("x-hub-signature-256"))) return new Response("Bad signature", { status: 401 });
        const event = request.headers.get("x-github-event") ?? "";
        let touched: Touched[];
        try {
          touched = await handleDelivery(ctx, github, event, body);
        } finally { // last, so the row for a PR that just opened knows its review thread
          await logDelivery(ctx, event, request.headers.get("x-github-delivery") ?? crypto.randomUUID(), body).catch((error: unknown) => console.error("modules: couldn't log a GitHub event:", error));
        }
        if (touched.length > 0) {
          for (const watch of await watches.list()) {
            if (!touched.some((t) => t.repo === watch.repo && (t.pr === watch.pr || t.head === watch.head))) continue;
            const key = prKey(watch.repo, watch.pr);
            if (!due.has(key)) due.set(key, Math.max(Date.now(), (checkedAt.get(key) ?? 0) + GAP_MS));
          }
        }
        return new Response("ok");
      });
      ctx.every(DUE_MS, async () => {
        const ready = [...due].filter(([, at]) => at <= Date.now()).map(([key]) => key);
        if (ready.length === 0) return;
        for (const key of ready) due.delete(key);
        await run(async () => (await watches.list()).filter((w) => ready.includes(prKey(w.repo, w.pr))));
      });
      ctx.every(SWEEP_MS, () => run(() => watches.list()));
      return { stop: () => { stopped = true; } };
    },
  });
}

export const review = createReview(new GitHubClient());
