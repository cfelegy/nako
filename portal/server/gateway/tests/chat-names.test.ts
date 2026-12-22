import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentFacade } from "../facade.ts";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";
import { readThreadPage } from "../../../../agent/src/transcript/thread-page.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function reply(text: string): Response {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** A Nako whose model names chats with `name` and answers everything else with "ok". */
async function setup(name: (wire: string) => string | Promise<string>) {
  const root = mkdtempSync(join(tmpdir(), "nako-names-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n", { mode: 0o600 });
  const fetch = async (_url: unknown, options?: { body?: string }) => {
    const wire = options?.body ?? "";
    return reply(wire.includes("You name chats") ? await name(wire) : "ok");
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" } });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fetch as never, agyCommand: null });
  cleanups.push(() => runtime.close());
  const say = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "chat-1", text });
  const title = async () => (await runtime.findChat("portal", "chat-1"))?.title ?? null;
  return { runtime, say, title };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting");
}

test("a new chat is named once and keeps its name when it hands off", async () => {
  const names = ["CSV parser fix", "Something else"];
  const { runtime, say, title } = await setup(() => names.shift()!);
  await say("the csv parser drops the last row, can you fix it");
  await until(async () => (await title()) === "CSV parser fix");
  const first = (await runtime.findChat("portal", "chat-1"))!.id;

  await say("/handoff");
  await say("keep going");

  expect((await runtime.findChat("portal", "chat-1"))!.id).not.toBe(first);
  expect(await title()).toBe("CSV parser fix");
});

test("a name that arrives after the chat handed off lands on the thread it continues in", async () => {
  let release!: (name: string) => void;
  const { runtime, say, title } = await setup(() => new Promise<string>((resolve) => { release = resolve; }));
  await say("fix the csv parser");
  const first = (await runtime.findChat("portal", "chat-1"))!.id;
  await say("/handoff");
  release("CSV parser fix");
  await until(async () => (await title()) === "CSV parser fix");
  expect((await runtime.findChat("portal", "chat-1"))!.id).not.toBe(first);
});

test("a first message that says nothing is named from the reply, and a name you set meanwhile wins", async () => {
  const unclear = await setup((wire) => (wire.includes("Nako's reply") ? "Broken shipping label" : "NONE"));
  await unclear.say("https://example.com/1");
  await until(async () => (await unclear.title()) === "Broken shipping label");

  let release!: (name: string) => void;
  const renamed = await setup(() => new Promise<string>((resolve) => { release = resolve; }));
  await renamed.say("fix the csv parser");
  const session = (await renamed.runtime.findChat("portal", "chat-1"))!;
  await renamed.runtime.store.setTitle(session.id, "Mine");
  release("CSV parser fix");
  await Bun.sleep(100);
  expect(await renamed.title()).toBe("Mine");
});

test("an unnamed chat goes by its first message, across handoffs without attachment paths or transport headers, else Untitled", async () => {
  const { runtime } = await setup(() => "NONE");
  const { store } = runtime;
  const shown = async (id: string) => (await readThreadPage(store, (await store.getSession(id))!, null, null)).title;

  const old = await runtime.ensureChat("portal", "old");
  await store.appendMessage({ sessionId: old.id, role: "user", content: "why no update\n[Image attached at: /tmp/shot.png]" });
  expect(await shown(old.id)).toBe("why no update");
  const next = (await store.handOff(old.id))!;
  await store.appendMessage({ sessionId: next.id, role: "user", content: "[Handed off from the previous thread]" });
  expect(await shown(next.id)).toBe("why no update");

  const slack = await runtime.ensureChat("slack", "C1:1");
  await store.appendMessage({ sessionId: slack.id, role: "user", content: "[Slack: from <@U1> (Sam); thread 1.2 in channel C1; you are <@U2>]\n[Thread context: earlier messages in this Slack thread]\n<@U3> (Ann): the label is blank\n[End of thread context]\n\nwhy is it blank" });
  expect(await shown(slack.id)).toBe("why is it blank");
  const discord = await runtime.ensureChat("discord", "D1");
  await store.appendMessage({ sessionId: discord.id, role: "user", content: "[Discord: from <@1> (sam), the owner; DM 9; you are <@2>]\nhello there" });
  expect(await shown(discord.id)).toBe("hello there");

  const image = await runtime.ensureChat("portal", "image");
  await store.appendMessage({ sessionId: image.id, role: "user", content: "[Image attached at: /tmp/shot.png]" });
  expect(await shown(image.id)).toBe("Untitled");
});
