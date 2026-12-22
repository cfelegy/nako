//! A Dive call on this computer, shown in the overlay instead of the desktop viewer.

use crate::machines::MachineDialog;
use crate::viewer::Viewer;
use crate::{ActiveModal, AppState, Screen};
use nako_client_audio::skydive_audio::Call;
use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{
    DesktopReply, DesktopRequest as Request, HistoryMessage, MachineState, SkydiveAnnotations,
    SkydiveState,
};
use rune::{Pixels, Tx};
use std::sync::Arc;

/// What the overlay shows. `None` hides it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shown {
    pub starting: bool,
    pub muted: bool,
    pub level: f32,
    pub speaking: bool,
    pub request: Option<String>,
    pub step: Option<String>,
    /// Nako has the pointer.
    pub driving: bool,
    /// What Dive has drawn on the screen.
    pub drawings: Option<SkydiveAnnotations>,
    pub answer: Option<String>,
    pub ended: Option<String>,
}

/// How long to wait for this computer to come online and be shared.
const START_SECONDS: f64 = 30.0;

pub type Overlay = Box<dyn Fn(Option<Shown>)>;

#[derive(Default)]
pub struct LocalDive {
    pub overlay: Option<Overlay>,
    run: Option<Run>,
}

#[derive(Default)]
struct Run {
    deadline: f64,
    /// Sharing was off before, so ending the dive turns it off again.
    asked: bool,
    viewer: Option<Viewer>,
    ready: bool,
    /// What the owner last asked for on this call.
    request: Option<String>,
    ended: Option<(String, f64)>,
}

impl LocalDive {
    pub fn active(&self) -> bool {
        self.run.as_ref().is_some_and(|run| run.ended.is_none())
    }

    /// Waiting for this computer to be listed as shared.
    pub fn starting(&self) -> bool {
        self.active() && self.run.as_ref().is_some_and(|run| run.viewer.is_none())
    }

    pub(crate) fn owns(&self, id: &Arc<()>) -> bool {
        self.viewer().is_some_and(|v| Arc::ptr_eq(&v.id, id))
    }

    fn viewer(&self) -> Option<&Viewer> {
        self.run.as_ref()?.viewer.as_ref()
    }

    fn viewer_mut(&mut self) -> Option<&mut Viewer> {
        self.run.as_mut()?.viewer.as_mut()
    }

    fn show(&self, shown: Option<Shown>) {
        if let Some(overlay) = &self.overlay {
            overlay(shown);
        }
    }
}

impl AppState {
    pub fn toggle_local_dive(&mut self, tx: &mut Tx) {
        if self.local_dive.active() {
            self.stop_local_dive();
            return;
        }
        self.local_dive.run = Some(Run {
            deadline: tx.clock() + START_SECONDS,
            ..Run::default()
        });
        self.machines.error = None;
        self.machines.refresh_at = 0.0;
        self.show_local_dive();
        tx.request_poll();
    }

    pub fn stop_local_dive(&mut self) {
        let Some(run) = self.local_dive.run.take() else {
            return;
        };
        self.local_dive.show(None);
        self.release_local_dive(run);
    }

    fn release_local_dive(&mut self, mut run: Run) {
        // Closing the viewer ends the call on the server.
        if let Some(cmd) = run.viewer.as_mut().and_then(Viewer::close_request) {
            self.send_cmd(cmd);
        }
        if !run.asked {
            return;
        }
        if matches!(self.modal, ActiveModal::Machine(MachineDialog::Share { .. })) {
            self.close_modal();
        }
        if self.machines.sharing || self.machines.local_busy {
            self.stop_sharing();
        }
    }

    /// Ends the dive and leaves the reason on screen for a moment.
    fn end_local_dive(&mut self, reason: String, tx: &mut Tx) {
        let Some(run) = self.local_dive.run.take() else {
            return;
        };
        self.release_local_dive(run);
        let until = tx.clock() + 4.0;
        tx.wake_at(until);
        self.local_dive.show(Some(Shown {
            ended: Some(reason.clone()),
            ..Shown::default()
        }));
        self.local_dive.run = Some(Run {
            ended: Some((reason, until)),
            ..Run::default()
        });
    }

    pub fn mute_local_dive(&mut self, tx: &mut Tx) {
        if let Some(v) = self.local_dive.viewer_mut()
            && let Some(call) = &mut v.skydive.call
            && let Err(error) = call.toggle_mute()
        {
            self.end_local_dive(error, tx);
            return;
        }
        self.show_local_dive();
        tx.request_poll();
    }

    pub fn poll_local_dive(&mut self, tx: &mut Tx) {
        let Some(run) = &self.local_dive.run else {
            return;
        };
        if let Some((_, until)) = &run.ended {
            if tx.clock() >= *until {
                self.local_dive.run = None;
                self.local_dive.show(None);
            } else {
                tx.wake_at(*until);
            }
            return;
        }
        if self.screen != Screen::Main {
            self.stop_local_dive();
        } else if run.viewer.is_some() {
            self.poll_local_call(tx);
        } else {
            self.start_local_dive(tx);
        }
    }

    fn start_local_dive(&mut self, tx: &mut Tx) {
        if let Some(error) = self.machines.load_error.clone().or(self.machines.error.clone()) {
            self.end_local_dive(error, tx);
            return;
        }
        let deadline = self.local_dive.run.as_ref().unwrap().deadline;
        let choosing = !matches!(self.modal, ActiveModal::None) || self.machines.guiding();
        if tx.clock() >= deadline && !choosing {
            self.end_local_dive("Couldn’t share this computer. Check your connection.".into(), tx);
            return;
        }
        tx.wake_at(deadline.max(tx.clock() + 0.5));
        if self.machines.rows.is_none() || self.machines.local_busy {
            return;
        }
        let row = self.machines.local_id.as_deref().and_then(|id| self.machines.find(id)).cloned();
        let Some(row) = row else {
            self.stop_local_dive();
            self.open_desktops(tx);
            return;
        };
        let asked = self.local_dive.run.as_ref().is_some_and(|run| run.asked);
        if !self.machines.sharing {
            if !asked {
                if self.can_share(&row.id) {
                    self.local_dive.run.as_mut().unwrap().asked = true;
                    self.begin_sharing(&row.id);
                }
            } else if !choosing {
                // The share dialog was dismissed.
                self.stop_local_dive();
            }
            return;
        }
        if row.state != MachineState::Available {
            return;
        }
        let viewer = Viewer::for_machine(row.name, row.id);
        self.send_cmd(viewer.open_request());
        self.local_dive.run.as_mut().unwrap().viewer = Some(viewer);
        self.show_local_dive();
        // The driver refuses input over our own window.
        #[cfg(target_os = "macos")]
        nako_local_driver::step_aside();
        tx.minimize();
    }

    fn poll_local_call(&mut self, tx: &mut Tx) {
        if !self.machines.sharing {
            self.end_local_dive("Sharing stopped.".into(), tx);
            return;
        }
        let run = self.local_dive.run.as_mut().unwrap();
        let ready = run.ready;
        let v = run.viewer.as_mut().unwrap();
        let Some(ticket) = v.ticket.clone() else {
            return;
        };
        if v.sending {
            return;
        }
        if tx.clock() < v.status_next {
            tx.wake_at(v.status_next);
            return;
        }
        v.status_next = tx.clock() + if ready { v.skydive.interval() } else { 0.3 };
        tx.wake_at(v.status_next);
        // The call needs a frame first. Until then this only renews the lease.
        let skydive = if ready { v.skydive.next_command(tx.clock()) } else { None };
        if let Some(error) = v.skydive.error.clone() {
            self.end_local_dive(error, tx);
            return;
        }
        v.sending = true;
        let cmd = v.command(Request::Input {
            hidden: ready.then_some(true),
            pointer: None,
            revision: None,
            check_focus: None,
            skydive,
            ticket,
            events: Vec::new(),
        });
        self.send_cmd(cmd);
        self.show_local_dive();
    }

    pub(crate) fn receive_local_dive(&mut self, result: Result<DesktopReply, String>, tx: &mut Tx) {
        let reply = match result {
            Ok(reply) => reply,
            Err(error) => {
                self.end_local_dive(error, tx);
                return;
            }
        };
        let v = self.local_dive.viewer_mut().unwrap();
        if v.ticket.is_none() {
            v.ticket = Some(reply.ticket.clone());
            if reply.local_dive != Some(true) {
                self.end_local_dive("Dive isn’t set up for this computer.".into(), tx);
                return;
            }
            let (handle, stop) = tokio::sync::oneshot::channel();
            v.stream = Some(handle);
            let cmd = BackendCmd::StreamDesktop {
                name: v.name.clone(),
                machine: v.machine.clone(),
                id: v.id.clone(),
                ticket: reply.ticket,
                stop,
            };
            self.send_cmd(cmd);
        } else {
            v.sending = false;
            let started = v.skydive.call.as_ref().is_some_and(|call| call.started);
            v.skydive.receive(reply.skydive);
            if started && v.skydive.call.is_none() {
                let message = v.skydive.status.as_ref().map(|s| s.message.clone());
                self.end_local_dive(
                    message.filter(|m| !m.is_empty()).unwrap_or_else(|| "Dive stopped.".into()),
                    tx,
                );
                return;
            }
            self.load_local_chat();
            self.show_local_dive();
        }
        tx.request_poll();
    }

    /// Reads the chat when the server says it changed, for the words of the request.
    fn load_local_chat(&mut self) {
        let v = self.local_dive.viewer_mut().unwrap();
        let Some(status) = &v.skydive.status else {
            return;
        };
        let seq = status.chat_seq.unwrap_or_default();
        if seq == v.chat.last_seq {
            return;
        }
        let Some(session) = status.session.clone() else {
            return;
        };
        v.chat.last_seq = seq;
        v.chat.request = Arc::new(());
        let request = v.chat.request.clone();
        self.send_cmd(BackendCmd::LoadViewerChat { session, since: None, request });
    }

    pub fn receive_local_chat(&mut self, request: &Arc<()>, messages: &[HistoryMessage]) {
        let Some(v) = self.local_dive.viewer_mut() else {
            return;
        };
        if !Arc::ptr_eq(&v.chat.request, request) {
            return;
        }
        let said = messages.iter().rev().find_map(|m| match m {
            HistoryMessage::User { text, origin, .. }
                if origin.as_ref().is_none_or(|o| matches!(o.r#type.as_str(), "user" | "owner")) =>
            {
                Some(text.clone())
            }
            _ => None,
        });
        self.local_dive.run.as_mut().unwrap().request = said;
        self.show_local_dive();
    }

    /// The first frame means the server can see this computer, so the call can start.
    pub(crate) fn local_dive_ready(&mut self, _: Pixels, tx: &mut Tx) {
        let run = self.local_dive.run.as_mut().unwrap();
        if run.ready {
            return;
        }
        run.ready = true;
        let v = run.viewer.as_mut().unwrap();
        v.status_next = 0.0;
        match Call::open(tx.clock()) {
            Ok(call) => v.skydive.call = Some(call),
            Err(error) => {
                self.end_local_dive(error, tx);
                return;
            }
        }
        self.show_local_dive();
        tx.request_poll();
    }

    fn show_local_dive(&self) {
        let Some(run) = &self.local_dive.run else {
            return;
        };
        let live = run.viewer.as_ref().and_then(|v| {
            // The mic is only live once the call has answered with audio.
            Some((v, v.skydive.call.as_ref().filter(|call| call.ready)?))
        });
        let Some((v, call)) = live else {
            self.local_dive.show(Some(Shown {
                starting: true,
                ..Shown::default()
            }));
            return;
        };
        let status = v.skydive.status.as_ref();
        let step = v.skydive.activity().and_then(|rows| {
            // Finished rows stay for a few seconds, which covers the gap between actions.
            rows.iter()
                .find(|row| matches!(row.state, SkydiveState::Running | SkydiveState::Waiting))
                .or_else(|| rows.first())
                .map(|row| row.label.clone())
        });
        self.local_dive.show(Some(Shown {
            starting: false,
            muted: call.muted,
            level: call.level,
            speaking: status.is_some_and(|s| s.message == "Listening…"),
            request: run.request.clone(),
            driving: step.is_some() && v.skydive.cursor().is_some(),
            drawings: v.skydive.annotations().cloned(),
            step,
            answer: status
                .and_then(|s| s.message.strip_prefix("Nako: "))
                .map(str::to_owned),
            ended: None,
        }));
    }
}
