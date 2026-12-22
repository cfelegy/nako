use crate::{
    AccountStatus, CatalogModel, ChatGroup, CreatedDelivery, CreatedSession,
    DictationState, DictationStatus, DocContentResponse, DocSummary, GroupSummary, HistoryMessage,
    MachineLoad, ModelPreset, ModelPresetPick, ModelProvider, ModelRoute, OpenSession,
    PortalRequest, PortalRole, PortalUser, SaveModelPreset, SessionModel, SessionRow, SlackJudge,
    DefaultModel,
};
use std::collections::HashMap;

#[derive(Clone, Debug, Default)]
pub struct ModelChoice {
    pub provider: String,
    pub model: String,
    pub preset_id: Option<String>,
    pub providers: Option<Vec<ModelProvider>>,
    pub effort: Option<String>,
    pub speed: Option<String>,
    pub overridden: Option<bool>,
}

impl From<DefaultModel> for ModelChoice {
    fn from(m: DefaultModel) -> Self {
        Self {
            provider: m.provider,
            model: m.model,
            preset_id: m.preset_id,
            providers: Some(m.providers),
            effort: m.effort,
            speed: Some(m.speed),
            overridden: None,
        }
    }
}

impl From<SessionModel> for ModelChoice {
    fn from(m: SessionModel) -> Self {
        Self {
            provider: m.provider,
            model: m.model,
            preset_id: m.preset_id,
            providers: None,
            effort: m.effort,
            speed: Some(m.speed),
            overridden: Some(m.overridden),
        }
    }
}

impl From<SlackJudge> for ModelChoice {
    fn from(j: SlackJudge) -> Self {
        Self {
            provider: j.provider,
            model: j.model,
            preset_id: j.preset_id,
            providers: Some(j.providers),
            ..Default::default()
        }
    }
}

impl CreatedSession {
    pub fn into_session(self) -> String {
        use CreatedDelivery::*;
        match self {
            Self::CreatedConfirmation(confirmation) => confirmation.session,
            Self::CreatedDelivery(
                Queued { session, .. }
                | Started { session, .. }
                | Stopped { session }
                | Sent { session },
            ) => session,
        }
    }
}

impl PortalUser {
    pub fn active_member(&self) -> bool {
        self.status == AccountStatus::Active && self.role != PortalRole::Owner
    }
}

impl From<GroupSummary> for ChatGroup {
    fn from(group: GroupSummary) -> Self {
        ChatGroup {
            id: group.id,
            name: group.name,
            color: group.color,
            goal: group.goal,
            lead_session: group.lead_session,
        }
    }
}

impl SessionRow {
    pub fn is_pinned(&self) -> bool {
        self.pinned
    }

    pub fn is_notifications(&self) -> bool {
        self.notifications
    }
}

impl PortalRequest {
    pub fn id(&self) -> &str {
        match self {
            Self::Approval { id, .. } | Self::Secret { id, .. } | Self::Clarify { id, .. } => id,
        }
    }

    pub fn is_secret(&self) -> bool {
        matches!(self, Self::Secret { .. })
    }
}

impl HistoryMessage {
    pub fn row_id_i64(&self) -> Option<i64> {
        match self {
            Self::User { row_id, .. }
            | Self::Assistant { row_id, .. }
            | Self::Tool { row_id, .. } => *row_id,
        }
    }
}

pub fn last_row_id(messages: &[HistoryMessage]) -> Option<i64> {
    messages.iter().rev().find_map(HistoryMessage::row_id_i64)
}

impl OpenSession {
    pub fn merge_chat_titles(&mut self, titles: Option<HashMap<String, String>>) {
        if let Some(titles) = titles {
            self.chat_titles.get_or_insert_default().extend(titles);
        }
    }

    pub fn is_read_only(&self) -> bool {
        !matches!(
            self.source.as_deref(),
            None | Some("" | "portal" | "google-private-active")
        )
    }

    pub fn is_private_google_chat(&self) -> bool {
        matches!(
            self.source.as_deref(),
            Some("google-private" | "google-private-active")
        )
    }

    /// Use `cursor` or, if absent, `start` for the next older page. Return only positive positions.
    pub fn older_cursor(&self) -> Option<i64> {
        let pos = self.cursor.unwrap_or(self.start);
        (pos > 0).then_some(pos)
    }

    /// Row id to pass as `since=` on incremental refresh so loaded older pages are preserved.
    pub fn effective_refresh_from(&self) -> Option<i64> {
        self.refresh_from
            .filter(|&id| id > 0)
            .or_else(|| last_row_id(&self.messages))
    }
}

impl From<ModelPreset> for SaveModelPreset {
    fn from(p: ModelPreset) -> Self {
        Self {
            id: p.id,
            name: p.name,
            icon: Some(p.icon),
            instructions: p.instructions,
            pick: ModelRoute {
                provider: p.pick.provider,
                model: p.pick.model,
                effort: Some(p.pick.effort),
                speed: Some(p.pick.speed),
            },
        }
    }
}

pub fn compact_model_name(raw: &str) -> String {
    let base = raw.rsplit('/').next().unwrap_or(raw);
    base.strip_prefix("claude-").unwrap_or(base).to_owned()
}

pub fn model_provider_key(provider: &str) -> &str {
    match provider {
        "claude-subscription-directsdk-experimental" | "claude-code" => "claude-subscription",
        "antigravity-oauth" | "google-antigravity" | "agy-oauth" => "antigravity",
        "codex" => "openai-codex",
        other => other,
    }
}

impl ModelPresetPick {
    pub fn catalog_model<'a>(&self, default: Option<&'a ModelChoice>) -> Option<&'a CatalogModel> {
        let key = model_provider_key(&self.provider);
        default?
            .providers
            .as_ref()?
            .iter()
            .find(|p| model_provider_key(&p.provider) == key)?
            .catalog
            .iter()
            .find(|m| m.id == self.model)
    }

    pub fn select_model(&mut self, provider: &str, model: &str, default: Option<&ModelChoice>) {
        provider.clone_into(&mut self.provider);
        model.clone_into(&mut self.model);
        let options = self.catalog_model(default);
        if !options.is_some_and(|m| m.efforts.contains(&self.effort)) {
            self.effort.clear();
        }
        if !options.is_some_and(|m| m.speeds.len() > 1 && m.speeds.contains(&self.speed)) {
            self.speed.clear();
        }
    }
}

impl ModelPreset {
    pub fn details(&self) -> String {
        let mut parts = vec![self.pick.model.clone()];
        if !self.pick.effort.is_empty() {
            parts.push(self.pick.effort.clone());
        }
        if !self.pick.speed.is_empty() {
            parts.push(self.pick.speed.clone());
        }
        parts.join(" · ")
    }

    pub fn compact_details(&self) -> String {
        let mut parts = vec![compact_model_name(&self.pick.model)];
        if !self.pick.effort.is_empty() {
            parts.push(self.pick.effort.clone());
        }
        if !self.pick.speed.is_empty() {
            parts.push(self.pick.speed.clone());
        }
        parts.join(" · ")
    }
}

impl MachineLoad {
    pub fn cpu_percent(&self) -> f64 {
        self.cpu.percent.unwrap_or(0.0)
    }

    pub fn memory_high(&self) -> bool {
        self.memory.percent >= self.warn_at
    }

    pub fn cpu_high(&self) -> bool {
        self.cpu.percent.is_some_and(|p| p >= self.warn_at)
    }
}

impl DictationState {
    pub fn is_active(&self) -> bool {
        self.available && self.enabled
    }

    pub fn is_preparing(&self) -> bool {
        matches!(
            self.status,
            DictationStatus::Downloading | DictationStatus::Verifying | DictationStatus::Loading
        )
    }
}

impl DocContentResponse {
    pub fn doc(&self) -> &DocSummary {
        match self {
            Self::Markdown { doc, .. }
            | Self::Slides { doc, .. }
            | Self::Sheet { doc, .. }
            | Self::Text { doc, .. }
            | Self::Unsupported { doc } => doc,
        }
    }
}
