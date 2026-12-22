#![forbid(unsafe_code)]

use nako_client_backend_types::file_api_url;
use nako_client_config::{DEFAULT_ORIGIN, ThemePref};
use nako_client_contracts as contracts;
use nako_client_contracts::{ApprovalParams, ChatStatus, GroupStatus, ProviderKind, ToolState};
use nako_client_links::{ActiveRoute, SettingsPage};
use nako_client_model::{
    AgentBuild, AgentErrorRow, ChatGroup, CommandItem, DesktopInfo, DesktopState, DictationModel,
    DictationState, DictationStatus, DocContentResponse, DocsListResponse, GatewayLogRow,
    GroupCounts, GroupOverviewData, GroupThread, HistoryMessage, Live, LiveMessage, LiveTool,
    McpList, Me, ModelChoice, ModelPicks, ModelPreset, ModelPresetPick, ModelProvider, ModuleField,
    ModuleFieldKind, ModuleInfo, ModuleValue, OpenSession, Passkey, PortalRequest, ProviderAccount,
    ProviderInfo, SecretInfo, SessionRow, TurnStep, TurnTimeline, TurnTimingRow, UsageAccount,
    UsageCredits, UsageData, UsageProvider, UsageResetOption, UsageResets, UsageWindow,
    VoiceProviderInfo, VoiceSettings,
};
use nako_client_state::{
    ActiveModal, AppState, DictationPhase, DictationUiState, LightboxItem, MiniThreadCache,
    NAKO_AVATAR_PNG, Screen,
};
use rune::TextEdit;
use std::collections::HashMap;
use std::sync::Arc;

pub fn load_demo_chat(s: &mut AppState, streaming: bool, light: bool) {
        s.demo_mode = true;
        s.sidebar_open = true;
        s.config.origin = Some(DEFAULT_ORIGIN.to_owned());
        s.config.theme = if light {
            ThemePref::Light
        } else {
            ThemePref::Dark
        };
        s.kit_theme = nako_rune_ui::theme::nako_theme(s.config.theme);
        s.screen = Screen::Main;
        s.connected = true;
        s.linked = true;
        s.sessions_loaded = true;
        s.me = Some(Me {
            signed_in: true,
            has_passkeys: true,
            connected: true,
            origin: Some(DEFAULT_ORIGIN.to_owned()),
            name: Some("Alex".into()),
            environments: Some(true),
            machine_load: Some(true),
            account_id: Some("default".into()),
            role: Some(contracts::PortalRole::Owner),
            attachments: None,
        });
        s.settings.name_input = TextEdit::new("Alex");
        s.agent = Some(AgentBuild {
            version: "0.4.12".into(),
            build: "0.4.12+345d3b3".into(),
            queued: None,
            retiring: None,
        });
        let now = chrono::Utc::now().timestamp() as f64;
        let grp = ChatGroup {
            id: "grp-rune".into(),
            name: "Rune Desktop".into(),
            color: "purple".into(),
            goal: Some("Native GPU desktop canary".into()),
            lead_session: Some("ses-rune-1".into()),
        };
        s.groups = vec![grp.clone()];
        s.group_overviews.insert(
            grp.id.clone(),
            GroupOverviewData {
                group: grp.clone(),
                lead_session: grp.lead_session.clone(),
                lead: Some(GroupThread {
                    id: "ses-rune-1".into(),
                    title: "Rune desktop canary port".into(),
                    status: if streaming {
                        GroupStatus::Working
                    } else {
                        GroupStatus::Idle
                    },
                    task_state: None,
                    reason: String::new(),
                    activity: "polishing native group dock".into(),
                    summary: String::new(),
                    last_active: now - 120.0,
                    started_at: now - 120.0,
                    message_count: 0,
                    pinned: false,
                    archived: false,
                    background: false,
                    is_lead: true,
                    prs: Vec::new(),
                    previews: Vec::new(),
                    branch: None,
                    links: Vec::new(),
                    parent: None,
                }),
                children: vec![GroupThread {
                    id: "ses-rune-2".into(),
                    title: "Verify tray & notifications".into(),
                    status: GroupStatus::NeedsYou,
                    task_state: None,
                    reason: String::new(),
                    activity: String::new(),
                    summary: "waiting for passkey check on windows".into(),
                    last_active: now - 900.0,
                    started_at: now - 900.0,
                    message_count: 0,
                    pinned: false,
                    archived: false,
                    background: false,
                    is_lead: false,
                    prs: Vec::new(),
                    previews: Vec::new(),
                    branch: None,
                    links: Vec::new(),
                    parent: None,
                }],
                now,
                read_only: false,
                counts: GroupCounts {
                    total: 2,
                    active: 2,
                    needs_you: 1,
                    ..Default::default()
                },
                child_counts: GroupCounts {
                    total: 1,
                    active: 1,
                    needs_you: 1,
                    ..Default::default()
                },
                threads: Vec::new(),
            },
        );
        s.mini_threads.insert(
            "ses-rune-2".into(),
            MiniThreadCache {
                messages: vec![
                    HistoryMessage::User {
                        text: "can you check tray notifications on windows?".into(),
                        row_id: Some(1),
                        timestamp: Some(now - 900.0),
                        images: None,
                        steered: None,
                        sender: None,
                        origin: None,
                    },
                    HistoryMessage::Assistant {
                        text: "ready for your check on windows toast notifications.".into(),
                        row_id: Some(2),
                        timestamp: Some(now - 880.0),
                        reasoning: None,
                        post: None,
                        ended: None,
                        label: None,
                    },
                ],
                refresh_from: Some(2),
                running: false,
                live: None,
                loaded: true,
                error: None,
            },
        );
        s.sessions = vec![
            SessionRow {
                id: "ses-inbox".into(),
                title: "Notifications".into(),
                started_at: now - 300.0,
                notifications: true,
                unread: true,
                ..Default::default()
            },
            SessionRow {
                id: "ses-pin-1".into(),
                title: "Daily ops & deploys".into(),
                started_at: now - 3600.0,
                pinned: true,
                finished: true,
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-1".into(),
                title: "Rune desktop canary port".into(),
                started_at: now - 120.0,
                status: if streaming {
                    Some(ChatStatus::Working)
                } else {
                    None
                },
                group: Some(grp.clone()),
                ..Default::default()
            },
            SessionRow {
                id: "ses-rune-2".into(),
                title: "Verify tray & notifications".into(),
                started_at: now - 900.0,
                status: Some(ChatStatus::NeedsYou),
                group: Some(grp),
                ..Default::default()
            },
            SessionRow {
                id: "ses-3".into(),
                title: "Fix WMS kit swap reconciliation".into(),
                started_at: now - 90_000.0,
                temporary: Some(true),
                ..Default::default()
            },
            SessionRow {
                id: "ses-4".into(),
                title: "ERP Q4 margin tie-out".into(),
                started_at: now - 260_000.0,
                finished: true,
                ..Default::default()
            },
        ];
        s.default_model = Some(ModelChoice {
            provider: "anthropic".into(),
            model: "claude-opus-4-6".into(),
            preset_id: Some("preset-coding".into()),
            effort: Some("high".into()),
            speed: Some("fast".into()),
            providers: Some(vec![
                ModelProvider {
                    provider: "anthropic".into(),
                    label: "Anthropic".into(),
                    models: vec!["claude-opus-4-6".into(), "claude-sonnet-4-6".into()],
                    ..Default::default()
                },
                ModelProvider {
                    provider: "google".into(),
                    label: "Google".into(),
                    models: vec!["gemini-4-neon".into(), "gemini-3-flash".into()],
                    ..Default::default()
                },
            ]),
            ..Default::default()
        });
        s.model_picks = ModelPicks {
            presets: vec![
                ModelPreset {
                    id: "preset-coding".into(),
                    name: "Daily coding".into(),
                    icon: "*".into(),
                    instructions: None,
                    pick: ModelPresetPick {
                        provider: "anthropic".into(),
                        model: "claude-opus-4-6".into(),
                        effort: "high".into(),
                        speed: "fast".into(),
                    },
                },
                ModelPreset {
                    id: "preset-quick".into(),
                    name: "Quick replies".into(),
                    icon: String::new(),
                    instructions: None,
                    pick: ModelPresetPick {
                        provider: "google".into(),
                        model: "gemini-4-neon".into(),
                        effort: String::new(),
                        speed: "fast".into(),
                    },
                },
            ],
            favorites: Vec::new(),
        };
        s.commands = vec![
            CommandItem {
                name: "compact".into(),
                description: "Summarize older turns to free context".into(),
                skill: false,
            },
            CommandItem {
                name: "model".into(),
                description: "Inspect or switch the session model".into(),
                skill: false,
            },
            CommandItem {
                name: "writing-software".into(),
                description: "Five steps, small diffs".into(),
                skill: true,
            },
        ];
        s.settings.voice = Some(VoiceSettings {
            active: Some("voice-demo".into()),
            speed: 1.0,
            kinds: vec![],
            providers: vec![VoiceProviderInfo {
                id: "voice-demo".into(),
                kind: "elevenlabs".into(),
                secret: "ELEVENLABS_API_KEY".into(),
                model: "eleven_flash_v2_5".into(),
                voice: "demo-voice".into(),
                voice_name: "Aria".into(),
                has_key: Some(true),
            }],
        });
        s.settings.passkeys = vec![Passkey {
            id: "pk-1".into(),
            label: "Windows Desktop".into(),
            created_at: 1730000000.0,
            last_used_at: Some(1730000000.0),
            current: true,
        }];
        s.settings.passkeys_loaded = true;
        s.settings.secrets = Some(vec![
            SecretInfo {
                name: "GITHUB_TOKEN".into(),
                note: "read-only token for release lookups".into(),
                origin: "you".into(),
                created_at: now - 86400.0,
                updated_at: now - 86400.0,
            },
            SecretInfo {
                name: "OPENAI_API_KEY".into(),
                note: "fallback key for tools".into(),
                origin: "you".into(),
                created_at: now - 172_800.0,
                updated_at: now - 172_800.0,
            },
        ]);
        s.settings.providers = Some(vec![
            ProviderInfo {
                slug: "claude-subscription-directsdk-experimental".into(),
                label: "Claude Subscription".into(),
                kind: ProviderKind::Cli,
                connected: true,
                description: Some("Claude Pro / Max account".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "claude-1".into(),
                    label: "Primary".into(),
                    email: "alex@example.com".into(),
                    plan: "Max".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "openai-codex".into(),
                label: "ChatGPT or Codex Subscription".into(),
                kind: ProviderKind::Signin,
                connected: true,
                description: Some("GPT-5 and Codex account".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "openai-1".into(),
                    label: "Work".into(),
                    email: "alex@work.example".into(),
                    plan: "Pro".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "antigravity".into(),
                label: "Google Antigravity".into(),
                kind: ProviderKind::Signin,
                connected: true,
                description: Some("Gemini 4 Neon and Flash".into()),
                command: None,
                source: None,
                env_var: None,
                env_vars: None,
                signup_url: None,
                login: None,
                accounts: Some(vec![ProviderAccount {
                    id: "agy-1".into(),
                    label: "Personal".into(),
                    email: "alex@personal.example".into(),
                    plan: "Ultra".into(),
                    signed_in: true,
                    removable: Some(true),
                }]),
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "openrouter".into(),
                label: "OpenRouter".into(),
                kind: ProviderKind::Key,
                connected: true,
                description: Some("Unified API key for open models".into()),
                command: None,
                source: Some("vault".into()),
                env_var: Some("OPENROUTER_API_KEY".into()),
                env_vars: None,
                signup_url: Some("https://openrouter.ai/keys".into()),
                login: None,
                accounts: None,
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
            ProviderInfo {
                slug: "elevenlabs".into(),
                label: "ElevenLabs".into(),
                kind: ProviderKind::Key,
                connected: false,
                description: Some("Voice synthesis API key".into()),
                command: None,
                source: None,
                env_var: Some("ELEVENLABS_API_KEY".into()),
                env_vars: None,
                signup_url: Some("https://elevenlabs.io".into()),
                login: None,
                accounts: None,
                base_url: None,
                models: None,
                icon: None,
                has_key: None,
            },
        ]);
        let reset_5h = (chrono::Utc::now() + chrono::Duration::hours(3)).to_rfc3339();
        let reset_wk = (chrono::Utc::now() + chrono::Duration::days(4)).to_rfc3339();
        s.settings.usage = Some(UsageData {
            providers: vec![
                UsageProvider {
                    provider: "claude-subscription-directsdk-experimental".into(),
                    label: "Claude".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@example.com".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 28.0,
                                resets_at: Some(reset_5h.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 46.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 71.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: Some("Fable".into()),
                            },
                        ],
                        credits: None,
                        resets: Some(UsageResets {
                            available: 2,
                            usable: true,
                            account: "demo@example.com".into(),
                            options: Some(vec![UsageResetOption {
                                id: "weekly".into(),
                                label: "Weekly reset".into(),
                                available: 2,
                                usable: true,
                                expires_at: None,
                            }]),
                        }),
                    }],
                },
                UsageProvider {
                    provider: "openai-codex".into(),
                    label: "ChatGPT / Codex".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@work.example".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 14.0,
                                resets_at: Some(reset_5h.clone()),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 22.0,
                                resets_at: Some(reset_wk.clone()),
                                scope: None,
                            },
                        ],
                        credits: Some(UsageCredits {
                            balance: 12345.67,
                            in_use: false,
                        }),
                        resets: None,
                    }],
                },
                UsageProvider {
                    provider: "antigravity".into(),
                    label: "Google Antigravity".into(),
                    accounts: vec![UsageAccount {
                        label: "alex@personal.example".into(),
                        note: None,
                        windows: vec![
                            UsageWindow {
                                label: "Current session".into(),
                                used_percent: 19.0,
                                resets_at: Some(reset_5h),
                                scope: None,
                            },
                            UsageWindow {
                                label: "Current week".into(),
                                used_percent: 35.0,
                                resets_at: Some(reset_wk),
                                scope: None,
                            },
                        ],
                        credits: None,
                        resets: None,
                    }],
                },
            ],
        });
        s.settings.log_rows = vec![
            GatewayLogRow {
                key: "log-1".into(),
                platform: "slack".into(),
                channel: "C01DEMO".into(),
                channel_name: Some("#demo-project".into()),
                message_id: "1700001000.001".into(),
                user_name: Some("jules".into()),
                nako: false,
                text: "can nako check why demo#42 failed ci?".into(),
                at: now - 420.0,
                outcome: Some("Replied".into()),
                session: Some("ses-3".into()),
                ..Default::default()
            },
            GatewayLogRow {
                key: "log-2".into(),
                platform: "discord".into(),
                channel: "D01DM".into(),
                channel_name: Some("DM · robin".into()),
                message_id: "1700000500.002".into(),
                user_name: Some("robin".into()),
                nako: false,
                text: "desktop rune canary looks way cleaner".into(),
                at: now - 1100.0,
                outcome: Some("Ignored".into()),
                session: Some("ses-rune-1".into()),
                ..Default::default()
            },
            GatewayLogRow {
                key: "log-3".into(),
                platform: "portal".into(),
                channel: "portal".into(),
                channel_name: Some("Portal".into()),
                message_id: "1699999900.003".into(),
                user_name: Some("Alex".into()),
                nako: false,
                text: "port the nako desktop ui onto rune".into(),
                at: now - 1800.0,
                outcome: None,
                session: Some("ses-rune-1".into()),
                ..Default::default()
            },
        ];
        s.settings.log_sources = vec![
            contracts::GatewayLogSource { id: "slack".into(), label: "Slack".into() },
            contracts::GatewayLogSource { id: "discord".into(), label: "Discord".into() },
        ];
        let messages = || s.settings.log_rows.iter().filter(|r| r.platform != "portal");
        s.settings.context.set_filters(contracts::GatewayFilters {
            channels: messages().map(|r| contracts::GatewayChannel {
                platform: r.platform.clone(), channel: r.channel.clone(), name: r.channel_name.clone(),
            }).collect(),
            people: messages().map(|r| contracts::GatewayPerson {
                platform: r.platform.clone(), user: r.user_name.clone().unwrap_or_default(), name: r.user_name.clone(),
            }).collect(),
            bots: vec![],
        });
        s.settings.timings = vec![TurnTimingRow {
            id: 42,
            session: "ses-rune-1".into(),
            title: Some("Rune desktop canary port".into()),
            source: "portal".into(),
            at: now - 90.0,
            ms: 4820.0,
            model: Some("claude-opus-4-6".into()),
            rounds: 3,
            outcome: "ok".into(),
            phases: HashMap::new(),
        }];
        s.settings.timeline = Some(TurnTimeline {
            id: 42,
            session: "ses-rune-1".into(),
            title: Some("Rune desktop canary port".into()),
            at: now - 90.0,
            ms: 4820.0,
            model: Some("claude-opus-4-6".into()),
            rounds: 3,
            outcome: "ok".into(),
            error: None,
            steps: vec![
                TurnStep {
                    round: 1,
                    phase: "model".into(),
                    start: 0.0,
                    ms: 1420.0,
                    tool: None,
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
                TurnStep {
                    round: 1,
                    phase: "tool".into(),
                    start: 1420.0,
                    ms: 1980.0,
                    tool: Some("run_command".into()),
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
                TurnStep {
                    round: 2,
                    phase: "model".into(),
                    start: 3400.0,
                    ms: 1420.0,
                    tool: None,
                    waiting_on: None,
                    failed: Some(false),
                    error: None,
                },
            ],
        });
        s.settings.errors = vec![AgentErrorRow {
            id: 7,
            session: "ses-3".into(),
            title: Some("Fix WMS kit swap reconciliation".into()),
            source: "portal".into(),
            at: now - 3600.0,
            tool: Some("run_command".into()),
            kind: "tool_error".into(),
            detail: "exit status 1: cargo clippy failed on unused import".into(),
        }];
        s.set_desktops(vec![
            DesktopInfo {
                name: "orders".into(),
                state: DesktopState::Running,
                since: Some(now - 12.0 * 60.0),
                viewer: "https://orders.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: Some("Daily order check".into()),
                stack: None,
                preview: None,
            },
            DesktopInfo {
                name: "checkout".into(),
                state: DesktopState::Running,
                since: Some(now - 7.0 * 60.0),
                viewer: "https://checkout.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: None,
                stack: Some("shop-pr-42".into()),
                preview: None,
            },
            DesktopInfo {
                name: "build-check".into(),
                state: DesktopState::Running,
                since: Some(now - 3.0 * 60.0),
                viewer: "https://build-check.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: Some("ses-3".into()),
                task: None,
                stack: None,
                preview: None,
            },
            DesktopInfo {
                name: "reports".into(),
                state: DesktopState::Stopped,
                since: None,
                viewer: "https://reports.example.test/".into(),
                cdp: String::new(),
                owner: None,
                instance: None,
                owner_chat: None,
                task: Some("Weekly reports".into()),
                stack: None,
                preview: None,
            },
        ]);
        s.settings.environments_loaded = true;
        let demo_models = vec![
            DictationModel {
                id: "parakeet-tdt-0.6b-v2-int8".into(),
                name: "Parakeet TDT v2 (English)".into(),
                installed: true,
                verified: true,
                download_bytes: 670_000_000,
                languages: vec!["en".into()],
                supports_language_detection: false,
            },
            DictationModel {
                id: "whisper-large-v3-turbo".into(),
                name: "Whisper Large v3 Turbo".into(),
                installed: false,
                verified: false,
                download_bytes: 1_620_000_000,
                languages: vec!["en".into(), "ja".into(), "es".into()],
                supports_language_detection: true,
            },
        ];
        s.dictation = DictationUiState {
            server: Some(DictationState {
                available: true,
                enabled: true,
                model: "parakeet-tdt-0.6b-v2-int8".into(),
                language: "en".into(),
                status: DictationStatus::Ready,
                progress: None,
                error: None,
                models: Some(demo_models.clone()),
            }),
            models: demo_models,
            ..Default::default()
        };
        s.settings.modules = Some(vec![ModuleInfo {
            name: "desktops".into(),
            title: "Desktops".into(),
            enabled: true,
            error: None,
            fields: Vec::new(),
            settings: HashMap::new(),
        }, ModuleInfo {
            name: "review".into(),
            title: "Pull request reviews".into(),
            enabled: true,
            error: None,
            fields: [
                ("webhook_secret", "Webhook secret", ModuleFieldKind::Secret),
                ("preset", "Preset", ModuleFieldKind::Preset),
                ("repos", "Only these repos", ModuleFieldKind::List),
                ("mention", "Tag that asks for a review", ModuleFieldKind::Text),
                ("slack_replies", "Read Slack replies", ModuleFieldKind::Switch),
                ("max_age_days", "Stop watching after (days)", ModuleFieldKind::Number),
                ("brief", "Review brief", ModuleFieldKind::Longtext),
            ]
            .map(|(key, label, kind)| ModuleField {
                key: key.into(),
                label: label.into(),
                kind,
                setup_prompt: None,
                destinations: None,
                accounts: None,
                choices: None,
            })
            .to_vec(),
            settings: HashMap::from([
                ("webhook_secret".into(), Some(ModuleValue::Text("GITHUB_TOKEN".into()))),
                ("preset".into(), Some(ModuleValue::Text("preset-coding".into()))),
                ("repos".into(), Some(ModuleValue::List(vec!["example/app".into(), "example/site".into()]))),
                ("mention".into(), Some(ModuleValue::Text("@reviewer".into()))),
                ("slack_replies".into(), Some(ModuleValue::Flag(true))),
                ("max_age_days".into(), Some(ModuleValue::Number(60.0))),
                ("brief".into(), Some(ModuleValue::Text("Review {repo}#{number} by {author} and post one review on GitHub.".into()))),
            ]),
        }]);
        s.settings.mcp = Some(McpList {
            codex: false,
            servers: vec![nako_client_model::McpServer {
                name: "nako".into(),
                url: "http://127.0.0.1:4100/mcp".into(),
                command: String::new(),
                args: Vec::new(),
                env: Vec::new(),
                auth: nako_client_model::McpAuth::None,
                enabled: true,
                plugin: String::new(),
                status: nako_client_model::McpStatus::Connected,
                error: String::new(),
                signed_in: true,
                picked: false,
                codex: String::new(),
                installing: false,
            }],
        });
        s.route = ActiveRoute::Chat("ses-rune-1".into());
        s.last_chat_route = Some("ses-rune-1".into());
        s.current = Some(OpenSession {
            session: "ses-rune-1".into(),
            title: "Rune desktop canary port".into(),
            running: streaming,
            messages: vec![
                HistoryMessage::User {
                    text: "port the nako desktop ui onto rune so i can test it against portal.nako.bot".into(),
                    row_id: Some(1),
                    timestamp: Some(now - 120.0),
                    images: None,
                    steered: None,
                    sender: None,
                    origin: None,
                },
                HistoryMessage::Tool {
                    name: "read_file".into(),
                    context: Some("clients/core/backend.rs".into()),
                    tool_call_id: Some("tc-1".into()),
                    row_id: Some(2),
                },
                HistoryMessage::Tool {
                    name: "run_command".into(),
                    context: Some("cargo check --manifest-path clients/Cargo.toml".into()),
                    tool_call_id: Some("tc-2".into()),
                    row_id: Some(3),
                },
                HistoryMessage::Assistant {
                    text: if streaming {
                        "built the native rust client in `clients` against the existing portal apis and websocket stream.".into()
                    } else {
                        "built the native rust client in `clients` against the existing portal apis and websocket stream.\n\n| layer | web portal | rune client |\n| --- | --- | --- |\n| renderer | browser + react | native gpu (wgpu / metal / d3d12) |\n| markdown | streamdown | rune-kit streaming markdown |\n| auth | passkeys | loopback pkce |\n\n```rust\nlet kit = theme::nako_kit(dark);\nMarkdown::new(&msg.text).selectable(true).build(&kit)\n```".into()
                    },
                    timestamp: Some(now - 60.0),
                    reasoning: Some("checked portal api routes, csrf origin rules, and rune-kit streaming markdown.".into()),
                    post: None,
                    ended: None,
                    label: None,
                    row_id: Some(4),
                },
            ],
            requests: if streaming {
                vec![PortalRequest::Approval {
                    id: "req-1".into(),
                    answerable: true,
                    params: ApprovalParams {
                        description: Some("Build release binary for desktop testing".into()),
                        command: Some("cargo build --release".into()),
                        choices: vec!["once".into(), "session".into(), "deny".into()],
                    },
                }]
            } else {
                Vec::new()
            },
            ..Default::default()
        });
        if streaming {
            s.live = Live {
                tools: vec![
                    LiveTool {
                        id: "lt-1".into(),
                        name: "cargo_test".into(),
                        context: "clients".into(),
                        state: ToolState::Done,
                    },
                    LiveTool {
                        id: "lt-2".into(),
                        name: "render_snapshot".into(),
                        context: "chat-dark.png".into(),
                        state: ToolState::Running,
                    },
                ],
                messages: vec![LiveMessage {
                    id: "lm-1".into(),
                    text: "verifying live websocket streaming and headless snapshots now...".into(),
                    after: Some(2),
                }],
            };
        }
    }

pub fn load_demo_settings(s: &mut AppState, page: SettingsPage) {
        load_demo_chat(s, false, false);
        s.route = ActiveRoute::Settings(page);
        s.settings_mobile_detail = true;
    }

pub fn load_demo_dictation_recording(s: &mut AppState) {
        load_demo_chat(s, false, false);
        s.dictation.phase = DictationPhase::Recording;
        s.dictation.elapsed_secs = 14;
        s.dictation.level = 0.68;
    }

pub fn load_demo_docs(s: &mut AppState) {
        load_demo_chat(s, false, false);
        s.route = ActiveRoute::Settings(SettingsPage::Context);
        s.settings_mobile_detail = true;
        s.settings.context.open_docs();
        let doc = nako_client_model::DocSummary {
            doc_id: "doc-erp".into(),
            name: "ERP MCP Documentation".into(),
            doc_type: "doc".into(),
            folder_path: "Finance / ERP".into(),
            modified_time: "2026-12-07T18:00:00Z".into(),
            last_synced_at: "2026-12-07T20:00:00Z".into(),
            remotes: vec![],
        };
        s.docs.list = Some(DocsListResponse {
            initialized: true,
            docs: vec![doc.clone()],
            synced_at: Some("2026-12-07T20:00:00Z".into()),
            healthy: true,
            sync_error: String::new(),
        });
        s.docs.active_doc_id = Some(doc.doc_id.clone());
        s.docs.content = Some(DocContentResponse::Markdown {
            doc,
            markdown: "# ERP MCP Documentation\n\nAll ledger checks run read-only first.\n\n- Use Snowflake for historical reads\n- Keep the root guide lean".into(),
        });
    }

pub fn load_demo_lightbox(s: &mut AppState, gallery: bool) {
        load_demo_chat(s, false, false);
        let first_url = file_api_url("ses-demo-1", "demo-shot-1.png", None);
        let second_url = file_api_url("ses-demo-1", "demo-shot-2.png", None);
        let third_url = file_api_url("ses-demo-1", "demo-shot-3.png", None);
        let icon_bytes: Arc<[u8]> = Arc::from(&include_bytes!("../../../icons/icon.png")[..]);
        let avatar_bytes: Arc<[u8]> = Arc::from(NAKO_AVATAR_PNG);
        s.fetched_image_bytes
            .insert(first_url.clone(), Arc::clone(&avatar_bytes));
        s.fetched_images.insert(
            first_url.clone(),
            s.image_cache.load(Arc::clone(&avatar_bytes)),
        );
        s.fetched_image_bytes
            .insert(second_url.clone(), Arc::clone(&icon_bytes));
        s.fetched_images.insert(
            second_url.clone(),
            s.image_cache.load(Arc::clone(&icon_bytes)),
        );
        s.fetched_image_bytes
            .insert(third_url.clone(), Arc::clone(&avatar_bytes));
        s.fetched_images
            .insert(third_url.clone(), s.image_cache.load(avatar_bytes));
        let (items, index) = if gallery {
            (
                vec![
                    LightboxItem {
                        url: first_url,
                        name: "demo-shot-1.png".to_owned(),
                    },
                    LightboxItem {
                        url: second_url,
                        name: "demo-shot-2.png".to_owned(),
                    },
                    LightboxItem {
                        url: third_url,
                        name: "demo-shot-3.png".to_owned(),
                    },
                ],
                1,
            )
        } else {
            (
                vec![LightboxItem {
                    url: second_url,
                    name: "demo-shot-2.png".to_owned(),
                }],
                0,
            )
        };
        s.lightbox.reset();
        s.modal = ActiveModal::Lightbox { items, index };
    }

pub fn load_demo_connect(s: &mut AppState) {
        s.demo_mode = true;
        s.config.theme = ThemePref::Dark;
        s.kit_theme = nako_rune_ui::theme::nako_theme(ThemePref::Dark);
        s.screen = Screen::Connect;
        s.origin_input = TextEdit::new(DEFAULT_ORIGIN);
    }
