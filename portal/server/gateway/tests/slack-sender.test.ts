import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { linkSlack, slackAudience, slackHost, slackUser, teamSlack } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("Slack did not deliver the message to the agent");
}

test("every Slack message names its real sender and separates earlier speakers", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-sender-"));
  const prompts: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async req => { prompts.push(req.text); return { text: "ok", outcome: "success" }; },
  } });
  const names: Record<string, string> = { UOWNER: "Alex", UCOWORKER: "Jules" };
  const thread = [{ ts: "50.1", user: "UBOT", text: "vps-4 is in stock" }, { ts: "50.2", user: "UOWNER", text: "nice" }];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UOWNER", "UCOWORKER", "U0COWORKER1"], { UCOWORKER: "D1", U0COWORKER1: "D1" });
      if (audience) return audience;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/users.list") {
        const next = (await req.formData()).get("cursor");
        return Response.json({ ok: true, members: next ? [{ id: "UOTHER", real_name: "Jules Wong" }] : [{ id: "UCOWORKER", real_name: "Jules Lee" }],
          response_metadata: { next_cursor: next ? "" : "more" } });
      }
      if (url.pathname === "/users.info") {
        const user = new URLSearchParams(await req.text()).get("user")!;
        return Response.json({ ok: true, user: { id: user, is_bot: false, deleted: false, team_id: "TTEST", is_restricted: false, is_ultra_restricted: false, profile: { display_name: names[user] } } });
      }
      if (url.pathname === "/conversations.replies") return Response.json({ ok: true, messages: thread });
      return Response.json({ ok: true, ts: `${Date.now()}` });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await linkSlack(runtime, "UOWNER");
  await linkSlack(runtime, "UCOWORKER");
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}`, freeResponseChannels: ["CFREE"] });
  await teamSlack(runtime, ["UOWNER", "UCOWORKER"]);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ user: "UCOWORKER", channel: "D1", channel_type: "im", text: "hi", ts: "1.0" }, "[Slack: from <@UCOWORKER> (Jules); DM D1; you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "D1", channel_type: "im", text: "in a dm thread", ts: "1.1", thread_ts: "1.0" }, "[Slack: from <@UCOWORKER> (Jules); DM D1; you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "C1", channel_type: "channel", text: "<@UBOT> did you buy it?", ts: "3.0" }, "[Slack: from <@UCOWORKER> (Jules); top-level in channel C1 (mentioned you); you are <@UBOT>]"],
    [{ user: "UOWNER", channel: "C1", channel_type: "channel", text: "untagged reply", ts: "3.1", thread_ts: "3.0" }, "[Slack: from <@UOWNER> (Alex); thread 3.0 in channel C1; you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "CFREE", channel_type: "channel", text: "chatter", ts: "4.0" }, "[Slack: from <@UCOWORKER> (Jules); top-level in channel CFREE (free-response); you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "CFREE", channel_type: "channel", text: "<@UBOT> did you see this?", ts: "4.1" }, "[Slack: from <@UCOWORKER> (Jules); top-level in channel CFREE (mentioned you); you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "CFREE", channel_type: "channel", text: "<@UBOT> all approved", ts: "4.2", thread_ts: "4.0" }, "[Slack: from <@UCOWORKER> (Jules); thread 4.0 in channel CFREE (mentioned you); you are <@UBOT>]"],
    [{ user: "UCOWORKER", channel: "C1", channel_type: "channel", text: "<@UBOT> did you buy it?", ts: "50.3", thread_ts: "50.1" }, "[Slack: from <@UCOWORKER> (Jules); thread 50.1 in channel C1 (mentioned you); you are <@UBOT>]"],
  ];
  try {
    await slack.start(); await until(() => sockets.length === 1);
    expect(await slack.resolveRecipient("Jules")).toBeUndefined();
    expect(await slack.resolveRecipient("jules lee")).toBe("UCOWORKER");
    for (const [i, [event]] of cases.entries()) {
      sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: String(i), payload: { team_id: "TTEST", event: { type: "message", ...event } } }));
      await until(() => prompts.length > i);
    }
    expect(prompts.map((p) => p.split("\n")[0])).toEqual(cases.map(([, origin]) => origin));
    expect(prompts.at(-1)).toMatch(/UOWNER.*Alex.*nice/);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test("names and ids the model writes around a tag post as one real Slack tag", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-tags-"));
  const reply = "@Jules (U0COWORKER1) hi. <@U0COWORKER1> (Jules) again, @U0COWORKER1 once more, <@U0OTHER001> (the reviewer) stays";
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(), runTurn: async () => ({ text: reply, outcome: "success" }),
  } });
  const posts: string[] = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UOWNER", "UCOWORKER", "U0COWORKER1"], { UCOWORKER: "D1", U0COWORKER1: "D1" });
      if (audience) return audience;
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/users.info") return slackUser(req, { profile: { display_name: "Jules" } });
      if (url.pathname === "/chat.postMessage") posts.push(((await req.json()) as { text: string }).text);
      return Response.json({ ok: true, ts: `${Date.now()}` });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  await runtime.config.set({ modules: { slack: { enabled: true } } });
  await teamSlack(runtime, ["U0COWORKER1"]);
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", apiUrl: `http://127.0.0.1:${server.port}` });
  try {
    await slack.start(); await until(() => sockets.length === 1);
    const event = { type: "message", user: "U0COWORKER1", channel: "D1", channel_type: "im", text: "order one of what?", ts: "1.0" };
    sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: "1", payload: { team_id: "TTEST", event } }));
    await until(() => posts.length === 1);
    expect(posts).toEqual(["<@U0COWORKER1> hi. <@U0COWORKER1> again, <@U0COWORKER1> once more, <@U0OTHER001> (the reviewer) stays"]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
