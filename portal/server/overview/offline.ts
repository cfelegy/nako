/** Read-only fallback reads from the unified AppDatabase (SQLite or Postgres) while no gateway is connected. */
import { ownerChat } from "../routes/users.ts";
import type { StateDbPool } from "../state-db.ts";

function strs(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

export class Offline {
  constructor(private readonly stateDb: StateDbPool) {}

  async searchSessions(text: unknown) {
    if (typeof text !== "string") return [];
    const sessions = await this.stateDb.sessions();
    return sessions.searchPortalSessions(text);
  }

  async chatOf(session: unknown): Promise<string | null> {
    if (typeof session !== "string" || !session) return null;
    const row = await (await this.stateDb.sessions()).getSession(session);
    return ownerChat(row) ? row.chat_id : null;
  }

  async chatsOf(sessions: unknown): Promise<Record<string, string>> {
    const ids = strs(sessions);
    if (!ids.length) return {};
    const map = await (await this.stateDb.sessions()).chatsOf(ids, { source: "portal" });
    return Object.fromEntries(map);
  }

  async sessionOf(chat: unknown): Promise<string | null> {
    if (typeof chat !== "string" || !chat) return null;
    return (await this.sessionsOf([chat]))[chat] ?? null;
  }

  async sessionsOf(refs: unknown): Promise<Record<string, string>> {
    const list = strs(refs);
    if (!list.length) return {};
    const map = await (await this.stateDb.sessions()).liveSessionsOf(list, { source: "portal" });
    return Object.fromEntries(map);
  }

  async titleOf(session: unknown): Promise<string | null> {
    if (typeof session !== "string" || !session) return null;
    const sessions = await this.stateDb.sessions();
    const row = await sessions.getSession(session);
    return ownerChat(row) ? sessions.displayTitle(row) : null;
  }
}
