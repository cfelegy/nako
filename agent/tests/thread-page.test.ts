import { expect, test } from "bun:test";
import { openDatabase } from "../src/db/database.ts";
import { SessionStore } from "../src/db/sessions.ts";
import { projectThread, readThreadPage, readThreadStatus } from "../src/transcript/thread-page.ts";
import { forApp, openedMessages } from "../src/transcript/transcript.ts";

test("bounded raw pages reconstruct a Notifications transcript across sparse ids and a tool-heavy turn", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const session = await store.createSession({ source: "portal", chatId: "inbox" });
    const other = await store.createSession({ source: "portal", chatId: "other" });
    const append = (role: string, content: string, extra = {}) => store.appendMessage({ sessionId: session.id, role, content, ...extra });
    await append("user", "Original question");
    await append("assistant", "Working", { toolCalls: JSON.stringify([{ id: "a", name: "terminal", arguments: { command: "first" } }]) });
    for (let i = 0; i < 205; i++) {
      await append("tool", "result " + i, { toolCallId: "a" });
      if (i % 20 === 0) await store.appendMessage({ sessionId: other.id, role: "user", content: "private" });
    }
    await append("user", "[STILL IN PROGRESS] Original question");
    await append("assistant", "More work", { toolCalls: JSON.stringify([{ call_id: "a", function: { name: "read", arguments: '{"path":"second"}' } }]) });
    await append("tool", "second result", { toolCallId: "a" });
    await append("assistant", "Done <signoff>all set</signoff>");
    await append("user", "internal", { displayKind: "hidden" });
    await append("assistant", "NO_REPLY");

    const full = projectThread(await store.getMessages(session.id));
    const reference = openedMessages(full, { posts: true }).map(forApp);
    const backwards: unknown[] = [];
    let before: number | null = null;
    do {
      const page = await readThreadPage(store, session, before, null);
      expect(page.messages.length).toBeLessThanOrEqual(96);
      backwards.unshift(...page.messages);
      before = page.cursor ?? 0;
    } while (before);
    expect(backwards).toEqual(reference);
    let since: number | null = Number(reference[0]!.row_id);
    const forward: unknown[] = [];
    while (since) {
      const page = await readThreadPage(store, session, null, since);
      expect(page.messages.length).toBeLessThanOrEqual(96);
      forward.push(...page.messages);
      since = page.next ?? null;
    }
    expect(forward).toEqual(reference);
    expect((await readThreadPage(store, session, null, 0)).messages.length).toBeLessThan(reference.length);
    const status = await readThreadStatus(store, session, 4, 2);
    expect(status.messages.filter(m => m.role === "tool")).toMatchObject([
      { name: "terminal", context: "first", result: "result 204" },
      { name: "read", context: "second", result: "second result" },
    ]);
    expect(status.messages.filter(m => m.role !== "tool").map(m => m.text)).toEqual(["Original question", "Working", "More work", "Done"]);
  } finally {
    await db.close();
  }
});

test("a finished reply stays marked final when an unsolicited update follows it", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const session = await store.createSession({ source: "portal", chatId: "chat" });
    const append = (role: string, content: string, extra = {}) => store.appendMessage({ sessionId: session.id, role, content, ...extra });
    await append("user", "Extend the backfill");
    await append("assistant", "Checking", { finishReason: "tool_calls", toolCalls: '[{"id":"check","name":"check","arguments":{}}]' });
    await append("tool", "Ready", { toolCallId: "check" });
    await append("assistant", "Extending the backfill", { finishReason: "stop" });
    await append("assistant", "Progress update");
    const { messages } = await readThreadPage(store, session, null, null);
    expect(messages.filter(m => m.ended).map(m => m.text)).toEqual(["Extending the backfill", "Progress update"]);
  } finally {
    await db.close();
  }
});

test("paging through a handoff never includes another member's history on the same chat id", async () => {
  const db = await openDatabase(":memory:");
  try {
    const store = new SessionStore(db);
    const chat = { source: "portal", chatId: "same", userId: "member" };
    const parent = await store.createSession({ ...chat, accountId: "first" });
    await store.appendMessage({ sessionId: parent.id, role: "user", content: "Private question" });
    const continued = (await store.handOff(parent.id))!;
    const crossed = await store.createSession({ ...chat, accountId: "second", parentSessionId: parent.id });
    await store.appendMessage({ sessionId: crossed.id, role: "user", content: "Other question" });
    expect((await readThreadPage(store, continued, null, null)).messages.map(m => m.text)).toEqual(["Private question"]);
    expect((await readThreadPage(store, crossed, null, null)).messages.map(m => m.text)).toEqual(["Other question"]);
  } finally {
    await db.close();
  }
});
