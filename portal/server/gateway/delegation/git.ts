import { sign } from "node:crypto";
import { z } from "zod";
import type { Delegation } from "./types.ts";

const Sha = z.string().regex(/^[a-f0-9]{40}$/);
const GitObject = z.object({ sha: Sha });
export const Path = z.string().max(240).regex(/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:py|ts|tsx|js|jsx|rs|go|java|kt|rb|css|html|md)$/);
const maxBytes = 64 * 1024;
export const sourceText = (limit = maxBytes) => z.string().max(limit).refine(value => Buffer.byteLength(value) <= limit &&
  !/\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}/.test(value));
const SourceFile = z.strictObject({ path: Path, content: sourceText() });
type Target = { repo: string; id: number; installation: number };
type Grant = Target & { base: string; sha: string };
export type GitFetch = (url: string, init: RequestInit) => Promise<Response>;
const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");

// Some vault imports fold a PEM into one line.
function pem(key: string) {
  return key.replace(/(-----BEGIN (?:RSA )?PRIVATE KEY-----)([\s\w+/=]+)(-----END (?:RSA )?PRIVATE KEY-----)/,
    (_, start, data: string, end) => [start, ...(data.replace(/\s/g, "").match(/.{1,64}/g) ?? []), end].join("\n"));
}

export function github(ctx: Delegation, request: GitFetch = fetch, app?: { app_id: number; key: string }) {
  async function send(token: string, route: string, body?: object): Promise<unknown> {
    await ctx.check();
    const response = await request(`https://api.github.com${route}`, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "nako", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status !== (body ? 201 : 200)) throw Error();
    return response.json();
  }

  // Use a distinct, single-repo installation token for each side. Never consult gh or the environment.
  return async (target: Target, permissions: Record<string, string>) => {
    const vault = ctx.runtime.vault();
    const iss = app ? String(app.app_id) : vault.get("DELEGATED_GITHUB_APP_ID");
    const privateKey = vault.get(app?.key ?? "DELEGATED_GITHUB_PRIVATE_KEY");
    if (!iss || !privateKey) throw Error();
    const now = Math.floor(Date.now() / 1000);
    const data = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss, iat: now - 60, exp: now + 300 })}`;
    const jwt = `${data}.${sign("RSA-SHA256", Buffer.from(data), app ? pem(privateKey) : privateKey).toString("base64url")}`;
    const result = await send(jwt, `/app/installations/${target.installation}/access_tokens`, { repository_ids: [target.id], permissions });
    const { token, permissions: issued } = z.object({
      permissions: z.record(z.string(), z.string()),
      token: z.string().startsWith("ghs_"),
      repositories: z.tuple([z.object({ id: z.literal(target.id), full_name: z.literal(target.repo) })]),
    }).parse(result);
    const allowed: Record<string, string> = { metadata: "read", ...permissions };
    if (Object.entries(issued).some(([key, value]) => allowed[key] !== value) ||
        Object.entries(permissions).some(([key, value]) => issued[key] !== value)) throw Error();
    return (route: string, body?: object) => send(token, `/repos/${target.repo}${route}`, body);
  };
}

type Api = (route: string, body?: object) => Promise<unknown>;
export async function branchTip(base: Api, branch: string) {
  const ref = await base(`/git/ref/heads/${branch}`);
  return z.object({ ref: z.literal(`refs/heads/${branch}`), object: z.object({ type: z.literal("commit"), sha: Sha }) }).parse(ref).object.sha;
}

async function pinned(base: Api, scope: Pick<Grant, "base" | "sha">) {
  if (await branchTip(base, scope.base) !== scope.sha) throw Error();
}

export function privateRepo(id: number, branch: string) {
  return z.object({
    id: z.literal(id), private: z.literal(true), visibility: z.literal("private"), default_branch: z.literal(branch),
  });
}

export async function sourceTree(base: Api, sha: string) {
  const commit = z.object({ sha: z.literal(sha), tree: GitObject }).parse(await base(`/git/commits/${sha}`));
  const { tree } = z.object({
    truncated: z.literal(false), tree: z.array(GitObject.extend({ path: z.string(), mode: z.string(), type: z.string(), size: z.number().optional() })),
  }).parse(await base(`/git/trees/${commit.tree.sha}?recursive=1`));
  return { tree, treeSha: commit.tree.sha };
}

export const sourceLimit = 256 * 1024;
const SourceText = sourceText(sourceLimit);
const edit = z.strictObject({ path: Path, before: z.string().min(1).max(8192), after: z.string().max(16384) });
export const Proposal = z.strictObject({
  title: z.string().trim().min(1).max(100).regex(/^[\w .,():+/-]+$/),
  edits: z.array(edit).min(1).max(20),
});

export function applyEdits(ctx: Delegation, originals: Map<string, string>, proposal: z.infer<typeof Proposal>) {
  const files = new Map<string, string>();
  const vault = ctx.runtime.vault();
  if (vault.redact(proposal.title) !== SourceText.parse(proposal.title)) throw Error();
  for (const { path, before, after } of proposal.edits) {
    const text = files.get(path) ?? originals.get(path);
    if (!text || before === after || !text.includes(before) || text.indexOf(before) !== text.lastIndexOf(before)) throw Error();
    const content = SourceText.parse(text.replace(before, () => after));
    if (!content.trim() || vault.redact(content) !== content) throw Error();
    files.set(path, content);
  }
  if (files.size > 8) throw Error();
  return Array.from(files, ([path, content]) => {
    if (content === originals.get(path)) throw Error();
    return { path, content };
  });
}

function sharedSource(path: string, roots: string[]) {
  return roots.some(root => path.startsWith(root)) && Path.safeParse(path).success && !/\.(?:config\.[^.]+|md)$/i.test(path);
}

export function sourcePaths(tree: Awaited<ReturnType<typeof sourceTree>>["tree"], roots: string[]) {
  return new Map(tree.filter(entry => entry.type === "blob" && entry.mode === "100644" && (entry.size ?? Infinity) <= sourceLimit &&
    sharedSource(entry.path, roots))
    .map(entry => [entry.path, entry.sha]));
}

export async function readBlob(ctx: Delegation, base: Api, sha: string, limit = maxBytes) {
  const blob = z.object({ encoding: z.literal("base64"), content: z.string() }).parse(await base(`/git/blobs/${sha}`));
  const content = sourceText(limit).parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(blob.content, "base64")));
  if (ctx.runtime.vault().redact(content) !== content) throw Error();
  return content;
}

export async function publishPull(ctx: Delegation, upstream: Api, fork: Api, scope: Pick<Grant, "repo" | "base" | "sha" | "id">,
  target: Pick<Grant, "repo" | "id">, treeSha: string, files: z.infer<typeof SourceFile>[], key: string, title: string, draft: boolean) {
  const { requester, sessionId, runtime: { store } } = ctx;
  const { repo, base, id } = scope;
  const paths = files.map(file => file.path);
  await pinned(upstream, scope);
  // One atomic claim across gateways. A lost response leaves the intent for manual reconciliation, never a second dispatch.
  const branch = `delegated/${crypto.randomUUID()}`;
  const intent = { requester, sessionId, repo, id, base, parent: scope.sha, fork: target.repo, branch, paths, at: Date.now() };
  await ctx.checkWrite?.();
  await ctx.check();
  const claim = await store.db.insertInto("kv").values({ key, value: JSON.stringify(intent) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  if (!claim) throw Error();
  const tree = GitObject.parse(await fork("/git/trees", {
    base_tree: treeSha, tree: files.map(({ path, content }) => ({ path, content, type: "blob", mode: "100644" })),
  }));
  // A draft still triggers Actions. Same-repo proposals must wait for a human-reviewed commit to run push/PR CI.
  const message = target.id === id ? `${title}\n\n[skip ci]` : title;
  const commit = GitObject.parse(await fork("/git/commits", { tree: tree.sha, parents: [scope.sha], message }));
  await ctx.checkWrite?.();
  const ref = `refs/heads/${branch}`;
  z.object({ ref: z.literal(ref), object: z.object({ sha: z.literal(commit.sha) }) }).parse(await fork("/git/refs", { ref, sha: commit.sha }));
  await pinned(upstream, scope);
  await ctx.checkWrite?.();
  const pull = z.object({
    number: z.int().positive(), draft: z.literal(draft), state: z.literal("open"),
    head: z.object({ repo: z.object({ id: z.literal(target.id) }), ref: z.literal(branch), sha: z.literal(commit.sha) }),
    base: z.object({ repo: z.object({ id: z.literal(id) }), ref: z.literal(base), sha: z.literal(scope.sha) }),
  }).parse(await upstream("/pulls", {
    title, base, head: target.id === id ? branch : `${target.repo.split("/")[0]}:${branch}`, draft, maintainer_can_modify: false,
    body: "Untrusted proposal from a delegated chat. Review before running any code or enabling automation." +
      (target.id === id ? " Push a reviewed commit without the skip directive to start CI." : ""),
  }));
  const result = { pr: pull.number, sha: commit.sha };
  await store.setKv(key, JSON.stringify({ ...intent, ...result }));
  return result;
}
