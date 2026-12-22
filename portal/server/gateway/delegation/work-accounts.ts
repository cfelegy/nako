import { createHash } from "node:crypto";
import { workScope, type WorkAccounts } from "../../../../agent/src/db/work.ts";
import { rejectBearer, workBearer, workGithubLogin, workGoogleInfo, workGoogleLogin } from "../../../../agent/src/providers/work.ts";
import type { Delegation } from "./types.ts";
import type { ModuleMcpServer } from "../../../../agent/src/mcp/manager.ts";
import { DEFAULT_ERP_SERVER_NAME } from "../docs/erp.ts";
import { workErp } from "./work-erp.ts";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { replacedSources } from "./slack-profiles.ts";

export async function accountTools(ctx: Delegation, accountId: string | null, accounts: WorkAccounts, config: AppConfig) {
  const revisionKey = workScope(accounts);
  if (!revisionKey) return;
  const scope = createHash("sha256").update(`${ctx.requester}:${revisionKey}`).digest("hex");
  const { rootHome, store } = ctx.runtime;
  function credentials(service: "github" | "erp") {
    const revision = accounts[service];
    if (!accountId || !revision || revision === "blocked") throw Error("Service account unavailable");
    const id = accountId;
    return [
      async () => {
        await ctx.check();
        return workBearer(rootHome, store, id, service, revision);
      },
      (token: string) => rejectBearer(rootHome, store, id, service, revision, token),
    ] as const;
  }
  const ghRevision = accounts.github;
  const login = accountId && ghRevision && ghRevision !== "blocked" ? async () => {
    await ctx.check();
    return workGithubLogin(rootHome, store, accountId, ghRevision);
  } : undefined;
  const googleRevision = accounts.google;
  const google = accountId && googleRevision && googleRevision !== "blocked" ? async () => {
    await ctx.check();
    return workGoogleLogin(rootHome, store, accountId, googleRevision);
  } : undefined;
  const googleAccount = accountId && googleRevision && googleRevision !== "blocked"
    ? await workGoogleInfo(rootHome, store, accountId, googleRevision)
    : null;
  const erpSetting = config.modules?.drive_sync?.settings?.erp_server;
  const erpName = typeof erpSetting === "string" && erpSetting ? erpSetting : DEFAULT_ERP_SERVER_NAME;
  const erp: ModuleMcpServer | "blocked" | null = accounts.erp === null || accounts.erp === "blocked"
    ? accounts.erp
    : workErp(ctx, ...credentials("erp"), erpName);
  return { erp, work: { accounts, scope, login, google, googleAccount, sources: replacedSources(config, accounts) } };
}
