/** Workspace JSON shared with Rune: chat search, desktops, environments, machine load, release updates and docs. */
import { z } from "zod";
import { DesktopReply, DesktopRequest } from "../gateway/desktops/request.ts";
export { AccountChoice, AccountPointer, DesktopInput, DesktopReply, DesktopRequest, SkydiveActivity, SkydiveAnnotation, SkydiveAnnotations, SkydiveCommand, SkydiveCursor, SkydiveCursorDriver, SkydivePoint, SkydiveState, SkydiveStatus } from "../gateway/desktops/request.ts";

const text = z.string();
const flag = z.boolean();
const time = z.number();

export const SearchQuery = z.object({ q: text.optional() });
export const SearchHit = z.object({ id: text, title: text, snippet: text, archived: flag, snoozed_until: time.nullable(), at: time });

export const DesktopState = z.enum(["running", "starting", "stopped"]);
export const DesktopStream = z.object({ ticket: text });
export const CreateDesktop = z.object({ name: text });
export const OpenedDesktop = z.object({
  name: text, state: DesktopState, since: time.nullable(), viewer: text, cdp: text, owner: text.nullable(),
});
export const DesktopInfo = OpenedDesktop.extend({
  instance: text.optional(), owner_chat: text.nullable(), task: text.optional(), stack: text.optional(), preview: text.optional(),
});

export const ChatDesktopQuery = z.object({ preview: text.optional() });
export const ChatDesktops = z.object({ rows: DesktopInfo.array(), active: text.nullable() });

export const EnvironmentStatus = z.enum(["running", "starting", "partial", "stopped"]);
export const EnvLink = z.object({ label: text, url: text });
export const EnvironmentItem = z.object({
  name: text, status: EnvironmentStatus, links: EnvLink.array(), memory: z.number().optional(), detail: text.optional(), session: text.optional(),
});
export const EnvironmentsData = z.object({ title: text, environments: EnvironmentItem.array(), links: EnvLink.array(), can_stop: flag });
export const EnvironmentStopped = z.object({ stopped: text });

export const MemoryLoad = z.object({ used: z.number(), total: z.number(), percent: z.number() });
export const CpuLoad = z.object({ percent: z.number().nullable() });
export const MachineLoad = z.object({ memory: MemoryLoad, cpu: CpuLoad, warn_at: z.number() });

export const ReleaseQuery = z.object({ check: text.optional() });
export const ServerReleaseState = z.object({
  installed: text.nullable(), latest: text.nullable(), available: flag, updating: flag, error: text.nullable(), changes: text.array().nullable(),
}).meta({ rustEq: true });

export const DocRemoteKind = z.enum(["gdrive", "erp_context"]);
export const DocRemote = z.object({ kind: DocRemoteKind, label: text, url: text });
export const DocSummary = z.object({
  doc_id: text, name: text, doc_type: text, folder_path: text, modified_time: text, last_synced_at: text, remotes: DocRemote.array(),
});
export const DocsListResponse = z.object({ initialized: flag, docs: DocSummary.array(), synced_at: text.nullable(), healthy: flag, sync_error: text });
export const DocSheetTab = z.object({ title: text, gid: text });
export const DocSlide = z.object({ index: z.int(), title: text, asset: text, notes: text });
export const DocContentResponse = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("markdown"), doc: DocSummary, markdown: text }),
  z.object({
    kind: z.literal("slides"), doc: DocSummary, revision_key: text, pdf_available: flag, slides: DocSlide.array(), markdown: text,
  }),
  z.object({
    kind: z.literal("sheet"), doc: DocSummary, tabs: DocSheetTab.array(), active_tab: text, rows: text.array().array(),
    formulas: z.record(text, text), truncated: flag,
  }),
  z.object({ kind: z.literal("text"), doc: DocSummary, text }),
  z.object({ kind: z.literal("unsupported"), doc: DocSummary }),
]);
export const DocSearchHit = z.object({
  doc_id: text, name: text, doc_type: text, folder_path: text, location: text, heading: text, tab: text,
  row_start: z.int().nullable(), row_end: z.int().nullable(), snippet: text,
});
export const DocsSearchResponse = z.object({ query: text, results: DocSearchHit.array() });
export const DocsSearchQuery = z.object({ q: text.optional(), limit: text.optional() });
export const DocItemQuery = z.object({ id: text.optional(), tab: text.optional() });
export const DocAssetQuery = z.object({ id: text.optional(), name: text.optional(), download: text.optional() });

export const endpoints = {
  "GET /api/search": { name: "search_chats", query: SearchQuery, response: SearchHit.array() },
  "GET /api/sessions/{session}/desktops": { name: "chat_desktops", query: ChatDesktopQuery, response: ChatDesktops },
  "GET /api/desktops": { name: "list_desktops", response: DesktopInfo.array() },
  "POST /api/desktops": { name: "create_desktop", body: CreateDesktop, response: OpenedDesktop },
  "POST /api/desktops/{name}/view": { name: "view_desktop", body: DesktopRequest, response: DesktopReply },
  "POST /api/desktops/{name}/video": { name: "desktop_video", body: DesktopStream, response: "stream" },
  "POST /api/desktops/{name}/start": { name: "start_desktop", response: OpenedDesktop },
  "POST /api/desktops/{name}/stop": { name: "stop_desktop", response: z.null() },
  "POST /api/desktops/{name}/purge": { name: "purge_desktop", response: z.null() },
  "GET /api/environments": { name: "list_environments", response: EnvironmentsData },
  "POST /api/environments/{name}/stop": { name: "stop_environment", response: EnvironmentStopped },
  "GET /api/machine-load": { name: "get_machine_load", response: MachineLoad },
  "GET /api/release": { name: "get_release", query: ReleaseQuery, response: ServerReleaseState },
  "POST /api/release/update": { name: "start_release_update", response: ServerReleaseState },
  "GET /api/docs": { name: "list_docs", response: DocsListResponse },
  "GET /api/docs/search": { name: "search_docs", query: DocsSearchQuery, response: DocsSearchResponse },
  "GET /api/docs/item": { name: "get_doc", query: DocItemQuery, response: DocContentResponse },
  "GET /api/docs/asset": { name: "get_doc_asset", query: DocAssetQuery, response: "binary" },
} as const;
