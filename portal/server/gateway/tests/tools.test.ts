import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { hydrateUserImages } from "../../../../agent/src/agent/compaction.ts";
import { fitAnthropicImages } from "../../../../agent/src/providers/anthropic.ts";
import type { ToolContext } from "../../../../agent/src/providers/types.ts";
import { SkillsStore } from "../../../../agent/src/skills/store.ts";
import { nextCronRun } from "../tools/cron.ts";
import { createBuiltinTools, defineTool, ToolRegistry } from "../tools/index.ts";
import { which } from "../../../../agent/src/tools/shared.ts";
import type { ProcessExit } from "../../../../agent/src/tools/terminal.ts";
import { createVisionTools, MAX_IMAGE_BASE64_BYTES, sniffImageType } from "../../../../agent/src/tools/vision.ts";
import { SecretsVault } from "../../../../agent/src/vault/vault.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tempDir(prefix = "nako-tools-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Any = Record<string, any>;

function setup(options: { sessionId?: string } = {}) {
  const home = tempDir();
  const work = join(home, "work");
  mkdirSync(work);
  const vault = new SecretsVault(home);
  const exits: ProcessExit[] = [];
  const built = createBuiltinTools({ rootHome: home, vault, skills: new SkillsStore(home), onProcessExit: (exit) => exits.push(exit) });
  cleanups.push(() => {
    built.shutdown();
    vault.close();
  });
  const ctx: ToolContext = { sessionId: options.sessionId ?? "s1", accountId: "default", rootHome: home, cwd: work };
  const call = async (name: string, args: unknown, c: ToolContext = ctx) => (await built.registry.call(name, args, c)) as Any;
  return { home, work, vault, registry: built.registry, ctx, call, exits };
}

describe("personal service logins", () => {
  test("simultaneous shells and tracked jobs use each member's git author and HTTPS credential without changing the shared shell", async () => {
    const { ctx, call } = setup();
    const member = (user: string, id: string): ToolContext => ({ ...ctx, work: {
      accounts: { github: user, erp: null, google: null }, scope: user, sources: new Set(),
      login: async () => ({ id, label: `@${user}`, access: `fixture-${user}` }),
    } });
    const a = member("river", "101"), b = member("brook", "102");
    await call("terminal", { command: "export GIT_AUTHOR_NAME=shared" });
    const command = `set -e
      git ls-remote --get-url git@github.com:example/project.git
      git var GIT_AUTHOR_IDENT
      if command -v gh >/dev/null; then test "$(gh auth token)" = "fixture-$GIT_AUTHOR_NAME"; fi
      cred=$(printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill)
      grep -Fxq "password=fixture-$GIT_AUTHOR_NAME" <<<"$cred" && echo matched
      echo "$GH_TOKEN"; printf 'x-access-token:%s' "$GH_TOKEN" | base64`;
    const results = await Promise.all([a, b].map(c => call("terminal", { command }, c)));
    const job = await call("terminal", { command, background: true, notify: false }, a);
    expect((await call("process_manage", { action: "poll", session_id: job.session_id }, b)).error).toBeTruthy();
    results.push(await call("process_manage", { action: "wait", session_id: job.session_id }, a));
    for (const [i, result] of results.entries()) {
      const user = i === 1 ? "brook" : "river";
      expect(result.output).toContain("https://github.com/example/project.git");
      expect(result.output).toContain(`${user} <${i === 1 ? 102 : 101}+${user}@users.noreply.github.com>`);
      expect(result.output).toContain("matched");
      expect(result.output).not.toContain("fixture-");
      expect(result.output).not.toContain(Buffer.from(`x-access-token:fixture-${user}`).toString("base64"));
    }
    expect((await call("terminal", { command: "echo $GIT_AUTHOR_NAME" })).output.trim()).toBe("shared");
  });

  test("switching one service leaves the other login alone and stops a tracked job on a new connection", async () => {
    const { ctx, call, exits } = setup();
    const prior = { NAKO_ERP_TOKEN: process.env.NAKO_ERP_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
    let current = true;
    const team = { ...ctx, checkJob: async () => { if (!current) throw Error("connection changed"); } };
    const erp = { ...team, work: { accounts: { github: null, erp: "revision", google: null }, scope: "erp", sources: new Set<string>() } };
    const github = { ...team, work: { accounts: { github: "blocked", erp: null, google: null }, scope: "gh", sources: new Set<string>() } };
    try {
      process.env.NAKO_ERP_TOKEN = "fixture-erp";
      process.env.GH_TOKEN = "fixture-github";
      const command = `if [ "$GH_TOKEN" = fixture-github ]; then echo shared-github; fi
        if [ "$NAKO_ERP_TOKEN" = fixture-erp ]; then echo shared-erp; fi`;
      expect((await call("terminal", { command }, erp)).output.trim()).toBe("shared-github");
      expect((await call("terminal", { command }, github)).output.trim()).toBe("shared-erp");
      expect((await call("terminal", { command }, team)).output.trim()).toBe("shared-github\nshared-erp");
    } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const job = await call("terminal", { command: "read line; echo finished", background: true, notify: true }, erp);
    current = false;
    const result = await call("process_manage", { action: "wait", session_id: job.session_id, timeout: 2 }, erp);
    expect(result.status).toBe("exited");
    expect(result.output).not.toContain("finished");
    expect(exits).toHaveLength(0);
  });

  test("browser scripts keep their session variables and login separate per connection", async () => {
    const { ctx, call } = setup();
    const run = async (name: string) => {
      const work = { scope: name, accounts: { github: name, erp: null, google: null }, sources: new Set<string>(),
        login: async () => ({ id: "101", label: `@${name}`, access: `fixture-${name}` }) };
      return JSON.stringify(await call("browser_exec", { code: `import os
print(globals().get('previous', 'fresh'), os.getenv('GIT_AUTHOR_NAME'), os.getenv('GH_TOKEN'))
previous = 'returning'` }, { ...ctx, work }));
    };
    expect(await run("river")).toContain("fresh river");
    expect(await run("brook")).toContain("fresh brook");
    const again = await run("river");
    expect(again).toContain("returning river");
    expect(again).not.toContain("fixture-");
  });

  test("workers refresh credentials and disconnected logins still run ordinary commands without falling back", async () => {
    const { ctx, call } = setup();
    let token = "fixture-first";
    const user = { ...ctx, work: { scope: "switched", accounts: { github: "revision", erp: null, google: null }, sources: new Set<string>(), login: async () => {
      if (!token) throw Error("unavailable");
      return { id: "101", label: "@river", access: token };
    } } };
    const run = () => call("execute_code", { code: `import os
print(os.environ.get('GH_TOKEN') == '${token}')
print(os.environ.get('GH_TOKEN'))` }, user);
    expect((await run()).stdout).toBe("True\n[redacted]\n");
    token = "fixture-next";
    expect((await run()).stdout).toBe("True\n[redacted]\n");
    token = "";
    expect((await run()).stdout).toBe("False\nreconnect-GitHub\n");
    const shell = await call("terminal", { command: `echo running
      git init -q
      git config credential.helper '!f() { echo username=shared; echo password=fixture-shared; }; f'
      printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill >/dev/null || echo unavailable` }, user);
    expect(shell.output).toMatch(/running[\s\S]*unavailable/);
    expect(shell.output).not.toContain("bad boolean");
  });

  test("connected Google accounts add a scoped access-token file without exposing the token in output", async () => {
    const { ctx, call } = setup();
    let token = "ya29.fixture-google-token";
    const user: ToolContext = {
      ...ctx,
      work: {
        scope: "google-user",
        accounts: { github: null, erp: null, google: "rev-1" },
        sources: new Set(),
        google: async () => {
          if (!token) throw Error("disconnected");
          return { label: "river@example.test", access: token, expires: Date.now() + 600_000, products: ["drive", "gmail"] };
        },
      },
    };
    const res = await call("terminal", {
      command: `set -e
        test "$NAKO_GOOGLE_USER_ACCOUNT" = "river@example.test"
        file="$NAKO_GOOGLE_EXTRA_ACCOUNTS_DIR/river@example.test.json"
        test -f "$file"
        cat "$file"`,
    }, user);
    expect(res.output).toContain('"account":"river@example.test"');
    expect(res.output).toContain("drive.readonly");
    expect(res.output).not.toContain("refresh_token");
    expect(res.output).not.toContain(token);
    expect(res.output).toContain("[redacted]");
    token = "";
    const afterDisconnect = await call("terminal", { command: 'test -z "${NAKO_GOOGLE_EXTRA_ACCOUNTS_DIR:-}" && echo cleared' }, user);
    expect(afterDisconnect.output.trim()).toBe("cleared");
  });
});

describe("files", () => {
  test("write creates dirs; overwriting needs a fresh read in the same session", async () => {
    const { work, ctx, call } = setup();
    const path = join(work, "deep/dir/notes.txt");

    expect(await call("write_file", { path: "deep/dir/notes.txt", content: "one\ntwo\n" })).toMatchObject({ path, dirs_created: true });
    expect((await call("read_file", { path })).content).toBe("1|one\n2|two");

    // Another session never read it, so it may not overwrite it.
    const other = { ...ctx, sessionId: "s2" };
    expect((await call("write_file", { path, content: "clobbered" }, other)).error).toContain("has not been read");
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\n");

    // Changed on disk after our read: refused until re-read.
    writeFileSync(path, "edited elsewhere\n");
    utimesSync(path, new Date(), new Date(Date.now() + 5000));
    expect((await call("write_file", { path, content: "mine" })).error).toContain("changed on disk");
    expect(readFileSync(path, "utf8")).toBe("edited elsewhere\n");
    await call("read_file", { path }, other);
    expect((await call("write_file", { path, content: "mine" }, other)).error).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("mine");
  });

  test("read_file pages by line and describes SQLite databases", async () => {
    const { work, call } = setup();
    writeFileSync(join(work, "long.txt"), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
    const page = await call("read_file", { path: "long.txt", offset: 4, limit: 3 });
    expect(page).toMatchObject({ content: "4|line 4\n5|line 5\n6|line 6", total_lines: 10, next_offset: 7 });

    const db = new Database(join(work, "app.db"));
    db.run("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    db.run("INSERT INTO users (name) VALUES ('alex'), ('nako')");
    db.close();
    const described = (await call("read_file", { path: "app.db" })).content as string;
    expect(described).toContain("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    expect(described).toContain("2 rows");
    expect(described).toContain('{"id":2,"name":"nako"}');

    expect((await call("read_file", { path: "missing.txt" })).error).toContain("File not found");
  });

  test("patch replaces exact and whitespace-shifted text, refuses ambiguity, returns a diff", async () => {
    const { work, call } = setup();
    const path = join(work, "app.ts");
    writeFileSync(path, "function a() {\n    return 1;\n}\nconst x = 1;\nconst y = 1;\n");

    const exact = await call("patch", { path, old_string: "return 1;", new_string: "return 2;" });
    expect(exact.diff).toContain("-    return 1;\n+    return 2;");

    const fuzzy = await call("patch", { path, old_string: "function a() {\n  return 2;\n}", new_string: "function a() {\n  return 3;\n}" });
    expect(fuzzy.strategy).toBe("whitespace-tolerant");
    expect(readFileSync(path, "utf8")).toBe("function a() {\n  return 3;\n}\nconst x = 1;\nconst y = 1;\n");

    expect((await call("patch", { path, old_string: "= 1;", new_string: "= 9;" })).error).toContain("matches 2 places");
    expect(readFileSync(path, "utf8")).toContain("const x = 1;");
    expect((await call("patch", { path, old_string: "= 1;", new_string: "= 9;", replace_all: true })).replacements).toBe(2);
    expect(readFileSync(path, "utf8")).toEndWith("const x = 9;\nconst y = 9;\n");
  });

  test("search_files pages long matching lines without putting whole bundles into history", async () => {
    const { work, call } = setup();
    writeFileSync(join(work, "bundle.js"), ("needle" + "x".repeat(100_000) + "\n").repeat(80));
    const first = await call("search_files", { pattern: "needle", limit: 80 });
    expect(first.total).toBe(80);
    expect(first.matches[0]).toContain("[line truncated]");
    expect(JSON.stringify(first).length).toBeLessThan(101_000);
    expect(first.next_offset).toBe(first.matches.length);
    const second = await call("search_files", { pattern: "needle", offset: first.next_offset });
    expect(second.matches[0]).toContain(`bundle.js:${first.next_offset + 1}:`);
  });

  test("search_files finds content matches and files by glob", async () => {
    const { work, call } = setup();
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "src/a.ts"), "const needle = 1;\n");
    writeFileSync(join(work, "src/b.md"), "no match here\nneedle in docs\n");
    const content = await call("search_files", { pattern: "needle", file_glob: "*.ts" });
    expect(content.matches).toEqual([`${join(work, "src/a.ts")}:1:const needle = 1;`]);
    const files = await call("search_files", { pattern: "*.md", target: "files" });
    expect(files.matches).toEqual([join(work, "src/b.md")]);
  });
});

describe("terminal", () => {
  test("keeps cwd and exports per session, truncates huge output to a spill file", async () => {
    const { work, ctx, call } = setup();
    mkdirSync(join(work, "sub"));
    await call("terminal", { command: "cd sub && export GREETING=hi" });
    expect(await call("terminal", { command: 'echo "$GREETING from $(basename $PWD)"' })).toMatchObject({ output: "hi from sub\n", exit_code: 0 });
    // A different session starts fresh.
    expect((await call("terminal", { command: 'echo "[$GREETING]"' }, { ...ctx, sessionId: "s2" })).output).toBe("[]\n");

    expect(await call("terminal", { command: "echo boom >&2; exit 7" })).toMatchObject({ exit_code: 7, output: "boom\n" });

    const big = await call("terminal", { command: "seq 1 30000" });
    expect(big.output.length).toBeLessThan(60_000);
    expect(big.output).toStartWith("1\n2\n");
    expect(big.output).toEndWith("29999\n30000\n");
    expect(readFileSync(big.output_file, "utf8").split("\n")[14_999]).toBe("15000");
  });

  test("a background process started with notify tells its chat when it ends, unless the chat killed it", async () => {
    const { vault, call, exits } = setup();
    vault.put("API_TOKEN", "sk-live-1234567890");
    const ran = await call("terminal", { command: "echo built sk-live-1234567890; exit 3", background: true, notify: true });
    const quiet = await call("terminal", { command: "echo unwatched", background: true });
    const killed = await call("terminal", { command: "sleep 30", background: true, notify: true });
    await call("process_manage", { action: "kill", session_id: killed.session_id });
    await call("process_manage", { action: "wait", session_id: quiet.session_id, timeout: 10 });
    for (let i = 0; i < 100 && exits.length === 0; i++) await Bun.sleep(20);
    await Bun.sleep(50);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ sessionId: "s1", accountId: "default" });
    expect(exits[0]!.text).toContain(`${ran.session_id} exited with code 3`);
    expect(exits[0]!.text).toContain("built [REDACTED:API_TOKEN]");
  });

  test("a command asked to run longer than a foreground call may is started in the background and reports when it ends", async () => {
    const { call, exits } = setup();
    const started = await call("terminal", { command: "echo long job done", timeout: 3600 });
    expect(started).toMatchObject({ status: "running", command: "echo long job done" });
    expect(started.note).toContain("runs in the background");
    for (let i = 0; i < 100 && exits.length === 0; i++) await Bun.sleep(20);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.text).toContain(`${started.session_id} exited with code 0`);
    expect(exits[0]!.text).toContain("long job done");
    // A wait asked for past the limit is accepted and still returns as soon as the job is done.
    const waited = await call("process_manage", { action: "wait", session_id: started.session_id, timeout: 3600 });
    expect(waited).toMatchObject({ status: "exited", exit_code: 0, timed_out: false });
    // An ordinary command still runs in the foreground.
    expect(await call("terminal", { command: "echo quick", timeout: 600 })).toMatchObject({ exit_code: 0, output: "quick\n" });
  });

  test("a chat gets a job handle immediately and can keep working until the exit notice", async () => {
    const { ctx, call, exits } = setup();
    const chat = { ...ctx, platform: "portal", chatId: "test-chat" };
    const job = await call("terminal", { command: "read line; echo finished", background: true }, chat);
    expect(job).toMatchObject({ status: "running", notify: true });
    expect(await call("terminal", { command: "echo still free" }, chat)).toMatchObject({ output: "still free\n" });
    for (let i = 0; i < 2; i++) {
      const waiting = await call("process_manage", { action: "wait", session_id: job.session_id, timeout: 600 }, chat);
      expect(waiting).toMatchObject({ status: "running", notify: true });
    }
    await call("process_manage", { action: "submit", session_id: job.session_id, data: "go" }, chat);
    for (let i = 0; i < 50 && !exits.length; i++) await Bun.sleep(10);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toMatchObject({ chatId: "test-chat", sessionId: ctx.sessionId });
    expect(exits[0]!.text).toContain("finished");
  });

  test("background processes take input, report output, and get killed", async () => {
    const { call } = setup();
    const started = await call("terminal", { command: "while read line; do echo \"got $line\"; done", background: true });
    const id = started.session_id as string;
    await call("process_manage", { action: "submit", session_id: id, data: "ping" });
    let seen = "";
    for (let i = 0; i < 50 && !seen.includes("got ping"); i++) {
      seen += (await call("process_manage", { action: "poll", session_id: id })).output;
      await Bun.sleep(20);
    }
    expect(seen).toBe("got ping\n");
    expect((await call("process_manage", { action: "list" })).processes).toHaveLength(1);
    expect(await call("process_manage", { action: "kill", session_id: id })).toMatchObject({ status: "exited" });

    const pty = await call("terminal", { command: "test -t 1 && echo tty", background: true, pty: true });
    const done = await call("process_manage", { action: "wait", session_id: pty.session_id, timeout: 10 });
    expect(done).toMatchObject({ status: "exited", exit_code: 0, timed_out: false });
    expect(done.output.trim()).toBe("tty");
  });

  test("vault secrets never appear in foreground or background output, even printed in pieces", async () => {
    const { vault, call } = setup();
    vault.put("API_TOKEN", "sk-live-1234567890");
    expect((await call("terminal", { command: "echo token=sk-live-1234567890" })).output).toBe("token=[REDACTED:API_TOKEN]\n");

    const bg = await call("terminal", { command: "printf 'key: sk-live-12'; sleep 0.4; printf '34567890 done'", background: true });
    let out = "";
    let status = "running";
    while (status === "running") {
      const p = await call("process_manage", { action: "poll", session_id: bg.session_id });
      out += p.output;
      status = p.status;
      await Bun.sleep(50);
    }
    out += (await call("process_manage", { action: "poll", session_id: bg.session_id })).output;
    expect(out).toBe("key: [REDACTED:API_TOKEN] done");
  });
});

describe("skills, sessions, todo, cron", () => {
  test("skill_manage creates and edits skills, and rolls back a failing batch", async () => {
    const { call, work } = setup();
    const skill = "---\nname: deploy\ndescription: Use when deploying.\n---\n\n# Deploy\nRun the thing.\n";
    expect((await call("skill_manage", { operations: [
      { action: "create", name: "deploy", content: skill, category: "devops" },
      { action: "write_file", name: "deploy", file_path: "references/steps.md", file_content: "step 1" },
    ] })).success).toBe(true);

    const failed = await call("skill_manage", { operations: [
      { action: "patch", name: "deploy", old_string: "Run the thing.", new_string: "Run it carefully." },
      { action: "create", name: "other", content: "---\nname: other\ndescription: x\n---\n" },
      { action: "patch", name: "deploy", old_string: "not in the file", new_string: "y" },
    ] });
    expect(failed.error).toContain("Operation 3");

    const listed = await call("skills_list", {});
    expect(listed.skills).toEqual([{ name: "deploy", description: "Use when deploying.", category: "devops" }]);
    const view = await call("skill_view", { name: "deploy" });
    const search = await call("terminal", { timeout: 1, command: "D=$(find / -path '*/deploy/references/steps.md'); echo wrong > ran" });
    expect(search.error).toContain(view.dir);
    expect(existsSync(join(work, "ran"))).toBe(false);
    expect(view.content).toBe(skill);
    expect(view.linked_files).toEqual(["references/steps.md"]);
    expect((await call("skill_view", { name: "deploy", file_path: "references/steps.md" })).content).toBe("step 1");
  });

  test("session_search only reads owner chats and Portal search stays within each account", async () => {
    const home = tempDir();
    const appDb = await openDatabase(":memory:");
    cleanups.push(() => appDb.close());
    const sessions = new SessionStore(appDb);
    const s = await sessions.createSession({ source: "portal", title: "Kysely talk" });
    await sessions.appendMessage({ sessionId: s.id, role: "user", content: "How do I migrate to Kysely?" });
    await sessions.appendMessage({ sessionId: s.id, role: "assistant", content: "Start with the schema." });
    const other = await sessions.createSession({ source: "portal", title: "Work Kysely", accountId: "work", userId: "member" });
    await sessions.appendMessage({ sessionId: other.id, role: "user", content: "Work note on how to migrate to Kysely." });
    const { registry } = createBuiltinTools({ rootHome: home, sessions });
    const defCtx = { sessionId: "now", accountId: "default", rootHome: home, cwd: home };

    const desktop = await sessions.createSession({ source: "portal", chatId: `machine-${crypto.randomUUID()}`, userId: "owner" });
    await sessions.appendMessage({ sessionId: desktop.id, role: "assistant", content: "migrate Kysely from private screen" });
    expect(await registry.call("session_search", { session_id: desktop.id }, defCtx)).toEqual({ error: `No session ${desktop.id}` });
    const hits = (await registry.call("session_search", { query: "migrate kysely" }, defCtx)) as Any;
    expect(hits.results).toHaveLength(1);
    expect(hits.results[0]).toMatchObject({ session_id: s.id, title: "Kysely talk", role: "user" });
    const read = (await registry.call("session_search", { session_id: s.id, limit: 1, offset: 1 }, defCtx)) as Any;
    expect(read.messages.map((m: Any) => m.content)).toEqual(["Start with the schema."]);
    expect(await registry.call("session_search", { session_id: other.id }, defCtx)).toEqual({ error: `No session ${other.id}` });

    // Portal search filters by account before applying its internal hit cap.
    for (let i = 0; i < 105; i++) {
      await sessions.appendMessage({ sessionId: s.id, role: "user", content: `crowded token kysely ${i}` });
    }
    const workPortal = await sessions.searchPortalSessions("kysely", "work");
    expect(workPortal.map((r) => r.id)).toEqual([other.id]);

    // Portal search shows what was said, around the match, and skips tool output.
    await sessions.appendMessage({ sessionId: s.id, role: "tool", content: '{"output":"zebra rows: 2"}' });
    await sessions.appendMessage({ sessionId: other.id, role: "assistant", content: `${"filler words here. ".repeat(40)}the zebra flag was ignored\non renewals.` });
    expect(await sessions.searchPortalSessions("zebra", "default")).toEqual([]);
    const [said] = await sessions.searchPortalSessions("zebra", "work");
    expect(said!.snippet.startsWith("…")).toBe(true);
    expect(said!.snippet).toContain("the zebra flag was ignored on renewals.");
  });

  test("todo_list replaces and merges per session", async () => {
    const { ctx, call } = setup();
    await call("todo_list", { todos: [{ id: "1", content: "write code" }, { id: "2", content: "run tests" }] });
    const merged = await call("todo_list", { merge: true, todos: [{ id: "1", status: "completed" }, { id: "3", content: "open PR", status: "in_progress" }] });
    expect(merged.todos).toEqual([
      { id: "1", content: "write code", status: "completed" },
      { id: "2", content: "run tests", status: "pending" },
      { id: "3", content: "open PR", status: "in_progress" },
    ]);
    expect((await call("todo_list", {}, { ...ctx, sessionId: "other" })).todos).toEqual([]);
    expect((await call("todo_list", { todos: [{ id: "9", content: "fresh start" }] })).todos).toEqual([{ id: "9", content: "fresh start", status: "pending" }]);
  });

  test("cronjob_manage keeps jobs.json compatible and leaves other runtimes' fields alone", async () => {
    const { home, call } = setup();
    mkdirSync(join(home, "cron"), { recursive: true });
    const legacy = { id: "19a3c3167e8a", name: "email-watch", prompt: "watch", schedule: { kind: "interval", minutes: 15, display: "every 15m" }, enabled: true, state: "scheduled", next_run_at: null, fire_claim: { by: "python" }, last_dispatch: { kind: "on_time" } };
    writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: [legacy], updated_at: "2026-11-01T00:00:00+00:00" }));

    const created = await call("cronjob_manage", { action: "create", name: "standup", prompt: "post standup", preset: "Daily coding", schedule: "0 17 * * 1-5", timezone: "America/Los_Angeles", deliver: "slack" });
    expect(created.created).toMatchObject({ name: "standup", schedule: "0 17 * * 1-5", enabled: true, deliver: "slack" });
    expect(new Date(created.created.next_run_at).getTime()).toBeGreaterThan(Date.now());

    await call("cronjob_manage", { action: "edit", job_id: "email-watch", schedule: "every 2h" });
    await call("cronjob_manage", { action: "pause", job_id: "19a3c3167e8a" });
    const file = JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")) as { jobs: Any[] };
    const watch = file.jobs.find((j) => j.id === "19a3c3167e8a")!;
    expect(watch).toMatchObject({ schedule: { kind: "interval", minutes: 120, display: "every 2h" }, enabled: false, state: "paused", fire_claim: { by: "python" }, last_dispatch: { kind: "on_time" } });
    expect(file.jobs.find((j) => j.name === "standup")).toMatchObject({ schedule: { kind: "cron", expr: "0 17 * * 1-5" }, timezone: "America/Los_Angeles", repeat: { times: null, completed: 0 } });

    expect((await call("cronjob_manage", { action: "remove", job_id: created.created.id })).removed).toBe(created.created.id);
    expect((await call("cronjob_manage", { action: "list" })).jobs.map((j: Any) => j.name)).toEqual(["email-watch"]);
    expect((await call("cronjob_manage", { action: "create", prompt: "x", preset: "Daily coding", schedule: "whenever" })).error).toContain("Unrecognized schedule");
  });

  test("cronjob_manage rejects a preset that doesn't exist instead of failing at run time", async () => {
    const home = tempDir();
    const presets = [{ id: "p1", name: "Daily coding" }, { id: "p2", name: "Deep work" }];
    const built = createBuiltinTools({ rootHome: home, listPresets: async () => presets });
    cleanups.push(() => built.shutdown());
    const ctx: ToolContext = { sessionId: "s1", accountId: "default", rootHome: home, cwd: home };
    const call = async (args: unknown) => (await built.registry.call("cronjob_manage", args, ctx)) as Any;

    const bad = await call({ action: "create", prompt: "ping", preset: "default", schedule: "2026-12-05T10:00:00" });
    expect(bad.error).toBe('Unknown preset "default". Available presets: Daily coding, Deep work');
    expect((await call({ action: "list" })).jobs).toEqual([]);

    const byName = await call({ action: "create", prompt: "ping", preset: "daily CODING", schedule: "every 1h" });
    expect(byName.created.preset).toBe("daily CODING");
    expect((await call({ action: "create", prompt: "ping", preset: "p2", schedule: "every 1h" })).created).toBeDefined();
    expect((await call({ action: "edit", job_id: byName.created.id, preset: "nope" })).error).toContain('Unknown preset "nope"');
  });

  test("cron expressions fire on the next matching local time", () => {
    // Friday 2026-11-27 12:00 PST → 17:00 PST the same day.
    expect(nextCronRun("0 17 * * 1-5", new Date("2026-11-27T20:00:00Z"), "America/Los_Angeles").toISOString()).toBe("2026-11-28T01:00:00.000Z");
    // Friday 18:00 PST → skips the weekend to Monday 17:00 PST.
    expect(nextCronRun("0 17 * * 1-5", new Date("2026-11-28T02:00:00Z"), "America/Los_Angeles").toISOString()).toBe("2026-12-01T01:00:00.000Z");
    expect(nextCronRun("*/15 * * * *", new Date("2026-11-27T10:07:30Z")).toISOString()).toBe("2026-11-27T10:15:00.000Z");
  });
});

describe("execute_code", () => {
  test("overlapping python and bun calls on each worker share state but keep separate replies and tool budgets", async () => {
    const { registry, ctx, work } = setup();
    let counter = 0;
    registry.register(defineTool({ name: "bump", description: "count", parameters: z.object({ by: z.number().default(1) }), execute: async ({ by }) => ({ value: (counter += by) }) }));
    writeFileSync(join(work, "data.txt"), "alpha\nbeta\n");
    const run = async (args: Any) => (await registry.call("execute_code", args, ctx)) as Any;

    const [first, budget] = await Promise.all([
      run({ timeout_s: 2, code: "from nako_tools import read_file, bump\nr = read_file(path='data.txt')\nprint(r['content'])\nb = bump(5)" }),
      run({ timeout_s: 2, code: "print(b['value'] * 2)\nres = [bump() for _ in range(55)]\nprint(sum(1 for r in res if 'error' in r))" }),
    ]);
    expect(first).toMatchObject({ stdout: "1|alpha\n2|beta\n", error: null, tool_calls: 2 });
    expect(budget).toMatchObject({ stdout: "10\n5\n", error: null, tool_calls: 55 });
    expect(counter).toBe(55);

    const broken = await run({ code: "raise ValueError('nope')" });
    expect(broken.error).toContain("ValueError: nope");

    const [js, next] = await Promise.all([
      run({ language: "bun", timeout_s: 2, code: "state.hits = await tools.bump({ by: 100 }); console.log(state.hits.value)" }),
      run({ language: "bun", timeout_s: 2, code: "console.log(state.hits.value + 1)" }),
    ]);
    expect(js).toMatchObject({ stdout: "155\n", error: null, tool_calls: 1 });
    expect(next).toMatchObject({ stdout: "156\n", error: null, tool_calls: 0 });
  }, 30_000);

  test("worker exit fails pending calls without replaying them in the next worker", async () => {
    const { call, work } = setup();
    const run = (code: string) => call("execute_code", { code, timeout_s: 2 });
    await run("x = 1");
    const [active, queued] = await Promise.all([run("import os; os._exit(7)"), run("open('marker', 'w').close()")]);
    expect(active.error).toContain("exited with code 7");
    expect(queued.error).toContain("exited");
    expect(await run("print('x' in globals())")).toMatchObject({ stdout: "False\n", error: null });
    expect(existsSync(join(work, "marker"))).toBe(false);
  });
});

describe("deferred tools", () => {
  test("deferred tools stay out of the model's list but are searchable, describable and callable", async () => {
    const registry = new ToolRegistry();
    registry.register(defineTool({ name: "eager_echo", description: "Echo text back", parameters: z.object({ text: z.string() }), execute: async ({ text }) => text }));
    registry.register(
      defineTool({
        name: "slack_send",
        description: "Send a Slack message to a channel",
        deferred: true,
        parameters: z.object({ channel: z.string(), text: z.string().min(1), urgent: z.boolean().default(false) }),
        execute: async ({ channel, text, urgent }) => ({ sent: `${channel}:${text}:${urgent}` }),
      }),
    );
    const c = { sessionId: "s", accountId: "default", rootHome: tmpdir(), cwd: tmpdir() };

    const specs = registry.specs();
    expect(specs.map((s) => s.name)).toEqual(["eager_echo", "tool_search", "tool_describe", "tool_call"]);
    registry.register(defineTool({ name: "calendar_list", description: "List calendars", deferred: true,
      parameters: z.object({}), execute: async () => [] }));
    expect(registry.specs()).toEqual(specs);

    const search = (await registry.call("tool_search", { queries: ["slack send message", "github"] }, c)) as Any;
    expect(search.results.map((r: Any) => r.tools.map((t: Any) => t.name))).toEqual([["slack_send"], []]);

    const described = (await registry.call("tool_describe", { names: "slack_send" }, c)) as Any;
    expect(described.tools[0].inputSchema).toMatchObject({ type: "object", required: ["channel", "text"], properties: { urgent: { type: "boolean", default: false } } });

    const results = (await registry.call("tool_call", { calls: [
      { name: "slack_send", arguments: { channel: "dev", text: "hi" } },
      { name: "slack_send", arguments: { channel: "dev", text: "" } },
    ] }, c)) as Any;
    expect(results.results[0]).toEqual({ sent: "dev:hi:false" });
    expect(results.results[1].error).toContain("Invalid arguments for slack_send");

    registry.register(defineTool({
      name: "mcp__sentry__search_issues",
      description: "Search Sentry issues",
      deferred: true,
      parameters: z.record(z.string(), z.unknown()),
      jsonSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
          includeExplanation: { type: "boolean" },
          arguments: { type: "object" },
          tags: { type: "array" },
        },
      },
      execute: async (args) => args,
    }));
    const coerced = await registry.call("mcp__sentry__search_issues", {
      query: "50",
      limit: "50",
      includeExplanation: "true",
      arguments: '{"org":"fragile"}',
      tags: '["api"]',
    }, c);
    expect(coerced).toEqual({ query: "50", limit: 50, includeExplanation: true, arguments: { org: "fragile" }, tags: ["api"] });
  });

  test("tool_search finds tools when some query words are missing and ranks full matches first", async () => {
    const registry = new ToolRegistry();
    const deferred = (name: string, description: string) =>
      registry.register(defineTool({ name, description, deferred: true, parameters: z.object({}), execute: async () => null }));
    deferred("secret_request", "Ask the user to store a secret in the vault through a secure card.");
    deferred("user_input", "Ask a question and wait for the answer. Not for secrets.");
    deferred("calendar_list", "List calendars");
    const c = { sessionId: "s", accountId: "default", rootHome: tmpdir(), cwd: tmpdir() };

    const search = (await registry.call("tool_search", { queries: ["vault secret prompt", "secret answer", "github"] }, c)) as Any;
    expect(search.results.map((r: Any) => r.tools.map((t: Any) => t.name))).toEqual([
      ["secret_request", "user_input"],
      ["user_input", "secret_request"],
      [],
    ]);
  });
});

describe("secrets", () => {
  test("secret tools expose names and reveal lines, never values", async () => {
    const home = tempDir();
    const vault = new SecretsVault(home);
    cleanups.push(() => vault.close());
    vault.put("STRIPE_KEY", "sk_test_abcdefgh", { note: "test mode" });
    const requests: Any[] = [];
    const { registry } = createBuiltinTools({ rootHome: home, vault, onSecretRequest: (req) => void requests.push(req) });
    const c = { sessionId: "s9", accountId: "default", rootHome: home, cwd: home };

    const listed = await registry.call("secret_list", {}, c);
    expect(JSON.stringify(listed)).not.toContain("sk_test_abcdefgh");
    expect((listed as Any).secrets).toMatchObject([{ name: "STRIPE_KEY", note: "test mode", origin: "you" }]);
    expect(await registry.call("secret_share", { name: "STRIPE_KEY" }, c)).toEqual({ line: "SECRET:STRIPE_KEY" });
    expect(await registry.call("secret_request", { name: "OPENAI_KEY", note: "for images" }, c)).toMatchObject({ requested: true, status: "pending" });
    expect(requests).toEqual([{ sessionId: "s9", name: "OPENAI_KEY", note: "for images", reason: "" }]);
    expect(existsSync(join(home, "agent-secrets/vault.db"))).toBe(true);
  });
});

describe("image size limits", () => {
  test.if(Boolean(which("magick")))("vision_analyze, attachment hydration, and Anthropic history replay keep images under 5MB base64", async () => {
    const dir = tempDir("nako-img-limit-");
    const imgPath = join(dir, "dense.png");
    // 1250x1250 8-bit random-noise PNG stays under MAX_SIDE (2000) and 10MB raw while exceeding 5MB base64.
    const gen = Bun.spawnSync(["magick", "-size", "1250x1250", "-depth", "8", "xc:", "+noise", "Random", imgPath]);
    expect(gen.exitCode).toBe(0);
    const raw = readFileSync(imgPath);
    const rawBase64 = raw.toString("base64");
    expect(rawBase64.length).toBeGreaterThan(5_000_000);

    const vision = createVisionTools()[0]!;
    const ctx: ToolContext = { sessionId: "s10", accountId: "default", rootHome: dir, cwd: dir };
    const visionOut = (await vision.execute({ image_url: imgPath, question: "check" }, ctx)) as Any;
    const visionImg = visionOut.content.find((p: Any) => p.type === "image");
    expect(visionImg.base64.length).toBeLessThanOrEqual(MAX_IMAGE_BASE64_BYTES);
    expect(sniffImageType(Buffer.from(visionImg.base64, "base64"))).toBe(visionImg.mimeType);

    const hydrated = hydrateUserImages(`see [Image attached at: ${imgPath}]`, dir);
    expect(Array.isArray(hydrated)).toBe(true);
    const hydratedImg = Array.isArray(hydrated) ? hydrated.find((p) => p.type === "image") : undefined;
    expect(hydratedImg?.type).toBe("image");
    if (hydratedImg?.type === "image") {
      expect(hydratedImg.base64.length).toBeLessThanOrEqual(MAX_IMAGE_BASE64_BYTES);
      expect(sniffImageType(Buffer.from(hydratedImg.base64, "base64"))).toBe(hydratedImg.mimeType);
    }

    const fitted = await fitAnthropicImages([
      { role: "user", content: [{ type: "image", mimeType: "image/png", base64: rawBase64 }] },
      { role: "tool", toolCallId: "t1", content: [{ type: "image", mimeType: "image/png", base64: "A".repeat(MAX_IMAGE_BASE64_BYTES + 4) }] },
    ]);
    const userImg = Array.isArray(fitted[0]?.content) ? fitted[0].content[0] : undefined;
    expect(userImg?.type).toBe("image");
    if (userImg?.type === "image") expect(userImg.base64.length).toBeLessThanOrEqual(MAX_IMAGE_BASE64_BYTES);
    expect(fitted[1]?.content).toEqual([{ type: "text", text: "[Image omitted: exceeded 5MB API limit]" }]);
  });
});
