use nako_client_api as api;
use nako_client_backend_types::{BackendEvent, SessionCreds, spawn_task};
use serde::de::DeserializeOwned;
use std::sync::Arc;

type Emit = Arc<dyn Fn(BackendEvent) + Send + Sync>;
const UNSUPPORTED: &str = "Update the server to use local desktops.";
const OFFLINE: &str = "Couldn’t reach the desktop service. Try again.";

#[derive(Default)]
pub struct Machines {
    client: Option<Result<Arc<SessionCreds>, &'static str>>,
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    worker: Option<native::Worker>,
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
pub enum Control {
    Pair,
    Share { enabled: bool, terminal: bool },
    Link(bool),
    Removed(String),
}

fn client(creds: Arc<SessionCreds>) -> Result<Arc<SessionCreds>, &'static str> {
    let insecure = "Use HTTPS to connect local desktops.";
    let url = url::Url::parse(&creds.origin).map_err(|_| insecure)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.origin().ascii_serialization() != creds.origin
        || !(url.scheme() == "https" || (url.scheme() == "http" && local))
    {
        return Err(insecure);
    }
    #[cfg(target_arch = "wasm32")]
    return Ok(creds);
    #[cfg(not(target_arch = "wasm32"))]
    {
        // A redirected POST could otherwise forward the pairing key or a screen.
        let http = reqwest::Client::builder()
            .default_headers(SessionCreds::headers(
                &creds.origin,
                creds.cookie.as_deref(),
            ))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|_| OFFLINE)?;
        Ok(Arc::new(SessionCreds {
            origin: creds.origin.clone(),
            cookie: creds.cookie.clone(),
            http,
            default_model_lock: Default::default(),
            model_picks_lock: Default::default(),
        }))
    }
}

fn unavailable(emit: &Emit, message: &str) {
    emit(BackendEvent::ThisMachine {
        id: None,
        sharing: false,
        terminal: false,
        error: Some(message.into()),
    });
}

impl Machines {
    pub fn connect(
        &mut self,
        creds: Arc<SessionCreds>,
        account: Option<String>,
        emit: Emit,
    ) -> Emit {
        self.client = Some(client(creds));
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        {
            if cfg!(test) && std::env::var_os("NAKO_CONFIG_DIR").is_none_or(|v| v.is_empty()) {
                return emit;
            }
            let Some(account) = account.filter(|s| !s.is_empty()) else {
                unavailable(&emit, UNSUPPORTED);
                return emit;
            };
            let creds = match self.creds() {
                Ok(c) => c,
                Err(err) => {
                    unavailable(&emit, err);
                    return emit;
                }
            };
            let (worker, events) = native::start(creds, account, emit);
            self.worker = Some(worker);
            events
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = account;
            emit
        }
    }

    pub async fn disconnect(&mut self) {
        self.client = None;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(worker) = self.worker.take() {
            worker.stop().await;
        }
    }

    pub fn creds(&self) -> Result<Arc<SessionCreds>, &'static str> {
        self.client.clone().unwrap_or(Err(OFFLINE))
    }

    pub fn local(&self, cmd: Control, emit: &Emit) {
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if let Some(worker) = &self.worker
            && worker.tx.send(cmd).is_ok()
        {
            return;
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let _ = cmd;
        unavailable(
            emit,
            self.creds().err().unwrap_or("Can’t share this computer."),
        );
    }

    pub fn request<T: DeserializeOwned + Send + 'static>(
        &self,
        call: api::Call<T>,
        emit: &Emit,
        event: impl FnOnce(Result<T, String>) -> BackendEvent + Send + 'static,
    ) {
        let creds = self.creds();
        let emit = emit.clone();
        spawn_task(async move {
            let result = match creds {
                Err(err) => Err(err.into()),
                Ok(c) => {
                    let listing = call.path() == api::list_machines().path();
                    match c.call_status(call).await {
                        Ok(value) => Ok(value),
                        Err((401, _)) => return emit(BackendEvent::SignedOut),
                        Err((404 | 405 | 200..=299, _)) if listing => Err(UNSUPPORTED.into()),
                        Err((404, _)) => Err("This desktop was removed.".into()),
                        Err((0 | 200..=399, _)) => Err(OFFLINE.into()),
                        Err((_, err)) => Err(err),
                    }
                }
            };
            emit(event(result));
        });
    }

    pub fn change(&self, id: String, forget: bool, emit: &Emit) {
        let call = if forget {
            api::forget_machine(&id)
        } else {
            api::stop_machine(&id)
        };
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let tx = self.worker.as_ref().map(|w| w.tx.clone());
        self.request(call, emit, move |result| {
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            if forget
                && result.is_ok()
                && let Some(tx) = tx
            {
                let _ = tx.send(Control::Removed(id));
            }
            BackendEvent::MachineChange(result.map(|_| ()))
        });
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native {
    use super::*;
    use crate::{local_driver, local_publish};
    use nako_client_contracts::{
        MachineAction, MachineJob, MachinePlatform, MachinePoll, MachinePublish, MachineReply,
        MachineResult, PairMachine,
    };
    use futures_util::StreamExt;
    use serde::{Deserialize, Serialize};
    use sha2::{Digest, Sha256};
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Write};
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime};
    use tokio::sync::mpsc;
    use tokio::time::{Instant, sleep, sleep_until, timeout};

    const STORAGE: &str = "Can’t save the private desktop pairing on this computer.";
    const IDLE: Duration = Duration::from_secs(8);
    const ACTIVE: Duration = Duration::from_millis(650);
    const TIMEOUT: Duration = Duration::from_secs(4);

    pub(super) struct Worker {
        pub(super) tx: mpsc::UnboundedSender<Control>,
        task: tokio::task::JoinHandle<()>,
    }

    impl Worker {
        pub(super) async fn stop(self) {
            self.task.abort();
            let _ = self.task.await;
        }
    }

    pub(super) fn start(c: Arc<SessionCreds>, account: String, emit: Emit) -> (Worker, Emit) {
        let (tx, rx) = mpsc::unbounded_channel();
        let output = emit.clone();
        let task = tokio::spawn(async move {
            let mut device = match Device::open(c, &account) {
                Ok(d) => d,
                Err(error) => return unavailable(&output, error),
            };
            if let Err(error) = device.run(rx, &output).await {
                unavailable(&output, error);
            }
        });
        let abort = task.abort_handle();
        let worker = Worker {
            tx: tx.clone(),
            task,
        };
        let events = Arc::new(move |event| {
            match event {
                BackendEvent::SignedOut => abort.abort(),
                BackendEvent::HubConnected(_) => {
                    let _ = tx.send(Control::Link(true));
                }
                BackendEvent::WsLinked(false) | BackendEvent::HubDisconnected => {
                    let _ = tx.send(Control::Link(false));
                }
                _ => {}
            }
            emit(event);
        });
        (worker, events)
    }

    fn secret() -> String {
        rand::random::<[u8; 32]>()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn token(s: &str) -> bool {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    fn pair_request(key: String) -> PairMachine {
        #[cfg(target_os = "macos")]
        let (platform, name) = (
            MachinePlatform::Macos,
            std::process::Command::new("/usr/sbin/scutil")
                .args(["--get", "ComputerName"])
                .output()
                .ok()
                .filter(|out| out.status.success())
                .and_then(|out| String::from_utf8(out.stdout).ok()),
        );
        #[cfg(target_os = "windows")]
        let (platform, name) = (MachinePlatform::Windows, std::env::var("COMPUTERNAME").ok());
        let name = name
            .unwrap_or_default()
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(64)
            .collect::<String>();
        let name = if name.is_empty() {
            platform.as_str().into()
        } else {
            name
        };
        PairMachine {
            key,
            name,
            platform,
        }
    }

    #[derive(Serialize, Deserialize)]
    enum Pairing {
        Pending { key: String },
        Paired { key: String, id: String },
        Removed,
    }

    struct Device {
        c: Arc<SessionCreds>,
        path: PathBuf,
        _lock: File,
        pairing: Pairing,
        challenge: Option<String>,
    }

    impl Device {
        fn open(c: Arc<SessionCreds>, account: &str) -> Result<Self, &'static str> {
            // Never roam the key to another Windows PC with the same user profile.
            let dir = std::env::var_os("NAKO_CONFIG_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(dirs::data_local_dir)
                .ok_or(STORAGE)?
                .join("nako-desktop-rune/machines");
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.recursive(true).create(&dir).map_err(|_| STORAGE)?;
            let hash = Sha256::digest(format!("{}\0{account}", c.origin));
            let path = dir.join(format!("{hash:x}.json"));
            let lock = File::create(path.with_extension("lock")).map_err(|_| STORAGE)?;
            lock.try_lock()
                .map_err(|_| "Close the other Nako window to share this computer.")?;
            let pairing = match fs::read(&path) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| STORAGE)?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => Pairing::Pending { key: secret() },
                Err(_) => return Err(STORAGE),
            };
            Ok(Self {
                c,
                path,
                _lock: lock,
                pairing,
                challenge: None,
            })
        }

        fn save(&self) -> Result<(), &'static str> {
            let tmp = self
                .path
                .with_extension(format!("{}.tmp", rand::random::<u64>()));
            let mut opts = OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts
                .write(true)
                .create_new(true)
                .open(&tmp)
                .map_err(|_| STORAGE)?;
            let bytes = serde_json::to_vec(&self.pairing).map_err(|_| STORAGE)?;
            let result = file.write_all(&bytes).and_then(|_| file.sync_all());
            drop(file);
            result
                .and_then(|_| fs::rename(&tmp, &self.path))
                .map_err(|_| {
                    let _ = fs::remove_file(tmp);
                    STORAGE
                })
        }

        fn event(&self, sharing: bool, terminal: bool, error: Option<String>) -> BackendEvent {
            let id = match &self.pairing {
                Pairing::Paired { id, .. } => Some(id.clone()),
                _ => None,
            };
            BackendEvent::ThisMachine {
                id,
                sharing,
                terminal,
                error,
            }
        }

        fn remove(&mut self, emit: &Emit) -> Result<(), &'static str> {
            self.challenge = None;
            self.pairing = Pairing::Removed;
            self.save()?;
            emit(self.event(false, false, None));
            Ok(())
        }

        async fn poll(
            &mut self,
            grant: Option<&str>,
            terminal: bool,
            result: Option<MachineResult>,
        ) -> Result<MachineReply, u16> {
            let Pairing::Paired { id, key } = &self.pairing else {
                return Err(0);
            };
            let challenge = self.challenge.take();
            let body = MachinePoll {
                key: key.clone(),
                grant: grant.map(str::to_owned),
                challenge: challenge.clone(),
                terminal,
                result,
            };
            let reply = exchange(&self.c, api::poll_machine(id, body)).await?;
            if !reply.removed {
                if !reply.challenge.as_deref().is_some_and(token) || reply.challenge == challenge {
                    return Err(0);
                }
                self.challenge = reply.challenge.clone();
            }
            Ok(reply)
        }

        async fn run(
            &mut self,
            mut rx: mpsc::UnboundedReceiver<Control>,
            emit: &Emit,
        ) -> Result<(), &'static str> {
            emit(self.event(false, false, None));
            let mut linked = false;
            let mut announce = true;
            let mut next_poll = Instant::now();
            loop {
                tokio::select! {
                    biased;
                    cmd = rx.recv() => match cmd {
                        None => return Ok(()),
                        Some(Control::Link(up)) => { linked = up; continue; }
                        Some(Control::Removed(target)) => {
                            if matches!(&self.pairing, Pairing::Paired { id, .. } if id == &target) {
                                self.remove(emit)?;
                            }
                            continue;
                        }
                        Some(Control::Pair) => {
                            if matches!(self.pairing, Pairing::Removed) {
                                self.pairing = Pairing::Pending { key: secret() };
                            }
                            announce = true;
                        }
                        Some(Control::Share { enabled: false, .. }) => {
                            emit(self.event(false, false, None));
                            continue;
                        }
                        Some(Control::Share { enabled: true, terminal }) => {
                            let ready = if linked && self.challenge.is_some() {
                                local_driver::ready()
                            } else { Err(OFFLINE.into()) };
                            if let Err(error) = ready {
                                emit(self.event(false, false, Some(error)));
                                continue;
                            }
                            emit(self.event(true, terminal, None));
                            // Dropping the sharing future also drops the driver, any in-flight
                            // request and unsent output. Never carry them into a new grant.
                            let Pairing::Paired { id, .. } = &self.pairing else { return Err(STORAGE) };
                            let target = id.clone();
                            let stopped = tokio::select! {
                                biased;
                                cmd = interrupted(&mut rx, target) => match cmd {
                                    Some(Control::Link(false)) => { linked = false; Err(0) }
                                    Some(Control::Removed(_)) => Err(410),
                                    Some(_) => Ok(()),
                                    None => return Ok(()),
                                },
                                result = self.share(terminal, emit) => result,
                            };
                            match stopped {
                                Err(410) => { self.remove(emit)?; continue; }
                                Err(401) => { emit(BackendEvent::SignedOut); return Ok(()); }
                                _ => emit(self.event(false, false, stopped.err().map(|_| "Desktop sharing stopped.".into()))),
                            }
                        }
                    },
                    _ = sleep_until(next_poll), if !matches!(self.pairing, Pairing::Removed) => {},
                }
                if let Pairing::Pending { key } = &self.pairing {
                    // Persist before making the first request: even an unknown outcome
                    // must retry the same key, never register a second computer.
                    self.save()?;
                    match exchange(&self.c, api::pair_machine(pair_request(key.clone()))).await {
                        Ok(pair) if !pair.id.is_empty() => {
                            self.pairing = Pairing::Paired {
                                key: key.clone(),
                                id: pair.id,
                            };
                            self.save()?;
                            announce = true;
                        }
                        Err(410) => {
                            self.remove(emit)?;
                            continue;
                        }
                        Err(401) => {
                            emit(BackendEvent::SignedOut);
                            return Ok(());
                        }
                        Err(404 | 405 | 200..=299) => return Err(UNSUPPORTED),
                        failure => {
                            let error = if matches!(failure, Err(400)) {
                                "Can’t pair this computer. If you have 32 desktops, forget one first."
                            } else {
                                OFFLINE
                            };
                            unavailable(emit, error);
                            next_poll = Instant::now() + IDLE;
                            continue;
                        }
                    }
                }
                let reply = self.poll(None, false, None).await;
                next_poll = Instant::now() + IDLE;
                match reply {
                    Ok(reply) if reply.removed => self.remove(emit)?,
                    Ok(reply)
                        if !reply.sharing && reply.job.is_none() && reply.viewer.is_none() =>
                    {
                        if announce {
                            emit(self.event(false, false, None));
                        }
                        announce = false;
                    }
                    Err(401) => {
                        emit(BackendEvent::SignedOut);
                        return Ok(());
                    }
                    Err(404 | 405) => return Err(UNSUPPORTED),
                    _ => {
                        self.challenge = None;
                        emit(self.event(false, false, Some(OFFLINE.into())));
                        announce = true;
                    }
                }
            }
        }
    }

    async fn interrupted(rx: &mut mpsc::UnboundedReceiver<Control>, id: String) -> Option<Control> {
        loop {
            match rx.recv().await {
                Some(Control::Link(true)) => continue,
                Some(Control::Removed(target)) if id != target => continue,
                other => return other,
            }
        }
    }

    // Never display server error bodies from requests carrying a private key.
    async fn exchange<T: DeserializeOwned>(c: &SessionCreds, call: api::Call<T>) -> Result<T, u16> {
        let start = SystemTime::now();
        let reply = c
            .execute(call, Some(TIMEOUT.as_secs()))
            .await
            .map_err(|(code, _)| code)?;
        if start.elapsed().map_or(true, |elapsed| elapsed > TIMEOUT) {
            return Err(0);
        }
        Ok(reply)
    }

    impl Device {
        async fn share(&mut self, terminal: bool, emit: &Emit) -> Result<(), u16> {
            let grant = secret();
            // Show Stop immediately on consent, then refresh the list when the
            // server has actually made the computer available to a viewer.
            let mut available = Some(self.event(true, terminal, None));
            let Pairing::Paired { id, key } = &self.pairing else {
                return Err(0);
            };
            let (c, id, key) = (self.c.clone(), id.clone(), key.clone());
            let mut viewer = None;
            let mut publisher: Option<local_publish::Publisher> = None;
            let mut accepted = false;
            let mut next = None;
            let mut job = None;
            let mut last = SystemTime::now();
            let mut watch = tokio::time::interval(Duration::from_millis(200));
            loop {
                if !local_driver::unlocked() {
                    return Err(0);
                }
                let reply = self.poll(Some(&grant), terminal, next.take());
                tokio::pin!(reply);
                let mut received = false;
                let mut cancelled = false;
                let mut wait = Box::pin(sleep(ACTIVE));
                loop {
                    if last.elapsed().map_or(true, |t| t > TIMEOUT + ACTIVE) {
                        return Err(0);
                    }
                    tokio::select! {
                        biased;
                        _ = watch.tick() => {
                            if !local_driver::unlocked() {
                                return Err(0);
                            }
                        }
                        event = async { publisher.as_mut().unwrap().next().await }, if publisher.is_some() => {
                            match event {
                                Some(Ok(local_publish::Event::Accepted)) => accepted = true,
                                Some(Ok(end @ (local_publish::Event::Closed | local_publish::Event::Cancel))) => {
                                    // A takeover also invalidates a job already in flight
                                    // from the broker in this poll's response.
                                    cancelled = true;
                                    job = None;
                                    next = None;
                                    if matches!(end, local_publish::Event::Closed) {
                                        publisher = None;
                                        accepted = false;
                                    }
                                }
                                _ => return Err(0),
                            }
                        }
                        response = &mut reply, if !received => {
                            let response = response?;
                            if response.removed { return Err(410); }
                            if !response.sharing { return Ok(()); }
                            last = SystemTime::now();
                            if let Some(event) = available.take() {
                                emit(event);
                            }
                            received = true;
                            if viewer != response.viewer {
                                viewer = response.viewer;
                                job = None;
                                next = None;
                                accepted = false;
                                publisher = viewer.as_ref().map(|viewer| {
                                    let auth = MachinePublish {
                                        key: key.clone(),
                                        grant: grant.clone(),
                                        viewer: viewer.clone(),
                                    };
                                    local_publish::publish(c.clone(), id.clone(), auth)
                                });
                            }
                            if let Some(request) = response.job && !cancelled {
                                if !accepted || job.is_some() || next.is_some() { return Err(0); }
                                job = Some(Box::pin(execute(request, terminal)));
                            }
                            if next.is_some() { break; }
                            wait.as_mut().reset(tokio::time::Instant::now() + ACTIVE);
                        }
                        result = async { job.as_mut().unwrap().await }, if job.is_some() => {
                            job = None;
                            next = Some(result);
                            if received { break; }
                        }
                        _ = &mut wait, if received => break,
                    }
                }
            }
        }
    }

    async fn execute(job: MachineJob, terminal: bool) -> MachineResult {
        let result = if !terminal && matches!(job.action, MachineAction::Terminal { .. }) {
            Err("Terminal access is off".into())
        } else {
            timeout(
                Duration::from_secs(20),
                local_driver::execute(job.action, terminal),
            )
            .await
            .unwrap_or_else(|_| Err("Desktop action timed out".into()))
        };
        let (output, error) = match result {
            Ok(value) => (Some(value), None),
            Err(message) => (None, Some(message)),
        };
        MachineResult {
            id: job.id,
            output,
            error,
        }
    }
}
