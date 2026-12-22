import { z } from "zod";
import { prKey } from "./start.ts";
import { defineTool, type RegisteredTool } from "../api.ts";
import type { GitHub } from "./github.ts";
import { ciNews, dismissedKeys, type ReviewContext, Watches } from "./watches.ts";

const PR = { repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("owner/name"), pr: z.number().int().positive() };

export function reviewTools(ctx: ReviewContext, github: GitHub): RegisteredTool[] {
  const watches = new Watches(ctx);
  return [
    defineTool({
      name: "review_watch",
      description: "Watch a PR this thread has reviewed. Automatic reviews re-review eligible new heads. Other watches, replies, change requests, dismissals and CI problems only post notifications. Approvals stay silent. The watch ends at merge or close. Call it again after every review or new ask. Pass the slack fields to be notified of Slack DM replies too.",
      parameters: z.object({
        ...PR,
        ask: z.string().min(1).describe("What you're waiting for and what you'll do when it arrives"),
        session: z.string().optional().describe("Portal thread that owns the review; defaults to this chat"),
        since: z.string().optional().describe("ISO time of the posted review; defaults to now"),
        wait_ci: z.boolean().optional().describe("Also report green CI and the current result if already finished. Only for an explicit CI wait."),
        notify_close: z.boolean().optional().describe("Report merge or closure only if someone needs a follow-up then"),
        slack_channel: z.string().optional(), slack_user: z.string().optional(), slack_ts: z.string().optional(),
      }),
      execute: async ({ repo, pr, ask, session, since, wait_ci: waitCi, ...options }, call) => {
        if (call.work?.accounts.github) return { error: "This watch uses the shared GitHub login. Use gh in a background terminal instead." };
        const owner = session ?? call.sessionId;
        if (!(await ctx.isThread(owner))) return { error: `${owner} isn't a portal thread, so it can't take messages. Pass \`session\` with the portal thread that owns the review.` };
        const pull = await github.pull(repo, pr);
        const old = dismissedKeys(await github.reviews(repo, pr), ctx.settings);
        if (!waitCi) old.push(...ciNews(pull, await github.checks(repo, pr), [], ctx.settings).map((n) => n.key));
        // Watching again keeps what was already reported, so old dismissals and CI results don't come back.
        const before = await watches.get(repo, pr);
        const carried = (before?.seen ?? []).filter((key) => !(waitCi && key.startsWith(`ci:${pull.head.sha}`)));
        await watches.put({
          repo, pr, session: owner, ask, head: pull.head.sha, draft: pull.draft, added: Date.now() / 1000,
          since: since ?? `${new Date().toISOString().slice(0, 19)}Z`, wait_ci: waitCi, ...options,
          seen: [...new Set([...carried, ...old])].toSorted(), checks: before?.checks ?? [], read_fails: 0,
        });
        return { watching: prKey(repo, pr), head: pull.head.sha };
      },
    }),
    defineTool({
      name: "review_done",
      description: "Stop watching a PR. Only for a PR someone else took over; a merged or closed one stops by itself.",
      parameters: z.object(PR),
      execute: async ({ repo, pr }) => {
        const watched = await watches.get(repo, pr);
        await watches.remove(repo, pr);
        return { removed: watched !== null };
      },
    }),
    defineTool({
      name: "review_list",
      description: "List the PRs being watched, the thread that owns each one, and what it's waiting for.",
      parameters: z.object({}),
      execute: async () => ({ watching: (await watches.list()).map(({ repo, pr, session, head, ask }) => ({ pr: prKey(repo, pr), session, head, ask })) }),
    }),
  ];
}
