/** `bun drive-cycle-main.ts <root home>`: runs one Drive sync cycle and sends the alert it raised, or null, to the gateway. */
import { DocStore } from "../../../../agent/src/docs/store.ts";
import { driveProvider } from "./sync-drive.ts";
import { runDocSyncCycle } from "./sync.ts";

// Handlers only run between documents, so stopping never leaves one half written.
process.on("SIGTERM", () => process.exit(0));
process.on("disconnect", () => process.exit(0));

const rootHome = process.argv[2]!;
const { alert } = await runDocSyncCycle(DocStore.forRoot(rootHome, process.env), driveProvider(rootHome, process.env));
process.send?.({ alert });
process.disconnect?.();
