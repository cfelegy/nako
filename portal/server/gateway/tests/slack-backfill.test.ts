import { afterEach, expect, test } from "bun:test";
import { backfillSlack } from "../backfill/slack.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { PlatformLog } from "../../../../agent/src/db/platform-log.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const DAY = 86_400;
const T = 1_000_000;
const ts = (seconds: number) => `${seconds}.000100`;

async function issueCode(store: SessionStore) {
  await new ConfigStore(store).set({ modules: { slack: { enabled: true } } });
  const code = await new ChatBindings(store).issue("slack", "U1");
  if (!code) throw new Error("Expected a DM code");
  return code;
}

/** A fake Slack: channel C1 where the bot posted at the top level at T, and channel C2 where it only replied in one thread. */
function fakeSlack(code: string) {
  const history: Record<string, Array<Record<string, unknown>>> = {
    D1: [
      { ts: ts(T), user: "U1", text: "!link" },
      { ts: ts(T + 1), user: "UBOT", text: "Nako link code: ABCDE-FGHJK" },
    ],
    C1: [
      { ts: ts(T - 2 * DAY), user: "UOLD", text: "too old to keep" },
      { ts: ts(T - DAY / 2), user: "UALEX", text: "is the deploy green?", reactions: [{ name: "turtle", users: ["USAM", "UBOT"] }] },
      { ts: ts(T), user: "UBOT", bot_id: "BBOT", text: "yes, all green", reply_count: 1, reply_users: ["USAM"] },
      { ts: ts(T + 10), user: "USAM", text: "ASSET-TRACK", subtype: undefined },
      { ts: ts(T + 12), user: "USAM", text: `pasted:\n${code}` },
      { ts: ts(T + 11), user: "USAM", attachments: [{ text: "Nako link code: ABCDE-FGHJK" }] },
      { ts: ts(T + 20), user: "USAM", subtype: "channel_join", text: "<@USAM> has joined" },
    ],
    C2: [
      { ts: ts(T - 5 * DAY), user: "UALEX", text: "chatter nobody asked the bot about" },
      { ts: ts(T - 3 * DAY), user: "UALEX", text: "can someone check the replay?", reply_count: 4, reply_users: ["UALEX", "UBOT"] },
    ],
  };
  const replies: Record<string, Array<Record<string, unknown>>> = {
    [`C1:${ts(T)}`]: [history.C1![2]!, { ts: ts(T + 30), thread_ts: ts(T), user: "USAM", text: "and staging?", reactions: [{ name: "rocket", users: ["UALEX"] }] }],
    [`C2:${ts(T - 3 * DAY)}`]: [
      history.C2![1]!,
      { ts: ts(T - 2 * DAY), thread_ts: ts(T - 3 * DAY), user: "UALEX", text: "stale bump" },
      { ts: ts(T + 200), thread_ts: ts(T - 3 * DAY), user: "UALEX", text: "bump" },
      { ts: ts(T + 300), thread_ts: ts(T - 3 * DAY), user: "UBOT", bot_id: "BBOT", text: "0 mismatches" },
      { ts: ts(T + 400), thread_ts: ts(T - 3 * DAY), user: "UALEX", text: "thanks" },
    ],
  };
  let rateLimited = false;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const method = new URL(req.url).pathname.slice(1);
    const params = new URLSearchParams(await req.text());
    // One rate limit on the first history read, which the backfill has to wait out.
    if (method === "conversations.history" && !rateLimited) {
      rateLimited = true;
      return new Response("", { status: 429, headers: { "retry-after": "0" } });
    }
    if (method === "auth.test") return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT" });
    if (method === "users.conversations") return Response.json({ ok: true, channels: [{ id: "D1" }, { id: "C1" }, { id: "C2" }, { id: "CNONE" }] });
    if (method === "users.info") return Response.json({ ok: true, user: { profile: { display_name: params.get("user")!.toLowerCase().slice(1) } } });
    if (method === "conversations.history") {
      const channel = params.get("channel")!;
      if (!history[channel]) return Response.json({ ok: false, error: "channel_not_found" });
      return Response.json({ ok: true, messages: history[channel]!.toReversed() });
    }
    if (method === "conversations.replies") return Response.json({ ok: true, messages: replies[`${params.get("channel")}:${params.get("ts")}`] ?? [] });
    return Response.json({ ok: false, error: "unknown_method" });
  } });
  cleanups.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

test("a backfill keeps chats the bot posted in from a day before its first post, skips what the log has, and reruns without duplicates", async () => {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  const log = new PlatformLog(store);
  // The live log already caught Sam's thread reply as it happened.
  await log.record({ platform: "slack", kind: "message", channel: "C1", messageId: ts(T + 30), threadId: ts(T), userId: "USAM", text: "and staging?" });
  const api = fakeSlack(await issueCode(store));
  const run = () => backfillSlack({ store, botToken: "t", api, pace: 0 });

  expect(await run()).toEqual({ conversations: 2, threads: 2, messages: 4, sent: 2, reactions: 2, skipped: 1 });

  const rows = await store.db.selectFrom("platform_events").select(["kind", "channel", "message_id", "target_id", "user_id", "user_name", "detail", "text", "backfilled", "at"])
    .execute();
  // Ordered by the message each row is about; the live row carries the clock time it was caught at.
  rows.sort((x, y) => x.channel.localeCompare(y.channel) || Number(x.message_id ?? x.target_id) - Number(y.message_id ?? y.target_id) || x.kind.localeCompare(y.kind));
  expect(rows.map((r) => [r.channel, r.kind, r.message_id ?? r.target_id, r.user_id, r.detail ?? r.text, Number(r.backfilled)])).toEqual([
    // C1: from a day before the bot's first top-level post; the older message and the join notice stay out.
    ["C1", "message", ts(T - DAY / 2), "UALEX", "is the deploy green?", 1],
    ["C1", "reaction_added", ts(T - DAY / 2), "USAM", "turtle", 1],
    ["C1", "sent", ts(T), "UBOT", "yes, all green", 1],
    ["C1", "message", ts(T + 10), "USAM", "ASSET-TRACK", 1],
    ["C1", "message", ts(T + 30), "USAM", "and staging?", 0],
    ["C1", "reaction_added", ts(T + 30), "UALEX", "rocket", 1],
    // C2: only the thread the bot replied in, from a day before its reply; channel chatter and older thread replies stay out.
    ["C2", "message", ts(T + 200), "UALEX", "bump", 1],
    ["C2", "sent", ts(T + 300), "UBOT", "0 mismatches", 1],
    ["C2", "message", ts(T + 400), "UALEX", "thanks", 1],
  ]);
  // Backfilled rows keep the message's own time and sender name.
  expect(rows.find((r) => r.message_id === ts(T - DAY / 2))).toMatchObject({ at: T - DAY / 2 + 0.0001, user_name: "alex" });

  expect(await run()).toEqual({ conversations: 2, threads: 2, messages: 0, sent: 0, reactions: 0, skipped: 7 });
  expect(await store.db.selectFrom("platform_events").select("id").execute()).toHaveLength(9);
});

test("a dry run counts what it would add and writes nothing", async () => {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  const counts = await backfillSlack({ store, botToken: "t", api: fakeSlack(await issueCode(store)), dryRun: true, pace: 0 });
  expect(counts).toEqual({ conversations: 2, threads: 2, messages: 5, sent: 2, reactions: 2, skipped: 0 });
  expect(await store.db.selectFrom("platform_events").select("id").execute()).toHaveLength(0);
});
