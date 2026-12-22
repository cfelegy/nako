import { z } from "zod";
import { defineTool, type RegisteredTool } from "./registry.ts";

export type McpSignInHost = {
  /** Opens a browser sign-in for a configured server and returns the page to send the user to. */
  start: (server: string) => Promise<{ authorization_url: string | null; error: string | null }>;
  /** Hands the address the sign-in page sent the browser to back to the open sign-in. */
  finish: (server: string, code: string | null, state: string | null, error: string | null, iss: string | null) => Promise<string>;
};

const OUTCOMES: Record<string, string> = {
  ok: "Signed in. The server's tools are back.",
  failed: "The server turned the sign-in down. Start it again.",
  rejected: "That link was already used. Start the sign-in again.",
  expired: "No open sign-in matches that link (it expired or came from an older start). Start it again.",
};

/** Signs in to an OAuth MCP server from chat: start gives the user a link, finish takes the address they land on. */
export function createMcpSignInTools(host: McpSignInHost): RegisteredTool[] {
  return [
    defineTool({
      name: "mcp_signin",
      description:
        "Sign in to an OAuth MCP server from chat. action 'start' returns a sign-in link to give the user. After they sign in, their browser lands on an address (often http://127.0.0.1:.../callback?code=...&state=..., which may fail to load); when they paste it, call action 'finish' with that whole address as url.",
      parameters: z.object({
        action: z.enum(["start", "finish"]),
        server: z.string().min(1),
        url: z.string().optional(),
      }),
      execute: async ({ action, server, url }) => {
        if (action === "start") {
          const started = await host.start(server);
          if (!started.authorization_url) return { error: started.error || "The server didn't give a sign-in page" };
          return { sign_in_url: started.authorization_url };
        }
        const query = URL.parse(url?.trim() ?? "")?.searchParams;
        if (!query || (!query.get("code") && !query.get("error"))) return { error: "Pass the whole address the sign-in page ended on" };
        const outcome = await host.finish(server, query.get("code"), query.get("state"), query.get("error"), query.get("iss"));
        return outcome === "ok" ? { signed_in: true, message: OUTCOMES.ok } : { signed_in: false, error: OUTCOMES[outcome] ?? OUTCOMES.expired };
      },
    }),
  ];
}
