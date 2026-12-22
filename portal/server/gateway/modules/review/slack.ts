import { z } from "zod";

const Messages = z.object({ ok: z.boolean(), error: z.string().optional(), messages: z.array(z.object({ ts: z.string(), user: z.string().optional(), text: z.string().default("") })).default([]) });
export type SlackMessage = z.infer<typeof Messages>["messages"][number];

async function read(token: string, method: string, params: Record<string, string>, tries = 3): Promise<SlackMessage[]> {
  const response = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (response.status === 429 && tries > 1) {
    await Bun.sleep(Math.min(Number(response.headers.get("retry-after")) || 5, 30) * 1000);
    return read(token, method, params, tries - 1);
  }
  const body = Messages.parse(await response.json());
  if (!body.ok) throw new Error(`Slack ${method}: ${body.error}`);
  return body.messages;
}

/** What someone wrote after our message: top level in the DM, and in the thread under it. */
export async function slackReplies(token: string, channel: string, user: string, ts: string): Promise<SlackMessage[]> {
  const found = new Map<string, SlackMessage>();
  const lists = [await read(token, "conversations.history", { channel, oldest: ts, limit: "50" }), await read(token, "conversations.replies", { channel, ts, limit: "200" })];
  for (const item of lists.flat()) if (!found.has(item.ts)) found.set(item.ts, item);
  return [...found.values()].filter((m) => m.user === user && Number(m.ts) > Number(ts)).toSorted((a, b) => Number(a.ts) - Number(b.ts));
}
