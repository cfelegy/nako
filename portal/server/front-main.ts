import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createPortal } from "./app.ts";
import { front } from "./front.ts";
import { Store } from "./store/store.ts";

// serve.ts launches this backend with an IPC channel for reporting its two loopback ports.
const [configPath] = process.argv.slice(2);
if (!configPath || !process.send) throw new Error("Usage: serve.ts starts portal/server/front-main.ts <server.json>");
const config = z.object({
  data: z.string(),
  origin: z.url(),
  home: z.string().nullish(),
  environments_command: z.string().nullish(),
  environments_stop_command: z.string().nullish(),
  hex_command: z.union([z.string(), z.array(z.string())]).nullish(),
  web_root: z.string().nullish(),
  contact: z.string().nullish(),
  hermes: z.array(z.string()).nullish(),
  agent: z.string().nullish(),
}).parse(await Bun.file(configPath).json());

const store = new Store(join(config.data, "portal.db"));

const app = createPortal({
  data: config.data,
  origin: config.origin,
  contact: config.contact ?? "",
  home: config.home,
  webRoot: config.web_root,
  environmentsCommand: config.environments_command,
  environmentsStopCommand: config.environments_stop_command,
  hexCommand: config.hex_command,
  hermes: config.hermes,
  agent: config.agent,
}, store);

const publicServer = front(0, app.handler);
const localServer = app.serveLocal(0);
if (!store.hasCredentials()) {
  const setupLink = join(config.data, "setup-link");
  writeFileSync(setupLink, `${config.origin}/#setup=${store.newSetupLink()}\n`);
  chmodSync(setupLink, 0o600);
  console.error(`portal: no passkey yet; a setup link is in ${setupLink}`);
}
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    void app.dictation.close().finally(() => process.exit(0));
  });
}
process.send({ port: publicServer.port, local: localServer.port });
