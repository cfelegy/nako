/**
 * Slack and Discord access lists live in kv so changes apply without a restart.
 * Legacy lists can be seeded from environment or config. The Slack blocklist starts empty.
 */
import type { SessionStore } from "./sessions.ts";

export const ACCESS_LISTS = {
  "slack-users": "Explicit Slack IDs. Team access requires listing even when empty. Outside team mode an empty list allows linked members and the configured owner",
  "slack-blocked": "Block these Slack IDs from chat, including the team workspace. Use this to revoke access, not removal from slack-users",
  "slack-admins": "Full access in DMs and channels requires My account, allowed by slack-users and listed here; commands are DM only; empty grants nobody",
  "discord-users": "Explicit Discord IDs. Team access requires listing even when empty. Outside team mode an empty list allows linked members and the configured owner",
  "discord-owners": "Full access requires a DM from My account, allowed by discord-users and listed here; empty grants nobody",
} as const;

export type AccessList = keyof typeof ACCESS_LISTS;

const key = (list: AccessList) => `access:default:${list}`;

export class AccessStore {
  readonly #store: SessionStore;

  constructor(store: SessionStore) {
    this.#store = store;
  }

  async get(list: AccessList): Promise<string[]> {
    const raw = await this.#store.getKv(key(list));
    return raw ? (JSON.parse(raw) as string[]) : [];
  }

  async add(list: AccessList, ids: string[]): Promise<string[]> {
    const next = [...new Set([...await this.get(list), ...ids])];
    await this.#store.setKv(key(list), JSON.stringify(next));
    return next;
  }

  async remove(list: AccessList, ids: string[]): Promise<string[]> {
    const next = (await this.get(list)).filter((id) => !ids.includes(id));
    await this.#store.setKv(key(list), JSON.stringify(next));
    return next;
  }

  /** Copies each list's old file value in once; a list already in the database is left alone. */
  async seed(lists: Record<Exclude<AccessList, "slack-blocked">, string[]>): Promise<void> {
    for (const [list, ids] of Object.entries(lists) as Array<[AccessList, string[]]>) {
      if (await this.#store.getKv(key(list)) === null) await this.#store.setKv(key(list), JSON.stringify(ids));
    }
  }
}
