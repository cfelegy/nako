// Generated from Portal by bun run contracts. Do not edit.

pub const SOCKET: &str = "/ws";

pub fn remove_comment_watch(id: &str) -> Call<RemovedCommentWatch> {
    let path = format!("/api/comment-watch/{}", segment(id));
    Call::new(Method::DELETE, path, Body::None)
}

pub fn clear_location() -> Call<Acknowledged> {
    let path = "/api/location".to_owned();
    Call::new(Method::DELETE, path, Body::None)
}

pub fn list_agent_passkeys() -> Call<Vec<AgentPasskeyInfo>> {
    let path = "/api/agent-passkeys".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_commands() -> Call<Vec<CommandItem>> {
    let path = "/api/commands".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_comment_judge() -> Call<CommentJudge> {
    let path = "/api/comment-judge".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_comment_watches() -> Call<Vec<CommentWatch>> {
    let path = "/api/comment-watch".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn desktop_session(query: DesktopSessionQuery) -> Call<Raw> {
    let mut path = "/api/desktop/session".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("code", &query.code);
    params.append_pair("verifier", &query.verifier);
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_desktops() -> Call<Vec<DesktopInfo>> {
    let path = "/api/desktops".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_dictation(query: DictationQuery) -> Call<DictationState> {
    let mut path = "/api/dictation".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.models { params.append_pair("models", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_docs() -> Call<DocsListResponse> {
    let path = "/api/docs".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub const GET_DOC_ASSET_PATH: &str = "/api/docs/asset";

pub fn get_doc_asset(query: DocAssetQuery) -> Call<Raw> {
    let mut path = "/api/docs/asset".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.id { params.append_pair("id", value); }
    if let Some(value) = &query.name { params.append_pair("name", value); }
    if let Some(value) = &query.download { params.append_pair("download", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_doc(query: DocItemQuery) -> Call<DocContentResponse> {
    let mut path = "/api/docs/item".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.id { params.append_pair("id", value); }
    if let Some(value) = &query.tab { params.append_pair("tab", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn search_docs(query: DocsSearchQuery) -> Call<DocsSearchResponse> {
    let mut path = "/api/docs/search".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.q { params.append_pair("q", value); }
    if let Some(value) = &query.limit { params.append_pair("limit", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_environments() -> Call<EnvironmentsData> {
    let path = "/api/environments".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_errors(query: ErrorsQuery) -> Call<ErrorPage> {
    let mut path = "/api/errors".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.before { params.append_pair("before", value); }
    if let Some(value) = &query.shell { params.append_pair("shell", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub const FILE_PATH: &str = "/api/file";

pub fn file(query: FileQuery) -> Call<Raw> {
    let mut path = "/api/file".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("session", &query.session);
    params.append_pair("path", &query.path);
    if let Some(value) = &query.row { params.append_pair("row", value); }
    if let Some(value) = &query.download { params.append_pair("download", value); }
    if let Some(value) = &query.thumbnail { params.append_pair("thumbnail", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_gateway_context(query: GatewayContextQuery) -> Call<GatewayContextPage> {
    let mut path = "/api/gateway/context".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.platform { params.append_pair("platform", value); }
    if let Some(value) = &query.channel { params.append_pair("channel", value); }
    if let Some(value) = &query.message { params.append_pair("message", value); }
    if let Some(value) = &query.dir { params.append_pair("dir", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_gateway_filters() -> Call<GatewayFilters> {
    let path = "/api/gateway/filters".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_gateway_log(query: GatewayLogQuery) -> Call<GatewayLogPage> {
    let mut path = "/api/gateway/log".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    for value in query.platform.iter().flatten() { params.append_pair("platform", value); }
    for value in query.channel.iter().flatten() { params.append_pair("channel", value); }
    for value in query.user.iter().flatten() { params.append_pair("user", value); }
    for value in query.kind.iter().flatten() { params.append_pair("kind", value); }
    for value in query.text.iter().flatten() { params.append_pair("text", value); }
    if let Some(value) = &query.to { params.append_pair("to", value); }
    if let Some(value) = &query.before { params.append_pair("before", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_gateway_message(query: GatewayMessageQuery) -> Call<GatewayMessage> {
    let mut path = "/api/gateway/message".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.platform { params.append_pair("platform", value); }
    if let Some(value) = &query.channel { params.append_pair("channel", value); }
    if let Some(value) = &query.message { params.append_pair("message", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_gateway_restart() -> Call<GatewayRestart> {
    let path = "/api/gateway/restart".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_groups() -> Call<Vec<GroupSummary>> {
    let path = "/api/groups".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_group(group: &str) -> Call<GroupOverviewData> {
    let path = format!("/api/groups/{}", segment(group));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_group_overview(group: &str) -> Call<GroupOverviewData> {
    let path = format!("/api/groups/{}/overview", segment(group));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_inbox() -> Call<Vec<InboxItem>> {
    let path = "/api/inbox".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_location() -> Call<LocationSnapshot> {
    let path = "/api/location".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_machine_load() -> Call<MachineLoad> {
    let path = "/api/machine-load".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_machines() -> Call<Vec<LocalMachine>> {
    let path = "/api/machines".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn publish_machine(id: &str) -> Call<Raw> {
    let path = format!("/api/machines/{}/publish", segment(id));
    Call::new(Method::GET, path, Body::None)
}

pub fn list_mcp_servers() -> Call<McpList> {
    let path = "/api/mcp".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_mcp_catalog() -> Call<Vec<McpCatalogEntry>> {
    let path = "/api/mcp/catalog".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn finish_mcp_oauth(name: &str, query: McpOauthCallbackQuery) -> Call<Raw> {
    let mut path = format!("/api/mcp/oauth/callback/{}", segment(name));
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.code { params.append_pair("code", value); }
    if let Some(value) = &query.state { params.append_pair("state", value); }
    if let Some(value) = &query.error { params.append_pair("error", value); }
    if let Some(value) = &query.iss { params.append_pair("iss", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_mcp_signin(flow: &str) -> Call<McpSignin> {
    let path = format!("/api/mcp/signin/{}", segment(flow));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_me() -> Call<Me> {
    let path = "/api/me".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_connections() -> Call<ChatConnections> {
    let path = "/api/me/connections".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_services() -> Call<WorkServices> {
    let path = "/api/me/services".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn service_callback() -> Call<Raw> {
    let path = "/api/me/services/callback/erp".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn google_service_callback() -> Call<Raw> {
    let path = "/api/me/services/callback/google".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_model() -> Call<DefaultModel> {
    let path = "/api/model".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_model_picks() -> Call<ModelPicks> {
    let path = "/api/model-picks".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_model_options(query: ModelOptionsQuery) -> Call<ModelOptions> {
    let mut path = "/api/model/options".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.provider { params.append_pair("provider", value); }
    if let Some(value) = &query.model { params.append_pair("model", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_modules() -> Call<Vec<ModuleInfo>> {
    let path = "/api/modules".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn master_password_status() -> Call<MasterPasswordStatus> {
    let path = "/api/nakopass/password".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn owner_requests() -> Call<RequestInbox> {
    let path = "/api/owner-requests".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn request_count() -> Call<RequestCount> {
    let path = "/api/owner-requests/count".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn request_conversation(id: &str) -> Call<RequestConversation> {
    let path = format!("/api/owner-requests/{}/conversation", segment(id));
    Call::new(Method::GET, path, Body::None)
}

pub fn list_passkeys() -> Call<Vec<Passkey>> {
    let path = "/api/passkeys".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_providers() -> Call<Vec<ProviderInfo>> {
    let path = "/api/providers".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_account_signin(slug: &str, attempt: &str) -> Call<AccountSigninState> {
    let path = format!("/api/providers/{}/accounts/signin/{}", segment(slug), segment(attempt));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_provider_signin(slug: &str, session: &str) -> Call<ProviderSigninStatus> {
    let path = format!("/api/providers/{}/signin/{}", segment(slug), segment(session));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_push_key() -> Call<PushKey> {
    let path = "/api/push/key".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_release(query: ReleaseQuery) -> Call<ServerReleaseState> {
    let mut path = "/api/release".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.check { params.append_pair("check", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn search_chats(query: SearchQuery) -> Call<Vec<SearchHit>> {
    let mut path = "/api/search".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.q { params.append_pair("q", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_secrets() -> Call<Vec<SecretInfo>> {
    let path = "/api/secrets".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_secret(name: &str) -> Call<SecretValue> {
    let path = format!("/api/secrets/{}", segment(name));
    Call::new(Method::GET, path, Body::None)
}

pub fn sessions() -> Call<Vec<SessionRow>> {
    let path = "/api/sessions".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn archived_sessions() -> Call<Vec<ArchivedSession>> {
    let path = "/api/sessions?archived=only".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn snoozed_sessions() -> Call<Vec<SnoozedSession>> {
    let path = "/api/sessions?snoozed=only".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn open_session(session: &str, query: PageQuery) -> Call<OpenSession> {
    let mut path = format!("/api/sessions/{}", segment(session));
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.paging { params.append_pair("paging", value); }
    if let Some(value) = &query.since { params.append_pair("since", value); }
    if let Some(value) = &query.before { params.append_pair("before", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn chat_desktops(session: &str, query: ChatDesktopQuery) -> Call<ChatDesktops> {
    let mut path = format!("/api/sessions/{}/desktops", segment(session));
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.preview { params.append_pair("preview", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_session_model(session: &str) -> Call<SessionModel> {
    let path = format!("/api/sessions/{}/model", segment(session));
    Call::new(Method::GET, path, Body::None)
}

pub fn list_processes(session: &str) -> Call<Vec<BackgroundProcess>> {
    let path = format!("/api/sessions/{}/processes", segment(session));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_process_log(session: &str, process: &str) -> Call<ProcessLog> {
    let path = format!("/api/sessions/{}/processes/{}/log", segment(session), segment(process));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_votes(session: &str) -> Call<std::collections::HashMap<String, i32>> {
    let path = format!("/api/sessions/{}/votes", segment(session));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_slack_judge() -> Call<SlackJudge> {
    let path = "/api/slack-judge".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn list_timings(query: TimingsQuery) -> Call<TimingsPage> {
    let mut path = "/api/timings".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.session { params.append_pair("session", value); }
    if let Some(value) = &query.before { params.append_pair("before", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn get_turn_timeline(turn: &str) -> Call<TurnTimeline> {
    let path = format!("/api/timings/{}", segment(turn));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_usage(query: UsageQuery) -> Call<UsageData> {
    let mut path = "/api/usage".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.provider { params.append_pair("provider", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn list_users() -> Call<PortalUsers> {
    let path = "/api/users".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_user_prompt(account_id: &str) -> Call<UserPrompt> {
    let path = format!("/api/users/{}/prompt", segment(account_id));
    Call::new(Method::GET, path, Body::None)
}

pub fn list_vault_logins() -> Call<Vec<VaultLoginInfo>> {
    let path = "/api/vault-logins".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_voice() -> Call<VoiceSettings> {
    let path = "/api/voice".to_owned();
    Call::new(Method::GET, path, Body::None)
}

pub fn get_voice_clip(clip: &str) -> Call<Raw> {
    let path = format!("/api/voice/clips/{}", segment(clip));
    Call::new(Method::GET, path, Body::None)
}

pub fn get_voice_options(provider: &str) -> Call<VoiceOptions> {
    let path = format!("/api/voice/providers/{}/options", segment(provider));
    Call::new(Method::GET, path, Body::None)
}

pub fn wake_stream(query: WakeStreamQuery) -> Call<Raw> {
    let mut path = "/api/wake/stream".to_owned();
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    if let Some(value) = &query.alerts { params.append_pair("alerts", value); }
    let query = params.finish();
    if !query.is_empty() { path.push('?'); path.push_str(&query); }
    Call::new(Method::GET, path, Body::None)
}

pub fn save_agent_passkey(body: AgentPasskeyWrite) -> Call<AgentPasskeyInfo> {
    let path = "/api/agent-passkeys".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn assert_agent_passkey(body: AgentPasskeyAssert) -> Call<AgentPasskeyAssertion> {
    let path = "/api/agent-passkeys/assert".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn assert_verified_passkey(body: VerifiedPasskeyAssert) -> Call<AgentPasskeyAssertion> {
    let path = "/api/agent-passkeys/verify/assert".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn agent_passkey_verification(body: PasskeyVerificationScope) -> Call<LoginOptions> {
    let path = "/api/agent-passkeys/verify/options".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn save_verified_passkey(body: VerifiedPasskeyWrite) -> Call<AgentPasskeyInfo> {
    let path = "/api/agent-passkeys/verify/save".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_agent_passkey(name: &str) -> Call<SecretRemoval> {
    let path = format!("/api/agent-passkeys/{}/remove", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_comment_judge(body: ModelSelection) -> Call<CommentJudge> {
    let path = "/api/comment-judge".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn add_comment_watch(body: AddCommentWatch) -> Call<CommentWatch> {
    let path = "/api/comment-watch".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn link_desktop(body: DesktopLinkRequest) -> Call<DesktopCode> {
    let path = "/api/desktop/link".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn create_desktop(body: CreateDesktop) -> Call<OpenedDesktop> {
    let path = "/api/desktops".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn purge_desktop(name: &str) -> Call<()> {
    let path = format!("/api/desktops/{}/purge", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn start_desktop(name: &str) -> Call<OpenedDesktop> {
    let path = format!("/api/desktops/{}/start", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn stop_desktop(name: &str) -> Call<()> {
    let path = format!("/api/desktops/{}/stop", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn desktop_video(name: &str, body: DesktopStream) -> Call<Raw> {
    let path = format!("/api/desktops/{}/video", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn view_desktop(name: &str, body: DesktopRequest) -> Call<DesktopReply> {
    let path = format!("/api/desktops/{}/view", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn update_dictation(body: DictationUpdate) -> Call<DictationState> {
    let path = "/api/dictation".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn transcribe(body: Vec<u8>) -> Call<TranscribeResponse> {
    let path = "/api/dictation/transcribe".to_owned();
    Call::new(Method::POST, path, Body::Wav(body))
}

pub fn stop_environment(name: &str) -> Call<EnvironmentStopped> {
    let path = format!("/api/environments/{}/stop", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn update_gateway_restart(body: RestartAction) -> Call<GatewayRestart> {
    let path = "/api/gateway/restart".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn create_group(body: CreateGroup) -> Call<ChatGroup> {
    let path = "/api/groups".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn update_group(group: &str, body: UpdateGroup) -> Call<ChatGroup> {
    let path = format!("/api/groups/{}", segment(group));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn archive_idle_in_group(group: &str, body: GroupArchiveIdle) -> Call<GroupArchiveIdleResult> {
    let path = format!("/api/groups/{}/archive-idle", segment(group));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn broadcast_to_group(group: &str, body: GroupBroadcast) -> Call<GroupBroadcastResult> {
    let path = format!("/api/groups/{}/broadcast", segment(group));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_group(group: &str) -> Call<ChatGroup> {
    let path = format!("/api/groups/{}/remove", segment(group));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn spawn_in_group(group: &str, body: GroupSpawn) -> Call<GroupSpawnResult> {
    let path = format!("/api/groups/{}/spawn", segment(group));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn report_location(body: ReportLocation) -> Call<LocationSnapshot> {
    let path = "/api/location".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn finish_login(body: LoginFinish) -> Call<Acknowledged> {
    let path = "/api/login/finish".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn login_options() -> Call<LoginOptions> {
    let path = "/api/login/options".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn logout() -> Call<Acknowledged> {
    let path = "/api/logout".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn pair_machine(body: PairMachine) -> Call<PairedMachine> {
    let path = "/api/machines/pair".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn forget_machine(id: &str) -> Call<Acknowledged> {
    let path = format!("/api/machines/{}/forget", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn poll_machine(id: &str, body: MachinePoll) -> Call<MachineReply> {
    let path = format!("/api/machines/{}/poll", segment(id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn stop_machine(id: &str) -> Call<Acknowledged> {
    let path = format!("/api/machines/{}/stop", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn machine_video(id: &str, body: DesktopStream) -> Call<Raw> {
    let path = format!("/api/machines/{}/video", segment(id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn view_machine(id: &str, body: DesktopRequest) -> Call<DesktopReply> {
    let path = format!("/api/machines/{}/view", segment(id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn install_mcp_catalog(name: &str, body: McpInstall) -> Call<McpServerName> {
    let path = format!("/api/mcp/catalog/{}/install", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn add_mcp_server(body: McpServerSpec) -> Call<McpServerName> {
    let path = "/api/mcp/servers".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_mcp_server_enabled(name: &str, body: McpEnabled) -> Call<Acknowledged> {
    let path = format!("/api/mcp/servers/{}/enabled", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_mcp_server(name: &str) -> Call<Acknowledged> {
    let path = format!("/api/mcp/servers/{}/remove", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn start_mcp_signin(name: &str) -> Call<McpSignin> {
    let path = format!("/api/mcp/servers/{}/signin", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn test_mcp_server(name: &str) -> Call<McpTestResult> {
    let path = format!("/api/mcp/servers/{}/test", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_mcp_server_tools(name: &str, body: McpToolSelection) -> Call<Acknowledged> {
    let path = format!("/api/mcp/servers/{}/tools", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn cancel_mcp_signin(flow: &str) -> Call<Acknowledged> {
    let path = format!("/api/mcp/signin/{}/cancel", segment(flow));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn claim_connection(body: ClaimConnection) -> Call<Acknowledged> {
    let path = "/api/me/connections".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn disconnect_self(body: SetConnection) -> Call<Acknowledged> {
    let path = "/api/me/disconnect".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_owner_name(body: SetOwnerName) -> Call<OwnerName> {
    let path = "/api/me/name".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn connect_application(body: ServiceApplication) -> Call<Acknowledged> {
    let path = "/api/me/services/application".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn disconnect_service(body: SelectService) -> Call<Acknowledged> {
    let path = "/api/me/services/disconnect".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn connect_github(body: GithubToken) -> Call<Acknowledged> {
    let path = "/api/me/services/github".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn new_google_chat() -> Call<GoogleChat> {
    let path = "/api/me/services/google/chat".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn start_google(body: GoogleAccess) -> Call<ServiceLogin> {
    let path = "/api/me/services/google/start".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn start_service(body: SelectService) -> Call<ServiceLogin> {
    let path = "/api/me/services/start".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_model(body: ModelSelection) -> Call<DefaultModel> {
    let path = "/api/model".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn toggle_model_favorite(body: ModelRoute) -> Call<ModelPicks> {
    let path = "/api/model-picks/favorites".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn save_model_preset(body: SaveModelPreset) -> Call<ModelPicks> {
    let path = "/api/model-picks/presets".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_model_preset(id: &str) -> Call<ModelPicks> {
    let path = format!("/api/model-picks/presets/{}/remove", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn refresh_model() -> Call<DefaultModel> {
    let path = "/api/model/refresh".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_module(name: &str, body: ModuleChange) -> Call<Vec<ModuleInfo>> {
    let path = format!("/api/modules/{}", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn module_account(name: &str, body: ModuleAccountLookup) -> Call<ModuleAccount> {
    let path = format!("/api/modules/{}/account", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn vault_assert_passkey(body: AgentPasskeyAssert) -> Call<AgentPasskeyAssertion> {
    let path = "/api/nakopass/assert".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn vault_fill_login(body: NakopassFill) -> Call<NakopassFillValue> {
    let path = "/api/nakopass/fill".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn lock_vault() -> Call<Acknowledged> {
    let path = "/api/nakopass/lock".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_master_password(body: MasterPasswordWrite) -> Call<Acknowledged> {
    let path = "/api/nakopass/password".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn vault_save_passkey(body: VaultPasskeySave) -> Call<AgentPasskeyInfo> {
    let path = "/api/nakopass/save".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn vault_site_suggestions(body: NakopassSite) -> Call<NakopassSuggestions> {
    let path = "/api/nakopass/suggestions".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn unlock_vault(body: VaultUnlock) -> Call<VaultSession> {
    let path = "/api/nakopass/unlock".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn answer_owner_request(id: &str, body: OwnerAnswer) -> Call<RequestInbox> {
    let path = format!("/api/owner-requests/{}", segment(id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn instruct_owner_request(id: &str, body: CreateMessage, files: Vec<reqwest::multipart::Part>) -> Call<RequestInbox> {
    let path = format!("/api/owner-requests/{}/instruction", segment(id));
    let form = reqwest::multipart::Form::new();
    let form = form.text("text", body.text);
    let form = match body.model { Some(value) => form.text("model", serde_json::to_string(&value).expect("form field serializes as JSON")), None => form };
    let form = files.into_iter().fold(form, |form, part| form.part("file", part));
    Call::new(Method::POST, path, Body::Multipart(form))
}

pub fn remove_passkey(id: &str) -> Call<Acknowledged> {
    let path = format!("/api/passkeys/{}/remove", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn save_custom_provider(body: CustomProviderInput) -> Call<Acknowledged> {
    let path = "/api/providers/custom".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn start_account_signin(slug: &str, body: AccountSigninStart) -> Call<AccountSigninPrompt> {
    let path = format!("/api/providers/{}/accounts/signin", segment(slug));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn cancel_account_signin(slug: &str, attempt: &str) -> Call<Acknowledged> {
    let path = format!("/api/providers/{}/accounts/signin/{}/cancel", segment(slug), segment(attempt));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn finish_account_signin(slug: &str, attempt: &str, body: AccountSigninCode) -> Call<AccountSigninResult> {
    let path = format!("/api/providers/{}/accounts/signin/{}/code", segment(slug), segment(attempt));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_provider_account(slug: &str, account: &str) -> Call<Acknowledged> {
    let path = format!("/api/providers/{}/accounts/{}/remove", segment(slug), segment(account));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_provider_key(slug: &str, body: ProviderKey) -> Call<Acknowledged> {
    let path = format!("/api/providers/{}/key", segment(slug));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_provider_key(slug: &str) -> Call<Acknowledged> {
    let path = format!("/api/providers/{}/remove", segment(slug));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn start_provider_signin(slug: &str) -> Call<ProviderSigninStarted> {
    let path = format!("/api/providers/{}/signin", segment(slug));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn subscribe_push(body: PushSubscription) -> Call<Acknowledged> {
    let path = "/api/push/subscribe".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn finish_register(body: RegisterFinish) -> Call<Acknowledged> {
    let path = "/api/register/finish".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn register_options(body: RegisterOptionsRequest) -> Call<RegisterOptions> {
    let path = "/api/register/options".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn start_release_update() -> Call<ServerReleaseState> {
    let path = "/api/release/update".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn answer_request(request: &str, body: AnswerRequest) -> Call<Acknowledged> {
    let path = format!("/api/requests/{}", segment(request));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_secret(name: &str, body: SecretWrite) -> Call<Acknowledged> {
    let path = format!("/api/secrets/{}", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn create_secret(name: &str, body: SecretWrite) -> Call<Acknowledged> {
    let path = format!("/api/secrets/{}/create", segment(name));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_secret(name: &str) -> Call<SecretRemoval> {
    let path = format!("/api/secrets/{}/remove", segment(name));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn create_session(body: CreateChat, files: Vec<reqwest::multipart::Part>) -> Call<CreatedSession> {
    let path = "/api/sessions".to_owned();
    let form = reqwest::multipart::Form::new();
    let form = form.text("text", body.text);
    let form = match body.model { Some(value) => form.text("model", serde_json::to_string(&value).expect("form field serializes as JSON")), None => form };
    let form = match body.temporary { Some(value) => form.text("temporary", serde_json::to_string(&value).expect("form field serializes as JSON")), None => form };
    let form = files.into_iter().fold(form, |form, part| form.part("file", part));
    Call::new(Method::POST, path, Body::Multipart(form))
}

pub fn archive_session(session: &str, body: ArchiveSession) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/archive", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn run_command(session: &str, body: SessionCommand) -> Call<SessionCommandResult> {
    let path = format!("/api/sessions/{}/command", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn delete_session(session: &str) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/delete", segment(session));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_session_group(session: &str, body: SetSessionGroup) -> Call<SessionGroup> {
    let path = format!("/api/sessions/{}/group", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn send_message(session: &str, body: SendMessage, files: Vec<reqwest::multipart::Part>) -> Call<Delivery> {
    let path = format!("/api/sessions/{}/messages", segment(session));
    let form = reqwest::multipart::Form::new();
    let form = form.text("text", body.text);
    let form = match body.id { Some(value) => form.text("id", value), None => form };
    let form = files.into_iter().fold(form, |form, part| form.part("file", part));
    Call::new(Method::POST, path, Body::Multipart(form))
}

pub fn set_thread_meta(session: &str, body: ThreadMetaUpdate) -> Call<ThreadMeta> {
    let path = format!("/api/sessions/{}/meta", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_session_model(session: &str, body: ModelSelection) -> Call<SessionModelResult> {
    let path = format!("/api/sessions/{}/model", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn pin_session(session: &str, body: PinSession) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/pin", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn send_now(session: &str, body: SendNow) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/send-now", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn snooze_session(session: &str, body: SnoozeSession) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/snooze", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn stop_session(session: &str) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/stop", segment(session));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn rename_session(session: &str, body: RenameSession) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/title", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_vote(session: &str, body: ReplyVote) -> Call<Acknowledged> {
    let path = format!("/api/sessions/{}/votes", segment(session));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_slack_judge(body: SlackJudgeUpdate) -> Call<SlackJudge> {
    let path = "/api/slack-judge".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn reset_usage(body: UsageResetRequest) -> Call<UsageResetResult> {
    let path = "/api/usage/reset".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn invite_user(body: InviteUser) -> Call<InviteLink> {
    let path = "/api/users/invite".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn connect_user(account_id: &str, body: SetConnection) -> Call<Acknowledged> {
    let path = format!("/api/users/{}/connect", segment(account_id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn disconnect_user(account_id: &str, body: SetConnection) -> Call<Acknowledged> {
    let path = format!("/api/users/{}/disconnect", segment(account_id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn revoke_user(account_id: &str) -> Call<Acknowledged> {
    let path = format!("/api/users/{}/revoke", segment(account_id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn change_role(account_id: &str, body: ChangeRole) -> Call<Acknowledged> {
    let path = format!("/api/users/{}/role", segment(account_id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn save_vault_login(body: VaultLoginWrite) -> Call<VaultLoginInfo> {
    let path = "/api/vault-logins".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn import_bitwarden(body: BitwardenImportWrite) -> Call<BitwardenImportResult> {
    let path = "/api/vault-logins/import/bitwarden".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_vault_login(id: &str) -> Call<SecretRemoval> {
    let path = format!("/api/vault-logins/{}/remove", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn reveal_vault_login(id: &str) -> Call<VaultLoginSecret> {
    let path = format!("/api/vault-logins/{}/secret", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn vault_login_totp(id: &str) -> Call<VaultTotpCode> {
    let path = format!("/api/vault-logins/{}/totp", segment(id));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn set_voice_active(body: VoiceActive) -> Call<VoiceSettings> {
    let path = "/api/voice/active".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn put_voice_provider(body: VoiceProviderPut) -> Call<VoiceSettings> {
    let path = "/api/voice/providers".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn remove_voice_provider(provider: &str) -> Call<VoiceSettings> {
    let path = format!("/api/voice/providers/{}/remove", segment(provider));
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn speak(body: SpeakText) -> Call<SpokenClip> {
    let path = "/api/voice/speak".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn set_voice_speed(body: VoiceSpeed) -> Call<VoiceSettings> {
    let path = "/api/voice/speed".to_owned();
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}

pub fn test_wake() -> Call<Acknowledged> {
    let path = "/api/wake/test".to_owned();
    Call::new(Method::POST, path, Body::Json(Ok(b"{}".to_vec())))
}

pub fn report_wake(id: &str, body: ReportWake) -> Call<Acknowledged> {
    let path = format!("/api/wake/{}", segment(id));
    Call::new(Method::POST, path, Body::Json(serde_json::to_vec(&body)))
}
