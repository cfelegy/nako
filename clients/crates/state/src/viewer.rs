use crate::{ActiveModal, AppState};
use base64::Engine;
use nako_client_audio::skydive_audio::Call;
use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{
    AccountChoice, AccountPointer, DesktopInput as Input, DesktopReply, DesktopRequest as Request,
    HistoryMessage, Live, SkydiveActivity, SkydiveAnnotations, SkydiveCommand, SkydiveCursor,
    SkydiveStatus,
};
use rune::{Image, Key, KeyEvent, Pixels, TextEdit, Tx};
use std::sync::Arc;

#[derive(Default)]
pub struct ViewerChat {
    pub request: Arc<()>,
    pub live_since_request: bool,
    pub session: Option<String>,
    pub messages: Vec<HistoryMessage>,
    pub refresh_from: Option<i64>,
    pub loaded: bool,
    pub running: bool,
    pub live: Option<Live>,
    pub last_seq: u32,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct Viewer {
    pub id: Arc<()>,
    pub name: String,
    pub machine: Option<String>,
    pub login: Login,
    pub ticket: Option<String>,
    instance: String,
    retries: u8,
    retry_at: Option<f64>,
    stopping: bool,
    pub hash: String,
    pub frame: Option<Pixels>,
    pub stream: Option<tokio::sync::oneshot::Sender<()>>,
    pub decoding: Option<Image>,
    pub next: f64,
    pub status_next: f64,
    hidden: bool,
    pub sending: bool,
    pub pending: Vec<Input>,
    pub error: Option<String>,
    pub maximized: bool,
    pub zoom: f32,
    pub pan: [f32; 2],
    pub keyboard: Option<TextEdit>,
    pub check_focus: bool,
    pub awaiting_focus: bool,
    pub skydive: SkydiveControls,
    pub local_dive: bool,
    pub chat: ViewerChat,
    pub chat_focused: bool,
}

impl Viewer {
    pub fn command(&self, request: Request) -> BackendCmd {
        BackendCmd::ViewDesktop {
            name: self.name.clone(),
            machine: self.machine.clone(),
            id: self.id.clone(),
            request,
        }
    }

    pub(crate) fn for_machine(name: String, id: String) -> Self {
        Self {
            name,
            instance: id.clone(),
            machine: Some(id),
            zoom: 1.,
            ..Self::default()
        }
    }

    pub(crate) fn open_request(&self) -> BackendCmd {
        self.command(Request::Open {
            instance: self.instance.clone(),
        })
    }

    pub(crate) fn close_request(&mut self) -> Option<BackendCmd> {
        let ticket = self.ticket.take()?;
        let stop = self.machine.is_none()
            && (self.stopping || matches!(self.skydive.pending, Some(SkydiveCommand::Stop)));
        Some(self.command(Request::Close {
            ticket,
            stop: stop.then_some(true),
        }))
    }

    pub fn primary_prompt(&self) -> Prompt {
        if self.machine.is_some() && !self.local_dive {
            Prompt::PrivateChat
        } else {
            Prompt::Dive
        }
    }

    /// Effective composer mode for the viewer chat panel.
    pub fn active_prompt(&self) -> Prompt {
        if self.machine.is_some() && !self.local_dive {
            Prompt::PrivateChat
        } else {
            self.skydive.prompt.unwrap_or(Prompt::Dive)
        }
    }

    pub fn hide(&mut self, tx: &mut Tx) {
        self.pending.clear();
        self.pending.push(Input::Release);
        self.set_keyboard(false, tx);
        self.login.pointer = None;
        if let Some(call) = &mut self.skydive.call {
            if !call.started {
                self.skydive.call = None;
            } else if !call.muted && let Err(error) = call.toggle_mute() {
                self.skydive.failed(error);
            }
        }
        tx.request_poll();
    }

    pub fn push(&mut self, event: Input) {
        if self.login.visible() {
            return;
        }
        // Only stop automation on manual input if automation is actually running on a shared machine.
        if self.machine.is_some()
            && self.skydive.live()
            && !matches!(event, Input::Motion { .. } | Input::Release)
        {
            self.skydive.stop();
        }
        // Collapse pointer travel, never a button transition or a keystroke.
        if matches!(event, Input::Motion { .. })
            && matches!(self.pending.last(), Some(Input::Motion { .. }))
        {
            self.pending.pop();
        }
        self.pending.push(event);
    }

    pub fn tap_key(&mut self, code: u32) {
        self.push(Input::Key { code, down: true });
        self.push(Input::Key { code, down: false });
    }

    pub fn cancel_focus_check(&mut self) {
        self.check_focus = false;
        self.awaiting_focus = false;
    }

    pub fn set_keyboard(&mut self, show: bool, tx: &mut Tx) {
        self.cancel_focus_check();
        if show {
            self.keyboard.get_or_insert_with(|| TextEdit::new(" "));
            tx.focus_when_shown("desktop-keyboard", false);
        } else {
            self.keyboard = None;
        }
    }

    pub fn key(&mut self, ev: &KeyEvent) {
        let shortcut = ev.mods.primary() || ev.mods.ctrl || ev.mods.alt;
        let letter = match &ev.key {
            Key::Text(t) if !shortcut => {
                self.push(Input::Text { value: t.clone() });
                return;
            }
            Key::Text(t) => t.chars().next(),
            Key::Command(c) => Some(*c),
            _ => None,
        };
        // Linux input codes for navigation keys and shortcuts on the remote host.
        let code = match ev.key {
            Key::Backspace => 14,
            Key::Tab => 15,
            Key::Enter => 28,
            Key::Home => 102,
            Key::Up => 103,
            Key::PageUp => 104,
            Key::Left => 105,
            Key::Right => 106,
            Key::End => 107,
            Key::Down => 108,
            Key::PageDown => 109,
            Key::Insert => 110,
            Key::Delete => 111,
            Key::Function(i @ 1..=10) => 58 + u32::from(i),
            Key::Function(i @ 11..=12) => 76 + u32::from(i),
            _ => {
                let Some(c) = letter else { return };
                let Some(i) = "1234567890-=\0\0qwertyuiop[]\0\0asdfghjkl;'`\0\\zxcvbnm,./"
                    .find(c.to_ascii_lowercase())
                else {
                    return;
                };
                i as u32 + 2
            }
        };
        let modifiers = [
            (
                ev.mods.primary() || ev.mods.ctrl || matches!(ev.key, Key::Command(_)),
                29,
            ),
            (ev.mods.shift, 42),
            (ev.mods.alt, 56),
        ];
        for (held, code) in modifiers {
            if held {
                self.push(Input::Key { code, down: true });
            }
        }
        self.tap_key(code);
        for (held, code) in modifiers.into_iter().rev() {
            if held {
                self.push(Input::Key { code, down: false });
            }
        }
    }
}

impl AppState {
    pub fn open_viewer(&mut self, name: String, instance: String, tx: &mut Tx) {
        self.start_viewer(name, instance, None, tx);
    }

    pub fn open_machine(&mut self, id: &str, tx: &mut Tx) {
        if !self.can_view_machine(id) {
            return;
        }
        let Some(machine) = self.machines.find(id) else {
            return;
        };
        let name = machine.name.clone();
        self.close_popovers();
        self.start_viewer(name, id.to_owned(), Some(id.to_owned()), tx);
    }

    fn start_viewer(
        &mut self,
        name: String,
        instance: String,
        machine: Option<String>,
        tx: &mut Tx,
    ) {
        let viewer = Viewer {
            name,
            machine,
            instance: instance.clone(),
            zoom: 1.,
            ..Viewer::default()
        };
        self.send_cmd(viewer.command(Request::Open { instance }));
        self.desktops.viewer = Some(viewer);
        self.modal = ActiveModal::DesktopViewer;
        self.update_desktop_preview(tx);
    }

    pub fn disconnect_viewer(&mut self) {
        let Some(mut v) = self.desktops.viewer.take() else {
            return;
        };
        if let Some(cmd) = v.close_request() {
            self.send_cmd(cmd);
        }
        self.restore_chat_watch(v.chat.session.as_deref());
    }

    fn restore_chat_watch(&self, previous: Option<&str>) {
        if previous.is_none() || previous == self.current_session_id() {
            return;
        }
        self.watch_visible_chat();
        if let Some(id) = self.current_session_id() {
            self.refresh_session(id.to_owned());
        }
    }

    fn sync_viewer_chat(&mut self) {
        let Some(v) = self.desktops.viewer.as_mut() else {
            return;
        };
        let status = v.skydive.status.as_ref();
        let session = status.and_then(|st| st.session.as_deref());
        let seq = status.and_then(|st| st.chat_seq).unwrap_or_default();
        if session != v.chat.session.as_deref() {
            let previous = v.chat.session.take();
            v.chat = ViewerChat {
                session: session.map(str::to_owned),
                last_seq: seq,
                ..ViewerChat::default()
            };
            if session.is_none() {
                self.restore_chat_watch(previous.as_deref());
                return;
            }
            self.watch_visible_chat();
        } else if seq != v.chat.last_seq {
            v.chat.last_seq = seq;
        } else {
            return;
        }
        self.refresh_viewer_chat();
    }

    pub fn refresh_viewer_chat(&mut self) {
        let Some(v) = self.desktops.viewer.as_mut() else {
            return;
        };
        let Some(session) = v.chat.session.clone() else {
            return;
        };
        let request = Arc::new(());
        v.chat.request = request.clone();
        v.chat.live_since_request = false;
        let since = v.chat.refresh_from;
        self.send_cmd(BackendCmd::LoadViewerChat { session, since, request });
    }

    pub fn poll_viewer(&mut self, tx: &mut Tx) {
        let Some(v) = self.desktops.viewer.as_mut() else {
            return;
        };
        let Some(ticket) = v.ticket.clone() else {
            if let Some(at) = v.retry_at
                && tx.window_visible()
            {
                if tx.clock() < at {
                    tx.wake_at(at);
                } else {
                    v.retry_at = None;
                    let cmd = v.command(Request::Open {
                        instance: v.instance.clone(),
                    });
                    self.send_cmd(cmd);
                }
            }
            return;
        };
        // Visible JPEG requests renew the lease. A stream or hidden pane needs
        // an independent heartbeat, even when there is no input.
        let hidden = !tx.window_visible();
        let poll_status = hidden || v.stream.is_some() || v.skydive.live() || v.login.visible();
        if !v.sending
            && (hidden != v.hidden
                || (poll_status && tx.clock() >= v.status_next)
                || v.login.pointer.is_some()
                || !v.pending.is_empty()
                || v.skydive.pending.is_some())
        {
            let interval = if hidden {
                2.
            } else if v.login.visible() {
                0.06
            } else {
                v.skydive.interval()
            };
            v.hidden = hidden;
            v.status_next = tx.clock() + interval;
            tx.wake_at(v.status_next);
            v.sending = true;
            let events = std::mem::take(&mut v.pending);
            // Flush manual input before starting automation on a shared computer.
            let skydive = if v.machine.is_some() && !events.is_empty() && v.skydive.live() {
                None
            } else {
                v.skydive.next_command(tx.clock())
            };
            v.stopping = matches!(skydive, Some(SkydiveCommand::Stop));
            v.awaiting_focus = std::mem::take(&mut v.check_focus);
            let pointer = v.login.pointer.take();
            let cmd = v.command(Request::Input {
                hidden: hidden.then_some(true),
                pointer,
                revision: v.login.revision,
                check_focus: v.awaiting_focus.then_some(true),
                skydive,
                ticket: ticket.clone(),
                events,
            });
            self.send_cmd(cmd);
        }
        let v = self.desktops.viewer.as_mut().unwrap();
        if !hidden && v.stream.is_none() && tx.clock() >= v.next && v.decoding.is_none() {
            v.next = f64::INFINITY;
            let cmd = v.command(Request::Frame {
                ticket,
                previous: v.hash.clone(),
            });
            self.send_cmd(cmd);
        }
    }

    pub fn receive_viewer(
        &mut self,
        id: Arc<()>,
        name: String,
        machine: Option<String>,
        result: Result<DesktopReply, String>,
        tx: &mut Tx,
    ) {
        if self.local_dive.owns(&id) {
            self.receive_local_dive(result, tx);
            return;
        }
        let Some(v) = self
            .desktops
            .viewer
            .as_mut()
            .filter(|v| Arc::ptr_eq(&v.id, &id))
        else {
            // Closed before acquisition completed.
            if let Ok(reply) = result
                && reply.hash.is_none()
            {
                self.send_cmd(BackendCmd::ViewDesktop {
                    name,
                    machine,
                    id,
                    request: Request::Close {
                        ticket: reply.ticket,
                        stop: None,
                    },
                });
            }
            return;
        };
        match result {
            Err(error) => {
                let close = v.close_request();
                let retry = v.machine.is_none()
                    && (close.is_some() || v.retries > 0)
                    && v.retries < 6
                    && (matches!(
                        error.as_str(),
                        "Desktop video disconnected"
                            | "Desktop viewer expired"
                            | "Desktop viewer closed"
                            | "Desktop is in use"
                            | "Desktop control unavailable"
                            | "Private handoff in progress"
                    ) || error.starts_with("Network error:"));
                // Rotate the reply id and discard input and media from the old ticket.
                *v = Viewer {
                    name,
                    machine,
                    instance: std::mem::take(&mut v.instance),
                    retries: v.retries,
                    chat: std::mem::take(&mut v.chat),
                    zoom: v.zoom,
                    pan: v.pan,
                    maximized: v.maximized,
                    ..Viewer::default()
                };
                if retry {
                    let at = tx.clock() + 0.25 * f64::from(1u32 << v.retries);
                    v.retries += 1;
                    v.retry_at = Some(at);
                    tx.wake_at(at);
                } else {
                    v.error = Some(error);
                }
                if let Some(cmd) = close {
                    self.send_cmd(cmd);
                }
            }
            Ok(reply) if v.error.is_none() => {
                let status_update = reply.hash.is_none();
                if status_update {
                    if v.machine.is_some() {
                        v.local_dive = reply.local_dive == Some(true);
                        if !v.local_dive && v.skydive.prompt == Some(Prompt::Dive) {
                            v.skydive.prompt = Some(Prompt::PrivateChat);
                            if v.skydive.live() {
                                v.skydive.stop();
                            }
                        }
                    } else {
                        v.receive_login(&reply, tx);
                        if v.ticket.is_none()
                            && reply.skydive.as_ref().is_some_and(|s| s.nako == Some(true))
                        {
                            v.skydive.prompt = Some(Prompt::PrivateChat);
                        }
                    }
                    v.skydive.receive(reply.skydive);
                }
                if let Some(hash) = reply.hash {
                    let changed = reply.jpeg.is_some();
                    if let Some(jpeg) = reply.jpeg
                        && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(jpeg)
                    {
                        v.decoding = Some(self.image_cache.load(bytes));
                    }
                    v.hash = hash;
                    v.next = tx.clock() + if changed { 0.018 } else { 0.085 };
                    tx.wake_at(v.next);
                } else if v.ticket.is_none() {
                    v.ticket = Some(reply.ticket.clone());
                    if reply.stream == Some(true) {
                        let (handle, stop) = tokio::sync::oneshot::channel();
                        v.stream = Some(handle);
                        v.status_next = tx.clock() + 2.;
                        tx.wake_at(v.status_next);
                        self.send_cmd(BackendCmd::StreamDesktop {
                            name,
                            machine,
                            id,
                            ticket: reply.ticket,
                            stop,
                        });
                    }
                } else {
                    v.sending = false;
                    v.stopping = false;
                    if v.awaiting_focus {
                        v.set_keyboard(reply.editable.unwrap_or(false), tx);
                    }
                }
                if status_update {
                    self.sync_viewer_chat();
                }
                tx.request_poll();
            }
            _ => {}
        }
    }

    pub fn viewer_ready(&mut self, id: Arc<()>, pixels: Pixels, tx: &mut Tx) {
        if self.local_dive.owns(&id) {
            self.local_dive_ready(pixels, tx);
            return;
        }
        if let Some(v) = &mut self.desktops.viewer
            && Arc::ptr_eq(&v.id, &id)
            && v.stream.is_some()
        {
            v.retries = 0;
            v.frame = Some(pixels);
        }
    }

    pub fn finish_viewer_frame(&mut self) -> bool {
        let Some(v) = &mut self.desktops.viewer else {
            return false;
        };
        let Some(frame) = v.decoding.take_if(|i| i.is_ready()) else {
            return false;
        };
        if frame.error().is_some() {
            v.error = Some("Could not display the desktop".into());
        } else {
            v.frame = Some(frame.pixels().clone());
        }
        true
    }

    pub fn remote(&mut self, tx: &mut Tx, f: impl FnOnce(&mut Viewer)) {
        if let Some(v) = &mut self.desktops.viewer
            && tx.window_visible()
            && v.frame.is_some()
            && v.error.is_none()
            && (!v.login.visible() || v.skydive.live() || v.skydive.panel_visible())
        {
            f(v);
            if v.pending.len() > 256 {
                v.pending.clear();
                v.pending.push(Input::Release);
            }
            tx.request_poll();
        }
    }

    pub fn viewer_key(&mut self, ev: &KeyEvent, tx: &mut Tx) -> bool {
        if self
            .desktops
            .viewer
            .as_ref()
            .is_some_and(|v| v.login.visible())
        {
            if ev.key != Key::Escape {
                return false;
            }
            self.close_modal();
            return true;
        }
        if self
            .desktops
            .viewer
            .as_ref()
            .is_some_and(|v| v.chat_focused)
        {
            if ev.key == Key::Escape {
                if let Some(v) = &mut self.desktops.viewer {
                    v.chat_focused = false;
                }
                tx.focus("desktop-viewer", false);
                return true;
            }
            return false;
        }
        if self
            .desktops
            .viewer
            .as_ref()
            .is_some_and(|v| v.skydive.live())
        {
            if ev.key != Key::Escape {
                return false;
            }
            skydive_stop(self, tx);
            return true;
        }
        if ev.key == Key::Escape {
            self.close_modal();
        } else {
            self.remote(tx, |v| v.key(ev));
        }
        true
    }
}

#[derive(Default)]
pub struct Login {
    pub revision: Option<u32>,
    pub origin: Option<String>,
    pub choice: Option<AccountChoice>,
    pub pointer: Option<AccountPointer>,
    pub ready: f64,
}

impl Viewer {
    pub fn receive_login(&mut self, reply: &DesktopReply, tx: &mut Tx) {
        if self.login.revision == reply.revision
            && self.login.origin == reply.signing_in
            && self.login.choice == reply.choice
        {
            return;
        }
        self.set_keyboard(false, tx);
        self.pending.clear();
        self.skydive.handoff();
        self.login = Login {
            revision: reply.revision,
            origin: reply.signing_in.clone(),
            choice: reply.choice.clone(),
            ready: tx.clock() + 0.4,
            ..Login::default()
        };
        self.status_next = tx.clock();
    }
}

pub fn login_point(s: &mut AppState, tx: &mut Tx, id: &str, index: u32, select: bool) {
    let Some(v) = &mut s.desktops.viewer else {
        return;
    };
    if v.login.choice.as_ref().is_none_or(|choice| choice.id != id)
        || v.login.pointer.as_ref().is_some_and(|p| p.select)
        || (select && tx.clock() < v.login.ready)
    {
        return;
    }
    v.login.pointer = Some(AccountPointer {
        id: id.to_owned(),
        index,
        select,
    });
    tx.request_poll();
}

impl Login {
    pub fn visible(&self) -> bool {
        self.origin.is_some()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Prompt {
    Dive,
    PrivateChat,
}

#[derive(Default)]
pub struct SkydiveControls {
    pub status: Option<SkydiveStatus>,
    pub pending: Option<SkydiveCommand>,
    pub prompt: Option<Prompt>,
    pub input: TextEdit,
    pub waiting: bool,
    pub call: Option<Call>,
    pub error: Option<String>,
}

pub fn skydive_set_mode(s: &mut AppState, prompt: Prompt, tx: &mut Tx) {
    s.remote(tx, |v| {
        if v.skydive.live() || (prompt == Prompt::Dive && v.machine.is_some() && !v.local_dive) {
            return;
        }
        v.skydive.prompt = Some(prompt);
    });
    tx.focus_when_shown("skydive-prompt", false);
}

pub fn skydive_stop(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| v.skydive.stop());
}

pub fn skydive_cancel_task(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        if v.skydive.live() {
            v.skydive.pending = Some(SkydiveCommand::CancelTask);
        }
    });
}

pub fn skydive_send(s: &mut AppState, tx: &mut Tx) {
    s.remote(tx, |v| {
        let mode = v.active_prompt();
        if v.skydive.input.text.trim().is_empty()
            || v.skydive.pending.is_some()
            || v.skydive.waiting
            || !v.skydive.panel_visible()
            || v.skydive.call.as_ref().is_some_and(|call| !call.ready)
        {
            return;
        }
        v.cancel_focus_check();
        v.keyboard = None;
        let c = &mut v.skydive;
        let text = c.input.text.clone();
        c.prompt = Some(mode);
        c.error = None;
        c.pending = Some(if mode == Prompt::PrivateChat {
            SkydiveCommand::Nako { text }
        } else {
            SkydiveCommand::Direct { text }
        });
        c.waiting = true;
    });
    tx.focus_when_shown("skydive-prompt", false);
}

pub fn skydive_voice(s: &mut AppState, tx: &mut Tx) {
    let now = tx.clock();
    s.remote(tx, |v| {
        let mode = v.active_prompt();
        if v.skydive.call.is_some() {
            let c = &mut v.skydive;
            if let Some(call) = &mut c.call
                && let Err(error) = call.toggle_mute()
            {
                c.failed(error);
            }
        } else if mode == Prompt::Dive
            && !v.skydive.waiting
            && v.skydive.pending.is_none()
            && v.skydive.status.as_ref().is_some_and(|status| !status.active)
        {
            v.cancel_focus_check();
            v.keyboard = None;
            let c = &mut v.skydive;
            c.prompt = Some(Prompt::Dive);
            c.error = None;
            match Call::open(now) {
                Ok(call) => c.call = Some(call),
                Err(error) => c.error = Some(error),
            }
        }
        v.status_next = now;
    });
}

impl SkydiveControls {
    pub fn panel_visible(&self) -> bool {
        self.status.is_some()
    }

    pub fn live(&self) -> bool {
        self.call.is_some()
            || self.waiting
            || self.status.as_ref().is_some_and(|s| s.active)
    }

    pub fn private_chat(&self) -> bool {
        self.prompt == Some(Prompt::PrivateChat)
    }

    pub fn takeover(&self) -> bool {
        self.status
            .as_ref()
            .is_some_and(|s| s.active && s.takeover == Some(true))
    }

    pub fn waiting_input(&self) -> bool {
        self.status
            .as_ref()
            .is_some_and(|s| s.active && s.waiting_input == Some(true))
    }

    pub fn stop(&mut self) {
        self.call = None;
        self.error = None;
        self.waiting = false;
        self.pending = Some(SkydiveCommand::Stop);
    }

    pub fn handoff(&mut self) {
        if !matches!(self.pending, Some(SkydiveCommand::Stop)) {
            self.pending = None;
        }
        self.input = TextEdit::default();
        self.waiting = false;
        if let Some(call) = &mut self.call {
            // Discard mic samples available on this tick.
            if let Err(error) = call.exchange(0., None) {
                self.failed(error);
            }
        }
    }

    pub fn failed(&mut self, error: String) {
        self.call = None;
        self.waiting = false;
        self.error = Some(error);
        self.pending = Some(SkydiveCommand::Stop);
    }

    pub fn interval(&self) -> f64 {
        if self.call.is_some() {
            0.06
        } else if self.live() {
            0.3
        } else {
            2.
        }
    }

    pub fn next_command(&mut self, now: f64) -> Option<SkydiveCommand> {
        let Some(call) = self.call.as_mut() else {
            return self.pending.take();
        };
        if matches!(
            self.pending,
            Some(SkydiveCommand::Stop | SkydiveCommand::CancelTask)
        ) {
            return self.pending.take();
        }
        let text = match self.pending.take() {
            Some(SkydiveCommand::Direct { text }) => Some(text),
            _ => None,
        };
        let audio = self.status.as_mut()?.audio.take();
        match call.exchange(now, audio) {
            Ok(None) => None,
            Ok(Some(_)) if !call.started => {
                call.started = true;
                Some(SkydiveCommand::Call)
            }
            Ok(Some(pcm)) => Some(SkydiveCommand::Audio {
                pcm: (!call.muted).then_some(pcm),
                text,
            }),
            Err(error) => {
                self.failed(error);
                self.pending.take()
            }
        }
    }

    pub fn receive(&mut self, status: Option<SkydiveStatus>) {
        if status.is_none() {
            *self = Self::default();
            return;
        }
        if self.call.as_ref().is_some_and(|call| call.started)
            && !status.as_ref().unwrap().active
        {
            self.call = None;
            self.pending = None;
        }
        if self.waiting && self.pending.is_none() {
            self.waiting = false;
            if status.as_ref().is_some_and(|s| s.active) {
                self.input = TextEdit::default();
            }
        }
        self.status = status;
    }

    pub fn activity(&self) -> Option<&[SkydiveActivity]> {
        let status = self.status.as_ref().filter(|s| s.active)?;
        status.activity.as_deref()
    }

    pub fn annotations(&self) -> Option<&SkydiveAnnotations> {
        let status = self
            .status
            .as_ref()
            .filter(|s| s.active && !self.takeover())?;
        status
            .annotations
            .as_ref()
            .filter(|a| !a.items.is_empty() && a.width > 0 && a.height > 0)
    }

    pub fn cursor(&self) -> Option<&SkydiveCursor> {
        let status = self.status.as_ref().filter(|s| s.active)?;
        status
            .cursor
            .as_ref()
            .filter(|c| c.width > 0 && c.height > 0)
    }
}
