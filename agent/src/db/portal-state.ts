/**
 * Agent-owned chat groups, thread metadata, session PR links, and model presets/favorites.
 * Stored in the unified AppDatabase (SQLite or Postgres) with idempotent one-time migration from legacy portal.db.
 */
import type { Database as BunSqlite } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { BadRequestError, isRecord, squash, trimLines } from "../errors.ts";
import { sessionAccount } from "./sessions.ts";
import type { AppDatabase } from "./database.ts";
import type { ChatGroupRow, Database, SessionPrRow } from "./schemas.ts";

export const GROUP_COLORS = ["blue", "green", "yellow", "orange", "red", "teal", "purple", "grey"] as const;
export const GROUP_NAME_MAX = 60;
export const GROUP_GOAL_MAX = 500;
export const THREAD_SUMMARY_MAX = 280;
export const THREAD_LINKS_MAX = 8;
export const THREAD_STATES = ["working", "needs_you", "waiting", "idle", "done"] as const;
export const THREAD_LINK_KINDS = ["pr", "preview", "branch", "link"] as const;
export const MODEL_PICKS_MAX = 100;
export const MODEL_PRESET_NAME_MAX = 40;

export type Group = { id: string; name: string; color: string; goal: string; lead_session: string | null };
export type ModelRoute = { provider: string; model: string; effort?: string; speed?: string };
export type ModelPreset = { id: string; name: string; icon: string; instructions?: string; pick: ModelRoute };
export type ThreadLink = { label: string; url: string; kind: string };
export type ThreadMeta = { task_state: string | null; summary: string; links: ThreadLink[] };
export type SessionPr = {
  session: string; repo: string; number: number; url: string; title: string; branch: string; base: string; state: string;
  linked_at: number;
};

export type PortalStateOptions = {
  clock?: () => number;
  tokenHex?: (nbytes: number) => string;
};

const MIGRATION_KEY = "portal:migrated_from_portal_db_v1";
const PRESETS_KEY = "portal:model_presets";
const FAVORITES_KEY = "portal:model_favorites";

// Legacy owner profiles also have suffixed model_presets keys. Keep members in a distinct namespace.
function picksKey(key: string, accountId = "default") {
  return accountId === "default" ? key : `member:${accountId}:${key}`;
}

const sliceChars = (s: string, max: number) => Array.from(s).slice(0, max).join("");
const charLen = (s: string) => Array.from(s).length;

function text(value: unknown, field: string, most = 200, required = true): string {
  if (typeof value !== "string" || charLen(value) > most || (required && !value.trim())) {
    throw new BadRequestError(`A model pick needs a ${field}`);
  }
  return value;
}

function modelRoute(value: unknown, tuned: boolean): ModelRoute {
  if (!isRecord(value)) throw new BadRequestError("A model pick needs a provider and model");
  const route: ModelRoute = { provider: text(value.provider, "provider"), model: text(value.model, "model") };
  if (tuned) {
    route.effort = text(value.effort ?? "", "effort", 40, false);
    route.speed = text(value.speed ?? "", "speed", 40, false);
  }
  return route;
}

function sameRoute(a: unknown, b: ModelRoute): boolean {
  if (!isRecord(a)) return false;
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.speed === b.speed;
}

function modelPreset(value: unknown): ModelPreset {
  if (!isRecord(value)) throw new BadRequestError("A preset needs a name and a model");
  const name = text(value.name, "name", MODEL_PRESET_NAME_MAX).trim();
  const id = text(value.id, "id", 64);
  return {
    id,
    name,
    icon: text(value.icon ?? "", "icon", 32, false),
    pick: modelRoute(value.pick, true),
    ...(Object.hasOwn(value, "instructions") ? { instructions: text(value.instructions, "instructions", 16000, false) } : {}),
  };
}

function groupName(name: unknown): string {
  const clean = sliceChars(squash(name ? String(name) : ""), GROUP_NAME_MAX);
  if (!clean) throw new BadRequestError("Give the group a name");
  return clean;
}

function groupColor(color: unknown): string {
  if (typeof color !== "string" || !(GROUP_COLORS as readonly string[]).includes(color)) {
    throw new BadRequestError(`Pick a color from ${GROUP_COLORS.join(", ")}`);
  }
  return color;
}

function groupGoal(goal: unknown): string {
  if (goal === null || goal === undefined) return "";
  if (typeof goal !== "string") throw new BadRequestError("Group goal must be text");
  return sliceChars(trimLines(goal.trim()).map(squash).join("\n").trim(), GROUP_GOAL_MAX);
}

function groupLead(lead: unknown): string | null {
  if (lead === null || lead === undefined) return null;
  if (typeof lead !== "string") throw new BadRequestError("Lead session must be a session id");
  const value = lead.trim();
  if (!value) return null;
  if (charLen(value) > 120) throw new BadRequestError("Lead session id is too long");
  return value;
}

function threadState(state: unknown): string | null {
  if (state === null || state === undefined || state === "") return null;
  if (typeof state !== "string" || !(THREAD_STATES as readonly string[]).includes(state)) {
    throw new BadRequestError(`Pick a task state from ${THREAD_STATES.join(", ")}`);
  }
  return state;
}

function threadLinks(links: unknown): ThreadLink[] {
  if (links === null || links === undefined) return [];
  if (!Array.isArray(links)) throw new BadRequestError("Links must be a list");
  return links.slice(0, THREAD_LINKS_MAX).map((item) => {
    if (!isRecord(item)) throw new BadRequestError("Each link needs a label and url");
    const label = sliceChars(squash(item.label ? String(item.label) : ""), 60);
    const url = (item.url ? String(item.url) : "").trim();
    let kind = (item.kind ? String(item.kind) : "link").trim();
    if (!(THREAD_LINK_KINDS as readonly string[]).includes(kind)) kind = "link";
    if (!label || !(url.startsWith("http://") || url.startsWith("https://"))) {
      throw new BadRequestError("Each link needs a label and http(s) url");
    }
    return { label, url, kind };
  });
}

const toGroup = (row: Pick<ChatGroupRow, "id" | "name" | "color" | "goal" | "lead_session">): Group => ({
  id: row.id,
  name: row.name,
  color: row.color,
  goal: row.goal || "",
  lead_session: row.lead_session || null,
});

const toSessionPr = (row: SessionPrRow): SessionPr => ({
  session: row.session,
  repo: row.repo,
  number: Number(row.number),
  url: row.url,
  title: row.title,
  branch: row.branch,
  base: row.base,
  state: row.state,
  linked_at: Number(row.linked_at),
});

export class PortalStateStore {
  readonly #appDb: AppDatabase;
  readonly clock: () => number;
  readonly #tokenHex: (nbytes: number) => string;

  constructor(appDb: AppDatabase, options: PortalStateOptions = {}) {
    this.#appDb = appDb;
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.#tokenHex = options.tokenHex ?? ((n) => randomBytes(n).toString("hex"));
  }

  get db(): Kysely<Database> {
    return this.#appDb.db;
  }

  // Model presets and favorites

  async #kvList(key: string): Promise<unknown[]> {
    const row = await this.db.selectFrom("kv").select("value").where("key", "=", key).executeTakeFirst();
    if (!row) return [];
    const parsed: unknown = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : [];
  }

  async #setKv(key: string, value: unknown): Promise<void> {
    const serialized = JSON.stringify(value);
    await this.db
      .insertInto("kv")
      .values({ key, value: serialized })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: serialized }))
      .execute();
  }

  async modelPicks(accountId?: string): Promise<{ presets: unknown[]; favorites: unknown[] }> {
    const [presets, favorites] = await Promise.all([
      this.#kvList(picksKey(PRESETS_KEY, accountId)),
      this.#kvList(picksKey(FAVORITES_KEY, accountId)),
    ]);
    return { presets, favorites };
  }

  async putModelPreset(value: unknown, accountId?: string): Promise<{ presets: unknown[]; favorites: unknown[] }> {
    const preset = modelPreset(value);
    const key = picksKey(PRESETS_KEY, accountId);
    const presets = await this.#kvList(key);
    const at = presets.findIndex((p) => isRecord(p) && p.id === preset.id);
    if (at >= 0) presets[at] = preset;
    else if (presets.length >= MODEL_PICKS_MAX) throw new BadRequestError(`Keep it to ${MODEL_PICKS_MAX} presets`);
    else presets.push(preset);
    await this.#setKv(key, presets);
    return this.modelPicks(accountId);
  }

  async removeModelPreset(presetId: unknown, accountId?: string): Promise<{ presets: unknown[]; favorites: unknown[] }> {
    const key = picksKey(PRESETS_KEY, accountId);
    const presets = await this.#kvList(key);
    await this.#setKv(key, presets.filter((p) => !(isRecord(p) && p.id === presetId)));
    return this.modelPicks(accountId);
  }

  async findPreset(name: unknown): Promise<ModelPreset> {
    if (typeof name !== "string" || !name.trim()) throw new BadRequestError("Choose a preset by name");
    const rows = (await this.modelPicks()).presets;
    const ids = rows.filter((p) => isRecord(p) && p.id === name);
    const needle = name.trim().toLowerCase();
    const matches = ids.length ? ids : rows.filter((p) => isRecord(p) && typeof p.name === "string" && p.name.toLowerCase() === needle);
    if (matches.length !== 1) throw new BadRequestError(`Unknown or ambiguous preset: ${name}`);
    return modelPreset(matches[0]);
  }

  async spawnPick(body: Record<string, unknown>) {
    const preset = await this.findPreset(body.preset);
    return { pick: { ...preset.pick, presetId: preset.id } };
  }

  newPresetId(): string {
    return this.#tokenHex(16);
  }

  async toggleModelFavorite(value: unknown, accountId?: string, validate?: () => Promise<void>): Promise<{ presets: unknown[]; favorites: unknown[] }> {
    const favorite = modelRoute(value, isRecord(value) && Object.hasOwn(value, "effort"));
    const key = picksKey(FAVORITES_KEY, accountId);
    const favorites = await this.#kvList(key);
    const kept = favorites.filter((f) => !sameRoute(f, favorite));
    if (kept.length === favorites.length) {
      if (kept.length >= MODEL_PICKS_MAX) throw new BadRequestError(`Keep it to ${MODEL_PICKS_MAX} favorites`);
      await validate?.();
      kept.push(favorite);
    }
    await this.#setKv(key, kept);
    return this.modelPicks(accountId);
  }

  // Chat groups

  async groups(): Promise<Group[]> {
    const rows = await this.db
      .selectFrom("chat_groups")
      .select(["id", "name", "color", "goal", "lead_session"])
      .orderBy("created_at", "asc")
      .execute();
    return rows.map(toGroup);
  }

  async #findGroup(trx: Kysely<Database>, ref: unknown): Promise<Group> {
    const clean = (ref ? String(ref) : "").trim();
    const lower = clean.toLowerCase();
    const rows = await trx
      .selectFrom("chat_groups")
      .select(["id", "name", "color", "goal", "lead_session"])
      .where((eb) => eb.or([eb("id", "=", clean), eb(sql<string>`lower(name)`, "=", lower)]))
      .execute();
    if (!rows.length) throw new BadRequestError(`No group called ${JSON.stringify(clean)}`);
    const exact = rows.find((r) => r.id === clean) ?? rows[0]!;
    return toGroup(exact);
  }

  async group(ref: unknown): Promise<Group> {
    return this.#findGroup(this.db, ref);
  }

  async createGroup(name: unknown, color: unknown = null, goal: unknown = "", leadSession: unknown = null): Promise<Group> {
    const cleanName = groupName(name), cleanGoal = groupGoal(goal), lead = groupLead(leadSession);
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom("chat_groups")
        .select("id")
        .where(sql<string>`lower(name)`, "=", cleanName.toLowerCase())
        .executeTakeFirst();
      if (existing) throw new BadRequestError(`There's already a group called ${JSON.stringify(cleanName)}`);
      let picked = color;
      if (picked === null || picked === undefined) {
        const used = (await trx.selectFrom("chat_groups").select("color").execute()).map((r) => r.color);
        const count = (c: string) => used.filter((u) => u === c).length;
        picked = GROUP_COLORS.reduce((best, c) => (count(c) < count(best) ? c : best));
      }
      const id = this.#tokenHex(6);
      const group: Group = { id, name: cleanName, color: groupColor(picked), goal: cleanGoal, lead_session: lead };
      await trx
        .insertInto("chat_groups")
        .values({ ...group, created_at: this.clock() })
        .execute();
      return group;
    });
  }

  async updateGroup(ref: unknown, changes: { name?: unknown; color?: unknown; goal?: unknown; lead_session?: unknown } = {}): Promise<Group> {
    const has = (key: string) => Object.hasOwn(changes, key);
    const name = changes.name === null || changes.name === undefined ? null : groupName(changes.name);
    const color = changes.color === null || changes.color === undefined ? null : groupColor(changes.color);
    const goal = has("goal") ? groupGoal(changes.goal) : undefined;
    const lead = has("lead_session") ? groupLead(changes.lead_session) : undefined;
    return this.db.transaction().execute(async (trx) => {
      const group = await this.#findGroup(trx, ref);
      if (name !== null) {
        const dup = await trx
          .selectFrom("chat_groups")
          .select("id")
          .where(sql<string>`lower(name)`, "=", name.toLowerCase())
          .where("id", "!=", group.id)
          .executeTakeFirst();
        if (dup) throw new BadRequestError(`There's already a group called ${JSON.stringify(name)}`);
        group.name = name;
      }
      if (color !== null) group.color = color;
      if (goal !== undefined) group.goal = goal;
      if (lead !== undefined) group.lead_session = lead;
      await trx
        .updateTable("chat_groups")
        .set({ name: group.name, color: group.color, goal: group.goal, lead_session: group.lead_session })
        .where("id", "=", group.id)
        .execute();
      return group;
    });
  }

  async clearLeadSession(session: string | null | undefined, keepGroupId: string | null = null): Promise<void> {
    if (!session) return;
    let query = this.db.updateTable("chat_groups").set({ lead_session: null }).where("lead_session", "=", session);
    if (keepGroupId) query = query.where("id", "!=", keepGroupId);
    await query.execute();
  }

  async deleteGroup(ref: unknown): Promise<Group> {
    return this.db.transaction().execute(async (trx) => {
      const group = await this.#findGroup(trx, ref);
      await trx.deleteFrom("chat_group_members").where("group_id", "=", group.id).execute();
      await trx.deleteFrom("chat_groups").where("id", "=", group.id).execute();
      return group;
    });
  }

  async setChatGroup(chat: string, ref: unknown): Promise<Group | null> {
    if (ref === null || ref === undefined) {
      await this.db.deleteFrom("chat_group_members").where("chat", "=", chat).execute();
      return null;
    }
    return this.db.transaction().execute(async (trx) => {
      const group = await this.#findGroup(trx, ref);
      await trx
        .insertInto("chat_group_members")
        .values({ chat, group_id: group.id })
        .onConflict((oc) => oc.column("chat").doUpdateSet({ group_id: group.id }))
        .execute();
      return group;
    });
  }

  async chatGroups(): Promise<Map<string, Group>> {
    const rows = await this.db
      .selectFrom("chat_group_members as m")
      .innerJoin("chat_groups as g", "g.id", "m.group_id")
      .select(["m.chat", "g.id", "g.name", "g.color", "g.goal", "g.lead_session"])
      .execute();
    return new Map(rows.map((r) => [r.chat, toGroup(r)]));
  }

  async groupChats(groupId: string): Promise<string[]> {
    const rows = await this.db.selectFrom("chat_group_members").select("chat").where("group_id", "=", groupId).execute();
    return rows.map((r) => r.chat);
  }

  // Thread metadata

  async setThreadMeta(chat: string, changes: { task_state?: unknown; summary?: unknown; links?: unknown } = {}): Promise<ThreadMeta> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("chat_thread_meta")
        .select(["task_state", "summary", "links_json"])
        .where("chat", "=", chat)
        .executeTakeFirst();
      let state = row ? row.task_state : null;
      let summary = row ? row.summary : "";
      let links: ThreadLink[] = row && row.links_json ? (JSON.parse(row.links_json) as ThreadLink[]) : [];
      if (Object.hasOwn(changes, "task_state")) state = threadState(changes.task_state);
      if (Object.hasOwn(changes, "summary")) {
        const value = changes.summary;
        if (value === null || value === undefined) summary = "";
        else if (typeof value !== "string") throw new BadRequestError("Summary must be text");
        else summary = sliceChars(squash(value), THREAD_SUMMARY_MAX);
      }
      if (Object.hasOwn(changes, "links")) links = threadLinks(changes.links);
      if (state === null && !summary && !links.length) {
        await trx.deleteFrom("chat_thread_meta").where("chat", "=", chat).execute();
        return { task_state: null, summary: "", links: [] };
      }
      const linksJson = JSON.stringify(links);
      const updatedAt = this.clock();
      await trx
        .insertInto("chat_thread_meta")
        .values({ chat, task_state: state, summary, links_json: linksJson, updated_at: updatedAt })
        .onConflict((oc) => oc.column("chat").doUpdateSet({ task_state: state, summary, links_json: linksJson, updated_at: updatedAt }))
        .execute();
      return { task_state: state, summary, links };
    });
  }

  async threadMetaMap(): Promise<Map<string, ThreadMeta>> {
    const rows = await this.db.selectFrom("chat_thread_meta").select(["chat", "task_state", "summary", "links_json"]).execute();
    return new Map(rows.map((r) => [r.chat, {
      task_state: r.task_state,
      summary: r.summary || "",
      links: r.links_json ? (JSON.parse(r.links_json) as ThreadLink[]) : [],
    }]));
  }

  // Session PR links

  async attachSessionPr(
    session: string,
    pr: { repo: string; number: number; url: string; title?: string; branch?: string; base?: string; state?: string },
  ): Promise<SessionPr> {
    const { repo, number, url, title = "", branch = "", base = "", state = "open" } = pr;
    const cleanState = ["open", "merged", "closed"].includes(state) ? state : "open";
    const now = this.clock();
    await this.db
      .insertInto("session_prs")
      .values({
        session,
        repo,
        number,
        url,
        title: sliceChars(title, 200),
        branch: sliceChars(branch, 160),
        base: sliceChars(base, 160),
        state: cleanState,
        linked_at: now,
      })
      .onConflict((oc) =>
        oc.columns(["session", "repo", "number"]).doUpdateSet({
          url: sql`excluded.url`,
          title: sql`CASE WHEN excluded.title <> '' THEN excluded.title ELSE session_prs.title END`,
          branch: sql`CASE WHEN excluded.branch <> '' THEN excluded.branch ELSE session_prs.branch END`,
          base: sql`CASE WHEN excluded.base <> '' THEN excluded.base ELSE session_prs.base END`,
          state: sql`excluded.state`,
          linked_at: sql`excluded.linked_at`,
        }),
      )
      .execute();
    const row = await this.db
      .selectFrom("session_prs")
      .selectAll()
      .where("session", "=", session)
      .where("repo", "=", repo)
      .where("number", "=", number)
      .executeTakeFirstOrThrow();
    return toSessionPr(row);
  }

  async setSessionPrState(repo: string, number: number, state: string): Promise<void> {
    await this.db.updateTable("session_prs").set({ state }).where("repo", "=", repo).where("number", "=", number).execute();
  }

  async detachSessionPr(session: string, repo: string, number: number): Promise<boolean> {
    const res = await this.db
      .deleteFrom("session_prs")
      .where("session", "=", session)
      .where("repo", "=", repo)
      .where("number", "=", number)
      .executeTakeFirst();
    return Number(res.numDeletedRows) > 0;
  }

  async sessionPrs(session: string | null = null): Promise<SessionPr[]> {
    let query = this.db.selectFrom("session_prs").selectAll();
    if (session !== null) query = query.where("session", "=", session);
    const rows = await query.orderBy("linked_at", "desc").execute();
    return rows.map(toSessionPr);
  }

  async hasSessionPrs(): Promise<boolean> {
    const row = await this.db.selectFrom("session_prs").select("session").limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async sessionPrsForKeys(keys: readonly string[]): Promise<SessionPr[]> {
    const unique = [...new Set(keys.filter(Boolean))];
    if (unique.length === 0) return [];
    if (unique.length === 1) return this.sessionPrs(unique[0]!);
    const rows = (await this.db
      .selectFrom("session_prs")
      .selectAll()
      .where("session", "in", unique)
      .orderBy("linked_at", "desc")
      .execute()).map(toSessionPr);
    const seen = new Set<string>();
    const out: SessionPr[] = [];
    for (const row of rows) {
      const k = `${row.repo}#${row.number}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(row);
    }
    return out;
  }

  async storedChatRefs(): Promise<string[]> {
    const refs = new Set<string>();
    const leads = await this.db
      .selectFrom("chat_groups")
      .select("lead_session")
      .distinct()
      .where("lead_session", "is not", null)
      .where("lead_session", "!=", "")
      .execute();
    for (const r of leads) if (r.lead_session) refs.add(r.lead_session);
    const prSessions = await this.db
      .selectFrom("session_prs")
      .select("session")
      .distinct()
      .where("session", "!=", "")
      .execute();
    for (const r of prSessions) if (r.session) refs.add(r.session);
    return [...refs];
  }

  async migrateChatRefs(chatBySession: ReadonlyMap<string, string>): Promise<{ groups: number; prs: number }> {
    const pairs = [...chatBySession.entries()].filter(([sid, chat]) => sid && chat && sid !== chat);
    if (pairs.length === 0) return { groups: 0, prs: 0 };
    return this.db.transaction().execute(async (trx) => {
      let groups = 0;
      let prs = 0;
      for (const [sid, chat] of pairs) {
        const gRes = await trx
          .updateTable("chat_groups")
          .set({ lead_session: chat })
          .where("lead_session", "=", sid)
          .executeTakeFirst();
        groups += Number(gRes.numUpdatedRows);

        const existing = await trx.selectFrom("session_prs").selectAll().where("session", "=", sid).execute();
        for (const row of existing) {
          await trx
            .insertInto("session_prs")
            .values({ ...row, session: chat })
            .onConflict((oc) =>
              oc.columns(["session", "repo", "number"]).doUpdateSet({
                url: sql`CASE WHEN excluded.linked_at >= session_prs.linked_at THEN excluded.url ELSE session_prs.url END`,
                title: sql`CASE WHEN excluded.title <> '' AND (session_prs.title = '' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.title ELSE session_prs.title END`,
                branch: sql`CASE WHEN excluded.branch <> '' AND (session_prs.branch = '' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.branch ELSE session_prs.branch END`,
                base: sql`CASE WHEN excluded.base <> '' AND (session_prs.base = '' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.base ELSE session_prs.base END`,
                state: sql`CASE WHEN excluded.linked_at >= session_prs.linked_at THEN excluded.state ELSE session_prs.state END`,
                linked_at: sql`CASE WHEN excluded.linked_at >= session_prs.linked_at THEN excluded.linked_at ELSE session_prs.linked_at END`,
              }),
            )
            .execute();
          prs++;
        }
        if (existing.length > 0) {
          await trx.deleteFrom("session_prs").where("session", "=", sid).execute();
        }
      }
    return { groups, prs };
    });
  }

  // Group overview inspection queries (SQLite + Postgres, used by Portal GroupInspector)

  async scanSessionMessages(sessionId: string, afterId: number, limit: number) {
    return this.db
      .selectFrom("messages")
      .select(["id", "role", "content", "tool_calls", "timestamp"])
      .where("session_id", "=", sessionId)
      .where("id", ">", afterId)
      .where("role", "in", ["user", "assistant"])
      .where("active", "=", 1)
      .where(sql<number>`COALESCE(observed, 0)`, "=", 0)
      .orderBy("id", "asc")
      .limit(limit)
      .execute();
  }

  async handoffChain(sessionId: string, parentHint?: string | null): Promise<string[]> {
    if (parentHint === null) return [sessionId];
    const chain = [sessionId];
    const seen = new Set([sessionId]);
    let parent: string | null | undefined = parentHint;
    if (parent === undefined) {
      const first = await this.db.selectFrom("sessions").select("parent_session_id").where("id", "=", sessionId).executeTakeFirst();
      parent = first?.parent_session_id ?? null;
    }
    for (let hops = 0; typeof parent === "string" && parent && hops < 100; hops++) {
      if (seen.has(parent)) break;
      const found = await this.db.selectFrom("sessions").select(["parent_session_id", "end_reason"]).where(sessionAccount()).where("id", "=", parent).executeTakeFirst();
      if (!found || found.end_reason !== "handoff") break;
      seen.add(parent);
      chain.push(parent);
      parent = found.parent_session_id;
    }
    return chain.toReversed();
  }

  async portalSessionsForChats(chats: readonly string[]) {
    if (chats.length === 0) return [];
    return this.db
      .selectFrom("sessions")
      .select([
        "id", "account_id", "chat_id", "source", "user_id", "title", "archived", "auto_archived", "pinned", "message_count",
        "last_activity_at", "last_activity_description", "started_at", "git_branch", "cwd", "parent_session_id",
      ])
      .where(sessionAccount())
      .where("chat_id", "in", [...chats])
      .where("source", "=", "portal")
      .where("ended_at", "is", null)
      .where(sql<number>`COALESCE(hidden, 0)`, "=", 0)
      .orderBy(sql`COALESCE(last_activity_at, started_at)`, "desc")
      .execute();
  }

  async sessionTailMessages(sessionId: string, limit: number) {
    return this.db
      .selectFrom("messages")
      .select(["role", "content", "tool_calls", "tool_call_id", "timestamp"])
      .where("session_id", "=", sessionId)
      .where("active", "=", 1)
      .where(sql<number>`COALESCE(observed, 0)`, "=", 0)
      .orderBy("id", "desc")
      .limit(limit)
      .execute();
  }
}

export type PortalStateMigrationResult = {
  migrated: boolean;
  groups: number;
  members: number;
  meta: number;
  prs: number;
  picks: number;
};

async function migrateChatGroups(portalDb: BunSqlite, trx: Kysely<Database>): Promise<number> {
  const cols = new Set((portalDb.query("PRAGMA table_info(chat_groups)").values() as unknown[][]).map((r) => String(r[1] ?? "")));
  const goalCol = cols.has("goal") ? "goal" : "''";
  const leadCol = cols.has("lead_session") ? "lead_session" : "NULL";
  const rows = portalDb.query(`SELECT id, name, color, ${goalCol}, ${leadCol}, created_at FROM chat_groups`).values() as unknown[][];
  let count = 0;
  for (const r of rows) {
    const res = await trx
      .insertInto("chat_groups")
      .values({
        id: String(r[0]),
        name: String(r[1]),
        color: String(r[2]),
        goal: r[3] ? String(r[3]) : "",
        lead_session: typeof r[4] === "string" && r[4] ? r[4] : null,
        created_at: Number(r[5] ?? 0),
      })
      .onConflict((oc) => oc.column("id").doNothing())
      .executeTakeFirst();
    count += Number(res.numInsertedOrUpdatedRows ?? 0);
  }
  return count;
}

async function migrateChatGroupMembers(portalDb: BunSqlite, trx: Kysely<Database>): Promise<number> {
  const rows = portalDb.query("SELECT chat, group_id FROM chat_group_members").values() as unknown[][];
  let count = 0;
  for (const r of rows) {
    const res = await trx
      .insertInto("chat_group_members")
      .values({ chat: String(r[0]), group_id: String(r[1]) })
      .onConflict((oc) => oc.column("chat").doNothing())
      .executeTakeFirst();
    count += Number(res.numInsertedOrUpdatedRows ?? 0);
  }
  return count;
}

async function migrateChatThreadMeta(portalDb: BunSqlite, trx: Kysely<Database>): Promise<number> {
  const rows = portalDb.query("SELECT chat, task_state, summary, links_json, updated_at FROM chat_thread_meta").values() as unknown[][];
  let count = 0;
  for (const r of rows) {
    const res = await trx
      .insertInto("chat_thread_meta")
      .values({
        chat: String(r[0]),
        task_state: typeof r[1] === "string" ? r[1] : null,
        summary: r[2] ? String(r[2]) : "",
        links_json: r[3] ? String(r[3]) : "[]",
        updated_at: Number(r[4] ?? 0),
      })
      .onConflict((oc) => oc.column("chat").doNothing())
      .executeTakeFirst();
    count += Number(res.numInsertedOrUpdatedRows ?? 0);
  }
  return count;
}

async function migrateSessionPrs(portalDb: BunSqlite, trx: Kysely<Database>): Promise<number> {
  const rows = portalDb.query("SELECT session, repo, number, url, title, branch, base, state, linked_at FROM session_prs").values() as unknown[][];
  let count = 0;
  for (const r of rows) {
    const res = await trx
      .insertInto("session_prs")
      .values({
        session: String(r[0]),
        repo: String(r[1]),
        number: Number(r[2]),
        url: String(r[3]),
        title: r[4] ? String(r[4]) : "",
        branch: r[5] ? String(r[5]) : "",
        base: r[6] ? String(r[6]) : "",
        state: r[7] ? String(r[7]) : "open",
        linked_at: Number(r[8] ?? 0),
      })
      .onConflict((oc) => oc.columns(["session", "repo", "number"]).doNothing())
      .executeTakeFirst();
    count += Number(res.numInsertedOrUpdatedRows ?? 0);
  }
  return count;
}

async function migrateLegacyPicks(portalDb: BunSqlite, trx: Kysely<Database>): Promise<number> {
  const rows = portalDb.query(
    "SELECT key, value FROM meta WHERE key = 'model_presets' OR key LIKE 'model_presets:%' OR key = 'model_favorites'",
  ).values() as unknown[][];
  let count = 0;
  for (const r of rows) {
    const legacyKey = String(r[0]);
    const value = String(r[1]);
    const nextKey = legacyKey === "model_favorites" ? FAVORITES_KEY : `portal:${legacyKey}`;
    const res = await trx
      .insertInto("kv")
      .values({ key: nextKey, value })
      .onConflict((oc) => oc.column("key").doNothing())
      .executeTakeFirst();
    count += Number(res.numInsertedOrUpdatedRows ?? 0);
  }
  return count;
}

/**
 * Idempotently copies legacy chat groups, thread metadata, PR links, and model presets/favorites
 * from an existing portal.db SQLite handle into the unified AppDatabase (SQLite or Postgres).
 * Existing rows in portal.db are left untouched as a read-only backup.
 */
export async function migratePortalStateFromSqlite(
  portalDb: BunSqlite,
  target: PortalStateStore,
): Promise<PortalStateMigrationResult> {
  const already = await target.db.selectFrom("kv").select("value").where("key", "=", MIGRATION_KEY).executeTakeFirst();
  if (already) return { migrated: false, groups: 0, members: 0, meta: 0, prs: 0, picks: 0 };

  const tables = new Set(
    (portalDb.query("SELECT name FROM sqlite_master WHERE type = 'table'").values() as unknown[][]).map((r) => String(r[0] ?? "")),
  );

  let groups = 0, members = 0, meta = 0, prs = 0, picks = 0;

  await target.db.transaction().execute(async (trx) => {
    const check = await trx.selectFrom("kv").select("value").where("key", "=", MIGRATION_KEY).executeTakeFirst();
    if (check) return;

    if (tables.has("chat_groups")) groups = await migrateChatGroups(portalDb, trx);
    if (tables.has("chat_group_members")) members = await migrateChatGroupMembers(portalDb, trx);
    if (tables.has("chat_thread_meta")) meta = await migrateChatThreadMeta(portalDb, trx);
    if (tables.has("session_prs")) prs = await migrateSessionPrs(portalDb, trx);
    if (tables.has("meta")) picks = await migrateLegacyPicks(portalDb, trx);

    await trx
      .insertInto("kv")
      .values({ key: MIGRATION_KEY, value: String(Date.now()) })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
  });

  return { migrated: true, groups, members, meta, prs, picks };
}
