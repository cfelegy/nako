import { afterEach, expect, test } from "bun:test";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { PlatformLog } from "../../../../agent/src/db/platform-log.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { createMessageLogTools } from "../tools/message-log.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function world() {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  // Slack still holds a channel the log has never seen.
  const slackHistory: Record<string, Array<{ ts: string; user: string | null; text: string; thread_ts: string | null }>> = {
    COLD: [{ ts: "5.0", user: "UOLD", text: "from before logging", thread_ts: null }],
  };
  const [tool] = createMessageLogTools(store, async (channel) => slackHistory[channel] ?? []);
  const ctx = { sessionId: "s", accountId: "default", rootHome: "/tmp", cwd: "/tmp" };
  const read = (args: Record<string, unknown>) => tool!.execute(tool!.parameters.parse(args), ctx) as Promise<Record<string, unknown>>;
  return { log: Object.assign(new PlatformLog(store), { store }), read };
}

const base = { platform: "slack", channel: "C1" };
const row = { profile: "default", platform: "slack", channel: "C1", thread_id: null, user_id: null, user_name: null, detail: null, reason: null,
  target_id: null, session_id: null, raw: null };

test("the log answers queries by channel, thread, kind and text, and one message comes back with everything about it", async () => {
  const { log, read } = await world();
  await log.record({ ...base, kind: "message", messageId: "1.0", userId: "UALEX", text: "is the deploy green?" });
  await log.record({ ...base, kind: "decision", targetId: "1.0", detail: "turn" });
  await log.record({ ...base, kind: "sent", messageId: "2.0", threadId: "1.0", userId: "UBOT", text: "yes, all green" });
  await log.record({ ...base, kind: "decision", messageId: "2.0", targetId: "1.0", detail: "replied" });
  await log.record({ ...base, kind: "reaction_added", targetId: "2.0", userId: "USAM", detail: "turtle" });
  await log.record({ ...base, kind: "message", messageId: "3.0", userId: "USAM", text: "lunch anyone" });

  const deploy = await read({ platform: "slack", channel: "C1", text: "DEPLOY" });
  expect(deploy.source).toBe("log");
  expect((deploy.rows as Array<{ message_id: string }>).map((r) => r.message_id)).toEqual(["1.0"]);

  const reactions = await read({ kinds: ["reaction_added"] });
  expect(reactions.rows).toMatchObject([{ target_id: "2.0", user_id: "USAM", detail: "turtle" }]);

  const thread = await read({ platform: "slack", channel: "C1", thread: "1.0", kinds: ["message", "sent"] });
  expect((thread.rows as Array<{ text: string }>).map((r) => r.text)).toEqual(["yes, all green", "is the deploy green?"]);

  const reply = await read({ platform: "slack", channel: "C1", message_id: "2.0" });
  expect((reply.rows as Array<{ kind: string; detail?: string }>).map((r) => [r.kind, r.detail])).toEqual([
    ["sent", undefined], ["decision", "replied"], ["reaction_added", "turtle"],
  ]);

  // A backfilled row logged later but sent earlier sorts by when it was sent.
  await log.store.db.insertInto("platform_events").values({ ...row, at: 1, kind: "message", message_id: "0.5", text: "from before logging", backfilled: 1 }).execute();
  const oldest = await read({ platform: "slack", channel: "C1", kinds: ["message"] });
  expect((oldest.rows as Array<{ message_id: string; backfilled?: boolean }>).at(-1)).toMatchObject({ message_id: "0.5", backfilled: true });

  // Newest first, paged back from the last row's id.
  const first = await read({ limit: 2 });
  expect((first.rows as Array<{ message_id?: string; kind: string }>).map((r) => r.kind)).toEqual(["message", "reaction_added"]);
  const next = await read({ limit: 2, before: first.before });
  expect((next.rows as Array<{ kind: string }>).map((r) => r.kind)).toEqual(["decision", "sent"]);
});

test("a Slack channel the log has never seen is read from Slack; one it has seen never is", async () => {
  const { log, read } = await world();
  await log.record({ ...base, kind: "message", messageId: "1.0", text: "lunch anyone" });

  const cold = await read({ platform: "slack", channel: "COLD" });
  expect(cold).toEqual({ source: "slack", messages: [{ ts: "5.0", user: "UOLD", text: "from before logging", thread_ts: null }] });

  const noMatch = await read({ platform: "slack", channel: "C1", text: "deploy" });
  expect(noMatch).toEqual({ source: "log", rows: [] });
});
