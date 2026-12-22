import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime, type TurnOutput } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function sse(events: unknown[]): Response {
  const body = events.map((data) => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const toolUse = (id: string, command: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "terminal" } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);

const reply = (text: string) =>
  sse([
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);

type Block = { type: string; text?: string; content?: unknown };
type Sent = { messages: Array<{ role: string; content: Block[] | string }> };

/**
 * A fake Anthropic API: the first message in a chat asks for a terminal command, and once the
 * command's result is in the transcript it answers with the text it saw in that result.
 */
function fakeModel(commands: Record<string, string>) {
  const requests: Sent[] = [];
  const fetch = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Sent;
    requests.push(body);
    const blocks = body.messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content));
    const result = blocks.findLast((b) => b.type === "tool_result");
    if (result) return reply(`saw: ${JSON.stringify(result.content)}`);
    const asked = blocks.findLast((b) => b.type === "text" && b.text && commands[b.text.trim()]);
    return toolUse(`toolu_${requests.length}`, commands[asked!.text!.trim()]!);
  };
  return { fetch, requests };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-restart-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const dbPath = join(root, "state.db");
  const start = async (fetch: unknown) => {
    const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(dbPath) });
    await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetch as never, agyCommand: null });
    return runtime;
  };
  return { root, start };
}

/** Resolves once `check` holds, polling briefly. */
async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

async function resumeAndWait(runtime: NakoRuntime, platform: string, chatId: string): Promise<TurnOutput> {
  const { promise, resolve } = Promise.withResolvers<TurnOutput>();
  const resumed = await runtime.resumePaused((p, c) => (p === platform && c === chatId ? { finished: (_s, out) => resolve(out) } : undefined));
  expect(resumed).toHaveLength(1);
  return promise;
}

test("a restart lets a running tool finish, then the next start continues the turn from its result", async () => {
  const { root, start } = setup();
  const marker = join(root, "finished.txt");
  const model = fakeModel({ "run the slow job": `sleep 0.5; echo slow-job-output > ${marker}; cat ${marker}`, "say hi": "echo hi" });

  const first = await start(model.fetch);
  const running = first.handleInbound({ platform: "portal", chatId: "chat-a", title: "named", text: "run the slow job" });
  await until(() => model.requests.length === 1);
  const drained = first.drain(10_000);
  // A message that arrives while Nako is stopping is kept and answered after the restart.
  const late = await first.handleInbound({ platform: "portal", chatId: "chat-b", title: "named", text: "say hi" });
  expect(late.paused).toBe(true);
  expect(await drained).toEqual({ paused: 2, forced: 0 });
  expect((await running).paused).toBe(true);
  expect(existsSync(marker)).toBe(true);
  // The stopping Nako never asked the model what to do with the result.
  expect(model.requests).toHaveLength(1);
  await first.close();

  const second = await start(model.fetch);
  cleanups.push(() => second.close());
  const { promise: bothDone, resolve } = Promise.withResolvers<Record<string, TurnOutput>>();
  const outputs: Record<string, TurnOutput> = {};
  const resumed = await second.resumePaused((_platform, chatId) => ({
    finished: (_s, out) => {
      outputs[chatId] = out;
      if (Object.keys(outputs).length === 2) resolve(outputs);
    },
  }));
  expect(resumed).toHaveLength(2);
  const done = await bothDone;
  expect(done["chat-a"]).toMatchObject({ outcome: "success" });
  expect(done["chat-a"]!.text).toContain("slow-job-output");
  expect(done["chat-b"]).toMatchObject({ outcome: "success" });
  expect(done["chat-b"]!.text).toContain("hi");
  // Each resume is one-shot: a later start finds nothing left to continue.
  expect(await second.pausedTurns()).toEqual([]);
});

test("a tool still running at the time limit is stopped, and the turn continues after the restart knowing why", async () => {
  const { start } = setup();
  const model = fakeModel({ "run forever": "sleep 30" });

  const first = await start(model.fetch);
  const running = first.handleInbound({ platform: "portal", chatId: "chat-c", title: "named", text: "run forever" });
  await until(() => model.requests.length === 1);
  await Bun.sleep(100);
  expect(await first.drain(300)).toEqual({ paused: 1, forced: 1 });
  expect((await running).paused).toBe(true);
  await first.close();

  const second = await start(model.fetch);
  cleanups.push(() => second.close());
  const out = await resumeAndWait(second, "portal", "chat-c");
  expect(out.outcome).toBe("success");
  expect(out.text).toContain("Nako restarted");
});
