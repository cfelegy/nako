import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { profileScope } from "../delegation/slack-profiles.ts";
import { linkSlack, slackAudience, slackHost, slackUser, teamSlack } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("Slack did not receive the expected reply");
}

/** The policy part of a teammate's chat key in a verified C1 chat. */
async function workScope(runtime: NakoRuntime, user: string) {
  const config = await runtime.config.get();
  return profileScope(config, config.slack!.default_profile, { channel: "C1" }, user);
}

test("Slack replies in place, including threaded DMs, and ignores redelivery after socket reconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async req => ({ text: `answer: ${req.text.split("\n").at(-1)}`, outcome: "success" }),
  } });
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const sockets: ServerWebSocket<undefined>[] = [];
  const seen = new Set<string>();
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UHUMAN"], { UHUMAN: "D1" });
      if (audience) return audience;
      if (url.pathname === "/users.info") return slackUser(req);
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT"});
      if (url.pathname === "/apps.connections.open") return Response.json({ok: true, url: `ws://${url.host}/socket`});
      if (url.pathname === "/chat.postMessage") {
        const { channel, text, thread_ts } = await req.json();
        posts.push({ channel, ...(thread_ts ? { thread_ts } : {}), text });
        return Response.json({ ok: true, ts: `${posts.length}.5` });
      }
      return Response.json({ ok: url.pathname === "/chat.update" });
    }, websocket: {
      open(ws) { sockets.push(ws); ws.send(JSON.stringify({type: "hello"})); },
      message(_ws, raw) { seen.add(JSON.parse(String(raw)).envelope_id); },
    },
  });
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await teamSlack(runtime, ["UHUMAN"]);
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  function send(id: string, channel: string, ts: string, thread?: string, text = `<@UBOT> ${ts}`, parent?: string) {
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { team_id: "TTEST", event: {
      type: "message", user: "UHUMAN", channel, channel_type: channel === "D1" ? "im" : "channel", text, ts, thread_ts: thread, parent_user_id: parent,
    } } }));
  }
  try {
    await slack.start(); await until(() => sockets.length === 1);
    send("a", "C1", "1.0"); await until(() => posts.length >= 1);
    sockets[0]!.close(); await until(() => sockets.length === 2);
    send("retry", "C1", "1.0"); send("b", "C1", "2.0", "1.0"); await until(() => posts.length >= 2);
    send("c", "D1", "3.0"); await until(() => posts.length >= 3);
    send("d", "D1", "4.0", "3.0"); await until(() => posts.length >= 4);
    send("other", "C2", "5.0", "1.5", "unrelated", "UOTHER");
    send("under-reply", "C1", "6.0", "1.5", "follow-up"); await until(() => posts.length >= 5);
    const original = await runtime.store.db.selectFrom("sessions").select("id").where("chat_id", "like", "C1:1.0:%").executeTakeFirstOrThrow();
    expect((await runtime.store.getMessages(original.id)).filter(r => r.role === "user").map(r => r.content?.split("\n").at(-1))).toEqual(["1.0", "2.0", "follow-up"]);
    send("older-reply", "C1", "7.0", "90.0", "old thread", "UBOT"); await until(() => posts.length >= 6);
    expect(seen.has("retry")).toBe(true);
    expect(posts).toEqual([
      {channel: "C1", text: "answer: 1.0"}, {channel: "C1", thread_ts: "1.0", text: "answer: 2.0"},
      {channel: "D1", text: "answer: 3.0"}, {channel: "D1", thread_ts: "3.0", text: "answer: 4.0"},
      {channel: "C1", thread_ts: "1.5", text: "answer: follow-up"},
      {channel: "C1", thread_ts: "90.0", text: "answer: old thread"},
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a reply under a cron post sees the bot’s post but not messages from unadmitted people", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-thread-"));
  const prompts: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async req => { prompts.push(req.text); return { text: "on it", outcome: "success" }; },
  } });
  // Like Slack: the thread holds the cron post and every reply, and conversations.replies refuses a JSON body.
  const thread = [
    { ts: "100.1", user: "UBOT", bot_id: "B1", text: "ovh vps-4 is in stock, $27.50/mo" },
    { ts: "100.2", user: "UFRIEND", text: "nice" },
  ];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UHUMAN"], { UHUMAN: "D1" });
      if (audience) return audience;
      if (url.pathname === "/users.info") return slackUser(req);
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT", bot_id: "B1" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/conversations.replies") {
        if (req.headers.get("content-type")?.includes("json")) return Response.json({ ok: false, error: "invalid_arguments" });
        const form = new URLSearchParams(await req.text());
        return Response.json({ ok: true, messages: form.get("channel") === "C1" && form.get("ts") === "100.1" ? thread : [] });
      }
      if (url.pathname === "/chat.postMessage") {
        const body = await req.json();
        const ts = `100.${thread.length + 1}`;
        thread.push({ ts, user: "UBOT", bot_id: "B1", text: body.text });
        return Response.json({ ok: true, ts });
      }
      return Response.json({ ok: false });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await teamSlack(runtime, ["UHUMAN"]);
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  function reply(id: string, text: string) {
    const ts = `100.${thread.length + 1}`;
    thread.push({ ts, user: "UHUMAN", text });
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { team_id: "TTEST", event: {
      type: "message", user: "UHUMAN", channel: "C1", channel_type: "channel", text, ts, thread_ts: "100.1", parent_user_id: "UBOT",
    } } }));
  }
  try {
    await slack.start(); await until(() => sockets.length === 1);
    reply("a", "can you order one?"); await until(() => prompts.length === 1);
    reply("b", "the cheapest plan"); await until(() => prompts.length === 2);
    expect(prompts[0]).toContain("vps-4 is in stock");
    expect(prompts[0]).toEndWith("can you order one?");
    expect(prompts[1]).toEndWith("the cheapest plan");
    expect(prompts.join("")).not.toContain("nice");
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Slack resumes in the right thread but stays silent on NO_REPLY, ACL loss or a replaced binding", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-quiet-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  const writes: Array<{ method: string; channel: string; thread_ts?: string; text: string }> = [];
  let connected = false;
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    websocket: { open(ws) { connected = true; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
    async fetch(req, local) {
    const url = new URL(req.url);
    if (url.pathname === "/socket" && local.upgrade(req)) return;
    const audience = await slackAudience(req, ["U1"]);
    if (audience) return audience;
    if (url.pathname === "/users.info") return slackUser(req);
    if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
    if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
    const body = await req.json();
    if (body.text === "limited" && (await runtime.access.get("slack-users")).includes("U1")) {
      await runtime.access.remove("slack-users", ["U1"]);
      return new Response(null, { status: 429, headers: { "retry-after": "0" } });
    }
    writes.push({ method: url.pathname, channel: body.channel, thread_ts: body.thread_ts, text: body.text });
    return Response.json({ ok: true, ts: "2.0" });
  } });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  try {
    await runtime.config.set({ modules: { slack: { enabled: true } } });
    await teamSlack(runtime, ["U1"]);
    await slack.start(); await until(() => connected);
    const chatId = `C1:1.0:${await linkSlack(runtime, "U1")}${await workScope(runtime, "U1")}:team:U1`;
    const session = await runtime.ensureChat("slack", chatId, { userId: "U1" });
    const quiet = slack.resumeSink(chatId);
    for (const text of [" \nN", " \nNO_RE", " \nNO_REPLY\n"]) await quiet.text?.(text);
    await quiet.finished?.(session, { text: " \nNO_REPLY\n", outcome: "success" });
    const reply = slack.resumeSink(chatId);
    await reply.text?.("NO_REPLY is");
    await reply.finished?.(session, { text: "NO_REPLY is a marker", outcome: "success" });
    await reply.finished?.(session, { text: "limited", outcome: "success" });
    await reply.finished?.(session, { text: "not admitted", outcome: "success" });
    await runtime.access.add("slack-users", ["U1"]);
    await new ChatBindings(runtime.store).unlink("member-U1", "slack", "U1");
    await linkSlack(runtime, "U1");
    await slack.resumeSink(chatId).finished?.(session, { text: "old reply", outcome: "success" });
    await slack.send(chatId, "old delivery");
    expect(writes).toEqual([{ method: "/chat.postMessage", channel: "C1", thread_ts: "1.0", text: "NO_REPLY is a marker" }]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a failed turn passes private error details to neither the home channel nor the shared chat", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-failed-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  const writes: Array<{ channel: string; text: string }> = [];
  let connected = false;
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    websocket: { open(ws) { connected = true; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
    async fetch(req, local) {
    const url = new URL(req.url);
    if (url.pathname === "/socket" && local.upgrade(req)) return;
    const audience = await slackAudience(req, ["U1"]);
    if (audience) return audience;
    if (url.pathname === "/users.info") return slackUser(req);
    if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
    if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
    const body = await req.json();
    writes.push({ channel: body.channel, text: body.text });
    return Response.json({ ok: true, ts: "2.0" });
  } });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", homeChannel: "DHOME", apiUrl: `http://127.0.0.1:${server.port}` });
  try {
    await runtime.config.set({ modules: { slack: { enabled: true } } });
    await teamSlack(runtime, ["U1"]);
    await slack.start(); await until(() => connected);
    const chatId = `C1:${await linkSlack(runtime, "U1")}${await workScope(runtime, "U1")}:team:U1`;
    const session = await runtime.ensureChat("slack", chatId, { userId: "U1" });
    await slack.resumeSink(chatId).finished?.(session, { text: "The turn failed: Unable to connect", outcome: "failure" });
    expect(writes).toEqual([
      { channel: "C1", text: "something went wrong on my end, try again in a minute." },
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("an untagged reply joins a thread the bot posted in, even when someone else started it", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-joined-"));
  const prompts: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async req => { prompts.push(req.text.split("\n").at(-1)!); return { text: "on it", outcome: "success" }; },
  } });
  // An alert bot starts both threads; a cron script posted the bot's note under the first one.
  const threads: Record<string, Array<{ ts: string; user?: string; bot_id?: string; text: string }>> = {
    "200.1": [{ ts: "200.1", bot_id: "BALERT", text: "TruemedApiError" }, { ts: "200.2", user: "UBOT", bot_id: "B1", text: "API-40P: needs fix" }],
    "300.1": [{ ts: "300.1", bot_id: "BALERT", text: "NotFoundError" }],
  };
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UHUMAN"], { UHUMAN: "D1" });
      if (audience) return audience;
      if (url.pathname === "/users.info") return slackUser(req);
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT", bot_id: "B1" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/conversations.replies") {
        const form = new URLSearchParams(await req.text());
        return Response.json({ ok: true, messages: threads[form.get("ts")!] ?? [] });
      }
      return Response.json({ ok: true, ts: "999.1" });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await teamSlack(runtime, ["UHUMAN"]);
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  function reply(id: string, parent: string, ts: string, text: string) {
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: id, payload: { team_id: "TTEST", event: {
      type: "message", user: "UHUMAN", channel: "C1", channel_type: "channel", text, ts, thread_ts: parent, parent_user_id: "UALERT",
    } } }));
  }
  try {
    await slack.start(); await until(() => sockets.length === 1);
    reply("a", "300.1", "300.2", "anyone seen this?");
    reply("b", "200.1", "200.3", "what is that row?"); await until(() => prompts.length === 1);
    await Bun.sleep(50);
    expect(prompts).toEqual(["what is that row?"]);
    expect(await runtime.store.db.selectFrom("sessions").select("id").where("chat_id", "like", "C1:300.1:%").execute()).toEqual([]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Slack posts markdown as mrkdwn: links, bold, headers and strikes convert, code and Slack tags stay", async () => {
  const runtime = new NakoRuntime({ rootHome: mkdtempSync(join(tmpdir(), "nako-slack-")), database: await openDatabase(":memory:"), facade: createStubFacade() });
  const posts: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    posts.push(((await req.json()) as { text: string }).text);
    return Response.json({ ok: true, ts: "1" });
  } });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", homeChannel: "C1", apiUrl: `http://127.0.0.1:${server.port}` });
  try {
    await slack.deliver(null, [
      "## Done **today**",
      "**shipped** the fix, ~~not~~ *really* [open the thread](https://portal.nako.bot/#/c/abc) for <@U012345678>",
      "`[x](y) **z**` and <https://a.b|kept>",
      "```ts\n**raw** [a](b)\n```",
    ].join("\n"));
    expect(posts).toEqual([[
      "*Done today*",
      "*shipped* the fix, ~not~ _really_ <https://portal.nako.bot/#/c/abc|open the thread> for <@U012345678>",
      "`[x](y) **z**` and <https://a.b|kept>",
      "```\n**raw** [a](b)\n```",
    ].join("\n")]);
  } finally {
    server.stop(true);
  }
});

const cell = (text: string) => ({ type: "raw_text", text });

test("Slack posts markdown tables as table blocks between the prose, numbers right-aligned", async () => {
  const runtime = new NakoRuntime({ rootHome: mkdtempSync(join(tmpdir(), "nako-slack-")), database: await openDatabase(":memory:"), facade: createStubFacade() });
  const posts: unknown[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    posts.push(await req.json());
    return Response.json({ ok: true, ts: "1" });
  } });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", homeChannel: "C1", apiUrl: `http://127.0.0.1:${server.port}` });
  const empty = { type: "rich_text", elements: [{ type: "rich_text_section", elements: [] }] };
  try {
    await slack.deliver(null, [
      "the **entry**:",
      "| account | debit | credit |",
      "|---|---|---|",
      "| Cash | 1,200.00 | |",
      "| `Revenue` | | (1,200.00) |",
      "",
      "```",
      "| not | a table |",
      "|---|---|",
      "```",
    ].join("\n"));
    expect(posts).toEqual([{
      channel: "C1",
      text: "the *entry*:\n| account | debit | credit |\n|---|---|---|\n| Cash | 1,200.00 | |\n| `Revenue` | | (1,200.00) |\n```\n| not | a table |\n|---|---|\n```",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "the *entry*:" } },
        {
          type: "table",
          column_settings: [{ align: "left" }, { align: "right" }, { align: "right" }],
          rows: [
            [cell("account"), cell("debit"), cell("credit")],
            [cell("Cash"), cell("1,200.00"), empty],
            [cell("Revenue"), empty, cell("(1,200.00)")],
          ],
        },
        { type: "section", text: { type: "mrkdwn", text: "```\n| not | a table |\n|---|---|\n```" } },
      ],
    }]);
  } finally {
    server.stop(true);
  }
});
