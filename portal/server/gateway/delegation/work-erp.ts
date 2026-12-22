import type { ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { DEFAULT_ERP_API_URL, DEFAULT_ERP_SERVER_NAME } from "../docs/erp.ts";
import type { FetchLike } from "../docs/http.ts";
import type { Delegation } from "./types.ts";

const url = `${DEFAULT_ERP_API_URL}/erp-gpt/mcp`;

export class ErpReconnect extends Error {
  constructor() { super("ERP access denied. Reconnect the ERP in Portal's connected accounts. Do not retry with another account."); }
}

// The MCP endpoint authenticates the session. The underlying ERP route can also
// deny a tool call, returned as a JSON text block in a successful RPC response.
async function erpStatus(response: Response): Promise<number> {
  if (response.status !== 200 || !response.headers.get("content-type")?.includes("application/json")) return response.status;
  const rpc = await response.clone().json() as { result?: { isError?: boolean; content?: { text?: string }[] } };
  const text = rpc.result?.isError && rpc.result.content?.[0]?.text;
  if (text) {
    try { return JSON.parse(text)?.status ?? response.status; } catch { /* Not an ERP route response. */ }
  }
  return response.status;
}

export function workErp(ctx: Delegation, authorize: () => Promise<string>, reject: (token: string) => Promise<void>, name = DEFAULT_ERP_SERVER_NAME): ModuleMcpServer {
  const transport = (checkWrite?: Delegation["check"]): FetchLike => async (target, init) => {
    if (String(target) !== url) throw Error("Unexpected ERP endpoint");
    const token = await authorize().catch(() => null);
    if (!token) throw new ErpReconnect();
    if (checkWrite && checkWrite !== ctx.check) await checkWrite();
    await ctx.check();
    init?.signal?.throwIfAborted();
    const source = new Headers(init?.headers);
    const headers = new Headers({ authorization: `Bearer ${token}` });
    for (const key of ["accept", "content-type", "mcp-protocol-version", "mcp-session-id"]) {
      const value = source.get(key);
      if (value) headers.set(key, value);
    }
    const response = await fetch(url, {
      method: init?.method, body: init?.body, signal: init?.signal, headers, redirect: "error", proxy: false, verbose: false,
    });
    if (!response.ok) await response.body?.cancel();
    const code = await erpStatus(response);
    if (code === 401 || code === 403) {
      if (code === 401) await reject(token).catch(() => {});
      throw new ErpReconnect();
    }
    return response.ok ? response : new Response(null, { status: response.status });
  };
  return { name, config: { url, auth: "header" }, fetch: transport(), writeFetch: transport };
}
