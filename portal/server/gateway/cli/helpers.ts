/** Shared CLI helpers: runtime lifecycle, formatting, and secret input. */
import process from "node:process";
import { getRootHome, resolveDatabaseTarget } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { NakoRuntime } from "../runtime.ts";
import { recordDatabaseTarget, upgrade } from "../upgrades.ts";

export class UsageError extends Error {}

export function fail(message: string): never {
  throw new UsageError(message);
}

export function databaseTarget(root: string): string {
  return resolveDatabaseTarget(root);
}

export async function withRuntime<T>(work: (runtime: NakoRuntime) => Promise<T>): Promise<T> {
  const root = getRootHome();
  recordDatabaseTarget(root);
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(databaseTarget(root)) });
  try {
    await upgrade(runtime);
    return await work(runtime);
  } finally {
    await runtime.close();
  }
}

export function printTable(rows: string[][]): void {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  for (const row of rows) console.log(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "));
}

export function when(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

export async function readSecretValue(): Promise<string> {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
  process.stderr.write("value (hidden): ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((done, reject) => {
    let value = "";
    const finish = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") {
          finish();
          done(value);
          return;
        }
        if (char === "\u0003") {
          finish();
          reject(new UsageError("cancelled"));
          return;
        }
        value = char === "\u007f" ? value.slice(0, -1) : value + char;
      }
    };
    process.stdin.on("data", onData);
  });
}

/** What a script piped in, minus its last newline; nothing at a terminal. */
export async function pipedText(): Promise<string> {
  return (process.stdin.isTTY ? "" : await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "");
}
