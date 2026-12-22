import { afterEach, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateSessionAccounts, openDatabase } from "../../../../agent/src/db/database.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { pendingAdmissions } from "../delegation/admissions.ts";
import { bindDiscord } from "./discord-host.ts";
import { createDiscord } from "../modules/discord/index.ts";
import { erp } from "../modules/erp/index.ts";
import { ModuleHost } from "../modules/host.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) { if (await check()) return; await Bun.sleep(10); }
  throw new Error("timed out");
}

type Socket = ServerWebSocket<{ n: number }>;

/** A stand-in Discord: a gateway that tells IDENTIFY from RESUME, and a REST API that keeps what the bot posts. */
function fakeDiscord() {
  const sockets: Socket[] = [];
  const opened: Array<"identify" | "resume"> = [];
  const closed: number[] = [];
  const uploads: string[] = [];
  const dms: Record<string, string> = { "201": "101", "202": "104", "203": "105", "123456789012345678": "DM9" };
  const posts: Array<{ channel: string; content: string }> = [];
  const server = Bun.serve<{ n: number }>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/users/123456789012345678") return Response.json({ id: "123456789012345678", username: "sky", global_name: "Alex" });
      const recipient = url.pathname.match(/^\/users\/(201|202|203)$/)?.[1];
      if (recipient) return Response.json({ id: recipient, username: "alex", bot: recipient === "203" });
      if (url.pathname === "/users/@me/channels") {
        const user = (await req.json() as { recipient_id: string }).recipient_id;
        return Response.json({ id: dms[user], type: 1 });
      }
      if (url.pathname.startsWith("/gateway") && srv.upgrade(req, { data: { n: sockets.length } })) return;
      if (url.pathname === "/channels/101") return Response.json({ id: "101", type: 1, recipients: [{ id: "201" }] });
      if (url.pathname === "/channels/103") return Response.json({ id: "103", type: 3, recipients: [{ id: "201" }, { id: "202" }] });
      if (url.pathname === "/channels/104") return Response.json({ id: "104", type: 1, recipients: [{ id: "202" }] });
      if (url.pathname === "/channels/101/messages/m1") return Response.json(posts[0] ?? { content: "a previous reply" });
      const channel = url.pathname.match(/channels\/([^/]+)\/messages$/)?.[1];
      if (channel && req.method === "POST") {
        if (req.headers.get("content-type")?.startsWith("multipart/")) {
          const form = await req.formData();
          for (const key of form.keys()) {
            const value = form.get(key);
            if (value instanceof File) uploads.push(await value.text());
          }
          posts.push({ channel, content: JSON.parse(String(form.get("payload_json"))).content });
        } else posts.push({ channel, content: (await req.json() as { content: string }).content });
        return Response.json({ id: `m${posts.length}` });
      }
      return Response.json({ id: "x" });
    },
    websocket: {
      open(ws) { sockets.push(ws); ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } })); },
      message(ws, raw) {
        const op = (JSON.parse(String(raw)) as { op: number }).op;
        if (op === 2) {
          opened.push("identify");
          ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { session_id: "S1", resume_gateway_url: `ws://127.0.0.1:${server.port}/gateway`, user: { id: "BOT" } } }));
        }
        if (op === 6) { opened.push("resume"); ws.send(JSON.stringify({ op: 0, s: 2, t: "RESUMED", d: {} })); }
      },
      close(ws, code) { closed.push(code); sockets.splice(sockets.indexOf(ws), 1); },
    },
  });
  cleanups.push(() => void server.stop(true));
  const dispatch = (t: string, d: unknown) => sockets[0]!.send(JSON.stringify({ op: 0, s: 3, t, d }));
  const say = (id: string, content: string, group = false, extra: Record<string, unknown> = {}) => {
    expect(sockets).toHaveLength(1);
    dispatch("MESSAGE_CREATE", { id, channel_id: group ? "102" : "101", ...(group ? { guild_id: "301", mentions: [{ id: "BOT" }] } : {}),
      content, author: { id: "201", username: "alex" }, ...extra });
  };
  return { sockets, opened, closed, posts, uploads, say, dispatch, connection: { gatewayUrl: `ws://127.0.0.1:${server.port}/gateway`, apiUrl: `http://127.0.0.1:${server.port}` } };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "nako-discord-module-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let turns = 0;
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async () => ({ text: `reply ${++turns}`, outcome: "success" }),
  } });
  cleanups.push(() => runtime.close());
  process.env.DISCORD_BOT_TOKEN = "t";
  cleanups.push(() => { delete process.env.DISCORD_BOT_TOKEN; });
  const discord = fakeDiscord();
  const inbox: string[] = [];
  const host = () => {
    const made = new ModuleHost({ runtime, modules: [createDiscord(discord.connection), erp], portal: async () => ({}), notify: async text => { inbox.push(text); }, post: async () => {}, judge: async () => null });
    cleanups.push(() => made.stop());
    return made;
  };
  return { runtime, discord, host, inbox };
}

test("only a human DM or guild mention requests Discord access, with one private notice and no chat", async () => {
  const { runtime, discord, host, inbox } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: {
    coworker_access: true, default_profile: { team: "TTEST", permissions: "Find stock" },
  } });
  await bindDiscord(runtime, "201");
  const live = host();
  live.start();
  await until(() => discord.opened.length === 1);
  discord.say("1", "<@BOT> forged", true, { mentions: [] });
  discord.say("2", "ambient reply", true, { type: 19 });
  discord.say("3", "<@BOT> hook", true, { webhook_id: "55" });
  discord.say("4", "<@BOT> bot", true, { author: { id: "201", username: "alex", bot: true } });
  discord.say("5", "<@BOT> group", false, { channel_id: "103", mentions: [{ id: "BOT" }] });
  discord.say("6", "invalid DM", false, { channel_id: "104" });
  await until(async () => (await runtime.platformLog.query({ kinds: ["decision"] })).length >= 6);
  expect(inbox).toEqual([]);
  expect(discord.posts).toEqual([]);
  discord.say("7", "<@BOT> private question", true);
  await until(() => discord.posts.length > 0);
  expect(discord.posts).toEqual([{ channel: "101", content: expect.stringContaining("pending") }]);
  discord.say("8", "DM");
  discord.say("9", "!link", false, { channel_id: "104", author: { id: "202", username: "alex" } });
  await until(() => discord.posts.length > 1);
  expect(discord.posts.slice(1)).toEqual([{ channel: "104", content: expect.stringContaining("pending") }]);
  expect((await pendingAdmissions(runtime.store)).map(a => a.user).toSorted()).toEqual(["201", "202"]);
  expect(inbox).toHaveLength(2);
  expect(inbox.join(" ")).not.toContain("private question");
  await runtime.access.add("discord-users", ["203"]);
  await expect(live.sendTeamDM("discord", "203", "private relay", crypto.randomUUID(), async () => true)).rejects.toThrow();
  expect(discord.posts).toHaveLength(2);
  expect(await runtime.platformLog.query({ kinds: ["message"] })).toEqual([]);
});

test("without host opt-in Discord ignores listed and unlisted teammates", async () => {
  const { runtime, discord, host, inbox } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: {
    default_profile: { team: "TTEST", permissions: "Find stock" },
  } });
  await runtime.access.add("discord-users", ["201"]);
  const live = host();
  live.start();
  await until(() => discord.opened.length === 1);
  discord.say("1", "question");
  discord.say("2", "request", false, { channel_id: "104", author: { id: "202", username: "alex" } });
  await until(async () => (await runtime.platformLog.query({ kinds: ["decision"] })).length >= 2);
  expect(discord.posts).toEqual([]);
  expect(inbox).toEqual([]);
  expect(await runtime.platformLog.query({ kinds: ["message"] })).toEqual([]);
  expect(await pendingAdmissions(runtime.store)).toEqual([]);
});

test("a listed Discord sender receives only staged bytes and revocation stops resumed replies even with an empty list", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: {
    coworker_access: true, default_profile: { team: "TTEST", permissions: "Find stock" },
  } });
  await runtime.access.add("discord-users", ["201"]);
  const live = host();
  live.start();
  await until(() => discord.opened.length === 1);
  discord.say("1", "question");
  await until(async () => (await runtime.platformLog.message("discord", "101", "1")).some(row => row.detail === "replied"));
  const row = (await runtime.platformLog.message("discord", "101", "1")).find(event => event.detail === "replied")!;
  const session = (await runtime.store.getSession(row.session_id!))!;
  const sink = live.sink("discord", session.chat_id!)!;
  const ref = `/team-exports/${session.id}/${crypto.randomUUID()}/report.txt`;
  const send = () => sink.finished?.(session, { outcome: "success", text: `report\nMEDIA:${ref}\nMEDIA:/host/path`, exports: new Map([[ref, Buffer.from("shipment")]]) });
  await send();
  expect(discord.posts.at(-1)).toEqual({ channel: "101", content: "report" });
  expect(discord.uploads).toEqual(["shipment"]);
  await runtime.access.remove("discord-users", ["201"]);
  await expect(runtime.handleInbound({ platform: "discord", chatId: session.chat_id!, chatType: "dm", userId: "201", text: "again",
    platformMessage: { id: "2", text: "again", bot: "BOT", workspace: null } })).rejects.toThrow();
  expect((await runtime.store.getMessages(session.id)).some(m => m.content === "again")).toBe(false);
  await send();
  await runtime.access.add("discord-users", ["201"]);
  await runtime.config.update(config => { config.slack!.default_profile!.permissions = "Read invoices"; });
  await send();
  expect(discord.posts).toHaveLength(2);
  expect(discord.uploads).toEqual(["shipment"]);
});

test("Discord no longer issues link codes and still suppresses pasted codes", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Find stock" } } });
  await runtime.access.add("discord-users", ["201", "202"]);
  const live = host();
  live.start();
  await until(() => discord.opened.length === 1);
  discord.say("2", "!link", true);
  const author = { id: "201", username: "alex" };
  const react = { channel_id: "101", message_id: "m1", message_author_id: "BOT", emoji: { name: "👍" }, user_id: "201", member: { user: author } };
  discord.dispatch("MESSAGE_UPDATE", { id: "1", channel_id: "102", author, content: "private edit" });
  await until(async () => (await runtime.platformLog.message("discord", "102", "1")).length > 0);
  const other = { id: "202", username: "other" };
  discord.say("group", "!link", false, { channel_id: "103", author: other });
  discord.say("wrong", "!link", false, { author: other });
  discord.say("bot", "!link", false, { channel_id: "104", author: { ...other, bot: true } });
  discord.say("hook", "!link", false, { channel_id: "104", author: other, webhook_id: "305" });
  discord.dispatch("MESSAGE_UPDATE", { id: "edit", channel_id: "104", author: other, content: "!link" });
  discord.say("3", " !link ");
  const code = await new ChatBindings(runtime.store).issue("discord", "205");
  if (!code) throw Error("Expected a legacy code");
  const legacy = { channel: "101", content: `Nako link code: ${code}` };
  discord.posts.push(legacy);
  discord.say("5", "!link extra", true);
  discord.say("paste", `here it is:\n${code}`);
  discord.say("echo", `Nako link code: ${code}`, false, { author: { id: "205", username: "bot", bot: true } });
  discord.dispatch("MESSAGE_REACTION_ADD", react);
  discord.say("6", "SPLIT-SHIFT", false, { referenced_message: legacy });
  await until(() => discord.posts.length > 1);
  expect(discord.posts).toEqual([legacy, { channel: "101", content: "reply 1" }]);
  expect(await runtime.store.db.selectFrom("reply_votes").select("voter").execute()).toEqual([]);
  const log = await runtime.store.db.selectFrom("platform_events").selectAll().execute();
  expect(JSON.stringify(log).includes(code)).toBe(false);
  expect(log.filter(row => row.kind === "message").map(row => row.text)).toEqual(["SPLIT-SHIFT"]);
});

test("resumed Discord replies stop at ACL revocation or unlink, and re-linking opens a fresh chat", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Find stock" } } });
  await runtime.access.add("discord-users", ["201"]);
  const chatId = `101:${await bindDiscord(runtime, "201")}:dm:201`;
  const live = host();
  live.start();
  await until(() => discord.opened.length === 1);
  discord.say("1", "question");
  await until(() => discord.posts.length === 1);
  const session = (await runtime.findChat("discord", chatId))!;
  const sink = live.sink("discord", chatId)!;
  const finish = (text: string) => sink.finished?.(session, { outcome: "success", text });
  await finish("resumed");
  await runtime.access.remove("discord-users", ["201"]);
  await finish("blocked");
  await runtime.access.add("discord-users", ["201"]);
  const bindings = new ChatBindings(runtime.store);
  await bindings.clear("member-201");
  await finish("unlinked");
  const fresh = `101:${await bindDiscord(runtime, "201")}:dm:201`;
  await finish("stale");
  await expect(live.deliver("discord", { chatId }, "stale")).rejects.toThrow();
  await live.deliver("discord", { chatId: fresh }, "new notification");
  discord.say("2", "fresh");
  await until(() => discord.posts.some(p => p.content === "reply 2"));
  expect((await runtime.findChat("discord", fresh))!.id).not.toBe(session.id);
  expect(discord.posts.map(p => p.content)).toEqual(["reply 1", "resumed", "new notification", "reply 2"]);
});

test("a handover resumes Discord's session in the new Nako, each message is answered once, and the old Nako can still send while it finishes", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.config.set({ modules: { discord: { enabled: true } }, slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Find stock" } } });
  await runtime.access.add("discord-users", ["201"]);
  const old = host();
  old.start();
  await until(() => discord.opened.length === 1);
  discord.say("u1", "before");
  await until(() => discord.posts.length === 1);

  const handed = await old.suspend();
  const next = host();
  next.start(handed);
  await until(() => discord.opened.length === 2 && discord.sockets.length === 1);
  expect(discord.opened).toEqual(["identify", "resume"]);
  // The old connection closed without ending the session (1000 would).
  expect(discord.closed).toEqual([4000]);

  discord.say("u2", "<@BOT> after", true);
  await until(() => discord.posts.length === 2);
  await Bun.sleep(100);
  expect(discord.posts).toEqual([{ channel: "101", content: "reply 1" }, { channel: "102", content: "reply 2" }]);
  await next.deliver("discord", { chatId: "G1" }, "from cron");
  await old.deliver("discord", { chatId: "G1" }, "from a turn the old one finishes");
  expect(discord.posts.slice(2)).toEqual([{ channel: "G1", content: "from cron" }, { channel: "G1", content: "from a turn the old one finishes" }]);
  // Still one gateway connection: sending never reconnected the old Nako.
  expect(discord.sockets).toHaveLength(1);
  expect(discord.opened).toEqual(["identify", "resume"]);
});

test("Discord connects only while enabled, and --no-discord keeps it off", async () => {
  const { runtime, discord, host } = await setup();
  const live = host();
  live.start();
  await Bun.sleep(100);
  expect(discord.opened).toEqual([]);

  await live.set("discord", { enabled: true });
  await until(() => discord.sockets.length === 1);
  expect(live.platforms()).toEqual(["discord"]);
  await runtime.store.createSession({ source: "discord", chatId: "DM1:U1", userId: "U1", chatType: "dm", displayName: "Sam" });
  await runtime.store.createSession({ source: "discord", chatId: "G1:U1", userId: "U1", chatType: "channel", displayName: "Sam" });
  const erpSettings = async () => (await live.view()).find((m) => m.name === "erp")!;
  const targets = async () => (await erpSettings()).fields.find((f) => f.key === "alert_target")!.destinations;
  expect(await targets()).toEqual([{ target: "discord:DM1", label: "Discord · Sam" }]);
  await live.set("erp", { settings: { alert_target: "discord:DM1" } });
  await live.set("discord", { enabled: false });
  await until(() => discord.sockets.length === 0);
  expect(live.platforms()).toEqual([]);
  expect(discord.closed).toEqual([1000]);
  expect(await targets()).toEqual([]);
  expect((await erpSettings()).settings.alert_target).toBe("discord:DM1");

  await runtime.config.set({ modules: { discord: { enabled: true } } });
  const flagged = new ModuleHost({ runtime, modules: [createDiscord(discord.connection)], off: ["discord"], portal: async () => ({}), notify: async () => undefined, post: async () => {}, judge: async () => null });
  cleanups.push(() => flagged.stop());
  flagged.start();
  await Bun.sleep(100);
  expect(discord.opened).toEqual(["identify"]);
});

test("imported Discord history offers no account, DM destination or way to send a reply", async () => {
  const { runtime, discord, host } = await setup();
  const { store } = runtime;
  const old = await store.createSession({ source: "discord", chatId: "DM2", userId: "123456789012345678", chatType: "dm" });
  await store.db.updateTable("sessions").set({ profile_name: "other", account_id: "" }).where("id", "=", old.id).execute();
  await migrateSessionAccounts(store.db, store.kind);
  const chatId = (await store.getSession(old.id))!.chat_id!;
  const live = host();
  live.start();
  const settings = await live.set("discord", { enabled: true });
  await until(() => discord.opened.length === 1);
  expect(settings.find((m) => m.name === "discord")!.fields.find((f) => f.key === "my_account")!.accounts).toEqual([]);
  expect(settings.find((m) => m.name === "erp")!.fields.find((f) => f.key === "alert_target")!.destinations).toEqual([]);
  expect(live.sink("discord", chatId)).toBeUndefined();
  const send = async () => live.deliver("discord", { chatId }, "private");
  await expect(send()).rejects.toThrow();
  expect(discord.posts).toEqual([]);
});

test("a verified Discord account receives DM me without becoming an owner, and clearing it cannot send to the home channel", async () => {
  const { runtime, discord, host } = await setup();
  await runtime.access.add("discord-owners", ["OWNER"]);
  const live = host();
  live.start();
  const id = "123456789012345678";
  const account = await live.account("discord", id);
  expect(account.label).toContain("@sky");
  expect(account.label).toContain("Alex");
  const saved = await live.set("discord", { enabled: true, settings: { my_account: id } });
  expect(saved.find((m) => m.name === "discord")!.fields[0]!.accounts).toContainEqual(account);
  const me = saved.find((m) => m.name === "erp")!.fields.find((f) => f.key === "alert_target")!.destinations![0]!;
  expect(me.target).toBe("discord:me");
  await live.deliver("discord", { chatId: "me" }, "private");
  expect(await runtime.access.get("discord-owners")).toEqual(["OWNER"]);
  await live.set("discord", { settings: { my_account: "" } });
  await expect(live.deliver("discord", { chatId: "me" }, "not for home")).rejects.toThrow();
  expect(discord.posts).toEqual([{ channel: "DM9", content: "private" }]);
});
