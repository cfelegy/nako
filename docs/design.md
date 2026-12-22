# Designing Nako

Use these six decisions to design and review changes. They describe what to optimize for. The [development guide](development.md) maps them to the current implementation.

## 1. Put capability first

The goal is for Nako to do any task an agent can do, and do it well. Start with a real request. What can Nako finish now that it couldn't before? Is the result better? Does the person have to do less?

Test the whole task, including recovery when something goes wrong. If someone has to copy an ID between tools, repeat a decision from yesterday or walk Nako through a retry, look for the missing capability before adding another step for the person.

## 2. Build one agent, accessible everywhere

- The **agent** reasons, runs tools, stores and retrieves memory and context, and learns through skills. It must work on its own, without Portal.
- **Portal** is the application layer. It connects services, supplies integration tools, verifies identity, routes and schedules work, and delivers results. It must work without an open client.
- **Clients** show state, collect input and handle device features such as notifications. They don't decide how to solve a task.

Ask what should still work if the window closes, or if the next request comes from Slack instead. Put the reasoning in the agent, the Slack connection in Portal and the presentation in the client. Don't build a second agent for a new interface.

## 3. Make context searchable by default

Nako should be able to answer “why did we decide that?” without knowing which app the discussion happened in. When adding an integration, make its eligible history available automatically through the common context interface. Don't make the person remember to save it or make the agent search every service separately.

Represent each item consistently: source, time, author, location or thread, content, stable identity and a link back to the original. Support both text search and freeform read-only SQL over the same records. A new question should usually need a new query, not a new tool.

Preserve access boundaries and provenance. Check the original when the answer depends on freshness or completeness. [Local search coverage](development.md#context) is not a guarantee that every service or historical record has synced.

## 4. Prefer tools over fixed workflows

Expose simple operations that Nako can combine, inspect and retry. Let it choose the sequence for the request at hand. Keep rules that must always hold, like a service's authorization check, in code. Don't turn one successful sequence into the only possible workflow.

Nako learns through skills and searchable context. A skill answers “how do I do this?” Context answers “what happened, who decided and why?” When work looks reusable, Nako should build and verify a small tool for itself, then decide what to keep for next time.

For example, after comparing two supplier exports:

- **Tool:** save a helper that compares two files by a chosen key and reports missing, changed and duplicate rows. Check it on a known example. It shouldn't know which supplier or week prompted it.
- **Skill:** for quick recall, describe when to compare exports, how to choose the key, how to run the helper and how to verify the result. The skill persists. Its short description appears in the system prompt; Nako loads the body and supporting files on demand.
- **Context:** for long-term recall, keep which key this supplier agreed to use, why it changed and which rows differed this week in the source document or conversation. Retrieve those facts with their dates and links when needed.

Save the procedure if it will help again. If the only thing worth remembering is a decision, searchable context is enough. Don't fill the prompt with past results.

## 5. Keep capability separate from permission

Start with the same capable agent for everyone. Use the verified person's permission prompt to guide what Nako may do for them, rather than maintaining a smaller agent or a separate workflow for each role. Access to a tool isn't approval to use it.

For each proposed hard limit, name the failure it prevents, the legitimate work it would block and why a narrower check or an instruction won't do. Enforce real boundaries at the point of use: verify the sender and audience, protect private data and credentials, respect the selected account's authority and preserve required independent review. A prompt isn't isolation.

For example, someone may be allowed to prepare a change but not merge it. Keep the editing and verification tools available. Check merge authority and required reviews at the merge, not by disabling repository access. See [team access](team.md) for the current rules.

## 6. Document decisions, not history

Keep the [README](../README.md) for purpose, installation and navigation. Keep lasting design decisions and their reasons here. Put setup, current behavior and limits in the relevant feature guide. Link to the right place instead of copying instructions.

When behavior changes, update its guide in the same change and remove advice that no longer applies. If a design decision changes, explain the new tradeoff here. Leave the sequence of patches and retired alternatives in Git.
