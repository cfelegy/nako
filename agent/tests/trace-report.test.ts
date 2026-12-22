import { expect, test } from "bun:test";
import type { TurnSpanRow, TurnTraceRow } from "../src/db/schemas.ts";
import { failureOf } from "../src/tools/failure.ts";
import { callDetail, exitCodeOf } from "../src/tools/call-detail.ts";
import { buildTraceReport, callGroups, callRows, phasesOf, turnSteps } from "../src/trace-report.ts";
import { waitingOn } from "../src/tools/waiting.ts";

function turn(id: number, at: number, durationMs: number, extra: Partial<TurnTraceRow> = {}): TurnTraceRow {
  return {
    id, session_id: "s1", account_id: "default", source: "portal", started_by: "message", started_at: at, duration_ms: durationMs,
    outcome: "success", status: "completed", provider: "claude-subscription", model: "opus", rounds: 1, history_messages: 1,
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, max_loop_lag_ms: 0, version: null, error: null, ...extra,
  };
}

function span(turnId: number, name: string, start: number, duration: number, attrs?: Record<string, unknown>): TurnSpanRow {
  return { turn_id: turnId, seq: 0, round: 1, name, start_ms: start, duration_ms: duration, count: 1, max_ms: null, attrs: attrs ? JSON.stringify(attrs) : null };
}

test("a trace report splits each turn's time into phases, groups failures by cause, and joins a task's turns", () => {
  const turns = [
    // 9.5s turn: 1s queued, 0.5s setup, a 6s model round (1s starting, 2s thinking, 1s of its own tool, 2s writing), then nako tools that partly overlap and cover 2s.
    turn(1, 1000, 9_500),
    // The process that turn started ends a minute later and continues the same task for 4s.
    turn(2, 1070, 4_000, { started_by: "process" }),
    // A new request in the same chat is a new task.
    turn(3, 2000, 2_000),
  ];
  const spans = [
    span(1, "wait for earlier turn", 0, 1_000),
    span(1, "load history", 1_000, 500),
    span(1, "model round", 1_500, 6_000),
    span(1, "time to first token", 1_500, 3_000),
    span(1, "claude startup and replay", 1_500, 1_000),
    span(1, "tool agy_read", 4_500, 1_000, { inProvider: true, isError: false }),
    span(1, "tool terminal", 7_500, 1_500, { isError: true, errorKind: "exit", error: "Process exited with code 1" }),
    span(1, "tool terminal", 8_000, 1_500, { isError: true, errorKind: "exit", error: "Process exited with code 2" }),
    span(1, "tool read_file", 8_000, 500, { isError: false }),
    span(2, "model round", 0, 4_000),
    span(2, "time to first token", 0, 4_000),
    span(3, "tool terminal", 0, 2_000, { isError: true, errorKind: "arguments", error: "Invalid arguments for terminal" }),
  ];
  const report = buildTraceReport(turns, spans);

  const phase = Object.fromEntries(report.phases.filter((p) => p.total > 0 || p.phase === "other").map((p) => [p.phase, p.total]));
  expect(phase).toEqual({
    "waiting behind an earlier turn": 1_000,
    "nako setup": 500,
    "starting the model": 1_000,
    "model before its first token": 2_000 + 4_000,
    "model writing": 2_000,
    "tools the model's own CLI ran": 1_000,
    "tools nako ran": 2_000 + 2_000,
    other: 0,
  });
  expect(report.phases.reduce((n, p) => n + p.total, 0)).toBe(15_500);

  // First reply counts the queue and setup the person also sat through.
  expect(report.groups).toEqual([expect.objectContaining({ source: "portal", model: "opus", firstToken: expect.objectContaining({ count: 2, p50: 4_500 }) })]);

  expect(report.tools.find((t) => t.tool === "terminal")).toEqual({
    tool: "terminal", calls: 3, failed: 3, kinds: { exit: 2, arguments: 1 },
    reasons: [{ reason: "Process exited with code …", count: 2 }, { reason: "Invalid arguments for terminal", count: 1 }],
  });
  expect(report.tools.find((t) => t.tool === "read_file")).toMatchObject({ calls: 1, failed: 0 });

  // Task one runs from turn 1's start to turn 2's end: 70s + 4s on the clock, 13.5s of it working.
  const [tasks] = report.tasks;
  expect(tasks).toMatchObject({ source: "portal", wall: { count: 2, p50: 74_000, total: 76_000 }, working: { total: 15_500 }, turns: { p90: 2 } });
});

function kind(value: unknown): string | null {
  return failureOf("terminal", value)?.kind ?? null;
}

test("a failed tool result is filed under what caused it", () => {
  expect(kind({ exit_code: 0, output: "fine" })).toBeNull();
  expect(kind({ error: "Invalid arguments for terminal: expected string" })).toBe("arguments");
  expect(kind({ error: 'Unknown tool "mcp__x__y"' })).toBe("arguments");
  expect(kind({ exit_code: 2, output: "boom" })).toBe("exit");
  expect(kind({ exit_code: 124, error: "Command timed out after 180s and was killed" })).toBe("timeout");
  expect(kind("Error: interrupted by the user")).toBe("interrupted");
  expect(kind({ error: "MCP error -32603: upstream said no" })).toBe("upstream");
  expect(kind({ error: "old_string not found in /tmp/a.ts" })).toBe("tool");
  expect(failureOf("tool_call", { results: [{ ok: true }, { error: "There was an HTTP 400 error with your request" }] })).toEqual({ kind: "upstream", reason: "Call 2: There was an HTTP 400 error with your request" });
  // A report on a background job that itself failed is a working call; a missing job is not.
  const report = { session_id: "proc_1", command: "bun test", status: "exited", exit_code: 1, output: "1 fail" };
  expect(failureOf("process_manage", report)).toBeNull();
  expect(failureOf("tool_call", { results: [report] })).toBeNull();
  expect(failureOf("process_manage", { error: "No process proc_9" })?.kind).toBe("tool");
});

test("a slash command answered without the model is left out of the timings", () => {
  const turns = [turn(1, 1000, 8_000), turn(2, 1100, 4, { rounds: 0, model: null, status: null }), turn(3, 1200, 2, { rounds: 0, model: null, outcome: "failure", status: "error" })];
  const report = buildTraceReport(turns, [span(1, "model round", 0, 8_000)]);
  expect(report.turns).toBe(2);
  expect(report.turnTime).toMatchObject({ count: 2, p50: 8_000, total: 8_002 });
  expect(report.tasks[0]).toMatchObject({ wall: { count: 2 } });
});

test("a turn's timeline splits each model round into starting, thinking and writing, and marks the tool that failed", () => {
  const spans = [
    span(1, "wait for earlier turn", 0, 400),
    span(1, "model round", 1_000, 6_000),
    span(1, "time to first token", 1_000, 3_000),
    span(1, "claude startup and replay", 1_000, 1_000),
    span(1, "tool terminal", 7_000, 2_000, { isError: true, errorKind: "exit", error: "Process exited with code 1" }),
    { ...span(1, "model round", 9_000, 500), round: 2 },
    { ...span(1, "time to first token", 9_000, 500), round: 2 },
  ];
  expect(turnSteps(spans)).toEqual([
    { round: 0, phase: "waiting behind an earlier turn", start: 0, ms: 400 },
    { round: 1, phase: "starting the model", start: 1_000, ms: 1_000 },
    { round: 1, phase: "model before its first token", start: 2_000, ms: 2_000 },
    { round: 1, phase: "model writing", start: 4_000, ms: 3_000 },
    { round: 1, phase: "tools nako ran", start: 7_000, ms: 2_000, tool: "terminal", failed: true, error: "Process exited with code 1" },
    { round: 2, phase: "model before its first token", start: 9_000, ms: 500 },
  ]);
  // The same turn as one bar: its parts add up to the whole turn.
  const parts = phasesOf(turn(1, 1000, 9_500), spans);
  expect(Object.values(parts).reduce((n, v) => n + v, 0)).toBe(9_500);
});

test("a reply timed part by part splits into answering, thinking and writing, and a call that only waited counts as sleeping", () => {
  // 20s turn: a 9s round (1s starting, 2s until the model answered, 3s thinking, 2s writing a tool call, 1s text), then a 10s poll and a 1s command that overlap it by nothing.
  const spans = [
    span(1, "model round", 0, 9_000),
    span(1, "time to first token", 0, 3_500),
    span(1, "claude startup and replay", 0, 1_000),
    span(1, "model first byte", 0, 3_000),
    span(1, "model thinking", 3_000, 3_000),
    span(1, "model tool call", 6_000, 2_000, { tool: "terminal" }),
    span(1, "model text", 8_000, 1_000),
    span(1, "tool terminal", 9_000, 10_000, { isError: false, waitingOn: "poll: ci or review" }),
    span(1, "tool terminal", 19_000, 1_000, { isError: false }),
  ];
  const parts = phasesOf(turn(1, 1000, 20_000), spans);
  expect(Object.fromEntries(Object.entries(parts).filter(([, ms]) => ms > 0))).toEqual({
    "starting the model": 1_000,
    "waiting for the model to answer": 2_000,
    "model thinking": 3_000,
    "model writing a tool call": 2_000,
    "model writing text": 1_000,
    "sleeping or polling": 10_000,
    "tools nako ran": 1_000,
  });
  expect(turnSteps(spans).map((s) => [s.phase, s.start, s.ms, s.tool ?? s.waitingOn ?? ""])).toEqual([
    ["starting the model", 0, 1_000, ""],
    ["waiting for the model to answer", 1_000, 2_000, ""],
    ["model thinking", 3_000, 3_000, ""],
    ["model writing a tool call", 6_000, 2_000, "terminal"],
    ["model writing text", 8_000, 1_000, ""],
    ["sleeping or polling", 9_000, 10_000, "terminal"],
    ["tools nako ran", 19_000, 1_000, "terminal"],
  ]);
  expect(buildTraceReport([turn(1, 1000, 20_000)], spans).waits).toEqual([{ on: "poll: ci or review", calls: 1, time: { count: 1, p50: 10_000, p90: 10_000, total: 10_000 } }]);
});

function shell(command: string, extra = {}): string | null {
  return waitingOn("terminal", { command, ...extra });
}

test("a call is named by what it waits on, and ordinary work is not a wait", () => {
  expect(shell("bun test tests/")).toBeNull();
  expect(shell("sleep 30; gh pr checks 12")).toBe("fixed sleep");
  expect(shell("for i in $(seq 1 20); do gh pr checks 12 | grep -q pending || break; sleep 30; done")).toBe("poll: ci or review");
  expect(shell("while systemctl --user is-active -q job; do sleep 10; done")).toBe("poll: systemd unit");
  expect(shell("until curl -fs localhost:3000/health; do sleep 2; done")).toBe("poll: server or port");
  expect(shell("gh run watch 12 --exit-status")).toBe("ci watch");
  expect(shell("gh pr checks 12 --watch --interval 20")).toBe("ci watch");
  // The same loop started in the background blocks nothing.
  expect(shell("while true; do sleep 5; done", { background: true })).toBeNull();
  expect(waitingOn("process_manage", { action: "wait", session_id: "proc_1" })).toBe("background job");
  expect(waitingOn("process_manage", { action: "poll", session_id: "proc_1" })).toBeNull();
  expect(waitingOn("tool_call", { calls: [{ name: "process_manage", arguments: { action: "wait", session_id: "proc_1" } }] })).toBe("background job");
});

test("a tool call is kept with what it ran, and the same command with different ids groups as one shape", () => {
  expect(callDetail("terminal", { command: "gh pr checks 12", timeout: 600 })).toEqual({ detail: "gh pr checks 12", timeoutS: 600 });
  expect(callDetail("terminal", { command: "bun run dev", background: true })).toEqual({ detail: "bun run dev", background: true });
  expect(callDetail("skill_view", { name: "github", file_path: "references/auth.md" })).toEqual({ detail: "github/references/auth.md" });
  expect(callDetail("read_file", { path: "/tmp/a.ts", limit: 20 })).toEqual({ detail: "/tmp/a.ts" });
  expect(callDetail("tool_call", { calls: [{ name: "process_manage", arguments: { action: "wait", session_id: "proc_3" } }] })).toEqual({ detail: "process_manage: wait proc_3" });
  expect(callDetail("terminal", { command: "x".repeat(900) }).detail).toHaveLength(500);
  expect(exitCodeOf({ exit_code: 2, output: "boom" })).toBe(2);
  expect(exitCodeOf("plain text")).toBeUndefined();

  const spans = [
    span(1, "model round", 0, 1_000),
    span(1, "tool terminal", 1_000, 4_000, { callId: "c2", detail: "gh pr checks 9841 --watch", isError: true, errorKind: "exit", error: "Process exited with code 1", exitCode: 1 }),
    span(1, "tool terminal", 5_000, 9_000, { callId: "c1", detail: "gh pr checks 12 --watch", isError: false, waitingOn: "ci watch", timeoutS: 600, exitCode: 0 }),
    span(1, "tool read_file", 14_000, 5, { callId: "c3", detail: "/tmp/a.ts", isError: false, inProvider: true }),
  ];
  const rows = callRows([turn(1, 1000, 15_000)], spans);
  expect(rows.map((r) => [r.callId, r.tool, r.ms, r.detail])).toEqual([
    ["c1", "terminal", 9_000, "gh pr checks 12 --watch"],
    ["c2", "terminal", 4_000, "gh pr checks 9841 --watch"],
    ["c3", "read_file", 5, "/tmp/a.ts"],
  ]);
  expect(rows[0]).toMatchObject({ turn: 1, session: "s1", at: 1005, round: 1, failed: false, waitingOn: "ci watch", timeoutS: 600, exitCode: 0, inProvider: false });
  expect(rows[1]).toMatchObject({ failed: true, errorKind: "exit", error: "Process exited with code 1", exitCode: 1 });
  expect(rows[2]).toMatchObject({ inProvider: true });
  expect(callGroups(rows)).toEqual([
    { tool: "terminal", shape: "gh pr checks … --watch", calls: 2, failed: 1, time: { count: 2, p50: 9_000, p90: 9_000, total: 13_000 } },
    { tool: "read_file", shape: "…", calls: 1, failed: 0, time: { count: 1, p50: 5, p90: 5, total: 5 } },
  ]);
});
