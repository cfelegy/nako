import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasMediaLine, TEAM_EXPORT } from "../transcript/media.ts";
import { platformChat, type TurnRequest } from "../agent/runtime.ts";

// Only publish bytes staged for an owner-request handback. Never resolve paths from untrusted text.
export function publishTeamFiles(request: TurnRequest, files: Map<string, Buffer<ArrayBuffer>>, reply: string) {
  for (const [path, bytes] of files) {
    const match = TEAM_EXPORT.exec(path);
    if (match?.[1] !== request.session.id || !hasMediaLine(reply, path)) files.delete(path);
    else if (request.session.source === "portal") {
      const root = join(request.rootHome, "team-exports", request.session.id);
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const dir = join(root, match[2]!);
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, match[3]!), bytes, { flag: "wx", mode: 0o600 });
    }
  }
  return platformChat(request.session.source) && files.size ? files : undefined;
}
