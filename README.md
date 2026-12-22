<p align="center">
  <img src="assets/banner.png" alt="nako" width="100%">
</p>

Nako is a personal agent that can use tools, search past conversations and documents, and learn how to repeat useful work. Run the agent on its own or reach it through Portal on the web, desktop, Android, Slack and Discord.

## Install

**macOS / Linux**

```bash
curl -fsSL https://nako.bot/install.sh | bash
```

For nightly instead of stable:

```bash
curl -fsSL https://nako.bot/install.sh | bash -s -- --nightly
```

**Windows (PowerShell)**

```powershell
iex (irm https://nako.bot/install.ps1)
```

For nightly on Windows:

```powershell
& ([scriptblock]::Create((irm https://nako.bot/install.ps1))) -Nightly
```

On first run, open the one-time link in Chrome or Edge, register a passkey and set up a model provider. The installer sets up a background service. To update, use the button next to Nako's version in Portal or rerun the installer for your channel.

## Guides

- [Design principles](docs/design.md): what belongs in the agent, Portal and clients, and how Nako learns.
- [Team access](docs/team.md): invite people, connect accounts and set permissions.
- [Slack and GitHub](docs/slack-and-github.md): configure draft pull requests, thread links and reviews.
- [Desktops](docs/desktops.md): run browser tasks, sign in and take control.
- [Development](docs/development.md): run locally, embed the agent and understand releases.

## Contributing

Read the [design principles](docs/design.md) and [contributor instructions](AGENTS.md) before making or reviewing changes.

Never hardcode personal names, email addresses, account IDs or channel details in code, prompts or defaults. Read them from instance or module settings. Use fictional data in tests, demos and examples.

On Slack and Discord, identify the owner by matching the sender’s platform ID to “My account” in that module. A display name or admin role is not proof of identity, and linking an account grants no permissions.

Reviewers: block changes that break these rules.
