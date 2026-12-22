import { createHash } from "node:crypto";
import { z } from "zod";
import type { SessionStore } from "./sessions.ts";

export type WorkService = "github" | "erp" | "google";
export const GOOGLE_CHAT = "google-private-";
// Never remove this marker on disconnect. The visible transcript spans handoffs.
export const GOOGLE_HISTORY = "portal:google-history:";
export const googleHistory = (account: string, chat: string) => `${GOOGLE_HISTORY}${account}:${chat}`;
type Store = Pick<SessionStore, "getKv">;
export const workKey = (accountId: string, service: WorkService) => `portal:work:${accountId}:${service}`;

// Revisions outlive the member vault. For GitHub and ERP they block fallback to shared logins.
// A personal Google account sits alongside the shared accounts instead of replacing them.
export async function workRevision(store: Store, accountId: string, service: WorkService) {
  const value = await store.getKv(workKey(accountId, service));
  return value === null ? null : z.uuidv4().parse(value);
}

export async function workAccounts(store: Store, accountId: string) {
  const [github, erp, google] = await Promise.all([
    workRevision(store, accountId, "github"),
    workRevision(store, accountId, "erp"),
    workRevision(store, accountId, "google"),
  ]);
  return { github, erp, google };
}

export type WorkAccounts = Awaited<ReturnType<typeof workAccounts>>;

export function workScope({ github, erp, google }: WorkAccounts) {
  return github || erp || google ? createHash("sha256").update(JSON.stringify([github, erp, google])).digest("hex") : "";
}
