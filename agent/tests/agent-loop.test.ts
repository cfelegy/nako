import { afterEach, describe, expect, test } from "bun:test";
import { compactIfNeeded, estimateTokens } from "../src/agent/compaction.ts";
import { runAgentTurn, SteeringQueue, type ToolExecutor } from "../src/agent/loop.ts";
import { type AppDatabase, openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { toAnthropicMessages } from "../src/providers/anthropic.ts";
import { PromptByteLimitError, ProviderHttpError } from "../src/providers/http.ts";
import { OpenAIChatClient, OpenAIResponsesClient } from "../src/providers/openai.ts";
import type { ModelRoute } from "../src/providers/registry.ts";
import type { CompletionRequest, ProviderClient, StreamEvent, ToolCall } from "../src/providers/types.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function freshStore(): Promise<{ store: SessionStore; sessionId: string; db: AppDatabase }> {
  const db = await openDatabase(":memory:");
  cleanups.push(() => db.close());
  const store = new SessionStore(db);
  const session = await store.createSession({ source: "portal" });
  return { store, sessionId: session.id, db };
}

type Reply = StreamEvent[] | ((req: CompletionRequest) => AsyncIterable<StreamEvent>);

/** A model that answers each call with the next scripted reply and keeps every request it saw. */
class ScriptedModel implements ProviderClient {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  readonly #replies: Reply[];

  constructor(replies: Reply[]) {
    this.#replies = replies;
  }

  async *stream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...req, signal: undefined }));
    const reply = this.#replies.shift();
    if (!reply) throw new Error("script exhausted");
    if (typeof reply === "function") {
      yield* reply(req);
      return;
    }
    for (const ev of reply) yield ev;
  }
}

const usage = (input: number, output: number): StreamEvent => ({ type: "usage", usage: { inputTokens: input, outputTokens: output } });
const call = (id: string, name: string, args: Record<string, unknown> = {}): StreamEvent => ({ type: "tool-call", call: { id, name, arguments: args } });
const text = (t: string): StreamEvent => ({ type: "text-delta", text: t });
const done = (reason = "stop"): StreamEvent => ({ type: "done", finishReason: reason });

const route = (client: ProviderClient, provider = "scripted", model = "m-1"): ModelRoute => ({ provider, model, client });
const toolContext = { accountId: "default", rootHome: "/tmp/nako-test", cwd: "/tmp" };

function tools(impl: Record<string, (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>>): ToolExecutor {
  return {
    execute: (c: ToolCall, ctx) => {
      const fn = impl[c.name];
      if (!fn) return Promise.reject(new Error(`unknown tool ${c.name}`));
      return fn(c.arguments, ctx.signal);
    },
  };
}

test("a silent listener still answers a queued follow-up without saving an empty reply", async () => {
  const { store, sessionId } = await freshStore();
  await store.appendMessage({ sessionId, role: "user", content: "Open settings" });
  const steering = new SteeringQueue();
  const model = new ScriptedModel([
    async function* () {
      steering.push("Which theme is selected?");
      yield done();
    },
    [text("Mint"), done()],
  ]);
  const result = await runAgentTurn({ store, sessionId, toolContext, systemPrompt: "", routes: [route(model)], steering, allowSilent: true });
  expect(result.text).toBe("Mint");
  expect((await store.getMessages(sessionId)).map(m => m.content)).toEqual(["Open settings", "Which theme is selected?", "Mint"]);
});

test("ordinary chats reject empty replies and even silent listeners reject incomplete streams", async () => {
  const { store, sessionId } = await freshStore();
  for (const [allowSilent, reply] of [[false, [done()]], [true, []], [true, [done("length")]]] as const) {
    const model = new ScriptedModel([[...reply]]);
    const result = await runAgentTurn({ store, sessionId, toolContext, systemPrompt: "", routes: [route(model)], allowSilent });
    expect(result.error).toContain("no answer or tool call");
  }
});

test("replays signed thinking identically in tool rounds and later user turns", async () => {
  const { store, sessionId } = await freshStore();
  const model = new ScriptedModel([
    [{ type: "reasoning-delta", text: "Thought." }, { type: "reasoning-signature", signature: "signed" },
      call("one", "read_file"), done("tool_use")],
    [text("Answer."), done()], [text("Next."), done()],
  ]);
  const options = { store, sessionId, toolContext, routes: [route(model)], systemPrompt: "Static",
    executor: tools({ read_file: async () => "Contents." }) };
  await runAgentTurn({ ...options, userMessage: "Read it" });
  await runAgentTurn({ ...options, userMessage: "Continue" });
  const round = model.requests[1]!.messages;
  const followup = model.requests[2]!.messages;
  expect(round[1]).toMatchObject({ reasoning: "Thought.", reasoningSignature: "signed" });
  expect(followup.slice(0, round.length)).toEqual(round);
});

test("replays a migrated tool call alongside a Bun call with inputs and result IDs intact", async () => {
  const { store, sessionId } = await freshStore();
  await store.appendMessage({ sessionId, role: "user", content: "Read two files" });
  await store.appendMessage({ sessionId, role: "assistant", content: "  ", toolCalls: JSON.stringify([
    { id: "old", call_id: "old", type: "function", response_item_id: "item_1", function: { name: "read_file", arguments: '{"path":"a"}' } },
    { id: "new", name: "read_file", arguments: { path: "b" }, signature: "retain-me" },
  ]) });
  for (const id of ["old", "new"]) {
    await store.appendMessage({ sessionId, role: "tool", toolCallId: id, toolName: "read_file", content: "ok" });
  }
  const model = new ScriptedModel([[{ type: "text-delta", text: "Done" }, { type: "done", finishReason: "stop" }]]);
  const result = await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "Continue", toolContext });
  expect(result.status).toBe("completed");
  const history = model.requests[0]!.messages;
  expect(estimateTokens(history)).toBeGreaterThan(0);
  expect(history[1]?.toolCalls?.[1]?.signature).toBe("retain-me");
  const wire = toAnthropicMessages(history).messages;
  expect(wire[1]?.content).toEqual([
    { type: "tool_use", id: "old", name: "read_file", input: { path: "a" } },
    { type: "tool_use", id: "new", name: "read_file", input: { path: "b" } },
  ]);
  expect(wire[2]?.content.slice(0, 2).map(block => block.tool_use_id)).toEqual(["old", "new"]);
});

test("a message saved between a tool call and its result, or a call with no result, still sends a valid history", async () => {
  const { store, sessionId } = await freshStore();
  await store.appendMessage({ sessionId, role: "user", content: "Check it" });
  await store.appendMessage({ sessionId, role: "assistant", content: "", toolCalls: JSON.stringify([{ id: "late", name: "terminal", arguments: {} }]) });
  // Another Nako saved a background-job notice before this call's result landed.
  await store.appendMessage({ sessionId, role: "user", content: "[Background process proc_1 exited with code 0 after 9s. This is not a message from the user.]", sender: { type: "process", id: "proc_1" } });
  await store.appendMessage({ sessionId, role: "tool", toolCallId: "late", toolName: "terminal", content: "late result" });
  await store.appendMessage({ sessionId, role: "assistant", content: "", toolCalls: JSON.stringify([{ id: "lost", name: "terminal", arguments: {} }]) });
  const model = new ScriptedModel([[text("Done"), done()]]);
  await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "continue?", toolContext });
  const wire = toAnthropicMessages(model.requests[0]!.messages).messages;
  const summary = wire.map(m => `${m.role}: ${m.content.map(b => b.type === "text" ? b.text : `${b.type} ${b.id ?? b.tool_use_id}`).join(" | ")}`);
  expect(summary).toEqual([
    "user: Check it",
    "assistant: tool_use late",
    "user: tool_result late | [Background process proc_1 exited with code 0 after 9s. This is not a message from the user.]",
    "assistant: tool_use lost",
    "user: tool_result lost | continue?",
  ]);
  expect(wire[4]!.content[0]).toMatchObject({ content: "[No result was saved for this call.]" });
});

test("a job report posted into the chat while a tool runs doesn't end the turn", async () => {
  const { store, sessionId } = await freshStore();
  const model = new ScriptedModel([
    [{ type: "reasoning-delta", text: "Thought." }, { type: "reasoning-signature", signature: "signed" }, call("run", "slow"), done("tool_use")],
    [text("Done"), done()],
  ]);
  const executor = tools({
    slow: async () => {
      // A scheduled job delivers its report into this chat mid-call.
      await store.appendMessage({ sessionId, role: "assistant", content: "finished 2 ramp charges" });
      return { ok: true };
    },
  });
  const result = await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "go", executor, toolContext });
  expect(result).toMatchObject({ status: "completed", text: "Done" });
  const wire = toAnthropicMessages(model.requests[1]!.messages).messages;
  expect(wire.at(-1)).toMatchObject({ role: "user", content: [{ type: "tool_result", tool_use_id: "run" }] });
  // With thinking on, the message holding the call must still open with its thinking block.
  expect(wire.at(-2)?.content.map(block => block.type)).toEqual(["thinking", "text", "tool_use"]);
  expect(JSON.stringify(wire)).toContain("finished 2 ramp charges");
});

describe("runAgentTurn: tools, steering, cancellation", () => {
  test("runs several tool rounds, executes one round's calls in parallel, and records messages and usage", async () => {
    const { store, sessionId } = await freshStore();
    const model = new ScriptedModel([
      [text("Checking both."), call("a", "slow", { tag: "A" }), call("b", "slow", { tag: "B" }), usage(100, 10), done("tool_use")],
      [call("c", "slow", { tag: "C" }), usage(150, 5), done("tool_use")],
      [text("All done: A B C"), usage(200, 8), done()],
    ]);
    const spans: Record<string, { start: number; end: number }> = {};
    const executor = tools({
      slow: async (args) => {
        const tag = String(args.tag);
        spans[tag] = { start: performance.now(), end: 0 };
        await Bun.sleep(80);
        spans[tag]!.end = performance.now();
        return { tag, ok: true };
      },
    });
    const deltas: string[] = [];

    const result = await runAgentTurn({
      store,
      sessionId,
      routes: [route(model)],
      systemPrompt: "sys",
      userMessage: "run A, B then C",
      executor,
      toolContext,
      callbacks: { onTextDelta: (t) => deltas.push(t) },
    });

    expect(result).toMatchObject({ status: "completed", text: "All done: A B C", rounds: 3, usage: { inputTokens: 450, outputTokens: 23 } });
    expect(deltas.join("")).toBe("Checking both.All done: A B C");
    // A and B overlapped: each started before the other finished.
    expect(spans.A!.start).toBeLessThan(spans.B!.end);
    expect(spans.B!.start).toBeLessThan(spans.A!.end);

    const rows = await store.getMessages(sessionId);
    expect(rows.map((r) => [r.role, r.tool_call_id, r.content])).toEqual([
      ["user", null, "run A, B then C"],
      ["assistant", null, "Checking both."],
      ["tool", "a", '{"tag":"A","ok":true}'],
      ["tool", "b", '{"tag":"B","ok":true}'],
      ["assistant", null, ""],
      ["tool", "c", '{"tag":"C","ok":true}'],
      ["assistant", null, "All done: A B C"],
    ]);
    // The model saw its own tool calls and their results on the next round.
    expect(model.requests[1]!.messages.slice(1)).toEqual([
      { role: "assistant", content: "Checking both.", toolCalls: [{ id: "a", name: "slow", arguments: { tag: "A" } }, { id: "b", name: "slow", arguments: { tag: "B" } }] },
      { role: "tool", content: '{"tag":"A","ok":true}', toolCallId: "a", toolName: "slow" },
      { role: "tool", content: '{"tag":"B","ok":true}', toolCallId: "b", toolName: "slow" },
    ]);

    const session = await store.getSession(sessionId);
    expect(session).toMatchObject({ input_tokens: 450, output_tokens: 23, message_count: 7 });
    const [modelUsage] = await store.getUsageSummary();
    expect(modelUsage).toMatchObject({ provider: "scripted", model: "m-1", api_call_count: 3, input_tokens: 450, output_tokens: 23 });
  });

  test("injects messages queued mid-turn between tool rounds and after a final answer", async () => {
    const { store, sessionId } = await freshStore();
    const steering = new SteeringQueue();
    const model = new ScriptedModel([
      [call("a", "search", { q: "flights" }), done("tool_use")],
      [text("Found flights."), done()],
      [text("Also booked a hotel."), done()],
    ]);
    const executor = tools({
      search: () => {
        steering.push("only nonstop please");
        return Promise.resolve("3 results");
      },
    });
    const steered: string[] = [];

    const result = await runAgentTurn({
      store,
      sessionId,
      routes: [route(model)],
      systemPrompt: "sys",
      userMessage: "find flights",
      executor,
      toolContext,
      steering,
      callbacks: {
        onSteer: (t) => steered.push(t),
        onTextDelta: (t) => {
          if (t === "Found flights.") steering.push("and a hotel");
        },
      },
    });

    expect(result).toMatchObject({ status: "completed", text: "Also booked a hotel.", rounds: 3 });
    expect(steered).toEqual(["only nonstop please", "and a hotel"]);
    expect(model.requests[1]!.messages.slice(-2)).toEqual([
      { role: "tool", content: "3 results", toolCallId: "a", toolName: "search" },
      { role: "user", content: "only nonstop please" },
    ]);
    expect(model.requests[2]!.messages.at(-1)).toEqual({ role: "user", content: "and a hotel" });
    const rows = await store.getMessages(sessionId);
    expect(rows.filter((r) => r.role === "user").map((r) => [r.content, r.display_kind ?? null])).toEqual([
      ["find flights", null],
      ["only nonstop please", "steer"],
      ["and a hotel", "steer"],
    ]);
  });

  test("an abort mid-stream stops the turn and keeps the text that already streamed", async () => {
    const { store, sessionId } = await freshStore();
    const controller = new AbortController();
    const model = new ScriptedModel([
      async function* (req) {
        yield text("Partial ans");
        controller.abort();
        await Bun.sleep(5);
        if (req.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        yield text("wer never arrives");
      },
    ]);

    const result = await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "hi", toolContext, signal: controller.signal });

    expect(result).toMatchObject({ status: "interrupted", text: "Partial ans", rounds: 1 });
    const last = (await store.getMessages(sessionId)).at(-1)!;
    expect(last).toMatchObject({ role: "assistant", content: "Partial ans", finish_reason: "interrupted" });
  });

  test("an abort during a hung tool returns at once and records the call as interrupted", async () => {
    const { store, sessionId } = await freshStore();
    const controller = new AbortController();
    const model = new ScriptedModel([[call("t1", "hang"), done("tool_use")]]);
    const executor = tools({ hang: () => new Promise(() => {}) });
    setTimeout(() => controller.abort(), 30);

    const started = performance.now();
    const result = await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "go", executor, toolContext, signal: controller.signal });

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.status).toBe("interrupted");
    expect(model.requests).toHaveLength(1);
    const last = (await store.getMessages(sessionId)).at(-1)!;
    expect(last).toMatchObject({ role: "tool", tool_call_id: "t1", content: "Error: interrupted by the user" });
  });

});

const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

test("a Codex reset while thinking retries the reply without repeating a finished tool", async () => {
  const { store, sessionId } = await freshStore();
  const completed = frame({ type: "response.completed" });
  const requests: RequestInit["body"][] = [];
  let writes = 0;
  const client = new OpenAIResponsesClient({
    codex: true,
    credentials: { get: async () => ({ kind: "api-key", apiKey: "k", source: "test" }) },
    fetch: async (_, init) => {
      requests.push(init?.body);
      if (requests.length === 1) return new Response(frame({ type: "response.output_item.done",
        item: { type: "function_call", call_id: "one", name: "save", arguments: "{}" } }) + completed);
      if (requests.length === 2) return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frame({ type: "response.reasoning_summary_text.delta", delta: "abandoned" })));
        },
        pull() { throw new TypeError("ECONNRESET: The socket connection was closed unexpectedly"); },
      }, { highWaterMark: 0 }));
      return new Response(frame({ type: "response.output_text.delta", delta: "Saved." }) + completed);
    },
  });
  const result = await runAgentTurn({ store, sessionId, routes: [route(client, client.id)], systemPrompt: "sys",
    userMessage: "Save it", toolContext, executor: tools({ save: async () => ++writes }) });
  expect(result).toMatchObject({ status: "completed", text: "Saved." });
  expect(requests[2]).toEqual(requests[1]);
  expect(writes).toBe(1);
  expect((await store.getMessages(sessionId)).at(-1)?.reasoning).toBeNull();
});

describe("runAgentTurn: fallback, compaction, guardrails", () => {
  test("falls back past a 5xx and a 429 to the next route and records usage there", async () => {
    const { store, sessionId } = await freshStore();
    const servers = [
      Bun.serve({ port: 0, fetch: () => new Response("upstream down", { status: 503 }) }),
      Bun.serve({ port: 0, fetch: () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }) }),
      Bun.serve({
        port: 0,
        fetch: () =>
          new Response(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hello from backup" } }] })}`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } })}`,
              "data: [DONE]",
              "",
            ].join("\n\n"),
            { headers: { "content-type": "text/event-stream" } },
          ),
      }),
    ];
    for (const s of servers) cleanups.push(() => s.stop(true));
    const credentials = { get: () => Promise.resolve({ kind: "api-key" as const, apiKey: "k", source: "test" }) };
    const routes = servers.map((s, i) =>
      route(new OpenAIChatClient({ id: `p${i}`, baseUrl: `http://127.0.0.1:${s.port}`, credentials }), `p${i}`, `model-${i}`),
    );
    const fellBack: string[] = [];

    const result = await runAgentTurn({
      store,
      sessionId,
      routes,
      systemPrompt: "sys",
      userMessage: "hi",
      toolContext,
      callbacks: { onFallback: (from) => fellBack.push(from.provider) },
    });

    expect(result).toMatchObject({ status: "completed", text: "hello from backup", route: { provider: "p2", model: "model-2" } });
    expect(fellBack).toEqual(["p0", "p1"]);
    const errors = (await store.agentErrors("default")).errors;
    expect(errors.map(e => e.kind)).toEqual(["Provider retry", "Provider retry"]);
    expect(errors[0]?.detail).toContain("429");
    expect((await store.getMessages(sessionId, { activeOnly: true })).some(row => row.finish_reason === "provider_fallback")).toBe(false);
    const usageRows = await store.getUsageSummary();
    expect(usageRows.map((u) => [u.provider, u.model, u.input_tokens, u.output_tokens])).toEqual([["p2", "model-2", 12, 3]]);
  });

  test("a client error is not retried on the fallback route", async () => {
    const { store, sessionId } = await freshStore();
    const bad = Bun.serve({ port: 0, fetch: () => new Response("bad request: unknown field", { status: 400 }) });
    cleanups.push(() => bad.stop(true));
    const backup = new ScriptedModel([[text("should not run"), done()]]);
    const credentials = { get: () => Promise.resolve({ kind: "api-key" as const, apiKey: "k", source: "test" }) };

    const result = await runAgentTurn({
      store,
      sessionId,
      routes: [route(new OpenAIChatClient({ baseUrl: `http://127.0.0.1:${bad.port}`, credentials }), "openai", "x"), route(backup)],
      systemPrompt: "sys",
      userMessage: "hi",
      toolContext,
    });

    expect(result.status).toBe("error");
    expect(result.error).toContain("HTTP 400");
    expect(backup.requests).toHaveLength(0);
  });

  test("compacts older turns into a persisted summary once history nears the context window", async () => {
    const { store, sessionId } = await freshStore();
    const filler = "lorem ipsum ".repeat(200); // ~600 tokens each
    for (let i = 0; i < 6; i++) {
      await store.appendMessage({ sessionId, role: "user", content: `old question ${i}: ${filler}` });
      await store.appendMessage({ sessionId, role: "assistant", content: `old answer ${i}: ${filler}` });
    }
    const model = new ScriptedModel([
      [text("SUMMARY: user asked six old questions."), usage(5000, 40), done()],
      [text("fresh answer"), usage(300, 4), done()],
    ]);
    const compactions: string[] = [];

    const result = await runAgentTurn({
      store,
      sessionId,
      routes: [route(model)],
      systemPrompt: "sys",
      userMessage: "new question",
      toolContext,
      compaction: { contextWindow: 4_000, thresholdRatio: 0.8, keepRatio: 0.3 },
      callbacks: { onCompaction: (s) => compactions.push(s) },
    });

    expect(result).toMatchObject({ status: "completed", text: "fresh answer" });
    expect(compactions).toEqual(["SUMMARY: user asked six old questions."]);
    const summarizerInput = String(model.requests[0]!.messages[0]!.content);
    expect(summarizerInput).toContain("old question 0");

    const active = await store.getMessages(sessionId, { activeOnly: true });
    expect(active.some((r) => r.content?.startsWith("old question 0"))).toBe(false);
    expect(active.find((r) => r.finish_reason === "compaction")?.content).toContain("SUMMARY: user asked six old questions.");
    const all = await store.getMessages(sessionId);
    expect(all.filter((r) => r.compacted === 1).length).toBeGreaterThan(0);

    const mainRequest = model.requests[1]!;
    expect(mainRequest.systemPrompt).toBe("sys");
    expect(mainRequest.messages[0]?.content).toContain("SUMMARY: user asked six old questions.");
    expect(mainRequest.messages.at(-1)).toEqual({ role: "user", content: "new question" });
    expect(mainRequest.messages.some((m) => String(m.content).startsWith("old question 0"))).toBe(false);
    // The summarizer call is billed to the session too.
    expect((await store.getSession(sessionId))?.input_tokens).toBe(5300);

    // Below the threshold, nothing is compacted again.
    const again = await compactIfNeeded({ store, sessionId, routes: [route(model)], systemPrompt: "sys", contextWindow: 4_000 });
    expect(again.compacted).toBe(false);
  });

  test("reports structured tool failures, historical errors and turn failures only to their account", async () => {
    const { store, sessionId } = await freshStore();
    const model = new ScriptedModel([[call("x", "read_file"), done("tool_use")], [done("stop")]]);
    const states: boolean[] = [];
    await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "", userMessage: "read",
      toolContext, executor: tools({ read_file: async () => ({ error: "missing file" }) }),
      callbacks: { onToolEnd: (_call, result) => { states.push(result.isError); } } });
    expect(states).toEqual([true]);
    await store.appendMessage({
      sessionId, role: "assistant", finishReason: "tool_calls",
      toolCalls: JSON.stringify([
        { id: "sh1", name: "terminal", arguments: { command: "bun test failing.test.ts" } },
        { id: "sh2", name: "terminal", arguments: { command: "sleep 300" } },
        { id: "ag1", name: "agy_execute", arguments: { CommandLine: "python3 demo.py" } },
      ]),
    });
    await store.appendMessage({ sessionId, role: "tool", toolName: "terminal", toolCallId: "sh1", content: JSON.stringify({ exit_code: 7, output: "AssertionError: boom" }) });
    await store.appendMessage({ sessionId, role: "tool", toolName: "terminal", toolCallId: "sh2", content: JSON.stringify({ exit_code: 124, error: "Command timed out after 180s and was killed", output: "" }) });
    await store.appendMessage({ sessionId, role: "tool", toolName: "agy_execute", toolCallId: "ag1", finishReason: "tool_error", content: JSON.stringify({ output: "" }) });
    await store.appendMessage({ sessionId, role: "tool", toolName: "execute_code", content: JSON.stringify({ error: null }) });
    await store.appendMessage({ sessionId, role: "tool", toolName: "tool_call", content: JSON.stringify({ results: [{ error: "nested error" }] }) });
    const other = await store.createSession({ source: "portal", accountId: "personal", userId: "member" });
    await store.appendMessage({ sessionId: other.id, role: "assistant", finishReason: "failure", content: "private failure" });
    for (let i = 0; i < 50; i++) await store.appendMessage({ sessionId, role: "assistant", finishReason: "failure", content: "provider failed" });
    const first = await store.agentErrors("default");
    expect(first.errors).toHaveLength(50);
    const older = await store.agentErrors("default", first.before);
    expect(older.errors.map(e => e.detail)).toEqual([
      "Call 1: nested error",
      "$ python3 demo.py\nTool failed with no output",
      "$ sleep 300\nCommand timed out after 180s and was killed",
      "$ bun test failing.test.ts\nProcess exited with code 7\nAssertionError: boom",
      "missing file",
    ]);
    expect(older.before).toBeNull();
    const withoutShellExits = await store.agentErrors("default", first.before, false);
    expect(withoutShellExits.errors.map(e => e.detail)).toEqual([
      "Call 1: nested error",
      "$ python3 demo.py\nTool failed with no output",
      "$ sleep 300\nCommand timed out after 180s and was killed",
      "missing file",
    ]);
    expect((await store.agentErrors("personal")).errors.map(e => e.detail)).toEqual(["private failure"]);
  });

  test("stops after the same tool error repeats, and at the round limit", async () => {
    const failing = await freshStore();
    const broken = new ScriptedModel(Array.from({ length: 10 }, () => [call("x", "fetch_page", { url: "http://dead" }), done("tool_use")]));
    const repeated = await runAgentTurn({
      store: failing.store,
      sessionId: failing.sessionId,
      routes: [route(broken)],
      systemPrompt: "sys",
      userMessage: "read it",
      executor: tools({ fetch_page: () => Promise.reject(new Error("ECONNREFUSED")) }),
      toolContext,
      maxRepeatedErrors: 3,
    });
    expect(repeated).toMatchObject({ status: "repeated-errors", rounds: 3, error: "Error: ECONNREFUSED" });

    const looping = await freshStore();
    const busy = new ScriptedModel(Array.from({ length: 10 }, (_, i) => [call(`c${i}`, "tick"), done("tool_use")]));
    const limited = await runAgentTurn({
      store: looping.store,
      sessionId: looping.sessionId,
      routes: [route(busy)],
      systemPrompt: "sys",
      userMessage: "loop",
      executor: tools({ tick: () => Promise.resolve("ok") }),
      toolContext,
      maxTurns: 4,
    });
    expect(limited).toMatchObject({ status: "max-turns", rounds: 4 });
    expect(busy.requests).toHaveLength(4);
  });
});

test("a round measured at half of a 1M model's window is followed by the full history, not a summary", async () => {
  const { store, sessionId } = await freshStore();
  for (let i = 0; i < 6; i++) await store.appendMessage({ sessionId, role: i % 2 ? "assistant" : "user", content: `earlier ${i}` });
  const model = new ScriptedModel([[usage(500_000, 5), call("a", "search_files"), done("tool_use")], [text("Answered"), done()]]);

  const result = await runAgentTurn({ store, sessionId, routes: [route(model, "scripted", "claude-opus-5-5")], toolContext, systemPrompt: "sys",
    userMessage: "find it", executor: tools({ search_files: async () => "match" }) });

  expect(result.text).toBe("Answered");
  expect(model.requests[1]!.messages[0]).toEqual({ role: "user", content: "earlier 0" });
});

describe("context overflow recovery", () => {
  test("compacts a single user's oversized tool round before sending either provider request", async () => {
    const { store, sessionId } = await freshStore();
    await store.appendMessage({ sessionId, role: "user", content: "Check the reset date" });
    await store.appendMessage({ sessionId, role: "assistant", toolCalls: JSON.stringify([{ id: "big", name: "search_files", arguments: {} }]) });
    await store.appendMessage({ sessionId, role: "tool", toolName: "search_files", toolCallId: "big", content: "x".repeat(1_750_000) });
    const model = new ScriptedModel([[text("Found the reset path"), done()], [text("Recovered"), done()]]);
    const result = await runAgentTurn({ store, sessionId, routes: [route(model)], toolContext, systemPrompt: "",
      compaction: { contextWindow: 4_000 } });
    expect(result.status).toBe("completed");
    expect(String(model.requests[0]!.messages[0]!.content).length).toBeLessThanOrEqual(2400);
    expect(model.requests[1]!.messages.at(-1)).toEqual({ role: "user", content: "Check the reset date" });
    expect(model.requests[1]!.systemPrompt).toBe("");
    expect(model.requests[1]!.messages[0]?.content).toContain("Found the reset path");
    expect((await store.getMessages(sessionId)).find(row => row.tool_call_id === "big")?.content?.length).toBe(1_750_000);
  });

  test("compacts for the fallback transport's byte limit and preserves the latest question", async () => {
    const { store, sessionId } = await freshStore();
    await store.appendMessage({ sessionId, role: "user", content: "Earlier task" });
    await store.appendMessage({ sessionId, role: "assistant", content: "界".repeat(70_000) });
    const rateLimit = new ProviderHttpError("primary", 429, "rate limited");
    const primary = new ScriptedModel(Array.from({ length: 3 }, () => () => { throw rateLimit; }));
    const limit = new PromptByteLimitError("antigravity", 180_000, 211_000);
    const fallback = new ScriptedModel([() => { throw limit; }, [text("Earlier task summarized"), done()], [text("Answered"), done()]]);
    const result = await runAgentTurn({ store, sessionId, routes: [route(primary), route(fallback)], toolContext,
      systemPrompt: "system instructions", userMessage: "What changed after the dry run?" });
    expect(result.status).toBe("completed");
    const retry = fallback.requests.at(-1)!;
    expect(retry.messages.at(-1)).toEqual({ role: "user", content: "What changed after the dry run?" });
    expect(retry.systemPrompt).toBe("system instructions");
    expect(retry.messages[0]?.content).toContain("Earlier task summarized");
  });

  test("a turn that fell back stays on the model that answered and is not compacted to the first model's limit", async () => {
    const { store, sessionId } = await freshStore();
    const down = new ProviderHttpError("antigravity", 500, "Authentication required");
    // The first model is down, and refuses any prompt over its own small limit before it is even sent.
    const primary = new ScriptedModel(Array.from({ length: 40 }, () => (req: CompletionRequest) => {
      const bytes = req.messages.reduce((n, m) => n + String(m.content).length, 0);
      throw bytes > 180_000 ? new PromptByteLimitError("antigravity", 180_000, bytes) : down;
    }));
    const fallback = new ScriptedModel([...["a", "b", "c", "d", "e", "f"].map(id => [call(id, "search_files"), done("tool_use")]), [text("Answered"), done()]]);
    const result = await runAgentTurn({ store, sessionId, routes: [route(primary, "antigravity"), route(fallback)], toolContext, systemPrompt: "sys",
      userMessage: "find it", executor: tools({ search_files: async () => "x".repeat(40_000) }) });
    expect(result.text).toBe("Answered");
    expect(fallback.requests.at(-1)!.messages.map(m => m.role)).toEqual(["user", ...Array.from({ length: 6 }, () => ["assistant", "tool"] as const).flat()]);
    expect(primary.requests).toHaveLength(1);
  });

  test("retries a provider context rejection once with smaller history and never reruns a completed tool", async () => {
    const { store, sessionId } = await freshStore();
    const error = new ProviderHttpError("openai-codex", 400, "Your input exceeds the context window of this model");
    const overflow = () => { throw error; };
    const model = new ScriptedModel([[call("once", "search_files"), done("tool_use")], overflow,
      [text("Search already completed"), done()], [text("Recovered"), done()]]);
    let runs = 0;
    const result = await runAgentTurn({ store, sessionId, routes: [route(model)], toolContext, systemPrompt: "sys",
      userMessage: "find it", executor: tools({ search_files: async () => { runs++; return "match ".repeat(300); } }) });
    expect(runs).toBe(1);
    expect(result.text).toBe("Recovered");
    expect(model.requests).toHaveLength(4);
    expect(model.requests[3]!.messages.at(-1)).toEqual({ role: "user", content: "find it" });
  });

});

test("a provider tool failure survives graceful pause and appears in the Portal error feed", async () => {
  const { store, sessionId } = await freshStore();
  const native = { id: "native-1", name: "agy_execute", arguments: { title: "Native command" } };
  let draining = false;
  const model = new ScriptedModel([[text("Checking."), { type: "provider-tool-start", call: native },
    { type: "provider-tool-end", call: native, content: "Permission denied", isError: true, durationMs: 2 },
    text("Finished."), done()]]);
  const result = await runAgentTurn({ store, sessionId, routes: [route(model)], toolContext, systemPrompt: "sys",
    userMessage: "Check", shouldPause: () => draining, callbacks: { onToolStart: () => { draining = true; } } });
  expect(result.status).toBe("paused");
  const rows = await store.getMessages(sessionId);
  expect(rows.map(r => r.role)).toEqual(["user", "assistant", "tool"]);
  expect(rows[1]!.content).toBe("Checking.");
  expect(rows[2]!.tool_call_id).toBe(native.id);
  expect((await store.agentErrors("default")).errors[0]).toMatchObject({ tool: native.name, detail: "$ Native command\nPermission denied" });
});

test("sends an image tool result back to the model as an image, not as its base64 text", async () => {
  const { store, sessionId } = await freshStore();
  const base64 = "A".repeat(400_000);
  const model = new ScriptedModel([[call("v", "vision_analyze"), done("tool_calls")], [text("A cat"), done()]]);
  const executor = tools({
    vision_analyze: async () => ({ content: [{ type: "text", text: "source: cat.png" }, { type: "image", mimeType: "image/png", base64 }] }),
  });
  const result = await runAgentTurn({ store, sessionId, routes: [route(model)], systemPrompt: "sys", userMessage: "What is this?", executor, toolContext });
  expect(result.status).toBe("completed");
  const history = model.requests[1]!.messages;
  expect(estimateTokens(history)).toBeLessThan(1_000);
  const wire = toAnthropicMessages(history).messages;
  expect(wire.at(-1)?.content).toEqual([{ type: "tool_result", tool_use_id: "v", content: [
    { type: "text", text: "source: cat.png" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: base64 } },
  ] }]);
});
