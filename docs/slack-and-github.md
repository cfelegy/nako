# Slack and GitHub

These optional integrations don't replace [team access](team.md). Configure each for the specific people, channels and repositories it should cover.

## Draft pull requests from Slack

To accept code requests in a non-shared Slack channel, map it to one private repository. Only explicitly listed full workspace members can start a draft request by tagging the bot. If the bot asks for clarification after a draft attempt, the same person can answer once in that thread without tagging again. Pending questions survive gateway restarts for up to an hour. A tagged retry can use the same sender’s recent clarification. Listed teammates can accept an offer to send the exchange to the owner’s inbox instead of opening a draft. A connected or blocked GitHub account excludes the shared draft tool. An optional feedback bot's thread root supplies context, never authority. The app needs access to channel info, members and thread history.

By default, the channel accepts drafts from `slack-users`. Setting either list replaces that default. `requesters` must also be in `slack-users`. `draft_only` admits unlinked users outside `slack-users` just for these requests and answers here, and needs `slack.team_preset`. This exception alone never grants access in DMs or other channels. Remove the channel entry to turn off drafts.

Use a GitHub App with contents and pull requests write access. Save the private key in the vault and reference its name. Choose an exact preset allowed to see the source, request and open PR titles.

```sh
nako config set slack.draft_channels.CEXAMPLE '{"team":"TEXAMPLE","feedback_bot":"BEXAMPLE","requesters":["UTEAM"],"draft_only":["ULOCAL"],"repo":"example/project","id":101,"base":"develop","roots":["src/ui/"],"app_id":301,"installation":201,"key":"DRAFT_APP_PRIVATE_KEY","preset":"shared","allow_same_repo":true}' --profile default
```

The isolated editor can change existing source files under the listed directories. It can't run code, merge or deploy. Slack gets the link, not the source. There's one draft per thread. If delivery is uncertain, check GitHub before starting another thread.

`allow_same_repo` means you trust those senders to propose code on new branches in that repository. The commit requests that GitHub skip push and pull request CI. This does **not** stop `pull_request_target`, webhooks or other automation. Only enable it where unreviewed branches and drafts cannot run privileged jobs. Review the patch and push a reviewed commit before running checks.

To disable drafts in that channel:

```sh
nako config unset slack.draft_channels.CEXAMPLE --profile default
```

## Links to previous Slack messages

To let a listed teammate find their own earlier messages, set `slack.thread_links` to a list like `[{"team":"TEXAMPLE","user":"UMEMBER","channel":"CASK","source":"CNOTES"}]`. Off by default. Use one source per sender and destination. The sender must be an internal member and tag the bot in the destination. Both channels must be private and unshared, with the bot in both and every destination member in the source.

The model can look up a literal phrase from the current request. Up to three logged matches are checked against Slack. Only links, not excerpts, go to the model. Approve the destination for permanent links: removing the rule stops new searches, not access to earlier replies or chat history. The bot needs `groups:read`, `groups:history` and `users:read`.

## GitHub reviews

Use review settings to choose eligible repositories and exclusions. For automatic review, the PR must be open, out of draft and not a cutover. GitHub must identify the human author as an owner, member or collaborator, or the author must be the configured human owner. The author or configured owner can trigger review by opening, reopening or marking the PR ready.

Set the owner's numeric GitHub ID in review settings. Only that person can request a review by tagging the bot in a PR comment. Watched automatic reviews check new heads. Ordinary comments, Slack replies and CI results can send notifications without starting a review.
