import { z } from "zod";
import {
  DEFAULT_ERP_API_URL, DEFAULT_ERP_SERVER_NAME, defineModule, documentSettings, erpBaseUrl, erpConfigured, erpProvider,
  scheduleDocuments, type AppConfig, type Delegation, type ModuleActions,
} from "../api.ts";
import { applicationFetch } from "./auth.ts";

const origin = z.string().trim().refine((value) => {
  const url = URL.parse(value);
  return url && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    && value.replace(/\/$/, "") === url.origin;
}, "Enter an HTTPS origin without a path");

const settings = z.object({
  api_url: origin.default(DEFAULT_ERP_API_URL).meta({ label: "API URL", kind: "text" }),
  client_id: z.string().min(1).nullable().default(null).meta({ label: "Client ID", kind: "secret" }),
  client_secret: z.string().min(1).nullable().default(null).meta({ label: "Client secret", kind: "secret" }),
  mcp_enabled: z.boolean().default(true).meta({ label: "MCP tools", kind: "switch" }),
  sync_enabled: z.boolean().default(true).meta({ label: "Sync context documents", kind: "switch" }),
  ...documentSettings.shape,
}).refine((s) => Boolean(s.client_id) === Boolean(s.client_secret), "Select both ERP application secrets");

type Connection = Pick<ModuleActions<z.output<typeof settings>>, "rootHome" | "settings" | "secret">;
type Env = Record<string, string | undefined>;

/** Read the previous connection in place. Never forward a session or legacy headers to an edited URL. */
export function legacyErp(config: AppConfig, home: string, env: Env) {
  const old = config.modules?.drive_sync?.settings;
  const serverName = z.string().regex(/^[\w.-]+$/).catch(DEFAULT_ERP_SERVER_NAME).parse(old?.erp_server);
  const server = config.mcp_servers?.[serverName];
  const docs = erpConfigured(home, env, serverName);
  const apiUrl = (typeof old?.erp_api_url === "string" && old.erp_api_url.trim()) ||
    (!docs && server?.url && URL.parse(server.url)?.origin) || erpBaseUrl(home, env, serverName);
  return { serverName, server, docs, apiUrl: apiUrl.replace(/\/$/, "") };
}

function application(ctx: Connection, check?: Delegation["check"]) {
  const { client_id, client_secret, api_url } = ctx.settings;
  if (client_id === null && client_secret === null) return;
  if (!client_id || !client_secret) throw new Error("Select both ERP application secrets");
  return applicationFetch(ctx.rootHome, new URL(api_url).origin, () => [ctx.secret(client_id), ctx.secret(client_secret)], check);
}

function environment(ctx: Pick<ModuleActions, "env">): Env {
  return {
    NAKO_ERP_TOKEN: ctx.env("NAKO_ERP_TOKEN"),
    NAKO_ERP_API_URL: ctx.env("NAKO_ERP_API_URL"),
    FMS_SESSION_COOKIE_NAME: ctx.env("FMS_SESSION_COOKIE_NAME"),
  };
}

export function erpDocuments(config: AppConfig, rootHome: string, env: Env, secret: Connection["secret"]) {
  const legacy = legacyErp(config, rootHome, env);
  const saved = config.modules?.erp;
  const parsed = settings.parse(saved?.settings ?? { api_url: legacy.apiUrl });
  const apiUrl = new URL(parsed.api_url).origin;
  const auth = application({ settings: parsed, rootHome, secret });
  if (!auth && apiUrl !== legacy.apiUrl) throw new Error("Select application credentials for this ERP URL");
  return erpProvider(rootHome, env, { serverName: legacy.serverName, apiUrl, application: auth });
}

export const erp = defineModule({
  name: "erp",
  title: "ERP",
  settings,
  validate(ctx, config) {
    const s = ctx.settings;
    if (s.client_id || (!s.sync_enabled && !s.mcp_enabled)) return null;
    const legacy = legacyErp(config, ctx.rootHome, environment(ctx));
    const url = new URL(s.api_url).origin;
    if ((s.sync_enabled && (!legacy.docs || legacy.apiUrl !== url)) ||
        (s.mcp_enabled && (!legacy.server?.url || URL.parse(legacy.server.url)?.origin !== url))) {
      return "Select a client ID and client secret for this ERP connection";
    }
    return null;
  },
  mcp(ctx, config, enabled) {
    const { serverName: name, server } = legacyErp(config, ctx.rootHome, environment(ctx));
    if (!enabled || !ctx.settings.mcp_enabled) return { name };
    const fetch = application(ctx);
    if (!fetch) return { name, config: { ...server, enabled: true } };
    const { tools, disabled_tools, deferred, timeout, connect_timeout } = server ?? {};
    return {
      name, fetch, writeFetch: check => application(ctx, check)!, key: JSON.stringify([ctx.settings.client_id, ctx.settings.client_secret]),
      config: {
        url: `${new URL(ctx.settings.api_url).origin}/erp-gpt/mcp`, auth: "header",
        tools, disabled_tools, deferred, timeout, connect_timeout,
      },
    };
  },
  async start(ctx) {
    if (ctx.settings.sync_enabled) {
      const config = await ctx.config();
      scheduleDocuments(ctx, () => erpDocuments(config, ctx.rootHome, environment(ctx), ctx.secret));
    }
    return {};
  },
});
