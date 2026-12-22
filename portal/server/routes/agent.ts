/** Agent-backed reads and controls that do not hold hub state: usage, timings, gateway logs, docs, desktops. */
import type { AgentCall } from "../agent-link.ts";
import { ModelOptionsQuery } from "../contracts/models.ts";
import { ErrorsQuery, GatewayContextQuery, GatewayLogQuery, GatewayMessageQuery, TimingsQuery, UsageQuery, UsageResetRequest } from "../contracts/operations.ts";
import { BadRequestError, isRecord } from "../errors.ts";
import { HttpError, httpError, json, readBody, readJson, readQuery, requireLogin, type Handler, type Origin } from "../reply.ts";
import { ChatDesktopQuery, CreateDesktop, DesktopRequest, DesktopStream, DocAssetQuery, DocItemQuery, DocsSearchQuery } from "../contracts/workspace.ts";
import type { Store } from "../store/store.ts";
import { fileResponse } from "./static.ts";

const MAX_SAFE = 2 ** 53;
const ASCII_DECIMAL = /^[0-9]+$/;
const SAFE_DOC_ASSET_NAME = /^[A-Za-z0-9._-]+$/;
const DOC_ASSET_CACHE = "private, max-age=86400";

const quoteFilename = (name: string) =>
  Array.from(Buffer.from(name, "utf8"), (b) =>
    /[A-Za-z0-9_.\-~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");

function parseCursor(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : -1;
}

export function agentRoutes(store: Store, origin: Origin, call: AgentCall): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const signedIn = (request: Request) => requireLogin(store, request, cookie);

  async function timings(method: string, ...args: unknown[]) {
    try {
      return await call(method, ...args);
    } catch (error) {
      if (error instanceof BadRequestError) throw httpError(404, "This Nako records no turn timing");
      throw error;
    }
  }

  async function desktopAction(request: Request, method: "desktop_open" | "desktop_stop" | "desktop_purge", name: string) {
    signedIn(request);
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw httpError(400, "Invalid desktop name");
    return json(await call(method, name));
  }

  return {
    "GET /api/model/options": async (request) => {
      signedIn(request);
      const params = readQuery(request, ModelOptionsQuery);
      const provider = params.provider ?? "", model = params.model ?? "";
      if (!provider || !model) throw new HttpError(new Response("Pick a provider and model", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } }));
      return json(await call("model_options", provider, model));
    },
    "GET /api/usage": async (request) => {
      signedIn(request);
      const { provider } = readQuery(request, UsageQuery);
      const providers = provider ? await call("usage", provider) : await call("usage");
      if (providers === null || providers === undefined) throw httpError(404, "model-controls is not enabled");
      return json({ providers });
    },
    "POST /api/usage/reset": async (request) => {
      signedIn(request);
      const raw = await readJson(request);
      const provider = isRecord(raw) && typeof raw.provider === "string" ? raw.provider.trim() : "";
      if (!provider) throw httpError(400, "Pick a provider");
      const parsed = UsageResetRequest.safeParse(raw);
      if (!parsed.success) {
        throw httpError(400, parsed.error.issues.some((issue) => issue.path[0] === "force") ? "Reset confirmation must be true or false" : "Invalid usage reset request");
      }
      const { account = "", force, grant = "" } = parsed.data;
      const args = grant ? [provider, account, force ?? false, grant] : [provider, account, force ?? false];
      const result = await call("use_reset", ...args);
      if (result === null || result === undefined) throw httpError(404, "usage resets are not supported");
      if (!isRecord(result)) throw new TypeError("use_reset answered something other than an object");
      const message = typeof result.message === "string" ? result.message : "";
      if (!result.redeemed) throw httpError(400, message || "Could not redeem reset");
      const providers = await call("usage");
      return json({ message, providers: providers ?? [] });
    },
    "GET /api/errors": async (request) => {
      signedIn(request);
      const params = readQuery(request, ErrorsQuery);
      const raw = params.before;
      if (raw !== undefined && (!ASCII_DECIMAL.test(raw) || raw.length > 16 || !(Number(raw) > 0 && Number(raw) < MAX_SAFE))) {
        throw httpError(400, "Invalid error cursor");
      }
      const before = raw ? Number(raw) : null;
      const shell = params.shell !== "0";
      return json(await (shell ? call("agent_errors", before) : call("agent_errors", before, false)));
    },
    "GET /api/timings": async (request) => {
      signedIn(request);
      const params = readQuery(request, TimingsQuery);
      const session = params.session || null;
      const before = parseCursor(params.before);
      if ((session && Array.from(session).length > 200) || (before !== null && !(before > 0 && before < MAX_SAFE))) {
        throw httpError(400, "Invalid timings request");
      }
      return json(await timings("turn_timings", session, before));
    },
    "GET /api/timings/{turn}": async (request, params) => {
      signedIn(request);
      const raw = params.turn!;
      if (!ASCII_DECIMAL.test(raw) || raw.length > 16) throw httpError(400, "Invalid turn");
      const turn = await timings("turn_timeline", Number(raw));
      if (turn === null || turn === undefined) throw httpError(404, "No timing saved for that turn");
      return json(turn);
    },
    "GET /api/gateway/log": async (request) => {
      signedIn(request);
      const params = readQuery(request, GatewayLogQuery);
      const filters: Record<string, unknown> = {};
      for (const name of ["platform", "channel", "user", "kind", "text"] as const) {
        const values = (params[name] ?? []).filter(Boolean);
        if (values.length === 0) continue;
        if (values.some((value) => value.length > 200) || values.length > 100) throw httpError(400, "Invalid gateway log request");
        filters[name] = name === "platform" || name === "user" ? values : values[0];
      }
      if (params.to === "nako") filters.to = true;
      const before = parseCursor(params.before);
      if (before !== null && !(before > 0 && before < MAX_SAFE)) throw httpError(400, "Invalid gateway log request");
      if (before !== null) filters.before = before;
      return json(await call("gateway_log", filters));
    },
    "GET /api/gateway/filters": async (request) => {
      signedIn(request);
      return json(await call("gateway_filters"));
    },
    "GET /api/gateway/message": async (request) => {
      signedIn(request);
      const params = readQuery(request, GatewayMessageQuery);
      const platform = params.platform || "", channel = params.channel || "", message = params.message || "";
      if (!/^[a-z]{1,20}$/.test(platform) || !channel || channel.length > 200 || !message || message.length > 200) {
        throw httpError(400, "Invalid message request");
      }
      try {
        return json(await call("gateway_message", platform, channel, message));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No message with that id");
        throw error;
      }
    },
    "GET /api/gateway/context": async (request) => {
      signedIn(request);
      const params = readQuery(request, GatewayContextQuery);
      const platform = params.platform || "", channel = params.channel || "", message = params.message || "";
      const dir = params.dir || "around";
      if (!/^[a-z]{1,20}$/.test(platform) || !channel || channel.length > 200 || !message || message.length > 200 || !/^(around|older|newer)$/.test(dir)) {
        throw httpError(400, "Invalid context request");
      }
      try {
        return json(await call("gateway_context", platform, channel, message, dir));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No message with that id");
        throw error;
      }
    },
    "GET /api/commands": async (request) => {
      signedIn(request);
      return json(await call("commands"));
    },
    "GET /api/sessions/{session}/desktops": async (request, params) => {
      signedIn(request);
      const { preview } = readQuery(request, ChatDesktopQuery);
      return json(await call("chat_desktops", params.session!, preview === "1"));
    },
    "GET /api/desktops": async (request) => {
      signedIn(request);
      return json(await call("desktops"));
    },
    "POST /api/desktops": async (request) => {
      signedIn(request);
      const name = (await readBody(request, CreateDesktop, "Invalid desktop name")).name.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw httpError(400, "Invalid desktop name");
      return json(await call("desktop_open", name, true));
    },
    "POST /api/desktops/{name}/view": async (request, params) => {
      signedIn(request);
      return json(await call("desktop_view", params.name!, await readBody(request, DesktopRequest, "Invalid desktop request")));
    },
    "POST /api/desktops/{name}/video": async (request, params) => {
      signedIn(request);
      const { ticket } = await readBody(request, DesktopStream);
      const next = async () => {
        // Keep the HTTP stream open while the viewer has paused capture.
        let video: string;
        do {
          request.signal.throwIfAborted();
          const result = await call("desktop_view", params.name!, { action: "video", ticket });
          signedIn(request);
          if (!isRecord(result) || typeof result.video !== "string") throw new BadRequestError("Desktop video unavailable");
          video = result.video;
          if (!video) await Bun.sleep(500);
        } while (!video);
        const packet = Buffer.from(video, "base64");
        const record = Buffer.allocUnsafe(4 + packet.length);
        record.writeUInt32LE(packet.length);
        packet.copy(record, 4);
        return record;
      };
      const first = await next();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(first); },
        async pull(controller) {
          try {
            controller.enqueue(await next());
          } catch (error) {
            controller.error(error);
          }
        },
      }), { headers: { "Content-Type": "application/octet-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store" } });
    },
    "POST /api/desktops/{name}/start": async (request, params) => desktopAction(request, "desktop_open", params.name!),
    "POST /api/desktops/{name}/stop": async (request, params) => desktopAction(request, "desktop_stop", params.name!),
    "POST /api/desktops/{name}/purge": async (request, params) => desktopAction(request, "desktop_purge", params.name!),
    "GET /api/docs": async (request) => {
      signedIn(request);
      return json(await call("docs_list"));
    },
    "GET /api/docs/search": async (request) => {
      signedIn(request);
      const params = readQuery(request, DocsSearchQuery);
      const q = (params.q ?? "").trim();
      if (q.length > 500) throw httpError(400, "Search query is too long");
      const rawLimit = params.limit;
      if (rawLimit !== undefined && (!ASCII_DECIMAL.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50)) {
        throw httpError(400, "Invalid search limit");
      }
      return json(await call("docs_search", q, rawLimit ? Number(rawLimit) : 30));
    },
    "GET /api/docs/item": async (request) => {
      signedIn(request);
      const params = readQuery(request, DocItemQuery);
      const id = (params.id ?? "").trim();
      const tab = params.tab?.trim() || null;
      if (!id || id.length > 500 || (tab && tab.length > 200)) {
        throw httpError(400, "Invalid document request");
      }
      try {
        return json(await call("docs_read", id, tab));
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No document with that id");
        throw error;
      }
    },
    "GET /api/docs/asset": async (request) => {
      signedIn(request);
      const params = readQuery(request, DocAssetQuery);
      const id = (params.id ?? "").trim();
      const name = (params.name ?? "").trim();
      const download = params.download === "1";
      if (!id || id.length > 500 || !name || name.length > 120 || name === "." || name === ".." || !SAFE_DOC_ASSET_NAME.test(name)) {
        throw httpError(400, "Invalid document asset request");
      }
      let asset: unknown;
      try {
        asset = await call("docs_asset", id, name);
      } catch (error) {
        if (error instanceof BadRequestError) throw httpError(404, "No document asset with that id");
        throw error;
      }
      if (!isRecord(asset)) throw httpError(404, "No document asset with that id");
      const filePath = typeof asset.path === "string" ? asset.path : "";
      const contentType = typeof asset.content_type === "string" && asset.content_type ? asset.content_type : "application/octet-stream";
      const filename = typeof asset.filename === "string" && asset.filename ? asset.filename : name;
      if (!filePath) throw httpError(404, "No document asset with that id");
      const plain = Array.from(filename, (c) => (c.codePointAt(0)! >= 32 && c.codePointAt(0)! < 127 && c !== '"' && c !== "\\" ? c : "_")).join("");
      const disposition = download ? "attachment" : "inline";
      return fileResponse(request, filePath, {
        "Content-Type": contentType,
        "Content-Disposition": `${disposition}; filename="${plain}"; filename*=UTF-8''${quoteFilename(filename)}`,
        "Cache-Control": DOC_ASSET_CACHE,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      });
    },
  };
}
