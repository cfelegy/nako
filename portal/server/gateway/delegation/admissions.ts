import { randomUUID } from "node:crypto";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";

type Platform = "slack" | "discord";
type Admission = { platform: Platform; user: string; name: string };
type Decision = "accept" | "decline";
type Entry = Admission & {
  status: "pending" | Decision;
  inbox?: string;
  dm?: string;
  retryAt?: number;
  attempts: number;
};
const prefix = "team-admission:";
export const admissionKey = (platform: Platform, user: string) => `${prefix}${platform}:${user}`;
const valid = (platform: Platform, user: string) => (platform === "slack" ? /^[UW][A-Z0-9]{1,63}$/ : /^[1-9]\d{0,19}$/).test(user);

async function replace(store: SessionStore, key: string, previous: string, entry: Entry) {
  const result = await store.db.updateTable("kv").set({ value: JSON.stringify(entry) })
    .where("key", "=", key).where("value", "=", previous).executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

export async function admissionContacts(store: Pick<SessionStore, "kvWithPrefix">) {
  const contacts: Admission[] = [];
  const pending: Admission[] = [];
  for (const { value } of await store.kvWithPrefix(prefix)) {
    const { platform, user, name, status }: Entry = JSON.parse(value);
    const contact = { platform, user, name };
    if (status === "pending") pending.push(contact);
    if (status !== "decline") contacts.push(contact);
  }
  return { contacts, pending };
}

export async function pendingAdmissions(store: SessionStore) {
  return (await admissionContacts(store)).pending;
}

// Keep the request and its outbox together. Never store or replay the triggering message.
export async function requestAdmission(store: SessionStore, platform: Platform, user: string, name: string): Promise<boolean> {
  if (!valid(platform, user)) return false;
  const key = admissionKey(platform, user);
  const previous = await store.getKv(key);
  // Only a formerly admitted, now removed account may reapply. Declines stay quiet.
  if (previous && JSON.parse(previous).status !== "accept") return false;
  const entry: Entry = { platform, user, name: name.replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 64),
    status: "pending", inbox: randomUUID(), dm: randomUUID(), attempts: 0 };
  if (previous) return replace(store, key, previous, entry);
  const added = await store.db.insertInto("kv").values({ key, value: JSON.stringify(entry) })
    .onConflict(oc => oc.column("key").doNothing()).returning("key").executeTakeFirst();
  return !!added;
}

/** Use the same transaction as the grant. Supersede unsent pending notices. */
export async function resolveAdmission(store: SessionStore, platform: Platform, user: string, decision: Decision): Promise<boolean> {
  const key = admissionKey(platform, user);
  const row = store.db.selectFrom("kv").select("value").where("key", "=", key);
  const previous = (await (store.kind === "postgres" ? row.forUpdate() : row).executeTakeFirst())?.value;
  if (!previous) return false;
  const entry: Entry = JSON.parse(previous);
  if (entry.status !== "pending") return false;
  return replace(store, key, previous, { platform, user, name: decision === "accept" ? entry.name : "",
    status: decision, dm: randomUUID(), attempts: 0 });
}

const notice = {
  pending: "i sent your access request to the owner. it’s pending. i’ll let you know when they decide.",
  accept: "the owner approved your access. send me your request again to get started.",
  decline: "the owner declined your access request.",
};

type Delivery = {
  notify(text: string): Promise<void>;
  send(platform: Platform, user: string, text: string, id: string, verify: () => Promise<boolean>): Promise<void>;
};

async function notifyOwner(store: SessionStore, entry: Entry, delivery: Delivery) {
  const { platform, user, inbox } = entry;
  const text = `access request #${inbox!.slice(0, 8)} from ${platform} ID ${user}. in a private portal chat, ask me to add, link or decline this ID.`;
  // Portal persists before broadcasting. Recover a lost acknowledgement across restarts.
  const sent = await store.db.selectFrom("messages as m").innerJoin("sessions as s", "s.id", "m.session_id").select("m.id")
    .where("s.source", "=", "portal").where("s.chat_id", "=", "inbox").where("s.account_id", "=", "default")
    .where("m.role", "=", "assistant").where("m.content", "=", text).executeTakeFirst();
  if (!sent) await delivery.notify(text);
}

export async function flushAdmissions(store: SessionStore, delivery: Delivery, now = Date.now(), only?: string) {
  const access = new AccessStore(store);
  const rows = await store.kvWithPrefix(only ?? prefix);
  for (const { key, value } of rows) {
    const entry: Entry = JSON.parse(value);
    const { platform, user } = entry;
    if ((only && key !== only) || !valid(platform, user) || key !== admissionKey(platform, user) ||
        (!entry.inbox && !entry.dm) || (entry.retryAt ?? 0) > now) continue;
    entry.retryAt = now + 120_000;
    if (!await replace(store, key, value, entry)) continue;
    const claimed = JSON.stringify(entry);
    const current = async () => {
      const listed = (await access.get(`${platform}-users`)).includes(user);
      const blocked = platform === "slack" && (await access.get("slack-blocked")).includes(user);
      return !blocked && listed === (entry.status === "accept") && await store.getKv(key) === claimed;
    };
    if (!await current()) {
      await store.db.deleteFrom("kv").where("key", "=", key).where("value", "=", claimed).execute();
      continue;
    }
    try {
      if (entry.inbox) {
        await notifyOwner(store, entry, delivery);
        delete entry.inbox;
      }
      if (entry.dm && await store.getKv(key) === claimed) {
        await delivery.send(platform, user, notice[entry.status], entry.dm, current);
        delete entry.dm;
      }
    } catch {
      entry.attempts++;
      entry.retryAt = now + Math.min(3_600_000, 60_000 * 2 ** entry.attempts);
    }
    await replace(store, key, claimed, entry);
  }
}
