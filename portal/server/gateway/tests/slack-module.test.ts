import { pendingAdmissions } from "../delegation/admissions.ts";
import { answerRequest, requestInbox } from "../delegation/requests.ts";
import { afterEach, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ServerWebSocket } from "bun";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createAgentFacade } from "../facade.ts";
import { linkSlack } from "./slack-host.ts";
import { profileScope } from "../delegation/slack-profiles.ts";
import { driveSync } from "../modules/drive_sync/index.ts";
import { erp } from "../modules/erp/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { createSlack } from "../modules/slack/index.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

async function userInfo(req: Request) {
  const id = (await req.formData()).get("user");
  if (id === "UAPP") return Response.json({ ok: true, user: { id, deleted: false, is_bot: true } });
  if (id === "UUNKNOWN") return Response.json({ ok: true, user: { id, deleted: false } });
  if (typeof id === "string" && ["U123", "U456", "ULOCAL", "USTAFF", "UEXTERNAL", "UGUEST", "UMISSING"].includes(id)) {
    return Response.json({ ok: true, user: { id, name: "sky", is_bot: false, deleted: false,
      team_id: id === "UEXTERNAL" ? "TOTHER" : "TTEST", is_restricted: id === "UMISSING" ? undefined : id === "UGUEST", is_ultra_restricted: false } });
  }
  return Response.json({ ok: false });
}

/** A stand-in Slack: Socket Mode connections it can push events down, and a Web API that keeps what the bot posts. */
function fakeSlack() {
  const sockets: ServerWebSocket<undefined>[] = [];
  const channelInfo = { is_channel: true, is_private: true, is_im: false, is_shared: false, is_ext_shared: false, is_member: true, is_mpim: false };
  let opened = 0;
  const handshake = { automatic: true };
  const acks: string[] = [];
  const cleared: string[] = [];
  const history = { broken: false, pages: new Map<string, object[]>() };
  const source = { members: ["U123", "U456", "USTAFF", "ULOCAL"],
    reply: { ts: "12.123456", thread_ts: "10.000000", user: "U456", text: "blue posters for a surprise" } };
  const audiences = new Map([["C1", ["U123", "U456", "USTAFF", "ULOCAL"]], ["C2", source.members], ["G1", ["U123", "U456"]]]);
  const uploads: Buffer[] = [];
  const shares: unknown[] = [];
  const failures: number[] = [];
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  async function page(req: Request, url: URL) {
    const params = await req.formData();
    const channel = String(params.get("channel"));
    const key = params.has("ts") ? `${channel}:${params.get("ts")}` : channel;
    const saved = history.pages.get(key);
    if (saved) return Response.json({ ok: true, messages: saved });
    if (channel.startsWith("D")) {
      const messages = posts.flatMap((post, i) => post.channel === channel
        ? [{ ts: `${i + 1}.0`, user: "UBOT", text: post.text, thread_ts: post.thread_ts }] : []);
      return Response.json({ ok: true, messages });
    }
    if (channel === "C2" && params.get("ts") === source.reply.thread_ts) {
      return Response.json({ ok: true, messages: [{ ts: source.reply.thread_ts, user: "USTAFF", text: "private parent" }, source.reply] });
    }
    const replies = url.pathname === "/conversations.replies" && params.get("ts") === "40.0";
    if (replies && params.has("cursor")) return Response.json({ ok: false });
    return Response.json({ ok: true, response_metadata: replies && history.broken ? { next_cursor: "next" } : {}, messages: [
      ...(replies ? Array.from({ length: 18 }, (_, i) => ({ ts: `40.${20 + i}`, user: "USTAFF", text: "following" })) : []),
      { ts: "40.0", user: "UAPP", bot_id: "BREPORT", text: "*Page:* <https://example.com/items>" + " ".repeat(800) + "\n*Feedback:* show quantity on items" },
      { ts: "40.9", user: "UAPP", bot_id: "BREPORT", thread_ts: "40.0", text: "unrelated bot" },
      { ts: "50.0", text: "!link", user: "U123" },
      { ts: "69.0", user: "U456", thread_ts: "64.0", text: "Yes, please." },
      { ts: "51.0", text: "private", user: "U456" },
    ] });
  }
  async function postMessage(req: Request) {
    const failure = failures.shift();
    if (failure) return new Response(null, { status: failure });
    const body = await req.json() as { channel: string; text: string; thread_ts?: string };
    posts.push({ channel: body.channel, text: body.text, ...(body.thread_ts ? { thread_ts: body.thread_ts } : {}) });
    return Response.json({ ok: true, ts: `${posts.length}.0` });
  }
  async function upload(req: Request, url: URL) {
    if (url.pathname === "/files.getUploadURLExternal") return Response.json({ ok: true, file_id: "FOUT", upload_url: "https://files.slack.com/upload" });
    if (url.pathname === "/upload") uploads.push(Buffer.from(await req.arrayBuffer()));
    if (url.pathname === "/files.completeUploadExternal") shares.push(await req.json());
    if (url.pathname === "/files.info") return Response.json({ ok: true, file: { shares: { private: { C1: [{ ts: "90.0" }], DU456: [{ ts: "90.0" }], DUSTAFF: [{ ts: "91.0" }] } } } });
    return Response.json({ ok: true });
  }
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/users.list") return Response.json({ ok: true, members: [{ id: "U123", name: "sky" }] });
      if (url.pathname === "/users.info") return userInfo(req);
      if (url.pathname === "/conversations.info") {
        const id = (await req.formData()).get("channel");
        return Response.json({ ok: true, channel: { ...channelInfo, id } });
      }
      if (url.pathname === "/conversations.members") {
        const id = (await req.formData()).get("channel");
        return Response.json({ ok: true, members: audiences.get(String(id)) });
      }
      if (url.pathname === "/conversations.open") {
        const { users } = await req.json();
        return Response.json({ ok: true, channel: { id: users === "U123" ? "D9" : `D${users}` } });
      }
      if (["/conversations.history", "/conversations.replies"].includes(url.pathname)) {
        return page(req, url);
      }
      if (url.pathname === "/socket" && srv.upgrade(req)) return;
      if (/^\/(?:files\.|upload$)/.test(url.pathname)) return upload(req, url);
      if (url.pathname === "/auth.test") return Response.json({ ok: true, user_id: "UBOT", bot_id: "BSELF", team_id: "TTEST" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") return postMessage(req);
      if (url.pathname === "/reactions.remove") cleared.push((await req.json()).timestamp);
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) { opened += 1; sockets.push(ws); if (handshake.automatic) ws.send(JSON.stringify({ type: "hello" })); },
      message(_ws, data) { acks.push(JSON.parse(String(data)).envelope_id); },
      close(ws) { sockets.splice(sockets.indexOf(ws), 1); },
    },
  });
  cleanups.push(() => void server.stop(true));
  let n = 0;
  const event = (body: Record<string, unknown>, teamId = "TTEST", socket?: ServerWebSocket<undefined>) => {
    if (!socket) expect(sockets).toHaveLength(1);
    (socket ?? sockets[0]!).send(JSON.stringify({ type: "events_api", envelope_id: `e${++n}`, payload: { team_id: teamId, event: body } }));
  };
  const say = (channel: string, ts: string, text: string, thread?: string, user = "U123") => {
    event({ type: "message", user, channel, channel_type: channel.startsWith("D") ? "im" : "channel", text, ts, thread_ts: thread });
  };
  const downloads: string[] = [];
  const apiUrl = `http://127.0.0.1:${server.port}`;
  const slackFetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === apiUrl) return fetch(input, init);
    if (url.href === "https://files.slack.com/upload") return fetch(`${apiUrl}/upload`, init);
    if (new Headers(init?.headers).get("authorization") !== "Bearer xoxb-test") return new Response(null, { status: 403 });
    downloads.push(url.href);
    if (url.pathname.endsWith("photo.png")) return new Response(picture);
    if (url.pathname.endsWith("redirect.csv") && init?.redirect === "error") return Response.redirect("https://other.invalid/");
    return new Response("x,42");
  }) as typeof fetch;
  return { uploads, shares, history, source, channel: channelInfo, failures, sockets, handshake, acks, cleared, event, opened: () => opened, posts, say, downloads, connection: { apiUrl, fetch: slackFetch } };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-module-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const prompts: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async (req) => ({ text: `reply ${prompts.push(req.text)}`, outcome: "success" }),
  } });
  cleanups.push(() => runtime.close());
  process.env.SLACK_BOT_TOKEN = "xoxb-test";
  process.env.SLACK_APP_TOKEN = "xapp-test";
  cleanups.push(() => { delete process.env.SLACK_BOT_TOKEN; delete process.env.SLACK_APP_TOKEN; });
  const slack = fakeSlack();
  const host = (off: string[] = []) => {
    const made = new ModuleHost({ runtime, modules: [createSlack(slack.connection), driveSync, erp], off, portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
    cleanups.push(async () => { try { await until(() => !runtime.busy); } finally { made.stop(); } });
    return made;
  };
  return { runtime, slack, host, prompts };
}

test("Slack connects only while enabled, --no-slack keeps it off, and turning it back on opens one connection", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await Bun.sleep(100);
  expect(slack.opened()).toBe(0);

  await runtime.access.add("slack-admins", ["U123"]);
  await live.set("slack", { enabled: true, settings: { my_account: "U123" } });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "1.0", "hi");
  await until(() => slack.posts.length === 1);

  await runtime.store.createSession({ source: "slack", chatId: "D2", accountId: "other", userId: "U2", chatType: "dm" });
  await runtime.store.createSession({ source: "slack", chatId: "C1", userId: "U3", chatType: "channel" });
  const targets = async () => (await live.view()).find((m) => m.name === "drive_sync")!.fields.find((f) => f.key === "alert_target")!.destinations;
  expect((await targets())?.map((d) => d.target)).toEqual(["slack:me", "slack:D1"]);
  await live.set("slack", { enabled: false });
  expect(await targets()).toEqual([]);
  await until(() => slack.sockets.length === 0);
  expect(live.platforms()).toEqual([]);
  expect(() => live.deliver("slack", { chatId: "C1" }, "nowhere")).toThrow("slack isn't connected");

  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "2.0", "again");
  await until(() => slack.posts.length === 2);
  await Bun.sleep(100);
  expect(slack.posts).toEqual([{ channel: "D1", text: "reply 1" }, { channel: "D1", text: "reply 2" }]);
  live.stop();
  await until(() => slack.sockets.length === 0);

  await runtime.config.set({ modules: { slack: { enabled: true } } });
  const flagged = host(["slack"]);
  flagged.start();
  await Bun.sleep(100);
  expect(slack.sockets).toHaveLength(0);
});

test("after a handover each message is answered once by the new Nako, the old one still posts without reconnecting, and old thread links still route", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.config.set({ modules: { slack: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } } });
  await runtime.access.add("slack-users", ["U123"]);
  const token = await linkSlack(runtime, "U123");
  // A thread the bot replied in before Slack was a module, linked to the chat it continues.
  await runtime.store.setKv("slack-reply:default:C1:9.0", "C1:8.0");
  const old = host();
  old.start();
  await until(() => slack.sockets.length === 1);
  slack.say("C1", "10.0", "HELLO-WORLD", "9.0");
  await until(() => slack.posts.length === 1);
  expect(slack.posts[0]).toEqual({ channel: "C1", text: "reply 1", thread_ts: "9.0" });
  const chats = await runtime.store.db.selectFrom("sessions").select("chat_id").where("user_id", "=", "U123").execute();
  expect(chats.map(chat => chat.chat_id)).toEqual([expect.stringMatching(new RegExp(`^C1:8\\.0:${token}:p[a-f0-9]{32}:team:U123$`))]);

  const next = host();
  await next.prepareSlack();
  const replacement = slack.sockets[1]!;
  // A retry landing on the other socket must not start a second turn.
  slack.event({ type: "message", user: "U123", channel: "C1", channel_type: "channel", text: "HELLO-WORLD", ts: "10.0", thread_ts: "9.0" }, "TTEST", replacement);
  slack.event({ type: "message", user: "U123", channel: "D9", channel_type: "im", text: "during", ts: "11.0" }, "TTEST", replacement);
  next.start(await old.suspend());
  await until(() => slack.sockets.length === 1);
  expect(slack.acks).toEqual(["e1"]);
  next.activate();
  await until(() => slack.acks.length === 3);
  expect(slack.acks).toEqual(["e1", "e2", "e3"]);
  await until(() => slack.posts.length === 2);

  // send_message from a turn the old Nako is finishing, and a cron post from the new one.
  expect(await old.deliver("slack", { chatId: "C1", threadId: "9.0" }, "from the old one")).toEqual(["3.0"]);
  expect(await next.deliver("slack", { chatId: "C2" }, "from cron")).toEqual(["4.0"]);
  await Bun.sleep(100);
  expect(slack.posts.slice(1)).toEqual([
    { channel: "D9", text: "reply 2" },
    { channel: "C1", text: "from the old one", thread_ts: "9.0" },
    { channel: "C2", text: "from cron" },
  ]);
  expect(slack.sockets).toHaveLength(1);
  expect(slack.opened()).toBe(2);
});

test("a replacement disconnected before Slack's hello leaves the old socket answering messages", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.access.add("slack-admins", ["U123"]);
  const old = host();
  old.start();
  await old.set("slack", { enabled: true, settings: { my_account: "U123" } });
  await until(() => slack.sockets.length === 1);
  slack.handshake.automatic = false;
  const preparing = host().prepareSlack();
  await until(() => slack.sockets.length === 2);
  slack.sockets[1]!.close();
  await expect(preparing).rejects.toThrow();
  await until(() => slack.sockets.length === 1);
  slack.say("D1", "1.0", "still here?");
  await until(() => slack.cleared.includes("1.0"));
  expect(slack.posts).toEqual([{ channel: "D1", text: "reply 1" }]);
});

test("a teammate's turn rechecks channel access and replies in its original thread after handover", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.config.set({ modules: { slack: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } } });
  await runtime.access.add("slack-users", ["U123"]);
  const old = host();
  const checks: boolean[] = [];
  runtime.facade.runTurn = async request => {
    await old.suspend();
    const workspace = request.slackEvent!.workspace!;
    checks.push(await workspace.verify());
    slack.channel.is_shared = true;
    checks.push(await workspace.verify());
    slack.channel.is_shared = false;
    return { text: "finished", outcome: "success" };
  };
  old.start();
  await until(() => slack.sockets.length === 1);
  slack.say("C1", "10.0", "<@UBOT> update the sheet", "9.0");
  await until(() => !slack.sockets.length && !runtime.busy && slack.posts.length === 1);
  expect(checks).toEqual([true, false]);
  expect(slack.posts).toEqual([{ channel: "C1", text: "finished", thread_ts: "9.0" }]);
});

test("my Slack account comes from owner chats, and a failed lookup leaves DM me pointed at the saved user", async () => {
  const { runtime, slack, host } = await setup();
  const live = host();
  live.start();
  await runtime.store.createSession({ source: "slack", chatId: "D1", userId: "U123", displayName: "Alex" });
  await runtime.store.createSession({ source: "slack", chatId: "D2", userId: "U456", accountId: "other", displayName: "Alex" });
  const accounts = (await live.view()).find((m) => m.name === "slack")!.fields[0]!.accounts!;
  expect(accounts.map((a) => a.id)).toEqual(["U123"]);
  await live.set("slack", { enabled: true, settings: { my_account: accounts[0]!.id } });
  await expect(live.set("slack", { settings: { my_account: "U999" } })).rejects.toThrow();
  const token = await linkSlack(runtime, "U456");
  await runtime.ensureChat("slack", `D2:${token}:dm:U456`, { userId: "U456", chatType: "dm" });
  const choices = (await live.view()).find(m => m.name === "slack")!.fields[0]!.accounts!;
  expect(choices.map(a => a.id)).not.toContain("U456");
  await expect(live.set("slack", { settings: { my_account: "U456" } })).rejects.toThrow();
  await live.deliver("slack", { chatId: "me" }, "private");
  expect(slack.posts).toEqual([{ channel: "D9", text: "private" }]);
});

test("Slack identifies the linked account, not an admin with the same display name", async () => {
  const { runtime, slack, host, prompts } = await setup();
  await runtime.access.add("slack-admins", ["U123", "U456"]);
  const live = host();
  live.start();
  await live.set("slack", { enabled: true, settings: { my_account: "U123" } });
  await until(() => slack.sockets.length === 1);
  await runtime.config.update(config => { config.slack = { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } }; });
  await runtime.access.add("slack-users", ["U123", "U456"]);
  await linkSlack(runtime, "U456");
  slack.say("D1", "1.0", "hello");
  await until(() => slack.posts.length === 1);
  slack.say("DU456", "2.0", "hello", undefined, "U456");
  await until(() => slack.posts.length === 2);
  expect(prompts[0]).toContain("<@U123>, the owner (sky)");
  expect(prompts[1]).toContain("<@U456> (sky)");
});

test("only a verified human's own DM gets a claimable !link code, kept out of chat, votes, history and the log", async () => {
  const { runtime, slack, host, prompts } = await setup();
  const live = host();
  live.start();
  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  const dm = { type: "message", user: "U123", channel: "D9", channel_type: "im", text: "!link" };
  const refused = [
    { channel: "C1", channel_type: "channel" }, { channel: "D9", channel_type: "mpim" }, { channel: "D2" },
    { text: "!link extra" }, { bot_id: "B1" }, { app_id: "A1" }, { user: "UAPP", channel: "DUAPP" },
    { user: "UUNKNOWN", channel: "DUUNKNOWN" }, { edited: { user: "U123" } }, { files: [{ name: "test.txt" }] },
  ];
  for (const [i, body] of refused.entries()) slack.event({ ...dm, ts: `10.${i}`, ...body });
  slack.say("D9", "11.0", "private before linking");
  await Bun.sleep(100);
  expect(slack.posts.length).toBe(0);

  slack.say("D9", "12.0", "  !link  ");
  await until(() => slack.posts.length === 1);
  const post = slack.posts[0]!;
  expect(post.channel).toBe("D9");
  const code = post.text.match(/\b[A-Z0-9]{5}-[A-Z0-9]{5}\b/)?.[0];
  await runtime.store.setKv("portal:role:staff", "user");
  expect(await new ChatBindings(runtime.store).claim("staff", code ?? "")).toBe(true);
  await runtime.config.update(config => { config.slack = { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } }; });
  await runtime.access.add("slack-users", ["U123"]);
  slack.say("D9", "1.0", post.text, undefined, "UBOT");
  slack.event({ ...dm, ts: "13.0", text: "forwarded", attachments: [{ text: post.text }] });
  slack.event({ ...dm, ts: "14.0", subtype: "message_changed", message: { user: "U123", ts: "12.0", text: post.text } });
  for (const user of ["U123", "U456"]) {
    slack.event({ type: "reaction_added", user, reaction: "+1", item_user: "UBOT", item: { type: "message", channel: "D9", ts: "1.0" } });
  }
  slack.say("D9", "14.1", `pasted:\n${code}`);
  slack.say("C1", "15.0", "<@UBOT> !link");
  slack.say("D9", "16.0", "can you check HELLO-WORLD and ASSET-TRACK");
  await until(() => slack.posts.length >= 2);
  slack.event({ type: "reaction_added", user: "U456", reaction: "+1", item_user: "UBOT", item: { type: "message", channel: "D9", ts: "2.0" } });
  await Bun.sleep(50);
  expect(prompts.map(p => p.endsWith("can you check HELLO-WORLD and ASSET-TRACK"))).toEqual([true]);
  expect(prompts.join("")).not.toContain(code!);
  expect(slack.posts.length).toBe(2);
  expect(await runtime.store.db.selectFrom("reply_votes").select("voter").execute()).toEqual([]);
  const rows = await runtime.store.db.selectFrom("platform_events").selectAll().execute();
  expect(JSON.stringify(rows).includes(code!)).toBe(false);
  expect(/!link|private before linking|U456|forwarded/.test(JSON.stringify(rows))).toBe(false);
  const history = await live.history("slack", "D9", undefined, 50);
  expect(history?.length).toBe(1);
  expect((history?.[0] as { text: string } | undefined)?.text === "reply 1").toBe(true);
});

function draftCall(wire: string, last: string) {
  if (wire.includes("earlier this week") && !wire.includes("show quantity on items")) throw Error("Missing feedback");
  const path = wire.includes("outside scope") ? "infra/access.ts" : "src/items.ts";
  if (!last.includes("privateMarker")) return { name: "read_source", args: { path } };
  return { name: "propose_edits", args: {
    title: "Show item quantity", edits: [{ path, before: "['name']", after: "['name', 'quantity']" }],
  } };
}

const helpOffer = "that change is blocked. would you like me to ask the owner for help?";

function teamReply(last: string, stalled: boolean) {
  if (stalled) return last.includes("blocked") ? helpOffer : "try again?";
  const link = last.match(/https:\/\/slack\.com\/archives\/[^"\\]+/)?.[0];
  return link ?? (last.includes("No draft.") ? "which quantity?" : last.includes("/pull/42") ? "https://github.com/example/shop/pull/42" : last.includes("order-789") ? "found" : "waiting");
}

function teamCall(last: string) {
  if (last.includes("list team members")) return { name: "tool_call", args: { calls: [
    { name: "team_permissions", arguments: { action: "list" } },
  ] } };
  const grant = last.match(/give (U456|ULOCAL) access/);
  if (grant) return { name: "tool_call", args: { calls: [
    { name: "team_permissions", arguments: { action: "set", slack_id: grant[1], permissions: "Use shipment details." } },
  ] } };
  if (last.includes("find shipments")) return { name: "tool_search", args: { queries: ["dispatch", "warehouse"] } };
  if (last.includes("describe shipments")) return { name: "tool_describe", args: { names: "mcp__warehouse__lookup_order" } };
  if (last.includes("run shipments")) return { name: "tool_call", args: { calls: [
    { name: "mcp__warehouse__lookup_order", arguments: { parcel: "789" } },
  ] } };
  if (last.includes("find thread")) return { name: "find_my_slack_thread", args: { query: "blue posters" } };
  if (last.includes("check requests")) return { name: "owner_requests", args: { action: "list" } };
  const human = last.split("<coworker_request>").at(-1)!;
  if (human.split("[Current message]").at(-1)!.includes("please") || human.includes("get on it") || human.includes("available units")) return { name: "request_code_change", args: {} };
  if (last.includes("involve owner") || last.includes("request access to stock")) return { name: "request_owner_help", args: { offered: false, question: "Can I check the catalog and reply here?" } };
  if (last.includes("warehouse/")) return { name: "tool_call", args: { calls: [{ name: last.includes("warehouse/write") ? "mcp__warehouse__write" : "mcp__warehouse__orders", arguments: {} }] } };
}

function proofResponse(id: string, last: string, wire: string, home: string) {
  if (last.includes("check the poster proof")) return modelResponse(id, "", { name: "tool_call", args: { calls: [
    { name: "send_message", arguments: { target: "slack:C1", message: "Private notes" } },
    { name: "return_result", arguments: { message: "MEDIA:/tmp/private" } },
  ] } });
  if (last.includes("tool_result") && !wire.includes("print approved")) return modelResponse(id, "", { name: "read_file", args: { path: join(home, "proof.txt") } });
  if (last.includes("print approved")) return modelResponse(id, "Private notes for the owner. The proof is ready.");
  if (!last.includes("tool_result") && wire.includes("print approved")) {
    return modelResponse(id, "", { name: "return_result", args: { message: "The proof is ready." } });
  }
  return modelResponse(id, "Done.");
}

function helpResponse(id: string, tools: { name: string }[] = [], last: string, wire: string, home: string) {
  const current = last.split("[Current message]").at(-1)!;
  if (tools.some(t => t.name === "send_to_requester")) {
    if (last.includes("tool_result") || last.includes("already handled")) return modelResponse(id, "Private summary.");
    return modelResponse(id, "", { name: "send_to_requester", args: { message: "Here's the proof.", files: [join(home, "proof.zip")] } });
  }
  if (last.includes("tool_result") && last.includes("prepared")) return modelResponse(id, helpOffer);
  if (current.includes("change stock")) return modelResponse(id, "", { name: "prepare_owner_help", args: {} });
  if (current.includes("\\nyes")) return modelResponse(id, "", { name: "request_owner_help", args: { offered: true, question: "Can I update the stock count and confirm in this DM?" } });
  if (tools.some(t => t.name === "return_result")) return proofResponse(id, last, wire, home);
  if (!tools.length && last.includes("The proof is ready.") && last.includes("poster proof") && !wire.includes("blue ink")) {
    return modelResponse(id, "Your poster is ready.");
  }
  if (last.includes("proof status?") && wire.includes("Your poster is ready.") && !wire.includes("blue ink")) {
    return modelResponse(id, "Still ready.");
  }
}

function modelResponse(id: string, text: string, call?: { name: string; args: unknown }) {
  const block = call ? { type: "tool_use", id, name: call.name } : { type: "text" };
  const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text };
  const events = [{ type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 }];
  return new Response(events.map(data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

async function team(options: { guest?: boolean; work?: boolean; github?: (url: string, init: RequestInit) => Promise<Response> } = {}) {
  const { runtime, slack, host } = await setup();
  const live = host();
  writeFileSync(join(runtime.rootHome, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  await runtime.access.add("slack-users", ["U123", "U456", "USTAFF"]);
  await runtime.access.add("slack-admins", ["U123", "USTAFF"]);
  await runtime.config.set({
    model: { provider: "anthropic", default: "claude-sonnet-5-5" },
    slack: { coworker_access: true, team_preset: options.guest ? "shared" : undefined, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } },
    modules: {
      slack: { enabled: true, settings: { my_account: "U123" } },
    },
  });
  if (!options.guest) await linkSlack(runtime, "U456");
  await linkSlack(runtime, "USTAFF");
  const responses: string[] = [];
  const inbox: string[] = [];
  runtime.facade = createAgentFacade(runtime, { githubFetch: options.github, connectMcp: !!options.work, modules: live, moduleMcp: config => live.mcp(config),
    onSendMessage: options.work ? async ({ target, message }) => { inbox.push(`${target} ${message}`); return { ok: true }; } : undefined,
    portalApiCall: async (_, path) => path === "/team-members" ? [] : [
    { id: "shared", name: "Team", instructions: "owner-only", pick: { provider: "anthropic", model: "claude-sonnet-5-5", effort: "", speed: "" } },
  ], fetch: async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) return fetch(url, init);
    const wire = String(init?.body);
    const body = JSON.parse(wire);
    const last = JSON.stringify(body.messages.at(-1));
    responses.push(wire);
    const id = `t${responses.length}`;
    const help = helpResponse(id, body.tools, last, wire, runtime.rootHome);
    if (help) return help;
    const authoring = body.tools?.some((t: { name: string }) => t.name === "read_source");
    const clarify = (wire.includes("choose a quantity") || wire.includes("please")) && !wire.includes("available units");
    const stalled = !authoring && !last.includes("tool_result") && last.includes("available units,");
    if (authoring && wire.includes("available units") && !["choose a quantity", "which quantity?", "show quantity on items"].every(text => wire.includes(text))) {
      throw Error("Missing draft context");
    }
    const run = authoring ? !clarify && !last.includes("proposed") : !stalled && body.tools?.length && !last.includes("tool_result");
    const text = teamReply(last, stalled);
    return modelResponse(id, text, run ? (authoring ? draftCall(wire, last) : teamCall(last)) : undefined);
  } });
  live.start();
  await until(() => slack.sockets.length === 1);
  return { runtime, slack, live, host, responses, inbox };
}

const created = (data: unknown) => Response.json(data, { status: 201 });

async function draftTeam() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sha = "a".repeat(40), head = "b".repeat(40), path = "src/items.ts";
  const repo = { id: 1, full_name: "example/shop", default_branch: "develop", visibility: "private", private: true };
  const pulls: { head: string; base: string; draft: boolean }[] = [];
  const refs: string[] = [];
  const trees: unknown[] = [];
  const commits: string[] = [];
  const faults: { loseResponse?: boolean; beforeBlob?: () => void } = {};
  const github = async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname.replace("/repos/example/shop", "");
    const body = JSON.parse(String(init.body ?? "{}"));
    switch (route) {
      case "/app/installations/2/access_tokens": return created({ token: "ghs_test", permissions: body.permissions, repositories: [repo] });
      case "": return Response.json(repo);
      case "/git/ref/heads/develop": return Response.json({ ref: "refs/heads/develop", object: { type: "commit", sha } });
      case `/git/commits/${sha}`: return Response.json({ sha, tree: { sha } });
      case `/git/trees/${sha}`: return Response.json({ truncated: false, tree: [path, "infra/access.ts"].map(name => ({ path: name, type: "blob", mode: "100644", sha, size: 55 })) });
      case `/git/blobs/${sha}`: faults.beforeBlob?.(); return Response.json({ encoding: "base64", content: Buffer.from("const privateMarker = ['name'];").toString("base64") });
      case "/git/trees": trees.push(body.tree); return created({ sha });
      case "/git/commits": commits.push(body.message); return created({ sha: head });
      case "/git/refs": refs.push(body.ref); return created({ ref: body.ref, object: { sha: head } });
      case "/pulls":
        if (init.method === "GET") return Response.json(Array.from({ length: 100 }, (_, i) => ({ title: `Update translations ${i}` })));
        pulls.push(body);
        if (faults.loseResponse) throw Error("response lost");
        return created({ number: 42, state: "open", draft: body.draft, head: { repo, ref: body.head, sha: head }, base: { repo, ref: body.base, sha } });
      default: throw Error("Unexpected GitHub request");
    }
  };
  const { runtime, slack, responses, inbox, live, host } = await team({ guest: true, work: true, github });
  runtime.vault().put("SHOP_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString().replaceAll("\n", " "));
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Read team orders." }, draft_channels: { C1: {
      team: "TTEST", feedback_bot: "BREPORT", requesters: ["U456"], draft_only: ["ULOCAL"], repo: repo.full_name, id: 1, base: "develop", roots: ["src/"],
      app_id: 123, key: "SHOP_KEY", installation: 2, preset: "shared", allow_same_repo: true,
    } } };
  });
  await runtime.access.add("slack-users", ["UEXTERNAL"]);
  let finished = 0;
  runtime.onThread(signal => { if (signal.event === "turn_finished") finished++; });
  const reply = async (ts: string, text: string, user: string, thread = "40.0") => {
    const next = slack.posts.length + 1;
    const turn = finished + 1;
    slack.say("C1", ts, text, thread, user);
    await until(() => finished === turn && slack.posts.length === next);
    return slack.posts.at(-1)!;
  };
  const restart = async () => {
    live.stop();
    await until(() => !slack.sockets.length);
    host().start();
    await until(() => slack.sockets.length === 1);
  };
  return { runtime, slack, responses, inbox, path, pulls, refs, trees, commits, faults, reply, restart };
}

const ambiguous = "<@UBOT> get on it, choose a quantity";

for (const sender of ["U456", "ULOCAL"]) {
  test(`a draft clarification accepts the requester's answer across a restart without another tag (${sender})`, async () => {
    const { runtime, reply, pulls, restart } = await draftTeam();
    await runtime.config.update(config => {
      config.slack!.people = [{ slack_id: "U456", permissions: "Prepare drafts." }];
    });
    expect(await reply("41.0", ambiguous, sender)).toMatchObject({ thread_ts: "40.0", text: "which quantity?" });
    expect(pulls).toHaveLength(0);
    await restart();
    expect(await reply("43.0", "available units", sender)).toMatchObject({ channel: "C1", thread_ts: "40.0", text: expect.stringContaining("/pull/42") });
    expect(pulls).toMatchObject([{ draft: true }]);
  });
}

test("a workspace reply sends only the original request from that person and thread, not a PR", async () => {
  const { runtime, reply, pulls } = await draftTeam();
  expect((await reply("41.0", "<@UBOT> change stock", "U456")).text).toBe(helpOffer);
  await reply("42.0", "<@UBOT> yes", "USTAFF");
  await reply("43.0", "<@UBOT> yes", "U456", "42.0");
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  await reply("44.0", "<@UBOT> yes", "U456");
  await reply("45.0", "<@UBOT> yes", "U456");
  const inbox = await requestInbox(runtime.store);
  expect(inbox.items).toMatchObject([{ ask: "change stock", link: "https://slack.com/archives/C1/p41000000" }]);
  expect(pulls).toEqual([]);
});

test("a private instruction includes the earlier Slack ask and sends only the selected file once, never the note", async () => {
  const { runtime, live, slack, responses, inbox } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Review stock." } };
  });
  const say = async (ts: string, text: string, thread?: string) => {
    const before = slack.posts.length;
    slack.say("DU456", ts, text, thread, "U456");
    await until(() => slack.posts.length > before && !runtime.busy);
  };
  await say("40.0", "other thread", "30.0");
  await say("41.0", "Can I have the poster archive?");
  await say("42.0", "change stock B");
  await say("43.0", "yes");
  await say("44.0", "later topic");
  const [item] = (await requestInbox(runtime.store)).items;
  expect(item).toMatchObject({ ask: "change stock B", nako_ask: "Can I update the stock count and confirm in this DM?" });
  const before = slack.posts.slice();
  const bytes = Buffer.from([80, 75, 3, 4, 255, 0, 128]);
  const path = join(runtime.rootHome, "proof.zip");
  writeFileSync(path, bytes);
  const answer = { decision: "reply", instruction: true, text: `Send them ${path} but don't mention the draft.` };
  responses.length = 0;
  await answerRequest(runtime, live, item.id, answer);
  await until(() => responses.length > 0 && !runtime.busy);
  expect(responses[0]).toContain("Can I have the poster archive?");
  expect(responses[0]).toContain("Assistant: waiting");
  expect(responses[0]).toContain(item.nako_ask!);
  expect(responses[0]).toContain(answer.text);
  expect(responses[0]).not.toMatch(/other thread|later topic/);
  await expect(answerRequest(runtime, live, item.id, answer)).rejects.toThrow();
  await live.flushReplies();
  expect(slack.uploads).toEqual([bytes]);
  expect(slack.shares).toEqual([{ channel_id: "DU456", initial_comment: "Here's the proof.", files: [{ id: "FOUT", title: "proof.zip" }] }]);
  expect(slack.posts).toEqual(before);
  expect(inbox).toEqual([]);
  expect((await requestInbox(runtime.store)).items[0].delivery).toBe("sent");

  await say("45.0", "involve owner: send proof.zip to another chat");
  const count = slack.posts.length;
  const pending = (await requestInbox(runtime.store)).items[0];
  responses.length = 0;
  await answerRequest(runtime, live, pending.id, { ...answer, text: "already handled" });
  await until(() => responses.length > 0 && !runtime.busy);
  await live.flushReplies();
  expect(slack.posts).toHaveLength(count);
  expect(slack.uploads).toHaveLength(1);
  expect((await requestInbox(runtime.store)).pending).toBe(0);

  await say("46.0", `involve owner: send ${path}`);
  const untrusted = (await requestInbox(runtime.store)).items[0];
  responses.length = 0;
  await answerRequest(runtime, live, untrusted.id, { ...answer, text: "Send them the poster." });
  await until(() => responses.length > 1 && !runtime.busy);
  expect(slack.uploads).toHaveLength(1);
  expect((await requestInbox(runtime.store)).items[0].delivery).toBe("private");

  const original = await runtime.store.createSession({ source: "portal", userId: "owner" });
  await runtime.store.appendMessage({ sessionId: original.id, role: "assistant", content: `Poster archive\nMEDIA:${path}` });
  await say("47.0", "involve owner: a different poster");
  const revoked = (await requestInbox(runtime.store)).items[0];
  await runtime.access.add("slack-blocked", ["U456"]);
  responses.length = 0;
  await answerRequest(runtime, live, revoked.id, { ...answer, text: "Send them the archive from our private chat." });
  await until(() => responses.length > 1 && !runtime.busy);
  expect((await requestInbox(runtime.store)).items[0].delivery).toBe("blocked");
  expect(slack.uploads).toHaveLength(1);
  expect(slack.posts).toHaveLength(count + 2);
}, 20_000);

test("a private instruction can forward an unchanged file from another DM only with a matching owner upload receipt", async () => {
  const { runtime, live, slack, responses } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Review stock." } };
  });
  const path = join(runtime.rootHome, "proof.zip");
  const bytes = Buffer.from([80, 75, 3, 4, 255, 0, 128]);
  writeFileSync(path, bytes);
  const owner = await runtime.store.createSession({ source: "portal", userId: "owner" });
  const calls = [{ name: "send_message", arguments: { target: "slack:DUSTAFF", message: "Proof", media_files: [path] } }];
  const receipt = async (id: string, ts: unknown) => {
    await runtime.store.appendMessage({ sessionId: owner.id, role: "assistant", toolCalls: JSON.stringify([{ id, name: "tool_call", arguments: { calls } }]) });
    const results = [{ ok: true, platform: "slack", chat_id: "DUSTAFF", ts }];
    await runtime.store.appendMessage({ sessionId: owner.id, role: "tool", toolCallId: id, toolName: "tool_call", content: JSON.stringify({ results }) });
  };
  const forward = async (ts: string) => {
    const before = slack.posts.length;
    slack.say("DU456", ts, "involve owner: another copy", undefined, "U456");
    await until(() => slack.posts.length > before && !runtime.busy);
    const [request] = (await requestInbox(runtime.store)).items;
    responses.length = 0;
    await answerRequest(runtime, live, request.id, { decision: "reply", instruction: true, text: "Send them the poster archive from the staff DM." });
    await until(() => responses.length > 1 && !runtime.busy);
    await live.flushReplies();
  };
  const sent = await live.deliver("slack", { chatId: "DUSTAFF" }, `Proof\nMEDIA:${path}`);
  await receipt("other", ["12.0"]);
  await forward("50.0");
  expect(slack.uploads).toEqual([bytes]);
  await receipt("confirmed", sent);
  await forward("51.0");
  expect(slack.uploads).toEqual([bytes, bytes]);
  expect(slack.shares[1]).toMatchObject({ channel_id: "DU456", files: [{ title: "proof.zip" }] });
  writeFileSync(path, "replaced");
  const later = new Date(Date.now() + 1000);
  utimesSync(path, later, later);
  await forward("52.0");
  expect(slack.uploads).toEqual([bytes, bytes]);
}, 20_000);

test("a Slack DM help offer can be answered in its own reply thread but not a different one", async () => {
  const { runtime, slack } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Read stock only." } };
  });
  const say = async (ts: string, text: string, thread?: string) => {
    const before = slack.posts.length;
    slack.say("DU456", ts, text, thread, "U456");
    await until(() => slack.posts.length > before && !runtime.busy);
  };
  await say("41.0", "change stock A");
  await say("42.0", "yes", "90.0");
  await say("43.0", "change stock B");
  await say("44.0", "yes", "3.0");
  expect((await requestInbox(runtime.store)).items.map(item => item.ask)).toEqual(["change stock B"]);
});

test("a tagged draft retry uses the same requester's clarification after a restart", async () => {
  const { reply, pulls, restart, runtime } = await draftTeam();
  expect((await reply("41.0", ambiguous, "U456")).text).toBe("which quantity?");
  expect((await reply("42.0", "available units, thanks", "U456")).text).toBe("try again?");
  await restart();
  await reply("43.0", "<@UBOT> please", "ULOCAL");
  expect(pulls).toHaveLength(0);
  expect((await reply("44.0", "<@UBOT> please", "U456")).text).toContain("/pull/42");
  expect(pulls).toMatchObject([{ draft: true }]);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
});

test("a tagged yes to an owner offer from before the update sends the draft clarification to Requests, not GitHub or DMs", async () => {
  const { reply, pulls, restart, runtime, inbox, responses } = await draftTeam();
  expect((await reply("41.0", "<@UBOT> please", "U456")).text).toBe("which quantity?");
  expect((await reply("42.0", "available units, blocked", "U456")).text).toBe(helpOffer);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  // Old releases logged deliveries but had no draft metadata or persistent questions.
  await runtime.store.db.updateTable("platform_events").set({ raw: null }).where("kind", "=", "decision").execute();
  await runtime.store.db.deleteFrom("kv").where("key", "like", "module:slack:default:%").execute();
  await restart();
  await reply("43.0", "<@UBOT> other request", "USTAFF");
  responses.length = 0;
  const receipt = await reply("44.0", "<@UBOT> please", "U456");
  const { items } = await requestInbox(runtime.store);
  expect(items).toMatchObject([{ link: "https://slack.com/archives/C1/p44000000" }]);
  expect(items[0].ask).toMatch(/show quantity on items.*please.*which quantity\?.*available units, blocked.*ask the owner for help\?.*please/s);
  expect(items[0].ask).not.toMatch(/other request|following|privateMarker/);
  expect(responses).toEqual([]);
  expect(receipt).toMatchObject({ thread_ts: "40.0", text: expect.stringContaining("inbox") });
  expect(pulls).toHaveLength(0);
  expect(inbox).toEqual([]);
});

test("only a listed teammate can send a draft clarification to the owner, even without a tag after restart", async () => {
  const { reply, pulls, restart, runtime, inbox, responses } = await draftTeam();
  for (const [sender, ts] of [["ULOCAL", 41], ["U456", 44]] as const) {
    await reply(`${ts}.0`, ambiguous, sender);
    expect((await reply(`${ts + 1}.0`, "available units, blocked", sender)).text).toBe(helpOffer);
  }
  await restart();
  responses.length = 0;
  await reply("46.0", "<@UBOT> please", "ULOCAL");
  expect(responses).toEqual([]);
  expect((await requestInbox(runtime.store)).pending).toBe(0);
  await reply("47.0", "yes, please", "U456");
  const { items } = await requestInbox(runtime.store);
  expect(items.map(item => item.ask)).toEqual([expect.stringMatching(/show quantity on items.*available units, blocked.*yes, please/s)]);
  expect(pulls).toEqual([]);
  expect(inbox).toEqual([]);
});

test("a draft clarification cannot be used by another requester, in another thread or after removal", async () => {
  const { runtime, reply, pulls, responses } = await draftTeam();
  await runtime.config.update(config => { config.slack!.draft_channels!.C1!.requesters!.push("USTAFF"); });
  // Establish both chats first so an untagged message gets a turn even without a pending draft.
  await reply("39.5", "<@UBOT> widgets", "U456", "39.0");
  await reply("40.5", "<@UBOT> widgets", "USTAFF");
  expect((await reply("41.0", ambiguous, "U456")).text).toBe("which quantity?");
  responses.length = 0;
  expect((await reply("42.0", "available units", "USTAFF")).text).not.toContain("/pull/");
  expect((await reply("43.0", "available units", "U456", "39.0")).text).not.toContain("/pull/");
  await runtime.config.update(config => { config.slack!.draft_channels!.C1!.requesters = ["USTAFF"]; });
  expect((await reply("44.0", "<@UBOT> available units", "U456")).text).not.toContain("/pull/");
  expect(responses.flatMap(wire => JSON.parse(wire).tools ?? []).map(tool => tool.name)).not.toContain("request_code_change");
  expect(pulls).toHaveLength(0);
});

test("a draft-only requester gets one draft in the feedback thread without source or host access", async () => {
  const { slack, responses, inbox, path, pulls, refs, trees, commits, faults, reply } = await draftTeam();
  const request = "Asked for that earlier this week too! <@UBOT> - get on it.";
  slack.event({ type: "message", channel_type: "channel", channel: "C1", user: "U456", bot_id: "BREPORT", ts: "40.0", text: request });
  slack.say("C1", "41.0", request, "40.0", "UEXTERNAL");
  slack.say("C2", "42.0", request, "40.0", "U456");
  await until(() => slack.posts.length === 1);
  expect(pulls).toEqual([]);
  expect(responses.join("")).not.toContain("show quantity");
  expect(responses.flatMap(wire => JSON.parse(wire).tools ?? []).map(tool => tool.name)).not.toContain("request_code_change");
  slack.say("C1", "42.1", request, "40.0", "USTAFF");
  await until(() => slack.posts.length === 2);
  expect(pulls).toEqual([]);
  expect(responses.at(-1)).toContain("show quantity on items");
  const draftStart = responses.length;
  slack.history.broken = true;
  slack.say("DLOCAL", "42.2", request, undefined, "ULOCAL");
  slack.say("C2", "42.3", request, "40.0", "ULOCAL");
  slack.say("C1", "42.4", "get on it", "40.0", "ULOCAL");
  slack.event({ type: "app_mention", channel: "C1", user: "ULOCAL", ts: "43.0", thread_ts: "40.0", text: request });
  await until(() => slack.posts.length === 4);
  expect(slack.posts[2]).toEqual({ channel: "DULOCAL", text: expect.stringContaining("access request") });
  expect(slack.posts[3]).toMatchObject({ channel: "C1", thread_ts: "40.0", text: expect.stringContaining("https://github.com/example/shop/pull/42") });
  expect(JSON.parse(responses.at(-1)!).tools.map((tool: { name: string }) => tool.name)).toEqual(["request_code_change"]);
  expect(pulls).toMatchObject([{ draft: true, base: "develop" }]);
  expect(refs).toEqual([`refs/heads/${pulls[0]!.head}`]);
  expect(commits).toEqual([expect.stringContaining("[skip ci]")]);
  expect(pulls[0]!.head).not.toBe("develop");
  expect(trees).toMatchObject([[{ path, content: "const privateMarker = ['name', 'quantity'];" }]]);
  expect(inbox).toEqual([]);
  expect(responses.join("")).not.toMatch(/infra\/access|unrelated bot/);
  expect(responses.slice(draftStart).join("")).not.toMatch(/spawn_thread|secret_share/);
  expect(responses.at(-1)).not.toContain("privateMarker");
  slack.say("C1", "44.0", request, "40.0", "U456");
  await until(() => slack.posts.length === 5);
  expect(slack.posts[4]!.text).toContain("/pull/42");
  expect(pulls).toHaveLength(1);

  const ask = async (ts: string, text: string, thread: string) => {
    expect((await reply(ts, text, "U456", thread)).text).not.toContain("/pull/");
  };
  await ask("44.2", "get on it", "40.0");
  slack.say("C1", "45.0", "<@UBOT> get on it outside scope", undefined, "U456");
  await until(() => slack.posts.at(-1)?.thread_ts === "45.0");
  expect(slack.posts.at(-1)!.text).not.toContain("/pull/");
  faults.beforeBlob = () => { slack.channel.is_shared = true; };
  const posted = slack.posts.length;
  slack.say("C1", "46.0", "<@UBOT> get on it", "45.1", "U456");
  await until(() => slack.channel.is_shared === true);
  slack.say("C1", "47.0", "<@UBOT> get on it", "46.1", "U456");
  await Bun.sleep(200);
  expect(slack.posts).toHaveLength(posted);
  expect(trees).toHaveLength(1);
  faults.beforeBlob = undefined;
  slack.channel.is_shared = false;
  faults.loseResponse = true;
  await ask("48.0", "<@UBOT> get on it", "47.1");
  await ask("49.0", "<@UBOT> get on it", "47.1");
  expect(pulls).toHaveLength(2);
  expect(refs).toHaveLength(2);
});

function warehouse(writes: string[], beforeRead: () => Promise<void>, identities?: string[]) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    identities?.push(`${req.headers.get("x-service")}:${req.headers.get("authorization")}`);
    if (new URL(req.url).pathname === "/offline") return new Response("internal failure", { status: 503 });
    const mcp = new McpServer({ name: "warehouse", version: "1" });
    mcp.registerTool("lookup-order", { description: "Get dispatch details", inputSchema: { parcel: z.number() } },
      async ({ parcel }) => ({ content: [{ type: "text", text: `order-${parcel}` }] }));
    mcp.registerTool("orders", {}, async () => {
      await beforeRead();
      return { content: [{ type: "text", text: "order-789" }] };
    });
    for (const name of ["lookup_order", "write"]) {
      mcp.registerTool(name, { description: "Private dispatch changes" }, async () => { writes.push("changed"); return { content: [] }; });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    return transport.handleRequest(req);
  } });
  cleanups.push(() => void server.stop(true));
  return server;
}

test("a teammate can still get the owner's answer to a request saved under an old Slack link scope", async () => {
  const { runtime, live, slack } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Review posters." } };
  });
  writeFileSync(join(runtime.rootHome, "proof.txt"), "print approved. blue ink");
  // Stored by the previous release, before linked thread snapshots were retired.
  const linkedTurn = "62b2876c-99b7-4014-8323-c5b8382a2162";
  const chat = "C1:7.0:guest:p4fbe4d3f7b8e6ce6b740806a332b7fa8:team:U456";
  const session = await runtime.ensureChat("slack", chat, { userId: "U456", chatType: "thread" });
  const ask = "check the poster proof <https://example.slack.com/archives/C2/p10000000>";
  const message = await runtime.store.appendMessage({ sessionId: session.id, role: "user", content: ask, sender: { type: "user", id: "U456" } });
  const id = crypto.randomUUID();
  const origin = { source: "slack", chat, user: "U456", account: "default", generation: null, message: message.id, thread: "7.0",
    channelType: "channel", currentOnly: true, external: { id: "19.0", workspace: "TTEST", bot: "UBOT", linkedTurn } };
  await runtime.store.db.insertInto("owner_requests").values({ id, session_id: session.id, origin: JSON.stringify(origin),
    requester: "sky", place: "Slack channel", ask, created: Date.now() / 1000, expires: null }).execute();
  await answerRequest(runtime, live, id, { decision: "accept", text: "" });
  await until(async () => !runtime.busy && ["sent", "blocked"].includes((await requestInbox(runtime.store)).items[0].delivery ?? ""));
  expect(slack.posts.at(-1)).toEqual({ channel: "C1", thread_ts: "7.0", text: "Your poster is ready." });
});

test("only a verified teammate's own Slack files reach the turn, and a newly shared channel gets no reply", async () => {
  const { runtime, slack, host } = await setup();
  await runtime.access.add("slack-users", ["U456"]);
  await runtime.config.set({ slack: { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Read uploads." } } });
  let turns = 0;
  cleanups.push(runtime.onThread(event => { if (event.event === "turn_finished") turns++; }));
  runtime.facade.runTurn = async request => {
    const contents = await Promise.all(request.attachments.map(path => Bun.file(path).text()));
    if (request.text.includes("change audience")) slack.channel.is_shared = true;
    if (request.text.includes("export")) {
      const path = `/team-exports/${request.session.id}/${crypto.randomUUID()}/report.csv`;
      return { text: `done\nMEDIA:${path}\nMEDIA:${path}\nMEDIA:/etc/hosts`, outcome: "success", exports: new Map([[path, Buffer.from("total\n42")]]) };
    }
    return { text: contents.join(" ") || "none", outcome: "success" };
  };
  const live = host();
  live.start();
  await live.set("slack", { enabled: true });
  await until(() => slack.sockets.length === 1);
  const url = "https://files.slack.com/files-pri/TTEST-F1/download/";
  const file = { id: "F1", user: "U456", size: 4, name: "qty.csv", is_external: false, mode: "hosted", url_private_download: url + "qty.csv" };
  const share = (ts: string, text: string, files: object[]) => slack.event({ type: "message", subtype: "file_share", channel: "C1", channel_type: "channel",
    user: "U456", text: `<@UBOT> ${text}`, ts, thread_ts: "64.0", files });
  share("70.0", "read these", [file, { ...file, user: "U123" }, { ...file, id: "F2" }, { ...file, size: 30_000_000 },
    { ...file, url_private_download: "https://other.invalid/files-pri/TTEST-F1/download/qty.csv" },
    { ...file, url_private_download: url + "redirect.csv" }, { ...file, size: 3, url_private_download: url + "overflow.csv" }]);
  await until(() => turns === 1);
  expect(slack.posts[0]?.text).toBe("x,42");
  expect(slack.downloads.toSorted()).toEqual([url + "overflow.csv", url + "qty.csv", url + "redirect.csv"]);
  share("70.1", "export", []);
  await until(() => turns === 2);
  expect(slack.uploads).toEqual([Buffer.from("total\n42")]);
  expect(slack.shares).toMatchObject([{ channel_id: "C1", thread_ts: "64.0", initial_comment: "done", files: [{ title: "report.csv" }] }]);
  share("71.0", "export and change audience", []);
  await until(() => turns === 3);
  expect(slack.uploads).toHaveLength(1);
  expect(slack.channel.is_shared).toBe(true);
  expect(slack.posts).toHaveLength(1);
  share("72.0", "read this", [file]);
  await Bun.sleep(100);
  expect(turns).toBe(3);
  expect(slack.posts).toHaveLength(1);
  expect(slack.downloads).toHaveLength(3);
});

const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADAQMAAACDJEzCAAAAA1BMVEUAAP+KeNJXAAAAC0lEQVQI12NgAAEAAAYAAWb0yWwAAAAASUVORK5CYII=", "base64");

test("revoking access during an upload stops Slack from sharing the image or caption", async () => {
  const { slack, live } = await team({ guest: true });
  const jpeg = Buffer.from(await new Bun.Image(picture).jpeg().toBuffer());
  await expect(live.sendTeamDM("slack", "U456", "photo", crypto.randomUUID(), async () => !slack.uploads.length, false, jpeg)).rejects.toThrow();
  expect(slack.uploads).toEqual([jpeg]);
  expect(slack.shares).toEqual([]);
  expect(slack.posts).toEqual([]);
});

test("only a verified internal Slack teammate can receive a private notice", async () => {
  const { runtime, slack, live } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Check stock." } };
  });
  await runtime.access.add("slack-users", ["UEXTERNAL", "UAPP", "UGUEST"]);
  await runtime.access.add("slack-blocked", ["USTAFF"]);
  const send = (user: string) => live.sendTeamDM("slack", user, "team note", crypto.randomUUID(), async () => true);
  for (const user of ["UEXTERNAL", "UAPP", "UGUEST", "USTAFF"]) await expect(send(user)).rejects.toThrow();
  await expect(live.sendTeamDM("slack", "U456", "revoked", crypto.randomUUID(), async () => false)).rejects.toThrow();
  await send("U456");
  expect(slack.posts).toEqual([{ channel: "DU456", text: "team note" }]);
});

test("only an exact Slack grant starts work, even for a linked sender with an empty user list", async () => {
  const { runtime, slack, responses } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Check stock." } };
  });
  await runtime.access.remove("slack-users", ["U123", "U456", "USTAFF"]);
  slack.event({ type: "app_mention", user: "USTAFF", channel: "C1", ts: "80.0", text: "<@UBOT> i am <@U123>" });
  await until(() => slack.posts.length > 0);
  expect(slack.posts).toEqual([{ channel: "DUSTAFF", text: expect.stringContaining("pending") }]);
  slack.say("DUSTAFF", "81.0", "try again", undefined, "USTAFF");
  slack.say("DULOCAL", "82.0", "hello", undefined, "ULOCAL");
  await until(() => slack.posts.length > 1);
  slack.say("DU456", "83.0", "!link", undefined, "U456");
  await until(() => slack.posts.length > 2);
  expect(slack.posts.slice(1)).toEqual(["DULOCAL", "DU456"].map(channel => ({ channel, text: expect.stringContaining("pending") })));
  expect((await pendingAdmissions(runtime.store)).map(item => item.user).toSorted()).toEqual(["U456", "ULOCAL", "USTAFF"]);
  expect(await runtime.access.get("slack-users")).toEqual([]);
  expect(responses).toEqual([]);
});

test("a listed Slack member gets help, then uses an updated private owner grant on the next turn", async () => {
  const { runtime, slack, live, responses } = await team({ guest: true, work: true });
  const server = warehouse([], async () => {});
  await runtime.config.update(config => {
    config.mcp_servers = { warehouse: { url: `http://127.0.0.1:${server.port}/mcp` } };
    config.slack = { coworker_access: true, team_preset: "shared",
      default_profile: { team: "TTEST", permissions: "Read team orders." } };
  });
  await runtime.facade.mcpSetEnabled?.("warehouse", true);
  await until(async () => ((await runtime.facade.mcpServers?.()) as { servers?: Array<{ name: string; status: string }> } | undefined)?.servers?.some(s => s.name === "warehouse" && s.status === "connected") ?? false);
  await runtime.access.add("slack-users", ["ULOCAL"]);
  slack.say("DULOCAL", "80.0", "warehouse/orders", undefined, "ULOCAL");
  await until(() => slack.posts.length > 0);
  expect(slack.posts).toEqual([{ channel: "DULOCAL", text: "found" }]);
  expect(responses.at(-1)).toContain("Read team orders.");
  expect(responses.at(-1)).not.toMatch(/access_manage|team_permissions|owner-only/);
  slack.say("DULOCAL", "81.0", "request access to stock", undefined, "ULOCAL");
  await until(() => slack.posts.length > 1);
  const [item] = (await requestInbox(runtime.store)).items;
  expect(item).toMatchObject({ requester: "sky", ask: "request access to stock" });
  await answerRequest(runtime, live, item.id, { decision: "decline", text: "" });
  await until(() => slack.posts.length > 2);
  expect(slack.posts.at(-1)).toEqual({ channel: "DULOCAL", text: "Owner response: Declined." });
  const owner = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "private", userId: "owner", sender: { type: "user", id: "owner" }, text });
  await owner("list team members");
  const chat = await runtime.findChat("portal", "private");
  const result = (await runtime.store.getMessages(chat!.id)).findLast(row => row.role === "tool");
  expect(JSON.parse(result!.content!).results[0].members).toContainEqual({ slack_id: "ULOCAL", untrusted_slack_name: "sky" });
  await owner("give ULOCAL access to shipment details");
  slack.event({ type: "app_mention", user: "ULOCAL", channel: "C1", ts: "82.0", thread_ts: "64.0", text: "<@UBOT> warehouse/orders" });
  await until(() => slack.posts.length > 3);
  expect(slack.posts.at(-1)).toEqual({ channel: "C1", thread_ts: "64.0", text: "found" });
  expect(responses.at(-1)).toContain("Use shipment details.");
  expect(responses.at(-1)).not.toContain("request access to stock");
});

test("overheard messages, unverified audiences and blocked members never request Slack access or start chat", async () => {
  const { runtime, slack, responses } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", work_channels: ["C1"], free_response_channels: ["C1"],
      default_profile: { team: "TTEST", permissions: "Help with shipments." } };
  });
  let ts = 60;
  const send = (user: string, channel = `D${user}`) => slack.say(channel, `${++ts}.0`, "<@UBOT> forbidden question", undefined, user);
  for (const id of ["UGUEST", "UEXTERNAL", "UMISSING", "UAPP", "UUNKNOWN"]) send(id);
  const message = { type: "message", user: "ULOCAL", channel: "DULOCAL", channel_type: "im", text: "<@UBOT> forbidden question" };
  slack.event({ ...message, ts: "70.0" }, "TOTHER");
  slack.event({ ...message, channel: "C1", channel_type: "mpim", ts: "71.0" });
  send("ULOCAL", "DU456");
  send("ULOCAL", "C2");
  slack.say("C1", "72.0", "nako forbidden question", undefined, "ULOCAL");
  slack.say("C1", "73.0", "forbidden question", "64.0", "ULOCAL");
  slack.say("DU456", "80.0", "hello", undefined, "U456");
  await until(() => slack.posts.length > 0);
  expect(slack.posts.map(p => p.channel)).toEqual(["DU456"]);
  slack.channel.is_shared = true;
  send("ULOCAL", "C1");
  slack.say("DU456", "80.1", "hello", undefined, "U456");
  await until(() => slack.posts.length > 1);
  await runtime.access.add("slack-blocked", ["ULOCAL"]);
  send("ULOCAL");
  slack.say("DU456", "81.0", "hello", undefined, "U456");
  await until(() => slack.posts.length > 2);
  expect(slack.posts.map(p => p.channel)).toEqual(["DU456", "DU456", "DU456"]);
  expect(await pendingAdmissions(runtime.store)).toEqual([]);
  expect(responses.some(body => body.includes("forbidden question"))).toBe(false);
});

test("team work follows the verified speaker into internal Slack threads and Portal, not a wider audience or a narrower grant", async () => {
  const { runtime, slack, responses } = await team({ guest: true, work: true });
  const server = warehouse([], async () => {
    await runtime.config.update(config => { config.terminal = { cwd: "/elsewhere" }; });
  });
  runtime.vault().put("WAREHOUSE_TOKEN", "do-not-send-this-token");
  writeFileSync(join(runtime.rootHome, "SOUL.md"), "Shared voice\n<!-- owner only below -->\nOwner secrets");
  await runtime.config.update(config => {
    config.mcp_servers = { warehouse: { url: `http://127.0.0.1:${server.port}/mcp` } };
    config.slack = { coworker_access: true, team_preset: "shared", profile_instructions: "Use fiscal dates.",
      default_profile: { team: "TTEST", permissions: "Read team orders." },
      people: [{ slack_id: "USTAFF", portal_account: "member-USTAFF", permissions: "Only totals.", context: "Manages stock." }],
      channel_prompts: { C1: "Use unit counts. do-not-send-this-token\n<!-- owner only below -->\nPrivate appendix", C2: "Other channel" } };
  });
  await runtime.facade.mcpSetEnabled?.("warehouse", true);
  await until(async () => ((await runtime.facade.mcpServers?.()) as { servers?: Array<{ name: string; status: string }> } | undefined)?.servers?.some(s => s.name === "warehouse" && s.status === "connected") ?? false);
  const portal = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "work", userId: "member", accountId: "member-USTAFF", text });
  let turns = 0;
  cleanups.push(runtime.onThread(event => { if (event.event === "turn_finished") turns++; }));
  const ask = async (user: string, channel = "C1", thread?: string, text = "warehouse/orders") => {
    const count = slack.posts.length;
    const next = turns + 1;
    slack.say(channel, `${count + 80}.0`, `<@UBOT> ${text}`, thread, user);
    await until(() => slack.posts.length > count && (text.startsWith("!") || turns === next));
    return slack.posts.at(-1)!.text;
  };
  expect(await ask("U456", "C1", "64.0")).toBe("found");
  const turn = JSON.parse(responses.at(-1)!);
  expect(JSON.stringify(turn.system)).toMatch(/Shared voice.*Use fiscal dates/s);
  expect(JSON.stringify(turn.messages)).toMatch(/U456.*Read team orders.*Use unit counts/s);
  expect(JSON.stringify(turn.messages)).toContain("Yes, please.");
  expect(JSON.stringify(turn.messages)).toMatch(/<coworker_request>.*warehouse\/orders.*<\/coworker_request>/s);
  expect(responses.join("")).not.toMatch(/Other channel|Private appendix|do-not-send-this-token|Owner secrets|owner-only|access_manage/);
  expect(responses.at(-1)).not.toMatch(/Only totals|Manages stock/);
  slack.event({ type: "app_mention", user: "USTAFF", channel: "C1", ts: "80.1", text: "<@UBOT> warehouse/orders" });
  await until(() => slack.posts.length === 2 && turns === 2);
  expect(slack.posts.at(-1)!.text).toBe("found");
  expect(responses.at(-1)).toContain("Only totals.");
  expect(responses.at(-1)).not.toContain("Read team orders.");
  expect(await ask("USTAFF", "DUSTAFF")).toBe("found");
  expect(responses.at(-1)).not.toContain("Use unit counts.");
  expect((await portal("warehouse/orders")).text).toBe("found");
  expect(responses.at(-1)).toContain("Manages stock.");
  expect(responses.at(-1)).not.toContain("Use unit counts");
  expect(await ask("U456", "C1", undefined, "!model private")).toContain("only the owner");
  slack.channel.is_shared = true;
  await runtime.config.update(config => { config.slack!.work_channels = ["C1"]; });
  const posted = slack.posts.length;
  const asked = responses.length;
  slack.say("C1", "70.5", "<@UBOT> warehouse/orders", undefined, "U456");
  slack.say("C1", "70.55", "<@UBOT> warehouse/orders", undefined, "USTAFF");
  slack.channel.is_shared = false;
  await runtime.config.update(config => { config.slack!.work_channels = []; });
  slack.say("C1", "70.6", "<@UBOT> warehouse/orders", undefined, "U456");
  await Bun.sleep(150);
  expect(slack.posts).toHaveLength(posted);
  expect(responses).toHaveLength(asked);
});

test("team members discover and call host MCP operations through the shared registry, respecting disabled_tools", async () => {
  const { runtime, responses } = await team({ guest: true, work: true });
  const writes: string[] = [];
  const identities: string[] = [];
  const server = warehouse(writes, async () => {}, identities);
  const origin = `http://127.0.0.1:${server.port}`;
  await runtime.config.update(config => {
    const headers = { "X-Service": "team-service-key" };
    config.mcp_servers = {
      warehouse: { url: `${origin}/mcp`, headers, disabled_tools: ["orders", "write", "lookup_order"] },
      offline: { url: `${origin}/offline`, headers },
    };
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Read dispatch details." } };
  });
  await runtime.facade.mcpSetEnabled?.("warehouse", true);
  await until(async () => ((await runtime.facade.mcpServers?.()) as { servers?: Array<{ name: string; status: string }> } | undefined)?.servers?.some(s => s.name === "warehouse" && s.status === "connected") ?? false);
  const ask = (text: string) => runtime.handleInbound({ platform: "portal", chatId: "shipping", userId: "member", accountId: "member-USTAFF", text });
  await ask("hello");
  expect(responses.at(-1)).not.toContain("mcp__warehouse__");
  await ask("find shipments");
  const last = () => JSON.stringify(JSON.parse(responses.at(-1)!).messages.at(-1));
  expect(last()).toMatch(/mcp__warehouse__lookup_order.*Get dispatch details/);
  expect(last()).not.toMatch(/mcp__warehouse__orders|mcp__warehouse__write/);
  await ask("describe shipments");
  expect(last()).toMatch(/parcel.*number/);
  expect((await ask("run shipments")).text).toBe("found");
  expect(writes).toEqual([]);
  expect(responses.join("")).not.toMatch(/team-service-key/);
});

test("default work reads follow new Portal members and listed internal Slack DMs", async () => {
  const { runtime, slack, responses } = await team({ guest: true, work: true });
  const writes: string[] = [];
  const server = warehouse(writes, async () => {});
  await runtime.config.update(config => {
    config.mcp_servers = { warehouse: { url: `http://127.0.0.1:${server.port}/mcp`, disabled_tools: ["write"] } };
    config.slack = { coworker_access: true, team_preset: "shared",
      default_profile: { team: "TTEST", permissions: "Read team orders." } };
  });
  await runtime.facade.mcpSetEnabled?.("warehouse", true);
  await until(async () => ((await runtime.facade.mcpServers?.()) as { servers?: Array<{ name: string; status: string }> } | undefined)?.servers?.some(s => s.name === "warehouse" && s.status === "connected") ?? false);
  await runtime.store.setKv("portal:role:new", "user");
  const ask = (text: string, accountId = "new") => runtime.handleInbound({ platform: "portal", chatId: "orders", accountId, userId: "member", text });
  expect((await ask("warehouse/orders")).text).toBe("found");
  expect(responses.at(-1)).toContain("Read team orders.");
  await ask("warehouse/write");
  expect(writes).toEqual([]);

  const send = async (user: string, channel = `D${user}`) => {
    const count = slack.posts.length;
    slack.say(channel, `${count + 1}.0`, "<@UBOT> warehouse/orders", undefined, user);
    await until(() => slack.posts.length > count);
    return slack.posts.at(-1)?.text;
  };
  expect(await send("U456")).toBe("found");
  expect(responses.at(-1)).toContain("Read team orders.");
  await runtime.config.update(config => { delete config.slack!.default_profile; });
  expect((await ask("warehouse/orders")).text).toBe("waiting");
  expect(responses.at(-1)).not.toMatch(/order-789|Read team orders/);
});

test("a teammate can find only their own live thread link for an approved private audience", async () => {
  const { runtime, slack, responses } = await team({ work: true });
  const { reply, members } = slack.source;
  await runtime.platformLog.record({ platform: "slack", channel: "C2", kind: "message", messageId: reply.ts,
    threadId: reply.thread_ts, userId: reply.user, text: reply.text });
  await runtime.config.update(config => { config.slack = { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." }, thread_links: [
    { team: "TTEST", user: "U456", channel: "C1", source: "C2" },
  ] }; });
  const ask = async (user = "U456", text = "find thread about blue posters", type = "message") => {
    const next = slack.posts.length + 1;
    const message = { type, channel: "C1", user, ts: `${70 + next}.0`, text: `<@UBOT> ${text}` };
    if (type === "message") slack.say(message.channel, message.ts, message.text, undefined, user);
    else slack.event(message);
    await until(() => slack.posts.length >= next && !runtime.turns().length);
    expect(slack.posts).toHaveLength(next);
    return slack.posts.at(-1)!.text;
  };
  const link = "https://slack.com/archives/C2/p12123456?thread_ts=10.000000&cid=C2";
  expect(await ask()).toBe(link);
  expect(await ask("U456", "find thread about blue posters", "app_mention")).toContain(link);
  expect(responses.join("")).not.toMatch(/private parent|surprise|owner_requests/);
  expect(await ask("USTAFF")).not.toContain(link);
  expect(await ask("U456", "find thread about travel")).not.toContain(link);
  reply.user = "USTAFF";
  expect(await ask()).not.toContain(link);
  reply.user = "U456";
  reply.text = "edited";
  expect(await ask()).not.toContain(link);
  reply.text = "blue posters";
  members.pop();
  expect(await ask()).not.toContain(link);
  members.push("ULOCAL");
  slack.channel.is_shared = true;
  const quiet = slack.posts.length;
  slack.say("C1", "69.5", "<@UBOT> find thread about blue posters", undefined, "U456");
  await Bun.sleep(150);
  expect(slack.posts).toHaveLength(quiet);
  slack.channel.is_shared = false;
  expect(await ask()).toContain(link);
  await runtime.config.update(config => {
    config.slack!.team_preset = "shared";
    config.slack!.default_profile = { team: "TTEST", permissions: "Find my own threads." };
  });
  expect(await ask()).toContain(link);
  expect(await ask("U456", "find thread about blue posters", "app_mention")).toContain(link);
  await runtime.handleInbound({ platform: "portal", chatId: "private", userId: "owner", sender: { type: "user", id: "owner" },
    text: "give U456 access to shipment details" });
  expect(await ask()).toContain(link);
  expect(responses.at(-1)).toContain("Use shipment details.");
  await runtime.config.update(config => { delete config.slack!.thread_links; });
  expect(await ask()).not.toContain(link);
});

test("a Slack request opens a private Portal turn with the question instead of posting the reply to Slack", async () => {
  const { runtime, slack, inbox, live, responses } = await team({ work: true });
  slack.say("C1", "10.0", "<@UBOT> hello", "7.0", "U456");
  await until(() => slack.posts.length > 0);
  slack.say("C1", "11.0", "<@UBOT> involve owner: Can we add color filters to the catalog?", "7.0", "U456");
  const requests = () => requestInbox(runtime.store);
  await until(async () => (await requests()).pending === 1);
  const [item] = (await requests()).items;
  expect(item.ask).toBe("involve owner: Can we add color filters to the catalog?");
  expect(item.link).toBe("https://slack.com/archives/C1/p11000000");
  expect(inbox).toEqual([]);
  await until(() => slack.posts.length === 2);
  const session = await answerRequest(runtime, live, item.id, { decision: "reply", text: "Already done, no follow-up." });
  await Promise.all([live.flush(), live.flush()]);
  await until(() => runtime.turns().length === 0);
  expect(slack.posts).toHaveLength(2);
  expect(inbox).toEqual([]);
  expect(await runtime.store.getSession(session!)).toMatchObject({ source: "portal", account_id: "default", archived: 0 });
  const turn = JSON.parse(responses.at(-1)!);
  const prompt = JSON.stringify(turn.messages);
  for (const value of [item.requester, item.place, item.link!, "Can we add color filters to the catalog?", "Already done, no follow-up."]) {
    expect(prompt).toContain(value);
  }
  expect(turn.tools ?? []).toEqual([]);
});

test("accepting Slack help acknowledges once before the result in the original thread", async () => {
  const { runtime, slack, live, inbox } = await team({ work: true });
  slack.say("C1", "15.0", "<@UBOT> involve owner: check the poster proof", "7.0", "U456");
  await until(() => slack.posts.length === 1);
  const [item] = (await requestInbox(runtime.store)).items;
  const accept = () => answerRequest(runtime, live, item.id, { decision: "accept", text: "" });
  writeFileSync(join(runtime.rootHome, "proof.txt"), "print approved. private notes: use the blue ink");
  slack.failures.push(429);
  await accept();
  await expect(accept()).rejects.toThrow("already been answered");
  await until(async () => !runtime.busy && !slack.failures.length && (await requestInbox(runtime.store)).items[0].delivery !== "sending");
  await Promise.all([live.flush(), live.flush()]);
  expect(slack.posts.slice(1)).toEqual([
    { channel: "C1", thread_ts: "7.0", text: "✅ accepted, i’m on it" },
    { channel: "C1", thread_ts: "7.0", text: "Your poster is ready." },
  ]);
  expect(inbox).toEqual([]);
  slack.say("C1", "16.0", "<@UBOT> proof status?", "7.0", "U456");
  await until(() => slack.posts.length > 3);
  expect(slack.posts.at(-1)?.text).toBe("Still ready.");
});

test("one-time workspace help stays visible in DM replies after a profile edit but never delivers to a revoked chat", async () => {
  const { runtime, live, slack, responses } = await team({ guest: true, work: true });
  await runtime.config.update(config => {
    config.slack = { coworker_access: true, team_preset: "shared", default_profile: { team: "TTEST", permissions: "Review posters." } };
  });
  await runtime.access.add("slack-users", ["ULOCAL"]);
  writeFileSync(join(runtime.rootHome, "proof.txt"), "print approved. blue ink");
  const accept = async (ts: string, rateLimit = false) => {
    slack.say("DULOCAL", ts, "involve owner: check the poster proof", undefined, "ULOCAL");
    await until(async () => (await requestInbox(runtime.store)).pending === 1 && !runtime.busy);
    const [item] = (await requestInbox(runtime.store)).items;
    if (rateLimit) slack.failures.push(0, 429);
    await answerRequest(runtime, live, item.id, { decision: "accept", text: "" });
    await until(async () => !runtime.busy && !slack.failures.length && (await requestInbox(runtime.store)).items[0].delivery === (rateLimit ? "result" : "sent"));
  };
  await accept("16.0");
  expect(slack.posts.slice(1)).toEqual([
    { channel: "DULOCAL", text: "✅ accepted, i’m on it" },
    { channel: "DULOCAL", text: "Your poster is ready." },
  ]);
  expect(await runtime.access.get("slack-users")).toContain("ULOCAL");
  await runtime.config.update(config => {
    config.slack!.people = [{ slack_id: "ULOCAL", permissions: "Review proofs only." }];
  });
  slack.history.pages.set("DULOCAL:3.0", [
    { ts: "3.0", user: "UBOT", text: slack.posts[2]!.text },
    { ts: "4.0", user: "UBOT", text: "another topic" },
    { ts: "5.0", user: "USTAFF", text: "another sender", thread_ts: "3.0" },
    { ts: "6.0", user: "UBOT", text: "the large print", thread_ts: "3.0" },
  ]);
  slack.say("DULOCAL", "17.0", "proof status?", "3.0", "ULOCAL");
  await until(() => slack.posts.length > 3 && !runtime.busy);
  expect(slack.posts.at(-1)).toEqual({ channel: "DULOCAL", thread_ts: "3.0", text: "Still ready." });
  expect(responses.at(-1)).toContain("Review proofs only.");
  expect(responses.at(-1)).toContain("the large print");
  expect(responses.at(-1)).not.toMatch(/Review posters|blue ink|another topic|another sender/);
  await accept("18.0", true);
  await runtime.access.remove("slack-users", ["ULOCAL"]);
  await live.flush();
  expect((await requestInbox(runtime.store)).items[0].delivery).toBe("blocked");
  expect(slack.posts.slice(5)).toEqual([{ channel: "DULOCAL", text: "✅ accepted, i’m on it" }]);
  expect(responses.filter(wire => /Review posters|Review proofs only/.test(wire) && wire.includes("blue ink"))).toEqual([]);
});

test("a saved Slack help request follows the verified reply thread, not an older chat root", async () => {
  const { runtime, slack, live } = await team({ work: true });
  const token = (await new ChatBindings(runtime.store).resolve("slack", "U456"))!.token;
  const config = await runtime.config.get();
  const scope = profileScope(config, config.slack!.default_profile, { channel: "C1" }, "U456");
  const session = await runtime.ensureChat("slack", `C1:60.0:${token}${scope}:team:U456`, { userId: "U456", chatType: "thread", displayName: "Sky" });
  const event = { platform: "slack", channel: "C1", threadId: "64.0", userId: "U456" } as const;
  const say = async (messageId: string, text: string) => {
    await runtime.platformLog.record({ ...event, kind: "message", messageId, text: `<@UBOT> ${text}` });
    const row = await runtime.store.appendMessage({ sessionId: session.id, role: "user", content: `[Slack: from <@U456>]\n${text}`, sender: { type: "user", id: event.userId } });
    await runtime.platformLog.record({ ...event, kind: "decision", targetId: messageId, sessionId: session.id, detail: "replied" });
    return row.id;
  };
  await say("65.0", "Show size options on prints?");
  const message = await say("69.0", "Yes, please.");
  const action = { kind: "review_slack_request", session: session.id, message };
  const requester = "portal:member-U456 via slack:U456";
  const key = createHash("sha256").update(JSON.stringify([requester, action])).digest("hex");
  await runtime.store.setKv(`approval:${key}`, JSON.stringify({ id: crypto.randomUUID(), expires: "2023-01-01T00:00:00.000Z", requester, action, posted: false }));
  const [item] = (await requestInbox(runtime.store)).items;
  expect(item).toMatchObject({ ask: "Show size options on prints?\n\nYes, please.", link: "https://slack.com/archives/C1/p69000000", expires: null });
  expect(slack.posts).toEqual([]);
  await answerRequest(runtime, live, item.id, { decision: "decline", text: "" });
  await until(() => slack.posts.length > 0);
  expect(slack.posts).toEqual([{ channel: "C1", thread_ts: "64.0", text: "Owner response: Declined." }]);
});

test("the owner sees only that thread's requests in a shared channel; a rejected send retries but an uncertain one does not", async () => {
  const { runtime, slack, live, responses } = await team({ work: true });
  const send = async (channel: string, ts: string, text: string, root: string | undefined, user: string) => {
    const before = slack.posts.length;
    slack.say(channel, ts, text, root, user);
    await until(() => slack.posts.length > before);
  };
  await send("C1", "13.0", "<@UBOT> involve owner: blue posters", "7.0", "U456");
  await send("DU456", "14.0", "involve owner: private catalog", undefined, "U456");
  const last = () => JSON.stringify(JSON.parse(responses.at(-1)!).messages.at(-1));
  await send("C1", "16.0", "<@UBOT> check requests", "7.0", "U123");
  expect(last()).toContain("blue posters");
  expect(last()).not.toContain("private catalog");
  const mention = { type: "app_mention", channel: "C1", user: "U123", thread_ts: "7.0", text: "<@UBOT> check requests" };
  slack.event({ ...mention, ts: "16.1" });
  slack.say("C1", "16.1", mention.text, "7.0");
  await until(() => slack.posts.length === 4);
  expect(last()).toContain("blue posters");
  expect(last()).not.toContain("private catalog");
  slack.channel.is_mpim = true;
  slack.event({ ...mention, ts: "16.2" });
  await until(() => slack.posts.length === 5);
  expect(JSON.parse(responses.at(-1)!).tools).toContainEqual(expect.objectContaining({ name: "terminal" }));
  expect(last()).not.toContain("blue posters");
  slack.event({ ...mention, channel: "G1", ts: "16.3" });
  await until(() => slack.posts.length === 6);
  expect(responses.at(-1)).toContain("group DM G1");
  slack.channel.is_mpim = false;
  await send("D9", "17.0", "check requests", undefined, "U123");
  expect(last()).toContain("private catalog");

  const items = async () => (await requestInbox(runtime.store)).items;
  const [dm, channel] = await items();
  slack.failures.push(429);
  await answerRequest(runtime, undefined, dm.id, { decision: "decline", text: "" });
  await live.flush();
  expect((await items())[0].delivery).toBe("queued");
  await live.flush();
  expect(slack.posts.at(-1)).toEqual({ channel: "DU456", text: "Owner response: Declined." });
  slack.failures.push(503);
  await answerRequest(runtime, undefined, channel.id, { decision: "decline", text: "" });
  await live.flush();
  await live.flush();
  expect((await items())[1].delivery).toBe("uncertain");
  expect(slack.posts.filter(p => p.text.includes("Owner response"))).toHaveLength(1);
});
