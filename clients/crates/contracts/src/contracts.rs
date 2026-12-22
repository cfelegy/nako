// Generated from Portal by bun run contracts. Do not edit.
use crate::wire::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountChoice {
    pub id: String,
    pub accounts: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountPointer {
    pub id: String,
    pub index: u32,
    pub select: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountSigninCode {
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum AccountSigninOutcome {
    #[serde(rename = "added")]
    Added,
    #[serde(rename = "refreshed")]
    Refreshed,
}

impl AccountSigninOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Refreshed => "refreshed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "mode")]
pub enum AccountSigninPrompt {
    #[serde(rename = "paste")]
    Paste {
        attempt: String,
        url: String,
    },
    #[serde(rename = "code")]
    Code {
        attempt: String,
        user_code: String,
        verification_url: String,
        #[serde(deserialize_with = "integer")]
        poll_interval: i64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountSigninResult {
    pub email: String,
    pub plan: String,
    pub label: String,
    pub outcome: AccountSigninOutcome,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountSigninStart {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "status")]
pub enum AccountSigninState {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "done")]
    Done {
        result: AccountSigninResult,
    },
    #[serde(rename = "error")]
    Error {
        error: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum AccountStatus {
    #[serde(rename = "active")]
    Active,
    #[serde(rename = "invited")]
    Invited,
    #[serde(rename = "revoked")]
    Revoked,
}

impl AccountStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Invited => "invited",
            Self::Revoked => "revoked",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Acknowledged {
    pub ok: True,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AddCommentWatch {
    pub file: String,
    pub home: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentBuild {
    pub version: String,
    pub build: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub queued: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub retiring: Option<Vec<RetiringSlot>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentErrorRow {
    #[serde(deserialize_with = "integer")]
    pub id: i64,
    pub session: String,
    #[serde(deserialize_with = "required")]
    pub title: Option<String>,
    pub source: String,
    pub at: f64,
    #[serde(deserialize_with = "required")]
    pub tool: Option<String>,
    pub kind: String,
    pub detail: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentPasskeyAssert {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    #[serde(deserialize_with = "nonempty")]
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub rp_id: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub cross_origin: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub allow_credentials: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentPasskeyAssertion {
    pub passkey: AgentPasskeyInfo,
    #[serde(deserialize_with = "nonempty")]
    pub credential_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub client_data_json: String,
    #[serde(deserialize_with = "nonempty")]
    pub authenticator_data: String,
    #[serde(deserialize_with = "nonempty")]
    pub signature: String,
    #[serde(deserialize_with = "required")]
    pub user_handle: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub authenticator_attachment: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentPasskeyInfo {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    #[serde(deserialize_with = "nonempty")]
    pub rp_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub origin: String,
    #[serde(deserialize_with = "required")]
    pub account: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub label: String,
    #[serde(deserialize_with = "integer")]
    pub sign_count: i64,
    pub is_resident: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub credential_digest: Option<String>,
    pub created_at: f64,
    #[serde(deserialize_with = "required")]
    pub last_used_at: Option<f64>,
    pub note: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AgentPasskeyWrite {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub name: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub rp_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub label: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub credential_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub private_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub is_resident_credential: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub sign_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub backup_eligibility: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub backup_state: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub user_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub user_display_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum AlertKind {
    #[serde(rename = "alert")]
    Alert,
}

impl AlertKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Alert => "alert",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AnswerRequest {
    pub result: RequestAnswer,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ApiError {
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub origin: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ApprovalChoice {
    pub choice: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ApprovalParams {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub command: Option<String>,
    pub choices: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ArchiveSession {
    pub archived: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ArchivedSession {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AttachedLink {
    pub label: String,
    pub url: String,
    pub kind: ThreadLinkKind,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum AttestationConveyance {
    #[serde(rename = "none")]
    None,
}

impl AttestationConveyance {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AuthenticatorSelection {
    #[serde(rename = "residentKey")]
    pub resident_key: Requirement,
    #[serde(rename = "userVerification")]
    pub user_verification: Requirement,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BackgroundProcess {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub command: String,
    pub label: String,
    pub cwd: String,
    pub running: bool,
    #[serde(deserialize_with = "required")]
    pub ended: Option<String>,
    #[serde(deserialize_with = "integer")]
    pub started_at: i64,
    #[serde(deserialize_with = "nullable_integer")]
    pub exited_at: Option<i64>,
    #[serde(deserialize_with = "required")]
    pub exit_code: Option<i32>,
    pub notify: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BitwardenImportResult {
    #[serde(deserialize_with = "integer")]
    pub logins_imported: i64,
    #[serde(deserialize_with = "integer")]
    pub logins_updated: i64,
    #[serde(deserialize_with = "integer")]
    pub passkeys_imported: i64,
    #[serde(deserialize_with = "integer")]
    pub passkeys_updated: i64,
    #[serde(deserialize_with = "integer")]
    pub skipped_other: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BitwardenImportWrite {
    #[serde(deserialize_with = "nonempty")]
    pub json: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BroadcastFailure {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub error: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CacheRate {
    pub provider: String,
    pub rate: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CatalogModel {
    pub id: String,
    pub name: String,
    #[serde(rename = "contextWindow")]
    pub context_window: f64,
    pub efforts: Vec<String>,
    pub speeds: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ChangeRole {
    pub role: MemberRole,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ChatConnection {
    pub platform: ChatPlatform,
    #[serde(deserialize_with = "nonempty")]
    pub user_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub account_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ChatConnections {
    pub connections: Vec<ChatConnection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ChatContact {
    pub platform: ChatPlatform,
    #[serde(deserialize_with = "nonempty")]
    pub user_id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ChatDesktopQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preview: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ChatDesktops {
    pub rows: Vec<DesktopInfo>,
    #[serde(deserialize_with = "required")]
    pub active: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default, Eq)]
pub struct ChatGroup {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "nullable_nonempty")]
    pub lead_session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ChatPlatform {
    #[serde(rename = "slack")]
    Slack,
    #[serde(rename = "discord")]
    Discord,
}

impl ChatPlatform {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Slack => "slack",
            Self::Discord => "discord",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ChatStatus {
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "needs you")]
    NeedsYou,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

impl ChatStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::NeedsYou => "needs you",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ClaimConnection {
    #[serde(deserialize_with = "nonempty")]
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ClarifyAnswers {
    pub answers: std::collections::HashMap<String, Option<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ClarifyParams {
    pub questions: Vec<ClarifyQuestion>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ClarifyQuestion {
    #[serde(deserialize_with = "nonempty")]
    pub qid: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub choices: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CommandItem {
    pub name: String,
    pub description: String,
    pub skill: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CommentJudge {
    #[serde(rename = "presetId", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub providers: Vec<ModelProvider>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CommentWatch {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub home: String,
    pub added_at: f64,
    #[serde(deserialize_with = "required")]
    pub checked_at: Option<f64>,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Completed {
    pub status: Completion,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum Completion {
    #[serde(rename = "complete")]
    Complete,
    #[serde(rename = "error")]
    Error,
}

impl Completion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CpuLoad {
    #[serde(deserialize_with = "required")]
    pub percent: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CreateChat {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub temporary: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CreateDesktop {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct CreateGroup {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CreateMessage {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<ModelSelection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CreatedConfirmation {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(deserialize_with = "nonempty")]
    pub confirmation: String,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "status")]
pub enum CreatedDelivery {
    #[serde(rename = "queued")]
    Queued {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        timestamp: f64,
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "started")]
    Started {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "stopped")]
    Stopped {
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "sent")]
    Sent {
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum CreatedSession {
    CreatedDelivery(CreatedDelivery),
    CreatedConfirmation(CreatedConfirmation),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum CredentialType {
    #[serde(rename = "public-key")]
    PublicKey,
}

impl CredentialType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PublicKey => "public-key",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct CustomProviderInput {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub slug: Option<String>,
    pub label: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub api_key: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DeclineSecret {
    pub declined: True,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DefaultModel {
    pub provider: String,
    pub model: String,
    #[serde(rename = "presetId", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub effort: Option<String>,
    pub speed: String,
    pub efforts: Vec<String>,
    pub speeds: Vec<String>,
    #[serde(rename = "contextWindow")]
    pub context_window: f64,
    #[serde(rename = "cacheRates6h")]
    pub cache_rates6h: Vec<CacheRate>,
    pub providers: Vec<ModelProvider>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "status")]
pub enum Delivery {
    #[serde(rename = "queued")]
    Queued {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        timestamp: f64,
    },
    #[serde(rename = "started")]
    Started {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
    },
    #[serde(rename = "stopped")]
    Stopped,
    #[serde(rename = "sent")]
    Sent,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopCode {
    #[serde(deserialize_with = "nonempty")]
    pub code: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopInfo {
    pub name: String,
    pub state: DesktopState,
    #[serde(deserialize_with = "required")]
    pub since: Option<f64>,
    pub viewer: String,
    pub cdp: String,
    #[serde(deserialize_with = "required")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instance: Option<String>,
    #[serde(deserialize_with = "required")]
    pub owner_chat: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub task: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub stack: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preview: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum DesktopInput {
    #[serde(rename = "motion")]
    Motion {
        x: u32,
        y: u32,
    },
    #[serde(rename = "button")]
    Button {
        right: bool,
        down: bool,
    },
    #[serde(rename = "scroll")]
    Scroll {
        dx: f64,
        dy: f64,
    },
    #[serde(rename = "key")]
    Key {
        code: u32,
        down: bool,
    },
    #[serde(rename = "text")]
    Text {
        value: String,
    },
    #[serde(rename = "release")]
    Release,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopLinkRequest {
    pub challenge: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopReply {
    #[serde(rename = "localDive", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub local_dive: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub revision: Option<u32>,
    #[serde(rename = "signingIn", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub signing_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub choice: Option<AccountChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub skydive: Option<SkydiveStatus>,
    pub ticket: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub editable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub stream: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub jpeg: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "action")]
pub enum DesktopRequest {
    #[serde(rename = "open")]
    Open {
        instance: String,
    },
    #[serde(rename = "frame")]
    Frame {
        ticket: String,
        previous: String,
    },
    #[serde(rename = "input")]
    Input {
        ticket: String,
        events: Vec<DesktopInput>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        hidden: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        revision: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        pointer: Option<AccountPointer>,
        #[serde(rename = "checkFocus", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        check_focus: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        skydive: Option<SkydiveCommand>,
    },
    #[serde(rename = "close")]
    Close {
        ticket: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        stop: Option<bool>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopSessionQuery {
    pub code: String,
    pub verifier: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum DesktopState {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "starting")]
    Starting,
    #[serde(rename = "stopped")]
    Stopped,
}

impl DesktopState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Starting => "starting",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DesktopStream {
    pub ticket: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DictationModel {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub verified: bool,
    #[serde(rename = "downloadBytes", deserialize_with = "integer")]
    pub download_bytes: i64,
    pub languages: Vec<String>,
    #[serde(rename = "supportsLanguageDetection")]
    pub supports_language_detection: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DictationQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub models: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DictationState {
    pub enabled: bool,
    pub model: String,
    pub language: String,
    pub available: bool,
    pub status: DictationStatus,
    #[serde(deserialize_with = "required")]
    pub progress: Option<f64>,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub models: Option<Vec<DictationModel>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum DictationStatus {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "downloading")]
    Downloading,
    #[serde(rename = "verifying")]
    Verifying,
    #[serde(rename = "loading")]
    Loading,
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "error")]
    Error,
}

impl DictationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Downloading => "downloading",
            Self::Verifying => "verifying",
            Self::Loading => "loading",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct DictationUpdate {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub prepare: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocAssetQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub download: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum DocContentResponse {
    #[serde(rename = "markdown")]
    Markdown {
        doc: DocSummary,
        markdown: String,
    },
    #[serde(rename = "slides")]
    Slides {
        doc: DocSummary,
        revision_key: String,
        pdf_available: bool,
        slides: Vec<DocSlide>,
        markdown: String,
    },
    #[serde(rename = "sheet")]
    Sheet {
        doc: DocSummary,
        tabs: Vec<DocSheetTab>,
        active_tab: String,
        rows: Vec<Vec<String>>,
        formulas: std::collections::HashMap<String, String>,
        truncated: bool,
    },
    #[serde(rename = "text")]
    Text {
        doc: DocSummary,
        text: String,
    },
    #[serde(rename = "unsupported")]
    Unsupported {
        doc: DocSummary,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocItemQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub tab: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocRemote {
    pub kind: DocRemoteKind,
    pub label: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum DocRemoteKind {
    #[serde(rename = "gdrive")]
    Gdrive,
    #[serde(rename = "erp_context")]
    ErpContext,
}

impl DocRemoteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gdrive => "gdrive",
            Self::ErpContext => "erp_context",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocSearchHit {
    pub doc_id: String,
    pub name: String,
    pub doc_type: String,
    pub folder_path: String,
    pub location: String,
    pub heading: String,
    pub tab: String,
    #[serde(deserialize_with = "nullable_integer")]
    pub row_start: Option<i64>,
    #[serde(deserialize_with = "nullable_integer")]
    pub row_end: Option<i64>,
    pub snippet: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocSheetTab {
    pub title: String,
    pub gid: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocSlide {
    #[serde(deserialize_with = "integer")]
    pub index: i64,
    pub title: String,
    pub asset: String,
    pub notes: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocSummary {
    pub doc_id: String,
    pub name: String,
    pub doc_type: String,
    pub folder_path: String,
    pub modified_time: String,
    pub last_synced_at: String,
    pub remotes: Vec<DocRemote>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocsListResponse {
    pub initialized: bool,
    pub docs: Vec<DocSummary>,
    #[serde(deserialize_with = "required")]
    pub synced_at: Option<String>,
    pub healthy: bool,
    pub sync_error: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocsSearchQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub q: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub limit: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocsSearchResponse {
    pub query: String,
    pub results: Vec<DocSearchHit>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EnvLink {
    pub label: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EnvironmentItem {
    pub name: String,
    pub status: EnvironmentStatus,
    pub links: Vec<EnvLink>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub memory: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum EnvironmentStatus {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "starting")]
    Starting,
    #[serde(rename = "partial")]
    Partial,
    #[serde(rename = "stopped")]
    Stopped,
}

impl EnvironmentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Starting => "starting",
            Self::Partial => "partial",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EnvironmentStopped {
    pub stopped: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EnvironmentsData {
    pub title: String,
    pub environments: Vec<EnvironmentItem>,
    pub links: Vec<EnvLink>,
    pub can_stop: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ErrorPage {
    pub errors: Vec<AgentErrorRow>,
    #[serde(deserialize_with = "nullable_integer")]
    pub before: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ErrorsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub shell: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct EventError {
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct FileQuery {
    pub session: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub row: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub download: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum Frame {
    #[serde(rename = "event")]
    Event(SessionEvent),
    #[serde(rename = "status")]
    Status {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        #[serde(deserialize_with = "required")]
        status: Option<ChatStatus>,
        unread: bool,
    },
    #[serde(rename = "sticker")]
    Sticker {
        mood: Mood,
        #[serde(deserialize_with = "integer")]
        working: i64,
        #[serde(deserialize_with = "integer")]
        finished: i64,
    },
    #[serde(rename = "alert")]
    Alert {
        title: String,
        body: String,
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "request")]
    Request {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        request: PortalRequest,
    },
    #[serde(rename = "request.closed")]
    RequestClosed {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        #[serde(deserialize_with = "nonempty")]
        id: String,
    },
    #[serde(rename = "sessions.changed")]
    SessionsChanged,
    #[serde(rename = "secrets.changed")]
    SecretsChanged,
    #[serde(rename = "providers.changed")]
    ProvidersChanged,
    #[serde(rename = "mcp.changed")]
    McpChanged,
    #[serde(rename = "prs.changed")]
    PrsChanged,
    #[serde(rename = "model.changed")]
    ModelChanged {
        #[serde(deserialize_with = "nonempty")]
        session: String,
    },
    #[serde(rename = "session.moved")]
    SessionMoved {
        #[serde(deserialize_with = "nonempty")]
        from: String,
        #[serde(deserialize_with = "nonempty")]
        to: String,
    },
    #[serde(rename = "hub.connected")]
    HubConnected {
        #[serde(deserialize_with = "required")]
        hermes: Option<AgentBuild>,
    },
    #[serde(rename = "hub.disconnected")]
    HubDisconnected,
    #[serde(rename = "status.synced")]
    StatusSynced,
    #[serde(rename = "agent.build")]
    AgentBuild {
        hermes: AgentBuild,
    },
    #[serde(rename = "location.request")]
    LocationRequest,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayBot {
    pub platform: String,
    pub user: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayChannel {
    pub platform: String,
    pub channel: String,
    #[serde(deserialize_with = "required")]
    pub name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayContextPage {
    pub rows: Vec<GatewayContextRow>,
    pub older: bool,
    pub newer: bool,
    pub thread: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayContextQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub dir: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayContextRow {
    pub message_id: String,
    #[serde(deserialize_with = "required")]
    pub user_name: Option<String>,
    pub nako: bool,
    pub text: String,
    pub at: f64,
    pub edited: bool,
    pub deleted: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayFilters {
    pub channels: Vec<GatewayChannel>,
    pub people: Vec<GatewayPerson>,
    pub bots: Vec<GatewayBot>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayLogPage {
    pub rows: Vec<GatewayLogRow>,
    #[serde(deserialize_with = "required")]
    pub before: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub sources: Option<Vec<GatewayLogSource>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayLogQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub platform: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub channel: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub user: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub kind: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub text: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub before: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct GatewayLogRow {
    pub key: String,
    pub platform: String,
    pub channel: String,
    #[serde(deserialize_with = "required")]
    pub channel_name: Option<String>,
    pub message_id: String,
    #[serde(deserialize_with = "required")]
    pub user_id: Option<String>,
    #[serde(deserialize_with = "required")]
    pub user_name: Option<String>,
    pub nako: bool,
    pub text: String,
    pub at: f64,
    #[serde(deserialize_with = "required")]
    pub outcome: Option<String>,
    pub reactions: Vec<String>,
    pub edited: bool,
    pub deleted: bool,
    #[serde(deserialize_with = "required")]
    pub session: Option<String>,
    pub backfilled: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayLogSource {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayMessage {
    pub platform: String,
    pub channel: String,
    #[serde(deserialize_with = "required")]
    pub channel_name: Option<String>,
    pub message_id: String,
    #[serde(deserialize_with = "required")]
    pub user_name: Option<String>,
    pub nako: bool,
    pub text: String,
    pub at: f64,
    pub backfilled: bool,
    #[serde(deserialize_with = "required")]
    pub session: Option<String>,
    #[serde(deserialize_with = "required")]
    pub in_reply_to: Option<GatewayReplySource>,
    pub events: Vec<GatewayMessageEvent>,
    pub reactions: Vec<GatewayReaction>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum GatewayMessageEvent {
    #[serde(rename = "decision")]
    Decision {
        at: f64,
        #[serde(deserialize_with = "required")]
        detail: Option<String>,
        #[serde(deserialize_with = "required")]
        reason: Option<String>,
    },
    #[serde(rename = "replied")]
    Replied {
        at: f64,
        #[serde(deserialize_with = "required")]
        text: Option<String>,
    },
    #[serde(rename = "edited")]
    Edited {
        at: f64,
        #[serde(deserialize_with = "required")]
        text: Option<String>,
    },
    #[serde(rename = "deleted")]
    Deleted {
        at: f64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayMessageQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub platform: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayPerson {
    pub platform: String,
    pub user: String,
    #[serde(deserialize_with = "required")]
    pub name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayReaction {
    pub emoji: String,
    #[serde(deserialize_with = "required")]
    pub user: Option<String>,
    pub removed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayReplySource {
    #[serde(deserialize_with = "required")]
    pub user_name: Option<String>,
    #[serde(deserialize_with = "required")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GatewayRestart {
    pub phase: RestartPhase,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub started: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub error: Option<String>,
    pub threads: std::collections::HashMap<String, RestartWork>,
    pub online: bool,
    pub work: Vec<RestartWork>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct GithubToken {
    #[serde(deserialize_with = "nonempty")]
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct GoogleAccess {
    pub products: Vec<GoogleProduct>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GoogleChat {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum GoogleProduct {
    #[serde(rename = "drive")]
    Drive,
    #[serde(rename = "gmail")]
    Gmail,
    #[serde(rename = "calendar")]
    Calendar,
}

impl GoogleProduct {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Drive => "drive",
            Self::Gmail => "gmail",
            Self::Calendar => "calendar",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupArchiveIdle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub dry_run: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupArchiveIdleResult {
    pub dry_run: bool,
    pub read_only: bool,
    pub group: ChatGroup,
    pub targets: Vec<GroupArchiveTarget>,
    pub archived: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupArchiveTarget {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub status: GroupStatus,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupBroadcast {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub dry_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupBroadcastResult {
    pub dry_run: bool,
    pub read_only: bool,
    pub group: ChatGroup,
    pub text: String,
    pub targets: Vec<GroupArchiveTarget>,
    pub sent: Vec<String>,
    pub failed: Vec<BroadcastFailure>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupChat {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    pub title: String,
    pub status: GroupStatus,
    #[serde(deserialize_with = "required")]
    pub task_state: Option<GroupStatus>,
    pub summary: String,
    pub is_lead: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupChatCounts {
    #[serde(deserialize_with = "integer")]
    pub total: i64,
    #[serde(deserialize_with = "integer")]
    pub needs_you: i64,
    #[serde(deserialize_with = "integer")]
    pub working: i64,
    #[serde(deserialize_with = "integer")]
    pub waiting: i64,
    #[serde(deserialize_with = "integer")]
    pub idle: i64,
    #[serde(deserialize_with = "integer")]
    pub done: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct GroupCounts {
    #[serde(deserialize_with = "integer")]
    pub total: i64,
    #[serde(deserialize_with = "integer")]
    pub active: i64,
    #[serde(deserialize_with = "integer")]
    pub background: i64,
    #[serde(deserialize_with = "integer")]
    pub needs_you: i64,
    #[serde(deserialize_with = "integer")]
    pub working: i64,
    #[serde(deserialize_with = "integer")]
    pub waiting: i64,
    #[serde(deserialize_with = "integer")]
    pub idle: i64,
    #[serde(deserialize_with = "integer")]
    pub done: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct GroupOverviewData {
    pub group: ChatGroup,
    #[serde(deserialize_with = "nullable_nonempty")]
    pub lead_session: Option<String>,
    #[serde(deserialize_with = "required")]
    pub lead: Option<GroupThread>,
    pub children: Vec<GroupThread>,
    pub now: f64,
    pub read_only: bool,
    pub counts: GroupCounts,
    pub child_counts: GroupCounts,
    pub threads: Vec<GroupThread>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct GroupSpawn {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub inherit_goal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub dry_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupSpawnConfirmation {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(deserialize_with = "nonempty")]
    pub confirmation: String,
    pub message: String,
    pub dry_run: bool,
    pub read_only: bool,
    pub group: ChatGroup,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupSpawnPreview {
    pub dry_run: bool,
    pub read_only: bool,
    pub group: ChatGroup,
    #[serde(deserialize_with = "required")]
    pub title: Option<String>,
    pub composed_text: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum GroupSpawnResult {
    GroupSpawnPreview(GroupSpawnPreview),
    GroupSpawned(GroupSpawned),
    GroupSpawnConfirmation(GroupSpawnConfirmation),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "status")]
pub enum GroupSpawned {
    #[serde(rename = "queued")]
    Queued {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        timestamp: f64,
        #[serde(deserialize_with = "nonempty")]
        session: String,
        dry_run: bool,
        read_only: bool,
        group: ChatGroup,
    },
    #[serde(rename = "started")]
    Started {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(deserialize_with = "nonempty")]
        session: String,
        dry_run: bool,
        read_only: bool,
        group: ChatGroup,
    },
    #[serde(rename = "stopped")]
    Stopped {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        dry_run: bool,
        read_only: bool,
        group: ChatGroup,
    },
    #[serde(rename = "sent")]
    Sent {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        dry_run: bool,
        read_only: bool,
        group: ChatGroup,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum GroupStatus {
    #[serde(rename = "needs_you")]
    NeedsYou,
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "done")]
    Done,
}

impl GroupStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs_you",
            Self::Working => "working",
            Self::Waiting => "waiting",
            Self::Idle => "idle",
            Self::Done => "done",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupSummary {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub goal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "nullable_nonempty")]
    pub lead_session: Option<String>,
    pub chats: Vec<GroupChat>,
    pub counts: GroupChatCounts,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct GroupThread {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub status: GroupStatus,
    #[serde(deserialize_with = "required")]
    pub task_state: Option<GroupStatus>,
    pub reason: String,
    pub activity: String,
    pub summary: String,
    pub last_active: f64,
    pub started_at: f64,
    #[serde(deserialize_with = "integer")]
    pub message_count: i64,
    pub pinned: bool,
    pub archived: bool,
    pub background: bool,
    pub is_lead: bool,
    pub prs: Vec<PullLink>,
    pub previews: Vec<PreviewLink>,
    #[serde(deserialize_with = "required")]
    pub branch: Option<String>,
    pub links: Vec<AttachedLink>,
    #[serde(deserialize_with = "required")]
    pub parent: Option<ThreadParent>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "role")]
pub enum HistoryMessage {
    #[serde(rename = "user")]
    User {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        images: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        steered: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        sender: Option<Sender>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        origin: Option<Origin>,
    },
    #[serde(rename = "assistant")]
    Assistant {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        timestamp: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        reasoning: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        post: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        ended: Option<bool>,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
        row_id: Option<i64>,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        context: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        tool_call_id: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct InboxItem {
    #[serde(deserialize_with = "integer")]
    pub id: i64,
    pub chat: String,
    pub text: String,
    pub created_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct InviteLink {
    #[serde(deserialize_with = "nonempty")]
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct InviteUser {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    pub role: MemberRole,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub connection: Option<SetConnection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct Live {
    pub messages: Vec<LiveMessage>,
    pub tools: Vec<LiveTool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LiveMessage {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub after: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LiveTool {
    pub id: String,
    pub name: String,
    pub context: String,
    pub state: ToolState,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LocalMachine {
    pub id: String,
    pub name: String,
    pub platform: MachinePlatform,
    pub state: MachineState,
    pub terminal: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LocationFix {
    pub lat: f64,
    pub lon: f64,
    #[serde(deserialize_with = "required")]
    pub accuracy: Option<f64>,
    #[serde(deserialize_with = "integer")]
    pub captured_at: i64,
    #[serde(deserialize_with = "integer")]
    pub received_at: i64,
    #[serde(deserialize_with = "required")]
    pub provider: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LocationSnapshot {
    #[serde(deserialize_with = "required")]
    pub location: Option<LocationFix>,
    #[serde(deserialize_with = "nullable_integer")]
    pub age_seconds: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LoginFinish {
    pub challenge_id: String,
    pub credential: PasskeyAssertion,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LoginOptions {
    #[serde(deserialize_with = "nonempty")]
    pub challenge_id: String,
    #[serde(rename = "publicKey")]
    pub public_key: PasskeyRequestOptions,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum MachineAction {
    #[serde(rename = "screenshot")]
    Screenshot,
    #[serde(rename = "click")]
    Click {
        #[serde(deserialize_with = "integer")]
        x: i64,
        #[serde(deserialize_with = "integer")]
        y: i64,
    },
    #[serde(rename = "double_click")]
    DoubleClick {
        #[serde(deserialize_with = "integer")]
        x: i64,
        #[serde(deserialize_with = "integer")]
        y: i64,
    },
    #[serde(rename = "right_click")]
    RightClick {
        #[serde(deserialize_with = "integer")]
        x: i64,
        #[serde(deserialize_with = "integer")]
        y: i64,
    },
    #[serde(rename = "move")]
    Move {
        #[serde(deserialize_with = "integer")]
        x: i64,
        #[serde(deserialize_with = "integer")]
        y: i64,
    },
    #[serde(rename = "scroll")]
    Scroll {
        #[serde(deserialize_with = "integer")]
        dy: i64,
    },
    #[serde(rename = "type")]
    Type {
        text: String,
    },
    #[serde(rename = "key")]
    Key {
        key: String,
    },
    #[serde(rename = "terminal")]
    Terminal {
        command: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachineControl {
    pub sequence: u32,
    pub events: Vec<DesktopInput>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MachineJob {
    pub id: String,
    pub action: MachineAction,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MachineLoad {
    pub memory: MemoryLoad,
    pub cpu: CpuLoad,
    pub warn_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachineOutput {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub width: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub height: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum MachinePlatform {
    #[serde(rename = "macos")]
    Macos,
    #[serde(rename = "windows")]
    Windows,
}

impl MachinePlatform {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Macos => "macos",
            Self::Windows => "windows",
        }
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachinePoll {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub grant: Option<String>,
    pub terminal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub result: Option<MachineResult>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachinePublish {
    pub key: String,
    pub grant: String,
    pub viewer: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachineReceipt {
    pub sequence: u32,
    pub ok: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MachineReply {
    pub removed: bool,
    pub sharing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub viewer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub challenge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub job: Option<MachineJob>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct MachineResult {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub output: Option<MachineOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum MachineState {
    #[serde(rename = "available")]
    Available,
    #[serde(rename = "online")]
    Online,
    #[serde(rename = "offline")]
    Offline,
}

impl MachineState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Online => "online",
            Self::Offline => "offline",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MasterPasswordStatus {
    pub configured: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MasterPasswordWrite {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub current: Option<String>,
    #[serde(deserialize_with = "nonempty")]
    pub password: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum McpAuth {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "header")]
    Header,
    #[serde(rename = "oauth")]
    Oauth,
}

impl McpAuth {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Header => "header",
            Self::Oauth => "oauth",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum McpAuthInput {
    Text(String),
    McpAuthOptions(McpAuthOptions),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpAuthOptions {
    pub r#type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpCatalogEntry {
    pub name: String,
    pub description: String,
    pub transport: String,
    pub url: String,
    pub command: String,
    pub args: Vec<String>,
    pub auth: String,
    pub env: Vec<McpCatalogEnv>,
    pub source: String,
    pub post_install: String,
    pub installed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpCatalogEnv {
    pub name: String,
    pub prompt: String,
    pub required: bool,
    pub secret: bool,
    pub saved: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpEnabled {
    pub enabled: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpInstall {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub env: Option<std::collections::HashMap<String, String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpList {
    pub servers: Vec<McpServer>,
    pub codex: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpOauthCallbackQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub iss: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpServer {
    pub name: String,
    pub url: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<String>,
    pub auth: McpAuth,
    pub enabled: bool,
    pub plugin: String,
    pub status: McpStatus,
    pub error: String,
    pub signed_in: bool,
    pub picked: bool,
    pub codex: String,
    pub installing: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpServerName {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpServerSpec {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub env: Option<std::collections::HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub auth: Option<McpAuthInput>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub token: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpSignin {
    pub flow_id: String,
    pub server_name: String,
    pub status: McpSigninStatus,
    #[serde(deserialize_with = "required")]
    pub authorization_url: Option<String>,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    pub paste: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum McpSigninStatus {
    #[serde(rename = "authorization_required")]
    AuthorizationRequired,
    #[serde(rename = "approved")]
    Approved,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl McpSigninStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AuthorizationRequired => "authorization_required",
            Self::Approved => "approved",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum McpStatus {
    #[serde(rename = "connected")]
    Connected,
    #[serde(rename = "connecting")]
    Connecting,
    #[serde(rename = "failed")]
    Failed,
    #[serde(rename = "disabled")]
    Disabled,
    #[serde(rename = "lazy")]
    Lazy,
    #[serde(rename = "configured")]
    Configured,
    #[serde(rename = "installing")]
    Installing,
}

impl McpStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::Connecting => "connecting",
            Self::Failed => "failed",
            Self::Disabled => "disabled",
            Self::Lazy => "lazy",
            Self::Configured => "configured",
            Self::Installing => "installing",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpTestResult {
    pub ok: bool,
    pub error: String,
    pub tools: Vec<McpTool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub on: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct McpToolSelection {
    pub tools: Vec<String>,
    pub on: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Me {
    pub signed_in: bool,
    pub has_passkeys: bool,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub environments: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub machine_load: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub role: Option<PortalRole>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub attachments: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum MemberRole {
    #[serde(rename = "admin")]
    Admin,
    #[serde(rename = "user")]
    User,
}

impl MemberRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::User => "user",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MemoryLoad {
    pub used: f64,
    pub total: f64,
    pub percent: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModelConfirmation {
    pub confirmation: String,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModelOptions {
    pub efforts: Vec<String>,
    pub speeds: Vec<String>,
    #[serde(rename = "contextWindow")]
    pub context_window: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModelOptionsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct ModelPicks {
    pub presets: Vec<ModelPreset>,
    pub favorites: Vec<ModelRoute>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct ModelPreset {
    pub id: String,
    pub name: String,
    pub icon: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instructions: Option<String>,
    pub pick: ModelPresetPick,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct ModelPresetPick {
    pub provider: String,
    pub model: String,
    pub effort: String,
    pub speed: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct ModelProvider {
    pub provider: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub icon: Option<String>,
    pub models: Vec<String>,
    pub catalog: Vec<CatalogModel>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModelRoute {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub speed: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct ModelSelection {
    #[serde(rename = "presetId", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub speed: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub reset: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub confirm: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleAccount {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleAccountLookup {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleChange {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub settings: Option<std::collections::HashMap<String, ModuleValue>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleChoice {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleDestination {
    pub target: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleField {
    pub key: String,
    pub label: String,
    pub kind: ModuleFieldKind,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub setup_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub destinations: Option<Vec<ModuleDestination>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub accounts: Option<Vec<ModuleAccount>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub choices: Option<Vec<ModuleChoice>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ModuleFieldKind {
    #[serde(rename = "text")]
    Text,
    #[serde(rename = "longtext")]
    Longtext,
    #[serde(rename = "number")]
    Number,
    #[serde(rename = "switch")]
    Switch,
    #[serde(rename = "list")]
    List,
    #[serde(rename = "secret")]
    Secret,
    #[serde(rename = "preset")]
    Preset,
}

impl ModuleFieldKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Longtext => "longtext",
            Self::Number => "number",
            Self::Switch => "switch",
            Self::List => "list",
            Self::Secret => "secret",
            Self::Preset => "preset",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ModuleInfo {
    pub name: String,
    pub title: String,
    pub enabled: bool,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    pub fields: Vec<ModuleField>,
    pub settings: std::collections::HashMap<String, Option<ModuleValue>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum ModuleValue {
    Text(String),
    Number(f64),
    Flag(bool),
    List(Vec<String>),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum Mood {
    #[serde(rename = "needs-you")]
    NeedsYou,
    #[serde(rename = "working")]
    Working,
    #[serde(rename = "idle")]
    Idle,
}

impl Mood {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs-you",
            Self::Working => "working",
            Self::Idle => "idle",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum NakopassField {
    #[serde(rename = "username")]
    Username,
    #[serde(rename = "password")]
    Password,
    #[serde(rename = "totp")]
    Totp,
}

impl NakopassField {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Username => "username",
            Self::Password => "password",
            Self::Totp => "totp",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NakopassFill {
    #[serde(deserialize_with = "nonempty")]
    pub url: String,
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub field: NakopassField,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NakopassFillValue {
    #[serde(deserialize_with = "nonempty")]
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NakopassLogin {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    #[serde(deserialize_with = "nonempty")]
    pub label: String,
    #[serde(deserialize_with = "required")]
    pub username: Option<String>,
    pub has_password: bool,
    pub has_totp: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NakopassSite {
    #[serde(deserialize_with = "nonempty")]
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct NakopassSuggestions {
    pub logins: Vec<NakopassLogin>,
    pub passkeys: Vec<AgentPasskeyInfo>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct OpenSession {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub source: Option<String>,
    pub title: String,
    pub messages: Vec<HistoryMessage>,
    pub running: bool,
    #[serde(deserialize_with = "required")]
    pub status: Option<ChatStatus>,
    #[serde(deserialize_with = "integer")]
    pub start: i64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub cursor: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub next: Option<i64>,
    #[serde(rename = "refreshFrom", default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub refresh_from: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub moved_to: Option<String>,
    pub requests: Vec<PortalRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub live: Option<Live>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub queued: Option<Vec<QueuedMessage>>,
    pub gateway: bool,
    #[serde(deserialize_with = "required")]
    pub last_active: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub prs: Option<Vec<PullLink>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub chat_titles: Option<std::collections::HashMap<String, String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct OpenedDesktop {
    pub name: String,
    pub state: DesktopState,
    #[serde(deserialize_with = "required")]
    pub since: Option<f64>,
    pub viewer: String,
    pub cdp: String,
    #[serde(deserialize_with = "required")]
    pub owner: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Origin {
    pub r#type: String,
    #[serde(deserialize_with = "required")]
    pub id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct OwnerAnswer {
    pub decision: RequestDecision,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub private_reply: Option<True>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instruction: Option<True>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct OwnerName {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct OwnerRequest {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub requester: String,
    pub place: String,
    pub ask: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub nako_ask: Option<String>,
    #[serde(deserialize_with = "required")]
    pub link: Option<String>,
    pub created: f64,
    #[serde(deserialize_with = "required")]
    pub expires: Option<f64>,
    #[serde(deserialize_with = "required")]
    pub decision: Option<RequestDecision>,
    #[serde(deserialize_with = "required")]
    pub response: Option<String>,
    #[serde(deserialize_with = "required")]
    pub answered: Option<f64>,
    pub expired: bool,
    #[serde(deserialize_with = "required")]
    pub delivery: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PageQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub paging: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub since: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub before: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PairMachine {
    pub key: String,
    pub name: String,
    pub platform: MachinePlatform,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PairedMachine {
    pub id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Passkey {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub label: String,
    pub created_at: f64,
    #[serde(deserialize_with = "required")]
    pub last_used_at: Option<f64>,
    pub current: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyAssertion {
    pub id: String,
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    #[serde(rename = "authenticatorData")]
    pub authenticator_data: String,
    pub signature: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyAttestation {
    pub id: String,
    #[serde(rename = "clientDataJSON")]
    pub client_data_json: String,
    #[serde(rename = "attestationObject")]
    pub attestation_object: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyCreationOptions {
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
    pub rp: RelyingParty,
    pub user: PasskeyUser,
    #[serde(rename = "pubKeyCredParams")]
    pub pub_key_cred_params: Vec<PasskeyParameters>,
    #[serde(rename = "authenticatorSelection")]
    pub authenticator_selection: AuthenticatorSelection,
    pub attestation: AttestationConveyance,
    #[serde(rename = "excludeCredentials")]
    pub exclude_credentials: Vec<PasskeyDescriptor>,
    #[serde(deserialize_with = "integer")]
    pub timeout: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyDescriptor {
    pub r#type: CredentialType,
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyParameters {
    pub r#type: CredentialType,
    #[serde(deserialize_with = "integer")]
    pub alg: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyRequestOptions {
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
    #[serde(rename = "rpId")]
    pub rp_id: String,
    #[serde(rename = "userVerification")]
    pub user_verification: Requirement,
    #[serde(rename = "allowCredentials")]
    pub allow_credentials: Vec<PasskeyDescriptor>,
    #[serde(deserialize_with = "integer")]
    pub timeout: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyUser {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub name: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum PasskeyVerificationAction {
    #[serde(rename = "save")]
    Save,
    #[serde(rename = "assert")]
    Assert,
}

impl PasskeyVerificationAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Save => "save",
            Self::Assert => "assert",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PasskeyVerificationScope {
    pub action: PasskeyVerificationAction,
    #[serde(deserialize_with = "nonempty")]
    pub origin: String,
    #[serde(deserialize_with = "nonempty")]
    pub rp_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
    #[serde(deserialize_with = "nonempty")]
    pub target: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PhoneAlert {
    pub kind: AlertKind,
    #[serde(deserialize_with = "integer")]
    pub id: i64,
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    pub title: String,
    pub body: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PinSession {
    pub pinned: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "method")]
pub enum PortalRequest {
    #[serde(rename = "approval")]
    Approval {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: ApprovalParams,
    },
    #[serde(rename = "secret")]
    Secret {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: SecretParams,
    },
    #[serde(rename = "clarify")]
    Clarify {
        #[serde(deserialize_with = "nonempty")]
        id: String,
        answerable: bool,
        params: ClarifyParams,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum PortalRole {
    #[serde(rename = "owner")]
    Owner,
    #[serde(rename = "admin")]
    Admin,
    #[serde(rename = "user")]
    User,
}

impl PortalRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Admin => "admin",
            Self::User => "user",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PortalUser {
    #[serde(deserialize_with = "nonempty")]
    pub account_id: String,
    pub name: String,
    pub role: PortalRole,
    pub status: AccountStatus,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub invite_connection: Option<SetConnection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PortalUsers {
    pub users: Vec<PortalUser>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub contacts: Option<Vec<ChatContact>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub connections: Option<Vec<ChatConnection>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PreviewLink {
    pub label: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProcessLog {
    pub lines: String,
    #[serde(deserialize_with = "integer")]
    pub total_chars: i64,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct PromptProfile {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub platform: Option<ChatPlatform>,
    pub permissions: String,
    pub individual: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub context: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProviderAccount {
    pub id: String,
    pub label: String,
    pub email: String,
    pub plan: String,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub removable: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProviderInfo {
    pub slug: String,
    pub label: String,
    pub kind: ProviderKind,
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub env_var: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub env_vars: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub signup_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub login: Option<ProviderLogin>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub accounts: Option<Vec<ProviderAccount>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub has_key: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProviderKey {
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ProviderKind {
    #[serde(rename = "key")]
    Key,
    #[serde(rename = "signin")]
    Signin,
    #[serde(rename = "cli")]
    Cli,
    #[serde(rename = "custom")]
    Custom,
}

impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::Signin => "signin",
            Self::Cli => "cli",
            Self::Custom => "custom",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ProviderLogin {
    #[serde(rename = "code")]
    Code,
    #[serde(rename = "paste")]
    Paste,
}

impl ProviderLogin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Paste => "paste",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProviderSigninStarted {
    pub session_id: String,
    pub verification_url: String,
    pub user_code: String,
    #[serde(deserialize_with = "integer")]
    pub poll_interval: i64,
    #[serde(deserialize_with = "integer")]
    pub expires_in: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ProviderSigninState {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "approved")]
    Approved,
    #[serde(rename = "error")]
    Error,
}

impl ProviderSigninState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ProviderSigninStatus {
    pub status: ProviderSigninState,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PullLink {
    pub key: String,
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PushKey {
    pub key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PushSubscription {
    pub endpoint: String,
    #[serde(rename = "expirationTime", default, skip_serializing_if = "Option::is_none")]
    pub expiration_time: Option<f64>,
    pub keys: PushSubscriptionKeys,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PushSubscriptionKeys {
    #[serde(deserialize_with = "nonempty")]
    pub p256dh: String,
    #[serde(deserialize_with = "nonempty")]
    pub auth: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct QueuedMessage {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub text: String,
    pub timestamp: f64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub images: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RegisterFinish {
    pub challenge_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub label: Option<String>,
    pub credential: PasskeyAttestation,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RegisterOptions {
    #[serde(deserialize_with = "nonempty")]
    pub challenge_id: String,
    #[serde(rename = "publicKey")]
    pub public_key: PasskeyCreationOptions,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RegisterOptionsRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ReleaseQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub check: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RelyingParty {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RemovedCommentWatch {
    pub removed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RenameSession {
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ReplyVote {
    #[serde(deserialize_with = "integer")]
    pub row_id: i64,
    pub vote: i32,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ReportLocation {
    pub lat: f64,
    pub lon: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accuracy: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ReportWake {
    pub state: WakeReport,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum RequestAnswer {
    DeclineSecret(DeclineSecret),
    SecretAnswer(SecretAnswer),
    ApprovalChoice(ApprovalChoice),
    ClarifyAnswers(ClarifyAnswers),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RequestConversation {
    pub lines: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RequestCount {
    #[serde(deserialize_with = "integer")]
    pub pending: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum RequestDecision {
    #[serde(rename = "accept")]
    Accept,
    #[serde(rename = "decline")]
    Decline,
    #[serde(rename = "reply")]
    Reply,
}

impl RequestDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Accept => "accept",
            Self::Decline => "decline",
            Self::Reply => "reply",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RequestInbox {
    #[serde(deserialize_with = "integer")]
    pub pending: i64,
    pub items: Vec<OwnerRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub reply_session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum Requirement {
    #[serde(rename = "required")]
    Required,
}

impl Requirement {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Required => "required",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RestartAction {
    pub action: RestartActionKind,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub turn: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum RestartActionKind {
    #[serde(rename = "start")]
    Start,
    #[serde(rename = "cancel")]
    Cancel,
    #[serde(rename = "pause")]
    Pause,
    #[serde(rename = "pause-all")]
    PauseAll,
}

impl RestartActionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Cancel => "cancel",
            Self::Pause => "pause",
            Self::PauseAll => "pause-all",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum RestartPhase {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "restarting")]
    Restarting,
    #[serde(rename = "resuming")]
    Resuming,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

impl RestartPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Waiting => "waiting",
            Self::Restarting => "restarting",
            Self::Resuming => "resuming",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RestartWork {
    pub title: String,
    pub tool: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub turn: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RetiringSlot {
    #[serde(deserialize_with = "nonempty")]
    pub instance: String,
    pub version: String,
    pub threads: Vec<RetiringThread>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct RetiringThread {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub platform: String,
    pub tools: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SaveModelPreset {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instructions: Option<String>,
    pub pick: ModelRoute,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SearchHit {
    pub id: String,
    pub title: String,
    pub snippet: String,
    pub archived: bool,
    #[serde(deserialize_with = "required")]
    pub snoozed_until: Option<f64>,
    pub at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SearchQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub q: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretAnswer {
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretInfo {
    pub name: String,
    pub note: String,
    pub origin: String,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretParams {
    #[serde(deserialize_with = "nonempty")]
    pub name: String,
    pub note: String,
    pub replace: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretRemoval {
    pub removed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretValue {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SecretWrite {
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SelectService {
    pub service: WorkService,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub products: Option<Vec<GoogleProduct>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SendMessage {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SendNow {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub timestamp: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Sender {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ServerReleaseState {
    #[serde(deserialize_with = "required")]
    pub installed: Option<String>,
    #[serde(deserialize_with = "required")]
    pub latest: Option<String>,
    pub available: bool,
    pub updating: bool,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    #[serde(deserialize_with = "required")]
    pub changes: Option<Vec<String>>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ServiceApplication {
    #[serde(deserialize_with = "nonempty")]
    pub client_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub client_secret: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct ServiceLogin {
    #[serde(deserialize_with = "nonempty")]
    pub url: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SessionCommand {
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SessionCommandResult {
    #[serde(deserialize_with = "required")]
    pub output: Option<String>,
    pub sent: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type")]
pub enum SessionEvent {
    #[serde(rename = "message.start")]
    MessageStart {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Started,
    },
    #[serde(rename = "message.complete")]
    MessageComplete {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Completed,
    },
    #[serde(rename = "message.queued")]
    MessageQueued {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: QueuedMessage,
    },
    #[serde(rename = "message.steered")]
    MessageSteered {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Steered,
    },
    #[serde(rename = "gateway.message")]
    GatewayMessage {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: LiveMessage,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: LiveTool,
    },
    #[serde(rename = "turn.synced")]
    TurnSynced {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: Synced,
    },
    #[serde(rename = "session.title")]
    SessionTitle {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: TitleChanged,
    },
    #[serde(rename = "error")]
    Error {
        #[serde(deserialize_with = "nonempty")]
        session: String,
        payload: EventError,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SessionGroup {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(deserialize_with = "required")]
    pub group: Option<ChatGroup>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SessionModel {
    pub provider: String,
    pub model: String,
    #[serde(rename = "presetId", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub effort: Option<String>,
    pub speed: String,
    pub overridden: bool,
    pub efforts: Vec<String>,
    pub speeds: Vec<String>,
    #[serde(rename = "contextWindow")]
    pub context_window: f64,
    #[serde(rename = "cacheRates6h")]
    pub cache_rates6h: Vec<CacheRate>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum SessionModelResult {
    ModelConfirmation(ModelConfirmation),
    SessionModel(SessionModel),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct SessionRow {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
    pub preview: String,
    #[serde(deserialize_with = "integer")]
    pub message_count: i64,
    pub source: String,
    pub notifications: bool,
    pub pinned: bool,
    pub unread: bool,
    #[serde(deserialize_with = "required")]
    pub status: Option<ChatStatus>,
    pub finished: bool,
    #[serde(deserialize_with = "required")]
    pub group: Option<ChatGroup>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub group_status: Option<GroupStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub temporary: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct SetConnection {
    pub platform: ChatPlatform,
    #[serde(deserialize_with = "nonempty")]
    pub user_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SetOwnerName {
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SetSessionGroup {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkydiveActivity {
    pub label: String,
    pub state: SkydiveState,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub session: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum SkydiveAnnotation {
    #[serde(rename = "stroke")]
    Stroke {
        color: String,
        width: f64,
        points: Vec<SkydivePoint>,
    },
    #[serde(rename = "label")]
    Label {
        color: String,
        size: f64,
        x: f64,
        y: f64,
        text: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkydiveAnnotations {
    pub width: u32,
    pub height: u32,
    pub items: Vec<SkydiveAnnotation>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind")]
pub enum SkydiveCommand {
    #[serde(rename = "direct")]
    Direct {
        text: String,
    },
    #[serde(rename = "nako")]
    Nako {
        text: String,
    },
    #[serde(rename = "call")]
    Call,
    #[serde(rename = "guided_call")]
    GuidedCall,
    #[serde(rename = "audio")]
    Audio {
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        pcm: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
        text: Option<String>,
    },
    #[serde(rename = "cancel_task")]
    CancelTask,
    #[serde(rename = "stop")]
    Stop,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkydiveCursor {
    pub driver: SkydiveCursorDriver,
    pub x: f64,
    pub y: f64,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum SkydiveCursorDriver {
    #[serde(rename = "skydive")]
    Skydive,
    #[serde(rename = "nako")]
    Nako,
}

impl SkydiveCursorDriver {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skydive => "skydive",
            Self::Nako => "nako",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkydivePoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum SkydiveState {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "queued")]
    Queued,
    #[serde(rename = "waiting")]
    Waiting,
    #[serde(rename = "recent")]
    Recent,
}

impl SkydiveState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Queued => "queued",
            Self::Waiting => "waiting",
            Self::Recent => "recent",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SkydiveStatus {
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub nako: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub takeover: Option<bool>,
    #[serde(rename = "waitingInput", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub waiting_input: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub session: Option<String>,
    #[serde(rename = "chatSeq", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub chat_seq: Option<u32>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub audio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub activity: Option<Vec<SkydiveActivity>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub annotations: Option<SkydiveAnnotations>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub cursor: Option<SkydiveCursor>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SlackJudge {
    #[serde(rename = "presetId", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub preset_id: Option<String>,
    pub names: Vec<String>,
    pub provider: String,
    pub model: String,
    pub providers: Vec<ModelProvider>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum SlackJudgeUpdate {
    SlackNames(SlackNames),
    ModelSelection(ModelSelection),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SlackNames {
    pub names: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SnoozeSession {
    #[serde(deserialize_with = "required")]
    pub until: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SnoozedSession {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub started_at: f64,
    pub snoozed_until: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SpeakText {
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct SpokenClip {
    #[serde(deserialize_with = "nonempty")]
    pub clip: String,
    pub words: Vec<WordTiming>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Started {

}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Steered {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_integer")]
    pub row_id: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Synced {
    pub running: True,
    pub live: Live,
    pub queued: Vec<QueuedMessage>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ThreadLinkInput {
    pub label: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ThreadLinkKind {
    #[serde(rename = "pr")]
    Pr,
    #[serde(rename = "preview")]
    Preview,
    #[serde(rename = "branch")]
    Branch,
    #[serde(rename = "link")]
    Link,
}

impl ThreadLinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pr => "pr",
            Self::Preview => "preview",
            Self::Branch => "branch",
            Self::Link => "link",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ThreadMeta {
    #[serde(deserialize_with = "nonempty")]
    pub session: String,
    #[serde(deserialize_with = "required")]
    pub task_state: Option<GroupStatus>,
    pub summary: String,
    pub links: Vec<AttachedLink>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ThreadMetaUpdate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<ThreadLinkInput>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ThreadParent {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TimingsPage {
    pub turns: Vec<TurnTimingRow>,
    #[serde(deserialize_with = "required")]
    pub before: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TimingsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub before: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TitleChanged {
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum ToolState {
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "failed")]
    Failed,
}

impl ToolState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TranscribeResponse {
    pub transcript: String,
    #[serde(rename = "durationMs")]
    pub duration_ms: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TurnStep {
    #[serde(deserialize_with = "integer")]
    pub round: i64,
    pub phase: String,
    pub start: f64,
    pub ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub tool: Option<String>,
    #[serde(rename = "waitingOn", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub waiting_on: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub failed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TurnTimeline {
    #[serde(deserialize_with = "integer")]
    pub id: i64,
    pub session: String,
    #[serde(deserialize_with = "required")]
    pub title: Option<String>,
    pub at: f64,
    pub ms: f64,
    #[serde(deserialize_with = "required")]
    pub model: Option<String>,
    #[serde(deserialize_with = "integer")]
    pub rounds: i64,
    pub outcome: String,
    #[serde(deserialize_with = "required")]
    pub error: Option<String>,
    pub steps: Vec<TurnStep>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct TurnTimingRow {
    #[serde(deserialize_with = "integer")]
    pub id: i64,
    pub session: String,
    #[serde(deserialize_with = "required")]
    pub title: Option<String>,
    pub source: String,
    pub at: f64,
    pub ms: f64,
    #[serde(deserialize_with = "required")]
    pub model: Option<String>,
    #[serde(deserialize_with = "integer")]
    pub rounds: i64,
    pub outcome: String,
    pub phases: std::collections::HashMap<String, f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Default)]
pub struct UpdateGroup {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub goal: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub lead_session: Option<Option<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageAccount {
    pub label: String,
    pub windows: Vec<UsageWindow>,
    #[serde(deserialize_with = "required")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub credits: Option<UsageCredits>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub resets: Option<UsageResets>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageCredits {
    pub balance: f64,
    pub in_use: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageData {
    pub providers: Vec<UsageProvider>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageProvider {
    pub provider: String,
    pub label: String,
    pub accounts: Vec<UsageAccount>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub provider: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageResetOption {
    pub id: String,
    pub label: String,
    pub usable: bool,
    #[serde(deserialize_with = "integer")]
    pub available: i64,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageResetRequest {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub grant: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageResetResult {
    pub message: String,
    pub providers: Vec<UsageProvider>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageResets {
    pub account: String,
    #[serde(deserialize_with = "integer")]
    pub available: i64,
    pub usable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub options: Option<Vec<UsageResetOption>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct UsageWindow {
    pub label: String,
    pub used_percent: f64,
    #[serde(deserialize_with = "required")]
    pub resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub scope: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct UserPrompt {
    pub profiles: Vec<PromptProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub instructions: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultLoginInfo {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    #[serde(deserialize_with = "nonempty")]
    pub label: String,
    #[serde(deserialize_with = "required")]
    pub username: Option<String>,
    pub uris: Vec<String>,
    #[serde(deserialize_with = "required")]
    pub folder: Option<String>,
    pub has_password: bool,
    pub has_totp: bool,
    pub has_notes: bool,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultLoginSecret {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    #[serde(deserialize_with = "required")]
    pub username: Option<String>,
    #[serde(deserialize_with = "required")]
    pub password: Option<String>,
    #[serde(deserialize_with = "required")]
    pub notes: Option<String>,
    pub has_totp: bool,
    #[serde(deserialize_with = "required")]
    pub totp: Option<VaultTotpCode>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultLoginWrite {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_nonempty")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub totp_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub uris: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultPasskeySave {
    pub passkey: AgentPasskeyWrite,
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultScope {
    pub action: PasskeyVerificationAction,
    #[serde(deserialize_with = "nonempty")]
    pub origin: String,
    #[serde(deserialize_with = "nonempty")]
    pub rp_id: String,
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultSession {
    #[serde(deserialize_with = "nonempty")]
    pub token: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultTotpCode {
    #[serde(deserialize_with = "nonempty")]
    pub code: String,
    #[serde(deserialize_with = "integer")]
    pub remaining_ms: i64,
    #[serde(deserialize_with = "integer")]
    pub period_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VaultUnlock {
    #[serde(deserialize_with = "nonempty")]
    pub password: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub scope: Option<VaultScope>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VerifiedPasskeyAssert {
    pub proof: LoginFinish,
    pub assertion: AgentPasskeyAssert,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VerifiedPasskeyWrite {
    pub proof: LoginFinish,
    #[serde(deserialize_with = "nonempty")]
    pub challenge: String,
    pub passkey: AgentPasskeyWrite,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct VoiceActive {
    #[serde(deserialize_with = "required")]
    pub active: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceKindInfo {
    #[serde(deserialize_with = "nonempty")]
    pub kind: String,
    pub label: String,
    pub secret: String,
    pub model: String,
    #[serde(deserialize_with = "required")]
    pub has_key: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceOption {
    pub value: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceOptions {
    pub models: Vec<VoiceOption>,
    pub voices: Vec<VoiceOption>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceProviderInfo {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub kind: String,
    pub secret: String,
    pub model: String,
    pub voice: String,
    pub voice_name: String,
    #[serde(deserialize_with = "required")]
    pub has_key: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceProviderPut {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub voice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub voice_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceSettings {
    #[serde(deserialize_with = "required")]
    pub active: Option<String>,
    pub providers: Vec<VoiceProviderInfo>,
    pub speed: f64,
    pub kinds: Vec<VoiceKindInfo>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct VoiceSpeed {
    pub speed: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Wake {
    #[serde(deserialize_with = "nonempty")]
    pub id: String,
    pub title: String,
    pub body: String,
    pub state: WakeState,
    #[serde(deserialize_with = "integer")]
    pub sent_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum WakeReport {
    #[serde(rename = "ringing")]
    Ringing,
    #[serde(rename = "missed")]
    Missed,
    #[serde(rename = "stopped")]
    Stopped,
}

impl WakeReport {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ringing => "ringing",
            Self::Missed => "missed",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum WakeState {
    #[serde(rename = "sent")]
    Sent,
    #[serde(rename = "ringing")]
    Ringing,
    #[serde(rename = "missed")]
    Missed,
    #[serde(rename = "stopped")]
    Stopped,
}

impl WakeState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sent => "sent",
            Self::Ringing => "ringing",
            Self::Missed => "missed",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum WakeStreamEvent {
    PhoneAlert(PhoneAlert),
    Wake(Wake),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct WakeStreamQuery {
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub alerts: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Watch {
    #[serde(deserialize_with = "nullable_nonempty")]
    pub watch: Option<String>,
    pub looking: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct WordTiming(pub String, pub f64, pub f64);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct WorkAccount {
    pub service: WorkService,
    pub status: WorkStatus,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub application: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub products: Option<Vec<GoogleProduct>>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub revision: Option<String>,
    #[serde(rename = "regularChats", default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub regular_chats: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum WorkService {
    #[serde(rename = "github")]
    Github,
    #[serde(rename = "erp")]
    Erp,
    #[serde(rename = "google")]
    Google,
}

impl WorkService {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Erp => "erp",
            Self::Google => "google",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct WorkServices {
    pub services: Vec<WorkAccount>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Copy, Eq)]
pub enum WorkStatus {
    #[serde(rename = "shared")]
    Shared,
    #[serde(rename = "connected")]
    Connected,
    #[serde(rename = "reconnect")]
    Reconnect,
}

impl WorkStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Connected => "connected",
            Self::Reconnect => "reconnect",
        }
    }
}
