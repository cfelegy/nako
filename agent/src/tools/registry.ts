import { z } from "zod";
import type { ContentPart, ToolContext, ToolDefinition, ToolSchemaSpec } from "../providers/types.ts";

type ToolMetadata = {
  /** Overrides the Zod-derived schema (MCP tools ship their own). */
  jsonSchema?: Record<string, unknown>;
  /** Deferred service schemas need not connect until discovery or use. */
  loadMetadata?: () => Promise<Pick<ToolSchemaSpec, "description" | "inputSchema"> | undefined>;
};
export type RegisteredTool = ToolDefinition & ToolMetadata;

/** A tool result that carries content parts (images) instead of plain JSON. */
export type ContentResult = { content: ContentPart[] };

export function isContentResult(value: unknown): value is ContentResult {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { content?: unknown }).content) &&
    (value as { content: unknown[] }).content.every(
      (p) => typeof p === "object" && p !== null && "type" in p && (p.type === "text" || p.type === "image"),
    )
  );
}

export function defineTool<T extends z.ZodType>(def: ToolDefinition<T> & ToolMetadata): RegisteredTool {
  return def as unknown as RegisteredTool;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const META_TOOLS = new Set(["tool_search", "tool_describe", "tool_call"]);

function schemaTypes(prop: unknown, out = new Set<string>()): Set<string> {
  if (!prop || typeof prop !== "object") return out;
  const p = prop as { type?: string | string[]; anyOf?: unknown[]; oneOf?: unknown[] };
  if (typeof p.type === "string") out.add(p.type);
  else if (Array.isArray(p.type)) for (const t of p.type) if (typeof t === "string") out.add(t);
  for (const branch of [...(p.anyOf ?? []), ...(p.oneOf ?? [])]) schemaTypes(branch, out);
  return out;
}

function parseJsonContainer(value: string, types: Set<string>): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    if (types.has("array") && Array.isArray(parsed)) return parsed;
    if (types.has("object") && !Array.isArray(parsed) && parsed !== null && typeof parsed === "object") return parsed;
  } catch {
    /* Leave invalid JSON untouched so validation reports the original error. */
  }
  return value;
}

function coerceStringValue(value: string, types: Set<string>): unknown {
  if (types.size === 0 || types.has("string")) return value;
  if ((types.has("number") || types.has("integer")) && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && (types.has("number") || Number.isInteger(n))) return n;
  }
  if (types.has("boolean") && (value === "true" || value === "false")) return value === "true";
  if (types.has("object") || types.has("array")) return parseJsonContainer(value, types);
  return value;
}

/** Coerces stringified scalar/JSON args when a deferred tool is called without its schema in the prompt. */
function coerceArgs(args: unknown, schema: Record<string, unknown>): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") return args;
  const props = properties as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [key, value] of Object.entries(next)) {
    if (typeof value !== "string" || !(key in props)) continue;
    const coerced = coerceStringValue(value, schemaTypes(props[key]));
    if (coerced !== value) {
      next[key] = coerced;
      changed = true;
    }
  }
  return changed ? next : args;
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  constructor() {
    for (const tool of this.#metaTools()) this.#tools.set(tool.name, tool);
  }

  register(tool: RegisteredTool): void {
    if (META_TOOLS.has(tool.name)) throw new Error(`"${tool.name}" is reserved`);
    this.#tools.set(tool.name, tool);
  }

  registerAll(tools: readonly RegisteredTool[]): void {
    for (const tool of tools) this.register(tool);
  }

  unregister(name: string): boolean {
    if (META_TOOLS.has(name)) return false;
    return this.#tools.delete(name);
  }

  /** Removes every tool registered with this `source` (e.g. one MCP server). */
  unregisterSource(source: string): number {
    let removed = 0;
    for (const [name, tool] of this.#tools) {
      if (tool.source === source && !META_TOOLS.has(name)) {
        this.#tools.delete(name);
        removed++;
      }
    }
    return removed;
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name);
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  list(filter?: { deferred?: boolean }): RegisteredTool[] {
    const all = [...this.#tools.values()].filter((t) => !META_TOOLS.has(t.name));
    if (filter?.deferred === undefined) return all;
    return all.filter((t) => Boolean(t.deferred) === filter.deferred);
  }

  jsonSchema(tool: RegisteredTool): Record<string, unknown> {
    if (tool.jsonSchema) return tool.jsonSchema;
    const schema = z.toJSONSchema(tool.parameters, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete schema.$schema;
    return schema;
  }

  spec(tool: RegisteredTool): ToolSchemaSpec {
    return { name: tool.name, description: tool.description, inputSchema: this.jsonSchema(tool) };
  }

  /** Tool definitions sent to the model: every eager tool, plus the discovery meta-tools when anything is deferred. */
  specs(): ToolSchemaSpec[] {
    const eager = this.list({ deferred: false }).toSorted((a, b) => a.name.localeCompare(b.name)).map((t) => this.spec(t));
    const deferred = this.list({ deferred: true });
    if (deferred.length === 0) return eager;
    // Discover current integrations through tool_search without rewriting its schema.
    return [...eager, ...this.#metaTools().map(tool => this.spec(tool))];
  }

  async #resolve(tool?: RegisteredTool): Promise<RegisteredTool | undefined> {
    if (!tool?.loadMetadata) return tool;
    const metadata = await tool.loadMetadata().catch(() => undefined);
    if (metadata) return { ...tool, description: metadata.description, jsonSchema: metadata.inputSchema };
  }

  search(query: string, limit = 5, candidates = this.list({ deferred: true })): RegisteredTool[] {
    const words = query.toLowerCase().replaceAll(/[_-]+/g, " ").split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const scored: Array<{ tool: RegisteredTool; score: number }> = [];
    for (const tool of candidates) {
      const name = tool.name.toLowerCase().replaceAll(/[_-]+/g, " ");
      const haystack = `${name} ${tool.description.toLowerCase()} ${(tool.source ?? "").toLowerCase()}`;
      const matched = words.filter((w) => haystack.includes(w));
      if (matched.length === 0) continue;
      // A tool matching every word outranks any partial match; name hits count double.
      const allBonus = matched.length === words.length ? words.length : 0;
      const score = matched.reduce((s, w) => s + (name.includes(w) ? 2 : 1), allBonus);
      scored.push({ tool, score });
    }
    return scored
      .toSorted((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, limit)
      .map((s) => s.tool);
  }

  /**
   * Validates `args` against the tool's schema and runs it. Never throws: unknown tools,
   * invalid input and execution failures come back as `{ error }` for the model to read.
   */
  async call(name: string, args: unknown, ctx: ToolContext): Promise<unknown> {
    // Includes nested calls from tool_call and persistent code workers.
    try { await ctx.checkAccess?.(); } catch { return { error: "Chat unavailable" }; }
    if (ctx.disabledTools?.has(name)) return { error: `Unknown tool "${name}"` };
    const registered = this.#tools.get(name);
    const tool = registered?.loadMetadata ? await this.#resolve(registered) : registered;
    if (!tool) return { error: `Unknown tool "${name}"` };
    const coerced = coerceArgs(args ?? {}, this.jsonSchema(tool));
    const parsed = tool.parameters.safeParse(coerced);
    if (!parsed.success) {
      return { error: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}` };
    }
    try {
      return await tool.execute(parsed.data, ctx);
    } catch (err) {
      return { error: errorMessage(err) };
    }
  }

  #metaTools(): RegisteredTool[] {
    return [
      defineTool({
        name: "tool_search",
        description:
          "Search the deferred tools by keyword. One query per capability (service + action + object keywords); tools matching the most words rank first.",
        source: "core",
        parameters: z.object({
          queries: z.array(z.string()).min(1),
          limit: z.number().int().min(1).max(50).default(5),
        }),
        execute: async ({ queries, limit }) => {
          const loaded = await Promise.all(this.list({ deferred: true }).map(tool => this.#resolve(tool)));
          const candidates = loaded.filter(tool => tool !== undefined);
          return { results: queries.map(query => ({
            query,
            tools: this.search(query, limit, candidates).map(t => ({ name: t.name, description: firstLine(t.description) })),
          })) };
        },
      }),
      defineTool({
        name: "tool_describe",
        description: "Load the full JSON schemas for deferred tools returned by tool_search.",
        source: "core",
        parameters: z.object({ names: z.union([z.string(), z.array(z.string())]) }),
        execute: async ({ names }) => {
          const list = typeof names === "string" ? [names] : names;
          return {
            tools: await Promise.all(list.map(async (n) => {
              const tool = await this.#resolve(this.#tools.get(n));
              return tool ? this.spec(tool) : { name: n, error: "Unknown tool" };
            })),
          };
        },
      }),
      defineTool({
        name: "tool_call",
        description: "Invoke deferred tools. `calls` is an array of {name, arguments}; results come back in order.",
        source: "core",
        parameters: z.object({
          calls: z
            .array(z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) }))
            .min(1),
        }),
        execute: async ({ calls }, ctx) => {
          const results: unknown[] = [];
          for (const c of calls) {
            results.push(
              META_TOOLS.has(c.name)
                ? { error: `"${c.name}" cannot be called through tool_call` }
                : await this.call(c.name, c.arguments, ctx),
            );
          }
          // Image results stay images: a JSON wrapper would carry their base64 as text.
          if (!results.some(isContentResult)) return { results };
          return {
            content: results.flatMap((r): ContentPart[] => (isContentResult(r) ? r.content : [{ type: "text", text: JSON.stringify(r) }])),
          };
        },
      }),
    ];
  }
}
