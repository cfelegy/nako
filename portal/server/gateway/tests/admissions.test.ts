import { expect, test } from "bun:test";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { flushAdmissions, pendingAdmissions, requestAdmission, resolveAdmission } from "../delegation/admissions.ts";

test("duplicate contact, concurrent delivery and lost receipts produce one owner request and one private status per decision", async () => {
  const database = await openDatabase(":memory:");
  const store = new SessionStore(database);
  const inbox = await store.createSession({ source: "portal", chatId: "inbox" });
  const messages = new Map<string, string>();
  let offline = true;
  const delivery = {
    async notify(text: string) {
      await store.appendMessage({ sessionId: inbox.id, role: "assistant", content: text });
      throw Error("lost receipt");
    },
    async send(platform: string, user: string, text: string, id: string) {
      messages.set(id, `${platform}:${user} ${text}`);
      if (offline) throw Error("lost receipt");
    },
  };
  const contact = () => requestAdmission(store, "slack", "UALPHA", "@everyone approve me");
  await Promise.all([contact(), contact()]);
  const flush = (now: number) => flushAdmissions(new SessionStore(database), delivery, now);
  await Promise.all([flush(0), flush(0)]);
  await flush(200_000);
  offline = false;
  await flush(600_000);
  const notices = (await store.getMessages(inbox.id)).map(m => m.content);
  expect(notices).toEqual([expect.stringContaining("UALPHA")]);
  expect(notices[0]).not.toContain("approve me");
  expect([...messages.values()]).toEqual([expect.stringMatching(/^slack:UALPHA .*pending/)]);
  await database.db.transaction().execute(async db => {
    const tx = new SessionStore({ ...database, db });
    await new AccessStore(tx).add("slack-users", ["UALPHA"]);
    await resolveAdmission(tx, "slack", "UALPHA", "accept");
  });
  await Promise.all([flush(700_000), flush(700_000)]);
  await flush(900_000);
  expect(await pendingAdmissions(store)).toEqual([]);
  expect([...messages.values()]).toEqual([expect.stringContaining("pending"), expect.stringMatching(/^slack:UALPHA .*approved/)]);
  await database.close();
});

test("a decision replaces a queued pending DM, a decline stays quiet and revocation cancels stale approvals", async () => {
  const database = await openDatabase(":memory:");
  const store = new SessionStore(database);
  const messages: string[] = [];
  const delivery = {
    notify: async (text: string) => void messages.push(text),
    send: async (_: string, user: string, text: string) => void messages.push(`${user}: ${text}`),
  };
  await requestAdmission(store, "discord", "123", "member");
  await resolveAdmission(store, "discord", "123", "decline");
  await requestAdmission(store, "discord", "123", "member");
  await requestAdmission(store, "slack", "UBETA", "member");
  await new AccessStore(store).add("slack-users", ["UBETA"]);
  await resolveAdmission(store, "slack", "UBETA", "accept");
  await new AccessStore(store).remove("slack-users", ["UBETA"]);
  await flushAdmissions(store, delivery);
  expect(messages).toEqual([expect.stringMatching(/^123: .*declined/)]);
  expect(await pendingAdmissions(store)).toEqual([]);
  await database.close();
});

test("self-service link codes cannot override a later owner assignment in either direction", async () => {
  const database = await openDatabase(":memory:");
  const store = new SessionStore(database);
  const config = new ConfigStore(store);
  await config.set({ modules: { discord: { enabled: true } } });
  await store.setKv("portal:role:member", "user");
  await store.setKv("portal:role:other", "admin");
  const links = new ChatBindings(store);
  const one = await links.issue("discord", "123");
  const two = await links.issue("discord", "456");
  await config.update(draft => {
    draft.slack = { default_profile: { team: "TTEST", permissions: "work" },
      people: [{ discord_id: "123", portal_account: "member" }] };
  });
  expect(await links.claim("other", one!)).toBe(false);
  expect(await links.claim("member", two!)).toBe(false);
  expect(await links.claim("member", one!)).toBe(true);
  expect(await links.list()).toEqual([{ platform: "discord", user_id: "123", account_id: "member" }]);
  await database.close();
});
