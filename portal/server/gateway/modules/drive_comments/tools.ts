import { z } from "zod";
import { defineTool, type ModuleActions, type RegisteredTool } from "../api.ts";
import { type CommentSource, driveFileId, watchFile, WatchedFiles } from "./watch.ts";

export function commentTools(ctx: ModuleActions, source: CommentSource): RegisteredTool[] {
  const watched = new WatchedFiles(ctx);
  return [
    defineTool({
      name: "drive_comments_watch",
      description:
        "Assign a Portal chat to a Google Drive file. Mentions and follow-ups elsewhere in Drive get a chat per file. Only requests from the connected Google account start turns. list shows explicit watches; add takes a Drive link or file id and defaults to this chat; remove returns to automatic routing.",
      parameters: z.object({
        action: z.enum(["list", "add", "remove"]),
        file: z.string().optional().describe("Drive link or file id, for add and remove"),
        home: z.string().optional().describe("Portal session id of the home thread; defaults to this chat"),
      }),
      execute: async ({ action, file, home }, call) => {
        if (action === "list") return { files: await watched.list() };
        if (!file) return { error: "Say which file (a Drive link or id)" };
        if (action === "remove") {
          const id = driveFileId(file);
          return { removed: id ? await watched.remove(id) : false };
        }
        const target = home || call.sessionId;
        if (!(await ctx.isThread(target))) return { error: "The home thread has to be a portal chat; pass `home` with a portal session id" };
        return { watching: await watchFile(ctx, source, file, target) };
      },
    }),
  ];
}
