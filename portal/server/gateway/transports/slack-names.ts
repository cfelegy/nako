import { z } from "zod";

const NamesSchema = z.array(z.string().max(40)).max(20)
  .transform((names) => [...new Set(names.map((name) => name.trim().replace(/^@/, "").toLowerCase()).filter(Boolean))]);

const key = "slack_names:default";

/** Where the names are kept: the kv table. */
type NamesStore = { getKv(key: string): Promise<string | null>; setKv(key: string, value: string): Promise<void> };

/** The names the bot goes by in Slack besides its own tag; an empty list leaves just the tag. */
export async function slackNames(store: Pick<NamesStore, "getKv">): Promise<string[]> {
  const saved = await store.getKv(key);
  return saved ? NamesSchema.parse(JSON.parse(saved)) : ["nako"];
}

export async function setSlackNames(store: NamesStore, names: unknown): Promise<void> {
  await store.setKv(key, JSON.stringify(NamesSchema.parse(names)));
}

/** Whether the text says one of the names as a word of its own, in any case. */
export function saysName(text: string, names: string[]): boolean {
  return names.some((name) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").test(text));
}
