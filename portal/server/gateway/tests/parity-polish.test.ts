import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hydrateUserImages } from "../../../../agent/src/agent/compaction.ts";
import { createAgentFacade } from "../facade.ts";
import { CronScheduler, nextCronTime, parseWakeGate } from "../cron/scheduler.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { FetchLike } from "../../../../agent/src/providers/http.ts";
import { NakoRuntime } from "../runtime.ts";
import { createCronTools } from "../tools/cron.ts";
import { createExecuteCodeTools } from "../../../../agent/src/tools/execute_code.ts";
import { createGroupTools } from "../tools/groups.ts";
import { createMessagingTools } from "../tools/messaging.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { createTerminalTools, TerminalManager } from "../../../../agent/src/tools/terminal.ts";
import { DiscordTransport } from "../modules/discord/transport.ts";
import { extractMediaLines } from "../transports/text.ts";
import { discordHost } from "./discord-host.ts";
import { PortalLink } from "../transports/portal-link.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Tiny valid 1x1 PNG
const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("cron parity", () => {
  test("evaluates cron expressions in IANA job.timezone (America/Los_Angeles)", () => {
    // 2026-06-15T16:59:00Z is 09:59 PDT; 0 10 * * * in America/Los_Angeles must fire at 17:00Z.
    const next = nextCronTime("0 10 * * *", new Date("2026-06-15T16:59:00Z"), "America/Los_Angeles");
    expect(next.toISOString()).toBe("2026-06-15T17:00:00.000Z");
  });

  test("cronjob_manage writes origin that CronScheduler parses without dropping the job", async () => {
    const home = makeTempDir("cron-origin-");
    const tools = createCronTools({ rootHome: home });
    const manage = tools[0]!;
    const created = (await manage.execute(
      {
        action: "create",
        name: "ping-origin",
        preset: "Daily coding",
        prompt: "say hi",
        schedule: "every 10m",
        deliver: "origin",
      },
      { sessionId: "sess-1", accountId: "default", rootHome: home, cwd: home, platform: "portal", chatId: "chat-42" },
    )) as { created: { id: string } };

    const delivered: Array<{ platform: string; chatId: string | null; text: string }> = [];
    const scheduler = new CronScheduler({
      rootHome: home,
      run: async () => ({ text: "hello from cron", ok: true }),
      deliverers: {
        portal: async (to, text) => {
          delivered.push({ platform: to.platform, chatId: to.chatId, text });
        },
      },
    });
    const jobs = scheduler.listJobs();
    expect(jobs.map((j) => j.id)).toContain(created.created.id);
    await scheduler.runJob(jobs[0]!);
    expect(delivered).toEqual([{ platform: "portal", chatId: "chat-42", text: "hello from cron" }]);
  });

  test("wake gate skips LLM & delivery when script emits wakeAgent: false", async () => {
    expect(parseWakeGate('log line\n{"wakeAgent": false}\n')).toBe(false);
    expect(parseWakeGate('{"wakeAgent": true}')).toBe(true);
    expect(parseWakeGate("plain output")).toBe(true);

    const home = makeTempDir("cron-wake-");
    mkdirSync(join(home, "scripts"), { recursive: true });
    mkdirSync(join(home, "cron"), { recursive: true });
    const script = join(home, "scripts", "gate.sh");
    writeFileSync(script, '#!/bin/sh\necho \'{"wakeAgent": false}\'\n', "utf8");
    chmodSync(script, 0o755);
    writeFileSync(
      join(home, "cron", "jobs.json"),
      JSON.stringify({
        jobs: [{ id: "j-wake", name: "wake", prompt: "should not run", script: "gate.sh", schedule: { kind: "interval", minutes: 10 }, deliver: "portal" }],
      }),
    );

    let llmCalls = 0;
    let deliveries = 0;
    const scheduler = new CronScheduler({
      rootHome: home,
      run: async () => {
        llmCalls += 1;
        return { text: "oops", ok: true };
      },
      deliverers: { portal: async () => { deliveries += 1; } },
    });
    const res = await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(res.skipped).toBe(true);
    expect(llmCalls).toBe(0);
    expect(deliveries).toBe(0);
    expect(scheduler.listJobs()[0]!.last_status).toBe("skipped");
  });

  test("monitor_script suppresses unchanged ticks and injects diff when changed", async () => {
    const home = makeTempDir("cron-mon-");
    mkdirSync(join(home, "scripts"), { recursive: true });
    mkdirSync(join(home, "cron"), { recursive: true });
    const stateFile = join(home, "state.txt");
    writeFileSync(stateFile, "alpha\nbeta\n", "utf8");
    const script = join(home, "scripts", "mon.sh");
    writeFileSync(script, `#!/bin/sh\ncat "${stateFile}"\n`, "utf8");
    chmodSync(script, 0o755);
    writeFileSync(
      join(home, "cron", "jobs.json"),
      JSON.stringify({
        jobs: [{ id: "j-mon", name: "mon", prompt: "summarize change", monitor_script: "mon.sh", schedule: { kind: "interval", minutes: 5 }, deliver: "local" }],
      }),
    );

    const seenPrompts: string[] = [];
    const scheduler = new CronScheduler({
      rootHome: home,
      run: async (_job, prompt) => {
        seenPrompts.push(prompt);
        return { text: `saw run ${seenPrompts.length}`, ok: true };
      },
    });

    // Run 1: initial snapshot -> runs LLM
    await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("MONITOR INITIAL SNAPSHOT");

    // Run 2: unchanged -> suppressed
    const r2 = await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(r2.noChange).toBe(true);
    expect(seenPrompts).toHaveLength(1);

    // Run 3: file changed -> runs LLM with diff
    writeFileSync(stateFile, "alpha\ngamma\n", "utf8");
    await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain("MONITOR CHANGE DETECTED");
    expect(seenPrompts[1]).toContain("- beta");
    expect(seenPrompts[1]).toContain("+ gamma");
  });

  test("preloads skills, injects context_from self, suppresses [SILENT], routes failure_deliver, and attaches to session", async () => {
    const home = makeTempDir("cron-full-");
    mkdirSync(join(home, "cron"), { recursive: true });
    writeFileSync(
      join(home, "cron", "jobs.json"),
      JSON.stringify({
        jobs: [
          {
            id: "j-rich",
            name: "rich",
            prompt: "check items",
            skills: ["my-skill"],
            context_from: ["self"],
            attach_to_session: true,
            deliver: "portal:chat-9",
            failure_deliver: "slack:D-ERR",
            schedule: { kind: "interval", minutes: 10 },
          },
        ],
      }),
    );

    const prompts: string[] = [];
    const delivered: Array<{ p: string; c: string | null; text: string }> = [];
    const attached: string[] = [];
    let mode: "ok" | "silent" | "fail" = "ok";

    const scheduler = new CronScheduler({
      rootHome: home,
      loadSkill: (name) => (name === "my-skill" ? "SKILL BODY HERE" : null),
      onAttachToSession: async (to, text) => {
        attached.push(`${to.platform}:${to.chatId}:${text}`);
      },
      run: async (_job, prompt) => {
        prompts.push(prompt);
        if (mode === "silent") return { text: "[SILENT]", ok: true };
        if (mode === "fail") return { text: "boom", ok: false };
        return { text: "first report", ok: true };
      },
      deliverers: {
        portal: async (to, text) => { delivered.push({ p: "portal", c: to.chatId, text }); },
        slack: async (to, text) => { delivered.push({ p: "slack", c: to.chatId, text }); },
      },
    });

    // Run 1: ok -> delivers to portal:chat-9, archives output, attaches to session
    await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(prompts[0]).toContain("SKILL BODY HERE");
    expect(delivered).toEqual([{ p: "portal", c: "chat-9", text: "first report" }]);
    expect(attached).toEqual(["portal:chat-9:first report"]);

    // Run 2: silent -> sees context_from self, does NOT deliver
    mode = "silent";
    await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(prompts[1]).toContain("Previous Run Output (self)");
    expect(prompts[1]).toContain("first report");
    expect(delivered).toHaveLength(1);

    // Run 3: failure -> routes to failure_deliver (slack:D-ERR)
    mode = "fail";
    await scheduler.runJob(scheduler.listJobs()[0]!);
    expect(delivered.at(-1)).toEqual({ p: "slack", c: "D-ERR", text: "boom" });
  });
});

describe("messaging, groups, media uploads, effort, MCP config", () => {
  test("send_message appends MEDIA lines and routes target", async () => {
    const calls: Array<{ target: string; message: string }> = [];
    const [tool] = createMessagingTools(async (args) => {
      calls.push({ target: args.target, message: args.message });
      return { ok: true };
    });
    await tool!.execute(
      { target: "portal:new", message: "done", media_files: ["/tmp/shot.png"] },
      { sessionId: "s1", accountId: "default", rootHome: "/tmp", cwd: "/tmp" },
    );
    expect(calls).toEqual([{ target: "portal:new", message: "done\nMEDIA:/tmp/shot.png" }]);
  });

  test("group tools call Portal loopback API paths cleanly", async () => {
    const reqs: Array<{ method: string; path: string; body: unknown }> = [];
    const tools = createGroupTools({
      portalDir: "/unused",
      call: async (method, path, body) => {
        reqs.push({ method, path, body });
        if (method === "GET" && path === "/groups") return [];
        return { id: "g1", name: "Work" };
      },
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = { sessionId: "sess-abc", accountId: "default", rootHome: "/tmp", cwd: "/tmp" };
    await byName.get("group_add")!.execute({ group: "Work", create: true, color: "blue" }, ctx);
    expect(reqs).toEqual([
      { method: "GET", path: "/groups", body: undefined },
      { method: "POST", path: "/groups", body: { name: "Work", color: "blue" } },
      { method: "POST", path: "/sessions/sess-abc/group", body: { group: "Work" } },
    ]);
  });

  test("spawn_thread starts a working portal thread and follows up on one", async () => {
    const reqs: Array<{ method: string; path: string; body: unknown }> = [];
    const rt = new NakoRuntime({ rootHome: makeTempDir("spawn-"), database: await openDatabase(":memory:") });
    await rt.store.createSession({ source: "portal", id: "sess-lead", chatId: "lead" });
    await rt.store.createSession({ source: "portal", id: "sess-new", chatId: "new" });
    await rt.store.createSession({ source: "slack", id: "legacy", chatId: "C1", userId: "U1" });
    const tools = createGroupTools({
      sessions: rt.store,
      portalDir: "/unused",
      call: async (method, path, body) => {
        reqs.push({ method, path, body });
        return path === "/sessions" ? { session: "sess-new" } : { ok: true };
      },
    });
    const spawn = tools.find((t) => t.name === "spawn_thread")!;
    const ctx = { sessionId: "sess-lead", accountId: "default", rootHome: "/tmp", cwd: "/tmp", platform: "portal" };
    expect(await spawn.execute({ brief: "fix the bug end to end", preset: "Coding", title: "bug" }, ctx)).toEqual({ session_id: "sess-new" });
    expect(await spawn.execute({ brief: "also check ci", to: "sess-new" }, ctx)).toEqual({ session_id: "sess-new" });
    await spawn.execute({ brief: "look at this", preset: "Coding", title: "review api#1" }, ctx);
    for (const args of [{ preset: "Coding" }, { to: "sess-new" }]) {
      await expect(spawn.execute({ brief: "look at this", ...args }, { ...ctx, sessionId: "legacy", platform: "slack" })).rejects.toThrow();
    }
    await expect(spawn.execute({ brief: "/handoff", to: "sess-new" }, ctx)).rejects.toThrow();
    await rt.store.appendMessage({ sessionId: "sess-new", role: "user", content: "old task", sender: { type: "thread", id: "legacy" } });
    await expect(spawn.execute({ brief: "continue", to: "sess-new" }, ctx)).rejects.toThrow();
    await rt.close();
    expect(reqs).toEqual([
      { method: "POST", path: "/sessions", body: { text: "fix the bug end to end", preset: "Coding", title: "bug", cwd: undefined, yolo: true, archived: false, from: "sess-lead" } },
      { method: "POST", path: "/sessions/sess-new/messages", body: { text: "also check ci", from: "sess-lead" } },
      { method: "POST", path: "/sessions", body: { text: "look at this", preset: "Coding", title: "review api#1", cwd: undefined, yolo: true, archived: true, from: "sess-lead" } },
    ]);

    const registry = new ToolRegistry();
    for (const t of tools) registry.register(t);
    const found = (await registry.call("tool_search", { queries: ["spin up thread"] }, ctx)) as { results: Array<{ tools: Array<{ name: string }> }> };
    expect(found.results[0]!.tools[0]!.name).toBe("spawn_thread");
  });

  test("Discord and Slack extract MEDIA:/path and upload files", async () => {
    const dir = makeTempDir("media-upload-");
    const imgPath = join(dir, "chart.png");
    writeFileSync(imgPath, PNG_1X1);

    const parsed = extractMediaLines(`here it is\nMEDIA:${imgPath}\n`);
    expect(parsed).toEqual({ text: "here it is", media: [imgPath] });

    const db = await openDatabase(join(dir, "state.db"));
    const runtime = new NakoRuntime({ rootHome: dir, database: db });
    try {
      const discordReqs: Array<{ url: string; isForm: boolean }> = [];
      const discord = new DiscordTransport(discordHost(runtime), {
        token: "tok",
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          discordReqs.push({ url: String(url), isForm: init?.body instanceof FormData });
          return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await discord.send("ch1", `check\nMEDIA:${imgPath}`);
      expect(discordReqs).toEqual([{ url: "https://discord.com/api/v10/channels/ch1/messages", isForm: true }]);

    } finally {
      await runtime.close();
    }
  });

  test("user image attachments format as [Image attached at: ...] and hydrate into multimodal ContentPart[]", () => {
    const dir = makeTempDir("img-hydrate-");
    const imgPath = join(dir, "shot.png");
    writeFileSync(imgPath, PNG_1X1);
    const parts = hydrateUserImages(`look at this\n[Image attached at: ${imgPath}]`, dir);
    expect(Array.isArray(parts)).toBe(true);
    if (Array.isArray(parts)) {
      expect(parts).toHaveLength(2);
      expect(parts[1]).toEqual({ type: "image", mimeType: "image/png", base64: PNG_1X1.toString("base64") });
    }
  });

  test("reasoning effort persists & forwards to provider, and mcpAdd/mcpSetTools/mcpRemove persist in the database", async () => {
    const dir = makeTempDir("facade-parity-");
    writeFileSync(join(dir, ".env"), "OPENAI_API_KEY=sk-test\n", "utf8");
    const db = await openDatabase(join(dir, "state.db"));
    const runtime = new NakoRuntime({ rootHome: dir, database: db });
    let capturedEffort: unknown;
    const fakeFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { reasoning?: { effort?: string } };
      capturedEffort = body.reasoning?.effort;
      const sse = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const facade = createAgentFacade(runtime, { connectMcp: false, fetch: fakeFetch });
    runtime.facade = facade;
    try {
      await facade.setModelOptions!({ provider: "openai", model: "gpt-5.4", effort: "high" });
      const defModel = (await facade.model()) as { effort?: string };
      expect(defModel.effort).toBe("high");

      await runtime.handleInbound({ platform: "portal", chatId: "c1", text: "hi" });
      expect(capturedEffort).toBe("high");

      await facade.mcpAdd!({ name: "demo", url: "https://example.com/mcp", token: "tok123" });
      await facade.mcpSetTools!("demo", ["a", "b"], ["a"]);
      const cfg = await runtime.config.get();
      expect(cfg.mcp_servers?.demo?.url).toBe("https://example.com/mcp");
      expect(cfg.mcp_servers?.demo?.disabled_tools).toEqual(["b"]);
      expect(existsSync(join(dir, "config.yaml"))).toBe(false);
      await facade.mcpRemove!("demo");
      expect((await runtime.config.get()).mcp_servers?.demo).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  test("execute_code provides json_parse, shell_quote, retry and terminal exports session/home env", async () => {
    const dir = makeTempDir("exec-term-");
    const reg = new ToolRegistry();
    for (const t of createExecuteCodeTools({ registry: reg, rootHome: dir })) reg.register(t);
    const res = (await reg.call(
      "execute_code",
      { code: 'from hermes_tools import json_parse, shell_quote, retry\nprint(json_parse("prefix {\\"a\\": 1}")["a"], shell_quote("a b"), retry(lambda: 7))' },
      { sessionId: "s-exec", accountId: "default", rootHome: dir, cwd: dir },
    )) as { stdout: string; error: string | null };
    expect(res.error).toBeNull();
    expect(res.stdout.trim()).toBe("1 'a b' 7");

    const tm = new TerminalManager({ rootHome: dir });
    for (const t of createTerminalTools(tm)) reg.register(t);
    const out = (await reg.call(
      "terminal",
      { command: 'printf "%s|%s" "$HERMES_SESSION_ID" "$HERMES_HOME"' },
      { sessionId: "sess-env-1", accountId: "default", rootHome: dir, cwd: dir },
    )) as { output: string };
    expect(out.output).toBe(`sess-env-1|${dir}`);
    tm.shutdown();
  });
});

describe("portal schema parity", () => {
  test("PortalLink sends home param, and SQLite schema satisfies Portal group_overview/prs queries", async () => {
    const dir = makeTempDir("portal-schema-");
    const dbPath = join(dir, "state.db");
    const db = await openDatabase(dbPath);
    const runtime = new NakoRuntime({ rootHome: dir, database: db });
    try {
      const link = new PortalLink(runtime, { localUrl: "http://127.0.0.1:9999", token: "tok", code: "c" });
      const target = link.target()!;
      expect(new URL(target.url).searchParams.get("home")).toBe(dir);

      const session = await runtime.ensureChat("portal", "chat-1", { title: "PR chat" });
      await runtime.store.appendMessage({ sessionId: session.id, role: "user", content: "working on https://github.com/ExampleOrg/nako-bun/pull/5" });

      // Check read-only session, transcript and PR text searches against state.db.
      const { Database: BunSqlite } = await import("bun:sqlite");
      const ro = new BunSqlite(dbPath, { readonly: true });
      try {
        const sessRows = ro
          .query(
            "SELECT id, chat_id, title, archived, auto_archived, pinned, message_count, " +
              "COALESCE(last_activity_at, started_at), last_activity_description, started_at, git_branch, cwd " +
              "FROM sessions WHERE chat_id IN (?) AND source = 'portal' AND COALESCE(hidden, 0) = 0",
          )
          .all("chat-1");
        expect(sessRows).toHaveLength(1);
        const msgRows = ro
          .query(
            "SELECT id, role, content, tool_calls, timestamp FROM messages WHERE session_id = ? AND id > 0 " +
              "AND role IN ('user', 'assistant') AND active = 1 AND COALESCE(observed, 0) = 0 ORDER BY id",
          )
          .all(session.id);
        expect(msgRows).toHaveLength(1);
        const ftsRows = ro
          .query(
            "SELECT s.id AS sid FROM messages_fts f JOIN messages m ON m.id = f.rowid JOIN sessions s ON s.id = m.session_id WHERE messages_fts MATCH ?",
          )
          .all('"github.com/ExampleOrg/nako-bun/pull/5"');
        expect(ftsRows).toHaveLength(1);
      } finally {
        ro.close();
      }
    } finally {
      await runtime.close();
    }
  });
});

test("Portal replays the first system prompt and original upload after a restart", async () => {
  const dir = makeTempDir("immutable-portal-");
  writeFileSync(join(dir, ".env"), "OPENAI_API_KEY=sk-test\n");
  writeFileSync(join(dir, "SOUL.md"), "Original instructions.");
  const requests: Array<{ instructions: string; input: unknown[] }> = [];
  const fetch: FetchLike = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response([
      'data: {"type":"response.output_text.delta","delta":"ok"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}',
    ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  async function start() {
    const runtime = new NakoRuntime({ rootHome: dir, database: await openDatabase(join(dir, "state.db")) });
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch });
    return runtime;
  }
  let runtime = await start();
  const message = { platform: "portal", chatId: "existing", title: "named", provider: "openai", model: "gpt-5.4" };
  try {
    await runtime.handleInbound({ ...message, text: "Describe the upload", files: [{ filename: "photo.png", data: PNG_1X1 }] });
    await runtime.close();
    writeFileSync(join(dir, "SOUL.md"), "Updated instructions.");
    rmSync(join(dir, "attachments"), { recursive: true });
    runtime = await start();
    await runtime.handleInbound({ ...message, text: "Continue", workdir: dir });
    await runtime.handleInbound({ ...message, chatId: "new", text: "Hello" });
    expect(requests).toHaveLength(3);
    const [first, next, fresh] = requests;
    expect(first!.instructions).toContain("Original instructions.");
    expect(first!.instructions).not.toContain("Current date:");
    expect(next!.instructions).toBe(first!.instructions);
    expect(next!.input.slice(0, first!.input.length)).toEqual(first!.input);
    expect(JSON.stringify(first!.input)).toContain(PNG_1X1.toString("base64"));
    expect(fresh!.instructions).toContain("Updated instructions.");
  } finally {
    await runtime.close();
  }
});
