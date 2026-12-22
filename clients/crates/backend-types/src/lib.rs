#![forbid(unsafe_code)]

pub mod access;
pub mod overlay;

use nako_client_api as api;
use nako_client_contracts as contracts;
use nako_client_contracts::{ApiError, ChatStatus};
use nako_client_model::{
    AgentBuild, AppUpdateState, ArchivedSession, BackgroundProcess, CacheRate, ChatGroup,
    CommandItem, DictationState, DictationUpdate, DocContentResponse, DocsListResponse,
    DocsSearchResponse, EnvironmentsData, ErrorPage, GatewayLogPage, GroupArchiveIdleResult,
    GroupOverviewData, Live, LiveMessage, LiveTool, MachineLoad, McpCatalogEntry, McpList,
    McpTestResult, Me, ModelChoice, ModelPicks, ModelPreset, ModelSelection, ModuleInfo,
    ModuleValue, OpenSession, Passkey, PortalRequest, ProviderInfo, QueuedMessage,
    ReleaseCheckStatus, SearchHit, SecretInfo, ServerReleaseState, SessionRow, SnoozedSession,
    TimingsPage, TurnTimeline, UsageData, VoiceSettings,
};
#[cfg(not(target_arch = "wasm32"))]
use reqwest::header::{COOKIE, HeaderMap, HeaderValue, ORIGIN, USER_AGENT};
use std::collections::HashMap;
use std::path::PathBuf;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;
use tokio::sync::mpsc;

#[cfg(not(target_arch = "wasm32"))]
pub const UA: &str = "NakoDesktop/0.1.0-canary.2 (Rune)";

#[derive(Debug)]
pub enum UploadFile {
    Path(PathBuf),
    Handle(rune::FileHandle),
    Bytes { name: String, bytes: Vec<u8> },
}

impl UploadFile {
    pub fn name(&self) -> String {
        match self {
            Self::Path(path) => path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_owned(),
            Self::Handle(handle) if handle.name().is_empty() => "attachment".to_owned(),
            Self::Handle(handle) => handle.name().to_owned(),
            Self::Bytes { name, .. } => name.clone(),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn spawn_task<F>(fut: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::spawn(fut);
}

#[cfg(target_arch = "wasm32")]
pub fn spawn_task<F>(fut: F)
where
    F: std::future::Future<Output = ()> + 'static,
{
    wasm_bindgen_futures::spawn_local(fut);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DesktopAction {
    Create,
    Start,
    Stop,
    Purge,
}

#[cfg(target_arch = "wasm32")]
pub type DownloadTarget = String;
#[cfg(not(target_arch = "wasm32"))]
pub type DownloadTarget = rune::FileHandle;

#[derive(Debug)]
pub enum BackendCmd {
    Access(u64, crate::access::AccessRequest),
    LoadServices(u64),
    Disconnect,
    /// Drop the live socket and open a new one.
    Relink,
    Connect {
        origin: String,
        cookie: Option<String>,
    },
    StartSignIn {
        origin: String,
    },
    CancelSignIn,
    /// Web: sign in with a passkey, or make one (`setup` is a first-passkey link's token).
    #[cfg(target_arch = "wasm32")]
    PasskeySignIn {
        origin: String,
    },
    #[cfg(target_arch = "wasm32")]
    PasskeyCreate {
        origin: String,
        setup: Option<String>,
    },
    /// Web: ask the browser for notifications and register it with the server.
    #[cfg(target_arch = "wasm32")]
    EnablePush,
    /// Web: approve the desktop app's sign-in and hand its code to the app's loopback port.
    #[cfg(target_arch = "wasm32")]
    ApproveDesktop {
        origin: String,
        link: nako_client_auth::DesktopLink,
    },
    RefreshSessions,
    LoadArchivedSessions,
    LoadSession {
        id: String,
        refresh: bool,
        since: Option<i64>,
    },
    LoadOlder {
        id: String,
        before: i64,
    },
    LoadProcesses {
        session: String,
    },
    LoadProcessLog {
        session: String,
        process_id: String,
    },
    Watch {
        session: Option<String>,
        looking: bool,
    },
    SendMessage {
        session: Option<String>,
        text: String,
        files: Vec<UploadFile>,
        model: Option<ModelSelection>,
        temporary: bool,
        client_id: String,
    },
    RunCommand {
        session: String,
        text: String,
    },
    SendNow {
        session: String,
        id: String,
        timestamp: f64,
    },
    StopTurn {
        session: String,
    },
    AnswerRequest {
        request_id: String,
        result: contracts::RequestAnswer,
    },
    PinSession {
        session: String,
        pinned: bool,
    },
    ArchiveSession {
        session: String,
        archived: bool,
    },
    DeleteSession(String),
    SnoozeSession {
        session: String,
        until: Option<f64>,
    },
    RenameSession {
        session: String,
        title: String,
    },
    LoadSessionModel(String),
    SetSessionModel {
        session: String,
        pick: ModelSelection,
    },
    LoadDefaultModel {
        force_refresh: bool,
    },
    SetDefaultModel {
        pick: ModelSelection,
    },
    RefreshModelPicks,
    ToggleModelFavorite(contracts::ModelRoute),
    SaveModelPreset {
        form: u64,
        preset: ModelPreset,
    },
    RemoveModelPreset {
        id: String,
    },
    Search {
        query: String,
    },
    FetchPreview {
        url: String,
        thumbnail: bool,
        request: std::sync::Arc<()>,
    },
    DownloadFile {
        url: String,
        target: DownloadTarget,
    },
    FetchFile {
        url: String,
    },
    SignOut,

    // Groups
    LoadGroups,
    LoadGroupOverview {
        group: String,
    },
    ArchiveIdleInGroup {
        group: String,
        dry_run: bool,
    },
    LoadMiniThread {
        session: String,
        since: Option<i64>,
    },
    LoadViewerChat {
        session: String,
        request: std::sync::Arc<()>,
        since: Option<i64>,
    },
    SendMiniMessage {
        session: String,
        group: String,
        text: String,
        files: Vec<UploadFile>,
    },
    CreateGroup {
        name: String,
        assign_session: Option<String>,
    },
    SetSessionGroup {
        session: String,
        group: Option<String>,
    },
    UpdateGroup {
        group: String,
        body: contracts::UpdateGroup,
    },
    DeleteGroup {
        group: String,
    },
    ArchiveGroup {
        group: String,
        sessions: Vec<String>,
    },

    // Settings: General / Account / Nako
    SetName {
        name: String,
    },
    /// Rings the owner's phone as a wake-up alarm would.
    #[cfg(target_os = "android")]
    TestWake,
    LoadPasskeys,
    LoadMasterPassword,
    SetMasterPassword(contracts::MasterPasswordWrite),
    RemovePasskey {
        id: String,
    },
    LoadSlackJudge,
    SetSlackJudge {
        pick: ModelSelection,
    },
    LoadVoice,
    SetVoiceActive {
        id: Option<String>,
    },
    SetVoiceSpeed {
        speed: f64,
    },
    LoadDictation {
        include_models: bool,
    },
    UpdateDictation {
        update: DictationUpdate,
    },
    StartDictation,
    CancelDictation,
    FinishDictation,
    TranscribeWav {
        wav: Vec<u8>,
    },

    // Settings: Errors, Performance, Usage, Logs
    LoadErrors {
        before: Option<i64>,
        shell: bool,
    },
    LoadTimings {
        session: Option<String>,
        before: Option<f64>,
    },
    LoadTurnTimeline {
        turn_id: i64,
    },
    LoadUsage {
        generation: u64,
        provider: Option<String>,
    },
    RedeemUsageReset {
        generation: u64,
        provider: String,
        account: String,
        grant: String,
    },
    LoadGatewayFilters(u64),
    LoadGatewayLog {
        generation: u64,
        query: contracts::GatewayLogQuery,
    },

    // Settings: Providers, Secrets, MCP, Desktops, Environments
    LoadProviders,
    StartAccountSignin { form: u64, slug: String },
    PollAccountSignin { slug: String, attempt: String },
    FinishAccountSignin { slug: String, attempt: String, code: String },
    CancelAccountSignin { slug: String, attempt: String },
    SetProviderKey {
        form: u64,
        slug: String,
        value: String,
    },
    RemoveProviderKey {
        slug: String,
    },
    RemoveProviderAccount {
        slug: String,
        account: String,
    },
    SaveCustomProvider {
        form: u64,
        body: contracts::CustomProviderInput,
    },
    LoadProviderIcon {
        form: u64,
        handle: rune::FileHandle,
    },
    LoadSecrets,
    RevealSecret {
        name: String,
        copy: bool,
    },
    SaveSecret {
        name: String,
        value: String,
        note: String,
        form: u64,
        create: bool,
    },
    RemoveSecret {
        name: String,
    },
    LoadModules,
    LookupModuleAccount { name: String, id: String, request: u64 },
    /// Turns a module on or off, saves its settings (all of them), or both.
    SetModule {
        form: Option<u64>,
        name: String,
        enabled: Option<bool>,
        settings: Option<HashMap<String, ModuleValue>>,
    },
    LoadMcp,
    LoadMcpCatalog,
    SetMcpEnabled {
        name: String,
        enabled: bool,
    },
    TestMcp {
        name: String,
    },
    SetMcpTools {
        tool: String,
        name: String,
        tools: Vec<String>,
        on: Vec<String>,
    },
    RemoveMcp {
        name: String,
    },
    InstallMcpCatalog {
        name: String,
        env: HashMap<String, String>,
    },
    AddCustomMcp {
        name: String,
        url: Option<String>,
        command: Option<String>,
        args: Vec<String>,
        token: Option<String>,
    },
    StreamDesktop {
        name: String,
        machine: Option<String>,
        id: std::sync::Arc<()>,
        ticket: String,
        stop: tokio::sync::oneshot::Receiver<()>,
    },
    ViewDesktop {
        name: String,
        machine: Option<String>,
        id: std::sync::Arc<()>,
        request: contracts::DesktopRequest,
    },
    LoadMachines,
    #[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
    PairMachine,
    ShareMachine { enabled: bool, terminal: bool },
    StopMachine(String),
    ForgetMachine(String),
    LoadDesktops { generation: u64, session: Option<String>, preview: bool },
    DesktopAction {
        name: String,
        action: DesktopAction,
    },
    LoadEnvironments,
    StopEnvironment {
        name: String,
    },

    LoadRequests { seq: u64, count_only: bool },
    InstructOwnerRequest { seq: u64, id: String, body: contracts::CreateMessage, files: Vec<UploadFile> },
    RequestConversation { seq: u64, id: String },
    // Docs
    LoadDocsList,
    SearchDocs {
        generation: u64,
        query: String,
    },
    LoadDocItem {
        id: String,
        tab: Option<String>,
    },

    // Native app self-updater
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    StartAutoUpdater,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    CheckAppUpdate {
        manual: bool,
    },
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    InstallAppUpdate {
        staged_path: String,
        version: String,
        update_server_first: bool,
    },

    // Server / portal release updater (`/api/release`)
    CheckServerRelease,
    StartServerReleaseUpdate,
}

#[derive(Debug)]
pub enum MessageDelivery {
    Queued {
        id: String,
        text: String,
        timestamp: f64,
    },
    Started {
        row_id: Option<i64>,
        timestamp: Option<f64>,
    },
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Setting {
    MasterPassword,
    Name,
    Notifications,
    CopySecret(String),
    Reset(String, String),
    McpTool(String, String),
    Install(String),
    AddServer,
    Service(&'static str),
}

#[derive(Debug)]
pub enum BackendEvent {
    Access(u64, Result<crate::access::AccessResult, String>),
    Services(u64, Result<Vec<contracts::WorkAccount>, String>),
    MeLoaded {
        origin: String,
        me: Me,
    },
    NameSaved(String),
    SignedOut,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    SignInUrl {
        url: String,
    },
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    SignInComplete {
        origin: String,
        cookie: String,
    },
    SignInFailed(String),
    /// Web: a passkey ceremony finished; the browser now holds the login cookie.
    #[cfg(target_arch = "wasm32")]
    PasskeyDone,
    WsLinked(bool),
    HubConnected(Option<AgentBuild>),
    HubDisconnected,
    AgentBuild(AgentBuild),
    SessionsLoaded(Vec<SessionRow>),
    SnoozedSessionsLoaded(Vec<SnoozedSession>),
    ArchivedSessionsLoaded(Vec<ArchivedSession>),
    CommandsLoaded(Vec<CommandItem>),
    DefaultModelLoaded(ModelChoice),
    ModelPicksLoaded(ModelPicks),
    SessionLoaded {
        session: OpenSession,
        refresh: bool,
        since: Option<i64>,
    },
    OlderLoaded {
        session_id: String,
        before: i64,
        older: OpenSession,
    },
    ProcessesLoaded {
        session_id: String,
        processes: Vec<BackgroundProcess>,
    },
    ProcessLogLoaded {
        process_id: String,
        output: String,
    },
    SessionModelLoaded {
        session_id: String,
        choice: ModelChoice,
    },
    ModelConfirmationNeeded {
        session_id: String,
        pick: ModelSelection,
        confirmation: String,
        message: String,
    },
    StatusChanged {
        session: String,
        status: Option<ChatStatus>,
        unread: bool,
    },
    RequestAdded {
        session: String,
        request: PortalRequest,
    },
    RequestClosed {
        session: String,
        id: String,
    },
    Alert {
        session: Option<String>,
        title: String,
        body: String,
    },
    SessionMoved {
        from: String,
        to: String,
    },
    TurnStarted {
        session: String,
    },
    LiveMessageUpdate {
        session: String,
        message: LiveMessage,
    },
    LiveToolUpdate {
        session: String,
        tool: LiveTool,
    },
    MessageQueued {
        session: String,
        item: QueuedMessage,
    },
    MessageDelivered {
        session: String,
        client_id: String,
        delivery: MessageDelivery,
    },
    MessageSendFailed {
        session: String,
        client_id: String,
        error: String,
    },
    SendNowFinished {
        session: String,
        error: Option<String>,
    },
    MessageSteered {
        session: String,
        id: String,
        row_id: Option<i64>,
    },
    TurnSynced {
        session: String,
        live: Option<Live>,
        queued: Vec<QueuedMessage>,
    },
    TurnCompleted {
        session: String,
    },
    SessionTitleChanged {
        session: String,
        title: String,
    },
    SessionCreated {
        session: String,
    },
    CommandOutput {
        session: String,
        text: String,
    },
    SearchResults {
        query: String,
        hits: Vec<SearchHit>,
    },
    PreviewFetched {
        request: std::sync::Arc<()>,
        bytes: Option<Vec<u8>>,
    },
    ImageThumbnail {
        url: String,
        bytes: Vec<u8>,
    },
    FileFetched {
        url: String,
        bytes: Vec<u8>,
    },
    DownloadFailed(String),
    FileFailed {
        url: String,
    },
    GroupsLoaded(Vec<ChatGroup>),
    GroupOverviewLoaded {
        group: String,
        data: Box<GroupOverviewData>,
    },
    GroupOverviewFailed {
        group: String,
        error: String,
    },
    GroupArchiveIdleResult {
        group: String,
        result: GroupArchiveIdleResult,
    },
    MiniThreadLoaded {
        session: String,
        opened: Box<OpenSession>,
        since: Option<i64>,
    },
    MiniThreadFailed {
        session: String,
        error: String,
    },
    ViewerChatLoaded {
        request: std::sync::Arc<()>,
        opened: Box<OpenSession>,
        since: Option<i64>,
    },
    ViewerChatFailed {
        request: std::sync::Arc<()>,
        error: String,
    },
    RemoteInvalidated(&'static str),

    // Settings events
    PasskeysLoaded(Vec<Passkey>),
    MasterPasswordStatus(bool),
    SlackJudgeLoaded(Option<ModelChoice>),
    VoiceLoaded(Option<VoiceSettings>),
    DictationLoaded(Option<DictationState>),
    DictationRecordingStarted,
    DictationRecordingTick {
        elapsed_secs: u32,
        level: f32,
    },
    DictationTranscribing,
    DictationTranscript(String),
    DictationCancelled,
    DictationFailed(String),
    ErrorsLoaded {
        page: ErrorPage,
        append: bool,
    },
    TimingsLoaded {
        session: Option<String>,
        page: TimingsPage,
        append: bool,
    },
    TurnTimelineLoaded(TurnTimeline),
    UsageLoaded {
        generation: u64,
        provider: Option<String>,
        result: Result<UsageData, (u16, String)>,
    },
    UsageReset(u64, Result<UsageData, String>),
    GatewayFiltersLoaded(u64, Result<contracts::GatewayFilters, String>),
    GatewayLogLoaded {
        generation: u64,
        result: Result<GatewayLogPage, String>,
        append: bool,
    },
    ProvidersLoaded(Option<Vec<ProviderInfo>>),
    AccountSigninStarted(u64, String, Result<contracts::AccountSigninPrompt, String>),
    AccountSigninProgress(String, Result<contracts::AccountSigninState, String>),
    CustomProviderSaved(u64, Result<(), String>),
    /// A picked icon shrunk to a small PNG, or why it couldn't be.
    ProviderIconLoaded(u64, Result<Vec<u8>, String>),
    SecretsLoaded(Option<Vec<SecretInfo>>),
    SecretCreated(u64, Result<String, String>),
    SecretReadFailed(String, String),
    SecretRevealed {
        name: String,
        value: String,
        copy: bool,
    },
    ModulesLoaded(Result<Option<Vec<ModuleInfo>>, String>),
    ModuleAccountResolved(u64, Result<contracts::ModuleAccount, String>),
    ModuleSaved {
        form: u64,
        name: String,
        list: Vec<ModuleInfo>,
    },
    ModuleSaveFailed {
        form: Option<u64>,
        name: String,
        turning_on: bool,
        error: String,
    },
    McpLoaded(Option<McpList>),
    McpCatalogLoaded(Vec<McpCatalogEntry>),
    McpTested {
        name: String,
        result: McpTestResult,
    },
    DesktopVideoReady(std::sync::Arc<()>, rune::Pixels),
    DesktopReply(
        std::sync::Arc<()>,
        String,
        Option<String>,
        Result<contracts::DesktopReply, String>,
    ),
    Machines(Result<Vec<contracts::LocalMachine>, String>),
    ThisMachine {
        id: Option<String>,
        sharing: bool,
        terminal: bool,
        error: Option<String>,
    },
    MachineChange(Result<(), String>),
    DesktopsLoaded(u64, Result<contracts::ChatDesktops, String>),
    DesktopActionDone {
        name: String,
        action: DesktopAction,
        result: Result<(), String>,
    },
    EnvironmentsLoaded(Option<EnvironmentsData>),
    /// The server's memory and CPU use; `None` when the install doesn't report it.
    MachineLoadLoaded(Option<MachineLoad>),
    /// Providers whose cache hit rate over six hours is under the warning line.
    CacheWarningsLoaded(Vec<CacheRate>),
    SettingChanged(Setting, Result<(), String>),
    FormSaved(u64, Result<(), String>),

    PollRequests,
    RequestCount(u64, Option<i64>),
    RequestsLoaded(u64, Result<contracts::RequestInbox, String>),
    RequestConversation(u64, Result<contracts::RequestConversation, String>),
    // Docs events
    DocsListLoaded(DocsListResponse),
    DocsSearchLoaded(u64, Result<DocsSearchResponse, String>),
    DocContentLoaded(DocContentResponse),

    // Native app self-updater
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    AppUpdate(AppUpdateState),
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    QuitForUpdate,

    // Server / portal release updater (`/api/release`)
    ServerReleaseLoaded(Option<ServerReleaseState>),
    ServerReleaseCheckStatus(ReleaseCheckStatus),
    ServerReleaseUpdateError(Option<String>),

    Error(String),
}

pub struct BackendBridge {
    tx: mpsc::UnboundedSender<BackendCmd>,
}

impl BackendBridge {
    pub fn from_sender(tx: mpsc::UnboundedSender<BackendCmd>) -> Self {
        Self { tx }
    }

    pub fn send(&self, cmd: BackendCmd) {
        let _ = self.tx.send(cmd);
    }
}

pub struct SessionCreds {
    pub origin: String,
    #[cfg(not(target_arch = "wasm32"))]
    pub cookie: Option<String>,
    pub http: reqwest::Client,
    // Keep a slower page read from overwriting a refresh or a saved default.
    pub default_model_lock: tokio::sync::Mutex<()>,
    pub model_picks_lock: tokio::sync::Mutex<()>,
}

impl SessionCreds {
    #[cfg(not(target_arch = "wasm32"))]
    pub fn headers(origin: &str, cookie: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(UA));
        if let Ok(val) = HeaderValue::from_str(origin) {
            headers.insert(ORIGIN, val);
        }
        if let Some(c) = cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            headers.insert(COOKIE, val);
        }
        headers
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn new(origin: String, cookie: Option<String>) -> Self {
        let http = reqwest::Client::builder()
            .default_headers(Self::headers(&origin, cookie.as_deref()))
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            cookie,
            http,
            default_model_lock: tokio::sync::Mutex::new(()),
            model_picks_lock: tokio::sync::Mutex::new(()),
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn new(origin: String, _cookie: Option<String>) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            http: reqwest::Client::new(),
            default_model_lock: tokio::sync::Mutex::new(()),
            model_picks_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn socket_url(&self, path: &str) -> String {
        if let Some(rest) = self.origin.strip_prefix("https://") {
            format!("wss://{rest}{path}")
        } else if let Some(rest) = self.origin.strip_prefix("http://") {
            format!("ws://{rest}{path}")
        } else {
            format!("wss://{}{path}", self.origin)
        }
    }

    pub async fn call<T: serde::de::DeserializeOwned>(&self, call: api::Call<T>) -> Result<T, String> {
        self.call_status(call).await.map_err(|(_, msg)| msg)
    }

    pub async fn call_timeout<T: serde::de::DeserializeOwned>(
        &self,
        call: api::Call<T>,
        timeout_secs: Option<u64>,
    ) -> Result<T, String> {
        self.execute(call, timeout_secs).await.map_err(|(_, msg)| msg)
    }

    pub async fn call_status<T: serde::de::DeserializeOwned>(
        &self,
        call: api::Call<T>,
    ) -> Result<T, (u16, String)> {
        self.execute(call, None).await
    }

    pub async fn execute<T: serde::de::DeserializeOwned>(
        &self,
        call: api::Call<T>,
        timeout_secs: Option<u64>,
    ) -> Result<T, (u16, String)> {
        let path = call.path().split('?').next().unwrap_or_default().to_owned();
        let req = call.request(&self.http, &self.origin).map_err(|e| (0, e))?;
        #[cfg(not(target_arch = "wasm32"))]
        let req = if let Some(secs) = timeout_secs {
            req.timeout(Duration::from_secs(secs))
        } else {
            req
        };
        #[cfg(target_arch = "wasm32")]
        let _ = timeout_secs;
        let resp = req.send().await.map_err(|e| (0, format!("Network error: {e}")))?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if status == 401 {
            return Err((401, "401".to_owned()));
        }
        if !(200..300).contains(&status) {
            return Err((status, extract_error(&text, status)));
        }
        serde_json::from_str(&text).map_err(|e| (status, format!("Decode error on {path}: {e}")))
    }
}

pub fn extract_error(body: &str, status: u16) -> String {
    serde_json::from_str::<ApiError>(body)
        .ok()
        .map(|v| v.error)
        .unwrap_or_else(|| {
            let trimmed = body.trim();
            if !trimmed.is_empty() && trimmed.len() < 160 && !trimmed.starts_with('<') {
                trimmed.to_owned()
            } else {
                format!("Request failed (HTTP {status})")
            }
        })
}


/// Key for the local preview of a sent image, used until its saved message loads.
pub fn sent_image_url(client_id: &str, index: usize, name: &str) -> String {
    format!("blob:{client_id}-{index}/{name}")
}

pub fn file_api_url(session: &str, path: &str, row_id: Option<i64>) -> String {
    api::file(contracts::FileQuery {
        session: session.to_owned(),
        path: path.to_owned(),
        row: row_id.map(|id| id.to_string()),
        download: None,
        thumbnail: None,
    }).path().to_owned()
}
