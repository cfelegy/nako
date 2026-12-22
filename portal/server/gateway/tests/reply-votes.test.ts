import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { createDiscord } from "../modules/discord/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { slackAudience, slackHost, slackUser, teamSlack } from "./slack-host.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

async function runtimeAnswering(text: string) {
  const root = mkdtempSync(join(tmpdir(), "nako-votes-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async () => ({ text, outcome: "success" }),
  } });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => runtime.close());
  return runtime;
}

/** The platform log as kind, detail and the message each row is about, oldest first. */
const logged = async (runtime: NakoRuntime) =>
  (await runtime.store.db.selectFrom("platform_events").select(["kind", "detail", "message_id", "target_id", "user_id"]).orderBy("id").execute())
    .map((r) => [r.kind, r.detail, r.message_id ?? r.target_id, r.user_id]);

const savedVotes = (runtime: NakoRuntime) => runtime.store.db.selectFrom("reply_votes as v")
  .leftJoin("messages as m", "m.id", "v.row_id").select(["v.vote", "v.voter", "m.content as text"]).orderBy("v.voter").execute();

test("thumbs on the bot's Slack replies count as votes, old replies included, and taking one off takes it back", async () => {
  const runtime = await runtimeAnswering("**14 refunds** went out last week");
  const sockets: ServerWebSocket<undefined>[] = [];
  let posted = 0;
  // Slack shows an old bot message from before links were kept and a message from someone else; new
  // replies are found by the link kept when they were sent, not by reading them back.
  const history: Record<string, string> = { "50.0": "the replay finished with 0 mismatches", "60.0": "a human said this" };
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UHUMAN", "USAM", "UALEX", "URILEY"]);
      if (audience) return audience;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") {
        return Response.json({ ok: true, ts: `${100 + ++posted}.0` });
      }
      if (url.pathname === "/conversations.replies") {
        const ts = new URLSearchParams(await req.text()).get("ts")!;
        return Response.json({ ok: true, messages: history[ts] ? [{ ts, text: history[ts] }] : [] });
      }
      if (url.pathname === "/users.info") return slackUser(req, { real_name: "Alex" });
      return Response.json({ ok: true });
    }, websocket: { open(ws) { sockets.push(ws); ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  cleanups.push(() => void server.stop(true));
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await teamSlack(runtime, ["UHUMAN", "USAM", "UALEX", "URILEY"]);
  const slack = new SlackTransport(slackHost(runtime), { botToken: "t", appToken: "t", apiUrl: `http://127.0.0.1:${server.port}` });
  await slack.start();
  cleanups.push(() => slack.stop());
  await until(() => sockets.length === 1);
  let envelope = 0;
  const event = (e: Record<string, unknown>) => sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: String(++envelope), payload: { team_id: "TTEST", event: e } }));
  const react = (type: string, user: string, reaction: string, ts: string, itemUser = "UBOT") =>
    event({ type, user, reaction, item_user: itemUser, item: { type: "message", channel: "C1", ts } });

  // An old reply's chat, saved before this feature, so only its text can find it.
  const old = await runtime.ensureChat("slack", "C1:40.0");
  await runtime.store.appendMessage({ sessionId: old.id, role: "assistant", content: "The replay finished with **0** mismatches" });

  event({ type: "message", user: "UHUMAN", channel: "C1", channel_type: "channel", text: "<@UBOT> refunds?", ts: "1.0" });
  await until(() => posted === 1);
  await Bun.sleep(50);

  react("reaction_added", "UALEX", "+1::skin-tone-3", "101.0");
  await until(async () => (await logged(runtime)).length === 5);
  react("reaction_added", "USAM", "-1", "50.0");
  await until(async () => (await logged(runtime)).length === 6);
  react("reaction_added", "USAM", "+1", "60.0", "UHUMAN");
  await until(async () => (await logged(runtime)).length === 7);
  react("reaction_added", "URILEY", "tada", "101.0");
  await until(async () => (await savedVotes(runtime)).length === 2);
  expect(await savedVotes(runtime)).toEqual([
    { vote: 1, voter: "UALEX", text: "**14 refunds** went out last week" },
    { vote: -1, voter: "USAM", text: "The replay finished with **0** mismatches" },
  ]);

  react("reaction_removed", "USAM", "-1", "50.0");
  await until(async () => (await savedVotes(runtime)).length === 1);
  expect((await savedVotes(runtime))[0]?.vote).toBe(1);

  // Untagged chatter in a channel gets no turn but still lands in the log, with why; so do later edits and deletes.
  event({ type: "message", user: "UHUMAN", channel: "C1", channel_type: "channel", text: "lunch anyone", ts: "2.0" });
  await until(async () => (await logged(runtime)).length === 11);
  event({ type: "message", subtype: "message_changed", channel: "C1", message: { ts: "2.0", user: "UHUMAN", text: "lunch anyone?" }, previous_message: { ts: "2.0", user: "UHUMAN" } });
  await until(async () => (await logged(runtime)).length === 12);
  event({ type: "message", subtype: "message_deleted", channel: "C1", deleted_ts: "2.0", previous_message: { ts: "2.0", user: "UHUMAN" } });
  await until(async () => (await logged(runtime)).length === 13);
  // A post outside a turn (cron, send_message) is logged as the bot's, and its own edit shows up once.
  const [cron] = await slack.send("C1", "nightly replay: 0 mismatches");
  await slack.update("C1", cron!, "nightly replay: 0 mismatches, all clear");
  event({ type: "message", subtype: "message_changed", channel: "C1", message: { ts: cron, user: "UBOT", text: "nightly replay: 0 mismatches, all clear" }, previous_message: { ts: cron, user: "UBOT" } });
  react("reaction_added", "USAM", "rocket", cron!);
  await until(async () => (await logged(runtime)).length === 16);
  // Every reaction is kept, any emoji, on anyone's message, in the order it happened.
  expect(await logged(runtime)).toEqual([
    ["message", null, "1.0", "UHUMAN"],
    ["decision", "turn", "1.0", "UHUMAN"],
    ["sent", null, "101.0", "UBOT"],
    ["decision", "replied", "101.0", null],
    ["reaction_added", "+1::skin-tone-3", "101.0", "UALEX"],
    ["reaction_added", "-1", "50.0", "USAM"],
    ["reaction_added", "+1", "60.0", "USAM"],
    ["reaction_added", "tada", "101.0", "URILEY"],
    ["reaction_removed", "-1", "50.0", "USAM"],
    ["message", null, "2.0", "UHUMAN"],
    ["decision", "ignored", "2.0", "UHUMAN"],
    ["edited", null, "2.0", "UHUMAN"],
    ["deleted", null, "2.0", "UHUMAN"],
    ["sent", null, "102.0", "UBOT"],
    ["edited", null, "102.0", "UBOT"],
    ["reaction_added", "rocket", "102.0", "USAM"],
  ]);
});

const reaction = (user: string, emoji: string, author?: string) =>
  ({ user_id: user, channel_id: "101", message_id: "m1", emoji: { name: emoji }, ...(author ? { message_author_id: author } : {}), member: { user: { id: user, username: user === "204" ? "sam" : "riley" } } });

test("thumbs on the bot's Discord replies count as votes, and taking one off takes it back", async () => {
  const runtime = await runtimeAnswering("done, the cron runs at 6 AM");
  const sent: Record<string, string> = {};
  const { promise: connected, resolve: onOpen } = Promise.withResolvers<ServerWebSocket<undefined>>();
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/gateway" && srv.upgrade(req)) return;
      if (url.pathname === "/channels/101") return Response.json({ id: "101", type: 1, recipients: [{ id: "201" }] });
      const message = url.pathname.match(/channels\/[^/]+\/messages\/([^/]+)$/)?.[1];
      if (message && req.method === "GET") return Response.json({ id: message, content: sent[message] ?? "" });
      if (/channels\/[^/]+\/messages$/.test(url.pathname) && req.method === "POST") {
        const id = `m${Object.keys(sent).length + 1}`;
        sent[id] = (await req.json() as { content: string }).content;
        return Response.json({ id });
      }
      return Response.json({ id: "x" });
    },
    websocket: {
      open(ws) { onOpen(ws); ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, raw) {
        if ((JSON.parse(String(raw)) as { op: number }).op === 2) ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "s", resume_gateway_url: "ws://x", user: { id: "BOT" } } }));
      },
    },
  });
  cleanups.push(() => void server.stop(true));
  process.env.DISCORD_BOT_TOKEN = "t";
  cleanups.push(() => { delete process.env.DISCORD_BOT_TOKEN; });
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } } });
  await runtime.access.add("discord-users", ["201", "202", "203", "204"]);
  const host = new ModuleHost({ runtime, modules: [createDiscord({ gatewayUrl: `ws://127.0.0.1:${server.port}/gateway`, apiUrl: `http://127.0.0.1:${server.port}` })],
    portal: async () => ({}), notify: async () => undefined, post: async () => {}, judge: async () => null });
  host.start();
  cleanups.push(() => host.stop());
  const socket = await connected;
  await Bun.sleep(50);
  const dispatch = (t: string, d: unknown) => socket.send(JSON.stringify({ op: 0, s: 2, t, d }));

  dispatch("MESSAGE_CREATE", { id: "u1", channel_id: "101", content: "move the cron", author: { id: "201", username: "alex" } });
  await until(() => Object.keys(sent).length === 1);
  await Bun.sleep(50);

  dispatch("MESSAGE_REACTION_ADD", reaction("204", "👍", "BOT"));
  await until(async () => (await logged(runtime)).length === 5);
  dispatch("MESSAGE_REACTION_ADD", reaction("203", "👎🏽", "BOT"));
  dispatch("MESSAGE_REACTION_ADD", reaction("BOT", "👍", "BOT"));
  await until(async () => (await savedVotes(runtime)).length === 2);
  expect((await savedVotes(runtime)).map((v) => [v.voter, v.vote, v.text])).toEqual([
    ["203", -1, "done, the cron runs at 6 AM"],
    ["204", 1, "done, the cron runs at 6 AM"],
  ]);

  dispatch("MESSAGE_REACTION_REMOVE", reaction("203", "👎🏽"));
  await until(async () => (await savedVotes(runtime)).length === 1);
  expect((await savedVotes(runtime))[0]?.vote).toBe(1);

  dispatch("MESSAGE_REACTION_ADD", reaction("204", "🐢", "BOT"));
  await until(async () => (await logged(runtime)).length === 8);
  dispatch("MESSAGE_CREATE", { id: "u2", channel_id: "102", guild_id: "S1", content: "lunch anyone", author: { id: "202", username: "sam" } });
  await until(async () => (await logged(runtime)).length === 9);
  dispatch("MESSAGE_UPDATE", { id: "u2", channel_id: "102", content: "lunch anyone?", author: { id: "202", username: "sam" } });
  await until(async () => (await logged(runtime)).length === 10);
  dispatch("MESSAGE_UPDATE", { id: "u2", channel_id: "102", embeds: [] });
  dispatch("MESSAGE_DELETE", { id: "u2", channel_id: "102" });
  await until(async () => (await logged(runtime)).length === 11);
  await host.deliver("discord", { chatId: "G1" }, "nightly replay: 0 mismatches");
  await until(async () => (await logged(runtime)).length === 12);
  // The bot's own reactions stay out, an embed loading isn't an edit, and untagged chatter keeps no text; reactions are kept, any emoji.
  expect(await logged(runtime)).toEqual([
    ["message", null, "u1", "201"],
    ["decision", "turn", "u1", "201"],
    ["sent", null, "m1", "BOT"],
    ["decision", "replied", "m1", null],
    ["reaction_added", "👍", "m1", "204"],
    ["reaction_added", "👎🏽", "m1", "203"],
    ["reaction_removed", "👎🏽", "m1", "203"],
    ["reaction_added", "🐢", "m1", "204"],
    ["decision", "ignored", "u2", "202"],
    ["decision", "ignored", "u2", "202"],
    ["deleted", null, "u2", null],
    ["sent", null, "m2", "BOT"],
  ]);
});
