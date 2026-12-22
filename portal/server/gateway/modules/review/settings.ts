import { z } from "zod";

const DEFAULT_BRIEF = `Automatic review: {repo}#{number} by {author} (head {head}). {url}

Read the live PR first; if it's a draft, closed, or already reviewed on this head, stop. Review it and post one review on GitHub. Then call review_watch with what you're waiting for, so this thread hears when the author answers, pushes, or CI has a problem.`;

const names = (fallback: string[]) => z.array(z.string()).default(fallback);

export const ReviewSettings = z.object({
  webhook_secret: z.string({ error: "Pick a secret" }).min(1, "Pick a secret").meta({ label: "Webhook secret", kind: "secret" }),
  preset: z.string({ error: "Pick a preset" }).min(1, "Pick a preset").meta({ label: "Preset", kind: "preset" }),
  repos: names([]).meta({ label: "Only these repos", kind: "list" }),
  skip_repos: names([]).meta({ label: "Skip repos", kind: "list" }),
  mention: z.string().default("").meta({ label: "Tag that asks for a review", kind: "text" }),
  skip_authors: names([]).meta({ label: "Skip authors", kind: "list" }),
  skip_bases: names(["main", "master", "production"]).meta({ label: "Skip releases into", kind: "list" }),
  skip_heads: names(["develop", "staging"]).meta({ label: "Skip releases from", kind: "list" }),
  me: names([]).meta({ label: "Nako's accounts", kind: "list" }),
  owner_id: z.string().regex(/^([1-9]\d*)?$/).default("").meta({ label: "GitHub owner ID for automatic reviews", kind: "text" }),
  allowed_bots: names([]).meta({ label: "Bots to listen to", kind: "list" }),
  ignored_checks: names([]).meta({ label: "Checks to ignore", kind: "list" }),
  slack_replies: z.boolean().default(true).meta({ label: "Read Slack replies", kind: "switch" }),
  max_age_days: z.number().positive().default(60).meta({ label: "Stop watching after (days)", kind: "number" }),
  give_up_after_minutes: z.number().positive().default(60).meta({ label: "Retry a thread for (minutes)", kind: "number" }),
  brief: z.string().min(1, "Write a brief").default(DEFAULT_BRIEF).meta({ label: "Review brief", kind: "longtext" }),
});
export type ReviewSettings = z.output<typeof ReviewSettings>;
