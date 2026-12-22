import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnRequest } from "../src/agent/runtime.ts";
import { publishTeamFiles } from "../src/tools/team-workspace.ts";

test("Portal publishes only the exact files attached in the answer for this chat", () => {
  const rootHome = mkdtempSync(join(tmpdir(), "team-exports-"));
  try {
    const request = { rootHome, session: { id: "chat", source: "portal" } } as TurnRequest;
    const final = `/team-exports/chat/${crypto.randomUUID()}/report.csv_final.txt`;
    const other = `/team-exports/other/${crypto.randomUUID()}/other.txt`;
    const example = `/team-exports/chat/${crypto.randomUUID()}/example.txt`;
    const files = new Map([final, other, example].map(path => [path, Buffer.from(path)]));
    const reply = ["done", `MEDIA:${final}`, `MEDIA:${other}`, "```", `MEDIA:${example}`, "```"].join("\n");
    publishTeamFiles(request, files, reply);
    expect(readFileSync(join(rootHome, final), "utf8")).toBe(final);
    for (const path of [other, other.replace("/other/", "/chat/"), example]) expect(existsSync(join(rootHome, path))).toBe(false);
  } finally {
    rmSync(rootHome, { recursive: true, force: true });
  }
});
