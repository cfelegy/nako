import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";
import { DiscordTransport } from "../modules/discord/transport.ts";
import { bindDiscord, discordHost } from "./discord-host.ts";
import { SlackTransport } from "../modules/slack/transport.ts";
import { slackHost } from "./slack-host.ts";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "stream-media-"));
  dirs.push(dir);
  const img = join(dir, "shot.png");
  writeFileSync(img, PNG_1X1);
  const runtime = new NakoRuntime({ rootHome: dir, database: await openDatabase(join(dir, "state.db")) });
  await runtime.config.set({ slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Help." } }, modules: {
    slack: { enabled: true, settings: { my_account: "U1" } },
    discord: { enabled: true, settings: { my_account: "1" } },
  } });
  await runtime.access.add("slack-admins", ["U1"]);
  await runtime.access.add("discord-owners", ["1"]);
  return { img, runtime };
}

describe("a finished chat reply with a MEDIA line", () => {
  test("resumed teammate replies upload MEDIA without leaking errors; revoked owners receive nothing", async () => {
    const { img, runtime } = await setup();
    const replies: unknown[] = [];
    const receive = (async (_url: string, init: RequestInit) => {
      replies.push(typeof init.body === "string" ? JSON.parse(init.body) : "upload");
      return Response.json({ ok: true, ts: "1.0", id: "1" });
    }) as unknown as typeof fetch;
    const discord = new DiscordTransport(discordHost(runtime), { token: "tok", myAccount: "1", fetch: receive, homeChannel: "101" });
    const slack = new SlackTransport(slackHost(runtime), { botToken: "t", appToken: "t", myAccount: "U1", fetch: receive, homeChannel: "D1" });
    try {
      await runtime.access.add("discord-users", ["2"]);
      const direct = `102:${await bindDiscord(runtime, "2")}:dm:2`;
      const teammate = discord.resumeSink(direct, "123");
      const started = await runtime.ensureChat("discord", direct, { userId: "2" });
      await teammate.text?.("private error");
      await teammate.finished?.(started, { outcome: "failure", text: "private error" });
      await teammate.finished?.(started, { outcome: "success", text: `report\nMEDIA:${img}` });
      await runtime.access.remove("slack-admins", ["U1"]);
      for (const [platform, chat, sink] of [
        ["slack", "D1:owner:U1", slack.resumeSink("D1:owner:U1")],
        ["discord", "101:owner:1", discord.resumeSink("101:owner:1")],
      ] as const) {
        const session = await runtime.ensureChat(platform, chat, { userId: chat.split(":")[2] });
        await sink.text?.("private stream");
        await sink.finished?.(session, { outcome: "success", text: `private report\nMEDIA:${img}` });
      }
      expect(replies).toMatchObject([
        { content: expect.stringContaining("try again") },
        "upload",
      ]);
      expect(JSON.stringify(replies)).not.toMatch(/private error|thread_ts/);
    } finally { await runtime.close(); }
  });

  test("Slack posts the reply once as text plus the uploaded file", async () => {
    const { img, runtime } = await setup();
    const calls: Array<{ method: string; text?: string }> = [];
    const slack = new SlackTransport(slackHost(runtime), {
      botToken: "xoxb",
      appToken: "xapp", myAccount: "U1",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("upload-target")) return new Response("ok");
        const method = u.split("/").pop()!;
        if (method === "files.info") return Response.json({ ok: true, file: { shares: { public: { D1: [{ ts: "2.2" }] } } } });
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string; initial_comment?: string }) : {};
        const text = body.text ?? body.initial_comment;
        calls.push({ method, ...(text !== undefined ? { text } : {}) });
        if (method === "files.getUploadURLExternal") {
          return Response.json({ ok: true, upload_url: "https://files.slack.test/upload-target", file_id: "F1" });
        }
        return Response.json({ ok: true, ts: "2.2" });
      }) as unknown as typeof fetch,
    });
    try {
      const sink = slack.resumeSink("D1:owner:U1");
      await sink.text?.("here");
      await sink.finished?.(await runtime.ensureChat("slack", "D1:owner:U1", { userId: "U1" }), { text: `here it is\nMEDIA:${img}`, outcome: "success" });
      expect(calls).toEqual([
        { method: "files.getUploadURLExternal" },
        { method: "files.completeUploadExternal", text: "here it is" },
      ]);
    } finally {
      await runtime.close();
    }
  });

  test("Slack posts text and several files as one message", async () => {
    const { img, runtime } = await setup();
    try {
      // A fake Slack that keeps what each channel shows: one entry per message, with its text and files.
      const shown: Array<{ text: string; files: string[] }> = [];
      const pending = new Map<string, string>();
      const slack = new SlackTransport(slackHost(runtime), {
        botToken: "xoxb",
        appToken: "xapp",
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          if (u.includes("upload-target")) return new Response("ok", { status: 200 });
          const method = u.split("/").pop()!;
          if (method === "files.getUploadURLExternal") {
            // Like Slack, read only form fields here: a JSON body is missing filename and length.
            if (!(init?.body instanceof URLSearchParams)) return new Response(JSON.stringify({ ok: false, error: "invalid_arguments" }), { status: 200 });
            const id = `F${pending.size + 1}`;
            pending.set(id, init.body.get("filename")!);
            return new Response(JSON.stringify({ ok: true, upload_url: `https://files.slack.test/upload-target/${id}`, file_id: id }), { status: 200 });
          }
          if (method === "files.info") return new Response(JSON.stringify({ ok: true, file: { shares: { public: { C1: [{ ts: "2.2" }] } } } }), { status: 200 });
          const body = JSON.parse(String(init?.body)) as { text?: string; initial_comment?: string; files?: Array<{ id: string }> };
          if (method === "chat.postMessage") shown.push({ text: body.text ?? "", files: [] });
          if (method === "files.completeUploadExternal") shown.push({ text: body.initial_comment ?? "", files: body.files!.map((f) => pending.get(f.id)!) });
          return new Response(JSON.stringify({ ok: true, ts: "1.1" }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const second = join(dirname(img), "table.png");
      writeFileSync(second, PNG_1X1);
      expect(await slack.post("C1", `report\nMEDIA:${img}\nMEDIA:${second}`)).toEqual(["2.2"]);
      expect(shown).toEqual([{ text: "report", files: ["shot.png", "table.png"] }]);

      // Text too long for one message posts first, then the files together in one more.
      shown.length = 0;
      const long = "word ".repeat(1000).trim();
      await slack.post("C1", `${long}\nMEDIA:${img}\nMEDIA:${second}`);
      expect(shown.at(-1)).toEqual({ text: "", files: ["shot.png", "table.png"] });
      expect(shown.slice(0, -1).map((m) => m.text).join(" ").replace(/\s+/g, " ")).toBe(long);
    } finally {
      await runtime.close();
    }
  });

  test("Discord replaces the streamed text with the reply and uploads the file", async () => {
    const { img, runtime } = await setup();
    const calls: Array<{ method: string; content?: string; hasFile: boolean }> = [];
    const discord = new DiscordTransport(discordHost(runtime), {
      token: "tok", myAccount: "1",
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const isForm = init?.body instanceof FormData;
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { content?: string }) : {};
        if (!String(url).endsWith("/typing")) calls.push({ method: init?.method ?? "GET", content: body.content, hasFile: isForm });
        return Response.json({ id: "m1" });
      }) as unknown as typeof fetch,
    });
    try {
      const sink = discord.resumeSink("101:owner:1");
      await sink.text?.("here");
      await sink.finished?.(await runtime.ensureChat("discord", "101:owner:1", { userId: "1" }), { text: `here it is\nMEDIA:${img}`, outcome: "success" });
      expect(calls).toEqual([
        { method: "POST", content: "here", hasFile: false },
        { method: "PATCH", content: "here it is", hasFile: false },
        { method: "POST", content: undefined, hasFile: true },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
