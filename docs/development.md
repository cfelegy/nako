# Developing Nako

Start with the [design principles](design.md) and [contributor rules](../AGENTS.md). For a normal install, use the [released build](../README.md#install).

## Local setup

On Linux or macOS, use Bun (the release workflow uses 1.4.2). From the repository root:

```sh
bun run setup
bun run check
```

This installs dependencies, then runs static checks and tests for the agent and Portal server. Set `NAKO_TEST_POSTGRES_URL` to a disposable database to include Postgres integration tests. Verification is local. There is no PR CI. For Rune changes, see [clients](../clients/README.md).

## Where changes belong

- [Agent](../agent/README.md): `agent/src/agent/` runs conversations, calls models and executes tools. The core manages history, memory, context and skills.
- [Portal](../portal/README.md): `portal/server/gateway/` hosts the agent, verifies senders, supplies tools and context sources, schedules work and handles delivery. The HTTP and WebSocket server in `portal/server/` authenticates clients and talks to the gateway over an authenticated loopback link. Neither needs an open client.
- [Clients](../clients/README.md): `clients/core/` and `clients/crates/` share Rune UI, state and API code. Platform code lives in `clients/desktop/`, `clients/web/` and `clients/android/`. Clients use Portal, not the agent database.

### Context

The [core search tool](../agent/src/tools/context-core.ts) exposes `search_context` over local chats and cached documents. [Portal](../portal/server/gateway/context.ts) adds logged Slack, Discord and GitHub PR events and determines the reader's scope. For a new source, log eligible records through the shared event log, register the source and check that both text search and SQL return the original source link for an authorized reader.

Use `query` for ranked text matches, `doc_id` for a whole cached document or `sql` for one read-only SQLite query. For example, to trace a decision across sources:

```sql
SELECT at, who, place, text, link
FROM context
WHERE text LIKE '%supplier key%'
ORDER BY at DESC LIMIT 10;
```

`at` is UTC in Unix seconds. With `query` and `sql` together, `hits` contains the ranked matches. Use the service itself for Gmail, Calendar, GitHub code and CI, events predating logging or anything that needs live data.

Google Drive sync runs each cycle in a [child process](../portal/server/gateway/docs/drive-cycle.ts) because indexing a large sheet blocks its thread. Keep heavy synchronous document work out of the gateway process. The ERP provider still runs in the gateway because it needs the vault.

## Embed the standalone agent

Import the core directly from the repository root. Run the example in a clean environment with `NAKO_BUN_HOME` pointing to an isolated directory configured with a test model. The standalone default trusts its caller. Don't expose it directly to external messages.

```ts
import { CoreRuntime } from "./agent/src/agent/runtime.ts";
import { createCoreAgent } from "./agent/src/agent/facade.ts";
import { openDatabase } from "./agent/src/db/database.ts";

const rootHome = process.env.NAKO_BUN_HOME;
if (!rootHome) throw new Error("Set NAKO_BUN_HOME to an isolated agent home");
const runtime = new CoreRuntime({ rootHome, database: await openDatabase(`${rootHome}/state.db`) });
runtime.facade = createCoreAgent(runtime, { connectMcp: false });
try {
  const result = await runtime.handleInbound({ platform: "local", chatId: "example", text: "hello" });
  console.log(result.text);
} finally {
  await runtime.close();
}
```

## Run the gateway locally

`bun run agent serve` starts the gateway via `agent/bin/nako-bun.ts`. `--no-portal` disables the server link, not the gateway or its tools. Use a fresh home and a clean environment so the process cannot inherit a running router's address or credentials:

```sh
sandbox=$(mktemp -d)
env -i HOME="$sandbox" PATH="$PATH" NAKO_BUN_HOME="$sandbox/agent" \
  bun run agent serve --port 0 --no-portal --no-cron --no-doc-sync --no-discord --no-slack --no-mcp
```

To include the Portal server, start `bun run portal /path/to/sandbox/server.json` first in the same clean environment. Use a sandbox data directory, fresh tokens and two unused consecutive ports for the server and its control endpoint. Replace `--no-portal` in the gateway command with `--portal-dir /path/to/sandbox/data` pointing at that server's data directory. Never run a second writer against a live store.

## Client contracts

[Portal contracts](../portal/server/contracts/index.ts) describe the public HTTP routes and live socket, not the internal gateway protocol. Portal owns the Zod schemas. Rune builds from committed bindings and does not need Bun to compile.

1. Add the operation in its domain under `portal/server/contracts/`. Export named schemas for JSON bodies, queries and replies. Use `.optional()` for an omitted key and `.nullable()` for a required key that can be `null`. Mark binary, streaming and redirect responses explicitly. Register any new domain in `index.ts`.
2. Implement the matching route. Check access before reading input. Use `readBody` for JSON and `json` for replies. Portal checks successful JSON before returning it, without stripping extra keys. Startup compares the assembled routes in both directions, including in server tests.
3. Run `bun run contracts` at the root. Commit changes to `clients/crates/contracts/src/contracts.rs`, `clients/crates/api/src/api.rs`, `clients/android/src/bot/nako/rune/WakeContracts.kt` and `clients/web/public/push-api.js` with the schema. Use the generated operation rather than building URLs or JSON in the client. Extend the generator and decoder together for any unsupported shape.
4. Run `bun run check` and `(cd clients && cargo test --locked && cargo check --locked --lib --target wasm32-unknown-unknown)` locally to catch stale bindings, hand-written API paths, and web compilation errors.

Clients ignore extra object keys. Add optional fields first and keep old keys until older clients and servers have rolled over. New enum variants also need a coordinated rollout.

## Releases

Squash feature PRs into `develop`. Promote `develop` to `main` by PR with a merge commit. Never push directly to either branch.

Only the [release workflow](../.github/workflows/release.yml) publishes the agent and Portal. Each merge to `develop` replaces `nightly`. A `v*` tag on a `main` commit publishes a stable release. The source archive includes the latest published Rune web build in `portal/web-dist/`, not necessarily the same commit. Publish Rune builds separately with the [local release script](../scripts/release/release-desktop-local.sh).

Use the update button beside Nako's version in Portal. Don't edit an installed release or run services from a checkout. The [installer](../scripts/install.sh) remembers the channel. On Linux with a configured Portal, the [systemd](../scripts/systemd/) supervisor runs a router that owns incoming connections. An update sends new work to the new gateway worker while the old one finishes active turns. The Portal server has its own lifecycle. [macOS launch agents](../scripts/launchd/) and [Windows scheduled tasks](../scripts/install.ps1) restart the agent on update.
