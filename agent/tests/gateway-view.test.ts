import { afterEach, expect, test } from "bun:test";
import { openDatabase } from "../src/db/database.ts";
import { channelNameKey, GatewayView } from "../src/db/gateway-view.ts";
import { PlatformLog } from "../src/db/platform-log.ts";
import { SessionStore } from "../src/db/sessions.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

/** A log with a Slack question Nako answered, a Discord message it ignored, and a portal chat. */
async function seeded() {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  const log = new PlatformLog(store);
  const at = (seconds: number) => store.db.updateTable("platform_events").set({ at: seconds }).where("id", "=", (eb) => eb.selectFrom("platform_events").select(eb.fn.max("id").as("m"))).execute();
  const add = async (seconds: number, event: Parameters<PlatformLog["record"]>[0]) => { await log.record(event); await at(seconds); };
  const slack = { platform: "slack", channel: "C1" } as const;
  await store.setKv(channelNameKey("slack", "C1"), "#deploys");
  await add(100, { ...slack, kind: "message", messageId: "1.0", userId: "USAM", userName: "Sam", text: "is the deploy green?" });
  await add(101, { ...slack, kind: "decision", targetId: "1.0", detail: "judge respond", reason: "a direct question" });
  await add(102, { ...slack, kind: "sent", messageId: "2.0", text: "yes, all green", sessionId: "S-slack" });
  await add(102, { ...slack, kind: "decision", targetId: "1.0", messageId: "2.0", detail: "replied" });
  await add(103, { ...slack, kind: "edited", messageId: "1.0", userId: "USAM", text: "is the deploy green? (nvm)" });
  await add(104, { ...slack, kind: "reaction_added", targetId: "2.0", userId: "USAM", detail: "turtle" });
  await add(105, { ...slack, kind: "reaction_added", targetId: "2.0", userId: "UALEX", userName: "Alex", detail: "+1" });
  await add(106, { ...slack, kind: "reaction_removed", targetId: "2.0", userId: "UALEX", detail: "+1" });
  await add(110, { platform: "discord", channel: "D1", kind: "message", messageId: "9", userId: "URILEY", userName: "Riley", text: "anyone want tacos" });
  await add(111, { platform: "discord", channel: "D1", kind: "decision", targetId: "9", detail: "ignored", reason: "not addressed" });
  const member = await store.createSession({ source: "portal", userId: "member", accountId: "reader" });
  const privateRow = await store.appendMessage({ sessionId: member.id, role: "user", content: "private message", timestamp: 112 });
  const chat = await store.createSession({ source: "portal", title: "Month-end close" });
  await store.appendMessage({ sessionId: chat.id, role: "user", content: "rerun the accrual check", timestamp: 120 });
  await store.appendMessage({ sessionId: chat.id, role: "assistant", content: "", toolCalls: "[{}]", timestamp: 121 });
  await store.appendMessage({ sessionId: chat.id, role: "tool", content: "ok", timestamp: 121 });
  const reply = await store.appendMessage({ sessionId: chat.id, role: "assistant", content: "accruals match", timestamp: 122 });
  await store.db.insertInto("reply_votes").values({ platform: "portal", channel: chat.id, message_id: String(reply.id), voter: "owner", voter_name: "You",
    profile: "default", vote: -1, text: "accruals match", session_id: chat.id, row_id: reply.id, voted_at: 130 }).execute();
  return { view: new GatewayView(store), store, privateRow, chat: chat.id, reply: reply.id };
}

test("the stream holds Slack, Discord and the owner's Portal messages, newest first, with what came of each", async () => {
  const { view } = await seeded();
  const { rows } = await view.stream();
  expect(rows.map((r) => [r.platform, r.user_name, r.text, r.outcome, r.reactions, r.edited])).toEqual([
    ["portal", "Nako", "accruals match", null, ["-1"], false],
    ["portal", "You", "rerun the accrual check", null, [], false],
    ["discord", "Riley", "anyone want tacos", "Ignored", [], false],
    ["slack", "Nako", "yes, all green", null, ["turtle"], false],
    ["slack", "Sam", "is the deploy green? (nvm)", "Replied", [], true],
  ]);
  expect(rows.find((r) => r.platform === "slack")?.channel_name).toBe("#deploys");
});

test("a question and its reply both open the session recorded on the reply decision, even on separate pages", async () => {
  const { view, store } = await seeded();
  const log = new PlatformLog(store);
  const channel = { platform: "discord", channel: "D1" };
  await log.record({ ...channel, kind: "message", messageId: "10", text: "ready?" });
  await log.record({ ...channel, kind: "sent", messageId: "11", text: "yes" });
  await log.record({ ...channel, kind: "decision", detail: "replied", targetId: "10", messageId: "11", sessionId: "S-chat" });
  await log.record({ ...channel, channel: "D2", kind: "decision", detail: "replied", targetId: "9", messageId: "12", sessionId: "S-other" });

  for (const [kind, id] of [["people", "10"], ["nako", "11"]] as const) {
    const { rows } = await view.stream({ platform: "discord", kind, limit: 1 });
    expect(rows[0]).toMatchObject({ message_id: id, session: "S-chat" });
    expect((await view.message("discord", "D1", id))?.session).toBe("S-chat");
  }
  const ignored = await view.stream({ platform: "discord", kind: "ignored" });
  expect(ignored.rows[0]).toMatchObject({ message_id: "9", session: null });
});

test("the stream narrows by platform, channel, person, kind and text, and pages back by time", async () => {
  const { view, chat } = await seeded();
  const texts = async (f: Parameters<GatewayView["stream"]>[0]) => (await view.stream(f)).rows.map((r) => r.text);
  expect(await texts({ platform: "discord" })).toEqual(["anyone want tacos"]);
  expect(await texts({ channel: "C1" })).toEqual(["yes, all green", "is the deploy green? (nvm)"]);
  expect(await texts({ channel: chat })).toEqual(["accruals match", "rerun the accrual check"]);
  expect(await texts({ user: "USAM" })).toEqual(["is the deploy green? (nvm)"]);
  expect(await texts({ user: "nako" })).toEqual(["accruals match", "yes, all green"]);
  expect(await texts({ user: "you" })).toEqual(["rerun the accrual check"]);
  expect(await texts({ kind: "ignored" })).toEqual(["anyone want tacos"]);
  expect(await texts({ kind: "replied" })).toEqual(["is the deploy green? (nvm)"]);
  expect(await texts({ text: "TACOS" })).toEqual(["anyone want tacos"]);
  const first = await view.stream({ limit: 2 });
  expect(first.rows.map((r) => r.text)).toEqual(["accruals match", "rerun the accrual check"]);
  expect((await view.stream({ limit: 2, before: first.before })).rows.map((r) => r.text)).toEqual(["anyone want tacos", "yes, all green"]);
  const slackFirst = await view.stream({ platform: "slack", limit: 1 });
  expect(slackFirst.rows.map((r) => r.text)).toEqual(["yes, all green"]);
  expect((await view.stream({ platform: "slack", limit: 1, before: slackFirst.before })).rows.map((r) => r.text)).toEqual(["is the deploy green? (nvm)"]);
});

test("platforms and people take several values, and the to-Nako filter keeps mentions, the word Nako and direct messages", async () => {
  const { view, store } = await seeded();
  const log = new PlatformLog(store);
  const slack = { platform: "slack" } as const;
  await log.record({ ...slack, kind: "sent", channel: "C1", messageId: "3.0", userId: "UBOT", text: "posted" });
  await log.record({ ...slack, kind: "message", channel: "C1", messageId: "4.0", userId: "USAM", userName: "Sam", text: "<@UBOT> can you check" });
  await log.record({ ...slack, kind: "message", channel: "C1", messageId: "5.0", userId: "USAM", userName: "Sam", text: "thanks, NAKO!" });
  await log.record({ ...slack, kind: "message", channel: "C1", messageId: "6.0", userId: "USAM", userName: "Sam", text: "nakoda is a band" });
  await log.record({ ...slack, kind: "message", channel: "DSAM", messageId: "7.0", userId: "USAM", userName: "Sam", text: "quick one" });
  const discord = { platform: "discord", kind: "message", userId: "URILEY", userName: "Riley" } as const;
  await log.record({ ...discord, channel: "G1", messageId: "10", text: "hey <@DBOT>", raw: { guild_id: "S1", mentions: [{ id: "DBOT" }] } });
  await log.record({ ...discord, channel: "G1", messageId: "11", text: "lunch?", raw: { guild_id: "S1", mentions: [] } });
  await log.record({ ...discord, channel: "DM1", messageId: "12", text: "hi there", raw: { mentions: [] } });
  view.knowBot("discord", "DBOT");
  expect((await view.filters()).bots.toSorted((a, b) => a.user.localeCompare(b.user)))
    .toEqual([{ platform: "discord", user: "DBOT" }, { platform: "slack", user: "UBOT" }]);
  const texts = async (f: Parameters<GatewayView["stream"]>[0]) => (await view.stream(f)).rows.map((r) => r.text).toSorted();
  expect(await texts({ to: true })).toEqual(["<@UBOT> can you check", "hey <@DBOT>", "hi there", "quick one", "rerun the accrual check", "thanks, NAKO!"].toSorted());
  expect(await texts({ to: true, platform: ["slack", "discord"], user: ["discord:URILEY"] })).toEqual(["hey <@DBOT>", "hi there"]);
  expect(await texts({ platform: ["slack", "discord"], user: ["slack:USAM", "nako"], text: "o" }))
    .toEqual(["<@UBOT> can you check", "is the deploy green? (nvm)", "nakoda is a band", "posted", "quick one", "thanks, NAKO!"]);
  expect(await texts({ platform: "portal", user: ["you"] })).toEqual(["rerun the accrual check"]);
  expect(await texts({ user: ["discord:USAM"] })).toEqual([]);
});

test("one message comes back with the judge's call, Nako's reply, edits and reactions, removed ones marked", async () => {
  const { view } = await seeded();
  const asked = await view.message("slack", "C1", "1.0");
  expect(asked).toMatchObject({ user_name: "Sam", channel_name: "#deploys", session: "S-slack" });
  expect(asked!.events.map((e) => [e.kind, "detail" in e ? e.detail : null, "text" in e ? e.text : null])).toEqual([
    ["decision", "judge respond", null], ["replied", null, "yes, all green"], ["edited", null, "is the deploy green? (nvm)"],
  ]);
  const answer = await view.message("slack", "C1", "2.0");
  expect(answer).toMatchObject({ nako: true, in_reply_to: { user_name: "Sam", text: "is the deploy green?" } });
  expect(answer!.reactions).toEqual([{ emoji: "turtle", user: "Sam", removed: false }, { emoji: "+1", user: "Alex", removed: true }]);
  expect(await view.message("slack", "C1", "404.0")).toBeNull();
});

test("the pickers list channels and people, naming channels the log has no name for through the platform", async () => {
  const { view } = await seeded();
  const asked: string[] = [];
  view.nameChannels("discord", async (channel) => { asked.push(channel); return "#lunch"; });
  const first = await view.filters();
  expect(first.channels.toSorted((a, b) => a.channel.localeCompare(b.channel))).toEqual([
    { platform: "slack", channel: "C1", name: "#deploys" }, { platform: "discord", channel: "D1", name: "#lunch" },
  ].toSorted((a, b) => a.channel.localeCompare(b.channel)));
  expect(first.people.map((p) => p.name).toSorted()).toEqual(["Riley", "Sam"]);
  await view.filters();
  expect(asked).toEqual(["D1"]);
  expect((await view.stream({ platform: "discord" })).rows[0]?.channel_name).toBe("#lunch");
});

test("a message's context is the conversation around it, paging older and newer, with a Slack thread kept apart from its channel", async () => {
  const database = await openDatabase(":memory:");
  cleanups.push(() => database.close());
  const store = new SessionStore(database);
  const log = new PlatformLog(store);
  const slack = { platform: "slack", channel: "C1" } as const;
  for (let i = 1; i <= 60; i++) {
    await log.record({ ...slack, kind: "message", messageId: `${i}.0`, userId: "USAM", userName: "Sam", text: `channel ${i}` });
  }
  await log.record({ ...slack, kind: "message", messageId: "30.5", threadId: "30.0", userId: "UALEX", userName: "Alex", text: "in the thread" });
  await log.record({ ...slack, kind: "sent", messageId: "30.6", threadId: "30.0", text: "thread reply" });
  await log.record({ ...slack, kind: "edited", messageId: "31.0", userId: "USAM", text: "channel 31 (edited)" });
  const view = new GatewayView(store);

  const around = await view.context("slack", "C1", "30.0");
  expect(around!.rows.map((r) => r.text)).toContain("channel 30");
  expect(around!.rows.map((r) => r.text)).not.toContain("in the thread");
  expect(around!.rows.at(0)!.text).toBe("channel 10");
  expect(around!.rows.find((r) => r.message_id === "31.0")).toMatchObject({ text: "channel 31 (edited)", edited: true });
  expect([around!.older, around!.newer, around!.thread]).toEqual([true, true, false]);

  const older = await view.context("slack", "C1", around!.rows[0]!.message_id, "older");
  expect(older!.rows.map((r) => r.text)).toEqual(Array.from({ length: 9 }, (_, i) => `channel ${i + 1}`));
  expect(older!.older).toBe(false);

  const thread = await view.context("slack", "C1", "30.5");
  expect(thread!.rows.map((r) => [r.user_name, r.text])).toEqual([["Sam", "channel 30"], ["Alex", "in the thread"], ["Nako", "thread reply"]]);
  expect(thread!.thread).toBe(true);

  expect(await view.context("slack", "C1", "404.0")).toBeNull();
});

test("Portal context shows the owner's messages and finished replies, not tools or member chats", async () => {
  const { view, chat, reply, privateRow } = await seeded();
  const page = await view.context("portal", chat, String(reply));
  expect(page!.rows.map((r) => [r.user_name, r.text])).toEqual([["You", "rerun the accrual check"], ["Nako", "accruals match"]]);
  expect(await view.context("portal", privateRow.session_id, String(privateRow.id))).toBeNull();
});
