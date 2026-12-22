/** Read GitHub with the `gh` account. Cached REST reads use ETags so unchanged pages can return 304. */
import { z } from "zod";

const API = "https://api.github.com";
const CACHED = 500;
const RETRY_MS = 5_000;

export class RateLimited extends Error {}

const Login = z.object({ id: z.int().positive().optional(), login: z.string(), type: z.string().optional() }).nullish();
/** Webhook associations can hide private membership. Recheck uncertain authors on the live PR. */
const Association = z.string().optional();
export const PullSchema = z.object({
  number: z.number(), title: z.string(), html_url: z.string(), state: z.string(), draft: z.boolean().default(false), merged: z.boolean().optional(),
  mergeable_state: z.string().optional(),
  user: Login, author_association: Association, head: z.object({ sha: z.string(), ref: z.string() }), base: z.object({ ref: z.string() }),
});
export type Pull = z.infer<typeof PullSchema>;
export const ItemSchema = z.object({
  id: z.number(), user: Login, author_association: Association, body: z.string().nullish(), html_url: z.string().default(""), state: z.string().optional(),
  created_at: z.string().optional(), submitted_at: z.string().nullish(), commit_id: z.string().nullish(),
});
export type Item = z.infer<typeof ItemSchema>;
export type Check = { name: string; bucket: "pass" | "fail" | "pending" | "skipped"; at: string };

export type GitHub = {
  pull(repo: string, number: number): Promise<Pull>;
  comments(repo: string, number: number): Promise<Item[]>;
  replies(repo: string, number: number): Promise<Item[]>;
  reviews(repo: string, number: number): Promise<Item[]>;
  checks(repo: string, number: number): Promise<Check[]>;
};

const ContextSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("CheckRun"), name: z.string(), status: z.string(), conclusion: z.string().nullable(), startedAt: z.string().nullable(), completedAt: z.string().nullable(),
    checkSuite: z.object({ workflowRun: z.object({ event: z.string(), workflow: z.object({ name: z.string() }) }).nullable() }).nullable(),
  }),
  z.object({ kind: z.literal("StatusContext"), context: z.string(), state: z.string(), createdAt: z.string() }),
]);
const ChecksSchema = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ commits: z.object({ nodes: z.array(z.object({ commit: z.object({
  statusCheckRollup: z.object({ contexts: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(ContextSchema) }) }).nullable(),
}) })) }) }) }) }) });

const CHECKS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{kind:__typename
...on CheckRun{name status conclusion startedAt completedAt checkSuite{workflowRun{event workflow{name}}}}
...on StatusContext{context state createdAt}}}}}}}}}}`;

function bucketOf(result: string): Check["bucket"] {
  if (result === "SUCCESS") return "pass";
  if (result === "SKIPPED" || result === "NEUTRAL") return "skipped";
  if (result === "PENDING" || result === "EXPECTED") return "pending";
  return "fail";
}

/** The newest run of each check; a check is named by its workflow and event too, as `gh pr checks` does. */
function latest(nodes: z.infer<typeof ContextSchema>[]): Check[] {
  const found = new Map<string, Check & { started: string }>();
  for (const node of nodes) {
    const run = node.kind === "CheckRun" ? node.checkSuite?.workflowRun : null;
    const check = node.kind === "CheckRun"
      ? { name: node.name, bucket: node.status === "COMPLETED" ? bucketOf(node.conclusion ?? "") : "pending" as const, at: node.completedAt ?? "", started: node.startedAt ?? "" }
      : { name: node.context, bucket: bucketOf(node.state), at: node.createdAt, started: node.createdAt };
    const key = JSON.stringify([check.name, run?.workflow.name, run?.event]);
    const known = found.get(key);
    if (!known || check.started >= known.started) found.set(key, check);
  }
  return [...found.values()].map(({ name, bucket, at }) => ({ name, bucket, at }));
}

export class GitHubClient implements GitHub {
  readonly #cache = new Map<string, { etag: string; body: unknown; next: string | null }>();
  #token: string | null = null;

  async pull(repo: string, number: number) {
    return PullSchema.parse((await this.#get(`/repos/${repo}/pulls/${number}`)).body);
  }

  comments(repo: string, number: number) { return this.#pages(`/repos/${repo}/issues/${number}/comments`); }
  replies(repo: string, number: number) { return this.#pages(`/repos/${repo}/pulls/${number}/comments`); }
  reviews(repo: string, number: number) { return this.#pages(`/repos/${repo}/pulls/${number}/reviews`); }

  async checks(repo: string, number: number) {
    const [owner, name] = repo.split("/");
    const nodes: z.infer<typeof ContextSchema>[] = [];
    for (let after: string | null = null; ;) {
      const response: Response = await this.#fetch(`${API}/graphql`, { method: "POST", body: JSON.stringify({ query: CHECKS_QUERY, variables: { owner, name, number, after } }) });
      const contexts = ChecksSchema.parse(await response.json()).data.repository.pullRequest.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
      nodes.push(...(contexts?.nodes ?? []));
      if (!contexts?.pageInfo.hasNextPage) return latest(nodes);
      after = contexts.pageInfo.endCursor;
    }
  }

  async #pages(path: string): Promise<Item[]> {
    const items: Item[] = [];
    for (let url: string | null = `${path}?per_page=100`; url;) {
      const page: { body: unknown; next: string | null } = await this.#get(url);
      items.push(...z.array(ItemSchema).parse(page.body));
      url = page.next;
    }
    return items;
  }

  async #get(path: string) {
    const url = path.startsWith("http") ? path : API + path;
    const cached = this.#cache.get(url);
    const response = await this.#fetch(url, { headers: cached ? { "If-None-Match": cached.etag } : {} });
    if (cached && response.status === 304) return cached;
    const next = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1] ?? null;
    const page = { etag: response.headers.get("etag") ?? "", body: await response.json() as unknown, next };
    this.#cache.delete(url);
    this.#cache.set(url, page);
    if (this.#cache.size > CACHED) this.#cache.delete(this.#cache.keys().next().value!);
    return page;
  }

  async #fetch(url: string, init: { method?: string; body?: string; headers?: Record<string, string> }, retry = true): Promise<Response> {
    const again = async () => { await Bun.sleep(RETRY_MS); return this.#fetch(url, init, false); };
    let response: Response;
    try {
      response = await fetch(url, {
        ...init, signal: AbortSignal.timeout(60_000),
        headers: { Accept: "application/vnd.github+json", "User-Agent": "nako", Authorization: `Bearer ${await this.#auth()}`, ...init.headers },
      });
    } catch (error) {
      if (retry) return again();
      throw error;
    }
    if (response.ok || response.status === 304) return response;
    const text = (await response.text()).slice(0, 300);
    if (response.status === 429 || (response.status === 403 && /rate limit/i.test(text))) throw new RateLimited(`GitHub rate limit: ${text}`);
    if (response.status === 401) this.#token = null;
    if (retry && (response.status >= 500 || response.status === 401)) return again();
    throw new Error(`GitHub answered ${response.status} for ${url}: ${text}`);
  }

  async #auth(): Promise<string> {
    if (this.#token) return this.#token;
    const run = Bun.spawn([Bun.which("gh") ?? "/usr/bin/gh", "auth", "token"], { stdout: "pipe", stderr: "pipe" });
    const token = (await new Response(run.stdout).text()).trim();
    if (await run.exited !== 0 || !token) throw new Error("gh isn't signed in to GitHub");
    this.#token = token;
    return token;
  }
}
