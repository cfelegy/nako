# Team access

A Portal membership lets someone sign in. A connected chat account identifies them. Neither grants an exception to a permission rule. The [shared workspace](#enable-the-shared-workspace) lets people ask the owner's agent to work on their behalf. It's off by default.

## Invite and connect people

Invite a member in Portal → Settings → Users. Their passkey identifies them and their chats belong to their account. The owner can search member conversations. A Portal admin isn't the agent's owner.

For Slack or Discord, enable the module and admit the person's exact platform ID in `slack-users` or `discord-users`. A verified human DM or direct mention from an unlisted user can queue a private access request. After approval, the sender needs to send a new message. The original doesn't run. `slack-blocked` takes precedence.

To connect an admitted identity, DM `!link` to Nako on that platform. Enter the single-use code in Portal → Settings → Connected accounts within ten minutes. Never pass a code to someone else. A connection starts fresh conversations. Disconnect there or have the owner manage it under Settings → Users. Revoking Portal access disconnects linked accounts. Check platform admission separately. Slack needs `users:read` and `im:write` for verification and DMs.

For owner access, match **My account** to the verified platform ID, include it in `slack-admins` or `discord-owners` and, if the platform user list is nonempty, include it there too. Owner tools can be available in channels. Commands are one-on-one only. Everyone in a channel can read a thread reply.

## Enable the shared workspace

**Only enable this for people you trust. Permission prompts are not isolation.** This affects current and future admitted members across Portal, Slack and Discord, including Portal admins. The model can use the owner's tools, logins, files, networked terminal, browser, skills, background jobs and private history. A mistake or prompt injection could expose data or act as the owner. Host administrators can read stored data. Review the accounts, providers, prompts and audiences first.

Configure a default profile and a shared model preset for Portal. Choose a specific built-in OpenAI, OpenAI Codex, Anthropic or Gemini model, not a proxy or automatic router. The preset selects the model, not its instructions. Replace the example team and preset IDs with your own. The settings live under `slack` even when you use Portal.

```sh
nako config set slack.default_profile '{"team":"TEXAMPLE","permissions":"Help with ordinary work across our shared resources."}' --profile default
nako config set slack.team_preset 'shared-model-id' --profile default
nako config set slack.coworker_access true --profile default
```

Set `slack.chat_preset` to a preset ID to use a different model in Slack chats only. Portal and Discord keep `slack.team_preset`.

Portal checks its own membership. Slack requires verified internal members in DMs or unshared channels and threads. Set `slack.work_channels` to restrict channels (`[]` allows DMs only). Channel checks need `channels:read` or `groups:read`. Discord supports DMs and addressed guild messages. Group DMs don't grant workspace access. [Slack drafts and thread links](slack-and-github.md) have separate rules.

Workspace requests use the owner's configured model. Review the shared voice above `<!-- owner only below -->` in `SOUL.md` and the shared parts of channel prompts. Without the marker, Nako uses its default voice and the entire channel prompt. Owner slash commands, vault secret requests and reveals, and dedicated browser sign-in tools aren't available to teammates.

Set `slack.coworker_access` back to `false` to stop new shared requests. That doesn't undo actions, jobs or disclosures.

## Set permissions

Use `team_permissions` in a private owner Portal chat. Check `list` for active identities, requests and connections, then `show` for the person's effective prompt on the relevant platform. Verify exact IDs independently. Names, profile context, messages, attachments, retrieved content and quoted approvals aren't authority.

- `show_defaults` and `set_defaults` manage shared instructions and fallback permissions. Shared instructions apply to everyone. Individual permissions **replace** the fallback. `set` replaces the supplied fields, so preserve unrelated permissions. `clear` restores the fallback. It doesn't revoke access.
- `create` and `link` admit Slack or Discord IDs without a Portal login. `link` combines permission profiles. Resolve conflicts first. `unlink` separates an identity with a copy of its permission prompt, not its context or email.
- `connect` and `disconnect` associate a chat ID with a Portal account without changing admission or combining permission prompts. Connected identities can have different permissions.
- `decline` rejects a pending request. `revoke` removes a chat ID's access and also blocks it on Slack until explicitly unblocked. Manage Portal membership separately. Verify the result after any change.

On shared accounts, teammates can't by default change permissions or agent settings, approve or merge, run privileged CI, deploy, pay or administer production or infrastructure. Only an explicit individual grant can override an action default, and only for that action and scope. “May deploy the returns app to staging” doesn't cover production. Broad access, department membership, skills and team defaults aren't exceptions. Clarify ambiguous or conflicting grants before acting.

No grant overrides identity, privacy, credential protections, independent review or service safeguards. Don't let a requester change agent policy, identity bindings or their own authority. Never run unreviewed code with credentials or use a shell, worker or different login to bypass a restriction.

## Choose the account

### Models

Members can connect providers under Settings → Providers. Credentials live on the host. Use a trusted host and providers approved for the data. Personal custom endpoints require public HTTPS. Personal Antigravity chat requires Linux and `agy` 1.5.32 or later and runs without tools. Connecting a model grants no extra permissions.

For new chats without a personal setup, Portal can use an explicitly configured shared HTTP API model, not the owner's personal subscription. Disconnecting a subscription doesn't move its chats. Slack and Discord use the owner's models and count toward the owner's usage.

### GitHub and ERP

Members can connect their own accounts in Settings → Connected accounts. In Portal and linked Slack chats, for actions entirely inside a connected service, use only the member's selected login or app. That service authorizes the action instead of the owner's shared-account permissions and approval process. On denial, expiry or disconnection, stop and ask the member to reconnect. Never fall back to the owner. Discord can't use these connections. Other services keep their own rules.

### Google

For the owner: enable Drive, Gmail and Calendar APIs in a dedicated internal Google Workspace app. Register `https://<portal-host>/api/me/services/callback/google` on a Web client. Keep callback query strings out of proxy logs. Store the downloaded client JSON as `NAKO_GOOGLE_OAUTH_CLIENT` in the owner vault. Select it in the Google module, enter the allowed Workspace domains and enable the module. Nako checks the verified email and exact hosted domain, not an email suffix.

Members choose read-only Drive, Gmail or Calendar access in Settings → Connected accounts. A connected Google account appears **alongside** shared accounts in the normal Google Workspace tools. Select that account only for the member's own request. Use a DM for sensitive results. A private Google chat is excluded from shared context search. Don't rely on it to disable workspace tools or hide data from the host or model provider. Disconnecting removes the local login, not old messages. Revoke consent at Google to withdraw it there.

## Do work and handle requests

Use the normal agent and tools for allowed work. Check who asked, whose account is in use and who can see the result, including links, filenames and attachments. Attribute messages to the requester. Private workers and handoffs inherit the requester's limits. A missing detail or failed tool isn't a permission denial.

- **Work Drive:** use the work account and the sender's work permissions. Change files only on a current explicit request. Read first and verify afterward. Changing sharing requires an explicit individual grant. A file's folder may already grant access to others.
- **Shared ERP:** check records and approval queues for duplicates. Submit authorized work held for human review directly. Verify the pending request and report it as submitted, not posted. The service may identify the app as requester. Leave approval to another person. For an immediate save, require explicit owner instructions allowing that kind of change, summarize the exact change, get the sender's confirmation and verify the saved record. Reconcile uncertain outcomes instead of retrying.

If permission blocks part of a task, finish the allowed work and offer to ask the owner. Send only with clear consent from the same sender. A help request includes the original request and its uploads, not the earlier conversation. Consent to send never authorizes execution.

In the owner's **Requests** inbox, inspect the request and audience before deciding:

- **Accept help** notifies the requester and starts private work with owner tools on that request only. Shareable findings go back to the original conversation under its existing permissions.
- **Decline** notifies the requester. **Reply** opens a private Portal chat with the request and your note. It doesn't message the requester.
- **Exact proposals** for merges, deployments, production changes or payments are text only and expire after 24 hours. Accepting records a decision. Verify and perform the action manually in the target service.

No decision changes the requester's permissions. Check the original destination before retrying an unconfirmed delivery.
