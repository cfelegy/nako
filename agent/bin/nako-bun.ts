#!/usr/bin/env bun
// Installed launchers and the running router use this path across releases.
import { runCli } from "../../portal/server/gateway/cli/main.ts";

export function main(argv: string[]) {
  return runCli(argv, import.meta.path);
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  if (code !== null) process.exit(typeof process.exitCode === "number" && code === 0 ? process.exitCode : code);
}
