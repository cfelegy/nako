/** Public JSON for chat groups, thread metadata, background processes, commands, votes and request answers. */
import { z } from "zod";
import { Acknowledged, ChatGroup, CreatedConfirmation, CreatedDelivery, GroupStatus, PullLink } from "../contracts.ts";

const text = z.string();
const id = text.min(1);
const flag = z.boolean();
const time = z.number();
const integer = z.int();

export const ThreadLinkKind = z.enum(["pr", "preview", "branch", "link"]);
export const PreviewLink = z.object({ label: text, url: text });
export const AttachedLink = z.object({ label: text, url: text, kind: ThreadLinkKind });
export const ThreadParent = z.object({ id: text, title: text });
export const GroupThread = z.object({
  id, title: text, status: GroupStatus, task_state: GroupStatus.nullable(), reason: text, activity: text, summary: text,
  last_active: time, started_at: time, message_count: integer, pinned: flag, archived: flag, background: flag, is_lead: flag,
  prs: PullLink.array(), previews: PreviewLink.array(), branch: text.nullable(), links: AttachedLink.array(), parent: ThreadParent.nullable(),
});
export const GroupCounts = z.object({
  total: integer, active: integer, background: integer, needs_you: integer, working: integer, waiting: integer, idle: integer, done: integer,
}).meta({ rustDefault: true });
export const GroupOverviewData = z.object({
  group: ChatGroup, lead_session: id.nullable(), lead: GroupThread.nullable(), children: GroupThread.array(), now: time, read_only: flag,
  counts: GroupCounts, child_counts: GroupCounts, threads: GroupThread.array(),
}).meta({ rustDefault: true });

export const GroupChat = z.object({ session: id, title: text, status: GroupStatus, task_state: GroupStatus.nullable(), summary: text, is_lead: flag });
export const GroupChatCounts = z.object({ total: integer, needs_you: integer, working: integer, waiting: integer, idle: integer, done: integer });
export const GroupSummary = ChatGroup.extend({ chats: GroupChat.array(), counts: GroupChatCounts });

export const CreateGroup = z.object({ name: text, color: text.nullish(), goal: text.nullish(), lead_session: text.nullish() }).meta({ rustDefault: true });
/** Leaving a field out keeps it. A null goal or lead clears it. */
const clearable = text.nullish().meta({ distinguishNull: true });
export const UpdateGroup = z.object({ name: text.nullish(), color: text.nullish(), goal: clearable, lead_session: clearable })
  .meta({ rustDefault: true });
export const SetSessionGroup = z.object({ group: text.nullish() });
export const SessionGroup = z.object({ session: id, group: ChatGroup.nullable() });

export const ThreadLinkInput = z.object({ label: text, url: text, kind: text.nullish() });
export const ThreadMetaUpdate = z.object({ task_state: text.nullish(), summary: text.nullish(), links: ThreadLinkInput.array().nullish() });
export const ThreadMeta = z.object({ session: id, task_state: GroupStatus.nullable(), summary: text, links: AttachedLink.array() });

export const GroupSpawn = z.strictObject({
  text, title: text.nullish(), inherit_goal: flag.optional(), dry_run: flag.optional(), from: text.nullish(),
  preset: text.optional(),
});
export const GroupSpawnPreview = z.object({ dry_run: flag, read_only: flag, group: ChatGroup, title: text.nullable(), composed_text: text });
const spawn = { dry_run: flag, read_only: flag, group: ChatGroup };
export const GroupSpawned = z.discriminatedUnion("status", [
  CreatedDelivery.options[0].extend(spawn), CreatedDelivery.options[1].extend(spawn),
  CreatedDelivery.options[2].extend(spawn), CreatedDelivery.options[3].extend(spawn),
]);
export const GroupSpawnConfirmation = CreatedConfirmation.extend(spawn);
export const GroupSpawnResult = z.union([GroupSpawnPreview, GroupSpawned, GroupSpawnConfirmation]);

export const GroupBroadcast = z.object({
  text, scope: text.nullish(), sessions: text.array().nullish(), dry_run: flag.optional(), from: text.nullish(),
});
export const GroupArchiveTarget = z.object({ id, title: text, status: GroupStatus });
export const BroadcastFailure = z.object({ id, error: text });
export const GroupBroadcastResult = z.object({
  dry_run: flag, read_only: flag, group: ChatGroup, text, targets: GroupArchiveTarget.array(), sent: text.array(), failed: BroadcastFailure.array(),
});
export const GroupArchiveIdle = z.object({ sessions: text.array().nullish(), dry_run: flag.optional() });
export const GroupArchiveIdleResult = z.object({
  dry_run: flag, read_only: flag, group: ChatGroup, targets: GroupArchiveTarget.array(), archived: text.array(),
});

export const BackgroundProcess = z.object({
  id, command: text, label: text, cwd: text, running: flag, ended: text.nullable(), started_at: integer,
  exited_at: integer.nullable(), exit_code: z.int32().nullable(), notify: flag,
});
export const ProcessLog = z.object({ lines: text, total_chars: integer });
export const SessionCommand = z.object({ text });
export const SessionCommandResult = z.object({ output: text.nullable(), sent: flag });
export const ReplyVote = z.object({ row_id: integer, vote: z.int32() });

export const DeclineSecret = z.object({ declined: z.literal(true) });
export const SecretAnswer = z.object({ value: text });
export const ApprovalChoice = z.object({ choice: text });
export const ClarifyAnswers = z.object({ answers: z.record(text, text.nullable()) });
export const RequestAnswer = z.union([DeclineSecret, SecretAnswer, ApprovalChoice, ClarifyAnswers]);
export const AnswerRequest = z.object({ result: RequestAnswer });

export const endpoints = {
  "POST /api/sessions/{session}/group": { name: "set_session_group", body: SetSessionGroup, response: SessionGroup },
  "POST /api/sessions/{session}/meta": { name: "set_thread_meta", body: ThreadMetaUpdate, response: ThreadMeta },
  "GET /api/groups": { name: "list_groups", response: GroupSummary.array() },
  "POST /api/groups": { name: "create_group", body: CreateGroup, response: ChatGroup },
  "GET /api/groups/{group}": { name: "get_group", response: GroupOverviewData },
  "GET /api/groups/{group}/overview": { name: "get_group_overview", response: GroupOverviewData },
  "POST /api/groups/{group}/spawn": { name: "spawn_in_group", body: GroupSpawn, response: GroupSpawnResult },
  "POST /api/groups/{group}/broadcast": { name: "broadcast_to_group", body: GroupBroadcast, response: GroupBroadcastResult },
  "POST /api/groups/{group}/archive-idle": { name: "archive_idle_in_group", body: GroupArchiveIdle, response: GroupArchiveIdleResult },
  "POST /api/groups/{group}": { name: "update_group", body: UpdateGroup, response: ChatGroup },
  "POST /api/groups/{group}/remove": { name: "remove_group", response: ChatGroup },
  "GET /api/sessions/{session}/processes": { name: "list_processes", response: BackgroundProcess.array() },
  "GET /api/sessions/{session}/processes/{process}/log": { name: "get_process_log", response: ProcessLog },
  "POST /api/sessions/{session}/command": { name: "run_command", body: SessionCommand, response: SessionCommandResult },
  "GET /api/sessions/{session}/votes": { name: "get_votes", response: z.record(text, z.int32()) },
  "POST /api/sessions/{session}/votes": { name: "set_vote", body: ReplyVote, response: Acknowledged },
  "POST /api/requests/{request}": { name: "answer_request", body: AnswerRequest, response: Acknowledged },
} as const;
