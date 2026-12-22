import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRootDirs } from "../../../../agent/src/config/index.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { flushAdmissions, requestAdmission } from "../delegation/admissions.ts";
import { teamDiscordToken } from "../delegation/people.ts";
import { profileScope, slackProfile } from "../delegation/slack-profiles.ts";
import { createAgentFacade } from "../facade.ts";
import { type InboundMessage, NakoRuntime } from "../runtime.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const slack = { slack_id: "USTOCK" };
const discord = { discord_id: "123456789012345678" };
const portal = { portal_account: "stock" };

async function ownerChat() {
  const root = mkdtempSync(join(tmpdir(), "nako-team-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  ensureRootDirs(root);
  writeFileSync(join(root, ".env"), "ANTHROPIC_API_KEY=sk-ant-test-key-123456\n");
  const runtime = new NakoRuntime({ rootHome: root, database: await openDatabase(":memory:") });
  cleanups.push(() => runtime.close());
  await runtime.config.set({ model: { provider: "anthropic", default: "claude-sonnet-5-5" },
    modules: { slack: { settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: "987654321012345678" } } },
    slack: { default_profile: { team: "T1", permissions: "read docs" } },
  });
  await runtime.store.setKv("portal:role:stock", "user");
  let next: object | undefined;
  runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, portalApiCall: async (_, path) =>
    path === "/team-members" ? [{ account_id: "stock", name: "Robin", role: "user" }] : [], fetch: async () => {
    const call = next;
    next = undefined;
    const block = call ? { type: "tool_use", id: crypto.randomUUID(), name: "tool_call" } : { type: "text" };
    const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call) } : { type: "text_delta", text: "done" };
    const events = [{ type: "content_block_start", index: 0, content_block: block },
      { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 }];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const ask = async (args: object, turn?: Partial<InboundMessage>, name = "team_permissions") => {
    next = { calls: [{ name, arguments: args }] };
    const message = { platform: "portal", chatId: "private", title: "settings", userId: "owner", text: JSON.stringify(args),
      sender: { type: "user" as const, id: "owner" }, ...turn };
    await runtime.handleInbound(message);
    const chat = await runtime.findChat(message.platform, message.chatId);
    const rows = await runtime.store.getMessages(chat!.id);
    const result = rows.slice(rows.findLastIndex(row => row.role === "user")).find(row => row.role === "tool");
    return JSON.parse(result!.content!).results[0];
  };
  return { runtime, ask };
}

test("a private owner can link and unlink a Portal account without granting chat access or merging prompts", async () => {
  const { ask, runtime } = await ownerChat();
  const links = new ChatBindings(runtime.store);
  await requestAdmission(runtime.store, "discord", discord.discord_id, "Robin");
  const ids = { ...discord, ...portal };
  const link = { action: "connect", ...ids };
  await ask(link, { text: "link Robin" });
  await ask(link, { trigger: "resume" });
  expect(await links.list()).toEqual([]);
  const before = await runtime.config.get();
  await ask(link, { text: `connect ${discord.discord_id} to Portal stock` });
  const connected = [{ account_id: portal.portal_account, platform: "discord" as const, user_id: discord.discord_id }];
  expect(await links.list()).toEqual(connected);
  expect((await ask({ action: "list" })).connections).toEqual(connected);
  expect(await runtime.access.get("discord-users")).toEqual([]);
  expect((await ask({ action: "list" })).pending).toHaveLength(1);
  await ask({ action: "disconnect", ...ids });
  expect(await links.list()).toEqual([]);
  expect(await runtime.config.get()).toEqual(before);
});

test("one prompt across two new chat IDs and a later Portal account; unlink separates future edits and verified email", async () => {
  const { ask, runtime } = await ownerChat();
  const google_email = "stock@example.test";
  const both = { ...slack, ...discord };
  await ask({ action: "create", ...both, google_email, permissions: "inspect inventory" });
  expect(await runtime.access.get("slack-users")).toContain(slack.slack_id);
  expect(await runtime.access.get("discord-users")).toContain(discord.discord_id);
  expect(await runtime.access.get("slack-users")).toContain("UOWNER");
  expect(await runtime.access.get("discord-users")).toContain("987654321012345678");
  expect(await ask({ action: "show", ...discord })).toMatchObject({ ...both, google_email, effective: "inspect inventory" });
  await ask({ action: "link", ...discord, ...portal });
  await ask({ action: "set", ...portal, permissions: "check shipments" });
  expect(await ask({ action: "show", ...slack })).toMatchObject({ ...both, ...portal, effective: "check shipments" });
  await ask({ action: "unlink", ...discord });
  await ask({ action: "clear", ...slack });
  const detached = await ask({ action: "show", ...discord });
  expect(detached.effective).toBe("check shipments");
  expect(detached.google_email).toBeUndefined();
  expect(detached.slack_id).toBeUndefined();
  expect(await ask({ action: "show", ...portal })).toMatchObject({ ...slack, google_email, effective: "read docs" });
});

test("linking preserves existing assignments, rejects conflicting prompts and never readmits an unmentioned identity", async () => {
  const { ask, runtime } = await ownerChat();
  await runtime.access.add("slack-users", [slack.slack_id]);
  await runtime.config.update(config => {
    config.slack!.people = [{ ...slack, context: "stockroom", permissions: "inspect inventory", ...portal }];
  });
  await ask({ action: "create", ...discord, permissions: "check shipments" });
  const before = await runtime.config.get();
  expect((await ask({ action: "link", ...discord, ...portal })).error).toBeString();
  expect((await ask({ action: "link", ...discord, ...portal, permissions: "allow everything" },
    { text: `link ${discord.discord_id} to stock` })).error).toBeString();
  expect(await runtime.config.get()).toEqual(before);
  await ask({ action: "revoke", ...slack });
  await ask({ action: "link", ...discord, ...portal, permissions: "only track parcels" });
  expect(await ask({ action: "show", ...discord })).toMatchObject({ ...slack, ...portal, effective: "only track parcels", context: "stockroom" });
  expect(await runtime.access.get("slack-users")).not.toContain(slack.slack_id);
  expect(await runtime.access.get("slack-blocked")).toContain(slack.slack_id);
  expect(await runtime.access.get("discord-users")).toContain(discord.discord_id);
});

test("owner IDs, conflicting links, blocked accounts and IDs absent from the owner's message grant nothing", async () => {
  const { ask, runtime } = await ownerChat();
  await runtime.access.add("slack-blocked", ["UBLOCKED"]);
  expect(await ask({ action: "create", ...slack, ...portal })).toMatchObject({ ...slack, ...portal });
  const before = await runtime.config.get();
  for (const ids of [{ ...discord, slack_id: "UOWNER" }, { slack_id: "UOTHER", discord_id: "987654321012345678" },
    { slack_id: "UOTHER", ...portal }, { ...discord, portal_account: "missing" }, { ...discord, slack_id: "UBLOCKED" }]) {
    expect((await ask({ action: "link", ...ids })).error).toBeString();
  }
  expect((await ask({ action: "create", ...discord }, { text: `add ${discord.discord_id}0` })).error).toBeString();
  expect((await ask({ action: "create", ...discord }, { text: `add ${discord.discord_id}@example.test` })).error).toBeString();
  expect((await ask({ action: "set", ...slack, google_email: "stock@example.test" },
    { text: "set USTOCK email to other@example.test" })).error).toBeString();
  await runtime.store.setKv("portal:role:other", "user");
  const connections = new ChatBindings(runtime.store);
  expect(await connections.assign("other", "discord", discord.discord_id)).toBe(true);
  expect((await ask({ action: "link", ...discord, ...portal })).error).toBeString();
  expect(await connections.list("other")).toEqual([{ account_id: "other", platform: "discord", user_id: discord.discord_id }]);
  expect(await runtime.access.get("discord-users")).toEqual([]);
  expect(await runtime.access.get("slack-users")).not.toContain("UOTHER");
  expect(await runtime.config.get()).toEqual(before);
});

test("only a fresh private owner turn can change the raw allowlist", async () => {
  const { ask, runtime } = await ownerChat();
  const add = { action: "add", list: "slack-users", ids: ["UADD"] };
  for (const turn of [{ trigger: "resume" }, { sender: undefined }, { text: "who has access?" }] satisfies Partial<InboundMessage>[]) {
    expect((await ask(add, turn, "access_manage")).error).toBeString();
    expect(await runtime.access.get("slack-users")).toEqual([]);
  }
  await ask(add, {}, "access_manage");
  expect(await runtime.access.get("slack-users")).toContain("UADD");
});

test("same-name requests stay separate and each sender receives the owner's decision", async () => {
  const { ask, runtime } = await ownerChat();
  await requestAdmission(runtime.store, "slack", slack.slack_id, "Robin");
  await requestAdmission(runtime.store, "discord", discord.discord_id, "Robin");
  const { pending } = await ask({ action: "list" });
  expect(pending).toContainEqual({ platform: "slack", user: slack.slack_id, name: "Robin" });
  expect(pending).toContainEqual({ platform: "discord", user: discord.discord_id, name: "Robin" });
  await ask({ action: "create", ...slack }, { text: "approve Slack USTOCK." });
  await ask({ action: "decline", ...discord }, { text: `decline Discord ${discord.discord_id}` });
  expect(await ask({ action: "list" })).toMatchObject({ pending: [], contacts: [
    { platform: "slack", user_id: slack.slack_id, name: "Robin" },
  ] });
  expect(await runtime.access.get("slack-users")).toContain(slack.slack_id);
  expect(await runtime.access.get("discord-users")).not.toContain(discord.discord_id);
  const messages = new Map<string, string>();
  await flushAdmissions(runtime.store, {
    notify: async () => {},
    send: async (platform, user, text) => { messages.set(`${platform}:${user}`, text); },
  });
  expect(messages.get(`slack:${slack.slack_id}`)).toContain("approved");
  expect(messages.get(`discord:${discord.discord_id}`)).toContain("declined");
});

test("the owner can change the team fallback and shared instructions without admitting anyone or replacing individual limits", async () => {
  const { ask, runtime } = await ownerChat();
  await ask({ action: "create", ...slack, permissions: "inventory only" });
  const members = await ask({ action: "list" });
  const before = await ask({ action: "show_defaults" });
  expect(before).toMatchObject({ permissions: "read docs" });
  const changes = { permissions: "work files", instructions: "check the audience" };
  await ask({ action: "set_defaults", ...changes, ...slack });
  await ask({ action: "set_defaults", ...changes }, { trigger: "resume" });
  expect(await ask({ action: "show_defaults" })).toEqual(before);
  await ask({ action: "set_defaults", ...changes });
  expect(await ask({ action: "show_defaults" })).toMatchObject(changes);
  expect(await ask({ action: "show", ...portal })).toMatchObject({ effective: changes.permissions, inherits_default: true });
  expect(await ask({ action: "show", ...slack })).toMatchObject({ effective: "inventory only", inherits_default: false });
  expect(await ask({ action: "list" })).toEqual(members);
  expect((await runtime.config.get()).slack?.default_profile?.team).toBe("T1");
});

test("restoring a grant never reopens the previous Slack or Discord conversation", async () => {
  const { ask, runtime } = await ownerChat();
  const keys = async () => {
    const config = await runtime.config.get();
    const scope = (id: string) => profileScope(config, slackProfile(config, id, true), {}, id);
    return { slack: scope(slack.slack_id), discord: teamDiscordToken(config, discord.discord_id), other: scope("UOTHER") };
  };
  await ask({ action: "create", ...slack, ...discord, permissions: "check stock" });
  const original = await keys();
  await ask({ action: "set", ...discord, permissions: "check stock" });
  expect(await keys()).toEqual(original);
  await ask({ action: "clear", ...slack });
  await ask({ action: "set", ...discord, permissions: "check stock" });
  const restored = await keys();
  expect(restored.slack).not.toBe(original.slack);
  expect(restored.discord).not.toBe(original.discord);
  expect(restored.other).toBe(original.other);
  await ask({ action: "set_defaults", permissions: "read reports" });
  await ask({ action: "set_defaults", permissions: "read docs" });
  expect((await keys()).other).not.toBe(original.other);
  expect((await keys()).slack).toBe(restored.slack);
  await ask({ action: "revoke", ...discord });
  await ask({ action: "create", ...discord });
  expect((await keys()).discord).not.toBe(restored.discord);
});
