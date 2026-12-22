import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPortal } from "../app.ts";
import { Store } from "../store/store.ts";

const FAKE_HEX_SCRIPT = `
let busy = false;
const installed = new Set(["parakeet_unified_en"]);
const token = "hex_test_token";
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== "Bearer " + token) {
      return Response.json({ code: "unauthorized" }, { status: 401 });
    }
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/models") {
      return Response.json([
        {
          id: "parakeet_unified_en",
          name: "Parakeet Unified English",
          installed: installed.has("parakeet_unified_en"),
          verified: installed.has("parakeet_unified_en"),
          downloadBytes: 700_000_000,
          languages: ["en"],
          supportsLanguageDetection: false,
        },
        {
          id: "parakeet_v3",
          name: "Parakeet v3",
          installed: installed.has("parakeet_v3"),
          verified: installed.has("parakeet_v3"),
          downloadBytes: 740_000_000,
          languages: ["en", "es", "auto"],
          supportsLanguageDetection: true,
        },
      ]);
    }
    const prep = url.pathname.match(/^\\/models\\/([^/]+)\\/prepare$/);
    if (req.method === "POST" && prep) {
      const id = decodeURIComponent(prep[1]);
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode('data: {"type":"downloading","downloadedBytes":50,"totalBytes":100}\\n\\n'));
          await Bun.sleep(15);
          controller.enqueue(enc.encode('data: {"type":"loading"}\\n\\n'));
          installed.add(id);
          controller.enqueue(enc.encode('data: {"type":"ok"}\\n\\n'));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (req.method === "POST" && url.pathname === "/transcriptions") {
      if (req.headers.get("content-type") !== "audio/wav") {
        return Response.json({ code: "unsupported-audio" }, { status: 415 });
      }
      const model = url.searchParams.get("model");
      const language = url.searchParams.get("language");
      if (!installed.has(model)) {
        return Response.json({ code: "model-not-installed" }, { status: 404 });
      }
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (busy) return Response.json({ code: "queue-full" }, { status: 429 });
      busy = true;
      await Bun.sleep(25);
      busy = false;
      return Response.json({
        transcript: "heard " + model + "/" + language + " (" + bytes.byteLength + "B)",
        durationMs: 1200,
      });
    }
    return Response.json({ code: "not-found" }, { status: 404 });
  },
});
console.log(JSON.stringify({ type: "ready", url: "http://127.0.0.1:" + server.port, token, apiVersion: "2", pid: process.pid }));
process.stdin.resume();
process.stdin.on("end", () => {
  server.stop(true);
  process.exit(0);
});
`;

function makeWav(samples = 160): Uint8Array {
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

const ORIGIN = "http://127.0.0.1:8798";
const dirs: string[] = [];

function setup(withFakeHex: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "portal-dictation-"));
  dirs.push(dir);
  const store = new Store(join(dir, "portal.db"));
  store.addCredential(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), 0, "test");
  const token = store.startLogin(new Uint8Array([1, 2, 3]));
  let hexCommand: string[] = [];
  if (withFakeHex) {
    const scriptPath = join(dir, "fake-hex.ts");
    writeFileSync(scriptPath, FAKE_HEX_SCRIPT);
    hexCommand = [process.execPath, scriptPath];
  }
  const app = createPortal(
    { data: dir, origin: ORIGIN, contact: "mailto:test@example.test", home: dir, webRoot: dir, hexCommand },
    store,
  );
  const as = (login: string) => (method: string, path: string, body?: BodyInit, contentType?: string) =>
    app.handler(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          Cookie: `portal=${login}`,
          Origin: ORIGIN,
          ...(contentType ? { "Content-Type": contentType } : {}),
        },
        body,
      }),
    );
  return { dir, store, app, req: as(token), as };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Hex dictation routes", () => {
  test("saves settings, prepares a new model, and transcribes WAV through embedded Hex", async () => {
    const { dir, store, app, req } = setup(true);
    try {
      const initial = await (await req("GET", "/api/dictation?models=1")).json();
      expect(initial.available).toBe(true);
      expect(initial.enabled).toBe(false);
      expect(initial.models).toHaveLength(2);

      // Refuses transcription while disabled.
      const refused = await req("POST", "/api/dictation/transcribe", Buffer.from(makeWav()), "audio/wav");
      expect(refused.status).toBe(400);

      // Enable and switch to the uninstalled multilingual model so prepare downloads it.
      const updated = await (await req(
        "POST",
        "/api/dictation",
        JSON.stringify({ enabled: true, model: "parakeet_v3", language: "auto" }),
        "application/json",
      )).json();
      expect(updated.enabled).toBe(true);
      expect(updated.model).toBe("parakeet_v3");
      expect(updated.language).toBe("auto");

      // Wait until background preparation reaches ready.
      let state = updated;
      for (let i = 0; i < 40 && state.status !== "ready"; i++) {
        await Bun.sleep(20);
        state = await (await req("GET", "/api/dictation?models=1")).json();
      }
      expect(state.status).toBe("ready");

      // Transcribe WAV with the saved model and language.
      const wav = makeWav(320);
      const transcribed = await req("POST", "/api/dictation/transcribe", Buffer.from(wav), "audio/wav");
      expect(transcribed.status).toBe(200);
      expect(await transcribed.json()).toEqual({
        transcript: `heard parakeet_v3/auto (${wav.byteLength}B)`,
        durationMs: 1200,
      });

      // Rejects non-WAV content types and invalid WAV bytes.
      const badType = await req("POST", "/api/dictation/transcribe", "nope", "text/plain");
      expect(badType.status).toBe(400);
      const badBytes = await req("POST", "/api/dictation/transcribe", Buffer.from("not-a-wav-file"), "audio/wav");
      expect(badBytes.status).toBe(400);

      // Persists settings across server restarts on the same store.
      await app.dictation.close();
      const reloaded = createPortal(
        { data: dir, origin: ORIGIN, contact: "mailto:test@example.test", home: dir, webRoot: dir, hexCommand: [process.execPath, join(dir, "fake-hex.ts")] },
        store,
      );
      try {
        expect(reloaded.dictation.settings()).toEqual({ enabled: true, model: "parakeet_v3", language: "auto" });
      } finally {
        await reloaded.dictation.close();
      }
    } finally {
      await app.dictation.close();
      app.close();
      store.close();
    }
  });

  test("members, the owner and local calls get separate transcripts when they finish together, but only the owner controls dictation", async () => {
    const { dir, store, app, req, as } = setup(true);
    const token = crypto.randomUUID();
    writeFileSync(join(dir, "local-token"), token);
    const local = app.serveLocal(0);
    try {
      const { accountId } = store.invite("Alex", "user");
      const key = Buffer.from("member");
      store.addCredential(key, key, 0, "Alex", accountId);
      await (await app.stateDb.sessions()).setKv(`portal:role:${accountId}`, "user");
      const member = as(store.startLogin(key));
      const wav = Buffer.from(makeWav());
      const dictate = () => member("POST", "/api/dictation/transcribe", wav, "audio/wav");
      await req("POST", "/api/dictation", JSON.stringify({ enabled: true, model: "parakeet_unified_en" }), "application/json");
      const state = await member("GET", "/api/dictation?models=1");
      expect(state.status).toBe(200);
      const settings = await state.json();
      expect(settings.enabled).toBe(true);
      expect(settings.models).toBeUndefined();
      const update = await member("POST", "/api/dictation", JSON.stringify({ enabled: false }), "application/json");
      expect(update.status).toBe(403);

      const ownerWav = Buffer.from(makeWav(320));
      const callWav = Buffer.from(makeWav(640));
      const call = (key: string) => fetch(new URL("/dictation/transcribe", local.url), {
        method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ wav: callWav.toString("base64") }),
      });
      expect((await call("invalid")).status).toBe(401);
      const [mine, theirs, speech] = await Promise.all([
        req("POST", "/api/dictation/transcribe", ownerWav, "audio/wav"),
        dictate(),
        call(token),
      ]);
      expect(await speech.json()).toMatchObject({ transcript: `heard parakeet_unified_en/en (${callWav.length}B)` });
      expect(await mine.json()).toMatchObject({ transcript: `heard parakeet_unified_en/en (${ownerWav.length}B)` });
      expect(await theirs.json()).toMatchObject({ transcript: `heard parakeet_unified_en/en (${wav.length}B)` });

      await req("POST", "/api/dictation", JSON.stringify({ enabled: false }), "application/json");
      expect((await dictate()).status).toBe(400);
    } finally {
      local.stop(true);
      await app.dictation.close();
      app.close();
      store.close();
    }
  });

  test("reports unavailable and refuses updates or audio when Hex is missing", async () => {
    const { store, app, req } = setup(false);
    try {
      const state = await (await req("GET", "/api/dictation?models=1")).json();
      expect(state.available).toBe(false);
      expect(state.enabled).toBe(false);
      expect(state.models).toBeUndefined();

      const update = await req("POST", "/api/dictation", JSON.stringify({ enabled: true }), "application/json");
      expect(update.status).toBe(400);

      const transcribe = await req("POST", "/api/dictation/transcribe", Buffer.from(makeWav()), "audio/wav");
      expect(transcribe.status).toBe(400);
    } finally {
      await app.dictation.close();
      app.close();
      store.close();
    }
  });
});

// The portal listens on a port and the one after it.
function freePortPair(): number {
  const listen = (port: number) => Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
  for (;;) {
    const first = listen(0);
    try {
      void listen(first.port! + 1).stop(true);
      return first.port!;
    } catch {
      // The next port is taken; try another pair.
    } finally {
      void first.stop(true);
    }
  }
}

// systemd signals every process in the unit, and serve.ts passes its signal on, so the server gets two.
test.each([
  ["is slow to exit", "process.stdin.on('end', () => setTimeout(() => process.exit(0), 300));"],
  ["never exits", "setInterval(() => {}, 1000);"],
])("stopping the portal leaves no Hex behind when it %s", async (_, onStop) => {
  const dir = mkdtempSync(join(tmpdir(), "portal-stop-"));
  dirs.push(dir);
  const port = freePortPair();
  const origin = `http://127.0.0.1:${port}`;

  const store = new Store(join(dir, "portal.db"));
  store.addCredential(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), 0, "test");
  const token = store.startLogin(new Uint8Array([1, 2, 3]));
  store.close();
  writeFileSync(join(dir, "local-token"), "test");
  const pidFile = join(dir, "hex.pid");
  const hex = join(dir, "fake-hex.ts");
  writeFileSync(hex, `
    process.on("SIGTERM", () => {});
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json([]) });
    await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
    console.log(JSON.stringify({ type: "ready", url: "http://127.0.0.1:" + server.port, token: "t" }));
    process.stdin.resume();
    ${onStop}
  `);
  const config = join(dir, "server.json");
  writeFileSync(config, JSON.stringify({ data: dir, home: dir, web_root: dir, origin, port, hex_command: [process.execPath, hex] }));

  const portal = Bun.spawn([process.execPath, join(import.meta.dir, "../serve.ts"), config], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  const hexRuns = () => {
    try {
      return process.kill(Number(readFileSync(pidFile, "utf8")), 0);
    } catch {
      return false;
    }
  };
  try {
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
      await fetch(`${origin}/api/dictation?models=1`, { headers: { Cookie: `portal=${token}` } }).catch(() => Bun.sleep(100));
    }
    expect(hexRuns()).toBe(true);

    const stopped = Date.now();
    process.kill(-portal.pid, "SIGTERM");
    await portal.exited;
    expect(hexRuns()).toBe(false);
    expect(Date.now() - stopped).toBeLessThan(2_500);
  } finally {
    try { process.kill(-portal.pid, "SIGKILL"); } catch {}
  }
}, 30_000);
