import { join } from "node:path";

// checkRoutes compares the actual dispatch table at Portal startup (including
// the test server). Also catch a client bypass before it can drift independently.
export async function checkClients() {
  const clients = join(import.meta.dir, "../../../clients");
  const sources = new Bun.Glob("{core,crates,desktop,web,android}/**/*.{rs,kt,js,ts}");
  for await (const file of sources.scan(clients)) {
    if (["crates/api/src/api.rs", "core/tests.rs", "web/public/push-api.js", "android/src/bot/nako/rune/WakeContracts.kt"].includes(file)) continue;
    const source = (await Bun.file(join(clients, file)).text()).replace(/^#\[cfg\(test\)\]\nmod tests \{[\s\S]*?^\}/gm,
      match => match.replace(/[^\n]/g, ""));
    for (const [index, line] of source.split("\n").entries()) {
      if (line.trimStart().startsWith("//")) continue;
      const raw = (file.startsWith("core/") || (file.startsWith("crates/") && file !== "crates/updater/src/lib.rs"))
        && /\bjson!|\bserde_json::Value\b|\.json\s*\(/.test(line);
      if (raw || /['"`][^'"`]*\/api\//.test(line) || /\b(?:get_json|post_json|post_json_timeout|get_json_status)\b/.test(line)) {
        throw Error(`${file}:${index + 1}: declare the Portal operation in contracts/ and use the generated client`);
      }
    }
  }
}
