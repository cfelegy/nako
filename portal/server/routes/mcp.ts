/** Settings > MCP servers: read, write, test, and OAuth callback routes. */
import { LinkConnectionError } from "../../protocol/portal-peer.ts";
import { McpEnabled, McpInstall, McpOauthCallbackQuery, McpServerSpec, McpToolSelection } from "../contracts/settings.ts";
import { privateWrite } from "../errors.ts";
import type { Hub } from "../hub/api.ts";
import { json, readBody, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import type { Store } from "../store/store.ts";

type McpHub = Pick<Hub, "connected" | "backend" | "mcpChange" | "mcpSignin">;

const CALLBACK_PAGES: Record<string, [string, string, number]> = {
  ok: ["Signed in", "You can close this tab and go back to Nako.", 200],
  failed: ["Sign-in didn't finish", "The server said no. Go back to Nako and try again.", 400],
  rejected: ["Sign-in already used", "This link was already used. Go back to Nako and try again.", 409],
  expired: ["Sign-in expired", "Go back to Nako and start it again.", 404],
};

function quote(name: string) {
  return encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function mcpRoutes(store: Store, origin: Origin, hub: McpHub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const auth = (handler: Handler): Handler => (request, params) => {
    requireLogin(store, request, cookie);
    return handler(request, params);
  };
  const online = () => {
    if (!hub.connected) throw new LinkConnectionError("offline");
    return hub;
  };

  return {
    "GET /api/mcp": auth(async () => {
      const listed = await hub.backend("mcp_servers");
      if (listed === null) return json({ error: "This agent can't run MCP servers" }, 404);
      return json(listed);
    }),
    "GET /api/mcp/catalog": auth(async () => json(await hub.backend("mcp_catalog"))),
    "POST /api/mcp/catalog/{name}/install": auth(async (request, { name }) => {
      const { env } = await readBody(request, McpInstall);
      return json(await privateWrite(() => online().mcpChange("mcp_install", name, env ?? {}), env ?? null));
    }),
    "POST /api/mcp/servers": auth(async (request) => {
      const body = await readBody(request, McpServerSpec, "bad server");
      return json(await privateWrite(() => online().mcpChange("mcp_add", body), body.token, body.env));
    }),
    "POST /api/mcp/servers/{name}/enabled": auth(async (request, { name }) => {
      const { enabled } = await readBody(request, McpEnabled);
      await online().mcpChange("mcp_set_enabled", name, enabled);
      return json({ ok: true });
    }),
    "POST /api/mcp/servers/{name}/remove": auth(async (_request, { name }) => {
      await online().mcpChange("mcp_remove", name);
      return json({ ok: true });
    }),
    "POST /api/mcp/servers/{name}/tools": auth(async (request, { name }) => {
      const { tools, on } = await readBody(request, McpToolSelection, "bad tool list");
      await online().mcpChange("mcp_set_tools", name, tools, on);
      return json({ ok: true });
    }),
    "POST /api/mcp/servers/{name}/test": auth(async (_request, { name }) => json(await hub.backend("mcp_test", name))),
    "POST /api/mcp/servers/{name}/signin": auth(async (_request, { name }) => {
      const redirect = `${origin.origin}/api/mcp/oauth/callback/${quote(name!)}`;
      return json(await online().mcpChange("mcp_start_signin", name, redirect));
    }),
    "GET /api/mcp/signin/{flow}": auth(async (_request, { flow }) => json(await online().mcpSignin(flow))),
    "POST /api/mcp/signin/{flow}/cancel": auth(async (_request, { flow }) => {
      await online().mcpChange("mcp_cancel_signin", flow);
      return json({ ok: true });
    }),
    // OAuth redirect returns from an external IdP, so the one-time flow state is the check (no session cookie).
    "GET /api/mcp/oauth/callback/{name}": async (request, params) => {
      const { code, state, error, iss } = readQuery(request, McpOauthCallbackQuery);
      const outcome = await hub.backend("mcp_oauth_callback", params.name, code ?? null, state ?? null, error ?? null, iss ?? null);
      const [title, line, status] = (typeof outcome === "string" && Object.hasOwn(CALLBACK_PAGES, outcome) ? CALLBACK_PAGES[outcome] : CALLBACK_PAGES.expired)!;
      const html = `<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>${title}</title><body style='font:15px system-ui;margin:3rem auto;max-width:28rem;padding:0 1rem'><h1 style='font-size:20px'>${title}</h1><p>${line}</p>`;
      return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  };
}
