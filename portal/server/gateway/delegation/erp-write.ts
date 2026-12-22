import { createHash } from "node:crypto";
import { z } from "zod";
import type { Delegation } from "./types.ts";
import { ErpReconnect } from "./work-erp.ts";

const pending = z.object({
  status: z.literal(202),
  body: z.object({ success: z.literal(true), data: z.object({ approvalId: z.uuid(), status: z.literal("PENDING") }) }),
});
const saved = z.object({
  status: z.literal([200, 201]),
  body: z.object({ success: z.literal(true), data: z.unknown().nonoptional() }),
});
const writeReceipt = z.discriminatedUnion("status", [pending, saved]);
const savedDocument = z.object({ id: z.uuid(), revision: z.number() });
const documentReceipt = z.object({ status: z.literal([200, 201]), body: z.object({ data: savedDocument }) });
const editReceipt = savedDocument.extend({ saved: z.literal(true) });
const uncertain = { error: "ERP outcome uncertain. Reconcile records and approvals; do not retry." };

export function isErpWrite(tool: string, args: Record<string, unknown>) {
  if (tool === "edit_context") return args.preview !== true;
  return ["write", "write_context", "share_context", "link_context"].includes(tool);
}

// Match the listener's wire request, not the tool alias, caller or chat. Object order
// and fresh transport IDs don't change the intent. Array order and amounts do.
function deliveryKey(origin: string, { method, path, query, body }: Record<string, unknown>) {
  // Reserve invoice creation by normalized reference across chats, even if other fields change.
  if (method === "POST" && path === "/payable-invoices") {
    const invoice = z.object({ reference: z.string().trim().min(1) }).safeParse(body);
    if (invoice.success) return `erp:invoice:${invoice.data.reference.toUpperCase()}`;
  }
  const params = Object.fromEntries(Object.entries(query ?? {}).map(([key, value]) => [key, String(value)]));
  const request = JSON.stringify([origin, method, path, params, body], (key, value) => {
    if (key === "operationId" || key === "idempotencyKey") return;
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).toSorted().map(k => [k, value[k]]));
  });
  return `erp:write:${createHash("sha256").update(request).digest("hex")}`;
}

// These reporting calls use POST for a request body, not a change. Match concrete
// routes only: caller-supplied operation names are not evidence of a read.
function reportingCall({ method, path }: Record<string, unknown>) {
  if (typeof path !== "string") return;
  const [, resource, id, action, ...extra] = path.split("/");
  if (!path.startsWith("/") || extra.length) return;
  if (method === "POST" && (path === "/erp-datasets/preview" || path === "/erp-widgets/looks")) return "read";
  if (!["erp-datasets", "erp-widgets", "erp-dashboards"].includes(resource)) return;
  if (method === "POST" && id === undefined) return "save";
  if (!z.uuid().safeParse(id).success) return;
  if (method === "PUT" && action === undefined) return "save";
  if (method !== "POST") return;
  if (resource === "erp-datasets" && ["rows", "groups"].includes(action)) return "read";
  if (resource === "erp-widgets" && ["data", "page", "export", "column-values", "groups"].includes(action)) return "read";
}

// Keep a global hold until a save is acknowledged, and a permanent
// receipt per human event. A late replay must not overwrite a newer change.
async function reserve(ctx: Delegation, key: string, value: string, event?: string) {
  const { store } = ctx.runtime;
  if (event) {
    const once = `${key}:${createHash("sha256").update(event).digest("hex")}`;
    const fresh = await store.db.insertInto("kv").values({ key: once, value: "1" })
      .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
    if (!fresh) return false;
    const previous = await store.getKv(key);
    if (previous !== null) {
      if (![200, 201].includes(JSON.parse(previous).status)) return false;
      return store.db.updateTable("kv").set({ value }).where("key", "=", key).where("value", "=", previous).returning("key").executeTakeFirst();
    }
  }
  return store.db.insertInto("kv").values({ key, value })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
}

// Context tools have no method/path arguments. A whole-document save is also
// available through write; use the same reservation for both forms.
function contextRequest(tool: string, args: Record<string, unknown>) {
  if (tool !== "write_context") return { method: tool, body: args };
  const { id, ...body } = args;
  return id === undefined ? { method: "POST", path: "/erp-context", body } : { method: "PUT", path: `/erp-context/${id}`, body };
}

function receiptFor(tool: string, value: unknown) {
  if (tool === "write_context") return documentReceipt.parse(value);
  if (tool === "edit_context") {
    editReceipt.parse(value);
    return { status: 200 as const };
  }
  return writeReceipt.parse(value);
}

export async function deliverErpWrite(ctx: Delegation, origin: string, args: Record<string, unknown>, send: () => Promise<unknown>, tool = "write") {
  const { store } = ctx.runtime;
  await (ctx.checkWrite ?? ctx.check)();
  const context = tool !== "write";
  const kind = context ? "save" : reportingCall(args);
  if (kind === "read") return send();
  const key = deliveryKey(origin, context ? contextRequest(tool, args) : args);
  const intent = { requester: ctx.requester, session: ctx.sessionId, origin, ...(context ? { tool } : { args }) };
  const value = JSON.stringify(intent);
  if (!await reserve(ctx, key, value, kind === "save" ? ctx.eventId : undefined)) return uncertain;
  try {
    const result = await send();
    if (typeof result !== "string") return uncertain;
    const receipt = receiptFor(tool, JSON.parse(result));
    const approvalId = receipt.status === 202 ? receipt.body.data.approvalId : undefined;
    await store.setKv(key, JSON.stringify({ ...intent, status: receipt.status, approvalId }));
    return result;
  } catch (error) {
    // A refused login is not an ambiguous delivery. Don't hold the global
    // reservation against other members or a later request after reconnecting.
    const cause = error instanceof Error && error.cause instanceof ErpReconnect ? error.cause : error;
    if (!(cause instanceof ErpReconnect)) return uncertain;
    await store.db.deleteFrom("kv").where("key", "=", key).where("value", "=", value).execute();
    return { error: cause.message };
  }
}
