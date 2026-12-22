#![forbid(unsafe_code)]

use nako_client_backend_types::{BackendCmd, BackendEvent, DesktopAction, MessageDelivery, Setting};
use nako_client_contracts as contracts;
use nako_client_contracts::{AccountSigninPrompt, AccountSigninState};
use nako_client_links::{ActiveRoute, SettingsPage};
use nako_client_model::{
    AppUpdateState, CommandNote, Live, LiveMessage, ModuleValue, OutboxDelivery, QueuedMessage,
    RunningServerUpdate, latest_mini_messages, promote_steered_message, prune_outbox,
    upsert_queued,
};
use nako_client_state::{
    AccountSignin, ActiveModal, AppState, DictationPhase, GroupDockStage, ModelConfirmState, Screen,
};
use rune::{TextEdit, Tx};
use std::collections::HashSet;
use std::sync::Arc;

fn chat_image(s: &mut AppState, url: String, bytes: Arc<[u8]>) {
    s.inflight_images.remove(&url);
    s.failed_images.remove(&url);
    #[cfg(target_arch = "wasm32")]
    if bytes.starts_with(b"GIF8") {
        s.gif_views.entry(url.clone()).or_insert_with(|| {
            std::array::from_fn(|_| nako_client_preview::html::View::new(url.as_str().into()))
        });
    }
    // Keep even older servers' full-size replies on Rune's shared image pages.
    // Scaled loads need streaming enabled to animate.
    let img = s.image_cache.load_scaled_with_limits(
        bytes,
        512.0,
        1.0,
        rune::ImageLimits::new().with_stream_animations_over(4 * 1024 * 1024),
    );
    let paused = rune::AnimationControl::new();
    paused.pause();
    s.paused_images.insert(url.clone(), img.controlled(&paused));
    s.fetched_images.insert(url, img);
}

pub fn apply_event(s: &mut AppState, event: BackendEvent, tx: &mut Tx) {
        // Events already queued on the UI thread can arrive after sign-out.
        if s.backend.is_some() && matches!(s.screen, Screen::SignIn | Screen::Connect) {
            match event {
                BackendEvent::SignInComplete { .. } | BackendEvent::SignInFailed(_)
                | BackendEvent::SignInUrl { .. } if s.signing_in => {}
                #[cfg(target_arch = "wasm32")]
                BackendEvent::PasskeyDone if s.signing_in => {}
                BackendEvent::AppUpdate(_) | BackendEvent::QuitForUpdate => {}
                _ => return,
            }
        }
        match event {
            BackendEvent::Access(generation, result) => s.access_result(generation, result, tx),
            BackendEvent::Services(generation, result) => s.services_loaded(generation, result, tx),
            BackendEvent::MeLoaded { origin, me } => {
                if let Some(old) = &s.me
                    && old.signed_in
                    && (!me.signed_in || old.role != me.role || old.account_id != me.account_id
                        || s.origin_str() != origin)
                {
                    let cookie = s.config.cookie.take();
                    s.clear_login();
                    if me.signed_in {
                        s.config.cookie = cookie;
                    }
                }
                s.config.origin = Some(origin);
                s.config.save();
                s.connected = me.connected;
                let signed_in = me.signed_in;
                if let Some(ref name) = me.name {
                    s.settings.name_input = TextEdit::new(name.clone());
                }
                s.me = Some(me);
                if !s.can_attach() {
                    s.attachments.clear();
                }
                if signed_in && matches!(s.auth_link, Some(nako_client_links::AuthLink::Desktop(_))) {
                    s.screen = Screen::ApproveDesktop;
                    s.signing_in = false;
                } else if signed_in {
                    if s.auth_link.is_some() {
                        s.finish_auth_link();
                    }
                    s.screen = Screen::Main;
                    s.signing_in = false;
                    s.auth_error = None;
                    #[cfg(target_arch = "wasm32")]
                    if let Some(result) = s.service_return.take() {
                        s.finish_service_return(result, tx);
                    }
                    if let Some(link) = s.start_link.take() {
                        s.open_address(&link, tx);
                    } else if s.route == ActiveRoute::Settings(SettingsPage::Usage) {
                        s.reload_usage();
                    }
                } else {
                    s.screen = Screen::SignIn;
                }
            }
            BackendEvent::NameSaved(name) => {
                if let Some(ref mut me) = s.me {
                    me.name = Some(name.clone());
                }
                s.settings.name_input = TextEdit::new(name);
                s.setting_result(Setting::Name, Ok(()), tx);
            }
            BackendEvent::SignedOut => {
                s.send_cmd(BackendCmd::Disconnect);
                s.clear_login();
                tx.set_title("Nako");
            }
            BackendEvent::SignInUrl { url } => {
                if let Err(err) = tx.open_url(&url) {
                    s.auth_error =
                        Some(format!("Open this link in your browser: {url} ({err})"));
                }
            }
            BackendEvent::SignInComplete { origin, cookie } => {
                s.signing_in = false;
                s.auth_error = None;
                s.config.origin = Some(origin.clone());
                s.config.cookie = Some(cookie.clone());
                s.config.save();
                s.screen = Screen::Main;
                s.send_cmd(BackendCmd::Connect {
                    origin,
                    cookie: Some(cookie),
                });
            }
            BackendEvent::SignInFailed(err) => {
                s.signing_in = false;
                s.auth_error = Some(err);
            }
            #[cfg(target_arch = "wasm32")]
            BackendEvent::PasskeyDone => {
                s.signing_in = false;
                if matches!(
                    s.auth_link,
                    Some(nako_client_links::AuthLink::Setup(_) | nako_client_links::AuthLink::SignInFailed)
                ) {
                    s.finish_auth_link();
                }
                s.screen = Screen::Main;
                let origin = s.origin_str();
                s.send_cmd(BackendCmd::Connect {
                    origin,
                    cookie: None,
                });
            }
            BackendEvent::WsLinked(linked) => {
                s.linked = linked;
                if linked {
                    s.refresh_viewer_chat();
                }
                s.machines.refresh_at = 0.0;
            }
            BackendEvent::HubConnected(build) => {
                s.connected = true;
                s.machines.refresh_at = 0.0;
                s.connection_settled = true;
                if build.is_some() {
                    s.agent = build;
                }
                s.load_modules();
                s.send_cmd(BackendCmd::RefreshSessions);
                if let ActiveRoute::Chat(ref id) = s.route {
                    s.refresh_session(id.clone());
                    s.ensure_group_overview(true);
                }
            }
            BackendEvent::HubDisconnected => {
                s.connected = false;
                s.hide_desktops();
                s.connection_settled = true;
                s.agent = None;
            }
            BackendEvent::AgentBuild(build) => {
                s.agent = Some(build);
            }
            BackendEvent::SessionsLoaded(rows) => {
                let first_load = !s.sessions_loaded;
                s.sessions = rows;
                s.resolve_mentions();
                if let Some(cur) = s.current.as_mut()
                    && matches!(&s.route, ActiveRoute::Chat(id) if id == &cur.session)
                    && let Some(row) = s.sessions.iter().find(|r| r.id == cur.session)
                {
                    cur.title = row.title.clone();
                    tx.set_title(format!("{} - Nako", row.title));
                }
                s.sessions_loaded = true;
                s.connection_settled = true;
                if first_load
                    && !s.demo_mode
                    && matches!(s.route, ActiveRoute::NewChat)
                    && let Some(saved_id) = s.config.last_session.clone()
                    && s.sessions.iter().any(|r| r.id == saved_id)
                {
                    s.open_session(saved_id, tx);
                }
                s.ensure_group_overview(false);
            }
            BackendEvent::SnoozedSessionsLoaded(rows) => {
                s.snoozed_sessions = rows;
            }
            BackendEvent::ArchivedSessionsLoaded(rows) => {
                s.archived_sessions = rows;
            }
            BackendEvent::CommandsLoaded(cmds) => {
                s.commands = cmds;
            }
            BackendEvent::MachineLoadLoaded(load) => {
                s.machine_load = load;
            }
            BackendEvent::CacheWarningsLoaded(warnings) => {
                s.cache_warnings = warnings;
            }
            BackendEvent::DefaultModelLoaded(choice) => {
                s.remember_provider_icons(choice.providers.iter().flatten().map(|p| {
                    (p.provider.as_str(), p.icon.as_deref().unwrap_or_default())
                }));
                if s.default_model.is_some() {
                    s.load_member_chat_model();
                }
                s.default_model = Some(choice);
            }
            BackendEvent::ModelPicksLoaded(picks) => {
                s.model_picks = picks;
            }
            BackendEvent::SessionLoaded {
                mut session,
                refresh,
                since,
            } => {
                let matches_route =
                    matches!(&s.route, ActiveRoute::Chat(id) if id == &session.session);
                if !matches_route {
                    return;
                }
                s.loading_session = false;
                if s.chat_running() != session.running {
                    s.refresh_chat_desktops(tx);
                }
                if let Some(live) = session.live.clone() {
                    if session.running {
                        s.live = live;
                    } else {
                        s.live = Live::default();
                        s.clear_live_tool_expansions(&session.session);
                    }
                } else if !session.running {
                    s.live = Live::default();
                    s.clear_live_tool_expansions(&session.session);
                }
                tx.set_title(format!("{} - Nako", session.title));
                if let Some(from) = since
                    && let Some(ref mut cur) = s.current
                    && cur.session == session.session
                {
                    cur.messages =
                        nako_client_model::merge_session_page(&cur.messages, session.messages, from);
                    cur.refresh_from = session
                        .refresh_from
                        .or_else(|| nako_client_model::last_row_id(&cur.messages))
                        .or(Some(from));
                    cur.merge_chat_titles(session.chat_titles);
                    cur.title = session.title;
                    cur.source = session.source;
                    cur.running = session.running;
                    cur.status = session.status;
                    cur.requests = session.requests;
                    cur.live = session.live;
                    cur.queued = session.queued;
                    cur.prs = session.prs;
                    cur.moved_to = session.moved_to;
                    prune_outbox(
                        &mut s.outbox,
                        &cur.session,
                        &cur.messages,
                        cur.queued.as_deref().unwrap_or(&[]),
                    );
                    let snapshot = cur.clone();
                    s.cache_session(snapshot);
                } else {
                    if session.refresh_from.is_none() {
                        session.refresh_from = nako_client_model::last_row_id(&session.messages);
                    }
                    prune_outbox(
                        &mut s.outbox,
                        &session.session,
                        &session.messages,
                        session.queued.as_deref().unwrap_or(&[]),
                    );
                    let snapshot = session.clone();
                    s.current = Some(session);
                    s.cache_session(snapshot);
                    if !refresh {
                        s.chat_at_bottom = true;
                        tx.settle();
                        tx.scroll_to_bottom_instant("chat-scroll");
                    }
                }
                s.sync_chat_files();
            }
            BackendEvent::OlderLoaded {
                session_id,
                before,
                older,
            } => {
                if matches!(&s.route, ActiveRoute::Chat(id) if id == &session_id) {
                    s.loading_older = false;
                }
                if let Some(ref mut cur) = s.current
                    && cur.session == session_id
                    && cur.older_cursor() == Some(before)
                {
                    if !s.chat_at_bottom {
                        let notes = s
                            .command_notes
                            .get(&session_id)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        if let Some(anchor) =
                            nako_client_model::first_anchor_block_key(&cur.messages, notes)
                        {
                            tx.keep_on_screen(anchor);
                        }
                    }
                    let prepended = older.messages.len();
                    cur.merge_chat_titles(older.chat_titles);
                    let mut merged = older.messages;
                    merged.append(&mut cur.messages);
                    cur.messages = merged;
                    if prepended > 0
                        && let Some(notes) = s.command_notes.get_mut(&session_id)
                    {
                        for note in notes {
                            note.at += prepended;
                        }
                    }
                    cur.start = if older.cursor.is_none() && older.start >= before {
                        0
                    } else {
                        older.start
                    };
                    cur.cursor = older.cursor.map(|c| if c >= before { 0 } else { c });
                    if cur.refresh_from.is_none() {
                        cur.refresh_from = nako_client_model::last_row_id(&cur.messages);
                    }
                    let snapshot = cur.clone();
                    s.cache_session(snapshot);
                    s.sync_chat_files();
                }
            }
            BackendEvent::ProcessesLoaded {
                session_id,
                processes,
            } => {
                if matches!(&s.route, ActiveRoute::Chat(id) if id == &session_id) {
                    s.processes = processes;
                }
            }
            BackendEvent::ProcessLogLoaded { process_id, output } => {
                s.modal = ActiveModal::ProcessLog {
                    pid: process_id,
                    output,
                };
            }
            BackendEvent::SessionModelLoaded { session_id, choice } => {
                s.remember_provider_icons(choice.providers.iter().flatten().map(|p| {
                    (p.provider.as_str(), p.icon.as_deref().unwrap_or_default())
                }));
                s.session_models.insert(session_id, choice);
            }
            BackendEvent::ModelConfirmationNeeded {
                session_id,
                pick,
                confirmation,
                message,
            } => {
                s.modal = ActiveModal::ModelConfirm(ModelConfirmState {
                    session_id,
                    pick,
                    confirmation,
                    message,
                });
            }
            BackendEvent::StatusChanged {
                session,
                status,
                unread,
            } => {
                if session.is_empty() {
                    s.send_cmd(BackendCmd::RefreshSessions);
                    if let Some(ref cur) = s.current
                        && !cur.running
                    {
                        s.refresh_session(cur.session.clone());
                    }
                    return;
                }
                let is_open = matches!(&s.route, ActiveRoute::Chat(id) if id == &session);
                let mut needs_group_refresh = false;
                if let Some(row) = s.sessions.iter_mut().find(|r| r.id == session) {
                    row.status = status;
                    row.finished = unread && !is_open;
                    if row.group.is_some() {
                        needs_group_refresh = true;
                    }
                } else {
                    s.send_cmd(BackendCmd::RefreshSessions);
                }
                if needs_group_refresh {
                    s.send_cmd(BackendCmd::RefreshSessions);
                }
            }
            BackendEvent::RequestAdded { session, request } => {
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                    && !cur.requests.iter().any(|r| r.id() == request.id())
                {
                    cur.requests.push(request);
                }
            }
            BackendEvent::RequestClosed { session, id } => {
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    cur.requests.retain(|r| r.id() != id);
                }
            }
            BackendEvent::Alert {
                session,
                title,
                body,
            } => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                if s.config.notifications && !rune_notify::app_focused() {
                    let mut note = rune_notify::Notification::new(
                        session.as_deref().unwrap_or("nako-alert"),
                        &title,
                    )
                    .body(&body)
                    .sound(true);
                    if let Some(ref sid) = session {
                        note = note.info("session", sid);
                    }
                    let _ = rune_notify::post(&note);
                }
                #[cfg(any(target_arch = "wasm32", target_os = "android"))]
                let _ = (session, title, body);
            }
            BackendEvent::SessionMoved { from, to } => {
                for item in &mut s.outbox {
                    if item.session == from {
                        item.session = to.clone();
                    }
                }
                s.invalidate_cached_session(&from);
                if matches!(&s.route, ActiveRoute::Chat(id) if id == &from) {
                    #[cfg(target_arch = "wasm32")]
                    nako_client_auth::web_auth::replace_page_hash(&format!("{}{to}", nako_client_links::CHAT_HREF));
                    s.open_session(to, tx);
                }
                s.send_cmd(BackendCmd::RefreshSessions);
            }
            BackendEvent::TurnStarted { session } => {
                if let Some(ref mut v) = s.desktops.viewer
                    && v.chat.session.as_deref() == Some(session.as_str())
                {
                    v.chat.live_since_request = true;
                    v.chat.running = true;
                    v.chat.live = Some(Live::default());
                }
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    cur.running = true;
                    s.refresh_chat_desktops(tx);
                    s.live = Live::default();
                    s.clear_live_tool_expansions(&session);
                    s.send_cmd(BackendCmd::LoadProcesses {
                        session: session.clone(),
                    });
                }
            }
            BackendEvent::LiveMessageUpdate { session, message } => {
                if let Some(ref mut v) = s.desktops.viewer
                    && v.chat.session.as_deref() == Some(session.as_str())
                {
                    v.chat.live_since_request = true;
                    v.chat.running = true;
                    let live = v.chat.live.get_or_insert_with(Live::default);
                    let after = live.tools.len() as u32;
                    if let Some(existing) = live.messages.iter_mut().find(|m| m.id == message.id) {
                        if existing.text != message.text {
                            existing.text = message.text.clone();
                            existing.after = Some(after);
                        }
                    } else {
                        live.messages.push(LiveMessage {
                            id: message.id.clone(),
                            text: message.text.clone(),
                            after: Some(after),
                        });
                    }
                }
                if s.current.as_ref().is_some_and(|c| c.session == session) {
                    let after = s.live.tools.len() as u32;
                    if let Some(existing) =
                        s.live.messages.iter_mut().find(|m| m.id == message.id)
                    {
                        if existing.text != message.text {
                            existing.text = message.text;
                            existing.after = Some(after);
                        }
                    } else {
                        s.live.messages.push(LiveMessage {
                            id: message.id,
                            text: message.text,
                            after: Some(after),
                        });
                    }
                }
            }
            BackendEvent::LiveToolUpdate { session, tool } => {
                if s.current.as_ref().is_some_and(|c| c.session == session) {
                    if s.desktops.session.is_some()
                        && s.desktops.active.is_none()
                        && !s.desktops.loading
                        && matches!(tool.name.as_str(), "desktop" | "browser_exec" | "tool_call")
                    {
                        s.update_desktop_preview(tx);
                    }
                    if !tool.id.is_empty() {
                        if let Some(existing) = s.live.tools.iter_mut().find(|t| t.id == tool.id)
                        {
                            *existing = tool;
                        } else {
                            s.live.tools.push(tool);
                        }
                    } else {
                        s.live.tools.push(tool);
                    }
                }
            }
            BackendEvent::MessageQueued { session, item } => {
                s.outbox
                    .retain(|o| !(o.session == session && o.id == item.id));
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    cur.running = true;
                    upsert_queued(&mut cur.queued, item);
                }
            }
            BackendEvent::MessageDelivered {
                session,
                client_id,
                delivery,
            } => match delivery {
                MessageDelivery::Stopped => {
                    s.outbox
                        .retain(|o| !(o.session == session && o.id == client_id));
                }
                MessageDelivery::Queued {
                    id,
                    text,
                    timestamp,
                } => {
                    // A queued event may already have arrived and been followed by a steer.
                    let before = s.outbox.len();
                    s.outbox
                        .retain(|o| !(o.session == session && (o.id == client_id || o.id == id)));
                    if let Some(ref mut cur) = s.current
                        && cur.session == session
                        && s.outbox.len() < before
                    {
                        cur.running = true;
                        upsert_queued(
                            &mut cur.queued,
                            QueuedMessage {
                                id,
                                text,
                                timestamp,
                                images: None,
                            },
                        );
                    }
                }
                MessageDelivery::Started { row_id, timestamp } => {
                    if let Some(item) = s
                        .outbox
                        .iter_mut()
                        .find(|o| o.session == session && o.id == client_id)
                    {
                        item.delivery = OutboxDelivery::Sent;
                        item.row_id = row_id;
                        if let Some(ts) = timestamp {
                            item.timestamp = ts;
                        }
                    }
                    if let Some(ref mut cur) = s.current
                        && cur.session == session
                    {
                        cur.running = true;
                        prune_outbox(
                            &mut s.outbox,
                            &cur.session,
                            &cur.messages,
                            cur.queued.as_deref().unwrap_or(&[]),
                        );
                    }
                }
            },
            BackendEvent::MessageSendFailed {
                session,
                client_id,
                error,
            } => {
                s.outbox
                    .retain(|o| !(o.session == session && o.id == client_id));
                s.banner_error = Some(error);
            }
            BackendEvent::SendNowFinished { session, error } => {
                s.sending_now.remove(&session);
                if let Some(error) = error {
                    s.banner_error = Some(error);
                }
            }
            BackendEvent::MessageSteered {
                session,
                id,
                row_id,
            } => {
                let fallback = s
                    .outbox
                    .iter()
                    .position(|o| o.session == session && o.id == id)
                    .map(|pos| s.outbox.remove(pos));
                if s.current.as_ref().is_some_and(|c| c.session == session) {
                    s.refresh_session(session.clone());
                    if let Some(ref mut cur) = s.current {
                        promote_steered_message(cur, &id, row_id, fallback);
                    }
                }
            }
            BackendEvent::TurnSynced {
                session,
                live,
                queued,
            } => {
                let queued_ids: HashSet<&str> = queued.iter().map(|q| q.id.as_str()).collect();
                s.outbox
                    .retain(|o| !(o.session == session && queued_ids.contains(o.id.as_str())));
                if let Some(ref mut v) = s.desktops.viewer
                    && v.chat.session.as_deref() == Some(session.as_str())
                {
                    v.chat.live_since_request = true;
                    v.chat.running = true;
                    if let Some(l) = live.clone() {
                        v.chat.live = Some(l);
                    }
                }
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    let resumed = !cur.running;
                    cur.running = true;
                    cur.queued = Some(queued);
                    if resumed {
                        s.refresh_chat_desktops(tx);
                    }
                    if let Some(l) = live {
                        s.live = l;
                    }
                }
            }
            BackendEvent::TurnCompleted { session } => {
                if let Some(ref mut v) = s.desktops.viewer
                    && v.chat.session.as_deref() == Some(session.as_str())
                {
                    v.chat.running = false;
                    s.refresh_viewer_chat();
                }
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    cur.running = false;
                    cur.queued = Some(Vec::new());
                    s.refresh_chat_desktops(tx);
                    // Keep `s.live` visible until `SessionLoaded` returns the persisted
                    // assistant reply so the reply never flashes away.
                    s.refresh_session(session.clone());
                    s.send_cmd(BackendCmd::LoadProcesses {
                        session: session.clone(),
                    });
                }
                if s.group_dock.stage == GroupDockStage::Chat
                    && s.group_dock.mini_id.as_deref() == Some(session.as_str())
                {
                    let since = s
                        .mini_threads
                        .get(&session)
                        .and_then(|c| c.refresh_from);
                    s.send_cmd(BackendCmd::LoadMiniThread {
                        session: session.clone(),
                        since,
                    });
                }
                if s.current_session_group().is_some() {
                    s.ensure_group_overview(true);
                }
            }
            BackendEvent::SessionTitleChanged { session, title } => {
                if let Some(row) = s.sessions.iter_mut().find(|r| r.id == session) {
                    row.title = title.clone();
                }
                if let Some(ref mut cur) = s.current
                    && cur.session == session
                {
                    cur.title = title.clone();
                    tx.set_title(format!("{title} - Nako"));
                }
            }
            BackendEvent::SessionCreated { session } => {
                s.send_cmd(BackendCmd::RefreshSessions);
                s.open_session(session, tx);
            }
            BackendEvent::CommandOutput { session, text } => {
                let at = s
                    .current
                    .as_ref()
                    .filter(|c| c.session == session)
                    .map(|c| c.messages.len())
                    .unwrap_or(0);
                let notes = s.command_notes.entry(session).or_default();
                let key = format!("note-{}", notes.len());
                notes.push(CommandNote { key, at, text });
                tx.scroll_to_bottom("chat-scroll");
            }
            BackendEvent::SearchResults { query, hits } => {
                if s.search_input.text.trim() == query {
                    s.search_hits = hits;
                    s.search_loading = false;
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            BackendEvent::PreviewFetched { request, bytes }
                if s.chat_files.video.as_ref().is_some_and(|v| v.waiting_for(&request)) =>
            {
                s.receive_video(bytes);
            }
            BackendEvent::PreviewFetched { request, bytes } => {
                if s.chat_files.is_thumbnail(&request) {
                    s.receive_thumbnail(request, bytes);
                } else {
                    s.receive_preview(request, bytes);
                }
            }
            BackendEvent::DownloadFailed(error) => s.download_failed(error),
            BackendEvent::ImageThumbnail { url, bytes } => chat_image(s, url, bytes.into()),
            BackendEvent::FileFetched { url, bytes } => {
                let shared: Arc<[u8]> = bytes.into();
                s.fetched_image_bytes.insert(url.clone(), shared.clone());
                chat_image(s, url, shared);
            }
            BackendEvent::FileFailed { url } => {
                s.inflight_images.remove(&url);
                s.failed_images.insert(url);
            }
            BackendEvent::GroupsLoaded(groups) => {
                s.groups = groups;
                s.resolve_mentions();
            }
            BackendEvent::GroupOverviewLoaded { group, data } => {
                s.group_overviews.insert(group, *data);
            }
            BackendEvent::GroupOverviewFailed { group, error } => {
                let _ = (group, error);
            }
            BackendEvent::GroupArchiveIdleResult { group, result } => {
                s.group_dock.archive_busy = false;
                if s
                    .current_session_group()
                    .is_some_and(|g| g.id == group)
                {
                    if result.dry_run {
                        s.group_dock.archive_preview = Some(result);
                    } else {
                        s.group_dock.archive_preview = None;
                    }
                }
            }
            BackendEvent::MiniThreadLoaded {
                session,
                opened,
                since,
            } => {
                let entry = s.mini_threads.entry(session).or_default();
                let merged = if let Some(from) = since {
                    nako_client_model::merge_session_page(&entry.messages, opened.messages, from)
                } else {
                    opened.messages
                };
                entry.messages = latest_mini_messages(merged);
                entry.refresh_from = opened
                    .refresh_from
                    .or_else(|| nako_client_model::last_row_id(&entry.messages))
                    .or(since);
                entry.running = opened.running;
                entry.live = opened.live;
                entry.loaded = true;
                entry.error = None;
            }
            BackendEvent::MiniThreadFailed { session, error } => {
                let entry = s.mini_threads.entry(session).or_default();
                entry.loaded = true;
                entry.error = Some(error);
            }
            BackendEvent::ViewerChatLoaded {
                request,
                opened,
                since,
            } => {
                s.receive_local_chat(&request, &opened.messages);
                if let Some(ref mut v) = s.desktops.viewer
                    && Arc::ptr_eq(&v.chat.request, &request)
                {
                    if let Some(from) = since {
                        v.chat.messages = nako_client_model::merge_session_page(
                            &v.chat.messages,
                            opened.messages,
                            from,
                        );
                    } else {
                        v.chat.messages = opened.messages;
                    }
                    v.chat.refresh_from = opened
                        .refresh_from
                        .or_else(|| nako_client_model::last_row_id(&v.chat.messages))
                        .or(since);
                    // A socket update can overtake the page that was already in flight.
                    if !v.chat.live_since_request {
                        v.chat.running = opened.running;
                        v.chat.live = if opened.running { opened.live } else { None };
                    }
                    v.chat.loaded = true;
                    v.chat.error = None;
                    if let Some(target) = opened.moved_to {
                        v.chat.session = Some(target);
                        s.watch_visible_chat();
                    }
                }
            }
            BackendEvent::ViewerChatFailed { request, error } => {
                if let Some(ref mut v) = s.desktops.viewer
                    && Arc::ptr_eq(&v.chat.request, &request)
                {
                    v.chat.loaded = true;
                    v.chat.error = Some(error);
                }
            }
            BackendEvent::RemoteInvalidated(kind) => match kind {
                "secrets" => s.send_cmd(BackendCmd::LoadSecrets),
                "providers" => s.send_cmd(BackendCmd::LoadProviders),
                "mcp" => s.send_cmd(BackendCmd::LoadMcp),
                "prs" => {
                    if let ActiveRoute::Chat(ref id) = s.route {
                        s.refresh_session(id.clone());
                    }
                }
                _ => {}
            },

            // Settings events
            BackendEvent::MasterPasswordStatus(configured) => s.settings.master_configured = Some(configured),
            BackendEvent::PasskeysLoaded(keys) => {
                s.settings.passkeys = keys;
                s.settings.passkeys_loaded = true;
            }
            BackendEvent::SlackJudgeLoaded(choice) => {
                s.settings.slack_judge = choice;
            }
            BackendEvent::VoiceLoaded(v) => {
                s.settings.voice = v;
            }
            BackendEvent::DictationLoaded(state) => {
                if let Some(st) = state {
                    if let Some(ref models) = st.models {
                        s.dictation.models = models.clone();
                    }
                    s.dictation.server = Some(st);
                } else {
                    s.dictation.server = None;
                    s.dictation.models.clear();
                }
            }
            BackendEvent::DictationRecordingStarted => {
                if s.dictation.phase != DictationPhase::Starting {
                    return;
                }
                s.dictation.phase = DictationPhase::Recording;
                s.dictation.elapsed_secs = 0;
                s.dictation.level = 0.0;
            }
            BackendEvent::DictationRecordingTick {
                elapsed_secs,
                level,
            } => {
                if s.dictation.phase == DictationPhase::Recording {
                    s.dictation.elapsed_secs = elapsed_secs;
                    if level != s.dictation.level {
                        s.dictation.level_falling = level < s.dictation.level;
                        s.dictation.level = level;
                    }
                }
            }
            BackendEvent::DictationTranscribing => {
                s.dictation.phase = DictationPhase::Transcribing;
                s.dictation.level = 0.0;
            }
            BackendEvent::DictationTranscript(text) => s.complete_dictation(&text, tx),
            BackendEvent::DictationCancelled => {
                if s.dictation.phase != DictationPhase::Starting {
                    s.reset_dictation();
                }
            }
            BackendEvent::DictationFailed(msg) => {
                s.reset_dictation();
                s.banner_error = Some(msg);
            }
            BackendEvent::ErrorsLoaded { page, append } => {
                s.settings.errors_loading = false;
                if append {
                    s.settings.errors.extend(page.errors);
                } else {
                    s.settings.errors = page.errors;
                }
                s.settings.errors_before = page.before;
            }
            BackendEvent::TimingsLoaded {
                session,
                page,
                append,
            } => {
                if session != s.timings_session() {
                    return;
                }
                s.settings.timings_loading = false;
                if append {
                    s.settings.timings.extend(page.turns);
                } else {
                    s.settings.timings = page.turns;
                }
                s.settings.timings_before = page.before;
            }
            BackendEvent::TurnTimelineLoaded(tl) => {
                s.settings.timeline = Some(tl);
            }
            BackendEvent::UsageLoaded { generation, provider, result } => {
                if generation != s.settings.usage_generation {
                    return;
                }
                match (provider, result) {
                    (Some(provider), result) => s.update_usage_provider(&provider, result),
                    (None, Ok(usage)) => s.load_usage_providers(usage),
                    (None, Err((status, error))) => {
                        s.settings.usage = None;
                        s.settings.usage_error = Some(if status == 404 {
                            "Unavailable on this portal.".to_owned()
                        } else {
                            error
                        });
                    }
                }
            }
            BackendEvent::UsageReset(generation, result) => {
                if generation != s.settings.usage_generation {
                    return;
                }
                let Some(key) = s.settings.usage_resetting.take() else { return };
                match result {
                    Ok(usage) => {
                        s.settings.usage_generation += 1;
                        s.settings.usage_error = None;
                        s.settings.usage = Some(usage);
                        s.setting_result(key, Ok(()), tx);
                    }
                    Err(error) => s.setting_result(key, Err(error), tx),
                }
            }
            BackendEvent::GatewayFiltersLoaded(generation, result) => {
                if generation == s.settings.context.filters_generation {
                    match result {
                        Ok(filters) => s.settings.context.set_filters(filters),
                        Err(error) => s.settings.context.filter_error = Some(error),
                    }
                }
            }
            BackendEvent::GatewayLogLoaded { generation, result, append } => {
                if generation != s.settings.log_generation || s.route != ActiveRoute::Settings(SettingsPage::Context) {
                    return;
                }
                s.settings.log_loading = false;
                let page = match result {
                    Ok(page) => page,
                    Err(error) => {
                        s.settings.page_error = Some(error);
                        return;
                    }
                };
                if let Some(sources) = page.sources {
                    s.settings.log_sources = sources;
                }
                if append {
                    s.settings.log_rows.extend(page.rows);
                } else {
                    s.settings.log_rows = page.rows;
                }
                s.settings.log_before = page.before;
            }
            BackendEvent::AccountSigninStarted(form, slug, result) => {
                if !matches!(s.modal, ActiveModal::AccountSignin { step: AccountSignin::Starting(id), .. } if id == form) {
                    if let Ok(AccountSigninPrompt::Paste { attempt, .. } | AccountSigninPrompt::Code { attempt, .. }) = result {
                        s.send_cmd(BackendCmd::CancelAccountSignin { slug, attempt });
                    }
                    return;
                }
                let mut step = match result {
                    Ok(AccountSigninPrompt::Paste { attempt, url }) => AccountSignin::Paste { attempt, url, opened: false },
                    Ok(AccountSigninPrompt::Code { attempt, verification_url, user_code, poll_interval }) => AccountSignin::Device {
                        attempt,
                        url: verification_url,
                        code: user_code,
                        interval: poll_interval.max(1) as f64,
                        poll_at: None,
                    },
                    Err(error) => AccountSignin::Failed(error),
                };
                step.schedule_poll(tx);
                // Browsers need a user gesture to open a new tab. Native Add can open the link directly.
                let open = !cfg!(target_arch = "wasm32") && slug != "antigravity" && matches!(step, AccountSignin::Paste { .. });
                s.modal = ActiveModal::AccountSignin { slug, step };
                if open { s.open_account_link(tx); }
            }
            BackendEvent::AccountSigninProgress(attempt, result) => {
                let ActiveModal::AccountSignin { step, .. } = &mut s.modal else { return };
                if step.attempt() != Some(&attempt) { return; }
                match result {
                    Ok(AccountSigninState::Done { result }) => {
                        let message = match result.outcome {
                            contracts::AccountSigninOutcome::Refreshed if !s.owner() => {
                                "Account refreshed"
                            }
                            _ => "Signed in",
                        };
                        s.confirm(message, tx);
                        s.send_cmd(BackendCmd::LoadProviders);
                        s.send_cmd(BackendCmd::LoadDefaultModel { force_refresh: true });
                        s.reload_usage();
                    }
                    Ok(AccountSigninState::Error { error }) | Err(error) => s.account_signin_failed(error),
                    Ok(AccountSigninState::Pending) => step.schedule_poll(tx),
                }
            }
            BackendEvent::ProvidersLoaded(list) => {
                if let Some(providers) = &list {
                    s.provider_icons.clear();
                    s.remember_provider_icons(providers.iter().map(|p| {
                        (p.slug.as_str(), p.icon.as_deref().unwrap_or(""))
                    }));
                }
                s.settings.providers_unavailable = list.is_none();
                s.settings.providers = list;
            }
            BackendEvent::SecretsLoaded(list) => {
                s.settings.secrets_unavailable = list.is_none();
                s.settings.secrets = list;
            }
            BackendEvent::SecretCreated(form, result) => {
                if let Ok(name) = &result {
                    s.revealed_secrets.remove(name);
                }
                if form == s.settings.form && s.settings.saving
                    && matches!(s.modal, ActiveModal::NewSecret { .. } | ActiveModal::SecretDetail { replacing: true, .. })
                {
                    s.settings.saving = false;
                    match result {
                        Ok(name) => s.finish_new_secret(name, tx),
                        Err(error) => s.settings.form_error = Some(error),
                    }
                }
            }
            BackendEvent::SecretReadFailed(name, error) => {
                if matches!(&s.modal, ActiveModal::SecretDetail { name: open, replacing: false } if *open == name) {
                    s.settings.form_error = Some(error);
                } else if !matches!(s.route, ActiveRoute::Settings(_)) {
                    s.banner_error = Some(error);
                }
            }
            BackendEvent::SecretRevealed { name, value, copy } => {
                if matches!(&s.modal, ActiveModal::SecretDetail { name: open, replacing: false } if *open == name) {
                    s.settings.form_error = None;
                }
                if copy {
                    tx.copy(value);
                    if matches!(s.modal, ActiveModal::SecretDetail { .. }) {
                        s.setting_result(Setting::CopySecret(name), Ok(()), tx);
                    }
                } else {
                    s.revealed_secrets.insert(name, value);
                }
            }
            BackendEvent::ModulesLoaded(result) => {
                match result {
                    Ok(list) => {
                        s.settings.modules_unavailable = list.is_none();
                        s.settings.modules = list;
                        tx.request_poll();
                    }
                    Err(error) => {
                        s.settings.modules_unavailable = s.settings.modules.is_none();
                        if s.route == ActiveRoute::Settings(SettingsPage::Modules) {
                            s.settings.page_error = Some(error);
                        }
                    }
                }
            }
            BackendEvent::ModuleAccountResolved(request, result) => {
                let form = &mut s.settings.module_form;
                if let Some((pending, field)) = &form.account_lookup
                    && *pending == request
                {
                    match result {
                        Ok(account) => {
                            form.values.insert(field.clone(), Some(ModuleValue::Text(account.id.clone())));
                            if let Some(accounts) = form.fields.iter_mut().find(|f| f.key == *field)
                                .and_then(|f| f.accounts.as_mut())
                            {
                                accounts.retain(|a| a.id != account.id);
                                accounts.push(account);
                            }
                        }
                        Err(error) => form.error = Some(error),
                    }
                    form.account_lookup = None;
                }
            }
            BackendEvent::ModuleSaved { form, name, list } => {
                s.settings.modules = Some(list);
                if form == s.settings.form && s.editing_module(&name) {
                    s.settings.module_form.saving = false;
                    s.confirm("Settings saved", tx);
                }
            }
            BackendEvent::ModuleSaveFailed { form, name, turning_on, error } => {
                if form.is_some_and(|id| id != s.settings.form) {
                    return;
                }
                if s.editing_module(&name) {
                    s.settings.module_form.saving = false;
                    s.settings.module_form.error = Some(error);
                } else if turning_on && matches!(s.modal, ActiveModal::None) {
                    s.open_module_settings(name, true);
                } else {
                    s.settings.page_error = Some(error);
                }
            }
            BackendEvent::McpLoaded(list) => {
                s.settings.mcp_unavailable = list.is_none();
                s.settings.mcp = list;
            }
            BackendEvent::McpCatalogLoaded(entries) => {
                s.settings.mcp_catalog = entries;
            }
            BackendEvent::McpTested { name, result } => {
                s.settings.mcp_testing.remove(&name);
                s.settings.mcp_tests.insert(name, result);
            }
            BackendEvent::Machines(result) => s.machines.loaded(result, tx),
            BackendEvent::ThisMachine { id, sharing, terminal, error } => {
                s.machines.local(id, sharing, terminal, error);
            }
            BackendEvent::MachineChange(result) => s.machines.changed(result),
            BackendEvent::DesktopVideoReady(id, pixels) => s.viewer_ready(id, pixels, tx),
            BackendEvent::DesktopReply(id, name, machine, result) => {
                s.receive_viewer(id, name, machine, result, tx)
            }
            BackendEvent::DesktopsLoaded(generation, result) => {
                if generation != s.desktops.generation {
                    return;
                }
                s.desktops.loading = false;
                if !s.desktops_visible(tx) || !s.desktops.busy.is_empty() {
                    return;
                }
                let poll = match result {
                    Ok(data) => {
                        if data.active != s.desktops.active {
                            s.desktops.position = None;
                            s.desktops.previews.clear();
                            s.desktops.minimized = false;
                        }
                        s.desktops.active = data.active;
                        s.set_desktops(data.rows);
                        let shown = s.desktops.active.is_some() && s.desktop_preview_visible();
                        if shown && s.chat_running() {
                            0.5
                        } else if shown || s.chat_running() {
                            2.0
                        } else if s.desktops.session.is_some() && s.desktops.rows.is_empty() {
                            s.desktops.refresh_at = f64::INFINITY;
                            return;
                        } else {
                            5.0
                        }
                    }
                    Err(error) => {
                        s.desktops.previews.clear();
                        s.desktops.decoding = None;
                        s.desktops.active = None;
                        s.desktops.load_error = Some(error);
                        if s.desktops.session.is_none() {
                            s.load_modules();
                            5.0
                        } else {
                            15.0
                        }
                    }
                };
                s.desktops.refresh_at = tx.clock() + poll;
                tx.wake_at(s.desktops.refresh_at);
            }
            BackendEvent::DesktopActionDone { name, action, result } => {
                s.desktops.busy.remove(&name);
                if let Err(error) = result {
                    if action == DesktopAction::Create {
                        s.desktops.rows.retain(|row| row.name != name);
                    }
                    s.desktops.error = Some(error);
                }
                s.desktops.refresh_at = 0.0;
                tx.request_poll();
            }
            BackendEvent::EnvironmentsLoaded(data) => {
                s.settings.environments = data;
                s.settings.environments_loaded = true;
            }
            BackendEvent::CustomProviderSaved(form, result) => {
                if result.is_ok() {
                    s.send_cmd(BackendCmd::LoadDefaultModel { force_refresh: false });
                }
                if form != s.settings.custom_form || !matches!(s.modal, ActiveModal::CustomProvider { .. }) {
                    return;
                }
                s.settings.custom_saving = false;
                match result {
                    Ok(()) => s.confirm("Provider saved", tx),
                    Err(msg) => s.settings.custom_error = Some(msg),
                }
            }
            BackendEvent::ProviderIconLoaded(form, res) => {
                if form != s.settings.custom_form {
                    return;
                }
                s.settings.custom_icon_loading = false;
                match res {
                    Ok(png) => {
                        use base64::Engine;
                        s.settings.custom_icon = base64::engine::general_purpose::STANDARD.encode(&png);
                        s.settings.custom_icon_image = Some(s.image_cache.load(png));
                        s.settings.custom_error = None;
                    }
                    Err(msg) => s.settings.custom_error = Some(msg),
                }
            }
            BackendEvent::FormSaved(form, result) => {
                if s.settings.form != form || !s.settings.saving { return; }
                s.settings.saving = false;
                if let Err(error) = result {
                    s.settings.form_error = Some(error);
                } else if matches!(s.modal, ActiveModal::ProviderDetail { .. }) {
                    s.confirm("API key saved", tx);
                } else if matches!(s.modal, ActiveModal::EditPreset(_)) {
                    s.confirm("Preset saved", tx);
                }
            }
            BackendEvent::SettingChanged(setting, result) => {
                if let Setting::McpTool(name, tool) = &setting
                    && result.is_err()
                    && let Some(test) = s.settings.mcp_tests.get_mut(name)
                    && let Some(tool) = test.tools.iter_mut().find(|t| t.name == *tool)
                {
                    tool.on = !tool.on;
                }
                if setting == Setting::MasterPassword && result.is_ok() {
                    s.settings.master_configured = Some(true);
                    s.edit_master_password(false);
                }
                if setting == Setting::AddServer && result.is_ok() {
                    s.settings.mcp_custom_name = TextEdit::default();
                    s.settings.mcp_custom_url = TextEdit::default();
                    s.settings.mcp_custom_cmd = TextEdit::default();
                    s.settings.mcp_custom_token = TextEdit::default();
                }
                s.setting_result(setting, result, tx);
            }

            BackendEvent::PollRequests => s.refresh_requests(),
            BackendEvent::RequestCount(seq, count) => {
                if s.owner() && seq == s.requests.seq && let Some(n) = count {
                    s.requests.pending = n;
                }
            }
            BackendEvent::RequestsLoaded(seq, result) => {
                if !s.owner() || seq != s.requests.seq { return; }
                s.requests.sending = false;
                match result {
                    Ok(inbox) => {
                        s.requests.pending = inbox.pending;
                        s.requests.error = None;
                        let pending = |id: &String| inbox.items.iter().any(|r| r.id == *id && r.decision.is_none() && !r.expired);
                        s.requests.full_asks.retain(pending);
                        s.requests.history_details.retain(|id| inbox.items.iter().any(|r| r.id == *id));
                        if s.requests.responding.as_ref().is_some_and(|id| !pending(id)) {
                            s.save_current_draft();
                        }
                        s.requests.drafts.retain(|id, _| pending(id));
                        s.requests.items = Some(inbox.items);
                        if s.route == ActiveRoute::Requests && let Some(session) = inbox.reply_session {
                            s.open_session(session, tx);
                        }
                    }
                    Err(error) => {
                        s.requests.error = Some(error);
                    }
                }
            }
            BackendEvent::RequestConversation(seq, result) => {
                if s.owner() && seq == s.requests.conversation_seq {
                    s.requests.lines = Some(result.map(|r| r.lines).unwrap_or_default());
                }
            }
            // Docs events
            BackendEvent::DocsListLoaded(list) => {
                s.docs.loading_list = false;
                s.docs.list = Some(list);
            }
            BackendEvent::DocsSearchLoaded(generation, result) => {
                if generation != s.settings.context.docs_generation || s.route != ActiveRoute::Settings(SettingsPage::Context) {
                    return;
                }
                s.docs.searching = false;
                match result {
                    Ok(res) => s.docs.search_hits = res.results,
                    Err(error) => s.settings.page_error = Some(error),
                }
            }
            BackendEvent::DocContentLoaded(doc) => {
                if s.docs.active_doc_id.as_deref() == Some(doc.doc().doc_id.as_str()) {
                    s.docs.loading_doc = false;
                    s.docs.content = Some(doc);
                }
            }

            BackendEvent::AppUpdate(update) => {
                // A delayed reset from a manual check must not clear a newer download.
                if update == AppUpdateState::Idle && s.app_update != AppUpdateState::UpToDate {
                    return;
                }
                if matches!(s.app_update, AppUpdateState::Installing { .. })
                    && let AppUpdateState::Error(ref msg) = update
                {
                    s.banner_error = Some(msg.clone());
                }
                s.app_update = update;
            }
            BackendEvent::QuitForUpdate => {
                s.save_session_state();
                tx.quit();
            }
            BackendEvent::ServerReleaseLoaded(release) => {
                match &release {
                    Some(rel) if rel.updating => {
                        s.server_release_error = None;
                        if s.running_server_update.is_none() {
                            s.running_server_update = Some(RunningServerUpdate {
                                from: rel.installed.clone().unwrap_or_default(),
                                to: rel.latest.clone(),
                            });
                        }
                    }
                    Some(rel) => {
                        s.running_server_update = None;
                        if !rel.available {
                            s.server_release_error = None;
                        }
                    }
                    None => {
                        s.running_server_update = None;
                        s.server_release_error = None;
                    }
                }
                s.server_release = release;
                if matches!(s.modal, ActiveModal::UpdateReady) && !s.any_update_ready() {
                    s.modal = ActiveModal::None;
                }
            }
            BackendEvent::ServerReleaseCheckStatus(status) => {
                s.server_release_check = status;
            }
            BackendEvent::ServerReleaseUpdateError(err) => {
                s.server_release_error = err;
            }

            BackendEvent::Error(msg) => {
                s.loading_session = false;
                s.loading_older = false;
                s.search_loading = false;
                s.settings.errors_loading = false;
                s.settings.timings_loading = false;
                s.settings.log_loading = false;
                s.docs.loading_list = false;
                s.docs.loading_doc = false;
                s.docs.searching = false;
                if matches!(s.route, ActiveRoute::Settings(_)) {
                    s.settings.page_error = Some(msg);
                } else {
                    s.banner_error = Some(msg);
                }
            }
        }
    }

