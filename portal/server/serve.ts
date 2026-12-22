import { dirname, join } from "node:path";
import { z } from "zod";
import { Front } from "./handover.ts";

// The stable front listens on port and port+1. A token-authenticated POST to /front/handover
// on port+1 switches backends and tries to move existing connections (see handover.ts).
// If the active backend exits unexpectedly, exit non-zero so the service can restart us.
// --check parses the front's settings and builds front-main.ts without starting either server.
// Usage: bun portal/server/serve.ts [--check] <server.json>
const args = process.argv.slice(2);
const check = args[0] === "--check";
const [configPath] = check ? args.slice(1) : args;
if (!configPath) throw new Error("Usage: bun portal/server/serve.ts [--check] <server.json>");

async function ready() {
  const config = z.object({
    data: z.string(), port: z.number().int().min(1).max(65534), local_url: z.string().nullish(),
  }).parse(await Bun.file(configPath!).json());
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "front-main.ts")], target: "bun" });
  if (!built.success) throw new Error(built.logs.map(String).join("; ") || "front-main.ts doesn't build");
  return config;
}
const config = await ready().catch((error: unknown) => {
  if (!check) throw error;
  console.error(String(error instanceof z.ZodError ? z.prettifyError(error) : error).replaceAll("\n", " "));
  process.exit(1);
});
if (check) process.exit(0);

const front = await Front.start({
  config: configPath,
  data: config.data,
  port: config.port,
  localUrl: config.local_url,
  release: dirname(dirname(import.meta.dir)),
  crashed: (code) => {
    console.error(`portal: the Bun server exited (${code}); exiting non-zero so its service starts it again`);
    process.exit(code || 1);
  },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void front.stop().finally(() => process.exit(0)));
console.log(`http://127.0.0.1:${config.port}`);
