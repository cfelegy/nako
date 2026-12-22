import type { NakoRuntime } from "../runtime.ts";

export type Delegation = {
  runtime: NakoRuntime;
  requester: string;
  teamWorkspace?: boolean;
  sessionId: string;
  eventId?: string;
  grant: { erp?: string[] };
  check: () => Promise<void>;
  checkWrite?: () => Promise<void>;
};
