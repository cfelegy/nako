use crate::backend::{BackendCmd, BackendEvent};
use crate::contracts::{PortalRequest, SecretParams, ToolState};
use crate::state::{ActiveModal, ActivePopover, ActiveRoute, AppState, SettingsPage};
use crate::ui;
use futures_util::{SinkExt, StreamExt};
use rune::{Env, Key, KeyEvent, Mods, Runtime, TextEdit};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

fn test_state() -> AppState {
    AppState::new(Arc::new(|| {}))
}

fn new_runtime(state: AppState) -> Runtime<AppState> {
    let mut rt = Runtime::new(state, ui::view, (1180.0, 780.0), Env::new(true, 1.0));
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    rt
}

fn primary_key(ch: char) -> KeyEvent {
    let mut mods = Mods::default();
    #[cfg(target_os = "macos")]
    {
        mods.cmd = true;
    }
    #[cfg(not(target_os = "macos"))]
    {
        mods.ctrl = true;
    }
    KeyEvent {
        key: Key::Command(ch),
        mods,
    }
}

fn escape_key() -> KeyEvent {
    KeyEvent {
        key: Key::Escape,
        mods: Mods::default(),
    }
}

#[test]
fn interactive_navigation_sidebar_docs_and_all_settings_pages() {
    let mut s = test_state();
    nako_client_demo::load_demo_chat(&mut s, false, false);
    let mut rt = new_runtime(s);

    // Clicking another session switches route.
    assert!(rt.find("sb-row-ses-pin-1").is_some());
    rt.click("sb-row-ses-pin-1");
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-pin-1".into()));

    // Sidebar groups stay collapsed to a single row (no inline child rows); clicking opens the group's main chat.
    assert!(rt.find("sb-row-ses-rune-1").is_none());
    assert!(rt.find("sb-row-ses-rune-2").is_none());
    rt.click("grp-hdr-grp-rune");
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-rune-1".into()));

    // Inside a grouped chat with peer threads, the composer top-addon dock exposes child threads and mini-chat.
    assert!(rt.find("group-dock-toggle").is_some());
    rt.click("group-dock-toggle");
    assert!(rt.find("group-dock-thread-ses-rune-2").is_some());
    rt.click("group-dock-thread-ses-rune-2");
    assert!(rt.find("group-mini-back").is_some());
    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert!(rt.find("group-dock-thread-ses-rune-2").is_some());
    rt.click("group-dock-open-ses-rune-2");
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-rune-2".into()));
    assert!(rt.find("group-back-chip").is_some());
    rt.click("group-back-chip");
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-rune-1".into()));

    // Right-click group header opens native context menu; Escape closes it.
    let (gx, gy) = rt.find("grp-hdr-grp-rune").expect("group header bounds");
    rt.secondary_down(gx, gy);
    rt.secondary_up(gx, gy);
    rt.frame(1.0 / 60.0);
    assert!(matches!(
        rt.state.popover,
        ActivePopover::GroupContext { ref group_id, .. } if group_id == "grp-rune"
    ));

    // Escape closes open popovers.
    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.popover, ActivePopover::None);

    // Focus composer (or any descendant) and verify global shortcuts:
    // Ctrl/Cmd+B toggles sidebar; Ctrl/Cmd+N opens new chat; Ctrl/Cmd+, opens native settings.
    rt.click("composer-input");
    rt.key(primary_key('b'));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.sidebar_open);
    rt.click("composer-input");
    rt.key(primary_key('b'));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.sidebar_open);

    rt.click("composer-input");
    rt.key(primary_key('n'));
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, ActiveRoute::NewChat);

    rt.click("composer-input");
    rt.key(primary_key(','));
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, ActiveRoute::Settings(SettingsPage::General));

    // Walk the settings pages available in the demo.
    let all_pages = [
        SettingsPage::General,
        SettingsPage::Notifications,
        SettingsPage::Account,
        SettingsPage::Models,
        SettingsPage::Providers,
        SettingsPage::Secrets,
        SettingsPage::Mcp,
        SettingsPage::Modules,
        SettingsPage::Errors,
        SettingsPage::Performance,
        SettingsPage::Usage,
        SettingsPage::Context,
        SettingsPage::Environments,
    ];
    for page in all_pages {
        rt.click(&format!("snav-{page:?}"));
        assert_eq!(rt.state.route, ActiveRoute::Settings(page));
        assert!(rt.find("settings-view").is_some());
    }

    // Clicking a Provider row opens ProviderDetail dialog; clicking a Secret row opens SecretDetail dialog.
    rt.click("snav-Providers");
    assert!(rt.find("prov-row-claude-subscription-directsdk-experimental").is_some());
    rt.click("prov-row-claude-subscription-directsdk-experimental");
    assert!(matches!(
        rt.state.modal,
        ActiveModal::ProviderDetail { ref slug, .. } if slug == "claude-subscription-directsdk-experimental"
    ));
    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::None));

    rt.click("snav-Secrets");
    assert!(rt.find("sec-row-GITHUB_TOKEN").is_some());
    rt.click("sec-row-GITHUB_TOKEN");
    assert!(matches!(
        rt.state.modal,
        ActiveModal::SecretDetail { ref name, .. } if name == "GITHUB_TOKEN"
    ));
    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::None));

    // Docs is no longer on the main sidebar and lives inside Settings > Context.
    assert!(rt.find("sb-docs").is_none());
    rt.update(|s, _| nako_client_demo::load_demo_docs(s));
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, ActiveRoute::Settings(SettingsPage::Context));
    assert!(rt.find("settings-view").is_some());
    assert!(rt.find("context-doc-back").is_some());
    assert!(rt.find("doc-md-doc-erp").is_some());
    rt.click("context-doc-back");
    assert!(rt.find("doc-doc-erp").is_some());
    rt.click("doc-doc-erp");
    assert!(rt.find("context-doc-back").is_some());
}

#[test]
fn interactive_composer_popups_model_picker_and_secret_dock() {
    let mut s = test_state();
    nako_client_demo::load_demo_chat(&mut s, false, false);
    let mut rt = new_runtime(s);

    // 1. Model picker popover opens when trigger is clicked and selects a model.
    assert!(rt.find("model-picker-trigger").is_some());
    rt.click("model-picker-trigger");
    assert_eq!(rt.state.popover, ActivePopover::ModelPicker);
    assert!(rt.find("model-filter-input").is_some());
    assert!(rt.find("mp-preset-preset-coding").is_some());
    rt.click("mp-preset-preset-coding");
    assert_eq!(rt.state.popover, ActivePopover::None);

    // 2. Slash command popup (native PopupList) appears when typing `/comp` and inserts `/compact ` on click.
    rt.update(|s, _| s.composer = TextEdit::new("/comp"));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("composer-popup-option-0").is_some());
    rt.click("composer-popup-option-0");
    assert_eq!(rt.state.composer.text, "/compact ");

    // 3. Skill popup appears for `$writ` and Mention popup appears for `@Rune`.
    rt.update(|s, _| s.composer = TextEdit::new("run $writ"));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("composer-popup-option-0").is_some());
    rt.click("composer-popup-option-0");
    assert_eq!(rt.state.composer.text, "run $writing-software ");

    rt.update(|s, _| s.composer = TextEdit::new("check @Rune"));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("composer-popup-option-0").is_some());
    rt.click("composer-popup-option-0");
    assert_eq!(rt.state.composer_text(), "check @group:grp-rune ");

    // 4. The secret dock replaces the composer for a pending request.
    rt.update(|s, _| {
        if let Some(ref mut cur) = s.current {
            cur.requests.push(PortalRequest::Secret {
                id: "req-sec-1".into(),
                answerable: true,
                params: SecretParams {
                    name: "STRIPE_API_KEY".into(),
                    note: "Used for billing reconciliation".into(),
                    replace: false,
                },
            });
        }
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("secret-dock").is_some());
    assert!(rt.find("composer-pill").is_none());

    // Entering a secret and clicking Save clears the request and restores composer.
    rt.update(|s, _| s.secret_dock_input = TextEdit::new("sk_live_test_123"));
    rt.frame(1.0 / 60.0);
    rt.click("secret-save-btn");
    assert!(
        rt.state
            .current
            .as_ref()
            .unwrap()
            .requests
            .iter()
            .all(|r| r.id() != "req-sec-1")
    );
    assert!(rt.find("composer-pill").is_some());

    // 5. Read-only external chats show read-only banner instead of composer.
    rt.update(|s, _| {
        if let Some(ref mut cur) = s.current {
            cur.source = Some("slack".into());
        }
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("composer-readonly").is_some());
    assert!(rt.find("composer-pill").is_none());
}

#[test]
fn interactive_chat_find_and_search_dialog() {
    let mut s = test_state();
    nako_client_demo::load_demo_chat(&mut s, false, false);
    let mut rt = new_runtime(s);

    // Ctrl/Cmd+F opens in-chat find bar.
    rt.click("composer-input");
    rt.key(primary_key('f'));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.chat_find_open);
    assert!(rt.find("chat-find-bar").is_some());

    // Escape closes find bar.
    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.chat_find_open);

    // Ctrl/Cmd+K opens search dialog and filtering yields clickable hit.
    rt.click("composer-input");
    rt.key(primary_key('k'));
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::Search));
    rt.update(|s, _| {
        s.search_input = TextEdit::new("WMS");
        s.trigger_search();
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("sr-ses-3").is_some());
    rt.click("sr-ses-3");
    assert!(matches!(rt.state.modal, ActiveModal::None));
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-3".into()));
}

#[derive(Default)]
struct StubServerState {
    received_posts: Vec<(String, Value)>,
    received_cookies: Vec<String>,
    received_origins: Vec<String>,
}

async fn start_stub_portal_server() -> (String, Arc<Mutex<StubServerState>>, mpsc::UnboundedSender<Value>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stub");
    let addr = listener.local_addr().expect("local_addr");
    let origin = format!("http://127.0.0.1:{}", addr.port());
    let shared = Arc::new(Mutex::new(StubServerState::default()));
    let (ws_tx, ws_rx) = mpsc::unbounded_channel::<Value>();
    let ws_rx = Arc::new(tokio::sync::Mutex::new(Some(ws_rx)));

    let shared_srv = shared.clone();
    let origin_srv = origin.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let shared = shared_srv.clone();
            let ws_rx = ws_rx.clone();
            let origin_srv = origin_srv.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 32 * 1024];
                let n = match stream.read(&mut buf).await {
                    Ok(n) if n > 0 => n,
                    _ => return,
                };
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                let mut lines = req_str.split("\r\n");
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_owned();
                let path = parts.next().unwrap_or("/").to_owned();

                let mut headers = HashMap::new();
                for line in lines {
                    if line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                    }
                }

                // Record cookie and origin headers for CSRF/auth assertions.
                {
                    let mut st = shared.lock().unwrap();
                    if let Some(c) = headers.get("cookie") {
                        st.received_cookies.push(c.clone());
                    }
                    if let Some(o) = headers.get("origin") {
                        st.received_origins.push(o.clone());
                    }
                }

                // WebSocket connections are tested in `backend_bridge_streams_live_websocket_events`.
                if path.starts_with("/ws") {
                    return;
                }

                // Read remaining body if Content-Length exceeds first chunk.
                let body_start = req_str.find("\r\n\r\n").map(|i| i + 4).unwrap_or(n);
                let content_len: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body_bytes = buf[body_start..n].to_vec();
                while body_bytes.len() < content_len {
                    let mut more = vec![0u8; content_len - body_bytes.len()];
                    match stream.read(&mut more).await {
                        Ok(0) | Err(_) => break,
                        Ok(m) => body_bytes.extend_from_slice(&more[..m]),
                    }
                }
                let body_json: Value =
                    serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);

                if method == "POST" || method == "PATCH" || method == "PUT" || method == "DELETE" {
                    shared
                        .lock()
                        .unwrap()
                        .received_posts
                        .push((format!("{method} {path}"), body_json.clone()));
                }

                let resp_json = match (method.as_str(), path.as_str()) {
                    ("GET", "/api/me") => json!({
                        "signed_in": true,
                        "has_passkeys": true,
                        "connected": true,
                        "origin": origin_srv,
                        "name": "Alex",
                        "environments": true,
                    }),
                    ("GET", "/api/sessions") => json!([
                        {
                            "id": "ses-1",
                            "title": "Integration chat",
                            "started_at": 1730000000.0,
                            "pinned": false, "unread": false, "finished": false, "notifications": false,
                            "preview": "", "message_count": 2, "source": "portal", "group": null,
                            "status": null
                        }
                    ]),
                    ("GET", "/api/commands") => json!([
                        { "name": "compact", "description": "Compact context", "skill": false }
                    ]),
                    ("GET", "/api/model") => json!({
                        "provider": "anthropic",
                        "model": "claude-opus-4-6",
                        "effort": "high",
                        "speed": "fast",
                        "efforts": ["low", "medium", "high"],
                        "speeds": ["normal", "fast"],
                        "contextWindow": 200000,
                        "cacheRates6h": [],
                        "providers": [{
                            "provider": "anthropic",
                            "label": "Anthropic",
                            "models": ["claude-opus-4-6"],
                            "catalog": [{
                                "id": "claude-opus-4-6", "name": "Claude Opus 4.6", "contextWindow": 200000,
                                "efforts": ["low", "medium", "high"], "speeds": ["normal", "fast"]
                            }]
                        }]
                    }),
                    ("GET", "/api/models/picks") => json!({
                        "presets": [],
                        "favorites": []
                    }),
                    ("GET", "/api/groups") => json!([
                        {
                            "id": "grp-1", "name": "Alpha", "color": "blue", "goal": "", "lead_session": null, "chats": [],
                            "counts": { "total": 0, "needs_you": 0, "working": 0, "waiting": 0, "idle": 0, "done": 0 }
                        }
                    ]),
                    ("GET", p) if p.starts_with("/api/sessions/ses-1") && !p.contains("/model") && !p.contains("/processes") => json!({
                        "session": "ses-1",
                        "title": "Integration chat",
                        "messages": [
                            { "role": "user", "text": "hello stub", "row_id": 1, "timestamp": 1730000001.0 },
                            { "role": "assistant", "text": "hi from stub\nSECRET:DEMO_KEY", "row_id": 2, "timestamp": 1730000002.0 }
                        ],
                        "start": 0, "gateway": true, "last_active": null, "status": null,
                        "running": false,
                        "requests": []
                    }),
                    ("GET", "/api/sessions/ses-1/model") => json!({
                        "provider": "anthropic",
                        "model": "claude-opus-4-6"
                    }),
                    ("GET", "/api/sessions/ses-1/processes") => json!([]),
                    ("GET", "/api/secrets") => json!([
                        { "name": "DEMO_KEY", "note": "test secret", "origin": "you", "created_at": 1.0, "updated_at": 1.0 }
                    ]),
                    ("GET", "/api/secrets/DEMO_KEY") => json!({
                        "name": "DEMO_KEY",
                        "value": "super-secret-42"
                    }),
                    ("GET", "/api/docs") => json!({
                        "initialized": true,
                        "docs": [{
                            "doc_id": "d-1",
                            "name": "Runbook",
                            "doc_type": "doc",
                            "folder_path": "Ops",
                            "modified_time": "2026-12-07",
                            "last_synced_at": "2026-12-07",
                            "remotes": []
                        }],
                        "synced_at": null,
                        "healthy": true,
                        "sync_error": ""
                    }),
                    ("GET", p) if p.starts_with("/api/docs/item") => json!({
                        "kind": "markdown",
                        "doc": {
                            "doc_id": "d-1",
                            "name": "Runbook",
                            "doc_type": "doc",
                            "folder_path": "Ops",
                            "modified_time": "2026-12-07",
                            "last_synced_at": "2026-12-07",
                            "remotes": []
                        },
                        "markdown": "# Runbook\n\nAll systems go."
                    }),
                    _ => json!({ "ok": true }),
                };

                let _ = ws_rx;
                let payload = serde_json::to_vec(&resp_json).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.write_all(&payload).await;
            });
        }
    });

    (origin, shared, ws_tx)
}

#[test]
fn backend_bridge_talks_to_stub_portal_http_api() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (origin, shared, _ws_tx) = rt.block_on(start_stub_portal_server());

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<BackendEvent>();
    let bridge = crate::backend::spawn_backend(move |ev| {
        let _ = ev_tx.send(ev);
    });

    bridge.send(BackendCmd::Connect {
        origin: origin.clone(),
        cookie: Some("portal_session=stub-cookie".into()),
    });
    bridge.send(BackendCmd::LoadSession {
        id: "ses-1".into(),
        refresh: false,
        since: None,
    });
    bridge.send(BackendCmd::LoadSecrets);
    bridge.send(BackendCmd::RevealSecret {
        name: "DEMO_KEY".into(),
        copy: false,
    });
    bridge.send(BackendCmd::LoadDocsList);
    bridge.send(BackendCmd::LoadDocItem {
        id: "d-1".into(),
        tab: None,
    });
    bridge.send(BackendCmd::PinSession {
        session: "ses-1".into(),
        pinned: true,
    });

    let mut got_me = false;
    let mut got_sessions = false;
    let mut got_session = false;
    let mut got_secret_reveal = false;
    let mut got_docs = false;
    let mut got_doc_item = false;

    rt.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if got_me
                && got_sessions
                && got_session
                && got_secret_reveal
                && got_docs
                && got_doc_item
            {
                break;
            }
            if let Ok(Some(ev)) =
                tokio::time::timeout(Duration::from_millis(200), ev_rx.recv()).await
            {
                match ev {
                    BackendEvent::MeLoaded { me, .. } => {
                        assert!(me.signed_in);
                        assert_eq!(me.name.as_deref(), Some("Alex"));
                        got_me = true;
                    }
                    BackendEvent::SessionsLoaded(rows) => {
                        assert_eq!(rows.len(), 1);
                        assert_eq!(rows[0].id, "ses-1");
                        got_sessions = true;
                    }
                    BackendEvent::SessionLoaded { session, .. } => {
                        assert_eq!(session.session, "ses-1");
                        assert_eq!(session.messages.len(), 2);
                        got_session = true;
                    }
                    BackendEvent::SecretRevealed { name, value, copy } => {
                        assert_eq!(name, "DEMO_KEY");
                        assert_eq!(value, "super-secret-42");
                        assert!(!copy);
                        got_secret_reveal = true;
                    }
                    BackendEvent::DocsListLoaded(list) => {
                        assert_eq!(list.docs.len(), 1);
                        got_docs = true;
                    }
                    BackendEvent::DocContentLoaded(doc) => {
                        assert_eq!(doc.doc().doc_id, "d-1");
                        assert!(matches!(
                            doc,
                            crate::contracts::DocContentResponse::Markdown { ref markdown, .. }
                                if markdown.contains("All systems go.")
                        ));
                        got_doc_item = true;
                    }
                    _ => {}
                }
            }
        }
    });

    assert!(got_me, "expected MeLoaded");
    assert!(got_sessions, "expected SessionsLoaded");
    assert!(got_session, "expected SessionLoaded");
    assert!(got_secret_reveal, "expected SecretRevealed");
    assert!(got_docs, "expected DocsListLoaded");
    assert!(got_doc_item, "expected DocContentLoaded");

    let st = shared.lock().unwrap();
    assert!(
        st.received_cookies
            .iter()
            .any(|c| c.contains("portal_session=stub-cookie")),
        "requests should carry session cookie"
    );
    assert!(
        st.received_origins.iter().any(|o| o == &origin),
        "mutating requests should carry CSRF Origin header"
    );
    assert!(
        st.received_posts
            .iter()
            .any(|(ep, body)| ep == "POST /api/sessions/ses-1/pin" && body["pinned"] == json!(true)),
        "pin command should POST to /api/sessions/ses-1/pin"
    );
}

#[test]
fn image_fetch_never_sends_the_session_cookie_to_another_host() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (origin, _shared, _ws_tx) = rt.block_on(start_stub_portal_server());
    let (other_port, other_requests) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_srv = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8 * 1024];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                seen_srv
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        (port, seen)
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<BackendEvent>();
    let bridge = crate::backend::spawn_backend(move |ev| {
        let _ = ev_tx.send(ev);
    });
    bridge.send(BackendCmd::Connect {
        origin,
        cookie: Some("portal_session=stub-cookie".into()),
    });
    // An image path from a message's text that names another host once joined to the origin.
    let planted = format!("blob:x@127.0.0.1:{other_port}/a.png");
    bridge.send(BackendCmd::FetchFile {
        url: planted.clone(),
    });

    let settled = rt.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, ev_rx.recv()).await {
            match ev {
                BackendEvent::FileFetched { url, .. } | BackendEvent::FileFailed { url }
                    if url == planted =>
                {
                    return true;
                }
                _ => {}
            }
        }
        false
    });

    assert!(settled, "the fetch should finish");
    assert!(
        other_requests.lock().unwrap().is_empty(),
        "no request may reach a host other than the portal"
    );
}

#[test]
fn backend_bridge_streams_live_websocket_events() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let (origin, ws_received_watch) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let watched = Arc::new(Mutex::new(Vec::<Value>::new()));
        let watched_srv = watched.clone();

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let watched = watched_srv.clone();
                tokio::spawn(async move {
                    let mut peek = [0u8; 64];
                    let n = stream.peek(&mut peek).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&peek[..n]);
                    if head.starts_with("GET /ws") {
                        if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                            let events = [
                                json!({ "kind": "hub.connected", "hermes": { "version": "0.9.0", "build": "0.9.0+test" } }),
                                json!({ "kind": "event", "session": "ses-ws", "type": "message.start", "payload": {} }),
                                json!({ "kind": "event", "session": "ses-ws", "type": "tool", "payload": { "id": "t1", "name": "read_file", "context": "src/main.rs", "state": "done" } }),
                                json!({ "kind": "event", "session": "ses-ws", "type": "gateway.message", "payload": { "id": "m1", "text": "streaming hello" } }),
                                json!({ "kind": "event", "session": "ses-ws", "type": "session.title", "payload": { "title": "Renamed over WS" } }),
                                json!({ "kind": "event", "session": "ses-ws", "type": "message.complete", "payload": { "status": "complete" } }),
                            ];
                            for ev in events {
                                let _ = ws
                                    .send(tokio_tungstenite::tungstenite::Message::Text(
                                        ev.to_string().into(),
                                    ))
                                    .await;
                            }
                            while let Ok(Some(Ok(msg))) =
                                tokio::time::timeout(Duration::from_millis(500), ws.next()).await
                            {
                                if let tokio_tungstenite::tungstenite::Message::Text(txt) = msg
                                    && let Ok(v) = serde_json::from_str::<Value>(&txt)
                                {
                                    watched.lock().unwrap().push(v);
                                }
                            }
                        }
                    } else {
                        let mut stream = stream;
                        let mut tmp = [0u8; 4096];
                        let _ = stream.read(&mut tmp).await;
                        let body = b"{\"signed_in\":true,\"connected\":true,\"has_passkeys\":true}";
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    }
                });
            }
        });
        (origin, watched)
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<BackendEvent>();
    let bridge = crate::backend::spawn_backend(move |ev| {
        let _ = ev_tx.send(ev);
    });

    bridge.send(BackendCmd::Connect {
        origin,
        cookie: Some("portal_session=ws-cookie".into()),
    });
    bridge.send(BackendCmd::Watch {
        session: Some("ses-ws".into()),
        looking: true,
    });

    let mut linked = false;
    let mut hub_connected = false;
    let mut saw_tool = false;
    let mut saw_msg = false;
    let mut saw_title = false;
    let mut saw_done = false;

    rt.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if linked && hub_connected && saw_tool && saw_msg && saw_title && saw_done {
                break;
            }
            if let Ok(Some(ev)) =
                tokio::time::timeout(Duration::from_millis(200), ev_rx.recv()).await
            {
                match ev {
                    BackendEvent::WsLinked(true) => linked = true,
                    BackendEvent::HubConnected(Some(build)) => {
                        assert_eq!(build.version, "0.9.0");
                        hub_connected = true;
                    }
                    BackendEvent::LiveToolUpdate { session, tool } => {
                        assert_eq!(session, "ses-ws");
                        assert_eq!(tool.name, "read_file");
                        saw_tool = true;
                    }
                    BackendEvent::LiveMessageUpdate { session, message } => {
                        assert_eq!(session, "ses-ws");
                        assert_eq!(message.text, "streaming hello");
                        saw_msg = true;
                    }
                    BackendEvent::SessionTitleChanged { session, title } => {
                        assert_eq!(session, "ses-ws");
                        assert_eq!(title, "Renamed over WS");
                        saw_title = true;
                    }
                    BackendEvent::TurnCompleted { session } => {
                        assert_eq!(session, "ses-ws");
                        saw_done = true;
                    }
                    _ => {}
                }
            }
        }
    });

    assert!(linked, "expected WsLinked(true)");
    assert!(hub_connected, "expected HubConnected");
    assert!(saw_tool, "expected LiveToolUpdate");
    assert!(saw_msg, "expected LiveMessageUpdate");
    assert!(saw_title, "expected SessionTitleChanged");
    assert!(saw_done, "expected TurnCompleted");
    let _ = ws_received_watch;
}

#[test]
fn embedded_brand_images_decode() {
    let state = AppState::new(Arc::new(|| {}));
    let avatar_dims = state.avatar_image.wait().expect("avatar png should decode");
    assert!(avatar_dims[0] > 0 && avatar_dims[1] > 0);
    let agy_dims = state
        .antigravity_image
        .wait()
        .expect("antigravity svg should decode");
    assert!(agy_dims[0] > 0 && agy_dims[1] > 0);
}

#[test]
fn timings_and_gateway_log_decode_float_before_cursors() {
    let timings: crate::model::TimingsPage = serde_json::from_str(
        r#"{"turns":[{"id":8761,"session":"s1","title":"Chat","source":"portal","at":1796687253.524,"ms":3219.7,"model":"m","rounds":1,"outcome":"success","phases":{"model":1200.5}}],"before":1796687175.796}"#,
    )
    .expect("TimingsPage should decode float before cursor");
    assert_eq!(timings.turns.len(), 1);
    assert_eq!(timings.before, Some(1796687175.796));

    let logs: crate::model::GatewayLogPage = serde_json::from_str(
        r#"{"rows":[],"before":1796687175.796}"#,
    )
    .expect("GatewayLogPage should decode float before cursor");
    assert_eq!(logs.before, Some(1796687175.796));
}

#[test]
fn clipboard_image_paste_attaches_png_focused_and_unfocused() {
    use rune::clipboard::{self, ClipboardContent, ClipboardImage};

    let board = clipboard::memory();
    let img = ClipboardImage::from_png(crate::state::NAKO_AVATAR_PNG)
        .expect("bundled avatar png should be valid clipboard image");

    let mut state = AppState::new(Arc::new(|| {}));
    nako_client_demo::load_demo_chat(&mut state, false, false);
    let mut rt = Runtime::new(state, crate::ui::view, (1280.0, 800.0), Env::new(true, 1.0));
    rt.use_clipboard(&board);
    rt.frame(0.0);

    // 1. Unfocused chat window paste attaches the clipboard image.
    board.set_content(ClipboardContent::new("").with_image(img.clone()));
    rt.update(|_, tx| tx.request_paste());
    rt.frame(0.0);
    assert_eq!(rt.state.attachments.len(), 1, "unfocused paste should attach image");
    let first_path = rt.state.attachments[0].path.clone();
    assert_eq!(std::fs::read(&first_path).unwrap(), img.png());

    // 2. Focused composer paste attaches another clipboard image and keeps text empty.
    rt.update(|s, _| s.composer.focused = true);
    rt.frame(0.0);
    board.set_content(ClipboardContent::new("").with_image(img.clone()));
    rt.update(|_, tx| tx.request_paste());
    rt.frame(0.0);
    assert_eq!(rt.state.attachments.len(), 2, "focused composer paste should attach image");
    assert!(rt.state.composer.text.is_empty());
    let second_path = rt.state.attachments[1].path.clone();
    assert_eq!(std::fs::read(&second_path).unwrap(), img.png());

    // 3. Plain text paste into the focused composer still inserts text normally.
    board.set_content(ClipboardContent::new("hello clipboard"));
    rt.update(|_, tx| tx.request_paste());
    rt.frame(0.0);
    assert_eq!(rt.state.composer.text, "hello clipboard");
    assert_eq!(rt.state.attachments.len(), 2);

    let _ = std::fs::remove_file(first_path);
    let _ = std::fs::remove_file(second_path);
}

#[test]
fn session_paging_loads_earlier_pages_when_cursor_is_nonzero_and_preserves_history_on_refresh() {
    use crate::model::{HistoryMessage, OpenSession};

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.route = ActiveRoute::Chat("ses-paged".into());

    // Simulate `?paging=row` response for a long tool-call turn: `start` is always 0,
    // `cursor` holds the row id of the earliest loaded row, and only the last 48 tools +
    // final reply fit in the initial page.
    let make_tools = |range: std::ops::RangeInclusive<i64>| -> Vec<HistoryMessage> {
        range
            .map(|i| HistoryMessage::Tool {
                name: "run_command".into(),
                context: Some(format!("step {i}")),
                tool_call_id: Some(format!("tc-{i}")),
                row_id: Some(794_672 + i),
            })
            .collect()
    };

    let mut initial_msgs = make_tools(128..=175);
    initial_msgs.push(HistoryMessage::Assistant {
        text: "done and pushed to PR #796.".into(),
        timestamp: Some(1_796_697_720.0),
        reasoning: Some("checked everything".into()),
        post: None,
        ended: None,
        label: None,
        row_id: Some(794_850),
    });

    let mut rt = new_runtime(state);
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-paged".into(),
                    title: "wms inventory history".into(),
                    messages: initial_msgs,
                    start: 0,
                    cursor: Some(794_800),
                    refresh_from: Some(794_850),
                    running: false,
                    ..Default::default()
                },
                refresh: false,
                since: None,
            },
            tx,
        );
    });
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }

    // 1. Because `cursor > 0` and the initial page is shorter than the viewport, the sentinel
    // mounts and auto-triggers loading earlier messages.
    assert!(
        rt.find("older-sentinel-ses-paged-794800").is_some(),
        "expected older-messages sentinel when cursor > 0 even though start == 0"
    );
    assert!(
        rt.state.loading_older,
        "expected visible older-messages sentinel to auto-trigger loading earlier messages"
    );

    // 2. First older page returns more collapsed tool calls (still shorter than viewport).
    // Sentinel re-keys to the new cursor and auto-triggers the next page automatically.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::OlderLoaded {
                session_id: "ses-paged".into(),
                before: 794_800,
                older: OpenSession {
                    session: "ses-paged".into(),
                    messages: make_tools(80..=127),
                    start: 0,
                    cursor: Some(794_752),
                    ..Default::default()
                },
            },
            tx,
        );
    });
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(rt.state.current.as_ref().unwrap().messages.len(), 97);
    assert!(rt.find("older-sentinel-ses-paged-794752").is_some());
    assert!(
        rt.state.loading_older,
        "expected still-visible sentinel to keep paging through collapsed tool calls"
    );

    // 3. Second older page brings enough earlier turns to overflow the viewport; stick_bottom
    // keeps the latest reply at the bottom so the sentinel moves off-screen and stops loading.
    let mut overflow_msgs = Vec::new();
    for i in 0..16 {
        overflow_msgs.push(HistoryMessage::User {
            text: format!("earlier prompt {i}\nwith enough text to take vertical space in the transcript."),
            row_id: Some(794_500 + i * 2),
            timestamp: Some(1_796_696_000.0 + (i as f64) * 30.0),
            images: None,
            steered: None,
            sender: None,
            origin: None,
        });
        overflow_msgs.push(HistoryMessage::Assistant {
            text: format!("earlier reply {i}\n\nwith a couple of paragraphs so the transcript overflows the 780pt viewport."),
            timestamp: Some(1_796_696_010.0 + (i as f64) * 30.0),
            reasoning: None,
            post: None,
            ended: None,
            label: None,
            row_id: Some(794_501 + i * 2),
        });
    }
    overflow_msgs.extend(make_tools(1..=79));

    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::OlderLoaded {
                session_id: "ses-paged".into(),
                before: 794_752,
                older: OpenSession {
                    session: "ses-paged".into(),
                    messages: overflow_msgs,
                    start: 0,
                    cursor: Some(794_500),
                    ..Default::default()
                },
            },
            tx,
        );
    });
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!(
        !rt.state.loading_older,
        "once transcript overflows and stays at bottom, sentinel is off-screen and stops auto-loading"
    );
    // All 175 tool calls should be merged under one stable Tools block keyed by the last tool.
    let blocks = crate::model::build_transcript_blocks(&rt.state.current.as_ref().unwrap().messages, &[]);
    let last_tools = blocks
        .iter()
        .rev()
        .find_map(|b| match b {
            crate::model::TranscriptBlock::Tools { key, steps } => Some((key.as_str(), steps.len())),
            _ => None,
        })
        .expect("expected merged tools block");
    assert_eq!(last_tools, ("tools-tc-175", 175));

    // 4. Scrolling up to the top makes the sentinel visible again and triggers the next older page.
    rt.update(|_, tx| tx.scroll_to_y("chat-scroll", 0.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!(
        rt.state.loading_older,
        "scrolling up to the top should trigger loading the next older page"
    );
    let anchor_before_y = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("u-794500"))
        .expect("first loaded user message should be drawn")
        .rect[1];

    // 5. Prepending the oldest page (`cursor: 0`) preserves the reader's scroll position on u-794500
    // and removes the sentinel.
    let mut oldest_msgs = Vec::new();
    for i in 0..10 {
        oldest_msgs.push(HistoryMessage::User {
            text: format!("oldest prompt {i}\npushing earlier content down if unanchored"),
            row_id: Some(794_100 + i * 2),
            timestamp: Some(1_796_695_000.0 + (i as f64) * 30.0),
            images: None,
            steered: None,
            sender: None,
            origin: None,
        });
    }
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::OlderLoaded {
                session_id: "ses-paged".into(),
                before: 794_500,
                older: OpenSession {
                    session: "ses-paged".into(),
                    messages: oldest_msgs,
                    start: 0,
                    cursor: Some(0),
                    ..Default::default()
                },
            },
            tx,
        );
    });
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!(!rt.state.loading_older);
    assert!(rt.find("older-sentinel-ses-paged-0").is_none());
    let anchor_after_y = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("u-794500"))
        .expect("anchor message should remain visible after prepending older page")
        .rect[1];
    assert!(
        (anchor_after_y - anchor_before_y).abs() < 40.0,
        "expected keep_on_screen to hold anchor near y={anchor_before_y}, got y={anchor_after_y}"
    );

    // 6. Incremental refresh (`since = Some(794_850)`) merges tail updates without wiping loaded older pages.
    let total_before_refresh = rt.state.current.as_ref().unwrap().messages.len();
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-paged".into(),
                    title: "wms inventory history".into(),
                    messages: vec![
                        HistoryMessage::Assistant {
                            text: "done and pushed to PR #796.".into(),
                            timestamp: Some(1_796_697_720.0),
                            reasoning: Some("checked everything".into()),
                            post: None,
                            ended: None,
                            label: None,
                            row_id: Some(794_850),
                        },
                        HistoryMessage::User {
                            text: "looks good".into(),
                            row_id: Some(794_851),
                            timestamp: Some(1_796_697_800.0),
                            images: None,
                            steered: None,
                            sender: None,
                            origin: None,
                        },
                    ],
                    start: 0,
                    cursor: Some(794_850),
                    refresh_from: Some(794_851),
                    running: false,
                    ..Default::default()
                },
                refresh: true,
                since: Some(794_850),
            },
            tx,
        );
    });
    let cur = rt.state.current.as_ref().unwrap();
    assert_eq!(cur.messages.len(), total_before_refresh + 1);
    assert_eq!(cur.cursor, Some(0), "incremental refresh must keep existing older cursor");
    assert_eq!(cur.refresh_from, Some(794_851));

    // 7. Switching to another tall session while scrolled up opens at bottom and does not
    // spuriously trigger loading older pages of the new session.
    let mut tall_other = Vec::new();
    for i in 0..20 {
        tall_other.push(HistoryMessage::User {
            text: format!("other session prompt {i}\nwith multiple lines\nto fill height"),
            row_id: Some(900_000 + i * 2),
            timestamp: Some(1_796_697_000.0 + (i as f64) * 30.0),
            images: None,
            steered: None,
            sender: None,
            origin: None,
        });
        tall_other.push(HistoryMessage::Assistant {
            text: format!("other session reply {i}\n\nanother paragraph of content"),
            timestamp: Some(1_796_697_010.0 + (i as f64) * 30.0),
            reasoning: None,
            post: None,
            ended: None,
            label: None,
            row_id: Some(900_001 + i * 2),
        });
    }
    rt.update(|s, tx| {
        s.route = ActiveRoute::Chat("ses-tall".into());
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-tall".into(),
                    title: "Tall chat".into(),
                    messages: tall_other,
                    start: 0,
                    cursor: Some(899_900),
                    refresh_from: Some(900_039),
                    running: false,
                    ..Default::default()
                },
                refresh: false,
                since: None,
            },
            tx,
        );
    });
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!(
        !rt.state.loading_older,
        "switching to a tall session should open at the bottom without spuriously loading older pages"
    );
}

#[test]
fn switching_chats_uses_skeletons_for_uncached_and_cache_for_visited() {
    use crate::model::{HistoryMessage, OpenSession, SessionRow};

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.sessions = vec![
        SessionRow {
            id: "ses-a".into(),
            title: "Alpha".into(),
            started_at: 1_796_697_000.0,
            ..Default::default()
        },
        SessionRow {
            id: "ses-b".into(),
            title: "Beta".into(),
            started_at: 1_796_697_100.0,
            ..Default::default()
        },
    ];
    state.route = ActiveRoute::Chat("ses-a".into());

    let mut rt = new_runtime(state);
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-a".into(),
                    title: "Alpha".into(),
                    messages: vec![HistoryMessage::User {
                        text: "hello from alpha".into(),
                        row_id: Some(100),
                        timestamp: Some(1_796_697_000.0),
                        images: None,
                        steered: None,
                        sender: None,
                        origin: None,
                    }],
                    refresh_from: Some(100),
                    ..Default::default()
                },
                refresh: false,
                since: None,
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("u-100").is_some());

    // Switching to uncached ses-b should immediately clear the stale ses-a transcript and show turn skeletons.
    rt.update(|s, tx| s.open_session("ses-b".into(), tx));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("u-100").is_none(),
        "stale transcript from previous session should not remain visible while loading another chat"
    );
    assert!(
        rt.find("chat-loading-skeleton").is_some(),
        "loading an uncached chat should render turn skeletons"
    );

    // Deliver ses-b.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-b".into(),
                    title: "Beta".into(),
                    messages: vec![HistoryMessage::User {
                        text: "hello from beta".into(),
                        row_id: Some(200),
                        timestamp: Some(1_796_697_100.0),
                        images: None,
                        steered: None,
                        sender: None,
                        origin: None,
                    }],
                    refresh_from: Some(200),
                    ..Default::default()
                },
                refresh: false,
                since: None,
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("u-200").is_some());

    // Switching back to already-visited ses-a restores from LRU cache immediately without flashing skeletons.
    rt.update(|s, tx| s.open_session("ses-a".into(), tx));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.loading_session);
    assert!(
        rt.find("chat-loading-skeleton").is_none(),
        "returning to a cached chat should not flash loading skeletons"
    );
    assert!(
        rt.find("u-100").is_some(),
        "returning to a cached chat should render its messages immediately"
    );
}

#[test]
fn turn_completed_keeps_live_reply_until_saved_session_arrives() {
    use crate::model::{HistoryMessage, LiveMessage, OpenSession};

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.route = ActiveRoute::Chat("ses-live".into());
    state.current = Some(OpenSession {
        session: "ses-live".into(),
        title: "Live".into(),
        messages: vec![HistoryMessage::User {
            text: "ping".into(),
            row_id: Some(500),
            timestamp: Some(1_796_697_000.0),
            images: None,
            steered: None,
            sender: None,
            origin: None,
        }],
        running: true,
        refresh_from: Some(500),
        ..Default::default()
    });

    let mut rt = new_runtime(state);
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::LiveMessageUpdate {
                session: "ses-live".into(),
                message: LiveMessage {
                    id: "m1".into(),
                    text: "pong from live stream".into(),
                    after: None,
                },
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("live-md-m1").is_some());

    // TurnCompleted arrives before the refreshed session page comes back from HTTP.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::TurnCompleted {
                session: "ses-live".into(),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("live-md-m1").is_some(),
        "streamed reply must stay visible after TurnCompleted until SessionLoaded returns the persisted reply"
    );

    // Once SessionLoaded delivers the saved assistant reply, live tail clears cleanly.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-live".into(),
                    title: "Live".into(),
                    messages: vec![HistoryMessage::Assistant {
                        text: "pong from live stream".into(),
                        timestamp: Some(1_796_697_005.0),
                        reasoning: None,
                        post: None,
                        ended: None,
                        label: None,
                        row_id: Some(501),
                    }],
                    running: false,
                    refresh_from: Some(501),
                    ..Default::default()
                },
                refresh: true,
                since: Some(500),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("a-501").is_some());
    assert!(rt.find("live-md-m1").is_none());
}

#[test]
fn unloaded_inline_image_reserves_thumbnail_height_without_layout_jump() {
    use crate::backend::file_api_url;
    use crate::model::{HistoryMessage, OpenSession};

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.route = ActiveRoute::Chat("ses-img".into());
    state.current = Some(OpenSession {
        session: "ses-img".into(),
        title: "Images".into(),
        messages: vec![HistoryMessage::Assistant {
            text: "Here is the screenshot:\nMEDIA:/tmp/shot.png".into(),
            timestamp: Some(1_796_697_000.0),
            reasoning: None,
            post: None,
            ended: None,
            label: None,
            row_id: Some(600),
        }],
        ..Default::default()
    });

    let api_url = file_api_url("ses-img", "/tmp/shot.png", Some(600));
    let img_key = format!("img-{api_url}");

    let mut rt = new_runtime(state);
    let before = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(img_key.as_str()))
        .expect("unloaded inline image should render a keyed placeholder box matching its final thumbnail");
    assert!(
        (before.rect[3] - 150.0).abs() < 2.0,
        "expected unloaded image placeholder height ~150pt, got {}",
        before.rect[3]
    );

    // Deliver the fetched image bytes; height should remain identical (zero layout jump).
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::FileFetched {
                url: api_url.clone(),
                bytes: crate::state::NAKO_AVATAR_PNG.to_vec(),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    let after = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(img_key.as_str()))
        .expect("loaded inline image should keep the same element key");
    assert!(
        (after.rect[3] - before.rect[3]).abs() < 1.0,
        "image load caused vertical layout shift: before={}, after={}",
        before.rect[3],
        after.rect[3]
    );
}

#[test]
fn group_dock_and_readonly_composer_stay_stable_while_switching_chats() {
    use crate::contracts::GroupStatus;
    use crate::model::{ChatGroup, GroupOverviewData, GroupThread, OpenSession, SessionRow};

    let grp = ChatGroup {
        id: "grp-1".into(),
        name: "Work".into(),
        color: "blue".into(),
        lead_session: Some("ses-g1".into()),
        goal: None,
    };

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.sessions = vec![
        SessionRow {
            id: "ses-g1".into(),
            title: "Lead".into(),
            started_at: 1_796_697_000.0,
            group: Some(grp.clone()),
            ..Default::default()
        },
        SessionRow {
            id: "ses-g2".into(),
            title: "Child".into(),
            started_at: 1_796_697_010.0,
            group: Some(grp.clone()),
            ..Default::default()
        },
        SessionRow {
            id: "ses-normal".into(),
            title: "Normal".into(),
            started_at: 1_796_697_020.0,
            ..Default::default()
        },
    ];
    state.group_overviews.insert(
        "grp-1".into(),
        GroupOverviewData {
            group: grp.clone(),
            lead_session: Some("ses-g1".into()),
            lead: Some(GroupThread {
                id: "ses-g1".into(),
                title: "Lead".into(),
                status: GroupStatus::Idle,
                task_state: None,
                reason: String::new(),
                activity: String::new(),
                summary: String::new(),
                last_active: 0.0,
                started_at: 0.0,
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
                id: "ses-g2".into(),
                title: "Child".into(),
                status: GroupStatus::Done,
                task_state: None,
                reason: String::new(),
                activity: String::new(),
                summary: String::new(),
                last_active: 0.0,
                started_at: 0.0,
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
            now: 1_796_697_100.0,
            ..Default::default()
        },
    );
    state.route = ActiveRoute::Chat("ses-g1".into());
    state.current = Some(OpenSession {
        session: "ses-g1".into(),
        title: "Lead".into(),
        ..Default::default()
    });

    let mut rt = new_runtime(state);
    assert!(rt.find("group-dock-top").is_some());
    assert!(rt.find("composer-body").is_some());

    // Switch to uncached sibling in the same group: group dock should NOT disappear during load.
    rt.update(|s, tx| s.open_session("ses-g2".into(), tx));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.loading_session);
    assert!(
        rt.find("group-dock-top").is_some(),
        "group dock should remain visible while switching between chats in the same group"
    );
    assert!(rt.find("composer-body").is_some());

    // Switching from a read-only chat to an uncached normal chat must not linger the read-only banner.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::SessionLoaded {
                session: OpenSession {
                    session: "ses-g2".into(),
                    title: "Slack".into(),
                    source: Some("slack".into()),
                    ..Default::default()
                },
                refresh: false,
                since: None,
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("composer-readonly").is_some());
    rt.update(|s, tx| s.open_session("ses-normal".into(), tx));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("composer-readonly").is_none(),
        "stale read-only banner from previous chat must not linger when opening another chat"
    );
}

#[test]
fn live_tools_render_collapsed_by_default_and_preserve_toggle_across_updates() {
    use crate::model::{Live, LiveTool, OpenSession};

    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.route = ActiveRoute::Chat("ses-live".into());
    state.current = Some(OpenSession {
        session: "ses-live".into(),
        title: "Live".into(),
        running: true,
        ..Default::default()
    });
    state.live = Live {
        tools: vec![
            LiveTool {
                id: "lt-1".into(),
                name: "skill_view".into(),
                context: "writing-software".into(),
                state: ToolState::Done,
            },
            LiveTool {
                id: "lt-2".into(),
                name: "agy_execute".into(),
                context: "git status".into(),
                state: ToolState::Running,
            },
        ],
        messages: Vec::new(),
    };

    let mut rt = new_runtime(state);

    // Live tool calls must be collapsed behind a single disclosure by default.
    assert!(
        rt.find("live-tools-ses-live-0").is_some(),
        "expected collapsed live tools disclosure"
    );
    assert!(
        rt.find("lt-1").is_none() && rt.find("live-tool-lt-1").is_none(),
        "individual live tool rows must stay hidden while collapsed"
    );

    // Clicking the disclosure expands it to show the tool rows.
    rt.click("live-tools-ses-live-0");
    assert!(rt.find("lt-1").is_some(), "expected first live tool after expand");
    assert!(rt.find("lt-2").is_some(), "expected second live tool after expand");

    // Appending another live tool keeps the disclosure open with its stable key.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::LiveToolUpdate {
                session: "ses-live".into(),
                tool: LiveTool {
                    id: "lt-3".into(),
                    name: "search_context".into(),
                    context: "desktop-rune".into(),
                    state: ToolState::Done,
                },
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("lt-3").is_some(),
        "expected newly streamed live tool to remain visible while disclosure is open"
    );

    // Starting a new turn in the same session resets live tool expansion to collapsed.
    rt.update(|s, tx| {
        nako_client_events::apply_event(s, 
            BackendEvent::TurnStarted {
                session: "ses-live".into(),
            },
            tx,
        );
        nako_client_events::apply_event(s, 
            BackendEvent::LiveToolUpdate {
                session: "ses-live".into(),
                tool: LiveTool {
                    id: "lt-4".into(),
                    name: "read_file".into(),
                    context: "chat.rs".into(),
                    state: ToolState::Running,
                },
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("live-tools-ses-live-0").is_some());
    assert!(
        rt.find("lt-4").is_none(),
        "new turn live tools must start collapsed again"
    );
}

#[test]
fn updater_semver_never_downgrades_and_orders_canary_vs_stable() {
    use crate::updater::is_newer;

    assert!(is_newer(
        "0.1.0-canary.20261208050000.abcdef1",
        "0.1.0-canary.20261208040000.1234567"
    ));
    assert!(is_newer(
        "0.1.0-canary.20261208050000.abcdef1",
        "0.1.0-canary.1"
    ));
    assert!(is_newer("0.1.0", "0.1.0-canary.20261208050000.abcdef1"));
    assert!(is_newer("0.2.0", "0.1.9"));

    // Equal or older must never trigger an update.
    assert!(!is_newer("0.1.0", "0.1.0"));
    assert!(!is_newer("0.1.0-canary.20261208050000.abcdef1", "0.1.0"));
    assert!(!is_newer(
        "0.1.0-canary.20261208040000.1234567",
        "0.1.0-canary.20261208050000.abcdef1"
    ));
}

#[test]
fn updater_verifies_minisign_extracts_zip_swaps_binary_and_rejects_tampering() {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD as B64;
    use crate::updater::{CheckOutcome, check_and_stage_for, swap_binary, verify_minisign_signature};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    // Test-only minisign public key and signed ZIP containing a stub `nako-desktop-rune`.
    const TEST_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJDNzczREUxMzkwRTc4MEMKUldRTWVBNDU0VDEzdk5oYm5kTkZMQ3N3WWNoZDlCMFhBMU9FSXZydWNpbmQ4cTdDdDdpSU9rUkEK";
    const TEST_ZIP_B64: &str = "UEsDBBQAAAAIAOMliF2jCkw3GQAAABcAAAARAAAAbmFrby1kZXNrdG9wLXJ1bmVTVtRPyszTL87gSk3OyFfIS8zO1y0z4gIAUEsBAhQDFAAAAAgA4yWIXaMKTDcZAAAAFwAAABEAAAAAAAAAAAAAALSBAAAAAG5ha28tZGVza3RvcC1ydW5lUEsFBgAAAAABAAEAPwAAAEgAAAAAAA==";
    const TEST_SIG_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRTWVBNDU0VDEzdkZ0VUh3TzF4Uk1FRG9FVXluQ1NSUVZEaHdDa1E5VHdQV2RqRFg2VmNVNDZlak50N3VaZVhJMi9RSVVFcVpaWCtTbTM5VGFFMzhldW5LZGFCbCthZFFZPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2NzA1MjI3CWZpbGU6dXBkYXRlLnppcAl2ZXJzaW9uOjAuMi4wCjVvYTBIM0xBOVFVYnBtcCt5dUpTbmtiOGs4eng2dEo0d2NkcXpPak9Rd2xmMFVibXMxa1RKd3R4cmsrQmdmTEt4OUFmYUlxb0RQVERsUVI0NXZSVkR3PT0K";

    let zip_bytes = B64.decode(TEST_ZIP_B64).expect("decode test zip");

    // Direct signature guards: valid passes; tampered bytes or spoofed manifest version fail.
    verify_minisign_signature(&zip_bytes, TEST_SIG_B64, TEST_PUBKEY, Some("0.2.0"))
        .expect("valid signature must pass");
    assert!(
        verify_minisign_signature(&zip_bytes, TEST_SIG_B64, TEST_PUBKEY, Some("0.3.0")).is_err(),
        "manifest version mismatch against signed trusted comment must fail"
    );
    let mut tampered = zip_bytes.clone();
    tampered[0] ^= 0xff;
    assert!(
        verify_minisign_signature(&tampered, TEST_SIG_B64, TEST_PUBKEY, Some("0.2.0")).is_err(),
        "tampered zip bytes must fail signature verification"
    );

    // Local HTTP server serving manifest + signed zip for full check_and_stage_for + swap_binary.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind local test server");
    let addr = listener.local_addr().expect("local addr");
    let manifest_body = serde_json::json!({
        "version": "0.2.0",
        "notes": "Fast cached update",
        "platforms": {
            "linux-x64": {
                "version": "0.2.0",
                "url": format!("http://{addr}/update.zip"),
                "signature": TEST_SIG_B64,
                "size": zip_bytes.len()
            }
        }
    })
    .to_string();

    let zip_clone = zip_bytes.clone();
    let server = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut req_buf = [0u8; 2048];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let (ct, body): (&str, &[u8]) = if req.starts_with("GET /latest.json") {
                ("application/json", manifest_body.as_bytes())
            } else {
                ("application/zip", &zip_clone)
            };
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(body);
        }
    });

    let dir = std::env::temp_dir().join(format!(
        "nako-updater-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let fake_exe = dir.join("nako-desktop-rune");
    std::fs::write(&fake_exe, b"#!/bin/sh\necho nako-v1\n").expect("write v1 exe");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let client = reqwest::Client::new();
    let mut saw_downloading = None;
    let outcome = rt
        .block_on(check_and_stage_for(
            &client,
            &format!("http://{addr}/latest.json"),
            TEST_PUBKEY,
            "linux-x64",
            "0.1.0-canary.1",
            &fake_exe,
            "nako-desktop-rune",
            None,
            |v| saw_downloading = Some(v),
        ))
        .expect("check_and_stage_for succeeds");
    server.join().expect("server thread");

    assert_eq!(saw_downloading.as_deref(), Some("0.2.0"));
    let staged = match outcome {
        CheckOutcome::Ready {
            version,
            notes,
            staged_path,
        } => {
            assert_eq!(version, "0.2.0");
            assert_eq!(notes.as_deref(), Some("Fast cached update"));
            staged_path
        }
        other => panic!("expected Ready, got {other:?}"),
    };
    assert!(staged.exists(), "staged binary must exist on disk");

    swap_binary(&staged, &fake_exe).expect("swap_binary succeeds");
    let installed = std::fs::read_to_string(&fake_exe).expect("read swapped exe");
    assert_eq!(installed, "#!/bin/sh\necho nako-v2\n");
    assert!(!staged.exists(), "staged path should be moved into target");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn updater_extracts_and_swaps_macos_app_bundle_and_keeps_bare_binary_compat() {
    use crate::updater::{
        extract_zip_app_bundle, extract_zip_binary, macos_app_bundle, swap_app_bundle,
    };

    // Build a deterministic stored-entry ZIP in memory so tests don't depend on external tools.
    fn build_zip(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for (name, data, ext_attrs) in entries {
            let offset = out.len() as u32;
            let crc = crc32fast::hash(data);
            let len = data.len() as u32;
            let name_bytes = name.as_bytes();
            let name_len = name_bytes.len() as u16;

            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // method 0 (stored)
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&name_len.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(data);

            cd.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            cd.extend_from_slice(&0x031eu16.to_le_bytes()); // UNIX creator
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&len.to_le_bytes());
            cd.extend_from_slice(&len.to_le_bytes());
            cd.extend_from_slice(&name_len.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&ext_attrs.to_le_bytes());
            cd.extend_from_slice(&offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    let zip = build_zip(&[
        ("Nako.app/", b"", 0o040755 << 16),
        ("Nako.app/Contents/", b"", 0o040755 << 16),
        ("Nako.app/Contents/Info.plist", b"<plist>v2</plist>", 0o100644 << 16),
        ("Nako.app/Contents/MacOS/", b"", 0o040755 << 16),
        (
            "Nako.app/Contents/MacOS/nako-desktop-rune",
            b"#!/bin/sh\necho nako-v2\n",
            0o100755 << 16,
        ),
        (
            "Nako.app/Contents/Resources/AppIcon.icns",
            b"icns-v2",
            0o100644 << 16,
        ),
    ]);

    // Existing bare-binary installs must still be able to pull the binary out of a .app zip.
    let extracted_bin =
        extract_zip_binary(&zip, "nako-desktop-rune").expect("bare binary extraction succeeds");
    assert_eq!(extracted_bin, b"#!/bin/sh\necho nako-v2\n");

    let root = std::env::temp_dir().join(format!("nako-bundle-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let target_bundle = root.join("Nako.app");
    let target_exe = target_bundle
        .join("Contents")
        .join("MacOS")
        .join("nako-desktop-rune");
    std::fs::create_dir_all(target_exe.parent().unwrap()).expect("create v1 bundle");
    std::fs::write(&target_exe, b"#!/bin/sh\necho nako-v1\n").expect("write v1 bin");
    std::fs::write(target_bundle.join("Contents/Info.plist"), b"<plist>v1</plist>")
        .expect("write v1 plist");

    assert_eq!(macos_app_bundle(&target_exe).as_deref(), Some(target_bundle.as_path()));
    assert_eq!(macos_app_bundle(&root.join("nako-desktop-rune")), None);

    let staged = root.join(".nako-update-0.2.0.app.new");
    extract_zip_app_bundle(&zip, &staged, "nako-desktop-rune")
        .expect("extract_zip_app_bundle succeeds");
    swap_app_bundle(&staged, &target_bundle).expect("swap_app_bundle succeeds");

    assert_eq!(
        std::fs::read_to_string(&target_exe).expect("read swapped bin"),
        "#!/bin/sh\necho nako-v2\n"
    );
    assert_eq!(
        std::fs::read_to_string(target_bundle.join("Contents/Info.plist"))
            .expect("read swapped plist"),
        "<plist>v2</plist>"
    );
    assert_eq!(
        std::fs::read_to_string(target_bundle.join("Contents/Resources/AppIcon.icns"))
            .expect("read swapped icon"),
        "icns-v2"
    );
    assert!(!staged.exists(), "staged bundle should be moved into place");
    assert!(
        !root.join("Nako.app.old").exists(),
        "old backup bundle should be cleaned up"
    );

    // Path traversal inside a bundle archive must be rejected before writing outside dest_dir.
    let bad_zip = build_zip(&[
        (
            "Nako.app/Contents/MacOS/nako-desktop-rune",
            b"bin",
            0o100755 << 16,
        ),
        ("Nako.app/../evil.txt", b"nope", 0o100644 << 16),
    ]);
    let bad_dest = root.join("bad-stage");
    assert!(
        extract_zip_app_bundle(&bad_zip, &bad_dest, "nako-desktop-rune").is_err(),
        "path traversal in bundle zip must fail"
    );
    assert!(!root.join("evil.txt").exists());

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn dictation_audio_encodes_16k_mono_wav_and_appends_transcripts() {
    use crate::dictation::{
        TARGET_SAMPLE_RATE, append_transcript, downmix_to_mono, encode_wav_pcm16, resample_mono,
    };

    // Stereo 48 kHz (L=+1.0, R=-0.5 -> mono average +0.25) resampled down to 16 kHz mono WAV.
    let mut stereo_48k = Vec::with_capacity(480 * 2);
    for _ in 0..480 {
        stereo_48k.push(1.0_f32);
        stereo_48k.push(-0.5_f32);
    }
    let mono_48k = downmix_to_mono(&stereo_48k, 2);
    assert_eq!(mono_48k.len(), 480);
    let mono_16k = resample_mono(&mono_48k, 48_000, TARGET_SAMPLE_RATE);
    assert_eq!(mono_16k.len(), 160);

    let wav = encode_wav_pcm16(&mono_16k, TARGET_SAMPLE_RATE);
    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(&wav[8..12], b"WAVE");
    assert_eq!(&wav[12..16], b"fmt ");
    assert_eq!(u16::from_le_bytes([wav[20], wav[21]]), 1); // PCM
    assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1); // Mono
    assert_eq!(
        u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
        16_000
    );
    assert_eq!(u16::from_le_bytes([wav[34], wav[35]]), 16); // 16-bit
    assert_eq!(&wav[36..40], b"data");
    assert_eq!(
        u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]),
        320
    );
    assert_eq!(wav.len(), 44 + 320);
    let first_sample = i16::from_le_bytes([wav[44], wav[45]]);
    assert!(
        (first_sample - 8192).abs() <= 2,
        "expected ~0.25 full-scale PCM16, got {first_sample}"
    );

    assert_eq!(append_transcript("", "hello world"), "hello world");
    assert_eq!(append_transcript("draft", "hello"), "draft hello");
    assert_eq!(append_transcript("draft ", "hello"), "draft hello");
    assert_eq!(append_transcript("draft\n", "hello"), "draft\nhello");
    assert_eq!(append_transcript("draft", ""), "draft");
}

#[test]
fn backend_bridge_dictation_settings_and_wav_transcription() {
    use crate::dictation::{TARGET_SAMPLE_RATE, encode_wav_pcm16};
    use crate::model::DictationUpdate;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("tokio runtime");

    let recorded_wav_bytes = Arc::new(Mutex::new(None::<(String, Vec<u8>)>));
    let recorded_post_body = Arc::new(Mutex::new(None::<Value>));
    let wav_sink = recorded_wav_bytes.clone();
    let post_sink = recorded_post_body.clone();

    let (port, server_handle) = rt.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let wav_sink = wav_sink.clone();
                let post_sink = post_sink.clone();
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 4096];
                    let mut header_end = None;
                    let mut content_len = 0usize;
                    while let Ok(n) = sock.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if header_end.is_none()
                            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            header_end = Some(pos + 4);
                            let head_str = String::from_utf8_lossy(&raw[..pos]);
                            for line in head_str.lines() {
                                if let Some(val) = line
                                    .strip_prefix("content-length:")
                                    .or_else(|| line.strip_prefix("Content-Length:"))
                                {
                                    content_len = val.trim().parse().unwrap_or(0);
                                }
                            }
                        }
                        if let Some(end) = header_end
                            && raw.len() >= end + content_len
                        {
                            break;
                        }
                    }
                    let end = header_end.unwrap_or(raw.len());
                    let head_str = String::from_utf8_lossy(&raw[..end]);
                    let first_line = head_str.lines().next().unwrap_or("");
                    let body_bytes = &raw[end..];
                    let content_type = head_str
                        .lines()
                        .find_map(|l| {
                            let low = l.to_ascii_lowercase();
                            low.starts_with("content-type:")
                                .then(|| l.split_once(':').map(|(_, v)| v.trim().to_owned()))
                                .flatten()
                        })
                        .unwrap_or_default();

                    let resp_body = if first_line.starts_with("GET /api/me ") {
                        json!({ "signed_in": true, "has_passkeys": true, "connected": true, "name": "Alex" }).to_string()
                    } else if first_line.starts_with("GET /api/sessions ")
                        || first_line.starts_with("GET /api/commands ")
                        || first_line.starts_with("GET /api/groups ")
                    {
                        "[]".to_owned()
                    } else if first_line.starts_with("GET /api/model ") {
                        json!({
                            "provider": "anthropic", "model": "claude-opus-4-6", "speed": "", "efforts": [], "speeds": [],
                            "contextWindow": 200000, "cacheRates6h": [], "providers": []
                        })
                        .to_string()
                    } else if first_line.starts_with("GET /api/model-picks ") {
                        json!({ "presets": [], "favorites": [] }).to_string()
                    } else if first_line.starts_with("GET /api/dictation?models=1 ") {
                        json!({
                            "available": true,
                            "enabled": true,
                            "model": "parakeet-tdt-0.6b-v2-int8",
                            "language": "en",
                            "status": "ready",
                            "progress": null,
                            "error": null,
                            "models": [{
                                "id": "parakeet-tdt-0.6b-v2-int8",
                                "name": "Parakeet TDT v2",
                                "installed": true,
                                "verified": true,
                                "downloadBytes": 670000000,
                                "languages": ["en"],
                                "supportsLanguageDetection": false
                            }]
                        })
                        .to_string()
                    } else if first_line.starts_with("GET /api/dictation ") {
                        json!({
                            "available": true,
                            "enabled": false,
                            "model": "parakeet-tdt-0.6b-v2-int8",
                            "language": "en",
                            "status": "idle",
                            "progress": null,
                            "error": null
                        })
                        .to_string()
                    } else if first_line.starts_with("POST /api/dictation ") {
                        if let Ok(v) = serde_json::from_slice::<Value>(body_bytes) {
                            *post_sink.lock().unwrap() = Some(v);
                        }
                        json!({
                            "available": true,
                            "enabled": true,
                            "model": "whisper-large-v3-turbo",
                            "language": "en",
                            "status": "ready",
                            "progress": null,
                            "error": null
                        })
                        .to_string()
                    } else if first_line.starts_with("POST /api/dictation/transcribe ") {
                        *wav_sink.lock().unwrap() = Some((content_type, body_bytes.to_vec()));
                        json!({ "transcript": "hello from rune", "durationMs": 250 }).to_string()
                    } else {
                        "{}".to_owned()
                    };

                    let reply = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });
        (port, handle)
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<BackendEvent>();
    let bridge = crate::backend::spawn_backend(move |ev| {
        let _ = ev_tx.send(ev);
    });

    bridge.send(BackendCmd::Connect {
        origin: format!("http://127.0.0.1:{port}"),
        cookie: Some("portal=test".into()),
    });

    rt.block_on(async {
        let mut saw_initial_dict = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !saw_initial_dict {
            if let Ok(Some(BackendEvent::DictationLoaded(Some(st)))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
            {
                assert!(st.available);
                assert!(!st.enabled);
                saw_initial_dict = true;
            }
        }
        assert!(saw_initial_dict, "expected initial GET /api/dictation load");

        bridge.send(BackendCmd::LoadDictation {
            include_models: true,
        });
        let mut saw_models = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !saw_models {
            if let Ok(Some(BackendEvent::DictationLoaded(Some(st)))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
                && let Some(models) = st.models
            {
                assert_eq!(models.len(), 1);
                assert_eq!(models[0].id, "parakeet-tdt-0.6b-v2-int8");
                saw_models = true;
            }
        }
        assert!(saw_models, "expected GET /api/dictation?models=1 catalog");

        bridge.send(BackendCmd::UpdateDictation {
            update: DictationUpdate {
                enabled: Some(true),
                model: Some("whisper-large-v3-turbo".into()),
                ..Default::default()
            },
        });
        let mut saw_updated = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !saw_updated {
            if let Ok(Some(BackendEvent::DictationLoaded(Some(st)))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
                && st.model == "whisper-large-v3-turbo"
            {
                assert!(st.enabled);
                saw_updated = true;
            }
        }
        assert!(saw_updated, "expected POST /api/dictation response");

        let wav = encode_wav_pcm16(&[0.0, 0.25, -0.25, 0.5], TARGET_SAMPLE_RATE);
        let expected_wav = wav.clone();
        bridge.send(BackendCmd::TranscribeWav { wav });
        let mut saw_transcript = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && saw_transcript.is_none() {
            if let Ok(Some(BackendEvent::DictationTranscript(text))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
            {
                saw_transcript = Some(text);
            }
        }
        assert_eq!(saw_transcript.as_deref(), Some("hello from rune"));

        let post_body = recorded_post_body
            .lock()
            .unwrap()
            .clone()
            .expect("POST /api/dictation body recorded");
        assert_eq!(post_body.get("enabled").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            post_body.get("model").and_then(|v| v.as_str()),
            Some("whisper-large-v3-turbo")
        );

        let (ct, sent_wav) = recorded_wav_bytes
            .lock()
            .unwrap()
            .clone()
            .expect("POST /api/dictation/transcribe WAV recorded");
        assert_eq!(ct, "audio/wav");
        assert_eq!(sent_wav, expected_wav);
    });

    server_handle.abort();
}

#[test]
fn android_audio_bridge_captures_wav_and_handles_permission_errors() {
    use crate::dictation::android_bridge::AndroidBridgeRecorder;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    // 1. Authenticated PCM16 stream (split across an odd byte boundary) -> 16 kHz mono WAV + ticks.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let token = "secret-test-token-1234";
    let expected_samples: Vec<i16> = vec![0, 8192, -8192, 16384, -16384, 4096];
    let pcm_bytes: Vec<u8> = expected_samples
        .iter()
        .flat_map(|s| s.to_le_bytes())
        .collect();
    let pcm_for_server = pcm_bytes.clone();
    let token_for_server = token.to_owned();

    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut writer = stream;
        let mut auth = String::new();
        reader.read_line(&mut auth).unwrap();
        assert_eq!(auth.trim_end(), token_for_server);
        writer.write_all(b"OK\n").unwrap();
        // Split across an odd byte count to exercise leftover-byte reassembly.
        writer.write_all(&pcm_for_server[..5]).unwrap();
        writer.flush().unwrap();
        writer.write_all(&pcm_for_server[5..]).unwrap();
        writer.flush().unwrap();

        let mut cmd = String::new();
        reader.read_line(&mut cmd).unwrap();
        assert_eq!(cmd.trim_end(), "STOP");
    });

    let max_level_bits = Arc::new(AtomicU32::new(0));
    let max_level_cb = max_level_bits.clone();
    let wav = rt.block_on(async {
        let rec = AndroidBridgeRecorder::start(
            addr,
            token.to_owned(),
            Arc::new(move |_elapsed, level| {
                let _ = max_level_cb.try_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
                    (level > f32::from_bits(cur)).then(|| level.to_bits())
                });
            }),
        )
        .await
        .expect("bridge start");
        tokio::time::sleep(Duration::from_millis(60)).await;
        rec.finish().await.expect("bridge finish")
    });
    server.join().unwrap();

    assert_eq!(&wav[0..4], b"RIFF");
    assert_eq!(&wav[8..12], b"WAVE");
    assert_eq!(u16::from_le_bytes([wav[22], wav[23]]), 1);
    assert_eq!(u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]), 16_000);
    assert_eq!(&wav[44..], pcm_bytes.as_slice());
    assert!(f32::from_bits(max_level_bits.load(Ordering::Relaxed)) > 0.1);

    // 2. Permission denied error propagates verbatim to the UI.
    let err_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let err_addr = err_listener.local_addr().unwrap();
    let err_server = std::thread::spawn(move || {
        let (mut stream, _) = err_listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut auth = String::new();
        reader.read_line(&mut auth).unwrap();
        stream
            .write_all(b"ERR Microphone permission was denied\n")
            .unwrap();
        stream.flush().unwrap();
    });
    let err = rt
        .block_on(AndroidBridgeRecorder::start(
            err_addr,
            token.to_owned(),
            Arc::new(|_, _| {}),
        ))
        .err()
        .expect("expected permission error");
    err_server.join().unwrap();
    assert_eq!(err, "Microphone permission was denied");

    // 3. Cancel closes the bridge connection promptly.
    let cancel_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let cancel_addr = cancel_listener.local_addr().unwrap();
    let cancel_server = std::thread::spawn(move || {
        let (mut stream, _) = cancel_listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut auth = String::new();
        reader.read_line(&mut auth).unwrap();
        stream.write_all(b"OK\n").unwrap();
        stream.flush().unwrap();
        let mut cmd = String::new();
        let n = reader.read_line(&mut cmd).unwrap();
        assert_eq!(n, 0, "expected EOF on cancel");
    });
    rt.block_on(async {
        let rec = AndroidBridgeRecorder::start(
            cancel_addr,
            token.to_owned(),
            Arc::new(|_, _| {}),
        )
        .await
        .expect("cancel start");
        rec.cancel();
    });
    cancel_server.join().unwrap();
}

#[test]
fn backend_bridge_server_release_check_update_and_restart_recovery() {
    use crate::model::ReleaseCheckStatus;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();

    // Phase 0: initial installed build, up to date
    // Phase 1: after ?check=1, newer build is available with changes
    // POST /api/release/update returns updating=true and advances directly to phase 3.
    // Phase 3: next GET /api/release returns 502 (portal restarting)
    // Phase 4: subsequent GET /api/release returns new installed build, updating=false
    let phase = Arc::new(AtomicUsize::new(0));
    let sessions_fetches = Arc::new(AtomicUsize::new(0));
    let post_update_hits = Arc::new(AtomicUsize::new(0));

    let phase_srv = phase.clone();
    let sessions_srv = sessions_fetches.clone();
    let post_srv = post_update_hits.clone();

    let (port, server_handle) = rt.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{port}");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let phase = phase_srv.clone();
                let sessions_hits = sessions_srv.clone();
                let post_hits = post_srv.clone();
                let origin = origin.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = match sock.read(&mut buf).await {
                        Ok(n) if n > 0 => n,
                        _ => return,
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");

                    let (status_line, body) = if first_line.starts_with("GET /api/me ") {
                        (
                            "200 OK",
                            json!({
                                "signed_in": true,
                                "has_passkeys": true,
                                "connected": true,
                                "origin": origin,
                                "name": "Alex",
                            })
                            .to_string(),
                        )
                    } else if first_line.starts_with("GET /api/sessions ") {
                        sessions_hits.fetch_add(1, Ordering::AcqRel);
                        ("200 OK", "[]".to_owned())
                    } else if first_line.starts_with("GET /api/commands ")
                        || first_line.starts_with("GET /api/groups ")
                    {
                        ("200 OK", "[]".to_owned())
                    } else if first_line.starts_with("GET /api/model ") {
                        (
                            "200 OK",
                            json!({
                                "provider": "anthropic", "model": "claude-opus-4-6", "speed": "", "efforts": [], "speeds": [],
                                "contextWindow": 200000, "cacheRates6h": [], "providers": []
                            })
                            .to_string(),
                        )
                    } else if first_line.starts_with("GET /api/model-picks ") {
                        ("200 OK", json!({ "presets": [], "favorites": [] }).to_string())
                    } else if first_line.starts_with("GET /api/dictation") {
                        ("404 Not Found", json!({ "error": "disabled" }).to_string())
                    } else if first_line.starts_with("GET /api/release?check=1 ") {
                        phase.store(1, Ordering::Release);
                        (
                            "200 OK",
                            json!({
                                "installed": "0.1.0-nightly.20261208164753.0271be8",
                                "latest": "0.1.0-nightly.20261209004500.033841b",
                                "available": true,
                                "updating": false,
                                "error": null,
                                "changes": ["Mark direct Slack mentions in the origin header (#292)"],
                            })
                            .to_string(),
                        )
                    } else if first_line.starts_with("POST /api/release/update ") {
                        post_hits.fetch_add(1, Ordering::AcqRel);
                        phase.store(3, Ordering::Release);
                        (
                            "200 OK",
                            json!({
                                "installed": "0.1.0-nightly.20261208164753.0271be8",
                                "latest": "0.1.0-nightly.20261209004500.033841b",
                                "available": true,
                                "updating": true,
                                "error": null,
                                "changes": ["Mark direct Slack mentions in the origin header (#292)"],
                            })
                            .to_string(),
                        )
                    } else if first_line.starts_with("GET /api/release ") {
                        let p = phase.load(Ordering::Acquire);
                        if p == 3 {
                            // Simulate portal restarting once with a transient 502, then coming back upgraded.
                            phase.store(4, Ordering::Release);
                            ("502 Bad Gateway", json!({ "error": "restarting" }).to_string())
                        } else if p >= 4 {
                            (
                                "200 OK",
                                json!({
                                    "installed": "0.1.0-nightly.20261209004500.033841b",
                                    "latest": "0.1.0-nightly.20261209004500.033841b",
                                    "available": false,
                                    "updating": false,
                                    "error": null,
                                    "changes": null,
                                })
                                .to_string(),
                            )
                        } else {
                            (
                                "200 OK",
                                json!({
                                    "installed": "0.1.0-nightly.20261208164753.0271be8",
                                    "latest": "0.1.0-nightly.20261208164753.0271be8",
                                    "available": false,
                                    "updating": false,
                                    "error": null,
                                    "changes": null,
                                })
                                .to_string(),
                            )
                        }
                    } else {
                        ("404 Not Found", json!({ "error": "not found" }).to_string())
                    };

                    let reply = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(reply.as_bytes()).await;
                });
            }
        });
        (port, handle)
    });

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<BackendEvent>();
    let bridge = crate::backend::spawn_backend(move |ev| {
        let _ = ev_tx.send(ev);
    });

    bridge.send(BackendCmd::Connect {
        origin: format!("http://127.0.0.1:{port}"),
        cookie: Some("portal=test".into()),
    });

    rt.block_on(async {
        // 1. Initial GET /api/release arrives on connect.
        let mut saw_initial = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline && !saw_initial {
            if let Ok(Some(BackendEvent::ServerReleaseLoaded(Some(rel)))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
            {
                assert_eq!(
                    rel.installed.as_deref(),
                    Some("0.1.0-nightly.20261208164753.0271be8")
                );
                assert!(!rel.available);
                saw_initial = true;
            }
        }
        assert!(saw_initial, "expected initial GET /api/release");

        // 2. Manual check calls GET /api/release?check=1 and surfaces available update + changes.
        bridge.send(BackendCmd::CheckServerRelease);
        let mut saw_checking = false;
        let mut saw_available = false;
        let mut saw_idle_after_available = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline
            && !(saw_checking && saw_available && saw_idle_after_available)
        {
            match tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await {
                Ok(Some(BackendEvent::ServerReleaseCheckStatus(ReleaseCheckStatus::Checking))) => {
                    saw_checking = true;
                }
                Ok(Some(BackendEvent::ServerReleaseLoaded(Some(rel)))) if rel.available => {
                    assert_eq!(
                        rel.latest.as_deref(),
                        Some("0.1.0-nightly.20261209004500.033841b")
                    );
                    assert_eq!(
                        rel.changes.as_deref(),
                        Some(&["Mark direct Slack mentions in the origin header (#292)".to_owned()][..])
                    );
                    saw_available = true;
                }
                Ok(Some(BackendEvent::ServerReleaseCheckStatus(ReleaseCheckStatus::Idle)))
                    if saw_available =>
                {
                    saw_idle_after_available = true;
                }
                _ => {}
            }
        }
        assert!(saw_checking && saw_available && saw_idle_after_available);

        let sessions_before_update = sessions_fetches.load(Ordering::Acquire);

        // 3. Starting the server update calls POST /api/release/update, tolerates a 502 while
        //    restarting, then detects the new installed version and refreshes initial data.
        bridge.send(BackendCmd::StartServerReleaseUpdate);
        let mut saw_updating = false;
        let mut saw_upgraded = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline && !(saw_updating && saw_upgraded) {
            if let Ok(Some(BackendEvent::ServerReleaseLoaded(Some(rel)))) =
                tokio::time::timeout(Duration::from_millis(500), ev_rx.recv()).await
            {
                if rel.updating {
                    saw_updating = true;
                } else if rel.installed.as_deref()
                    == Some("0.1.0-nightly.20261209004500.033841b")
                {
                    saw_upgraded = true;
                }
            }
        }
        assert_eq!(post_update_hits.load(Ordering::Acquire), 1);
        assert!(saw_updating, "expected updating=true after POST /api/release/update");
        assert!(saw_upgraded, "expected poller to recover after 502 and report new release");

        // Wait briefly for the post-upgrade initial loads refresh to hit /api/sessions.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline
            && sessions_fetches.load(Ordering::Acquire) <= sessions_before_update
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            sessions_fetches.load(Ordering::Acquire) > sessions_before_update,
            "expected sessions refresh after server finished upgrading"
        );
    });

    server_handle.abort();
}

#[test]
fn preset_picker_filters_picks_resets_and_opens_settings() {
    let mut s = test_state();
    nako_client_demo::load_demo_chat(&mut s, false, false);
    s.route = ActiveRoute::NewChat;
    let mut rt = new_runtime(s);

    // Open composer preset picker and verify filtering matches compact model details.
    rt.click("model-picker-trigger");
    assert_eq!(rt.state.popover, ActivePopover::ModelPicker);
    assert!(rt.find("mp-preset-preset-coding").is_some());
    assert!(rt.find("mp-preset-preset-quick").is_some());
    assert!(rt.find("model-picker-reset").is_none());

    rt.update(|s, _| s.model_filter = TextEdit::new("gemini-4"));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("mp-preset-preset-coding").is_none());
    assert!(rt.find("mp-preset-preset-quick").is_some());

    // Picking a different preset overrides the chat model and closes the popover.
    rt.click("mp-preset-preset-quick");
    assert_eq!(rt.state.popover, ActivePopover::None);
    assert_eq!(
        rt.state
            .active_preset()
            .map(|p| p.id.as_str()),
        Some("preset-quick")
    );

    // Reopening shows the inline "use default" reset action; clicking it restores the default.
    rt.click("model-picker-trigger");
    assert!(rt.find("model-picker-reset").is_some());
    rt.click("model-picker-reset");
    assert_eq!(rt.state.popover, ActivePopover::None);
    assert_eq!(
        rt.state
            .active_preset()
            .map(|p| p.id.as_str()),
        Some("preset-coding")
    );

    // Clicking "Manage presets" navigates to Settings -> Models.
    rt.click("model-picker-trigger");
    assert!(rt.find("mp-manage-presets").is_some());
    rt.click("mp-manage-presets");
    assert_eq!(rt.state.route, ActiveRoute::Settings(SettingsPage::Models));

    // Both use the preset picker. Only the Slack judge offers reset.
    rt.click("default-model-trigger");
    assert_eq!(rt.state.popover, ActivePopover::DefaultModelPicker);
    assert!(rt.find("dm-preset-preset-quick").is_some());
    rt.click("dm-preset-preset-quick");
    assert_eq!(
        rt.state
            .default_model
            .as_ref()
            .and_then(|m| m.preset_id.as_deref()),
        Some("preset-quick")
    );

    rt.click("slack-judge-trigger");
    assert_eq!(rt.state.popover, ActivePopover::SlackJudgePicker);
    assert!(rt.find("slack-judge-reset").is_none());
    rt.click("sj-preset-preset-coding");
    assert_eq!(
        rt.state
            .settings
            .slack_judge
            .as_ref()
            .and_then(|m| m.preset_id.as_deref()),
        Some("preset-coding")
    );

    rt.click("slack-judge-trigger");
    assert!(rt.find("slack-judge-reset").is_some());
    rt.click("slack-judge-reset");
    assert!(rt.state.settings.slack_judge.is_none());
}

#[test]
fn lightbox_gallery_navigation_zoom_swipe_and_dismiss() {
    let mut s = test_state();
    nako_client_demo::load_demo_lightbox(&mut s, true);
    let mut rt = new_runtime(s);
    rt.set_system_reduced_motion(true);
    rt.frame(1.0 / 60.0);

    // Gallery demo opens on the middle image (index 1 of 3) with both prev and next buttons.
    assert!(matches!(
        rt.state.modal,
        ActiveModal::Lightbox { index: 1, ref items } if items.len() == 3
    ));
    assert!(rt.find("lightbox-prev").is_some());
    assert!(rt.find("lightbox-next").is_some());
    assert!(rt.find("lightbox-download").is_some());
    assert!(rt.find("lightbox-close").is_some());

    // Arrow button steps to next image (index 2); next button disappears at the end.
    rt.click("lightbox-next");
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::Lightbox { index: 2, .. }));
    assert!(rt.find("lightbox-next").is_none());
    assert!(rt.find("lightbox-prev").is_some());

    // Keyboard Left steps back to index 1.
    rt.click("image-lightbox");
    rt.key(KeyEvent {
        key: Key::Left,
        mods: Mods::default(),
    });
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::Lightbox { index: 1, .. }));

    // Wheel zoom in and keyboard reset to fit.
    rt.wheel_event(rune::WheelEvent::new(0.0, 120.0).at(590.0, 390.0));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.lightbox.zoomed());

    rt.key(KeyEvent {
        key: Key::Text("0".into()),
        mods: Mods::default(),
    });
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.lightbox.zoomed());

    // Pinch magnify zooms in, and Escape closes immediately even while zoomed.
    rt.magnify_event(rune::MagnifyEvent::new(0.5).at(590.0, 390.0));
    rt.frame(1.0 / 60.0);
    assert!(rt.state.lightbox.zoomed());

    rt.key(escape_key());
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::None));
    assert!(!rt.state.lightbox.zoomed());

    // Reopen gallery: swiping right past threshold steps to the previous image (index 0).
    rt.update(|s, _| nako_client_demo::load_demo_lightbox(s, true));
    rt.frame(1.0 / 60.0);
    rt.pointer_down(590.0, 390.0);
    rt.pointer_move(690.0, 390.0);
    rt.pointer_up(690.0, 390.0);
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::Lightbox { index: 0, .. }));

    // Clicking the dark backdrop with minor pointer jitter (<= 6px) still closes the lightbox.
    rt.pointer_down(40.0, 40.0);
    rt.pointer_move(43.0, 41.0);
    rt.pointer_up(43.0, 41.0);
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.modal, ActiveModal::None));
}

#[test]
fn updater_handoff_swaps_and_spawns_with_relaunch_after_pid_and_cleans_backup_artifacts() {
    use crate::updater::{
        RelaunchTarget, apply_update_for, cleanup_dir_artifacts, spawn_relaunched,
    };
    use std::ffi::OsString;

    let dir = std::env::temp_dir().join(format!("nako-handoff-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let target_exe = dir.join("nako-desktop-rune");
    let staged = dir.join(".nako-update-0.2.0.new");
    let marker = dir.join("relaunched.txt");

    std::fs::write(&target_exe, b"#!/bin/sh\necho old\n").expect("write v1");
    let v2_script = format!(
        "#!/bin/sh\nprintf '%s|%s\\n' \"$RUNE_RELAUNCH_AFTER\" \"$*\" > \"{}\"\n",
        marker.display()
    );
    std::fs::write(&staged, v2_script.as_bytes()).expect("write v2");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))
            .expect("chmod v2");
    }

    let target = apply_update_for(&staged, &target_exe).expect("apply_update_for succeeds");
    assert_eq!(
        target,
        RelaunchTarget {
            exe: target_exe.clone(),
            bundle: None,
        }
    );
    assert!(!staged.exists(), "staged file should be moved into target");

    #[cfg(unix)]
    {
        spawn_relaunched(&target, &[OsString::from("--from-update")], 424_242)
            .expect("spawn_relaunched succeeds");
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while !marker.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let recorded = std::fs::read_to_string(&marker).expect("read relaunch marker");
        assert_eq!(recorded.trim(), "424242|--from-update");
    }

    // Leftover `.old`, pid-stamped `.old.<pid>`, and `.part` artifacts are all removed.
    let old_plain = dir.join("nako-desktop-rune.old");
    let old_pid = dir.join("nako-desktop-rune.old.9999");
    let part = dir.join(".nako-update-0.2.0.part");
    std::fs::write(&old_plain, b"old").expect("write .old");
    std::fs::write(&old_pid, b"old-pid").expect("write .old.<pid>");
    std::fs::write(&part, b"part").expect("write .part");

    cleanup_dir_artifacts(&target_exe);
    assert!(!old_plain.exists(), ".old backup must be cleaned up");
    assert!(!old_pid.exists(), "pid-stamped .old backup must be cleaned up");
    assert!(!part.exists(), ".part staging file must be cleaned up");
    assert!(target_exe.exists(), "active binary must remain intact");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn server_update_wait_polls_across_restart_until_server_finishes() {
    use crate::backend::{SessionCreds, wait_for_server_release_update};
    use std::sync::atomic::{AtomicUsize, Ordering};

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");

    let calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = calls.clone();

    rt.block_on(async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            for step in 0..3 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                calls_srv.fetch_add(1, Ordering::SeqCst);
                if step == 1 {
                    // Simulate Portal dropping connections mid-restart.
                    drop(sock);
                    continue;
                }
                let body = if step == 0 {
                    json!({ "installed": "0.3.11", "latest": "0.3.12", "available": true, "updating": true })
                        .to_string()
                } else {
                    json!({ "installed": "0.3.12", "latest": "0.3.12", "available": false, "updating": false })
                        .to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let creds = SessionCreds::new(format!("http://{addr}"), Some("portal=test".into()));
        wait_for_server_release_update(
            &creds,
            Duration::from_millis(15),
            Duration::from_secs(5),
        )
        .await;
        server.await.expect("server finished");
    });

    assert_eq!(
        calls.load(Ordering::SeqCst),
        3,
        "must wait through updating=true and restart disconnect until updating=false"
    );
}

#[test]
fn window_placement_last_session_and_update_errors_persist_and_restore() {
    use crate::config::{AppConfig, SavedWindowPlacement};
    use crate::model::{AppUpdateState, SessionRow};

    let placement = rune::WindowPlacement {
        position: (120, 80),
        content_position: (120, 110),
        content_size: (1440, 900),
        scale: 1.5,
        maximized: true,
        minimized: false,
        full_screen: false,
        restore: Some(((100, 60), (1280, 820))),
        display: Some(((0, 0), (2560, 1440))),
        work_area: Some(((0, 0), (2560, 1400))),
    };

    let mut s = test_state();
    s.record_window_placement(placement);
    assert_eq!(
        s.config.window_placement,
        Some(SavedWindowPlacement::from(placement))
    );

    // Unbacked minimized or zero-size placements must not overwrite a valid saved frame.
    s.record_window_placement(rune::WindowPlacement {
        minimized: true,
        restore: None,
        content_size: (160, 28),
        ..Default::default()
    });
    assert_eq!(
        s.config.window_placement,
        Some(SavedWindowPlacement::from(placement))
    );

    // Config round-trips both placement and last_session cleanly through JSON.
    s.config.last_session = Some("ses-2".into());
    let serialized = serde_json::to_string(&s.config).expect("serialize config");
    let reloaded: AppConfig = serde_json::from_str(&serialized).expect("deserialize config");
    assert_eq!(reloaded.last_session.as_deref(), Some("ses-2"));
    assert_eq!(reloaded.window_placement, s.config.window_placement);
    let restored: rune::WindowPlacement = reloaded.window_placement.unwrap().into();
    assert_eq!(restored.position, (120, 80));
    assert_eq!(restored.restore, Some(((100, 60), (1280, 820))));
    assert!(restored.maximized);
    assert!(!restored.minimized);

    // First SessionsLoaded restores saved last_session when it exists; later refreshes do not override user navigation.
    let mut rt = new_runtime(s);
    let rows = vec![
        SessionRow {
            id: "ses-1".into(),
            title: "First".into(),
            ..Default::default()
        },
        SessionRow {
            id: "ses-2".into(),
            title: "Second".into(),
            ..Default::default()
        },
    ];
    rt.update({
        let rows = rows.clone();
        move |st, tx| nako_client_events::apply_event(st, BackendEvent::SessionsLoaded(rows), tx)
    });
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.route, ActiveRoute::Chat("ses-2".into()));

    // Navigating back to NewChat clears last_session and a subsequent refresh stays on NewChat.
    rt.update(|st, tx| st.open_new_chat(tx));
    assert_eq!(rt.state.config.last_session, None);
    rt.update(move |st, tx| nako_client_events::apply_event(st, BackendEvent::SessionsLoaded(rows), tx));
    assert_eq!(rt.state.route, ActiveRoute::NewChat);

    // Install click transitions synchronously to Installing, and an install error surfaces in banner_error.
    rt.update(|st, _| {
        st.app_update = AppUpdateState::Ready {
            version: "0.2.0".into(),
            notes: None,
            staged_path: "/tmp/nonexistent-staged".into(),
        };
        st.install_pending_updates();
    });
    assert_eq!(
        rt.state.app_update,
        AppUpdateState::Installing {
            version: "0.2.0".into(),
        }
    );
    rt.update(|st, tx| {
        nako_client_events::apply_event(st, 
            BackendEvent::AppUpdate(AppUpdateState::Error("disk locked".into())),
            tx,
        );
    });
    assert_eq!(rt.state.banner_error.as_deref(), Some("disk locked"));
}

/// Plays one finger across a phone-width window: `points` are `(x, seconds since the previous
/// point)`, lifted 8 ms after the last one. With `frame_per_touch` off, no frame runs until the
/// finger lifts, as when a quick swipe is over before the app draws again. Returns whether the
/// chat drawer ends up open.
fn drawer_after_swipe(start_open: bool, frame_per_touch: bool, points: &[(f32, f64)]) -> bool {
    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.mobile_drawer_open = start_open;
    let mut rt = Runtime::new(state, ui::view, (390.0, 800.0), Env::new(true, 1.0));
    rt.set_system_reduced_motion(true);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let y = 300.0;
    let mut at = 0.0;
    rt.touch(1, rune::TouchPhase::Started, points[0].0, y, at);
    for &(x, dt) in &points[1..] {
        if frame_per_touch {
            rt.frame(dt);
        }
        at += dt;
        rt.touch(1, rune::TouchPhase::Moved, x, y, at);
    }
    if frame_per_touch {
        rt.frame(0.008);
    }
    rt.touch(
        1,
        rune::TouchPhase::Ended,
        points[points.len() - 1].0,
        y,
        at + 0.008,
    );
    rt.frame(1.0 / 60.0);
    rt.state.mobile_drawer_open
}

#[test]
fn mobile_drawer_follows_short_flicks_and_ignores_nudges() {
    // A quick 61 pt flick that slows before the finger lifts, as a thumb does.
    let flick_right = [
        (100.0, 0.0),
        (120.0, 0.016),
        (140.0, 0.016),
        (152.0, 0.016),
        (158.0, 0.016),
        (160.0, 0.016),
        (161.0, 0.016),
    ];
    assert!(drawer_after_swipe(false, true, &flick_right));
    let flick_left = [
        (300.0, 0.0),
        (280.0, 0.016),
        (260.0, 0.016),
        (248.0, 0.016),
        (242.0, 0.016),
        (240.0, 0.016),
        (239.0, 0.016),
    ];
    assert!(!drawer_after_swipe(true, true, &flick_left));

    // A fast 14 pt nudge is too short to count as a flick.
    let nudge = [(100.0, 0.0), (112.0, 0.016), (114.0, 0.016)];
    assert!(!drawer_after_swipe(false, true, &nudge));

    // A hard 100 pt swipe that is over within a single frame.
    let hard_swipe = [(150.0, 0.0), (210.0, 0.008), (250.0, 0.008)];
    assert!(drawer_after_swipe(false, false, &hard_swipe));
    let hard_swipe_back = [(250.0, 0.0), (190.0, 0.008), (150.0, 0.008)];
    assert!(!drawer_after_swipe(true, false, &hard_swipe_back));

    // A fast swipe whose finger recoils a few points as it lifts still opens.
    let swipe_with_recoil = [(150.0, 0.0), (200.0, 0.016), (250.0, 0.016), (246.0, 0.016)];
    assert!(drawer_after_swipe(false, true, &swipe_with_recoil));

    // A slow 60 pt drag that stops before lifting is neither a flick nor far enough to commit.
    let slow_drag = [
        (100.0, 0.0),
        (120.0, 0.15),
        (140.0, 0.15),
        (160.0, 0.15),
        (160.0, 0.15),
    ];
    assert!(!drawer_after_swipe(false, true, &slow_drag));

    // Pulling the drawer most of the way out and flicking it back closes it.
    let pull_then_flick_back = [
        (50.0, 0.0),
        (150.0, 0.05),
        (250.0, 0.05),
        (230.0, 0.016),
        (200.0, 0.016),
        (170.0, 0.016),
    ];
    assert!(!drawer_after_swipe(false, true, &pull_then_flick_back));
}

#[test]
fn long_link_in_reply_wraps_inside_the_window() {
    use crate::model::{HistoryMessage, OpenSession};

    let url = "https://signin.example.test/authorize?request_uri=".to_owned() + &"AbCdEf0123456789".repeat(30);
    let mut state = test_state();
    state.screen = crate::state::Screen::Main;
    state.connected = true;
    state.linked = true;
    state.sessions_loaded = true;
    state.route = ActiveRoute::Chat("ses-link".into());
    state.current = Some(OpenSession {
        session: "ses-link".into(),
        title: "Link".into(),
        messages: vec![HistoryMessage::Assistant {
            text: format!("open this and approve it: {url}"),
            timestamp: Some(1_796_697_000.0),
            reasoning: None,
            post: None,
            ended: None,
            label: None,
            row_id: Some(600),
        }],
        ..Default::default()
    });

    let mut rt = new_runtime(state);
    rt.frame(1.0 / 60.0);
    let reply: Vec<_> = rt
        .elements()
        .into_iter()
        .filter(|e| e.text.as_deref().is_some_and(|t| t.contains("AbCdEf0123456789")))
        .collect();
    assert!(!reply.is_empty(), "reply text should render");
    for e in reply {
        assert!(
            e.rect[0] + e.rect[2] <= 1180.0,
            "reply text runs past the window edge: {:?}",
            e.rect
        );
    }
}
