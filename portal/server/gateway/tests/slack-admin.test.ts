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
  throw new Error("Slack did not answer");
}

test("only a linked and allowed owner in a Slack DM can run commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-slack-admin-"));
  const ran: string[] = [];
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: {
    ...createStubFacade(),
    runTurn: async req => {
      const cmd = req.text.trim();
      if (cmd.startsWith("/")) { ran.push(cmd); return { text: `ran ${cmd}`, outcome: "success" }; }
      return { text: "chat reply", outcome: "success" };
    },
  } });
  const posts: Array<{ channel: string; text: string }> = [];
  let sockets: ServerWebSocket<undefined>[] = [];
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1",
    async fetch(req, local) {
      const url = new URL(req.url);
      if (url.pathname === "/socket" && local.upgrade(req)) return;
      const audience = await slackAudience(req, ["UOWNER", "UCOWORKER", "UOTHER"], { UCOWORKER: "D2", UOTHER: "D3" });
      if (audience) return audience;
      if (url.pathname === "/users.info") return slackUser(req);
      if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
      if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
      if (url.pathname === "/chat.postMessage") { const b = await req.json(); posts.push({ channel: b.channel, text: b.text }); }
      return Response.json({ ok: true, ts: `${posts.length}.5` });
    }, websocket: { open(ws) { sockets = [...sockets, ws]; ws.send(JSON.stringify({ type: "hello" })); }, message() {} },
  });
  const slack = new SlackTransport(slackHost(runtime), { botToken: "test", appToken: "test", myAccount: "UOWNER", apiUrl: `http://127.0.0.1:${server.port}` });
  await runtime.config.set({ modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } } });
  await linkSlack(runtime, "UCOWORKER");
  await linkSlack(runtime, "UOTHER");
  await teamSlack(runtime, ["UOWNER", "UCOWORKER", "UOTHER"]);
  await runtime.access.add("slack-admins", ["UOWNER", "UOTHER"]);
  let n = 0;
  const send = async (event: Record<string, unknown>, answer = true) => {
    const before = posts.length;
    sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id: String(n++), payload: { team_id: "TTEST", event: { type: "message", ts: `${n}.0`, ...event } } }));
    if (answer) await until(() => posts.length > before);
  };
  try {
    await slack.start(); await until(() => sockets.length === 1);
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "/model openai/gpt-5" });
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "/handoff" });
    await send({ user: "UCOWORKER", channel: "C1", channel_type: "channel", text: "<@UBOT> /status" });
    await send({ user: "UOTHER", channel: "D3", channel_type: "im", text: "!model" });
    await send({ user: "UOWNER", channel: "G1", channel_type: "mpim", text: "<@UBOT> /compact" });
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "/etc/hosts looks off" });
    await send({ user: "UOWNER", channel: "D1", channel_type: "im", text: "/status" });
    await send({ user: "UOWNER", channel: "C1", channel_type: "channel", text: "<@UBOT> /model openai/gpt-5" });
    await send({ user: "UOWNER", channel: "C1", channel_type: "channel", text: "<@UBOT> !model reset" });
    await send({ user: "UOWNER", channel: "C1", channel_type: "channel", text: "<@UBOT> hello" });
    expect((await runtime.findChat("slack", `C1:${n}.0:owner-channel:UOWNER`))?.user_id).toBe("UOWNER");
    await runtime.access.remove("slack-admins", ["UOWNER"]);
    await send({ user: "UOWNER", channel: "D1", channel_type: "im", text: "/status" }, false);
    const revoked = `${n}.0`;
    await send({ user: "UCOWORKER", channel: "D2", channel_type: "im", text: "control" });
    expect(await runtime.platformLog.message("slack", "D1", revoked)).toEqual([]);
    expect(ran).toEqual(["/status"]);
    const refused = "only the owner can run commands here.";
    expect(posts).toEqual([
      { channel: "D2", text: refused },
      { channel: "D2", text: refused },
      { channel: "C1", text: refused },
      { channel: "D3", text: refused },
      { channel: "G1", text: refused },
      { channel: "D2", text: "chat reply" },
      { channel: "D1", text: "ran /status" },
      { channel: "C1", text: refused },
      { channel: "C1", text: refused },
      { channel: "C1", text: "chat reply" },
      { channel: "D2", text: "chat reply" },
    ]);
  } finally { slack.stop(); await server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
