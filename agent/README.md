# Nako agent

The standalone Bun runtime owns the agent loop, model calls, conversations, memory, skills, context search and tool execution. It uses TypeScript, Kysely (SQLite or Postgres) and Zod. See the [design principles](../docs/design.md) for the boundary with Portal.

To run without Portal, [embed the core](../docs/development.md#embed-the-standalone-agent). The CLI entry point in `bin/` starts the [Portal gateway](../docs/development.md#run-the-gateway-locally), even with `--no-portal`.

From `agent/`, install dependencies and run the local checks:

```sh
bun install --frozen-lockfile
bun run check
```
