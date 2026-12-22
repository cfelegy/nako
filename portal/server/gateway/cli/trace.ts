/** CLI trace inspection commands: list, show, summary, report, and calls. */
import { parseArgs } from "node:util";
import { z } from "zod";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { buildTraceReport, callGroups, type CallRow, callRows, type TraceReport } from "../../../../agent/src/trace-report.ts";
import { fail, printTable, when, withRuntime } from "./helpers.ts";

function ms(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

function attrText(attrs: string | null): string {
  if (!attrs) return "";
  return Object.entries(JSON.parse(attrs) as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join(" ");
}

function pct(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

type CallFilters = { session?: string; source?: string; days?: string; tool?: string; "min-ms"?: string; failed?: boolean; waiting?: boolean };

/** The tool calls of recent turns that pass the command's filters, slowest first. */
async function selectCalls(store: SessionStore, filters: CallFilters): Promise<CallRow[]> {
  const days = z.coerce.number().positive().parse(filters.days ?? "7");
  const minMs = z.coerce.number().min(0).parse(filters["min-ms"] ?? "0");
  const turns = await store.listTraces({ accountId: "default", sessionId: filters.session, source: filters.source, since: Date.now() / 1000 - days * 86_400, limit: 1_000_000 });
  const rows = callRows(turns, await store.traceSpans(turns.map((t) => t.id)));
  return rows.filter((row) => row.ms >= minMs && (!filters.tool || row.tool === filters.tool) && (!filters.failed || row.failed) && (!filters.waiting || row.waitingOn !== undefined));
}

function printCalls(rows: CallRow[], options: { group: boolean; json: boolean; limit: number }): void {
  if (options.group) {
    const groups = callGroups(rows).slice(0, options.limit);
    if (options.json) return console.log(JSON.stringify(groups));
    return printTable([
      ["TOOL", "CALLS", "FAILED", "TOTAL", "P50", "P90", "COMMAND SHAPE"],
      ...groups.map((g) => [g.tool, String(g.calls), String(g.failed), `${(g.time.total / 60_000).toFixed(1)}m`, ms(g.time.p50), ms(g.time.p90), g.shape]),
    ]);
  }
  const shown = rows.slice(0, options.limit);
  if (options.json) return console.log(JSON.stringify(shown));
  printTable([
    ["TURN", "WHEN", "TOOL", "TIME", "RESULT", "WHAT IT RAN"],
    ...shown.map((r) => [String(r.turn), when(r.at), r.tool, ms(r.ms),
      [r.failed ? `failed${r.errorKind ? ` (${r.errorKind})` : ""}` : "ok", r.waitingOn ? `waited: ${r.waitingOn}` : ""].filter(Boolean).join(", "), r.detail.replaceAll(/\s+/g, " ").slice(0, 110)]),
  ]);
}

function printTraceReport(report: TraceReport, days: number): void {
  console.log(`${report.turns} turns in the last ${days} day(s): ${ms(report.turnTime.p50)} median, ${ms(report.turnTime.p90)} p90, ${(report.turnTime.total / 3_600_000).toFixed(1)}h total`);
  console.log("\nWHERE A TURN'S TIME GOES");
  printTable([
    ["PHASE", "SHARE", "TOTAL", "P50/TURN", "P90/TURN"],
    ...report.phases.map((p) => [p.phase, pct(p.share), `${(p.total / 60_000).toFixed(1)}m`, ms(p.perTurn.p50), ms(p.perTurn.p90)]),
  ]);
  console.log("\nBY CHAT TYPE AND MODEL (first reply = turn start to the model's first output)");
  printTable([
    ["SOURCE", "MODEL", "TURNS", "TURN P50", "TURN P90", "FIRST REPLY P50", "FIRST REPLY P90"],
    ...report.groups.map((g) => [g.source, g.model, String(g.turn.count), ms(g.turn.p50), ms(g.turn.p90), ms(g.firstToken.p50), ms(g.firstToken.p90)]),
  ]);
  console.log("\nTASKS (a request plus the turns that only continue it)");
  printTable([
    ["SOURCE", "TASKS", "START TO END P50", "P90", "WORKING P50", "P90", "TURNS P90"],
    ...report.tasks.map((t) => [t.source, String(t.wall.count), ms(t.wall.p50), ms(t.wall.p90), ms(t.working.p50), ms(t.working.p90), String(t.turns.p90)]),
  ]);
  if (report.waits.length) {
    console.log("\nSLEEPING AND POLLING (tool calls that only waited)");
    printTable([
      ["WAITED ON", "CALLS", "TOTAL", "P50", "P90"],
      ...report.waits.map((w) => [w.on, String(w.calls), `${(w.time.total / 60_000).toFixed(1)}m`, ms(w.time.p50), ms(w.time.p90)]),
    ]);
  }
  const scans = report.skillSearchTimeouts;
  console.log(`\nDisk-wide skill searches that timed out (identifiable commands): ${scans.count}, ${(scans.total / 60_000).toFixed(1)}m`);
  console.log("\nTOOL CALLS THAT FAILED (arguments = a badly formed call, exit = a command or script failed, upstream = an outside service, tool = the tool reported an error)");
  for (const t of report.tools.filter((tool) => tool.failed > 0)) {
    const kinds = Object.entries(t.kinds).toSorted((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind} ${n}`).join(", ");
    console.log(`${t.tool}: ${t.failed} of ${t.calls} (${pct(t.failed / t.calls)}): ${kinds}`);
    for (const r of t.reasons) console.log(`    ${r.count}x ${r.reason}`);
  }
}

export async function traceCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      session: { type: "string" }, limit: { type: "string" }, days: { type: "string" }, source: { type: "string" }, tool: { type: "string" },
      "min-ms": { type: "string" }, failed: { type: "boolean" }, waiting: { type: "boolean" }, group: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  const [sub = "list", id] = positionals;
  await withRuntime(async (runtime) => {
    const store = runtime.store;
    if (sub === "report") {
      const days = z.coerce.number().positive().parse(values.days ?? "7");
      const turns = await store.listTraces({ accountId: "default", sessionId: values.session, source: values.source, since: Date.now() / 1000 - days * 86_400, limit: 1_000_000 });
      if (turns.length === 0) return console.log("no traced turns in that window");
      return printTraceReport(buildTraceReport(turns, await store.traceSpans(turns.map((t) => t.id))), days);
    }
    if (sub === "calls") return printCalls(await selectCalls(store, values), { group: Boolean(values.group), json: Boolean(values.json), limit: z.coerce.number().int().positive().parse(values.limit ?? "40") });
    if (sub === "show") {
      const turnId = z.coerce.number().int().positive().parse(id);
      const turn = (await store.db.selectFrom("turn_traces").selectAll().where("id", "=", turnId).where("profile", "=", "default").executeTakeFirst()) ?? fail(`No traced turn ${turnId}`);
      console.log(`turn ${turn.id}  ${when(Number(turn.started_at))}  ${turn.session_id}  ${ms(Number(turn.duration_ms))}  ${turn.status ?? turn.outcome}  ${turn.provider ?? ""}/${turn.model ?? ""}`);
      console.log(`  ${turn.rounds} rounds, ${turn.history_messages} history messages, ${turn.input_tokens} in / ${turn.output_tokens} out tokens, ${turn.cache_read_tokens} cache read, loop lag max ${ms(Number(turn.max_loop_lag_ms))}${turn.error ? `\n  error: ${turn.error}` : ""}`);
      printTable((await store.traceSpans([turnId])).map((s) => [
        `  r${s.round}`, `+${ms(s.start_ms)}`, s.name, ms(s.duration_ms), s.count > 1 ? `x${s.count} max ${ms(s.max_ms ?? 0)}` : "", attrText(s.attrs),
      ]));
      return;
    }
    const limit = z.coerce.number().int().positive().parse(values.limit ?? (sub === "summary" ? "200" : "20"));
    const turns = await store.listTraces({ accountId: "default", sessionId: values.session, limit });
    if (turns.length === 0) {
      console.log("no traced turns yet");
      return;
    }
    if (sub === "list") {
      printTable([
        ["TURN", "WHEN", "SESSION", "TIME", "ROUNDS", "MSGS", "STATUS", "MODEL"],
        ...turns.toReversed().map((t) => [String(t.id), when(t.started_at), t.session_id, ms(t.duration_ms), String(t.rounds), String(t.history_messages), t.status ?? t.outcome, t.model ?? ""]),
      ]);
      return;
    }
    if (sub !== "summary") fail("trace [list|summary|report|calls|show <turn>] [--session <id>] [--limit <n>]");
    const spans = await store.traceSpans(turns.map((t) => t.id));
    const turnTime = turns.reduce((n, t) => n + t.duration_ms, 0);
    const steps = new Map<string, { durations: number[]; total: number; count: number }>();
    for (const s of spans) {
      const step = steps.get(s.name) ?? { durations: [], total: 0, count: 0 };
      step.durations.push(s.duration_ms / s.count);
      step.total += s.duration_ms;
      step.count += s.count;
      steps.set(s.name, step);
    }
    const lags = turns.map((t) => t.max_loop_lag_ms).toSorted((a, b) => a - b);
    console.log(`${turns.length} turns, ${ms(turnTime)} total, ${ms(turnTime / turns.length)} average, worst event-loop stall ${ms(lags.at(-1) ?? 0)}`);
    printTable([
      ["STEP", "SHARE", "CALLS", "P50", "P90", "MAX"],
      ...[...steps.entries()]
        .toSorted((a, b) => b[1].total - a[1].total)
        .map(([name, st]) => {
          const sorted = st.durations.toSorted((a, b) => a - b);
          return [name, `${((st.total / turnTime) * 100).toFixed(1)}%`, String(st.count), ms(percentile(sorted, 0.5)), ms(percentile(sorted, 0.9)), ms(sorted.at(-1) ?? 0)];
        }),
    ]);
  });
}
