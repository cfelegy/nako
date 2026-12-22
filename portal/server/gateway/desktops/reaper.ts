import { getRootHome, type AppConfig } from "../../../../agent/src/config/index.ts";
import type { SessionStore } from "../../../../agent/src/db/sessions.ts";
import { type ChatLiveness, DesktopManager, type DesktopsConfig } from "./manager.ts";

/** A chat counts as live while its newest session (after handoffs) is open and not archived. */
export function chatLiveness(store: SessionStore): ChatLiveness {
  return {
    live: async (id) => {
      const row = await store.liveSession(id);
      return row && row.ended_at === null && !row.archived ? { id: row.id } : null;
    },
    lastActivity: (id) => store.lastShownTimestamp(id),
  };
}

export function desktopsConfig(config: AppConfig | undefined): DesktopsConfig {
  return (config?.desktops ?? {}) as DesktopsConfig;
}

export function desktopManager(config: AppConfig | undefined, rootHome = getRootHome()): DesktopManager {
  return new DesktopManager(desktopsConfig(config), rootHome);
}
