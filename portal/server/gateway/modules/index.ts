import type { NakoModule } from "./api.ts";
import { desktops } from "./desktops/index.ts";
import { discord } from "./discord/index.ts";
import { driveComments } from "./drive_comments/index.ts";
import { driveSync } from "./drive_sync/index.ts";
import { erp } from "./erp/index.ts";
import { google } from "./google/index.ts";
import { image } from "./image/index.ts";
import { review } from "./review/index.ts";
import { skydive } from "./skydive/index.ts";
import { slack } from "./slack/index.ts";

/** Every module Nako ships. */
export const MODULES: readonly NakoModule[] = [review, driveComments, driveSync, erp, google, discord, slack, desktops, skydive, image];

/** The Slack connection `nako slack` posts, edits and downloads through, outside the gateway. */
export { SlackTransport, type SlackHost } from "./slack/transport.ts";

/** What a review watch holds, for the upgrade that imports the review scripts' watches. */
export { WatchSchema } from "./review/watches.ts";

export { erpDocuments, legacyErp } from "./erp/index.ts";

export { hasLocalDive } from "./skydive/local-rtc.ts";
export { signalingHelper } from "./skydive/local-signal.ts";
