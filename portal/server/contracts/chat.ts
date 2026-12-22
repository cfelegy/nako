import { z } from "zod";
import {
  Acknowledged, ArchiveSession, ArchivedSession, CreatedSession, Delivery, OpenSession, PinSession,
  RenameSession, SessionRow, SnoozeSession, SnoozedSession,
} from "../contracts.ts";
import { ModelSelection } from "./models.ts";

const text = z.string();
const message = z.object({ text });
export const CreateMessage = message.extend({ model: ModelSelection.optional() });
export const CreateChat = CreateMessage.extend({ temporary: z.boolean().optional() });
export const SendNow = z.object({ id: text.min(1), timestamp: z.number() });
export const SendMessage = message.extend({ id: text.optional() });
export const PageQuery = z.object({ paging: text.optional(), since: text.optional(), before: text.optional() });
export const FileQuery = z.object({ session: text, path: text, row: text.optional(), download: text.optional(), thumbnail: text.optional() });

export const endpoints = {
  "GET /api/sessions": {
    name: "sessions", response: SessionRow.array(),
    variants: {
      "archived=only": { name: "archived_sessions", response: ArchivedSession.array() },
      "snoozed=only": { name: "snoozed_sessions", response: SnoozedSession.array() },
    },
  },
  "GET /api/sessions/{session}": { name: "open_session", query: PageQuery, response: OpenSession },
  "GET /api/file": { name: "file", query: FileQuery, response: "binary" },
  "POST /api/sessions": { name: "create_session", body: { multipart: CreateChat, file: "file" }, response: CreatedSession },
  "POST /api/sessions/{session}/messages": { name: "send_message", body: { multipart: SendMessage, file: "file" }, response: Delivery },
  "POST /api/sessions/{session}/send-now": { name: "send_now", body: SendNow, response: Acknowledged },
  "POST /api/sessions/{session}/stop": { name: "stop_session", response: Acknowledged },
  "POST /api/sessions/{session}/archive": { name: "archive_session", body: ArchiveSession, response: Acknowledged },
  "POST /api/sessions/{session}/delete": { name: "delete_session", response: Acknowledged },
  "POST /api/sessions/{session}/pin": { name: "pin_session", body: PinSession, response: Acknowledged },
  "POST /api/sessions/{session}/snooze": { name: "snooze_session", body: SnoozeSession, response: Acknowledged },
  "POST /api/sessions/{session}/title": { name: "rename_session", body: RenameSession, response: Acknowledged },
} as const;
