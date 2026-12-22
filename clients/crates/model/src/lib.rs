#![forbid(unsafe_code)]

pub use nako_client_contracts::{
    AgentBuild, ArchivedSession, ChatGroup, HistoryMessage, Live, LiveMessage, LiveTool, Me,
    ModelChoice, OpenSession, PortalRequest, QueuedMessage, SessionRow, SnoozedSession,
    compact_model_name, last_row_id, model_provider_key,
};
pub use nako_client_contracts::{
    ModelPicks, ModelPreset, ModelPresetPick, ModelProvider, ModelSelection,
};
use nako_client_contracts::{DefaultModel, GroupStatus, ToolState};
use chrono::Datelike;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

static APP_VERSION: OnceLock<&'static str> = OnceLock::new();

pub fn set_app_version(version: &'static str) {
    let _ = APP_VERSION.set(version);
}

pub const GROUP_COLORS: &[&str] = &[
    "blue", "green", "yellow", "orange", "red", "teal", "purple", "grey",
];

pub fn is_semver_core(s: &str) -> bool {
    let mut parts = s.split('.');
    let ok = (0..3).all(|_| {
        parts
            .next()
            .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    });
    ok && parts.next().is_none()
}

/// Short `X.Y.Z` version label.
pub fn version_label(version: &str) -> &str {
    let rest = version
        .strip_prefix('v')
        .or_else(|| version.strip_prefix('V'))
        .unwrap_or(version);
    let core = rest.split(['-', '+']).next().unwrap_or(rest);
    if is_semver_core(core) { core } else { version }
}

/// Build channel label (`Nightly build`, `Local build`, `Prerelease build`).
pub fn build_kind(version: &str) -> Option<&'static str> {
    if version
        .split(['-', '+', '.'])
        .any(|seg| seg.eq_ignore_ascii_case("nightly"))
    {
        return Some("Nightly build");
    }
    if let Some((_, plus)) = version.split_once('+') {
        let low = plus.to_ascii_lowercase();
        let hex = low.strip_suffix("-dirty").unwrap_or(&low);
        if low.starts_with("handoff.")
            || ((7..=40).contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Some("Local build");
        }
    }
    let rest = version
        .strip_prefix('v')
        .or_else(|| version.strip_prefix('V'))
        .unwrap_or(version);
    if let Some((core, _)) = rest.split_once('-')
        && is_semver_core(core)
    {
        return Some("Prerelease build");
    }
    None
}

/// Running app version stamped at build time (`NAKO_DESKTOP_VERSION`), falling back to Cargo.toml.
pub fn app_version() -> &'static str {
    APP_VERSION.get().copied().unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub fn build_commit(version: &str) -> Option<&str> {
    let (_, tail) = version.rsplit_once(['.', '+'])?;
    let hex = tail.strip_suffix("-dirty").unwrap_or(tail);
    let stamped = matches!(hex.len(), 7 | 40) && (version.contains("-nightly.") || version.contains('+'));
    ((7..=40).contains(&hex.len())
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
        && (stamped || !hex.bytes().all(|b| b.is_ascii_digit())))
        .then_some(hex)
}

/// Compact build label (`0.1.0 (8496984)` when a commit hash suffix is present).
pub fn short_build_label(version: &str) -> String {
    let base = version_label(version);
    match build_commit(version) {
        Some(hex) => format!("{base} ({})", &hex[..7]),
        None => base.to_owned(),
    }
}

/// The update dialog's version line (`0.3.12 nightly · ddf9c3c`).
pub fn update_label(version: &str) -> String {
    let mut label = version_label(version).to_owned();
    if version
        .split(['-', '+', '.'])
        .any(|seg| seg.eq_ignore_ascii_case("nightly"))
    {
        label.push_str(" nightly");
    }
    let short = short_build_label(version);
    if let Some(commit) = short.strip_suffix(')').and_then(|s| s.rsplit_once(" (")) {
        label = format!("{label} · {}", commit.1);
    }
    label
}

/// A release note without its trailing ` (abc1234)` commit, so it can match a commit title.
pub fn note_title(note: &str) -> &str {
    let note = note.trim();
    if let Some((title, tail)) = note.rsplit_once(" (")
        && let Some(hex) = tail.strip_suffix(')')
        && (7..=40).contains(&hex.len())
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return title;
    }
    note
}

/// Native app updater state (stays `Idle` on wasm32).
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum AppUpdateState {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Downloading {
        version: String,
    },
    Ready {
        version: String,
        notes: Option<String>,
        staged_path: String,
    },
    Installing {
        version: String,
    },
    Error(String),
}

/// Installed Nako server/portal release state from `GET /api/release`.
pub use nako_client_contracts::ServerReleaseState;

/// Short-lived status for a manual server release check (`GET /api/release?check=1`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ReleaseCheckStatus {
    #[default]
    Idle,
    Checking,
    Latest,
    Error,
}

/// Active server/portal update tracked across the server's restart until the new release answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunningServerUpdate {
    pub from: String,
    pub to: Option<String>,
}

pub use nako_client_contracts::{
    BackgroundProcess, GroupArchiveIdleResult, GroupCounts, GroupOverviewData, GroupThread,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SnoozePresetKind {
    OneHour,
    LaterToday,
    TomorrowMorning,
    NextWeek,
}

#[derive(Clone, Debug)]
pub struct SnoozePreset {
    pub kind: SnoozePresetKind,
    pub label: &'static str,
    pub until: f64,
}

pub use nako_client_contracts::CommandItem;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutboxDelivery {
    Sending,
    Sent,
}

#[derive(Clone, Debug)]
pub struct OutboxItem {
    pub id: String,
    pub session: String,
    pub text: String,
    pub timestamp: f64,
    pub delivery: OutboxDelivery,
    pub row_id: Option<i64>,
}

pub fn upsert_queued(queued: &mut Option<Vec<QueuedMessage>>, item: QueuedMessage) {
    let list = queued.get_or_insert_with(Vec::new);
    if let Some(existing) = list.iter_mut().find(|q| q.id == item.id) {
        let keep_images = item.images.as_ref().is_none_or(Vec::is_empty)
            && existing
                .images
                .as_ref()
                .is_some_and(|imgs| !imgs.is_empty());
        if keep_images {
            let images = existing.images.take();
            *existing = QueuedMessage { images, ..item };
        } else {
            *existing = item;
        }
    } else {
        list.push(item);
    }
}

pub fn promote_steered_message(
    session: &mut OpenSession,
    id: &str,
    row_id: Option<i64>,
    fallback: Option<OutboxItem>,
) {
    let promoted = session.queued.as_mut().and_then(|q| {
        let pos = q.iter().position(|item| item.id == id)?;
        Some(q.remove(pos))
    });
    let (text, timestamp, images) = match promoted {
        Some(q) => (q.text, q.timestamp, q.images),
        None => match fallback {
            Some(item) => (item.text, item.timestamp, None),
            None => return,
        },
    };
    let already_saved = row_id.as_ref().is_some_and(|rid| {
        session.messages.iter().any(|m| {
            matches!(
                m,
                HistoryMessage::User {
                    row_id: Some(existing),
                    ..
                } if existing == rid
            )
        })
    });
    if !already_saved {
        session.messages.push(HistoryMessage::User {
            text,
            row_id,
            timestamp: Some(timestamp),
            images,
            steered: Some(true),
            sender: None,
            origin: None,
        });
    }
}

fn first_non_tool_row_id(messages: &[HistoryMessage]) -> Option<i64> {
    messages.iter().find_map(|m| match m {
        HistoryMessage::Tool { .. } => None,
        _ => m.row_id_i64(),
    })
}

pub fn prune_outbox(
    outbox: &mut Vec<OutboxItem>,
    session_id: &str,
    messages: &[HistoryMessage],
    queued: &[QueuedMessage],
) {
    let queued_ids: HashSet<&str> = queued.iter().map(|q| q.id.as_str()).collect();
    let saved_user_rows: HashSet<&i64> = messages
        .iter()
        .filter_map(|m| match m {
            HistoryMessage::User {
                row_id: Some(rid), ..
            } => Some(rid),
            _ => None,
        })
        .collect();
    let first = first_non_tool_row_id(messages);
    let recent_users: Vec<(&str, Option<f64>)> = messages
        .iter()
        .filter_map(|m| match m {
            HistoryMessage::User {
                text, timestamp, ..
            } => Some((text.trim(), *timestamp)),
            _ => None,
        })
        .rev()
        .take(10)
        .collect();

    outbox.retain(|item| {
        if item.session != session_id {
            return true;
        }
        if queued_ids.contains(item.id.as_str()) {
            return false;
        }
        if item.delivery == OutboxDelivery::Sending {
            return true;
        }
        if let Some(ref rid) = item.row_id {
            if saved_user_rows.contains(rid) {
                return false;
            }
            if let (Some(first_id), Some(item_id)) = (first, item.row_id)
                && item_id <= first_id
            {
                return false;
            }
            return true;
        }
        let trimmed = item.text.trim();
        !recent_users
            .iter()
            .any(|(text, ts)| *text == trimmed && ts.is_none_or(|t| t >= item.timestamp - 5.0))
    });
}

pub fn merge_history_with_sent(
    messages: &[HistoryMessage],
    outbox: &[OutboxItem],
    sent_images: &HashMap<String, Vec<String>>,
    session_id: &str,
) -> Vec<HistoryMessage> {
    let sent: Vec<&OutboxItem> = outbox
        .iter()
        .filter(|i| i.session == session_id && i.delivery == OutboxDelivery::Sent)
        .collect();
    if sent.is_empty() {
        return messages.to_vec();
    }
    let saved_user_rows: HashSet<&i64> = messages
        .iter()
        .filter_map(|m| match m {
            HistoryMessage::User {
                row_id: Some(rid), ..
            } => Some(rid),
            _ => None,
        })
        .collect();
    let first = first_non_tool_row_id(messages);
    let mut out = messages.to_vec();
    for item in sent {
        if let Some(ref rid) = item.row_id {
            if saved_user_rows.contains(rid) {
                continue;
            }
            if let (Some(first_id), Some(item_id)) = (first, item.row_id)
                && item_id < first_id
            {
                continue;
            }
        }
        out.push(HistoryMessage::User {
            text: item.text.clone(),
            row_id: item.row_id,
            timestamp: Some(item.timestamp),
            images: sent_images.get(&item.id).cloned(),
            steered: None,
            sender: None,
            origin: None,
        });
    }
    out
}

pub fn pending_sending<'a>(
    queued: Option<&[QueuedMessage]>,
    outbox: &'a [OutboxItem],
    session_id: &str,
) -> Vec<&'a OutboxItem> {
    let queued_ids: HashSet<&str> = queued
        .unwrap_or(&[])
        .iter()
        .map(|q| q.id.as_str())
        .collect();
    outbox
        .iter()
        .filter(|i| {
            i.session == session_id
                && i.delivery == OutboxDelivery::Sending
                && !queued_ids.contains(i.id.as_str())
        })
        .collect()
}

/// Merges a `?since=` page into the transcript tail, preserving earlier loaded pages and
/// replacing any trailing optimistic copy.
pub fn merge_session_page(
    existing: &[HistoryMessage],
    incoming: Vec<HistoryMessage>,
    since: i64,
) -> Vec<HistoryMessage> {
    let mut prefix = match existing
        .iter()
        .position(|m| m.row_id_i64().is_some_and(|id| id >= since))
    {
        Some(at) => existing[..at].to_vec(),
        None => {
            let incoming_users: HashSet<&str> = incoming
                .iter()
                .filter_map(|m| match m {
                    HistoryMessage::User { text, .. } => Some(text.trim()),
                    _ => None,
                })
                .collect();
            let mut kept = existing.to_vec();
            while let Some(HistoryMessage::User {
                row_id: None, text, ..
            }) = kept.last()
            {
                if incoming_users.contains(text.trim()) {
                    kept.pop();
                } else {
                    break;
                }
            }
            kept
        }
    };
    prefix.extend(incoming);
    prefix
}

pub use nako_client_contracts::SearchHit;

// ── Settings data models ─────────────────────────────────────────────────────

pub use nako_client_contracts::Passkey;

pub use nako_client_contracts::SecretInfo;

pub use nako_client_contracts::{
    AgentErrorRow, ErrorPage, GatewayLogPage, GatewayLogRow, TimingsPage, TurnStep, TurnTimeline,
    TurnTimingRow, UsageAccount, UsageCredits, UsageData, UsageProvider, UsageResetOption,
    UsageResets, UsageWindow,
};

pub use nako_client_contracts::{ProviderAccount, ProviderInfo};

/// Saved custom provider icons are PNGs of at most this many bytes.
pub const PROVIDER_ICON_MAX_BYTES: usize = 64 * 1024;

/// Shrinks a picked image to a small square-bounded PNG for a custom provider icon.
pub fn provider_icon_png(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(bytes).map_err(|_| "That file isn't an image.".to_owned())?;
    for side in [128, 96, 64, 32] {
        let mut out = std::io::Cursor::new(Vec::new());
        img.thumbnail(side, side)
            .write_to(&mut out, image::ImageFormat::Png)
            .map_err(|e| format!("Could not convert the icon: {e}"))?;
        let png = out.into_inner();
        if png.len() <= PROVIDER_ICON_MAX_BYTES {
            return Ok(png);
        }
    }
    Err("That icon is too detailed to fit in 64 KB.".to_owned())
}

pub use nako_client_contracts::{ModuleChoice, ModuleField, ModuleFieldKind, ModuleValue};

pub use nako_client_contracts::ModuleInfo;

pub use nako_client_contracts::{McpAuth, McpServer, McpStatus};

pub use nako_client_contracts::McpList;


pub use nako_client_contracts::McpCatalogEntry;


pub use nako_client_contracts::McpTestResult;

pub use nako_client_contracts::{DesktopInfo, DesktopState};

/// Memory and CPU use of the machine the portal runs on (`/api/machine-load`).
pub use nako_client_contracts::MachineLoad;

/// Past this, a memory or CPU warning turns from amber to red.
pub const LOAD_CRITICAL_AT: f64 = 90.0;
/// Below this share of input tokens served from cache over six hours, a provider gets a warning.
pub const CACHE_WARN_BELOW: f64 = 0.95;

/// A provider's cache hit rate over the past six hours, from `/api/model`.
#[derive(Clone, Debug, Default)]
pub struct CacheRate {
    pub rate: f64,
    /// The provider's display name, filled in from `providers`.
    pub label: String,
}

/// Providers below the warning line, lowest first, with their display names.
pub fn cache_warnings(model: DefaultModel) -> Vec<CacheRate> {
    let mut low: Vec<CacheRate> = model
        .cache_rates6h
        .into_iter()
        .filter(|r| r.rate < CACHE_WARN_BELOW)
        .map(|r| CacheRate {
            label: model
                .providers
                .iter()
                .find(|p| p.provider == r.provider && !p.label.is_empty())
                .map(|p| p.label.clone())
                .unwrap_or(r.provider),
            rate: r.rate,
        })
        .collect();
    low.sort_by(|a, b| a.rate.total_cmp(&b.rate));
    low
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoadAlertKind {
    Memory,
    Cpu,
    Cache,
}

/// What the footer icon shows: the first thing that needs a look, critical first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LoadAlert {
    pub kind: LoadAlertKind,
    pub critical: bool,
}

/// The alert the footer icon shows, or none when nothing needs a look.
pub fn load_alert(load: Option<&MachineLoad>, cache: &[CacheRate]) -> Option<LoadAlert> {
    let machine = load.and_then(|l| {
        let (kind, percent) = if l.cpu_percent() > l.memory.percent {
            (LoadAlertKind::Cpu, l.cpu_percent())
        } else {
            (LoadAlertKind::Memory, l.memory.percent)
        };
        (percent >= l.warn_at).then_some(LoadAlert {
            kind,
            critical: percent >= LOAD_CRITICAL_AT,
        })
    });
    machine.or_else(|| {
        (!cache.is_empty()).then_some(LoadAlert {
            kind: LoadAlertKind::Cache,
            critical: false,
        })
    })
}

pub use nako_client_contracts::EnvironmentsData;

pub use nako_client_contracts::{
    DictationModel, DictationState, DictationStatus, DictationUpdate, VoiceProviderInfo,
    VoiceSettings,
};

// ── Docs models ──────────────────────────────────────────────────────────────

pub use nako_client_contracts::{
    DocContentResponse, DocSearchHit, DocSummary, DocsListResponse, DocsSearchResponse,
};

// ── Transcript rendering models ──────────────────────────────────────────────

#[derive(Clone, Debug)]
pub struct CommandNote {
    pub key: String,
    pub at: usize,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ToolStep {
    pub key: String,
    pub name: String,
    pub context: String,
    pub state: String,
}

#[derive(Clone, Debug)]
pub enum TranscriptBlock {
    Day {
        key: String,
        label: String,
    },
    User {
        key: String,
        row_id: Option<i64>,
        text: String,
        at: Option<f64>,
        images: Vec<String>,
        steered: bool,
    },
    Assistant {
        key: String,
        row_id: Option<i64>,
        text: String,
        files: Vec<String>,
        secrets: Vec<String>,
        at: Option<f64>,
        reasoning: Option<String>,
        label: Option<String>,
        sender_title: Option<String>,
    },
    Tools {
        key: String,
        steps: Vec<ToolStep>,
    },
    System {
        key: String,
        first_line: String,
        rest: String,
        at: Option<f64>,
    },
    DiveHandoff {
        key: String,
        text: String,
        at: Option<f64>,
    },
    Handoff {
        key: String,
        note: String,
    },
    Note {
        key: String,
        text: String,
    },
}

impl TranscriptBlock {
    pub fn key(&self) -> &str {
        match self {
            Self::Day { key, .. }
            | Self::User { key, .. }
            | Self::Assistant { key, .. }
            | Self::Tools { key, .. }
            | Self::System { key, .. }
            | Self::DiveHandoff { key, .. }
            | Self::Handoff { key, .. }
            | Self::Note { key, .. } => key,
        }
    }
}

pub fn format_time(unix_secs: f64) -> String {
    let secs = unix_secs as i64;
    chrono::DateTime::from_timestamp(secs, 0)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%-I:%M %p")
                .to_string()
        })
        .unwrap_or_default()
}

pub fn format_datetime(unix_secs: f64) -> String {
    let secs = unix_secs as i64;
    chrono::DateTime::from_timestamp(secs, 0)
        .map(|dt| {
            dt.with_timezone(&chrono::Local)
                .format("%b %-d, %-I:%M %p")
                .to_string()
        })
        .unwrap_or_default()
}

/// Local-time presets for the snooze modal. Every preset is strictly in the future.
pub fn snooze_presets() -> Vec<SnoozePreset> {
    use chrono::{Datelike, Duration, Local, TimeZone, Timelike};
    let now = Local::now();
    let in_1h = (now + Duration::hours(1))
        .with_second(0)
        .and_then(|d| d.with_nanosecond(0))
        .unwrap_or(now + Duration::hours(1));

    let before_five = now.hour() < 17;
    let later = if before_five {
        Local
            .with_ymd_and_hms(now.year(), now.month(), now.day(), 18, 0, 0)
            .single()
            .unwrap_or(now + Duration::hours(3))
    } else {
        (now + Duration::hours(3))
            .with_second(0)
            .and_then(|d| d.with_nanosecond(0))
            .unwrap_or(now + Duration::hours(3))
    };

    let tom_date = now.date_naive() + Duration::days(1);
    let tomorrow = Local
        .with_ymd_and_hms(tom_date.year(), tom_date.month(), tom_date.day(), 9, 0, 0)
        .single()
        .unwrap_or(now + Duration::hours(18));

    let weekday = now.weekday().num_days_from_monday() as i64; // 0 = Mon .. 6 = Sun
    let days_until_mon = if weekday == 0 { 7 } else { 7 - weekday };
    let mon_date = now.date_naive() + Duration::days(days_until_mon);
    let next_week = Local
        .with_ymd_and_hms(mon_date.year(), mon_date.month(), mon_date.day(), 9, 0, 0)
        .single()
        .unwrap_or(now + Duration::days(days_until_mon));

    vec![
        SnoozePreset {
            kind: SnoozePresetKind::OneHour,
            label: "In 1 hour",
            until: in_1h.timestamp() as f64,
        },
        SnoozePreset {
            kind: SnoozePresetKind::LaterToday,
            label: if before_five { "Later today" } else { "In 3 hours" },
            until: later.timestamp() as f64,
        },
        SnoozePreset {
            kind: SnoozePresetKind::TomorrowMorning,
            label: "Tomorrow morning",
            until: tomorrow.timestamp() as f64,
        },
        SnoozePreset {
            kind: SnoozePresetKind::NextWeek,
            label: "Next week",
            until: next_week.timestamp() as f64,
        },
    ]
}

/// Compact local wake-up time for snoozed rows and presets: "4:15 PM", "Thu, 9:00 AM", or "Dec 18, 9:00 AM".
pub fn format_snooze_time(until: f64) -> String {
    use chrono::{Datelike, Local};
    let Some(dt) = chrono::DateTime::from_timestamp(until as i64, 0) else {
        return String::new();
    };
    let target = dt.with_timezone(&Local);
    let now = Local::now();
    let ahead = (target.date_naive() - now.date_naive()).num_days();
    if ahead <= 0 {
        target.format("%-I:%M %p").to_string()
    } else if ahead < 7 {
        target.format("%a, %-I:%M %p").to_string()
    } else if target.year() == now.year() {
        target.format("%b %-d, %-I:%M %p").to_string()
    } else {
        target.format("%b %-d, %Y, %-I:%M %p").to_string()
    }
}

/// Parses custom date ("YYYY-MM-DD") and time ("HH:MM" or "H:MM AM/PM") inputs in local time.
pub fn parse_custom_snooze(date_str: &str, time_str: &str) -> Result<f64, &'static str> {
    use chrono::{Local, NaiveDate, NaiveTime, TimeZone};
    let date = NaiveDate::parse_from_str(date_str.trim(), "%Y-%m-%d")
        .map_err(|_| "Use YYYY-MM-DD for the date.")?;
    let t = time_str.trim();
    let time = NaiveTime::parse_from_str(t, "%H:%M")
        .or_else(|_| NaiveTime::parse_from_str(t, "%-H:%M"))
        .or_else(|_| NaiveTime::parse_from_str(&t.to_uppercase(), "%-I:%M %p"))
        .or_else(|_| NaiveTime::parse_from_str(&t.to_uppercase(), "%-I:%M%p"))
        .map_err(|_| "Use HH:MM (or 2:00 PM) for the time.")?;
    let naive = date.and_time(time);
    let local = Local
        .from_local_datetime(&naive)
        .earliest()
        .ok_or("Could not resolve that local time.")?;
    let unix = local.timestamp() as f64;
    if unix <= chrono::Utc::now().timestamp() as f64 {
        return Err("Pick a time in the future.");
    }
    Ok(unix)
}

pub fn default_snooze_inputs() -> (String, String) {
    use chrono::{Duration, Local};
    let tomorrow = Local::now().date_naive() + Duration::days(1);
    (tomorrow.format("%Y-%m-%d").to_string(), "09:00".to_owned())
}

/// How long ago, as short as it reads: `12m`, `3h`, `4d`, then the date.
pub fn format_short_age(unix_secs: f64) -> String {
    let mins = ((chrono::Utc::now().timestamp() as f64 - unix_secs) / 60.0).floor() as i64;
    if mins < 1 {
        "now".to_owned()
    } else if mins < 60 {
        format!("{mins}m")
    } else if mins < 24 * 60 {
        format!("{}h", mins / 60)
    } else if mins < 7 * 24 * 60 {
        format!("{}d", mins / (24 * 60))
    } else {
        chrono::DateTime::from_timestamp(unix_secs as i64, 0)
            .map(|dt| {
                dt.with_timezone(&chrono::Local)
                    .format("%b %-d")
                    .to_string()
            })
            .unwrap_or_default()
    }
}

pub fn format_day(unix_secs: f64) -> String {
    let secs = unix_secs as i64;
    let Some(dt) = chrono::DateTime::from_timestamp(secs, 0) else {
        return String::new();
    };
    let local = dt.with_timezone(&chrono::Local).date_naive();
    let today = chrono::Local::now().date_naive();
    if local == today {
        "Today".to_owned()
    } else if local + chrono::Duration::days(1) == today {
        "Yesterday".to_owned()
    } else {
        local.format("%b %-d, %Y").to_string()
    }
}

pub fn format_age_bucket(unix_secs: f64) -> &'static str {
    let Some(dt) = chrono::DateTime::from_timestamp(unix_secs as i64, 0) else {
        return "older";
    };
    let local = dt.with_timezone(&chrono::Local).date_naive();
    let today = chrono::Local::now().date_naive();
    let delta = (today - local).num_days();
    if delta <= 0 {
        "today"
    } else if delta == 1 {
        "yesterday"
    } else if delta < 7 {
        "this week"
    } else if delta < 30 {
        "this month"
    } else {
        "older"
    }
}

pub fn format_duration_ms(ms: f64) -> String {
    if ms >= 60_000.0 {
        let mins = (ms / 60_000.0).floor() as i64;
        let secs = ((ms % 60_000.0) / 1000.0).round() as i64;
        format!("{mins}m {secs}s")
    } else if ms < 10_000.0 {
        format!("{:.1}s", ms / 1000.0)
    } else {
        format!("{:.0}s", ms / 1000.0)
    }
}

pub fn format_uptime(since_secs: f64) -> String {
    let now = chrono::Utc::now().timestamp() as f64;
    let secs = (now - since_secs).max(0.0);
    let m = (secs / 60.0).floor() as i64;
    if m < 1 {
        "<1m".to_owned()
    } else if m < 60 {
        format!("{m}m")
    } else {
        let h = m / 60;
        if h < 48 {
            format!("{h}h {}m", m % 60)
        } else {
            format!("{}d", h / 24)
        }
    }
}

fn day_bucket(unix_secs: f64) -> Option<i32> {
    chrono::DateTime::from_timestamp(unix_secs as i64, 0).map(|dt| {
        let d = dt.with_timezone(&chrono::Local).date_naive();
        d.num_days_from_ce()
    })
}

pub fn is_image_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub fn audio_format(path: &str) -> Option<(&'static str, &'static str)> {
    let (_, ext) = path.rsplit_once('.')?;
    Some(match ext.to_ascii_lowercase().as_str() {
        "mp3" => ("audio/mpeg", "mp3"),
        "wav" => ("audio/wav", "wav"),
        "ogg" => ("audio/ogg", "ogg"),
        "opus" => ("audio/ogg", "opus"),
        "m4a" => ("audio/mp4", "m4a"),
        "aac" => ("audio/aac", "aac"),
        "flac" => ("audio/flac", "flac"),
        "aif" | "aiff" => ("audio/aiff", "aiff"),
        _ => return None,
    })
}

pub fn is_video_path(path: &str) -> bool {
    video_format(path).is_some()
}

pub fn video_format(path: &str) -> Option<(&'static str, &'static str)> {
    let (_, ext) = path.rsplit_once('.')?;
    if ext.eq_ignore_ascii_case("mp4") {
        Some(("video/mp4", "mp4"))
    } else if ext.eq_ignore_ascii_case("mov") {
        Some(("video/quicktime", "mov"))
    } else {
        None
    }
}

/// Plain-text files whose first lines make a readable preview.
pub fn is_text_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [
        ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml",
        ".log", ".xml", ".sql", ".py", ".rs", ".ts", ".tsx", ".js", ".jsx", ".go", ".sh", ".css",
        ".ini", ".env",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

/// Extract `MEDIA:` paths and `SECRET:` names outside triple-backtick fences.
pub fn split_reply_media_and_secrets(text: &str) -> (String, Vec<String>, Vec<String>) {
    let mut out_lines = Vec::new();
    let mut files = Vec::new();
    let mut secrets = Vec::new();
    let mut seen_files = HashSet::new();
    let mut seen_secrets = HashSet::new();
    let mut in_fence = false;

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            out_lines.push(line.to_owned());
            continue;
        }
        if !in_fence {
            if let Some(rest) = trimmed
                .strip_prefix("MEDIA:")
                .or_else(|| trimmed.strip_prefix("media:"))
            {
                let path = rest
                    .trim()
                    .trim_matches(|c| c == '`' || c == '"' || c == '\'')
                    .to_owned();
                if !path.is_empty() && seen_files.insert(path.clone()) {
                    files.push(path);
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("SECRET:") {
                let name = rest.trim();
                if !name.is_empty()
                    && name
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
                    && seen_secrets.insert(name.to_owned())
                {
                    secrets.push(name.to_owned());
                    continue;
                }
            }
            if trimmed.starts_with("<signoff>") && trimmed.ends_with("</signoff>") {
                continue;
            }
        }
        out_lines.push(line.to_owned());
    }

    let body = out_lines.join("\n").trim().to_owned();
    (body, files, secrets)
}

pub fn is_html_path(name: &str) -> bool {
    cfg!(any(target_os = "android", target_os = "macos", target_os = "windows", target_arch = "wasm32"))
        && name.rsplit_once('.').is_some_and(|(_, ext)| {
            ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm")
        })
}

pub fn previewable_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    is_image_path(name)
        || is_video_path(name)
        || audio_format(name).is_some()
        || is_text_path(name)
        || is_html_path(name)
        || lower.ends_with(".pdf")
        || lower.ends_with(".xlsx")
}

/// The agent stores user uploads as `attachments/<8 hex digits>-<original name>`.
fn uploaded_filename(path: &str) -> Option<&str> {
    let (dir, name) = path.rsplit_once('/')?;
    let (id, original) = name.split_once('-')?;
    (dir.starts_with('/')
        && dir.ends_with("/attachments")
        && !original.is_empty()
        && id.len() == 8
        && id.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some(original)
}

pub fn chat_filename(path: &str) -> &str {
    uploaded_filename(path)
        .unwrap_or(path)
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
}

/// Extract saved attachment markers from user turns.
pub fn split_user_media(text: &str) -> (String, Vec<String>) {
    let mut out_lines = Vec::new();
    let mut images = Vec::new();
    let mut seen = HashSet::new();

    let mut in_fence = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
        }
        if !in_fence
            && let Some(path) = line
                .strip_prefix("[attached: ")
                .and_then(|p| p.strip_suffix(']'))
            && uploaded_filename(path).is_some()
        {
            if seen.insert(path.to_owned()) {
                images.push(path.to_owned());
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("[Image attached at:")
            && let Some(path) = rest.strip_suffix(']')
        {
            let p = path.trim().to_owned();
            if is_image_path(&p) && seen.insert(p.clone()) {
                images.push(p);
            }
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("@image:") {
            let p = rest
                .trim()
                .trim_matches(|c| c == '`' || c == '"' || c == '\'')
                .to_owned();
            if is_image_path(&p) && seen.insert(p.clone()) {
                images.push(p);
            }
            continue;
        }
        if trimmed == "[image]" || trimmed == "[screenshot]" {
            continue;
        }
        out_lines.push(line.to_owned());
    }

    (out_lines.join("\n").trim().to_owned(), images)
}

fn one_line(s: Option<&str>) -> String {
    let raw = s.unwrap_or("").trim();
    raw.lines().next().unwrap_or("").trim().to_owned()
}

/// Groups raw session history messages into renderable transcript blocks.
pub fn build_transcript_blocks(
    messages: &[HistoryMessage],
    notes: &[CommandNote],
) -> Vec<TranscriptBlock> {
    let mut out = Vec::new();
    let mut steps: Vec<ToolStep> = Vec::new();
    let mut current_day: Option<i32> = None;

    let flush_tools = |out: &mut Vec<TranscriptBlock>, steps: &mut Vec<ToolStep>| {
        if !steps.is_empty() {
            // Key by the last step so prepending earlier turns or earlier tools of the same turn
            // preserves block identity for scroll anchoring and expanded state.
            let anchor = steps
                .last()
                .map(|s| s.key.as_str())
                .unwrap_or("empty");
            out.push(TranscriptBlock::Tools {
                key: format!("tools-{anchor}"),
                steps: std::mem::take(steps),
            });
        }
    };

    let push_notes =
        |out: &mut Vec<TranscriptBlock>, steps: &mut Vec<ToolStep>, idx: usize, total: usize| {
            for note in notes {
                let matches = if idx < total {
                    note.at == idx
                } else {
                    note.at >= idx
                };
                if matches {
                    flush_tools(out, steps);
                    out.push(TranscriptBlock::Note {
                        key: note.key.clone(),
                        text: note.text.clone(),
                    });
                }
            }
        };

    for (idx, msg) in messages.iter().enumerate() {
        push_notes(&mut out, &mut steps, idx, messages.len());
        match msg {
            HistoryMessage::Tool {
                name,
                context,
                tool_call_id,
                row_id,
            } => {
                steps.push(ToolStep {
                    key: tool_call_id
                        .clone()
                        .filter(|id| !id.is_empty())
                        .or_else(|| row_id.map(|r| format!("r-{r}")))
                        .unwrap_or_else(|| format!("tool-{idx}")),
                    name: if name.is_empty() {
                        "tool".to_owned()
                    } else {
                        name.clone()
                    },
                    context: one_line(context.as_deref()),
                    state: "done".to_owned(),
                });
            }
            HistoryMessage::Assistant {
                text,
                timestamp,
                reasoning,
                label,
                row_id,
                ..
            } => {
                if text.trim().is_empty() && reasoning.as_deref().unwrap_or("").trim().is_empty() {
                    continue;
                }
                flush_tools(&mut out, &mut steps);
                let key = row_id
                    .map(|r| format!("a-{r}"))
                    .unwrap_or_else(|| format!("a-{idx}"));
                if let Some(at) = *timestamp
                    && day_bucket(at) != current_day
                {
                    current_day = day_bucket(at);
                    out.push(TranscriptBlock::Day {
                        key: format!("day-{key}"),
                        label: format_day(at),
                    });
                }
                let (body, files, secrets) = split_reply_media_and_secrets(text);
                out.push(TranscriptBlock::Assistant {
                    key,
                    row_id: *row_id,
                    text: body,
                    files,
                    secrets,
                    at: *timestamp,
                    reasoning: reasoning.clone().filter(|r| !r.trim().is_empty()),
                    label: label.clone(),
                    sender_title: None,
                });
            }
            HistoryMessage::User {
                text,
                row_id,
                timestamp,
                images,
                steered,
                sender,
                origin,
            } => {
                flush_tools(&mut out, &mut steps);
                let key = row_id
                    .map(|r| format!("u-{r}"))
                    .unwrap_or_else(|| format!("u-{idx}"));
                if let Some(at) = *timestamp
                    && day_bucket(at) != current_day
                {
                    current_day = day_bucket(at);
                    out.push(TranscriptBlock::Day {
                        key: format!("day-{key}"),
                        label: format_day(at),
                    });
                }
                let origin_kind = origin.as_ref().map(|o| o.r#type.as_str()).unwrap_or("");
                if origin_kind == "dive_handoff" {
                    out.push(TranscriptBlock::DiveHandoff {
                        key,
                        text: text.clone(),
                        at: *timestamp,
                    });
                    continue;
                }
                if origin_kind == "handoff" {
                    out.push(TranscriptBlock::Handoff {
                        key,
                        note: text.clone(),
                    });
                    continue;
                }
                if origin_kind == "process" || origin_kind == "agent" {
                    let clean = text.trim().trim_start_matches('[').trim_end_matches(']');
                    let mut lines = clean.lines();
                    let first_line = lines.next().unwrap_or("").to_owned();
                    let rest = lines.collect::<Vec<_>>().join("\n");
                    out.push(TranscriptBlock::System {
                        key,
                        first_line,
                        rest,
                        at: *timestamp,
                    });
                    continue;
                }
                if origin_kind == "cron" && sender.is_none() {
                    let (body, files, secrets) = split_reply_media_and_secrets(text);
                    out.push(TranscriptBlock::Assistant {
                        key,
                        row_id: *row_id,
                        text: body,
                        files,
                        secrets,
                        at: *timestamp,
                        reasoning: None,
                        label: origin
                            .as_ref()
                            .and_then(|o| o.id.clone())
                            .or_else(|| Some("cron".to_owned())),
                        sender_title: None,
                    });
                    continue;
                }
                if let Some(sender) = sender {
                    let (body, files, secrets) = split_reply_media_and_secrets(text);
                    out.push(TranscriptBlock::Assistant {
                        key,
                        row_id: *row_id,
                        text: body,
                        files,
                        secrets,
                        at: *timestamp,
                        reasoning: None,
                        label: None,
                        sender_title: Some(sender.title.clone()),
                    });
                    continue;
                }
                let (clean_text, parsed_images) = split_user_media(text);
                let mut all_images = images.clone().unwrap_or_default();
                for img in parsed_images {
                    if !all_images.contains(&img) {
                        all_images.push(img);
                    }
                }
                out.push(TranscriptBlock::User {
                    key,
                    row_id: *row_id,
                    text: clean_text,
                    at: *timestamp,
                    images: all_images,
                    steered: steered.unwrap_or(false),
                });
            }
        }
    }
    push_notes(&mut out, &mut steps, messages.len(), messages.len());
    flush_tools(&mut out, &mut steps);
    out
}

/// First rendered content block key that survives prepending older messages (skips `Day` dividers,
/// which can move upward when an earlier message from the same day lands above them).
pub fn first_anchor_block_key(messages: &[HistoryMessage], notes: &[CommandNote]) -> Option<String> {
    build_transcript_blocks(messages, notes)
        .into_iter()
        .find_map(|block| match block {
            TranscriptBlock::Day { .. } => None,
            TranscriptBlock::User { key, .. }
            | TranscriptBlock::Assistant { key, .. }
            | TranscriptBlock::Tools { key, .. }
            | TranscriptBlock::System { key, .. }
            | TranscriptBlock::DiveHandoff { key, .. }
            | TranscriptBlock::Handoff { key, .. }
            | TranscriptBlock::Note { key, .. } => Some(key),
        })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LiveTailItem {
    Tools {
        start_idx: usize,
        steps: Vec<ToolStep>,
    },
    Message {
        id: String,
        text: String,
        streaming: bool,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LiveTail {
    pub items: Vec<LiveTailItem>,
    pub show_working: bool,
    pub handoff_running: bool,
}

impl LiveTail {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty() && !self.show_working
    }
}

/// Filters already-persisted tool calls and assistant replies out of a running turn's live tail
/// and interleaves live messages, including mid-turn user steering, with tool steps.
pub fn build_live_tail(messages: &[HistoryMessage], live: &Live, running: bool) -> LiveTail {
    let saved_tools: HashSet<&str> = messages
        .iter()
        .filter_map(|m| match m {
            HistoryMessage::Tool {
                tool_call_id: Some(id),
                ..
            } if !id.is_empty() => Some(id.as_str()),
            _ => None,
        })
        .collect();

    let turn_start = messages
        .iter()
        .rposition(|m| {
            matches!(m, HistoryMessage::User { steered, origin, .. }
                if !steered.unwrap_or(false) && !origin.as_ref().is_some_and(|o| o.r#type == "dive_handoff"))
        })
        .map(|idx| idx + 1)
        .unwrap_or(0);
    let saved_messages: HashSet<&str> = messages[turn_start..]
        .iter()
        .filter_map(|m| match m {
            HistoryMessage::Assistant { text, .. } => {
                let trimmed = text.trim();
                (!trimmed.is_empty()).then_some(trimmed)
            }
            _ => None,
        })
        .collect();

    let pending: Vec<&LiveMessage> = live
        .messages
        .iter()
        .filter(|m| {
            let trimmed = m.text.trim();
            !trimmed.is_empty() && !saved_messages.contains(trimmed)
        })
        .collect();

    let tools = &live.tools;
    let steps_between = |from: usize, to: usize| -> Vec<ToolStep> {
        tools[from..to]
            .iter()
            .enumerate()
            .filter(|(_, t)| t.id.is_empty() || !saved_tools.contains(t.id.as_str()))
            .map(|(offset, t)| ToolStep {
                key: if t.id.is_empty() {
                    format!("live-{}", from + offset)
                } else {
                    t.id.clone()
                },
                name: if t.name.is_empty() {
                    "tool".to_owned()
                } else {
                    t.name.clone()
                },
                context: one_line(Some(&t.context)),
                state: t.state.as_str().to_owned(),
            })
            .collect()
    };

    let mut shown_tools = 0usize;
    let mut items = Vec::new();
    for (idx, msg) in pending.iter().enumerate() {
        let up_to = shown_tools.max((msg.after.unwrap_or(0) as usize).min(tools.len()));
        let steps = steps_between(shown_tools, up_to);
        if !steps.is_empty() {
            items.push(LiveTailItem::Tools {
                start_idx: shown_tools,
                steps,
            });
        }
        shown_tools = up_to;
        items.push(LiveTailItem::Message {
            id: msg.id.clone(),
            text: msg.text.clone(),
            streaming: running && idx + 1 == pending.len() && shown_tools == tools.len(),
        });
    }

    let rest = steps_between(shown_tools, tools.len());
    if !rest.is_empty() {
        items.push(LiveTailItem::Tools {
            start_idx: shown_tools,
            steps: rest,
        });
    }

    let show_working = running && (pending.is_empty() || shown_tools < tools.len());
    let handoff_running = tools
        .iter()
        .any(|t| t.id == "handoff" && t.state == ToolState::Running);
    LiveTail {
        items,
        show_working,
        handoff_running,
    }
}

pub enum SidebarEntry<'a> {
    Chat(&'a SessionRow),
    Group(ChatGroup, Vec<&'a SessionRow>),
}

pub struct SidebarBuckets<'a> {
    pub inbox: Option<&'a SessionRow>,
    pub sections: Vec<(&'static str, Vec<SidebarEntry<'a>>)>,
}

/// Pinned chats appear individually at the top. Each group takes the age bucket
/// of its first unpinned chat in the supplied order.
pub fn partition_sidebar_buckets<'a>(sessions: &'a [SessionRow]) -> SidebarBuckets<'a> {
    let inbox = sessions.iter().find(|s| s.is_notifications());
    let mut sections: Vec<(&'static str, Vec<SidebarEntry<'a>>)> = Vec::new();

    let pinned: Vec<_> = sessions
        .iter()
        .filter(|r| !r.is_notifications() && r.is_pinned())
        .map(SidebarEntry::Chat)
        .collect();
    if !pinned.is_empty() {
        sections.push(("pinned", pinned));
    }

    let mut group_pos: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for row in sessions
        .iter()
        .filter(|r| !r.is_notifications() && !r.is_pinned())
    {
        if let Some(ref grp) = row.group
            && let Some(&(sec_idx, entry_idx)) = group_pos.get(&grp.id)
        {
            if let SidebarEntry::Group(_, ref mut rows) = sections[sec_idx].1[entry_idx] {
                rows.push(row);
            }
            continue;
        }
        let label = format_age_bucket(row.started_at);
        let sec_idx = match sections.iter().position(|(l, _)| *l == label) {
            Some(i) => i,
            None => {
                sections.push((label, Vec::new()));
                sections.len() - 1
            }
        };
        if let Some(ref grp) = row.group {
            let entry_idx = sections[sec_idx].1.len();
            sections[sec_idx]
                .1
                .push(SidebarEntry::Group(grp.clone(), vec![row]));
            group_pos.insert(grp.id.clone(), (sec_idx, entry_idx));
        } else {
            sections[sec_idx].1.push(SidebarEntry::Chat(row));
        }
    }

    SidebarBuckets { inbox, sections }
}

pub fn source_display_name(source: &str) -> &str {
    match source {
        "slack" => "Slack",
        "discord" => "Discord",
        "cron" => "Cron",
        "cli" => "CLI",
        "telegram" => "Telegram",
        other => other,
    }
}

/// Computes the target session to open on click and the trailing child count for a collapsed
/// sidebar group row.
pub fn group_target_and_child_count<'a>(
    group: &'a ChatGroup,
    rows: &[&SessionRow],
) -> (Option<&'a str>, usize) {
    let lead_id = group.lead_session.as_deref().filter(|id| !id.is_empty());
    let child_count = match lead_id {
        Some(lead) => rows.iter().filter(|r| r.id != lead).count(),
        None => rows.len(),
    };
    (lead_id, child_count)
}

/// Partitions a group's peer threads (everything except `session`) into active and archived/background,
/// plus the count of idle/done non-lead unpinned threads eligible for "Archive idle".
pub fn collect_peer_threads<'a>(
    data: &'a GroupOverviewData,
    session: &str,
) -> (Vec<&'a GroupThread>, Vec<&'a GroupThread>, usize) {
    let mut ordered = Vec::new();
    if let Some(ref lead) = data.lead
        && lead.id != session
    {
        ordered.push(lead);
    }
    for child in &data.children {
        if child.id != session {
            ordered.push(child);
        }
    }
    let mut active = Vec::new();
    let mut archived = Vec::new();
    for t in ordered {
        if t.archived || t.background {
            archived.push(t);
        } else {
            active.push(t);
        }
    }
    let archivable = active
        .iter()
        .filter(|t| {
            !t.is_lead
                && !t.pinned
                && matches!(t.status, GroupStatus::Idle | GroupStatus::Done)
        })
        .count();
    (active, archived, archivable)
}

pub fn summarize_group_active_hint(active: &[&GroupThread], archived_count: usize) -> String {
    if active.is_empty() {
        return if archived_count > 0 {
            format!("{archived_count} archived")
        } else {
            String::new()
        };
    }
    let needs_you = active.iter().filter(|t| t.status == GroupStatus::NeedsYou).count();
    let working = active.iter().filter(|t| t.status == GroupStatus::Working).count();
    let waiting = active.iter().filter(|t| t.status == GroupStatus::Waiting).count();
    if needs_you > 0 && working > 0 {
        format!("{needs_you} needs you · {working} working")
    } else if needs_you > 0 {
        format!("{needs_you} needs you")
    } else if working > 0 {
        format!("{working} working")
    } else if waiting > 0 {
        format!("{waiting} waiting")
    } else {
        String::new()
    }
}

pub fn format_group_span(seconds: f64) -> String {
    let s = seconds.max(0.0).floor() as u64;
    if s < 60 {
        "now".to_owned()
    } else if s < 3600 {
        format!("{}m", s / 60)
    } else if s < 86_400 {
        format!("{}h", s / 3600)
    } else {
        format!("{}d", s / 86_400)
    }
}

pub fn group_status_label(status: GroupStatus) -> &'static str {
    match status {
        GroupStatus::NeedsYou => "Needs you",
        GroupStatus::Working => "Working",
        GroupStatus::Waiting => "Waiting",
        GroupStatus::Done => "Done",
        GroupStatus::Idle => "Idle",
    }
}

/// Keeps the tail window of a mini-thread (up to 30 non-tool messages and 96 total rows).
pub fn latest_mini_messages(messages: Vec<HistoryMessage>) -> Vec<HistoryMessage> {
    let mut start = messages.len();
    let mut spoken = 0usize;
    while start > 0 && spoken < 30 && messages.len() - start < 96 {
        start -= 1;
        if !matches!(messages[start], HistoryMessage::Tool { .. }) {
            spoken += 1;
        }
    }
    if start > 0 {
        messages[start..].to_vec()
    } else {
        messages
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(memory: f64, cpu: Option<f64>) -> MachineLoad {
        MachineLoad {
            memory: nako_client_contracts::MemoryLoad {
                used: 0.0,
                total: 0.0,
                percent: memory,
            },
            cpu: nako_client_contracts::CpuLoad { percent: cpu },
            warn_at: 75.0,
        }
    }

    #[test]
    fn cache_warns_only_below_95_percent_with_provider_names() {
        let raw = r#"{"provider":"beta","model":"b1","speed":"","efforts":[],"speeds":[],"contextWindow":200000,"cacheRates6h":[{"provider":"alpha","rate":0.97},{"provider":"beta","rate":0.92},{"provider":"gamma","rate":0.5}],"providers":[{"provider":"beta","label":"Beta Cloud","models":["b1"],"catalog":[{"id":"b1","name":"B1","contextWindow":200000,"efforts":[],"speeds":[]}]}]}"#;
        let warnings = cache_warnings(serde_json::from_str::<DefaultModel>(raw).unwrap());
        let shown: Vec<(&str, f64)> = warnings.iter().map(|w| (w.label.as_str(), w.rate)).collect();
        assert_eq!(shown, vec![("gamma", 0.5), ("Beta Cloud", 0.92)]);
    }

    #[test]
    fn footer_alert_picks_machine_load_before_cache_and_goes_red_at_90() {
        let cache = vec![CacheRate {
            rate: 0.9,
            label: "Beta".into(),
        }];
        assert_eq!(load_alert(Some(&load(20.0, Some(10.0))), &[]), None);
        assert_eq!(
            load_alert(Some(&load(20.0, Some(10.0))), &cache),
            Some(LoadAlert { kind: LoadAlertKind::Cache, critical: false })
        );
        assert_eq!(
            load_alert(Some(&load(80.0, Some(10.0))), &cache),
            Some(LoadAlert { kind: LoadAlertKind::Memory, critical: false })
        );
        assert_eq!(
            load_alert(Some(&load(80.0, Some(93.0))), &cache),
            Some(LoadAlert { kind: LoadAlertKind::Cpu, critical: true })
        );
        assert_eq!(load_alert(None, &[]), None);
    }

    #[test]
    fn splits_media_secrets_and_signoff_out_of_replies() {
        let raw = "here is the chart\n\nMEDIA:/tmp/chart.png\nSECRET:STRIPE_KEY\n\n<signoff>checked the chart</signoff>";
        let (body, files, secrets) = split_reply_media_and_secrets(raw);
        assert_eq!(body, "here is the chart");
        assert_eq!(files, vec!["/tmp/chart.png"]);
        assert_eq!(secrets, vec!["STRIPE_KEY"]);
    }

    #[test]
    fn groups_consecutive_tool_calls() {
        let msgs = vec![
            HistoryMessage::User {
                text: "check tests".into(),
                row_id: Some(1),
                timestamp: Some(1_700_000_000.0),
                images: None,
                steered: None,
                sender: None,
                origin: None,
            },
            HistoryMessage::Tool {
                name: "run_command".into(),
                context: Some("cargo test".into()),
                tool_call_id: Some("t1".into()),
                row_id: Some(2),
            },
            HistoryMessage::Tool {
                name: "read_file".into(),
                context: Some("src/main.rs".into()),
                tool_call_id: Some("t2".into()),
                row_id: Some(3),
            },
            HistoryMessage::Assistant {
                text: "all green".into(),
                timestamp: Some(1_700_000_010.0),
                reasoning: Some("checked output".into()),
                post: None,
                ended: None,
                label: None,
                row_id: Some(4),
            },
        ];

        let blocks = build_transcript_blocks(&msgs, &[]);
        assert_eq!(blocks.len(), 4);
        assert!(matches!(blocks[0], TranscriptBlock::Day { .. }));
        assert!(matches!(blocks[1], TranscriptBlock::User { .. }));
        match &blocks[2] {
            TranscriptBlock::Tools { steps, .. } => assert_eq!(steps.len(), 2),
            other => panic!("expected tools block, got {other:?}"),
        }
        assert!(matches!(blocks[3], TranscriptBlock::Assistant { .. }));
    }

    #[test]
    fn deduplicates_saved_live_tools_and_messages_across_steered_turns() {
        let msgs = vec![
            HistoryMessage::User {
                text: "check wms".into(),
                row_id: Some(1),
                timestamp: Some(1_700_000_000.0),
                images: None,
                steered: None,
                sender: None,
                origin: None,
            },
            HistoryMessage::Tool {
                name: "agy_execute".into(),
                context: Some("git show 5c891e776".into()),
                tool_call_id: Some("tc-show".into()),
                row_id: Some(2),
            },
            HistoryMessage::Assistant {
                text: "yes, that makes total sense".into(),
                timestamp: Some(1_700_000_010.0),
                reasoning: None,
                post: None,
                ended: None,
                label: None,
                row_id: Some(3),
            },
            HistoryMessage::User {
                text: "add bestEffort".into(),
                row_id: Some(4),
                timestamp: Some(1_700_000_020.0),
                images: None,
                steered: Some(true),
                sender: None,
                origin: None,
            },
            HistoryMessage::Tool {
                name: "agy_execute".into(),
                context: Some("grep bestEffort".into()),
                tool_call_id: Some("tc-1".into()),
                row_id: Some(5),
            },
            HistoryMessage::User {
                text: "yes please, can we do that?".into(),
                row_id: Some(6),
                timestamp: Some(1_700_000_030.0),
                images: None,
                steered: Some(true),
                sender: None,
                origin: None,
            },
        ];

        let live = Live {
            tools: vec![
                LiveTool {
                    id: "tc-show".into(),
                    name: "agy_execute".into(),
                    context: "git show 5c891e776".into(),
                    state: ToolState::Done,
                },
                LiveTool {
                    id: "tc-1".into(),
                    name: "agy_execute".into(),
                    context: "grep bestEffort".into(),
                    state: ToolState::Done,
                },
                LiveTool {
                    id: "tc-new".into(),
                    name: "agy_read".into(),
                    context: "logging.ts\nline 2".into(),
                    state: ToolState::Running,
                },
            ],
            messages: vec![
                LiveMessage {
                    id: "lm-saved".into(),
                    text: "yes, that makes total sense".into(),
                    after: Some(1),
                },
                LiveMessage {
                    id: "lm-new".into(),
                    text: "checking logging next".into(),
                    after: Some(3),
                },
            ],
        };

        let tail = build_live_tail(&msgs, &live, true);
        assert_eq!(tail.items.len(), 2);
        match &tail.items[0] {
            LiveTailItem::Tools { start_idx, steps } => {
                assert_eq!(*start_idx, 0);
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0].key, "tc-new");
                assert_eq!(steps[0].context, "logging.ts");
            }
            other => panic!("expected tools item, got {other:?}"),
        }
        assert_eq!(
            tail.items[1],
            LiveTailItem::Message {
                id: "lm-new".into(),
                text: "checking logging next".into(),
                streaming: true,
            }
        );
        assert!(!tail.show_working);
    }
}
