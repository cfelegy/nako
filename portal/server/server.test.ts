import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequestError } from "./errors.ts";
import { Hub } from "./hub/hub.ts";
import { portal, portalOrigin } from "./reply.ts";
import { messageRoutes } from "./routes/messages.ts";
import { miscRoutes } from "./routes/misc.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { fileRoutes, ShownFiles } from "./routes/sessions.ts";
import { openDatabase } from "../../agent/src/db/database.ts";
import { SessionStore } from "../../agent/src/db/sessions.ts";
import { stateForDatabase } from "../../agent/src/state.ts";
import { Store } from "./store/store.ts";
import { Voice } from "./voice/voice.ts";
import { mediaPaths } from "../../agent/src/transcript/media.ts";
import { openedMessages, preview, splitSignOff } from "../../agent/src/transcript/transcript.ts";

test("transcript projections strip signoff, quiet replies, and fenced code media examples", () => {
  expect(splitSignOff("All done.\n\n<signoff>shipped it</signoff>")).toEqual(["All done.", "shipped it"]);
  expect(mediaPaths("Here:\nMEDIA:/tmp/out.png\n```\nMEDIA:/tmp/example.png\n```")).toEqual(["/tmp/out.png"]);
  expect(preview("## Heading\nMEDIA:/tmp/a.png\n**bold** [link](https://x.test)\n<signoff>ok</signoff>")).toBe("Heading bold link");

  const opened = openedMessages([
    { role: "user", text: "notice", display_kind: "hidden" },
    { role: "assistant", text: "NO_REPLY" },
    { role: "user", text: "hello" },
    { role: "assistant", text: "hi!\n<signoff>wave</signoff>" },
  ]) as Array<Record<string, unknown>>;
  expect(opened).toHaveLength(2);
  expect(opened[1]?.text).toBe("hi!");
  expect(opened[1]?.ended).toBe(true);
});

test("portal origin guard, message uploads, and secret redaction on write failures work end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-portal-routes-"));
  const store = new Store(join(dir, "portal.db"));
  const origin = portalOrigin("https://portal.example.test");
  try {
    const passkey = new Uint8Array([1, 2, 3]);
    store.addCredential(passkey, new Uint8Array([4, 5]), 0, "dev");
    const token = store.startLogin(passkey);

    const sent: unknown[] = [];
    const hub = new Hub(async (method, ...args) => {
      if (method === "secrets") return [];
      if (method === "set_secret") throw new BadRequestError(`bad value ${String(args[1])}`);
      if (method === "new_thread") return "sess-1";
      if (method === "chat_of") return "chat-1";
      if (method === "inbound") {
        sent.push(args);
        return { delivery: "started", id: "m1" };
      }
      return null;
    });

    const app = portal(origin, {
      ...secretsRoutes(store, origin, hub),
      ...messageRoutes(store, origin, hub),
    });

    // Cross-origin POST is rejected before hitting handlers.
    const badOrigin = await app(new Request("http://127.0.0.1/api/secrets/FOO", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: "https://evil.example.test", Cookie: `__Host-portal=${token}` },
      body: JSON.stringify({ value: "top-secret-value" }),
    }));
    expect(badOrigin.status).toBe(403);

    // Rejected secret value is redacted in the 400 error body.
    const redacted = await app(new Request("http://127.0.0.1/api/secrets/FOO", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: origin.origin, Cookie: `__Host-portal=${token}` },
      body: JSON.stringify({ value: "top-secret-value" }),
    }));
    expect(redacted.status).toBe(400);
    const errBody = await redacted.json() as { error: string };
    expect(errBody.error).not.toContain("top-secret-value");
    expect(errBody.error).toContain("[redacted]");

    // Multipart message upload reaches Hub.create with file bytes intact.
    const form = new FormData();
    form.set("text", "check this");
    form.append("file", new File([new Uint8Array([7, 8, 9])], "pic.png", { type: "image/png" }));
    const created = await app(new Request("http://127.0.0.1/api/sessions", {
      method: "POST",
      headers: { Host: "portal.example.test", Origin: origin.origin, Cookie: `__Host-portal=${token}` },
      body: form,
    }));
    expect(created.status).toBe(200);
    expect(sent).toHaveLength(1);
    const [, body, files] = sent[0] as [string, string, Array<{ filename: string; data: Uint8Array }>];
    expect(body).toBe("check this");
    expect(files[0]?.filename).toBe("pic.png");
    expect([...files[0]!.data]).toEqual([7, 8, 9]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model reads follow the agent catalog and only signed-in refreshes fetch new choices and speed options", async () => {
  const dir = mkdtempSync(join(tmpdir(), "portal-models-"));
  const store = new Store(join(dir, "portal.db"));
  const origin = portalOrigin("https://portal.example.test");
  try {
    const key = new Uint8Array([1]);
    store.addCredential(key, new Uint8Array([2]), 0, "dev");
    const cookie = `__Host-portal=${store.startLogin(key)}`;
    let models = ["base"];
    let speeds = ["normal"];
    const hub = new Hub(async (method, forceRefresh) => {
      if (method === "model") return { provider: "test", model: "base", speed: "", efforts: [], speeds, contextWindow: 200_000, cacheRates6h: [] };
      if (method === "models") {
        if (forceRefresh === true) {
          await Promise.resolve();
          models = ["base", "manual"];
          speeds = ["normal", "fast"];
        }
        const catalog = models.map((id) => ({ id, name: id, contextWindow: 200_000, efforts: [], speeds }));
        return [{ provider: "test", label: "Test", models, catalog }];
      }
    });
    const app = portal(origin, miscRoutes(store, origin, hub, {
      machineLoad: null, voice: new Voice(store, dir), setThreadMeta: () => new Response(),
    }));
    const request = (method: string, path: string, token = cookie) => app(new Request(`${origin.origin}${path}`, {
      method, headers: { Host: "portal.example.test", Origin: origin.origin, Cookie: token },
    }));
    const read = async () => (await request("GET", "/api/model")).json();
    expect(await read()).toMatchObject({ providers: [{ models: ["base"] }] });
    models = ["base", "scheduled"];
    expect((await request("POST", "/api/model/refresh", "")).status).toBe(401);
    expect(await read()).toMatchObject({ providers: [{ models: ["base", "scheduled"] }] });
    const refreshed = await request("POST", "/api/model/refresh");
    expect(await refreshed.json()).toMatchObject({
      model: "base", speeds: ["normal", "fast"], providers: [{ models: ["base", "manual"] }],
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chat files serve shown uploads from the original chat but not other histories, examples, unlisted files or symlinks", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-files-"));
  const store = new Store(join(root, "portal.db"));
  const db = await openDatabase(":memory:");
  try {
    const sessions = new SessionStore(db);
    await sessions.createSession({ id: "imported", source: "portal" });
    await db.db.updateTable("sessions").set({ profile_name: "other" }).where("id", "=", "imported").execute();
    const state = stateForDatabase(db);
    const dir = join(root, "attachments");
    const other = join(root, "profiles", "other", "attachments");
    mkdirSync(dir);
    mkdirSync(other, { recursive: true });
    const upload = join(dir, "1234abcd-trip notes.txt");
    const example = join(dir, "aaaaaaaa-example.txt");
    const unlisted = join(dir, "bbbbbbbb-unlisted.txt");
    const link = join(dir, "cccccccc-link.txt");
    const outside = join(other, "dddddddd-notes.txt");
    const traversal = `${dir}/../profiles/other/attachments/dddddddd-notes.txt`;
    const raw = join(dir, "notes.txt");
    writeFileSync(upload, "trail notes");
    for (const path of [outside, example, unlisted, raw]) writeFileSync(path, "private");
    symlinkSync(outside, link);
    const text = ["```", `[attached: ${example}]`, "```", ...[upload, outside, traversal, link, raw].map((p) => `[attached: ${p}]`)].join("\n");
    const archive = join(root, "report.zip");
    writeFileSync(archive, "report");
    const size = 26 * 1024 * 1024;
    truncateSync(archive, size);
    const page = join(root, "story.html");
    writeFileSync(page, "<canvas></canvas>");
    const messages = [{ role: "user", text }, { role: "assistant", text: `MEDIA:${archive}\nMEDIA:${page}` }];
    const hub = { connected: true, openPage: async () => ({ messages }) };
    const origin = portalOrigin("https://portal.example.test");
    const app = portal(origin, fileRoutes(store, origin, hub, new ShownFiles(() => 100, () => dir, id => state.sessions.legacyUploads(id, root))));
    const key = new Uint8Array([1]);
    store.addCredential(key, new Uint8Array([2]), 0, "dev");
    const headers = { Host: "portal.example.test", Cookie: `__Host-portal=${store.startLogin(key)}` };
    const get = (path: string, query = "", session = "chat") => app(new Request(`${origin.origin}/api/file?session=${session}&path=${encodeURIComponent(path)}${query}`, { headers }));
    const thumbnail = await get(page, "&thumbnail=1");
    expect(thumbnail.headers.get("Content-Type")).toContain("text/html");
    expect(thumbnail.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts;");
    expect(thumbnail.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(await thumbnail.text()).toBe("<canvas></canvas>");
    expect((await get(archive)).status).toBe(404);
    expect((await get(unlisted, "&download=1")).status).toBe(404);
    const download = await get(archive, "&download=1");
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toContain('attachment; filename="report.zip"');
    const bytes = await download.bytes();
    expect(bytes.length).toBe(size);
    expect(new TextDecoder().decode(bytes.subarray(0, 6))).toBe("report");
    const response = await get(upload);
    expect(await response.text()).toBe("trail notes");
    expect(await (await get(outside, "", "imported")).text()).toBe("private");
    for (const path of [outside, traversal, link, example, unlisted, raw]) expect((await get(path)).status).toBe(404);
  } finally {
    await db.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
