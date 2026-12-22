# Nako Portal

Portal connects the [agent](../agent/README.md) to people and services. The gateway can run integrations, scheduled work and delivery without an open client. See the [design principles](../docs/design.md) and [team access](../docs/team.md).

- [Gateway](server/gateway/): hosts the agent, verifies identity and permissions, and connects tools and transports.
- [Server](server/serve.ts): serves the HTTP and WebSocket APIs, handles passkey sign-in and manages the gateway connection. The [internal protocol](protocol/) is separate from the [public client contracts](../docs/development.md#client-contracts).
- [Rune clients](../clients/README.md): connect to the server's origin. `web-dist/` is built output, not editable source.

Follow [local setup](../docs/development.md#local-setup) and [run the gateway and server](../docs/development.md#run-the-gateway-locally) in isolation. Run `bun run check` in `server/` to verify generated bindings, types, lint and tests. See [releases](../docs/development.md#releases) for publishing and updates.
