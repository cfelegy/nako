import { BadRequestError, isRecord } from "./errors.ts";

const PR_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const PR_KEY_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

export type PrRef = [string, number, string];

/** Parse a PR reference from an object, URL, or `owner/repo#123` string -> [repo, number, url]. */
export function parsePrRef(value: unknown): PrRef {
  if (isRecord(value)) {
    const rawUrl = typeof value.url === "string" ? value.url.trim() : "";
    const rawPr = typeof value.pr === "string" ? value.pr.trim() : "";
    const repo = typeof value.repo === "string" ? value.repo.trim() : "";
    if (repo && value.number !== null && value.number !== undefined) return validatedRef(repo, value.number);
    if (rawPr) return parsePrRef(rawPr);
    if (rawUrl) return parsePrRef(rawUrl);
    throw new BadRequestError("Provide repo + number, pr ('owner/repo#123'), or a GitHub PR url");
  }
  const text = typeof value === "string" ? value.trim() : "";
  const urlMatch = PR_URL_RE.exec(text);
  if (urlMatch) return validatedRef(urlMatch[1]!, Number(urlMatch[2]));
  const keyMatch = PR_KEY_RE.exec(text);
  if (keyMatch) return validatedRef(keyMatch[1]!, Number(keyMatch[2]));
  throw new BadRequestError("PR must be 'owner/repo#123' or a GitHub pull request URL");
}

function validatedRef(repo: string, number: unknown): PrRef {
  const slash = repo.indexOf("/");
  const name = slash < 0 ? "" : repo.slice(slash + 1);
  if (!REPO_RE.test(repo) || name === "." || name === ".." || name.includes("..")) {
    throw new BadRequestError(`Invalid repo ${JSON.stringify(repo)}; expected 'owner/repo'`);
  }
  if (typeof number === "boolean") throw new BadRequestError("PR number must be a positive integer");
  const num = typeof number === "number" ? number : typeof number === "string" && /^\d+$/.test(number.trim()) ? Number(number.trim()) : NaN;
  if (!Number.isSafeInteger(num) || num <= 0) throw new BadRequestError("PR number must be a positive integer");
  return [repo, num, `https://github.com/${repo}/pull/${num}`];
}
