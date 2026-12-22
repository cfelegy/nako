import type { WorkServers } from "../delegation/slack-profiles.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { ModuleHost } from "../modules/host.ts";
import { slackWorkspace } from "../delegation/policy.ts";
import { slack } from "../modules/slack/index.ts";
import type { SlackHost } from "../modules/slack/transport.ts";
import type { ModulePolicy } from "../policy.ts";
import type { NakoRuntime, SlackJudgeInput } from "../runtime.ts";

export async function linkSlack(runtime: NakoRuntime, userId: string) {
  const bindings = new ChatBindings(runtime.store);
  const member = `member-${userId}`;
  await runtime.store.setKv(`portal:role:${member}`, "user");
  if (!await bindings.assign(member, "slack", userId)) throw new Error("Could not bind Slack test account");
  return (await bindings.resolve("slack", userId))!.token;
}

export async function slackUser(req: Request, fields: Record<string, unknown> = {}) {
  const id = (await req.formData()).get("user");
  return Response.json({ ok: true, user: { id, is_bot: false, deleted: false, team_id: "TTEST", is_restricted: false, is_ultra_restricted: false, ...fields } });
}

/** Lists teammates and sets the default prompt they need to get a reply. */
export async function teamSlack(runtime: NakoRuntime, users: string[]) {
  await runtime.config.update(config => { config.slack = { ...config.slack, coworker_access: true, default_profile: { team: "TTEST", permissions: "Help with ordinary work." } }; });
  await runtime.access.add("slack-users", users);
}

/** Slack's answers that verify a teammate's audience: internal channels these members are in, and each person's own DM. */
export async function slackAudience(req: Request, members: string[], dms: Record<string, string> = {}) {
  const path = new URL(req.url).pathname;
  if (path === "/conversations.info") {
    const id = (await req.formData()).get("channel");
    return Response.json({ ok: true, channel: { id, is_channel: true, is_private: false, is_im: false, is_shared: false, is_ext_shared: false, is_member: true, is_mpim: false } });
  }
  if (path === "/conversations.members") return Response.json({ ok: true, members });
  if (path === "/conversations.open") {
    const { users } = await req.json() as { users: string };
    return Response.json({ ok: true, channel: { id: dms[users] ?? `D${users}` } });
  }
}

/** What the Slack module's context gives its connection, straight over a runtime, for tests that drive the connection alone. */
export function slackHost(runtime: NakoRuntime): SlackHost {
  const bindings = new ChatBindings(runtime.store);
  return {
    binding: async id => (await bindings.resolve("slack", id))?.token ?? null,
    slackWorkspace: async (config, user, identity, channel) =>
      identity === ((await bindings.resolve("slack", user))?.token ?? "guest") && slackWorkspace(config, user, channel),
    containsCode: text => bindings.containsCode(text),
    linkCode: id => bindings.issue("slack", id),
    config: () => runtime.config.get(),
    access: (list) => runtime.access.get(list),
    recentEvents: (channel, thread) => runtime.platformLog.query({ platform: "slack", channel, thread }),
    log: (event) => runtime.platformLog.record(event),
    votes: {
      cast: (vote) => runtime.votes.cast(vote),
      retract: (...args) => runtime.votes.retract(...args),
      rememberSent: (...args) => runtime.votes.rememberSent(...args),
    },
    chats: {
      accept: (message, sink) => runtime.acceptInbound(message, sink),
      record: (message) => runtime.recordInbound(message),
      find: (platform, chatId) => runtime.findChat(platform, chatId),
      ensure: (platform, chatId, options) => runtime.ensureChat(platform, chatId, options),
    },
    kv: { get: (key) => runtime.store.getKv(key), set: (key, value) => runtime.store.setKv(key, value) },
    get judgeSlack() {
      const judge = runtime.facade.judgeSlack;
      return judge && ((input: SlackJudgeInput) => judge.call(runtime.facade, input));
    },
    bot: (id) => runtime.gatewayView.knowBot("slack", id),
  };
}

/** The prompt policy the gateway gives the agent, with only the Slack module, for tests that read what a Slack turn is told. */
export function slackPolicy(runtime: NakoRuntime): ModulePolicy {
  return new ModuleHost({ runtime, modules: [slack], portal: async () => ({}), notify: async () => {}, post: async () => {}, judge: async () => null });
}

export function directoryServer(directory: Record<string, unknown>): WorkServers {
  return () => [{
    name: "whim-erp", config: { url: "https://work.example.org/erp-gpt/mcp" },
    writeFetch: () => async () => { throw Error(); },
    async fetch(url, init) {
      const request = new Request(url, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id: rpcId, method, params } = await request.json();
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpcId, result: {
        protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "erp", version: "1" },
      } });
      if (method === "tools/list") return Response.json({ jsonrpc: "2.0", id: rpcId, result: { tools: [] } });
      if (method !== "tools/call") return new Response(null, { status: 202 });
      const data = params.name === "read" ? directory[params.arguments.path] : undefined;
      const pageInfo = Array.isArray(data) ? { total: data.length, hasNextPage: false } : undefined;
      const text = JSON.stringify({ status: 200, body: { success: true, data, pageInfo } });
      return Response.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text }] } });
    },
  }];
}
