import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defineTool, errorMessage, type RegisteredTool } from "./registry.ts";
import { headTail, run, scratchDir, spill, which } from "./shared.ts";

export type SearchResult = { url: string; title: string; description: string };
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function decodeEntities(text: string): string {
  return text.replaceAll(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

function stripTags(html: string): string {
  return decodeEntities(html.replaceAll(/<[^>]+>/g, "")).replaceAll(/\s+/g, " ").trim();
}

/** Converts an HTML page to readable markdown: drops chrome (scripts, nav, footers), keeps structure and links. */
export function htmlToMarkdown(html: string, baseUrl?: string): { title: string; markdown: string } {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
  let body = /<main[\s\S]*?<\/main>/i.exec(html)?.[0] ?? /<article[\s\S]*?<\/article>/i.exec(html)?.[0] ?? /<body[\s\S]*<\/body>/i.exec(html)?.[0] ?? html;
  body = body
    .replaceAll(/<!--[\s\S]*?-->/g, "")
    .replaceAll(/<(script|style|noscript|svg|nav|footer|header|aside|form|iframe|template)\b[\s\S]*?<\/\1>/gi, "");
  const abs = (href: string) => {
    try {
      return baseUrl ? new URL(href, baseUrl).toString() : href;
    } catch {
      return href;
    }
  };
  const attr = (tag: string, name: string) => decodeEntities(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1] ?? "");
  body = body
    .replaceAll(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, code: string) => `\n\n\`\`\`\n${decodeEntities(code.replaceAll(/<[^>]+>/g, ""))}\n\`\`\`\n\n`)
    .replaceAll(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, t: string) => `\n\n${"#".repeat(Number(n))} ${stripTags(t)}\n\n`)
    .replaceAll(/<img\b[^>]*>/gi, (tag) => {
      const alt = attr(tag, "alt");
      return alt ? `[IMAGE: ${alt}]` : "";
    })
    .replaceAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, text: string) => {
      const label = stripTags(text);
      const href = attr(attrs, "href");
      if (!label) return "";
      if (!href || href.startsWith("#") || href.startsWith("javascript:")) return label;
      return `[${label}](${abs(href)})`;
    })
    .replaceAll(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, text: string) => `**${stripTags(text)}**`)
    .replaceAll(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, text: string) => `*${stripTags(text)}*`)
    .replaceAll(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, text: string) => `\`${stripTags(text)}\``)
    .replaceAll(/<li\b[^>]*>/gi, "\n- ")
    .replaceAll(/<br\s*\/?>/gi, "\n")
    .replaceAll(/<\/(p|div|section|ul|ol|table|tr|blockquote)>/gi, "\n\n")
    .replaceAll(/<\/t[dh]>/gi, " | ")
    .replaceAll(/<[^>]+>/g, "");
  const markdown = decodeEntities(body)
    .split("\n")
    .map((l) => l.replaceAll(/[ \t]+/g, " ").trimEnd())
    .join("\n")
    .replaceAll(/\n\s*\n(\s*\n)+/g, "\n\n")
    .trim();
  return { title, markdown };
}

export type WebDeps = {
  rootHome: string;
  env?: Record<string, string | undefined>;
  fetch?: Fetch;
};

async function searchBrave(f: Fetch, key: string, q: string, limit: number): Promise<SearchResult[]> {
  const res = await f(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${limit}`, {
    headers: { Accept: "application/json", "X-Subscription-Token": key },
  });
  if (!res.ok) throw new Error(`Brave search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { web?: { results?: Array<{ url: string; title: string; description?: string }> } };
  return (body.web?.results ?? []).map((r) => ({ url: r.url, title: stripTags(r.title), description: stripTags(r.description ?? "") }));
}

async function searchTavily(f: Fetch, key: string, q: string, limit: number): Promise<SearchResult[]> {
  const res = await f("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: q, max_results: limit }),
  });
  if (!res.ok) throw new Error(`Tavily search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { results?: Array<{ url: string; title: string; content?: string }> };
  return (body.results ?? []).map((r) => ({ url: r.url, title: r.title, description: r.content ?? "" }));
}

async function searchSearxng(f: Fetch, base: string, q: string, limit: number): Promise<SearchResult[]> {
  const url = new URL("/search", base);
  url.searchParams.set("q", q);
  url.searchParams.set("format", "json");
  const res = await f(url.toString(), { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`SearXNG search failed: HTTP ${res.status}`);
  const body = (await res.json()) as { results?: Array<{ url: string; title: string; content?: string }> };
  return (body.results ?? []).slice(0, limit).map((r) => ({ url: r.url, title: r.title, description: r.content ?? "" }));
}

export function parseDuckDuckGo(html: string, limit: number): SearchResult[] {
  const results: SearchResult[] = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const block of blocks) {
    const link = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!link) continue;
    let url = decodeEntities(link[1]!);
    const redirect = /[?&]uddg=([^&]+)/.exec(url);
    if (redirect) url = decodeURIComponent(redirect[1]!);
    if (url.startsWith("//")) url = `https:${url}`;
    if (url.includes("duckduckgo.com/y.js")) continue;
    const snippet = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(a|div|td)>/i.exec(block)?.[1] ?? "";
    results.push({ url, title: stripTags(link[2]!), description: stripTags(snippet) });
    if (results.length >= limit) break;
  }
  return results;
}

async function searchDuckDuckGo(f: Fetch, q: string, limit: number): Promise<SearchResult[]> {
  const res = await f(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`DuckDuckGo search failed: HTTP ${res.status}`);
  return parseDuckDuckGo(await res.text(), limit);
}

export function createWebTools(deps: WebDeps): RegisteredTool[] {
  const f: Fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const env = () => deps.env ?? process.env;

  const webSearch = defineTool({
    name: "web_search",
    description:
      "Search the web: returns titles, URLs and snippets. Uses Brave, Tavily or SearXNG when configured (BRAVE_API_KEY, TAVILY_API_KEY, SEARXNG_URL), else DuckDuckGo.",
    parameters: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(50).default(5) }),
    execute: async ({ query, limit }) => {
      const e = env();
      const providers: Array<[string, () => Promise<SearchResult[]>]> = [];
      if (e.BRAVE_API_KEY) providers.push(["brave", () => searchBrave(f, e.BRAVE_API_KEY!, query, limit)]);
      if (e.TAVILY_API_KEY) providers.push(["tavily", () => searchTavily(f, e.TAVILY_API_KEY!, query, limit)]);
      if (e.SEARXNG_URL) providers.push(["searxng", () => searchSearxng(f, e.SEARXNG_URL!, query, limit)]);
      providers.push(["duckduckgo", () => searchDuckDuckGo(f, query, limit)]);
      const errors: string[] = [];
      for (const [name, search] of providers) {
        try {
          return { provider: name, data: { web: (await search()).slice(0, limit) } };
        } catch (err) {
          errors.push(`${name}: ${errorMessage(err)}`);
        }
      }
      return { error: `Every search provider failed. ${errors.join("; ")}` };
    },
  });

  const extractOne = async (url: string, charLimit: number) => {
    try {
      const res = await f(url, { headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, redirect: "follow" });
      if (!res.ok) return { url, title: "", content: "", error: `HTTP ${res.status}` };
      const type = res.headers.get("content-type") ?? "";
      let title = "";
      let text: string;
      if (type.includes("pdf") || url.toLowerCase().endsWith(".pdf")) {
        if (!which("pdftotext")) return { url, title, content: "", error: "PDF needs pdftotext (poppler-utils)" };
        const pdf = join(scratchDir(deps.rootHome), `web-${Date.now()}.pdf`);
        writeFileSync(pdf, Buffer.from(await res.arrayBuffer()));
        const out = await run(["pdftotext", "-layout", pdf, "-"], { timeoutMs: 60_000 });
        if (out.exitCode !== 0) return { url, title, content: "", error: `pdftotext failed: ${out.stderr.trim()}` };
        text = out.stdout;
      } else if (type.includes("html") || type === "") {
        const page = htmlToMarkdown(await res.text(), res.url || url);
        title = page.title;
        text = page.markdown;
      } else {
        text = await res.text();
      }
      if (text.length > charLimit) {
        const path = spill(deps.rootHome, "web-extract", text);
        return {
          url,
          title,
          content: headTail(text, charLimit, `\n[full text (${text.length} chars) saved to ${path}; page through it with read_file]`).text,
          error: null,
          full_text_path: path,
        };
      }
      return { url, title, content: text, error: null };
    } catch (err) {
      return { url, title: "", content: "", error: errorMessage(err) };
    }
  };

  const webExtract = defineTool({
    name: "web_extract",
    description:
      "Fetch web pages (or PDFs) and return clean markdown. Pages over char_limit are head+tail truncated with the full text saved to a file.",
    parameters: z.object({
      urls: z.array(z.url()).min(1).max(5),
      char_limit: z.number().int().min(2000).default(15_000),
    }),
    execute: async ({ urls, char_limit }) => ({ results: await Promise.all(urls.map((u) => extractOne(u, char_limit))) }),
  });

  return [webSearch, webExtract];
}
