import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isContentResult } from "../tools/registry.ts";
import { toolFailure } from "../tools/failure.ts";
import type { AgentToolHost, ToolSchemaSpec } from "./types.ts";

export type AgyToolTurn = { host?: AgentToolHost; signal: AbortSignal };

/** agy keeps only the head and tail of a tool result over 10,240 bytes, so longer text goes out in pages. */
const PAGE_BYTES = 8_000;
const KEPT_RESULTS = 32;

export const RESULT_PAGE_TOOL: ToolSchemaSpec = {
  name: "result_page",
  description: "Read another page of a tool result that was too long to return at once.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" }, page: { type: "integer", minimum: 1 } },
    required: ["id", "page"],
  },
};

/** Splits on a line break where one is near, and never inside a character. */
function pagesOf(text: string): string[] {
  const bytes = Buffer.from(text);
  const pages: string[] = [];
  let start = 0;
  while (bytes.length - start > PAGE_BYTES) {
    let end = start + PAGE_BYTES;
    while ((bytes[end]! & 0xc0) === 0x80) end--;
    const line = bytes.lastIndexOf(10, end - 1);
    if (line >= start + PAGE_BYTES / 2) end = line + 1;
    pages.push(bytes.toString("utf8", start, end));
    start = end;
  }
  pages.push(bytes.toString("utf8", start));
  return pages;
}

function pageText(id: string, pages: string[], page: number): string {
  const next = page < pages.length
    ? `The rest is not shown. Call result_page with {"id":"${id}","page":${page + 1}} for the next page.`
    : "End of result.";
  return `${pages[page - 1]}\n\n[page ${page} of ${pages.length}. ${next}]`;
}

function textResponse(value: string, isError = false): Response {
  return Response.json({ content: [{ type: "text", text: value }], isError });
}

/** Long results one conversation can still page through, oldest dropped first. */
class LongResults {
  readonly #kept = new Map<string, string[]>();
  #count = 0;

  /** The result itself when it fits, otherwise its first page. */
  first(whole: string): string {
    const pages = pagesOf(whole);
    if (pages.length === 1) return whole;
    const id = `r${++this.#count}`;
    this.#kept.set(id, pages);
    if (this.#kept.size > KEPT_RESULTS) this.#kept.delete(this.#kept.keys().next().value!);
    return pageText(id, pages, 1);
  }

  page(args: { id?: unknown; page?: unknown } | undefined): Response {
    const id = String(args?.id);
    const pages = this.#kept.get(id);
    if (!pages) return textResponse("That result is no longer kept. Call the original tool again.", true);
    const page = Number(args?.page);
    if (!Number.isInteger(page) || page < 1 || page > pages.length) return textResponse(`This result has pages 1 to ${pages.length}.`, true);
    return textResponse(pageText(id, pages, page));
  }
}

function resultResponse(name: string, value: unknown, long: LongResults): Response {
  const isError = toolFailure(name, value) !== null;
  if (!isContentResult(value)) return textResponse(long.first(typeof value === "string" ? value : (JSON.stringify(value) ?? "")), isError);
  if (value.content.some((p) => p.type === "image")) {
    const content = value.content.map((p) => (p.type === "text" ? p : { type: "image", mimeType: p.mimeType, data: p.base64 }));
    return Response.json({ content, isError });
  }
  return textResponse(long.first(value.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")), isError);
}

/**
 * Each ACP process gets a private MCP server. A process outlives one turn, so tool calls only run
 * against the turn active at that moment; listing tools also succeeds during session startup and
 * between turns, when agy inspects the server before session/prompt arrives.
 */
export function serveAgyTools(currentTurn: () => AgyToolTurn | undefined, tools: ToolSchemaSpec[]) {
  const token = randomBytes(32).toString("hex");
  const long = new LongResults();
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 403 });
      const turn = currentTurn();
      if (request.method === "GET") {
        const listed = turn && !turn.signal.aborted ? turn.host?.tools : undefined;
        return Response.json({ tools: [...(listed ?? tools), RESULT_PAGE_TOOL] });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (!turn?.host || turn.signal.aborted) return new Response(null, { status: 403 });
      const { host, signal } = turn;
      const { name, arguments: args } = await request.json();
      if (name === RESULT_PAGE_TOOL.name) return long.page(args);
      if (!host.tools.some((tool) => tool.name === name)) return textResponse("Tool unavailable for this turn", true);
      return resultResponse(name, await host.execute(name, args ?? {}, signal), long);
    },
  });
  return {
    config: {
      name: "nako",
      command: process.execPath,
      args: [fileURLToPath(new URL("./agy-mcp-stdio.ts", import.meta.url))],
      env: [
        { name: "NAKO_TOOL_ENDPOINT", value: listener.url.href },
        { name: "NAKO_TOOL_TOKEN", value: token },
      ],
    },
    close: () => listener.stop(true),
  };
}
