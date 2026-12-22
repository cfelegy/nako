/** Shared method lists and argument types for the gateway and Portal server WebSocket link. */

export const TEAM_SKILL = /^\/skill:[a-z0-9][a-z0-9_-]{0,63}(?:\s|$)/;
export const MEMBER_COMMAND = /^(?:\/|!model(?:\s|$))/;

export const BACKEND_SYNC = [
  "owner_requests", "request_count", "request_conversation", "answer_owner_request", "instruct_owner_request",
  "member_team_workspace", "member_google_chat", "member_sessions", "member_model", "member_edit", "member_model_options", "member_set_model",
  "member_set_provider_key", "member_remove_provider_key", "member_set_custom_provider",
  "member_providers", "member_usage", "member_start_signin", "member_finish_signin", "member_signin", "member_cancel_signin", "member_remove_account",
  "agent_errors", "turn_timings", "turn_timeline", "search_sessions", "sessions", "archived_sessions", "snoozed_sessions",
  "thread_page", "thread_status", "chat_of", "chats_of", "title_of", "session_of", "sessions_of",
  "set_title", "set_archived", "is_archived", "set_pinned", "set_snooze", "is_snoozed", "set_yolo", "commands", "processes", "process_log",
  "models", "model", "usage", "use_reset",
  "secrets", "secret", "set_secret", "create_secret", "remove_secret", "agent_passkeys", "save_agent_passkey", "assert_agent_passkey", "remove_agent_passkey",
  "vault_logins", "save_vault_login", "vault_login_secret", "vault_login_totp", "remove_vault_login", "import_bitwarden",
  "providers", "set_custom_provider", "set_provider_key", "remove_provider_key", "start_provider_signin", "provider_signin",
  "start_account_signin", "finish_account_signin", "account_signin", "cancel_account_signin", "remove_account",
  "mcp_servers", "mcp_catalog", "mcp_install", "mcp_add", "mcp_set_enabled", "mcp_remove", "mcp_test",
  "mcp_set_tools", "mcp_start_signin", "mcp_signin", "mcp_cancel_signin", "mcp_oauth_callback",
  "model_options", "set_model_options", "session_model",
  "slack_judge", "set_slack_judge", "comment_judge", "set_comment_judge",
  "modules", "set_module", "module_account",
  "comment_watch_list", "comment_watch_add", "comment_watch_remove",
  "chat_votes", "set_vote",
  "gateway_log", "gateway_filters", "gateway_message", "gateway_context", "active_turns",
  "docs_list", "docs_read", "docs_search", "docs_asset",
  "desktops", "chat_desktops", "desktop_open", "desktop_view", "desktop_stop", "desktop_purge", "desktop_vault_check",
] as const;

export const BACKEND_ASYNC = [
  "machine_poll", "machine_states", "machine_stop", "machine_forget", "machine_chat", "machine_status", "machine_cancel", "machine_release", "machine_dive", "machine_frame",
  "restart_work", "restart_thread", "gateway_handoff", "new_thread", "adopt", "inbound", "member_upload", "member_inbound", "member_google_inbound", "member_create_with_model", "send_now", "delete_chat", "member_delete_chat", "resolve", "set_session_model",
] as const;

export const BACKEND_METHODS = [...BACKEND_SYNC, ...BACKEND_ASYNC] as const;
export type BackendMethod = (typeof BACKEND_METHODS)[number];

export const MCP_WRITES = [
  "mcp_install", "mcp_add", "mcp_set_enabled", "mcp_remove", "mcp_set_tools", "mcp_start_signin", "mcp_cancel_signin",
] as const satisfies readonly BackendMethod[];
export type McpWrite = (typeof MCP_WRITES)[number];

export const OFFLINE_READS = [
  "thread", "thread_page", "thread_status", "chat_of", "chats_of", "title_of", "session_of", "sessions_of", "search_sessions",
] as const;
export type OfflineReadMethod = (typeof OFFLINE_READS)[number];

/** Gateway events for the Hub. GatewayLink handles release_queued directly. */
export const HUB_EVENT_CALLS = [
  "turn_started", "turn_finished", "outgoing", "ask", "tool", "message_steered", "sync_turns",
  "sessions_changed", "snooze_woke", "chat_deleted", "secrets_changed", "providers_changed", "mcp_changed",
] as const;
export type HubEventCall = (typeof HUB_EVENT_CALLS)[number];

/** Calls from the gateway to the Portal server. */
export const HUB_CALLS = [...HUB_EVENT_CALLS, "release_queued"] as const;
export type HubCall = (typeof HUB_CALLS)[number];

export type HubCallArgs = {
  turn_started: [chat: string];
  turn_finished: [chat: string, outcome: string];
  outgoing: [chat: string, messageId: string, text: string];
  ask: [chat: string, request: Record<string, unknown>];
  tool: [session: string, callId: string, name: string, context: string, state: string];
  message_steered: [chat: string, messageId: string, rowId: number | null];
  sync_turns: [turns: unknown[]];
  sessions_changed: [];
  snooze_woke: [session: string, title: string];
  chat_deleted: [sessions: string[]];
  secrets_changed: [];
  providers_changed: [];
  mcp_changed: [];
  release_queued: [versionOrState: unknown];
};
