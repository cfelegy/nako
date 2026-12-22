import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as runCli } from "../../../../agent/bin/nako-bun.ts";
import { createAgentFacade } from "../facade.ts";
import { resolveDatabaseTarget } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import type { FetchLike } from "../../../../agent/src/providers/http.ts";
import { NakoRuntime } from "../runtime.ts";
import { slackPolicy } from "./slack-host.ts";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "nako-config-db-"));
}

async function captureCli(home: string, argv: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const prevHome = process.env.NAKO_BUN_HOME;
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  process.env.NAKO_BUN_HOME = home;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  try {
    const code = await runCli(argv);
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (prevHome === undefined) delete process.env.NAKO_BUN_HOME;
    else process.env.NAKO_BUN_HOME = prevHome;
  }
}

test("ignores config.yaml on disk and applies live DB edits on the next turn without a restart", async () => {
  const root = makeTempHome();
  writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-test\n", "utf8");
  writeFileSync(
    join(root, "config.yaml"),
    [
      "model: { provider: openai, default: gpt-5.4 }",
      "slack:",
      "  channel_prompts: { D1: YAML-RULES }",
    ].join("\n"),
    "utf8",
  );
  const seen: Array<{ model: string; instructions: string }> = [];
  const fakeFetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; instructions: string };
    seen.push({ model: body.model, instructions: body.instructions });
    return new Response(
      [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}`,
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}',
      ].join("\n\n") + "\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(join(root, "state.db")) });
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, fetch: fakeFetch, modules: slackPolicy(runtime) });
  try {
    // config.yaml is ignored.
    await runtime.access.add("slack-admins", ["U1"]);
    const slack = { enabled: true, settings: { my_account: "U1" } };
    await runtime.config.set({ modules: { slack } });
    const dm = { platform: "slack", chatId: "D1:owner:U1", chatType: "dm", userId: "U1" };
    await runtime.handleInbound({ ...dm, text: "first" });
    expect(seen[0]!.instructions).not.toContain("YAML-RULES");

    // A new Slack thread picks up the changed model and channel rules without a restart.
    await runtime.config.set({
      model: { provider: "openai", default: "gpt-5.4-mini" },
      modules: { slack },
      slack: { channel_prompts: { D1: "DB-RULES" } },
    });
    await runtime.handleInbound({ ...dm, chatId: "D1:1:owner:U1", text: "second" });
    expect(seen[1]!.model).toBe("gpt-5.4-mini");
    expect(seen[1]!.instructions).toContain("DB-RULES");
    expect(seen[1]!.instructions).not.toContain("YAML-RULES");
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("config CLI reads and edits settings in the database without touching config.yaml", async () => {
  const root = makeTempHome();
  try {
    const initial = await captureCli(root, ["config", "show"]);
    expect(initial.code).toBe(0);
    expect(JSON.parse(initial.stdout)).toEqual({});

    const setRes = await captureCli(root, ["config", "set", "agent.max_turns", "350"]);
    expect(setRes.code).toBe(0);
    expect((await captureCli(root, ["config", "get", "agent.max_turns"])).stdout.trim()).toBe("350");
    expect(existsSync(join(root, "config.yaml"))).toBe(false);

    const unsetRes = await captureCli(root, ["config", "unset", "agent.max_turns"]);
    expect(JSON.parse(unsetRes.stdout).removed).toBe(true);
    expect((await captureCli(root, ["config", "get", "agent.max_turns"])).code).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveDatabaseTarget prefers NAKO_DATABASE_URL env over .env, then a 0.3.12 config.yaml until a newer release used state.db", async () => {
  const root = makeTempHome();
  try {
    writeFileSync(join(root, "config.yaml"), "database: [unclosed\n", "utf8");
    expect(() => resolveDatabaseTarget(root, {})).toThrow();
    writeFileSync(join(root, "config.yaml"), "database:\n  url: postgres://from-yaml/db\n", "utf8");
    expect(resolveDatabaseTarget(root, {})).toBe("postgres://from-yaml/db");
    await (await openDatabase(join(root, "state.db"))).close();
    expect(resolveDatabaseTarget(root, {})).toBe(join(root, "state.db"));
    writeFileSync(join(root, ".env"), "NAKO_DATABASE_URL=postgres://from-dotenv/db\n", "utf8");
    expect(resolveDatabaseTarget(root, {})).toBe("postgres://from-dotenv/db");
    expect(resolveDatabaseTarget(root, { NAKO_DATABASE_URL: "postgres://from-env/db" })).toBe("postgres://from-env/db");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
