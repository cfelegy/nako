use nako_client_api as api;
use nako_client_audio::dictation::ActiveRecorder;
#[cfg(not(target_arch = "wasm32"))]
use nako_client_auth::native as auth;
#[cfg(target_arch = "wasm32")]
use nako_client_auth::{web_auth, web_push};
use nako_client_backend_types::{
    BackendBridge, BackendCmd, BackendEvent, DesktopAction, DownloadTarget, MessageDelivery,
    SessionCreds, Setting, UploadFile, sent_image_url, spawn_task,
};
#[cfg(not(target_arch = "wasm32"))]
use nako_client_backend_types::UA;
use nako_client_contracts as contracts;
use nako_client_contracts::{
    ArchiveSession, Delivery, Frame, PinSession, RenameSession, SessionEvent, SnoozeSession, Watch,
};
use nako_client_local_machines::{desktop_video, local_machines};
use nako_client_model::{
    self as model, ChatGroup, McpTestResult, OpenSession, ReleaseCheckStatus, UsageData,
};
#[cfg(not(target_arch = "wasm32"))]
use nako_client_model::AppUpdateState;
#[cfg(not(target_arch = "wasm32"))]
use nako_client_updater as updater;
#[cfg(not(target_arch = "wasm32"))]
use futures_util::SinkExt;
use futures_util::StreamExt;
#[cfg(not(target_arch = "wasm32"))]
use reqwest::header::HeaderValue;
#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;
#[cfg(not(target_arch = "wasm32"))]
use std::time::Duration;
use tokio::sync::mpsc;
#[cfg(not(target_arch = "wasm32"))]
use tokio_tungstenite::tungstenite::Message as WsMessage;
#[cfg(not(target_arch = "wasm32"))]
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

pub fn spawn_backend(emit: impl Fn(BackendEvent) + Send + Sync + 'static) -> BackendBridge {
    let (tx, rx) = mpsc::unbounded_channel();
    let emit = std::sync::Arc::new(emit);
    #[cfg(not(target_arch = "wasm32"))]
    std::thread::Builder::new()
        .name("nako-backend".into())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    emit(BackendEvent::Error(format!("Failed to start runtime: {e}")));
                    return;
                }
            };
            rt.block_on(run_worker(rx, emit));
        })
        .expect("spawn backend thread");
    #[cfg(target_arch = "wasm32")]
    wasm_bindgen_futures::spawn_local(run_worker(rx, emit));
    BackendBridge::from_sender(tx)
}

async fn upload_parts(
    files: Vec<UploadFile>,
    preview: impl Fn(usize, &str, &[u8]),
) -> Result<Vec<reqwest::multipart::Part>, String> {
    use reqwest::multipart::Part;
    let mut parts = Vec::with_capacity(files.len());
    for (i, file) in files.into_iter().enumerate() {
        let name = file.name();
        let read_error = |e: std::io::Error| format!("Could not read attachment {name}: {e}");
        let (bytes, mime) = match file {
            UploadFile::Bytes { bytes, .. } => (bytes, None),
            UploadFile::Handle(handle) => (handle.read().await.map_err(read_error)?, handle.mime().map(str::to_owned)),
            #[cfg(not(target_arch = "wasm32"))]
            UploadFile::Path(path) => (tokio::fs::read(path).await.map_err(read_error)?, None),
            #[cfg(target_arch = "wasm32")]
            UploadFile::Path(_) => return Err(format!("Could not read attachment {name}")),
        };
        preview(i, &name, &bytes);
        let mut part = Part::bytes(bytes).file_name(name);
        if let Some(mime) = mime && Part::bytes(Vec::new()).mime_str(&mime).is_ok() {
            part = part.mime_str(&mime).expect("validated mime");
        }
        parts.push(part);
    }
    Ok(parts)
}

async fn download_file(
    creds: Option<&SessionCreds>,
    url: &str,
    target: DownloadTarget,
) -> Result<(), String> {
    let creds = creds.ok_or("Not connected.")?;
    let unavailable = "Could not download this file.";
    let call = api::file_link(url).ok_or(unavailable)?;
    #[cfg(target_arch = "wasm32")]
    let req = creds.http
        .head(format!("{}{}", creds.origin, call.path()))
        .fetch_credentials_include();
    #[cfg(not(target_arch = "wasm32"))]
    let req = call.request(&creds.http, &creds.origin)?
        .timeout(Duration::from_secs(3600));
    let response = req.send().await.map_err(|_| unavailable)?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            404 => "This file is no longer available.",
            401 => "Sign in again to download this file.",
            _ => unavailable,
        }.to_owned());
    }
    #[cfg(target_arch = "wasm32")]
    {
        // Let the browser stream the GET directly to disk instead of buffering it in WASM.
        use wasm_bindgen::JsCast;
        let document = web_sys::window().and_then(|w| w.document()).ok_or(unavailable)?;
        let link: web_sys::HtmlAnchorElement = document.create_element("a")
            .map_err(web_auth::js_error)?.unchecked_into();
        link.set_href(url);
        link.set_download(&target);
        link.click();
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::io::Write;
        let mut response = response;
        let save_error = |err| format!("Could not save file: {err}");
        let mut writer = target.writer().map_err(save_error)?;
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable)? {
            writer.write_all(&chunk).map_err(save_error)?;
        }
        writer.flush().map_err(save_error)?;
    }
    Ok(())
}

async fn fetch_chat_file(
    creds: Option<&SessionCreds>,
    url: &str,
    thumbnail: bool,
) -> Option<Vec<u8>> {
    // Never send credentials to a URL supplied by message text.
    let creds = creds?;
    let req = api::file_link(url)?.request(&creds.http, &creds.origin).ok()?;
    let resp = req.send().await.ok()?.error_for_status().ok()?;
    if !thumbnail {
        return Some(resp.bytes().await.ok()?.to_vec());
    }
    // A proxy can stream a small preview without sending Content-Length.
    let limit = if resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|kind| kind.starts_with("text/html"))
    {
        8 * 1024 * 1024
    } else {
        2 * 1024 * 1024
    };
    if resp.content_length().is_some_and(|n| n > limit as u64) {
        return None;
    }
    let mut bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        if chunk.len() > limit - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

#[cfg(not(target_arch = "wasm32"))]
struct WsStop(tokio::task::AbortHandle);
#[cfg(not(target_arch = "wasm32"))]
impl WsStop {
    fn stop(self) {
        self.0.abort();
    }
}

#[cfg(target_arch = "wasm32")]
struct WsStop(tokio::sync::oneshot::Sender<()>);
#[cfg(target_arch = "wasm32")]
impl WsStop {
    fn stop(self) {
        let _ = self.0.send(());
    }
}

/// Starts the live socket, telling the portal `watch` first.
fn start_ws(
    creds: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    watch: String,
) -> (WsStop, mpsc::UnboundedSender<String>) {
    let (out_tx, out_rx) = mpsc::unbounded_channel();
    let _ = out_tx.send(watch);
    #[cfg(not(target_arch = "wasm32"))]
    let stop = WsStop(tokio::spawn(run_ws_loop(creds, out_rx, emit)).abort_handle());
    #[cfg(target_arch = "wasm32")]
    let stop = {
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
        wasm_bindgen_futures::spawn_local(run_ws_loop(creds, out_rx, stop_rx, emit));
        WsStop(stop_tx)
    };
    (stop, out_tx)
}

enum DictationWorkerMsg {
    Started {
        generation: u64,
        res: Result<ActiveRecorder, String>,
    },
    StateFetched {
        preparing: bool,
        include_models: bool,
    },
}

#[cfg(not(target_arch = "wasm32"))]
const WS_PING_EVERY: Duration = Duration::from_secs(15);
const RELEASE_POLL_IDLE_MS: u64 = 60_000;
/// Memory and CPU refresh every tick; cache hit rates every `LOAD_POLL_CACHE_EVERY` ticks.
const LOAD_POLL_MS: u64 = 15_000;
const LOAD_POLL_CACHE_EVERY: u32 = 4;
const RELEASE_POLL_UPDATING_MS: u64 = 3_000;
const RELEASE_CHECK_SHOW_MS: u64 = 3_000;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const SERVER_UPDATE_WAIT_POLL_MS: u64 = 1_500;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const SERVER_UPDATE_WAIT_MAX_SECS: u64 = 90;

enum ReleasePollWake {
    Updating { from: Option<String> },
}

async fn run_worker(
    mut rx: mpsc::UnboundedReceiver<BackendCmd>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    // Drop late responses (including socket events) from a previous login.
    let output = emit;
    let mut emit = output.clone();
    let mut active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mut owner = false;
    // Bound background tile requests without queuing the open image behind them.
    let tiles = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
    let mut creds: Option<std::sync::Arc<SessionCreds>> = None;
    let mut machines = local_machines::Machines::default();
    let mut ws_abort: Option<WsStop> = None;
    let mut ws_out: Option<mpsc::UnboundedSender<String>> = None;
    #[cfg(not(target_arch = "wasm32"))]
    let mut signin_abort: Option<tokio::task::AbortHandle> = None;
    #[cfg(not(target_arch = "wasm32"))]
    let update_busy = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    #[cfg(not(target_arch = "wasm32"))]
    let install_in_flight = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    #[cfg(not(target_arch = "wasm32"))]
    let staged_update: std::sync::Arc<tokio::sync::Mutex<Option<(String, PathBuf)>>> =
        std::sync::Arc::new(tokio::sync::Mutex::new(None));
    #[cfg(not(target_arch = "wasm32"))]
    let mut auto_updater_started = false;
    let mut release_poll_stop: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut release_poll_wake: Option<mpsc::UnboundedSender<ReleasePollWake>> = None;
    let release_check_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let release_update_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut watched_session: Option<String> = None;
    let mut is_looking = true;
    let looking_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mut load_poll_stop: Option<tokio::sync::oneshot::Sender<()>> = None;

    let (dict_tx, mut dict_rx) = mpsc::unbounded_channel::<DictationWorkerMsg>();
    let mut dictation_recorder: Option<ActiveRecorder> = None;
    let mut dictation_gen: u64 = 0;
    let dictation_tick_gen = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut dictation_transcribe_cancel: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut dictation_poll_cancel: Option<tokio::sync::oneshot::Sender<()>> = None;
    let mut dictation_poll_models = false;

    loop {
        let next_cmd = {
            let cmd_fut = std::pin::pin!(rx.recv());
            let dict_fut = std::pin::pin!(dict_rx.recv());
            match futures_util::future::select(cmd_fut, dict_fut).await {
                futures_util::future::Either::Left((Some(cmd), _)) => Some(cmd),
                futures_util::future::Either::Left((None, _)) => break,
                futures_util::future::Either::Right((Some(msg), _)) => {
                    match msg {
                        DictationWorkerMsg::Started { generation, res } => {
                            if generation != dictation_gen {
                                if let Ok(rec) = res {
                                    rec.cancel();
                                }
                            } else {
                                match res {
                                    Ok(rec) => {
                                        dictation_recorder = Some(rec);
                                        emit(BackendEvent::DictationRecordingStarted);
                                    }
                                    Err(err) => {
                                        emit(BackendEvent::DictationFailed(err));
                                    }
                                }
                            }
                        }
                        DictationWorkerMsg::StateFetched {
                            preparing,
                            include_models,
                        } => {
                            if include_models {
                                dictation_poll_models = true;
                            }
                            if preparing {
                                if dictation_poll_cancel.is_none()
                                    && let Some(c) = creds.clone()
                                {
                                    let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel();
                                    dictation_poll_cancel = Some(cancel_tx);
                                    let emit_poll = emit.clone();
                                    let dict_tx_poll = dict_tx.clone();
                                    let with_models = dictation_poll_models;
                                    spawn_task(async move {
                                        loop {
                                            if sleep_or_cancel(800, &mut cancel_rx).await {
                                                return;
                                            }
                                            let query = contracts::DictationQuery {
                                                models: with_models.then(|| "1".to_owned()),
                                            };
                                            match c.call_status(api::get_dictation(query)).await {
                                                Ok(st) => {
                                                    let still = st.is_preparing();
                                                    emit_poll(BackendEvent::DictationLoaded(Some(
                                                        st,
                                                    )));
                                                    if !still {
                                                        let _ = dict_tx_poll.send(
                                                            DictationWorkerMsg::StateFetched {
                                                                preparing: false,
                                                                include_models: false,
                                                            },
                                                        );
                                                        return;
                                                    }
                                                }
                                                Err(_) => {
                                                    let _ = dict_tx_poll.send(
                                                        DictationWorkerMsg::StateFetched {
                                                            preparing: false,
                                                            include_models: false,
                                                        },
                                                    );
                                                    return;
                                                }
                                            }
                                        }
                                    });
                                }
                            } else if let Some(tx) = dictation_poll_cancel.take() {
                                let _ = tx.send(());
                            }
                        }
                    }
                    None
                }
                futures_util::future::Either::Right((None, _)) => None,
            }
        };
        let Some(cmd) = next_cmd else {
            continue;
        };
        if matches!(cmd, BackendCmd::Connect { .. } | BackendCmd::SignOut | BackendCmd::Disconnect) {
            active.store(false, std::sync::atomic::Ordering::Release);
            machines.disconnect().await;
            active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
            let current = active.clone();
            let output = output.clone();
            emit = std::sync::Arc::new(move |event| {
                if current.load(std::sync::atomic::Ordering::Acquire) {
                    output(event);
                }
            });
        }
        match cmd {
            BackendCmd::LoadServices(generation) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = match c.call_status(api::list_services()).await {
                            Ok(data) => Ok(data.services),
                            Err((404, _)) => Ok(Vec::new()),
                            Err((401, _)) => return emit(BackendEvent::SignedOut),
                            Err(_) => Err("Couldn’t load services. Refresh to try again.".into()),
                        };
                        emit(BackendEvent::Services(generation, result));
                    });
                }
            }
            BackendCmd::Access(generation, request) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match request.run(&c).await {
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            result => emit(BackendEvent::Access(generation, result)),
                        }
                    });
                }
            }
            BackendCmd::Connect { origin, cookie } => {
                if let Some(handle) = ws_abort.take() {
                    handle.stop();
                }
                ws_out = None;
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                if let Some(tx) = dictation_poll_cancel.take() {
                    let _ = tx.send(());
                }
                dictation_poll_models = false;
                if let Some(tx) = release_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_poll_wake = None;
                if let Some(tx) = load_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                release_update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);

                let c = std::sync::Arc::new(SessionCreds::new(origin.clone(), cookie));
                creds = Some(c.clone());

                match c.call(api::get_me()).await {
                    Ok(me) => {
                        let signed_in = me.signed_in;
                        owner = matches!(me.role, None | Some(contracts::PortalRole::Owner));
                        let machine_load = me.machine_load.unwrap_or(false);
                        let account = me.account_id.clone();
                        emit(BackendEvent::MeLoaded {
                            origin: origin.clone(),
                            me,
                        });
                        if signed_in {
                            emit = machines.connect(c.clone(), account, emit);
                            let (stop, out_tx) = start_ws(
                                c.clone(),
                                emit.clone(),
                                watch_frame(watched_session.clone(), is_looking),
                            );
                            ws_abort = Some(stop);
                            ws_out = Some(out_tx);

                            spawn_initial_loads(c.clone(), emit.clone(), dict_tx.clone(), owner);
                            if !owner {
                                continue;
                            }

                            let (load_stop_tx, load_stop_rx) = tokio::sync::oneshot::channel();
                            load_poll_stop = Some(load_stop_tx);
                            spawn_task(run_load_poll(
                                c.clone(),
                                emit.clone(),
                                machine_load,
                                looking_flag.clone(),
                                load_stop_rx,
                            ));

                            let (rel_stop_tx, rel_stop_rx) = tokio::sync::oneshot::channel();
                            let (rel_wake_tx, rel_wake_rx) = mpsc::unbounded_channel();
                            release_poll_stop = Some(rel_stop_tx);
                            release_poll_wake = Some(rel_wake_tx);
                            let rel_emit = emit.clone();
                            let rel_dict_tx = dict_tx.clone();
                            let rel_update_gen = release_update_gen.clone();
                            spawn_task(async move {
                                run_server_release_poll(
                                    c,
                                    rel_emit,
                                    rel_dict_tx,
                                    rel_update_gen,
                                    rel_stop_rx,
                                    rel_wake_rx,
                                )
                                .await;
                            });
                        }
                    }
                    Err(err) if err == "401" => {
                        emit(BackendEvent::SignedOut);
                    }
                    Err(err) => {
                        emit(BackendEvent::Error(format!(
                            "Could not reach {origin}: {err}"
                        )));
                    }
                }
            }

            BackendCmd::StartSignIn { origin } => {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    if let Some(handle) = signin_abort.take() {
                        handle.abort();
                    }
                    match auth::begin_signin(&origin).await {
                        Ok(pending) => {
                            let url = pending.browser_url.clone();
                            emit(BackendEvent::SignInUrl { url });
                            let emit_done = emit.clone();
                            let origin_done = origin.clone();
                            let handle = tokio::spawn(async move {
                                match pending.finish(Duration::from_secs(300)).await {
                                    Ok(cookie) => {
                                        emit_done(BackendEvent::SignInComplete {
                                            origin: origin_done,
                                            cookie,
                                        });
                                    }
                                    Err(err) => {
                                        emit_done(BackendEvent::SignInFailed(err));
                                    }
                                }
                            });
                            signin_abort = Some(handle.abort_handle());
                        }
                        Err(err) => emit(BackendEvent::SignInFailed(err)),
                    }
                }
                #[cfg(target_arch = "wasm32")]
                {
                    let _ = origin;
                    emit(BackendEvent::SignInFailed(
                        "Sign in on Portal in this browser, then click Retry.".to_owned(),
                    ));
                }
            }

            BackendCmd::CancelSignIn => {
                #[cfg(not(target_arch = "wasm32"))]
                if let Some(handle) = signin_abort.take() {
                    handle.abort();
                }
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::PasskeySignIn { origin } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    match passkey_sign_in(&c).await {
                        Ok(()) => emit(BackendEvent::PasskeyDone),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::PasskeyCreate { origin, setup } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    let adding = setup.is_none();
                    match passkey_create(&c, setup).await {
                        Ok(()) if adding => {
                            // Registration replaces the cookie and revokes the old socket.
                            if let Some(window) = web_sys::window() {
                                web_auth::replace_page_hash("#/settings/account");
                                let _ = window.location().reload();
                            }
                        }
                        Err(e) if adding => emit(BackendEvent::Error(e)),
                        Ok(()) => emit(BackendEvent::PasskeyDone),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::ApproveDesktop { origin, link } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let c = SessionCreds::new(origin, None);
                    let body = contracts::DesktopLinkRequest {
                        challenge: link.challenge.clone(),
                    };
                    match c.call(api::link_desktop(body)).await {
                        Ok(v) => {
                            let query = url::form_urlencoded::Serializer::new(String::new())
                                .append_pair("code", &v.code)
                                .append_pair("state", &link.state)
                                .finish();
                            let target = format!("http://127.0.0.1:{}/callback?{query}", link.port);
                            if let Some(w) = web_sys::window() {
                                let _ = w.location().set_href(&target);
                            }
                        }
                        Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                        Err(e) => emit(BackendEvent::SignInFailed(e)),
                    }
                });
            }

            BackendCmd::RefreshSessions => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::sessions()).await {
                            Ok(rows) => emit(BackendEvent::SessionsLoaded(rows)),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                        if owner && let Ok(rows) = c
                            .call(api::snoozed_sessions())
                            .await
                        {
                            emit(BackendEvent::SnoozedSessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::LoadArchivedSessions => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Ok(rows) = c
                            .call(api::archived_sessions())
                            .await
                        {
                            emit(BackendEvent::ArchivedSessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::LoadSession { id, refresh, since } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let since = since.filter(|&s| s > 0);
                        match fetch_session_page(&c, &id, since).await {
                            Ok(OpenSession { moved_to: Some(to), .. }) if to != id => {
                                emit(BackendEvent::SessionMoved { from: id, to });
                                return;
                            }
                            Ok(session) => emit(BackendEvent::SessionLoaded {
                                session,
                                refresh,
                                since,
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                        if owner && !refresh {
                            if let Ok(choice) = c.call(api::get_session_model(&id)).await {
                                emit(BackendEvent::SessionModelLoaded {
                                    session_id: id.clone(),
                                    choice: choice.into(),
                                });
                            }
                            if let Ok(procs) = c.call(api::list_processes(&id)).await {
                                emit(BackendEvent::ProcessesLoaded {
                                    session_id: id,
                                    processes: procs,
                                });
                            }
                        }
                    });
                }
            }

            BackendCmd::LoadOlder { id, before } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let query = contracts::PageQuery {
                            paging: Some("row".into()), since: None, before: Some(before.to_string()),
                        };
                        match c.call(api::open_session(&id, query)).await {
                            Ok(older) => emit(BackendEvent::OlderLoaded {
                                session_id: id,
                                before,
                                older,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadProcesses { session } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Ok(processes) = c.call(api::list_processes(&session)).await {
                            emit(BackendEvent::ProcessesLoaded {
                                session_id: session,
                                processes,
                            });
                        }
                    });
                }
            }

            BackendCmd::LoadProcessLog {
                session,
                process_id,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::get_process_log(&session, &process_id)).await {
                            Ok(log) => {
                                emit(BackendEvent::ProcessLogLoaded {
                                    process_id,
                                    output: log.lines,
                                });
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Relink => {
                if let Some(c) = creds.clone()
                    && let Some(old) = ws_abort.take()
                {
                    old.stop();
                    emit(BackendEvent::WsLinked(false));
                    let (stop, out_tx) = start_ws(
                        c,
                        emit.clone(),
                        watch_frame(watched_session.clone(), is_looking),
                    );
                    ws_abort = Some(stop);
                    ws_out = Some(out_tx);
                }
            }

            BackendCmd::Watch { session, looking } => {
                watched_session = session.clone();
                is_looking = looking;
                looking_flag.store(looking, std::sync::atomic::Ordering::Release);
                if let Some(ref tx) = ws_out {
                    let _ = tx.send(watch_frame(session, looking));
                }
            }

            BackendCmd::SendMessage {
                session,
                text,
                files,
                model,
                temporary,
                client_id,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let parts = upload_parts(files, |i, name, bytes| {
                            let url = sent_image_url(&client_id, i, name);
                            if session.is_some() && model::is_image_path(&url) {
                                emit(BackendEvent::FileFetched { url, bytes: bytes.to_vec() });
                            }
                        }).await;
                        let parts = match parts {
                            Ok(parts) => parts,
                            Err(error) => {
                                if let Some(session) = session {
                                    emit(BackendEvent::MessageSendFailed { session, client_id, error });
                                } else {
                                    emit(BackendEvent::Error(error));
                                }
                                return;
                            }
                        };
                        if let Some(session) = session {
                            let body = contracts::SendMessage { text: text.clone(), id: Some(client_id.clone()) };
                            match c.call_status(api::send_message(&session, body, parts)).await {
                                Ok(ack) => {
                                    let delivery = match ack {
                                        Delivery::Stopped => MessageDelivery::Stopped,
                                        Delivery::Queued { id, timestamp } => {
                                            MessageDelivery::Queued { id, text, timestamp }
                                        }
                                        Delivery::Started { row_id, timestamp, .. } => {
                                            MessageDelivery::Started { row_id, timestamp }
                                        }
                                        Delivery::Sent => MessageDelivery::Started {
                                            row_id: None,
                                            timestamp: None,
                                        },
                                    };
                                    emit(BackendEvent::MessageDelivered { session, client_id, delivery });
                                }
                                Err((401, _)) => emit(BackendEvent::SignedOut),
                                Err((_, error)) => emit(BackendEvent::MessageSendFailed {
                                    session, client_id, error,
                                }),
                            }
                        } else {
                            let body = contracts::CreateChat { text, model, temporary: temporary.then_some(true) };
                            match c.call_status(api::create_session(body, parts)).await {
                                Ok(created) => emit(BackendEvent::SessionCreated {
                                    session: created.into_session(),
                                }),
                                Err((401, _)) => emit(BackendEvent::SignedOut),
                                Err((_, error)) => emit(BackendEvent::Error(error)),
                            }
                        }
                    });
                }
            }

            BackendCmd::RunCommand { session, text } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::SessionCommand { text };
                        match c.call(api::run_command(&session, body)).await {
                            Ok(result) => {
                                let out = result.output.unwrap_or_default();
                                if !out.is_empty() {
                                    emit(BackendEvent::CommandOutput { session, text: out });
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SendNow { session, id, timestamp } => {
                let c = creds.clone();
                let emit = emit.clone();
                spawn_task(async move {
                    let error = if let Some(c) = c {
                        c.call(api::send_now(&session, contracts::SendNow { id, timestamp })).await.err()
                    } else {
                        Some("Not connected".into())
                    };
                    emit(BackendEvent::SendNowFinished { session, error });
                });
            }

            BackendCmd::StopTurn { session } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::stop_session(&session)).await {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::AnswerRequest { request_id, result } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::AnswerRequest { result };
                        if let Err(e) = c.call(api::answer_request(&request_id, body)).await {
                            emit(BackendEvent::Error(e));
                        }
                    });
                }
            }

            BackendCmd::PinSession { session, pinned } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c
                            .call(api::pin_session(&session, PinSession { pinned }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.call(api::sessions()).await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::DeleteSession(session) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::delete_session(&session)).await {
                            emit(BackendEvent::Error(e));
                        }
                        // After a failure too, so the chat comes back to the list.
                        if let Ok(rows) = c.call(api::sessions()).await {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                        if owner && let Ok(rows) = c.call(api::snoozed_sessions()).await {
                            emit(BackendEvent::SnoozedSessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::ArchiveSession { session, archived } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c
                            .call(api::archive_session(&session, ArchiveSession { archived }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) =
                                c.call(api::sessions()).await
                            {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if owner && let Ok(rows) = c
                                .call(api::snoozed_sessions())
                                .await
                            {
                                emit(BackendEvent::SnoozedSessionsLoaded(rows));
                            }
                        }
                    });
                }
            }

            BackendCmd::SnoozeSession { session, until } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c
                            .call(api::snooze_session(&session, SnoozeSession { until }))
                            .await
                        {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) =
                                c.call(api::sessions()).await
                            {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if let Ok(rows) = c
                                .call(api::snoozed_sessions())
                                .await
                            {
                                emit(BackendEvent::SnoozedSessionsLoaded(rows));
                            }
                        }
                    });
                }
            }

            BackendCmd::RenameSession { session, title } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::rename_session(&session, RenameSession { title })).await
                        {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.call(api::sessions()).await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::LoadSessionModel(session_id) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.default_model_lock.lock().await;
                        match c.call(api::get_session_model(&session_id)).await {
                            Ok(choice) => emit(BackendEvent::SessionModelLoaded {
                                session_id,
                                choice: choice.into(),
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetSessionModel { session, pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.default_model_lock.lock().await;
                        match c.call(api::set_session_model(&session, pick.clone())).await {
                            Ok(contracts::SessionModelResult::ModelConfirmation(prompt)) => {
                                emit(BackendEvent::ModelConfirmationNeeded {
                                    session_id: session,
                                    pick,
                                    confirmation: prompt.confirmation,
                                    message: prompt.message,
                                });
                            }
                            Ok(contracts::SessionModelResult::SessionModel(choice)) => emit(BackendEvent::SessionModelLoaded {
                                session_id: session,
                                choice: choice.into(),
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDefaultModel { force_refresh } => {
                if let Some(c) = creds.clone() {
                    spawn_default_model_load(c, emit.clone(), force_refresh);
                }
            }

            BackendCmd::SetDefaultModel { pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.default_model_lock.lock().await;
                        match c.call(api::set_model(pick)).await {
                            Ok(choice) => emit(BackendEvent::DefaultModelLoaded(choice.into())),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RefreshModelPicks => {
                if let Some(c) = creds.clone() {
                    spawn_model_picks_load(c, emit.clone());
                }
            }

            BackendCmd::ToggleModelFavorite(route) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.model_picks_lock.lock().await;
                        match c.call(api::toggle_model_favorite(route)).await {
                            Ok(picks) => emit(BackendEvent::ModelPicksLoaded(picks)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SaveModelPreset { form, preset } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.model_picks_lock.lock().await;
                        match c.call(api::save_model_preset(preset.into())).await {
                            Ok(picks) => {
                                emit(BackendEvent::ModelPicksLoaded(picks));
                                emit(BackendEvent::FormSaved(form, Ok(())));
                            }
                            Err(e) => emit(BackendEvent::FormSaved(form, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::RemoveModelPreset { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let _guard = c.model_picks_lock.lock().await;
                        match c.call(api::remove_model_preset(&id)).await {
                            Ok(picks) => emit(BackendEvent::ModelPicksLoaded(picks)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::Search { query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let call = api::search_chats(contracts::SearchQuery {
                        q: Some(query.clone()),
                    });
                    spawn_task(async move {
                        match c.call(call).await {
                            Ok(hits) => emit(BackendEvent::SearchResults { query, hits }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::FetchPreview {
                url,
                request,
                thumbnail,
            } => {
                let creds = creds.clone();
                let emit = emit.clone();
                spawn_task(async move {
                    let bytes = fetch_chat_file(creds.as_deref(), &url, thumbnail).await;
                    emit(BackendEvent::PreviewFetched { request, bytes });
                });
            }

            BackendCmd::DownloadFile { url, target } => {
                let creds = creds.clone();
                let emit = emit.clone();
                spawn_task(async move {
                    if let Err(error) = download_file(creds.as_deref(), &url, target).await {
                        emit(BackendEvent::DownloadFailed(error));
                    }
                });
            }

            BackendCmd::FetchFile { url } => {
                let creds = creds.clone();
                let emit = emit.clone();
                let tiles = tiles.clone();
                let active = active.clone();
                spawn_task(async move {
                    let Ok(_permit) = tiles.acquire().await else { return };
                    if !active.load(std::sync::atomic::Ordering::Acquire) {
                        return;
                    }
                    let thumb = format!("{url}&thumbnail=1");
                    if let Some(bytes) = fetch_chat_file(creds.as_deref(), &thumb, true).await {
                        emit(BackendEvent::ImageThumbnail { url, bytes });
                    } else if let Some(bytes) = fetch_chat_file(creds.as_deref(), &url, false).await {
                        // Older servers and animated images need client-side scaling.
                        emit(BackendEvent::FileFetched { url, bytes });
                    } else {
                        emit(BackendEvent::FileFailed { url });
                    }
                });
            }

            BackendCmd::SignOut | BackendCmd::Disconnect => {
                watched_session = None;
                if let Some(handle) = ws_abort.take() {
                    handle.stop();
                }
                ws_out = None;
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                if let Some(tx) = dictation_poll_cancel.take() {
                    let _ = tx.send(());
                }
                dictation_poll_models = false;
                if let Some(tx) = release_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_poll_wake = None;
                if let Some(tx) = load_poll_stop.take() {
                    let _ = tx.send(());
                }
                release_check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                release_update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                if let Some(c) = creds.take() && matches!(cmd, BackendCmd::SignOut) {
                    if c.call(api::logout()).await.is_ok() {
                        #[cfg(target_arch = "wasm32")]
                        notify_login_changed();
                    }
                }
            }

            // ── Groups ──────────────────────────────────────────────────────
            BackendCmd::LoadGroups => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::list_groups()).await {
                            Ok(groups) => emit(BackendEvent::GroupsLoaded(
                                groups.into_iter().map(ChatGroup::from).collect(),
                            )),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadGroupOverview { group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::get_group(&group)).await {
                            Ok(data) => emit(BackendEvent::GroupOverviewLoaded {
                                group,
                                data: Box::new(data),
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(error) => emit(BackendEvent::GroupOverviewFailed { group, error }),
                        }
                    });
                }
            }

            BackendCmd::ArchiveIdleInGroup { group, dry_run } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::GroupArchiveIdle {
                            sessions: None,
                            dry_run: Some(dry_run),
                        };
                        match c.call(api::archive_idle_in_group(&group, body)).await {
                            Ok(result) => {
                                emit(BackendEvent::GroupArchiveIdleResult {
                                    group: group.clone(),
                                    result,
                                });
                                if !dry_run {
                                    if let Ok(data) = c.call(api::get_group(&group)).await {
                                        emit(BackendEvent::GroupOverviewLoaded {
                                            group,
                                            data: Box::new(data),
                                        });
                                    }
                                    if let Ok(rows) =
                                        c.call(api::sessions()).await
                                    {
                                        emit(BackendEvent::SessionsLoaded(rows));
                                    }
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadMiniThread { session, since } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let since = since.filter(|&s| s > 0);
                        match fetch_session_page(&c, &session, since).await {
                            Ok(opened) => emit(BackendEvent::MiniThreadLoaded {
                                session,
                                opened: Box::new(opened),
                                since,
                            }),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(error) => emit(BackendEvent::MiniThreadFailed { session, error }),
                        }
                    });
                }
            }

            BackendCmd::LoadViewerChat { session, since, request } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let since = since.filter(|&s| s > 0);
                        match fetch_session_page(&c, &session, since).await {
                            Ok(opened) => {
                                emit(BackendEvent::ViewerChatLoaded {
                                    request,
                                    opened: Box::new(opened),
                                    since,
                                });
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(error) => emit(BackendEvent::ViewerChatFailed { request, error }),
                        }
                    });
                }
            }

            BackendCmd::SendMiniMessage {
                session,
                group,
                text,
                files,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let mut parts = Vec::new();
                        for file in files {
                            match file {
                                UploadFile::Bytes { name, bytes } => {
                                    let part =
                                        reqwest::multipart::Part::bytes(bytes).file_name(name);
                                    parts.push(part);
                                }
                                UploadFile::Handle(handle) => match handle.read().await {
                                    Ok(bytes) => {
                                        let name = if handle.name().is_empty() {
                                            "attachment".to_owned()
                                        } else {
                                            handle.name().to_owned()
                                        };
                                        let part = reqwest::multipart::Part::bytes(bytes)
                                            .file_name(name);
                                        parts.push(part);
                                    }
                                    Err(e) => {
                                        emit(BackendEvent::Error(format!(
                                            "Could not read attachment {}: {e}",
                                            handle.name()
                                        )));
                                        return;
                                    }
                                },
                                UploadFile::Path(path) => {
                                    #[cfg(not(target_arch = "wasm32"))]
                                    if let Ok(bytes) = tokio::fs::read(&path).await {
                                        let name = path
                                            .file_name()
                                            .and_then(|n| n.to_str())
                                            .unwrap_or("attachment")
                                            .to_owned();
                                        let part =
                                            reqwest::multipart::Part::bytes(bytes).file_name(name);
                                        parts.push(part);
                                    }
                                    #[cfg(target_arch = "wasm32")]
                                    let _ = path;
                                }
                            }
                        }
                        let body = contracts::SendMessage { text, id: None };
                        match c.call_status(api::send_message(&session, body, parts)).await {
                            Ok(_) => {
                                if let Ok(opened) =
                                    fetch_session_page(&c, &session, None).await
                                {
                                    emit(BackendEvent::MiniThreadLoaded {
                                        session,
                                        opened: Box::new(opened),
                                        since: None,
                                    });
                                }
                                if let Ok(data) = c.call(api::get_group(&group)).await {
                                    emit(BackendEvent::GroupOverviewLoaded {
                                        group,
                                        data: Box::new(data),
                                    });
                                }
                            }
                            Err((401, _)) => emit(BackendEvent::SignedOut),
                            Err((_, error)) => emit(BackendEvent::Error(error)),
                        }
                    });
                }
            }

            BackendCmd::CreateGroup {
                name,
                assign_session,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::CreateGroup {
                            name,
                            ..Default::default()
                        };
                        match c.call(api::create_group(body)).await {
                            Ok(made) => {
                                if let Some(session) = assign_session {
                                    let body = contracts::SetSessionGroup {
                                        group: Some(made.id),
                                    };
                                    if let Err(e) =
                                        c.call(api::set_session_group(&session, body)).await
                                    {
                                        emit(BackendEvent::Error(e));
                                    }
                                }
                                if let Ok(rows) =
                                    c.call(api::sessions()).await
                                {
                                    emit(BackendEvent::SessionsLoaded(rows));
                                }
                                if let Ok(groups) = c.call(api::list_groups()).await {
                                    emit(BackendEvent::GroupsLoaded(
                                        groups.into_iter().map(ChatGroup::from).collect(),
                                    ));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetSessionGroup { session, group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::SetSessionGroup { group };
                        if let Err(e) = c.call(api::set_session_group(&session, body)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.call(api::sessions()).await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::UpdateGroup { group, body } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::update_group(&group, body)).await {
                            emit(BackendEvent::Error(e));
                        } else {
                            if let Ok(rows) = c.call(api::sessions()).await {
                                emit(BackendEvent::SessionsLoaded(rows));
                            }
                            if let Ok(data) = c.call(api::get_group(&group)).await {
                                emit(BackendEvent::GroupOverviewLoaded {
                                    group,
                                    data: Box::new(data),
                                });
                            }
                        }
                    });
                }
            }

            BackendCmd::DeleteGroup { group } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::remove_group(&group)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(rows) =
                            c.call(api::sessions()).await
                        {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            BackendCmd::ArchiveGroup { group, sessions } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        for session in sessions {
                            let _ = c
                                .call(api::archive_session(&session, ArchiveSession { archived: true }))
                                .await;
                        }
                        let _ = c.call(api::remove_group(&group)).await;
                        if let Ok(rows) = c.call(api::sessions()).await {
                            emit(BackendEvent::SessionsLoaded(rows));
                        }
                    });
                }
            }

            // ── Settings: General / Account / Nako ──────────────────────────
            BackendCmd::SetName { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .call(api::set_owner_name(contracts::SetOwnerName { name }))
                            .await
                        {
                            Ok(v) => {
                                emit(BackendEvent::NameSaved(v.name));
                            }
                            Err(e) => emit(BackendEvent::SettingChanged(Setting::Name, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::LoadMasterPassword => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::master_password_status()).await {
                            Ok(status) => emit(BackendEvent::MasterPasswordStatus(status.configured)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }
            BackendCmd::SetMasterPassword(body) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::set_master_password(body)).await.map(|_| ());
                        emit(BackendEvent::SettingChanged(Setting::MasterPassword, result));
                    });
                }
            }
            BackendCmd::LoadPasskeys => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::list_passkeys()).await {
                            Ok(keys) => emit(BackendEvent::PasskeysLoaded(keys)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            #[cfg(target_arch = "wasm32")]
            BackendCmd::EnablePush => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        emit(BackendEvent::SettingChanged(Setting::Notifications, enable_push(&c).await));
                    });
                }
            }

            #[cfg(target_os = "android")]
            BackendCmd::TestWake => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::test_wake()).await;
                        emit(BackendEvent::SettingChanged(Setting::Notifications, result.map(|_| ())));
                    });
                }
            }

            BackendCmd::RemovePasskey { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::remove_passkey(&id)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(keys) = c.call(api::list_passkeys()).await {
                            emit(BackendEvent::PasskeysLoaded(keys));
                        }
                    });
                }
            }

            BackendCmd::LoadSlackJudge => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::get_slack_judge()).await {
                            Ok(choice) => emit(BackendEvent::SlackJudgeLoaded(Some(choice.into()))),
                            Err((404, _)) => emit(BackendEvent::SlackJudgeLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetSlackJudge { pick } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::SlackJudgeUpdate::ModelSelection(pick);
                        match c.call(api::set_slack_judge(body)).await {
                            Ok(choice) => emit(BackendEvent::SlackJudgeLoaded(Some(choice.into()))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadVoice => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::get_voice()).await {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err((404, _)) => emit(BackendEvent::VoiceLoaded(None)),
                            Err((_, _)) => emit(BackendEvent::VoiceLoaded(None)),
                        }
                    });
                }
            }

            BackendCmd::SetVoiceActive { id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .call(api::set_voice_active(contracts::VoiceActive { active: id }))
                            .await
                        {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetVoiceSpeed { speed } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .call(api::set_voice_speed(contracts::VoiceSpeed { speed }))
                            .await
                        {
                            Ok(v) => emit(BackendEvent::VoiceLoaded(Some(v))),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadDictation { include_models } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let dict_tx = dict_tx.clone();
                    spawn_task(async move {
                        let query = contracts::DictationQuery {
                            models: include_models.then(|| "1".to_owned()),
                        };
                        match c.call_status(api::get_dictation(query)).await {
                            Ok(st) => {
                                let preparing = st.is_preparing();
                                emit(BackendEvent::DictationLoaded(Some(st)));
                                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                                    preparing,
                                    include_models,
                                });
                            }
                            Err((404, _)) => emit(BackendEvent::DictationLoaded(None)),
                            Err((_, _)) => emit(BackendEvent::DictationLoaded(None)),
                        }
                    });
                }
            }

            BackendCmd::UpdateDictation { update } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let dict_tx = dict_tx.clone();
                    spawn_task(async move {
                        match c.call(api::update_dictation(update)).await {
                            Ok(st) => {
                                let preparing = st.is_preparing();
                                emit(BackendEvent::DictationLoaded(Some(st)));
                                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                                    preparing,
                                    include_models: false,
                                });
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StartDictation => {
                dictation_gen = dictation_gen.wrapping_add(1);
                let generation = dictation_gen;
                dictation_tick_gen.store(generation, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                let dict_tx_start = dict_tx.clone();
                let emit_tick = emit.clone();
                let tick_gen = dictation_tick_gen.clone();
                spawn_task(async move {
                    let on_tick: std::sync::Arc<dyn Fn(u32, f32) + Send + Sync> =
                        std::sync::Arc::new(move |elapsed_secs, level| {
                            if tick_gen.load(std::sync::atomic::Ordering::Acquire) == generation {
                                emit_tick(BackendEvent::DictationRecordingTick {
                                    elapsed_secs,
                                    level,
                                });
                            }
                        });
                    let res = ActiveRecorder::start(on_tick).await;
                    let _ = dict_tx_start.send(DictationWorkerMsg::Started { generation, res });
                });
            }

            BackendCmd::CancelDictation => {
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(rec) = dictation_recorder.take() {
                    rec.cancel();
                }
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                emit(BackendEvent::DictationCancelled);
            }

            BackendCmd::FinishDictation => {
                let Some(rec) = dictation_recorder.take() else {
                    emit(BackendEvent::DictationCancelled);
                    continue;
                };
                dictation_gen = dictation_gen.wrapping_add(1);
                dictation_tick_gen.store(dictation_gen, std::sync::atomic::Ordering::Release);
                if let Some(tx) = dictation_transcribe_cancel.take() {
                    let _ = tx.send(());
                }
                let Some(c) = creds.clone() else {
                    rec.cancel();
                    emit(BackendEvent::DictationFailed("Not connected to Portal".to_owned()));
                    continue;
                };
                emit(BackendEvent::DictationTranscribing);
                let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
                dictation_transcribe_cancel = Some(cancel_tx);
                let emit_done = emit.clone();
                spawn_task(async move {
                    let work = async move {
                        let wav = rec.finish().await?;
                        c.call_timeout(api::transcribe(wav), Some(120)).await
                    };
                    let work = std::pin::pin!(work);
                    let cancel = std::pin::pin!(cancel_rx);
                    if let futures_util::future::Either::Left((res, _)) =
                        futures_util::future::select(work, cancel).await
                    {
                        match res {
                            Ok(done) => emit_done(BackendEvent::DictationTranscript(done.transcript)),
                            Err(e) if e == "401" => emit_done(BackendEvent::SignedOut),
                            Err(e) => emit_done(BackendEvent::DictationFailed(e)),
                        }
                    }
                });
            }

            BackendCmd::TranscribeWav { wav } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        emit(BackendEvent::DictationTranscribing);
                        match c.call_timeout(api::transcribe(wav), Some(120)).await {
                            Ok(done) => emit(BackendEvent::DictationTranscript(done.transcript)),
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::DictationFailed(e)),
                        }
                    });
                }
            }

            // ── Settings: Errors / Timings / Usage / Logs ───────────────────
            BackendCmd::LoadErrors { before, shell } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = before.is_some();
                    spawn_task(async move {
                        let query = contracts::ErrorsQuery {
                            before: before.map(|b| b.to_string()),
                            shell: (!shell).then(|| "0".to_owned()),
                        };
                        match c.call(api::list_errors(query)).await {
                            Ok(page) => emit(BackendEvent::ErrorsLoaded { page, append }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadTimings { session, before } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = before.is_some();
                    spawn_task(async move {
                        let query = contracts::TimingsQuery {
                            session: session.clone(),
                            before: before.map(|b| b.to_string()),
                        };
                        match c.call(api::list_timings(query)).await {
                            Ok(page) => emit(BackendEvent::TimingsLoaded {
                                session,
                                page,
                                append,
                            }),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadTurnTimeline { turn_id } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::get_turn_timeline(&turn_id.to_string())).await {
                            Ok(tl) => emit(BackendEvent::TurnTimelineLoaded(tl)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadUsage { generation, provider } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let query = contracts::UsageQuery {
                            provider: Some(provider.clone().unwrap_or_else(|| "list".to_owned())),
                        };
                        let result = c.call_status(api::get_usage(query)).await;
                        emit(BackendEvent::UsageLoaded { generation, provider, result });
                    });
                }
            }

            BackendCmd::RedeemUsageReset {
                generation,
                provider,
                account,
                grant,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::UsageResetRequest {
                            provider,
                            account: Some(account),
                            force: Some(true),
                            grant: (!grant.is_empty()).then_some(grant),
                        };
                        let result = c.call(api::reset_usage(body)).await.map(|reset| UsageData {
                            providers: reset.providers,
                        });
                        emit(BackendEvent::UsageReset(generation, result));
                    });
                }
            }

            BackendCmd::LoadGatewayFilters(generation) => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::get_gateway_filters()).await;
                        emit(BackendEvent::GatewayFiltersLoaded(generation, result));
                    });
                }
            }
            BackendCmd::LoadGatewayLog { generation, query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let append = query.before.is_some();
                    spawn_task(async move {
                        let result = c.call(api::get_gateway_log(query)).await;
                        emit(BackendEvent::GatewayLogLoaded { generation, result, append });
                    });
                }
            }

            // ── Settings: Providers, Secrets, MCP, Desktops, Environments ───
            BackendCmd::LoadProviders => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::get_providers()).await {
                            Ok(list) => emit(BackendEvent::ProvidersLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::ProvidersLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StartAccountSignin { form, slug } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::AccountSigninStart { target: None };
                        let result = c.call(api::start_account_signin(&slug, body)).await;
                        emit(BackendEvent::AccountSigninStarted(form, slug, result));
                    });
                }
            }
            BackendCmd::PollAccountSignin { slug, attempt } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::get_account_signin(&slug, &attempt)).await;
                        emit(BackendEvent::AccountSigninProgress(attempt, result));
                    });
                }
            }
            BackendCmd::FinishAccountSignin { slug, attempt, code } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::AccountSigninCode { code };
                        let call = api::finish_account_signin(&slug, &attempt, body);
                        let result = c.call_timeout(call, Some(100)).await
                            .map(|result| contracts::AccountSigninState::Done { result });
                        emit(BackendEvent::AccountSigninProgress(attempt, result));
                    });
                }
            }
            BackendCmd::CancelAccountSignin { slug, attempt } => {
                if let Some(c) = creds.clone() {
                    spawn_task(async move {
                        let _ = c.call(api::cancel_account_signin(&slug, &attempt)).await;
                    });
                }
            }
            BackendCmd::SetProviderKey { form, slug, value } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c
                            .call(api::set_provider_key(&slug, contracts::ProviderKey { value }))
                            .await
                        {
                            Ok(_) => {
                                emit(BackendEvent::FormSaved(form, Ok(())));
                                if !owner {
                                    spawn_default_model_load(c.clone(), emit.clone(), true);
                                }
                                if let Ok(list) = c.call(api::get_providers()).await {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::FormSaved(form, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::RemoveProviderKey { slug } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::remove_provider_key(&slug)).await {
                            Ok(_) => {
                                if !owner || slug.starts_with("custom-") {
                                    spawn_default_model_load(c.clone(), emit.clone(), false);
                                }
                                if let Ok(list) = c.call(api::get_providers()).await {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SaveCustomProvider { form, body } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::save_custom_provider(body)).await {
                            Ok(_) => {
                                emit(BackendEvent::CustomProviderSaved(form, Ok(())));
                                if let Ok(list) = c.call(api::get_providers()).await {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::CustomProviderSaved(form, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::LoadProviderIcon { form, handle } => {
                let emit = emit.clone();
                spawn_task(async move {
                    let res = match handle.read().await {
                        Ok(bytes) => model::provider_icon_png(&bytes),
                        Err(e) => Err(format!("Could not read the file: {e}")),
                    };
                    emit(BackendEvent::ProviderIconLoaded(form, res));
                });
            }

            BackendCmd::RemoveProviderAccount { slug, account } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::remove_provider_account(&slug, &account)).await {
                            Ok(_) => {
                                if !owner {
                                    spawn_default_model_load(c.clone(), emit.clone(), false);
                                }
                                if let Ok(list) = c.call(api::get_providers()).await {
                                    emit(BackendEvent::ProvidersLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadSecrets => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::list_secrets()).await {
                            Ok(list) => emit(BackendEvent::SecretsLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::SecretsLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::RevealSecret { name, copy } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::get_secret(&name)).await {
                            Ok(secret) => emit(BackendEvent::SecretRevealed {
                                name,
                                value: secret.value,
                                copy,
                            }),
                            Err(e) => emit(BackendEvent::SecretReadFailed(name, e)),
                        }
                    });
                }
            }

            BackendCmd::SaveSecret {
                name,
                value,
                note,
                form,
                create,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let note = (!note.is_empty()).then_some(note);
                        let body = contracts::SecretWrite { value, note };
                        let call = if create {
                            api::create_secret(&name, body)
                        } else {
                            api::set_secret(&name, body)
                        };
                        match c.call_status(call).await {
                            Ok(_) => {
                                emit(BackendEvent::SecretCreated(form, Ok(name)));
                                if let Ok(list) = c.call(api::list_secrets()).await {
                                    emit(BackendEvent::SecretsLoaded(Some(list)));
                                }
                            }
                            Err((status, error)) => {
                                let message = if create && status == 409 {
                                    "That name already exists. Use a different name.".to_owned()
                                } else {
                                    error
                                };
                                emit(BackendEvent::SecretCreated(form, Err(message)));
                            }
                        }
                    });
                }
            }

            BackendCmd::RemoveSecret { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::remove_secret(&name)).await {
                            Ok(_) => {
                                if let Ok(list) = c.call(api::list_secrets()).await {
                                    emit(BackendEvent::SecretsLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadModules => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let list = match c.call_status(api::list_modules()).await {
                            Ok(list) => Ok(Some(list)),
                            Err((404, _)) => Ok(None),
                            Err((_, error)) => Err(error),
                        };
                        emit(BackendEvent::ModulesLoaded(list));
                    });
                }
            }

            BackendCmd::LookupModuleAccount { name, id, request } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::ModuleAccountLookup { id };
                        let result = c.call(api::module_account(&name, body)).await;
                        emit(BackendEvent::ModuleAccountResolved(request, result));
                    });
                }
            }

            BackendCmd::SetModule {
                form,
                name,
                enabled,
                settings,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::ModuleChange { enabled, settings };
                        match (form, c.call(api::set_module(&name, body)).await) {
                            (Some(form), Ok(list)) => emit(BackendEvent::ModuleSaved { form, name, list }),
                            (None, Ok(list)) => emit(BackendEvent::ModulesLoaded(Ok(Some(list)))),
                            (form, Err(error)) => emit(BackendEvent::ModuleSaveFailed {
                                form,
                                name,
                                turning_on: enabled == Some(true),
                                error,
                            }),
                        }
                    });
                }
            }

            BackendCmd::LoadMcp => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::list_mcp_servers()).await {
                            Ok(list) => emit(BackendEvent::McpLoaded(Some(list))),
                            Err((404, _)) => emit(BackendEvent::McpLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::LoadMcpCatalog => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::list_mcp_catalog()).await {
                            Ok(entries) => emit(BackendEvent::McpCatalogLoaded(entries)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SetMcpEnabled { name, enabled } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::McpEnabled { enabled };
                        if let Err(e) = c.call(api::set_mcp_server_enabled(&name, body)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(list) = c.call(api::list_mcp_servers()).await {
                            emit(BackendEvent::McpLoaded(Some(list)));
                        }
                    });
                }
            }

            BackendCmd::TestMcp { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::test_mcp_server(&name)).await.unwrap_or_else(|error| {
                            McpTestResult { ok: false, error, tools: Vec::new() }
                        });
                        emit(BackendEvent::McpTested { name, result });
                    });
                }
            }

            BackendCmd::SetMcpTools { name, tool, tools, on } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::McpToolSelection { tools, on };
                        let result = c.call(api::set_mcp_server_tools(&name, body)).await;
                        emit(BackendEvent::SettingChanged(Setting::McpTool(name, tool), result.map(|_| ())));
                    });
                }
            }

            BackendCmd::RemoveMcp { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::remove_mcp_server(&name)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(list) = c.call(api::list_mcp_servers()).await {
                            emit(BackendEvent::McpLoaded(Some(list)));
                        }
                    });
                }
            }

            BackendCmd::InstallMcpCatalog { name, env } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let body = contracts::McpInstall { env: Some(env) };
                        match c.call(api::install_mcp_catalog(&name, body)).await {
                            Ok(_) => {
                                emit(BackendEvent::SettingChanged(Setting::Install(name), Ok(())));
                                if let Ok(list) = c.call(api::list_mcp_servers()).await {
                                    emit(BackendEvent::McpLoaded(Some(list)));
                                }
                                if let Ok(cat) = c.call(api::list_mcp_catalog()).await {
                                    emit(BackendEvent::McpCatalogLoaded(cat));
                                }
                            }
                            Err(e) => emit(BackendEvent::SettingChanged(Setting::Install(name), Err(e))),
                        }
                    });
                }
            }

            BackendCmd::AddCustomMcp {
                name,
                url,
                command,
                args,
                token,
            } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let filled = |v: Option<String>| {
                            v.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
                        };
                        let command = filled(command);
                        let args = (command.is_some() && !args.is_empty()).then_some(args);
                        let body = contracts::McpServerSpec {
                            name: name.clone(),
                            url: filled(url),
                            command,
                            args,
                            env: None,
                            auth: None,
                            token: filled(token),
                        };
                        match c.call(api::add_mcp_server(body)).await {
                            Ok(_) => {
                                emit(BackendEvent::SettingChanged(Setting::AddServer, Ok(())));
                                if let Ok(list) = c.call(api::list_mcp_servers()).await {
                                    emit(BackendEvent::McpLoaded(Some(list)));
                                }
                            }
                            Err(e) => emit(BackendEvent::SettingChanged(Setting::AddServer, Err(e))),
                        }
                    });
                }
            }

            BackendCmd::StreamDesktop { name, machine, id, ticket, stop } => {
                if let Some(c) = creds.clone() {
                    let client = if machine.is_some() { machines.creds() } else { Ok(c) };
                    let emit = emit.clone();
                    spawn_task(async move {
                        let c = match client {
                            Ok(c) => c,
                            Err(e) => return emit(BackendEvent::DesktopReply(id, name, machine, Err(e.into()))),
                        };
                        let play = desktop_video::play(&c, &name, machine.as_deref(), ticket, |pixels| {
                            emit(BackendEvent::DesktopVideoReady(id.clone(), pixels));
                        });
                        // Dropping the viewer drops the sender and stops the HTTP stream.
                        if let futures_util::future::Either::Right((Err(error), _)) =
                            futures_util::future::select(stop, std::pin::pin!(play)).await
                        {
                            emit(BackendEvent::DesktopReply(id.clone(), name.clone(), machine.clone(), Err(error)));
                        }
                    });
                }
            }
            BackendCmd::ViewDesktop { name, machine, id, request } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let closing = matches!(request, contracts::DesktopRequest::Close { .. });
                    let (client, call) = match &machine {
                        Some(key) => (machines.creds(), api::view_machine(key, request)),
                        None => (Ok(c), api::view_desktop(&name, request)),
                    };
                    spawn_task(async move {
                        let result = match client {
                            Ok(c) => match c.execute(call, Some(5)).await {
                                Err((401, _)) if machine.is_some() => return emit(BackendEvent::SignedOut),
                                result => result.map_err(|(_, error)| error),
                            },
                            Err(e) => Err(e.into()),
                        };
                        if !closing {
                            emit(BackendEvent::DesktopReply(id, name, machine, result));
                        }
                    });
                }
            }

            BackendCmd::LoadMachines => machines.request(api::list_machines(), &emit, BackendEvent::Machines),
            BackendCmd::PairMachine => machines.local(local_machines::Control::Pair, &emit),
            BackendCmd::ShareMachine { enabled, terminal } => {
                machines.local(local_machines::Control::Share { enabled, terminal }, &emit);
            }
            BackendCmd::StopMachine(id) => machines.change(id, false, &emit),
            BackendCmd::ForgetMachine(id) => machines.change(id, true, &emit),
            BackendCmd::LoadDesktops { generation, session, preview } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let list = if let Some(id) = session {
                            let query = contracts::ChatDesktopQuery { preview: preview.then(|| "1".into()) };
                            match c.call_status(api::chat_desktops(&id, query)).await {
                                Ok(data) => Ok(data),
                                // Older servers don't have chat-scoped desktops.
                                Err((404, _)) => Ok(contracts::ChatDesktops { rows: Vec::new(), active: None }),
                                Err((_, message)) => Err(message),
                            }
                        } else {
                            c.call(api::list_desktops()).await.map(|rows| contracts::ChatDesktops { rows, active: None })
                        };
                        emit(BackendEvent::DesktopsLoaded(generation, list));
                    });
                }
            }

            BackendCmd::DesktopAction { name, action } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = match action {
                            DesktopAction::Create => c
                                .call_timeout(api::create_desktop(contracts::CreateDesktop { name: name.clone() }), Some(60))
                                .await
                                .map(|_| ()),
                            DesktopAction::Start => c
                                .call_timeout(api::start_desktop(&name), Some(60))
                                .await
                                .map(|_| ()),
                            DesktopAction::Stop => c.call(api::stop_desktop(&name)).await,
                            DesktopAction::Purge => c.call(api::purge_desktop(&name)).await,
                        };
                        emit(BackendEvent::DesktopActionDone { name, action, result });
                    });
                }
            }

            BackendCmd::LoadEnvironments => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call_status(api::list_environments()).await {
                            Ok(data) => emit(BackendEvent::EnvironmentsLoaded(Some(data))),
                            Err((404, _)) => emit(BackendEvent::EnvironmentsLoaded(None)),
                            Err((_, e)) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::StopEnvironment { name } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if let Err(e) = c.call(api::stop_environment(&name)).await {
                            emit(BackendEvent::Error(e));
                        } else if let Ok(data) = c.call(api::list_environments()).await {
                            emit(BackendEvent::EnvironmentsLoaded(Some(data)));
                        }
                    });
                }
            }

            BackendCmd::LoadRequests { seq, count_only } => {
                if owner && let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        if count_only {
                            let count = c.call(api::request_count()).await.ok().map(|r| r.pending);
                            emit(BackendEvent::RequestCount(seq, count));
                        } else {
                            emit(BackendEvent::RequestsLoaded(seq, c.call(api::owner_requests()).await));
                        }
                    });
                }
            }
            BackendCmd::InstructOwnerRequest { seq, id, body, files } => {
                if owner && let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = if files.is_empty() && body.model.is_none() {
                            c.call(api::answer_owner_request(&id, contracts::OwnerAnswer {
                                decision: contracts::RequestDecision::Reply, text: body.text,
                                private_reply: None, instruction: Some(contracts::wire::True),
                            })).await
                        } else {
                            match upload_parts(files, |_, _, _| {}).await {
                                Ok(parts) => c.call(api::instruct_owner_request(&id, body, parts)).await,
                                Err(error) => Err(error),
                            }
                        };
                        emit(BackendEvent::RequestsLoaded(seq, result));
                    });
                }
            }
            BackendCmd::RequestConversation { seq, id } => {
                if owner && let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let result = c.call(api::request_conversation(&id)).await;
                        emit(BackendEvent::RequestConversation(seq, result));
                    });
                }
            }
            // ── Docs ────────────────────────────────────────────────────────
            BackendCmd::LoadDocsList => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        match c.call(api::list_docs()).await {
                            Ok(list) => emit(BackendEvent::DocsListLoaded(list)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }

            BackendCmd::SearchDocs { generation, query } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let call = api::search_docs(contracts::DocsSearchQuery {
                            q: Some(query),
                            limit: Some("30".to_owned()),
                        });
                        emit(BackendEvent::DocsSearchLoaded(generation, c.call(call).await));
                    });
                }
            }

            BackendCmd::LoadDocItem { id, tab } => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    spawn_task(async move {
                        let call = api::get_doc(contracts::DocItemQuery {
                            id: Some(id),
                            tab: tab.filter(|t| !t.is_empty()),
                        });
                        match c.call(call).await {
                            Ok(doc) => emit(BackendEvent::DocContentLoaded(doc)),
                            Err(e) => emit(BackendEvent::Error(e)),
                        }
                    });
                }
            }
            BackendCmd::StartAutoUpdater => {
                #[cfg(not(target_arch = "wasm32"))]
                if !auto_updater_started && !updater::auto_update_disabled() {
                    auto_updater_started = true;
                    let emit = output.clone();
                    let busy = update_busy.clone();
                    let installing = install_in_flight.clone();
                    let staged = staged_update.clone();
                    spawn_task(async move {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        loop {
                            run_app_update_check(
                                false,
                                emit.clone(),
                                busy.clone(),
                                installing.clone(),
                                staged.clone(),
                            )
                            .await;
                            tokio::time::sleep(Duration::from_secs(15 * 60)).await;
                        }
                    });
                }
            }
            BackendCmd::CheckAppUpdate { manual } => {
                #[cfg(not(target_arch = "wasm32"))]
                {
                    let emit = emit.clone();
                    let busy = update_busy.clone();
                    let installing = install_in_flight.clone();
                    let staged = staged_update.clone();
                    spawn_task(async move {
                        run_app_update_check(manual, emit, busy, installing, staged).await;
                    });
                }
                #[cfg(target_arch = "wasm32")]
                let _ = manual;
            }
            BackendCmd::InstallAppUpdate {
                staged_path,
                version,
                update_server_first,
            } => {
                #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
                {
                    if install_in_flight.swap(true, std::sync::atomic::Ordering::AcqRel) {
                        continue;
                    }
                    let emit = emit.clone();
                    let c = creds.clone();
                    let wake = release_poll_wake.clone();
                    let update_gen = release_update_gen.clone();
                    let installing = install_in_flight.clone();
                    spawn_task(async move {
                        emit(BackendEvent::AppUpdate(AppUpdateState::Installing {
                            version: version.clone(),
                        }));
                        let mut waited_for_server = false;
                        if update_server_first
                            && let Some(c) = c
                        {
                            update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                            match c.call(api::start_release_update()).await {
                                Ok(rel) => {
                                    update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                                    let server_updating = rel.updating;
                                    if server_updating
                                        && let Some(ref w) = wake
                                    {
                                        let _ = w.send(ReleasePollWake::Updating {
                                            from: rel.installed.clone(),
                                        });
                                    }
                                    emit(BackendEvent::ServerReleaseUpdateError(None));
                                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                                    if server_updating {
                                        wait_for_server_release_update(
                                            &c,
                                            Duration::from_millis(SERVER_UPDATE_WAIT_POLL_MS),
                                            Duration::from_secs(SERVER_UPDATE_WAIT_MAX_SECS),
                                        )
                                        .await;
                                        waited_for_server = true;
                                    }
                                }
                                Err(e) if e != "401" => {
                                    emit(BackendEvent::ServerReleaseUpdateError(Some(e)));
                                }
                                Err(_) => {}
                            }
                        }
                        if !waited_for_server {
                            // Give the UI one beat to paint the "Updating" overlay before swap + quit.
                            tokio::time::sleep(Duration::from_millis(120)).await;
                        }
                        let path = PathBuf::from(staged_path);
                        let res = tokio::task::spawn_blocking(move || {
                            updater::prepare_update_relaunch(&path)
                        })
                        .await
                        .map_err(|e| format!("Updater task failed: {e}"))
                        .and_then(|inner| inner);
                        match res {
                            Ok(()) => emit(BackendEvent::QuitForUpdate),
                            Err(msg) => {
                                installing.store(false, std::sync::atomic::Ordering::Release);
                                emit(BackendEvent::AppUpdate(AppUpdateState::Error(msg)));
                            }
                        }
                    });
                }
                #[cfg(any(target_arch = "wasm32", target_os = "android"))]
                let _ = (staged_path, version, update_server_first);
            }
            BackendCmd::CheckServerRelease => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let wake = release_poll_wake.clone();
                    let check_gen = release_check_gen.clone();
                    let update_gen = release_update_gen.clone();
                    let my_gen = check_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
                    let start_update_gen = update_gen.load(std::sync::atomic::Ordering::Acquire);
                    spawn_task(async move {
                        emit(BackendEvent::ServerReleaseCheckStatus(
                            ReleaseCheckStatus::Checking,
                        ));
                        let result_status = match c
                            .call_status(api::get_release(contracts::ReleaseQuery {
                                check: Some("1".to_owned()),
                            }))
                            .await
                        {
                            Ok(rel) => {
                                let available = rel.available;
                                if update_gen.load(std::sync::atomic::Ordering::Acquire)
                                    == start_update_gen
                                {
                                    if rel.updating
                                        && let Some(ref w) = wake
                                    {
                                        let _ = w.send(ReleasePollWake::Updating {
                                            from: rel.installed.clone(),
                                        });
                                    }
                                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                                }
                                if available {
                                    ReleaseCheckStatus::Idle
                                } else {
                                    ReleaseCheckStatus::Latest
                                }
                            }
                            Err((404, _)) => {
                                if update_gen.load(std::sync::atomic::Ordering::Acquire)
                                    == start_update_gen
                                {
                                    emit(BackendEvent::ServerReleaseLoaded(None));
                                }
                                ReleaseCheckStatus::Idle
                            }
                            Err((401, _)) => {
                                emit(BackendEvent::SignedOut);
                                ReleaseCheckStatus::Idle
                            }
                            Err(_) => ReleaseCheckStatus::Error,
                        };
                        emit(BackendEvent::ServerReleaseCheckStatus(result_status));
                        if result_status != ReleaseCheckStatus::Idle {
                            let (_tx, mut rx) = tokio::sync::oneshot::channel();
                            let _ = sleep_or_cancel(RELEASE_CHECK_SHOW_MS, &mut rx).await;
                            if check_gen.load(std::sync::atomic::Ordering::Acquire) == my_gen {
                                emit(BackendEvent::ServerReleaseCheckStatus(
                                    ReleaseCheckStatus::Idle,
                                ));
                            }
                        }
                    });
                }
            }
            BackendCmd::StartServerReleaseUpdate => {
                if let Some(c) = creds.clone() {
                    let emit = emit.clone();
                    let wake = release_poll_wake.clone();
                    let update_gen = release_update_gen.clone();
                    update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    spawn_task(async move {
                        match c.call(api::start_release_update()).await {
                            Ok(rel) => {
                                update_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                                if rel.updating
                                    && let Some(ref w) = wake
                                {
                                    let _ = w.send(ReleasePollWake::Updating {
                                        from: rel.installed.clone(),
                                    });
                                }
                                emit(BackendEvent::ServerReleaseUpdateError(None));
                                emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                            }
                            Err(e) if e == "401" => emit(BackendEvent::SignedOut),
                            Err(e) => emit(BackendEvent::ServerReleaseUpdateError(Some(e))),
                        }
                    });
                }
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
fn notify_login_changed() {
    if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten()) {
        let _ = storage.set_item("nako-login", &js_sys::Date::now().to_string());
    }
}

#[cfg(target_arch = "wasm32")]
async fn passkey_sign_in(c: &SessionCreds) -> Result<(), String> {
    let options = c.call(api::login_options()).await?;
    let credential = web_auth::get_credential(&options.public_key).await?;
    let body = contracts::LoginFinish {
        challenge_id: options.challenge_id,
        credential,
    };
    c.call(api::finish_login(body)).await?;
    notify_login_changed();
    Ok(())
}

#[cfg(target_arch = "wasm32")]
async fn passkey_create(c: &SessionCreds, setup: Option<String>) -> Result<(), String> {
    let options = c
        .call(api::register_options(contracts::RegisterOptionsRequest { setup }))
        .await?;
    let credential = web_auth::create_credential(&options.public_key).await?;
    let body = contracts::RegisterFinish {
        challenge_id: options.challenge_id,
        label: Some(web_auth::device_label().to_owned()),
        credential,
    };
    c.call(api::finish_register(body)).await?;
    notify_login_changed();
    Ok(())
}

#[cfg(target_arch = "wasm32")]
async fn enable_push(c: &SessionCreds) -> Result<(), String> {
    let key = c.call(api::get_push_key()).await?;
    let subscription = web_push::subscribe(&key.key).await?;
    c.call(api::subscribe_push(subscription)).await.map(|_| ())
}

/// Poll once immediately, then pause while Android is in the background. Check memory and CPU
/// every 15 seconds when available, and cache hit rates every fourth poll.
async fn run_load_poll(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    mut machine_load: bool,
    looking: std::sync::Arc<std::sync::atomic::AtomicBool>,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
) {
    let mut tick: u32 = 0;
    loop {
        if tick == 0 || looking.load(std::sync::atomic::Ordering::Acquire) {
            emit(BackendEvent::PollRequests);
            if machine_load {
                match c.call_status(api::get_machine_load()).await {
                    Ok(load) => emit(BackendEvent::MachineLoadLoaded(Some(load))),
                    Err((404, _)) => {
                        machine_load = false;
                        emit(BackendEvent::MachineLoadLoaded(None));
                    }
                    Err(_) => {}
                }
            }
            if tick % LOAD_POLL_CACHE_EVERY == 0
                && let Ok(model) = c.call(api::get_model()).await
            {
                emit(BackendEvent::CacheWarningsLoaded(model::cache_warnings(model)));
            }
            tick = tick.wrapping_add(1);
        }
        if sleep_or_cancel(LOAD_POLL_MS, &mut stop_rx).await {
            return;
        }
    }
}

async fn run_server_release_poll(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    dict_tx: mpsc::UnboundedSender<DictationWorkerMsg>,
    update_gen: std::sync::Arc<std::sync::atomic::AtomicU64>,
    mut stop_rx: tokio::sync::oneshot::Receiver<()>,
    mut wake_rx: mpsc::UnboundedReceiver<ReleasePollWake>,
) {
    let mut running_from: Option<String> = None;
    let mut updating = false;
    loop {
        let seq = update_gen.load(std::sync::atomic::Ordering::Acquire);
        match c
            .call_status(api::get_release(contracts::ReleaseQuery { check: None }))
            .await
        {
            Ok(rel) => {
                if update_gen.load(std::sync::atomic::Ordering::Acquire) == seq {
                    if rel.updating {
                        updating = true;
                        if running_from.is_none() {
                            running_from = Some(rel.installed.clone().unwrap_or_default());
                        }
                    } else {
                        updating = false;
                        if let Some(from) = running_from.take()
                            && rel.installed.as_deref() != Some(from.as_str())
                        {
                            spawn_initial_loads(c.clone(), emit.clone(), dict_tx.clone(), true);
                        }
                    }
                    emit(BackendEvent::ServerReleaseLoaded(Some(rel)));
                }
            }
            Err((404, _)) => {
                if update_gen.load(std::sync::atomic::Ordering::Acquire) == seq {
                    emit(BackendEvent::ServerReleaseLoaded(None));
                    return;
                }
            }
            Err((401, _)) => {
                emit(BackendEvent::SignedOut);
                return;
            }
            Err(_) => {
                // Transient errors are expected while the portal restarts during an update.
            }
        }

        let delay_ms = if updating || running_from.is_some() {
            RELEASE_POLL_UPDATING_MS
        } else {
            RELEASE_POLL_IDLE_MS
        };

        let woke = {
            let sleep_fut = std::pin::pin!(sleep_or_cancel(delay_ms, &mut stop_rx));
            let wake_fut = std::pin::pin!(wake_rx.recv());
            match futures_util::future::select(sleep_fut, wake_fut).await {
                futures_util::future::Either::Left((true, _)) => return,
                futures_util::future::Either::Left((false, _)) => None,
                futures_util::future::Either::Right((Some(wake), _)) => Some(wake),
                futures_util::future::Either::Right((None, _)) => return,
            }
        };
        if let Some(ReleasePollWake::Updating { from }) = woke {
            updating = true;
            if running_from.is_none() {
                running_from = Some(from.unwrap_or_default());
            }
            if sleep_or_cancel(RELEASE_POLL_UPDATING_MS, &mut stop_rx).await {
                return;
            }
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub async fn wait_for_server_release_update(
    c: &SessionCreds,
    poll_interval: Duration,
    timeout: Duration,
) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return;
        }
        tokio::time::sleep(poll_interval.min(deadline - now)).await;
        match c
            .call_status(api::get_release(contracts::ReleaseQuery { check: None }))
            .await
        {
            Ok(rel) if !rel.updating => return,
            Err((401 | 404, _)) => return,
            Ok(_) | Err(_) => {
                // Still updating, or portal is restarting mid-swap.
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
async fn run_app_update_check(
    manual: bool,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
    installing: std::sync::Arc<std::sync::atomic::AtomicBool>,
    staged: std::sync::Arc<tokio::sync::Mutex<Option<(String, PathBuf)>>>,
) {
    use std::sync::atomic::Ordering;
    if installing.load(Ordering::Acquire) || busy.swap(true, Ordering::AcqRel) {
        return;
    }
    if manual {
        emit(BackendEvent::AppUpdate(AppUpdateState::Checking));
    }
    let already = staged.lock().await.clone();
    let emit_dl = emit.clone();
    let installing_dl = installing.clone();
    let mut downloading = false;
    let result = updater::check_and_stage(
        already.as_ref().map(|(v, p)| (v.as_str(), p.as_path())),
        |version| {
            downloading = true;
            if !installing_dl.load(Ordering::Acquire) {
                emit_dl(BackendEvent::AppUpdate(AppUpdateState::Downloading {
                    version,
                }));
            }
        },
    )
    .await;

    if installing.load(Ordering::Acquire) {
        busy.store(false, Ordering::Release);
        return;
    }

    match result {
        Ok(updater::CheckOutcome::Ready {
            version,
            notes,
            staged_path,
        }) => {
            *staged.lock().await = Some((version.clone(), staged_path.clone()));
            emit(BackendEvent::AppUpdate(AppUpdateState::Ready {
                version,
                notes,
                staged_path: staged_path.to_string_lossy().into_owned(),
            }));
        }
        Ok(updater::CheckOutcome::UpToDate) => {
            if manual {
                emit(BackendEvent::AppUpdate(AppUpdateState::UpToDate));
                let emit_reset = emit.clone();
                let busy_reset = busy.clone();
                spawn_task(async move {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    if !busy_reset.load(Ordering::Acquire) {
                        emit_reset(BackendEvent::AppUpdate(AppUpdateState::Idle));
                    }
                });
            }
        }
        Err(msg) => {
            if manual || downloading {
                emit(BackendEvent::AppUpdate(AppUpdateState::Error(msg)));
            }
        }
    }
    busy.store(false, Ordering::Release);
}

fn spawn_model_picks_load(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    spawn_task(async move {
        let _guard = c.model_picks_lock.lock().await;
        if let Ok(picks) = c.call(api::get_model_picks()).await {
            emit(BackendEvent::ModelPicksLoaded(picks));
        }
    });
}

fn spawn_default_model_load(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    force_refresh: bool,
) {
    spawn_task(async move {
        let _guard = c.default_model_lock.lock().await;
        let result = if force_refresh {
            c.call(api::refresh_model()).await
        } else {
            c.call(api::get_model()).await
        };
        match result {
            Ok(choice) => emit(BackendEvent::DefaultModelLoaded(choice.into())),
            Err(e) if force_refresh => emit(BackendEvent::Error(e)),
            Err(_) => {}
        }
    });
}

fn spawn_initial_loads(
    c: std::sync::Arc<SessionCreds>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
    dict_tx: mpsc::UnboundedSender<DictationWorkerMsg>,
    owner: bool,
) {
    let c1 = c.clone();
    let e1 = emit.clone();
    spawn_task(async move {
        match c1.call(api::sessions()).await {
            Ok(rows) => e1(BackendEvent::SessionsLoaded(rows)),
            Err(e) if e == "401" => e1(BackendEvent::SignedOut),
            Err(e) => e1(BackendEvent::Error(e)),
        }
        if owner && let Ok(rows) = c1
            .call(api::snoozed_sessions())
            .await
        {
            e1(BackendEvent::SnoozedSessionsLoaded(rows));
        }
    });

    spawn_default_model_load(c.clone(), emit.clone(), false);
    spawn_model_picks_load(c.clone(), emit.clone());
    if owner {
        let c2 = c.clone();
        let e2 = emit.clone();
        spawn_task(async move {
            if let Ok(cmds) = c2.call(api::list_commands()).await {
                e2(BackendEvent::CommandsLoaded(cmds));
            }
        });

        let c5 = c.clone();
        let e5 = emit.clone();
        spawn_task(async move {
            if let Ok(groups) = c5.call(api::list_groups()).await {
                e5(BackendEvent::GroupsLoaded(groups.into_iter().map(ChatGroup::from).collect()));
            }
        });
    }

    spawn_task(async move {
        match c.call_status(api::get_dictation(contracts::DictationQuery { models: None })).await {
            Ok(st) => {
                let preparing = st.is_preparing();
                emit(BackendEvent::DictationLoaded(Some(st)));
                let _ = dict_tx.send(DictationWorkerMsg::StateFetched {
                    preparing,
                    include_models: false,
                });
            }
            Err(_) => emit(BackendEvent::DictationLoaded(None)),
        }
    });
}

#[cfg(not(target_arch = "wasm32"))]
async fn sleep_or_cancel(ms: u64, cancel_rx: &mut tokio::sync::oneshot::Receiver<()>) -> bool {
    let sleep = std::pin::pin!(tokio::time::sleep(Duration::from_millis(ms)));
    matches!(
        futures_util::future::select(sleep, cancel_rx).await,
        futures_util::future::Either::Right(_)
    )
}

#[cfg(not(target_arch = "wasm32"))]
async fn run_ws_loop(
    creds: std::sync::Arc<SessionCreds>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    let mut backoff_ms: u64 = 1000;
    let mut last_watch: Option<String> = None;

    loop {
        while let Ok(msg) = out_rx.try_recv() {
            last_watch = Some(msg);
        }

        let ws_url = creds.socket_url(api::SOCKET);

        let mut req = match ws_url.into_client_request() {
            Ok(r) => r,
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                continue;
            }
        };
        if let Ok(val) = HeaderValue::from_str(&creds.origin) {
            req.headers_mut().insert("Origin", val);
        }
        req.headers_mut()
            .insert("User-Agent", HeaderValue::from_static(UA));
        if let Some(ref c) = creds.cookie
            && let Ok(val) = HeaderValue::from_str(c)
        {
            req.headers_mut().insert("Cookie", val);
        }

        match tokio_tungstenite::connect_async(req).await {
            Ok((ws_stream, _)) => {
                backoff_ms = 1000;
                emit(BackendEvent::WsLinked(true));
                let (mut sink, mut stream) = ws_stream.split();
                if let Some(ref msg) = last_watch {
                    let _ = sink.send(WsMessage::Text(msg.clone().into())).await;
                }

                let mut revoked = false;
                // A dead connection says nothing, so ask: no answer to two pings means reconnect.
                let mut heard = tokio::time::Instant::now();
                let mut beat = tokio::time::interval(WS_PING_EVERY);
                loop {
                    tokio::select! {
                        Some(msg) = out_rx.recv() => {
                            last_watch = Some(msg.clone());
                            if sink.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                        _ = beat.tick() => {
                            if heard.elapsed() > WS_PING_EVERY * 2 + WS_PING_EVERY / 2
                                || sink.send(WsMessage::Ping(Default::default())).await.is_err()
                            {
                                break;
                            }
                        }
                        frame = stream.next() => {
                            heard = tokio::time::Instant::now();
                            match frame {
                                Some(Ok(WsMessage::Text(text))) => {
                                    handle_ws_frame(&text, &emit);
                                }
                                Some(Ok(WsMessage::Close(close))) => {
                                    if close.as_ref().is_some_and(|c| u16::from(c.code) == 1008) {
                                        revoked = true;
                                    }
                                    break;
                                }
                                Some(Ok(WsMessage::Ping(p))) => {
                                    let _ = sink.send(WsMessage::Pong(p)).await;
                                }
                                Some(Ok(_)) => {}
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                emit(BackendEvent::WsLinked(false));
                if revoked {
                    emit(BackendEvent::SignedOut);
                    return;
                }
            }
            Err(_) => {
                emit(BackendEvent::WsLinked(false));
            }
        }

        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

#[cfg(target_arch = "wasm32")]
async fn sleep_or_cancel(ms: u64, cancel_rx: &mut tokio::sync::oneshot::Receiver<()>) -> bool {
    use futures_util::future::{Either, select};
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::Closure;

    struct TimerGuard {
        id: Option<i32>,
        _cb: Closure<dyn FnMut()>,
    }
    impl Drop for TimerGuard {
        fn drop(&mut self) {
            if let Some(id) = self.id
                && let Some(win) = web_sys::window()
            {
                win.clear_timeout_with_handle(id);
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let mut tx = Some(tx);
    let cb = Closure::<dyn FnMut()>::new(move || {
        if let Some(tx) = tx.take() {
            let _ = tx.send(());
        }
    });
    let id = web_sys::window().and_then(|win| {
        win.set_timeout_with_callback_and_timeout_and_arguments_0(
            cb.as_ref().unchecked_ref(),
            ms.min(i32::MAX as u64) as i32,
        )
        .ok()
    });
    let _guard = TimerGuard { id, _cb: cb };
    matches!(select(rx, cancel_rx).await, Either::Right(_))
}

#[cfg(target_arch = "wasm32")]
async fn run_ws_loop(
    creds: std::sync::Arc<SessionCreds>,
    mut out_rx: mpsc::UnboundedReceiver<String>,
    mut cancel_rx: tokio::sync::oneshot::Receiver<()>,
    emit: std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>,
) {
    use futures_util::future::{Either, select};
    use std::pin::pin;
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::Closure;

    enum WsEv {
        Open,
        Text(String),
        Closed(u16),
        Error,
    }

    let mut backoff_ms: u64 = 1000;
    let mut last_watch: Option<String> = None;

    loop {
        if !matches!(
            cancel_rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ) {
            return;
        }
        while let Ok(msg) = out_rx.try_recv() {
            last_watch = Some(msg);
        }

        let ws_url = creds.socket_url(api::SOCKET);

        let Ok(ws) = web_sys::WebSocket::new(&ws_url) else {
            emit(BackendEvent::WsLinked(false));
            if sleep_or_cancel(backoff_ms, &mut cancel_rx).await {
                return;
            }
            backoff_ms = (backoff_ms * 2).min(15_000);
            continue;
        };

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<WsEv>();

        let open_tx = ev_tx.clone();
        let onopen = Closure::<dyn FnMut(web_sys::Event)>::new(move |_| {
            let _ = open_tx.send(WsEv::Open);
        });
        ws.set_onopen(Some(onopen.as_ref().unchecked_ref()));

        let msg_tx = ev_tx.clone();
        let onmessage = Closure::<dyn FnMut(web_sys::MessageEvent)>::new(
            move |ev: web_sys::MessageEvent| {
                if let Some(text) = ev.data().as_string() {
                    let _ = msg_tx.send(WsEv::Text(text));
                }
            },
        );
        ws.set_onmessage(Some(onmessage.as_ref().unchecked_ref()));

        let close_tx = ev_tx.clone();
        let onclose =
            Closure::<dyn FnMut(web_sys::CloseEvent)>::new(move |ev: web_sys::CloseEvent| {
                let _ = close_tx.send(WsEv::Closed(ev.code()));
            });
        ws.set_onclose(Some(onclose.as_ref().unchecked_ref()));

        let err_tx = ev_tx;
        let onerror = Closure::<dyn FnMut(web_sys::ErrorEvent)>::new(move |_| {
            let _ = err_tx.send(WsEv::Error);
        });
        ws.set_onerror(Some(onerror.as_ref().unchecked_ref()));

        let mut connected = false;
        let mut revoked = false;
        let mut cancelled = false;

        loop {
            let next_ev = pin!(ev_rx.recv());
            let next_out = pin!(out_rx.recv());
            let io_fut = select(next_ev, next_out);
            match select(io_fut, &mut cancel_rx).await {
                Either::Right(_) => {
                    cancelled = true;
                    break;
                }
                Either::Left((Either::Left((ev, _)), _)) => match ev {
                    Some(WsEv::Open) => {
                        connected = true;
                        backoff_ms = 1000;
                        emit(BackendEvent::WsLinked(true));
                        if let Some(ref msg) = last_watch {
                            let _ = ws.send_with_str(msg);
                        }
                    }
                    Some(WsEv::Text(text)) => {
                        handle_ws_frame(&text, &emit);
                    }
                    Some(WsEv::Closed(code)) => {
                        if code == 1008 {
                            revoked = true;
                        }
                        break;
                    }
                    Some(WsEv::Error) | None => break,
                },
                Either::Left((Either::Right((msg, _)), _)) => match msg {
                    Some(msg) => {
                        last_watch = Some(msg.clone());
                        if connected && ws.send_with_str(&msg).is_err() {
                            break;
                        }
                    }
                    None => {
                        cancelled = true;
                        break;
                    }
                },
            }
        }

        ws.set_onopen(None);
        ws.set_onmessage(None);
        ws.set_onclose(None);
        ws.set_onerror(None);
        let _ = ws.close();
        drop((onopen, onmessage, onclose, onerror));

        emit(BackendEvent::WsLinked(false));
        if revoked {
            emit(BackendEvent::SignedOut);
            return;
        }
        if cancelled || sleep_or_cancel(backoff_ms, &mut cancel_rx).await {
            return;
        }
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

fn watch_frame(watch: Option<String>, looking: bool) -> String {
    serde_json::to_string(&Watch { watch, looking }).expect("watch serializes as JSON")
}

fn handle_ws_frame(raw: &str, emit: &std::sync::Arc<dyn Fn(BackendEvent) + Send + Sync>) {
    // Ignore future or malformed frames without applying half an update.
    let Ok(frame) = serde_json::from_str::<Frame>(raw) else {
        return;
    };
    emit(match frame {
        Frame::HubConnected { hermes } => BackendEvent::HubConnected(hermes),
        Frame::HubDisconnected => BackendEvent::HubDisconnected,
        Frame::AgentBuild { hermes } => BackendEvent::AgentBuild(hermes),
        Frame::SessionsChanged => BackendEvent::StatusChanged {
            session: String::new(),
            status: None,
            unread: false,
        },
        Frame::SecretsChanged => BackendEvent::RemoteInvalidated("secrets"),
        Frame::ProvidersChanged => BackendEvent::RemoteInvalidated("providers"),
        Frame::McpChanged => BackendEvent::RemoteInvalidated("mcp"),
        Frame::PrsChanged => BackendEvent::RemoteInvalidated("prs"),
        Frame::Status { session, status, unread } => BackendEvent::StatusChanged { session, status, unread },
        Frame::Request { session, request } => BackendEvent::RequestAdded { session, request },
        Frame::RequestClosed { session, id } => BackendEvent::RequestClosed { session, id },
        Frame::Alert { session, title, body } => BackendEvent::Alert {
            session: Some(session),
            title,
            body,
        },
        Frame::SessionMoved { from, to } => BackendEvent::SessionMoved { from, to },
        Frame::Event(event) => match event {
            SessionEvent::MessageStart { session, .. } => BackendEvent::TurnStarted { session },
            SessionEvent::GatewayMessage { session, payload } => BackendEvent::LiveMessageUpdate {
                session,
                message: payload,
            },
            SessionEvent::Tool { session, payload } => BackendEvent::LiveToolUpdate {
                session,
                tool: payload,
            },
            SessionEvent::MessageQueued { session, payload } => BackendEvent::MessageQueued {
                session,
                item: payload,
            },
            SessionEvent::MessageSteered { session, payload } => BackendEvent::MessageSteered {
                session,
                id: payload.id,
                row_id: payload.row_id,
            },
            SessionEvent::TurnSynced { session, payload } => BackendEvent::TurnSynced {
                session,
                live: Some(payload.live),
                queued: payload.queued,
            },
            SessionEvent::MessageComplete { session, .. } => BackendEvent::TurnCompleted { session },
            SessionEvent::SessionTitle { session, payload } => BackendEvent::SessionTitleChanged {
                session,
                title: payload.title,
            },
            SessionEvent::Error { payload, .. } => BackendEvent::Error(payload.message),
        },
        Frame::Sticker { .. } | Frame::StatusSynced | Frame::ModelChanged { .. } | Frame::LocationRequest => return,
    });
}

async fn fetch_session_page(
    c: &SessionCreds,
    id: &str,
    since: Option<i64>,
) -> Result<OpenSession, String> {
    let page = |cursor: Option<i64>| api::open_session(id, contracts::PageQuery {
        paging: Some("row".into()), since: cursor.map(|v| v.to_string()), before: None,
    });
    let mut session = c.call(page(since)).await?;
    let mut from_cursor = since.unwrap_or(0);
    let mut next = session.next.filter(|&n| n > from_cursor);
    while let Some(from) = next {
        from_cursor = from;
        match c.call(page(Some(from))).await {
            Ok(page) => {
                session.messages.extend(page.messages);
                session.merge_chat_titles(page.chat_titles);
                session.title = page.title;
                session.running = page.running;
                session.status = page.status;
                session.requests = page.requests;
                session.live = page.live;
                session.queued = page.queued;
                session.prs = page.prs;
                session.moved_to = page.moved_to;
                if page.refresh_from.is_some() {
                    session.refresh_from = page.refresh_from;
                }
                next = page.next.filter(|&n| n > from_cursor);
            }
            Err(_) => break,
        }
    }
    if session.refresh_from.is_none() {
        session.refresh_from = model::last_row_id(&session.messages).or(since);
    }
    Ok(session)
}

