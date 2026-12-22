import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { createStubFacade, NakoRuntime } from "../runtime.ts";
import { createSlackTools } from "../modules/slack/tools.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { slackAudience, slackHost, slackUser, teamSlack } from "./slack-host.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) { if (check()) return; await Bun.sleep(10); }
  throw new Error("timed out waiting");
}

type Stored = { text: string; blocks?: Array<Record<string, unknown>> };

/** A Slack that keeps its messages and files, so a test reads what the channel would show. */
async function fakeSlack() {
  const messages = new Map<string, Stored>();
  let socket: ServerWebSocket<undefined> | null = null;
  const server = Bun.serve<undefined>({ port: 0, hostname: "127.0.0.1", websocket: {
    open(ws) { socket = ws; ws.send(JSON.stringify({ type: "hello" })); }, message() {},
  }, async fetch(req, local) {
    const url = new URL(req.url);
    if (url.pathname === "/socket" && local.upgrade(req)) return;
    const audience = await slackAudience(req, ["UOWNER", "UGUEST"], { UGUEST: "D2" });
    if (audience) return audience;
    if (url.pathname === "/users.info") return slackUser(req);
    if (url.pathname === "/auth.test") return Response.json({ ok: true, team_id: "TTEST", user_id: "UBOT" });
    if (url.pathname === "/apps.connections.open") return Response.json({ ok: true, url: `ws://${url.host}/socket` });
    if (url.pathname === "/chat.postMessage") {
      const body = await req.json() as Stored;
      const ts = `${messages.size + 1}.0`;
      messages.set(ts, { text: body.text, ...(body.blocks ? { blocks: body.blocks } : {}) });
      return Response.json({ ok: true, ts });
    }
    if (url.pathname === "/chat.update") {
      const body = await req.json() as Stored & { ts: string };
      if (!messages.has(body.ts)) return Response.json({ ok: false, error: "message_not_found" });
      // Like Slack: blocks left out of an edit stay as they were, an empty list clears them.
      const old = messages.get(body.ts)!;
      const blocks = body.blocks === undefined ? old.blocks : body.blocks.length ? body.blocks : undefined;
      messages.set(body.ts, { text: body.text, ...(blocks ? { blocks } : {}) });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/chat.delete") {
      const body = await req.json() as { ts: string };
      return Response.json({ ok: messages.delete(body.ts) });
    }
    if (url.pathname === "/files.info") {
      const file = new URLSearchParams(await req.text()).get("file");
      return file === "F1"
        ? Response.json({ ok: true, file: { name: "receipts.png", url_private_download: "https://files.slack.com/download/receipts.png" } })
        : Response.json({ ok: false, error: "file_not_found" });
    }
    if (url.pathname === "/download/receipts.png") {
      return req.headers.get("authorization") === "Bearer test"
        ? new Response("png-bytes", { headers: { "content-type": "image/png" } })
        : new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } });
    }
    return Response.json({ ok: false, error: "unknown_method" });
  } });
  const root = mkdtempSync(join(tmpdir(), "nako-slack-actions-"));
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:"), facade: createStubFacade() });
  const api = `http://127.0.0.1:${server.port}`;
  /** Requests to anything but Slack. */
  const outside: string[] = [];
  const reach = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace(/^https:\/\/files\.slack\.com(?=\/)/, api);
    if (url.startsWith(`${api}/`)) return fetch(url, init);
    outside.push(url);
    return new Response("not slack");
  };
  const slack = (token = "test") => new SlackTransport(slackHost(runtime), { botToken: token, appToken: "test", myAccount: "UOWNER", apiUrl: api, fetch: reach as typeof fetch });
  const receive = (event: Record<string, unknown>) =>
    socket!.send(JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { team_id: "TTEST", event: { type: "message", ...event } } }));
  const ctx = { sessionId: "s1", accountId: "default", rootHome: root, cwd: root };
  return {
    messages, slack, ctx, root, outside, runtime, receive, connected: () => socket !== null,
    close: async () => { server.stop(true); await runtime.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("an edit through the connector replaces the message with converted markdown, and a delete removes it", async () => {
  const fake = await fakeSlack();
  const slack = fake.slack();
  const tool = (name: string) => createSlackTools(() => slack).find((t) => t.name === name)!;
  try {
    const [ts] = await slack.send("C1", "the entry is pending");

    await tool("slack_message").execute(
      { action: "edit", target: "slack:C1", ts, message: "the **entry**:\n\n| account | debit |\n|---|---|\n| Cash | 100 |" },
      fake.ctx,
    );
    expect(fake.messages.get(ts!)!.blocks?.map((b) => b.type)).toEqual(["section", "table"]);
    expect(fake.messages.get(ts!)!.blocks?.[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "the *entry*:" } });

    // Editing the table away leaves plain text, not the old table under it.
    await tool("slack_message").execute({ action: "edit", target: "slack:C1", ts, message: "never mind, it **posted**" }, fake.ctx);
    expect(fake.messages.get(ts!)).toEqual({ text: "never mind, it *posted*" });

    await tool("slack_message").execute({ action: "delete", target: "slack:C1", ts }, fake.ctx);
    expect(fake.messages.size).toBe(0);
  } finally { await fake.close(); }
});

test("Block Kit blocks post as one message with the markdown as its fallback", async () => {
  const fake = await fakeSlack();
  const chart = { type: "data_visualization", title: "orders", chart: { type: "pie", segments: [{ label: "a", value: 1 }] } };
  try {
    const ts = await fake.slack().send("C1", "orders by **day**", null, [chart]);
    expect(ts).toEqual(["1.0"]);
    expect(fake.messages.get("1.0")).toEqual({ text: "orders by *day*", blocks: [chart] });
  } finally { await fake.close(); }
});

test("a Slack file downloads by id with the bot's access, and a sign-in page is refused instead of saved", async () => {
  const fake = await fakeSlack();
  const download = (token: string) =>
    createSlackTools(() => fake.slack(token)).find((t) => t.name === "slack_file_download")!;
  try {
    const got = await download("test").execute({ file: "F1" }, fake.ctx) as { path: string };
    expect(got.path).toBe(join(fake.root, "attachments", "slack", "receipts.png"));
    expect(readFileSync(got.path, "utf8")).toBe("png-bytes");

    await expect(download("expired").execute({ file: "F1" }, fake.ctx)).rejects.toThrow("Slack file download failed");
  } finally { await fake.close(); }
});

test("a file url anywhere but Slack's file host is refused, and the bot's token never goes there", async () => {
  const fake = await fakeSlack();
  const download = createSlackTools(() => fake.slack()).find((t) => t.name === "slack_file_download")!;
  try {
    for (const file of [
      "https://attacker.invalid/receipts.png",
      "http://files.slack.com/download/receipts.png",
      "https://files.slack.com:8443/download/receipts.png",
      "https://files.slack.com@attacker.invalid/receipts.png",
      "https://files.slack.com.attacker.invalid/receipts.png",
    ]) {
      const result = await download.execute({ file }, fake.ctx).then(() => "downloaded", (error: Error) => error.message);
      expect([file, result]).toEqual([file, "Slack files only download from https://files.slack.com"]);
    }
    expect(fake.outside).toEqual([]);

    const got = await download.execute({ file: "https://files.slack.com/download/receipts.png" }, fake.ctx) as { path: string };
    expect(readFileSync(got.path, "utf8")).toBe("png-bytes");
  } finally { await fake.close(); }
});

test("only a verified owner may bring in files and only from Slack's file host", async () => {
  const fake = await fakeSlack();
  const got: string[] = [];
  fake.runtime.facade = { ...createStubFacade(), runTurn: async (req) => { got.push(...req.attachments.map((path) => readFileSync(path, "utf8"))); return { text: "ok", outcome: "success" }; } };
  const slack = fake.slack();
  await fake.runtime.config.set({ modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } } } });
  await teamSlack(fake.runtime, ["UOWNER", "UGUEST"]);
  await fake.runtime.access.add("slack-admins", ["UOWNER"]);
  try {
    await slack.start();
    await until(fake.connected);
    fake.receive({ user: "UOWNER", channel: "D1", channel_type: "im", ts: "1.0", text: "two files", files: [
      { name: "theirs.png", url_private_download: "https://attacker.invalid/theirs.png" },
      { name: "ours.png", url_private_download: "https://files.slack.com/download/receipts.png" },
    ] });
    await until(() => fake.messages.size === 1);
    fake.receive({ user: "UGUEST", channel: "D2", channel_type: "im", ts: "2.0", text: "guest file", files: [
      { name: "guest.png", url_private_download: "https://files.slack.com/download/receipts.png" },
    ] });
    await until(() => fake.messages.size === 2);
    fake.receive({ user: "UOWNER", channel: "C1", channel_type: "channel", ts: "3.0", text: "<@UBOT> inspect", files: [
      { name: "ours.png", url_private_download: "https://files.slack.com/download/receipts.png" },
    ] });
    await until(() => fake.messages.size === 3);
    expect(got).toEqual(["png-bytes", "png-bytes"]);
    expect(fake.outside).toEqual([]);
  } finally { slack.stop(); await fake.close(); }
});
