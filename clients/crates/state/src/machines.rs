use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{LocalMachine, MachineState};
use crate::{ActiveModal, ActiveRoute, AppState, Screen};
use rune::Tx;

#[derive(Clone, Debug)]
pub enum MachineDialog {
    Share { id: String, terminal: bool },
    Forget(String),
}

enum Change {
    Stop(String),
    Forget(String),
}

#[derive(Default)]
pub struct Machines {
    pub rows: Option<Vec<LocalMachine>>,
    pub refresh_at: f64,
    pub load_error: Option<String>,
    pub local_id: Option<String>,
    #[cfg(target_os = "macos")]
    permission_for: Option<String>,
    pub sharing: bool,
    pub terminal: bool,
    pub local_busy: bool,
    change: Option<Change>,
    pub error: Option<String>,
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    pub tray: Option<rune::Tray>,
    loading: bool,
}

impl Machines {
    pub fn loaded(&mut self, result: Result<Vec<LocalMachine>, String>, tx: &mut Tx) {
        self.loading = false;
        // A stop or pairing change may have invalidated the in-flight list.
        if self.refresh_at == 0.0 {
            return;
        }
        match result {
            Ok(mut rows) => {
                rows.sort_by_key(|m| Some(&m.id) != self.local_id.as_ref());
                self.rows = Some(rows);
                self.load_error = None;
            }
            Err(error) => self.load_error = Some(error),
        }
        self.refresh_at = tx.clock() + if self.load_error.is_some() { 30.0 } else { 5.0 };
        tx.wake_at(self.refresh_at);
    }

    pub fn set_sharing(&mut self, sharing: bool) {
        #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
        if self.sharing != sharing
            && let Some(tray) = &self.tray
        {
            crate::runtime::update_tray(tray, sharing);
        }
        self.sharing = sharing;
    }

    pub fn local(
        &mut self,
        id: Option<String>,
        sharing: bool,
        terminal: bool,
        error: Option<String>,
    ) {
        self.local_id = id;
        self.set_sharing(sharing);
        self.terminal = terminal;
        self.local_busy = false;
        self.error = error;
        self.refresh_at = 0.0;
    }

    /// The macOS permission guide is open.
    pub fn guiding(&self) -> bool {
        #[cfg(target_os = "macos")]
        return self.permission_for.is_some();
        #[cfg(not(target_os = "macos"))]
        false
    }

    pub fn changing(&self) -> bool {
        self.change.is_some()
    }

    pub fn changed(&mut self, result: Result<(), String>) {
        let change = self.change.take();
        if result.is_ok()
            && let Some(rows) = &mut self.rows
        {
            match change {
                Some(Change::Stop(id)) => {
                    if let Some(row) = rows.iter_mut().find(|row| row.id == id) {
                        row.state = MachineState::Online;
                        row.terminal = false;
                    }
                }
                Some(Change::Forget(id)) => rows.retain(|row| row.id != id),
                None => return,
            }
        }
        self.error = result.err();
        self.refresh_at = 0.0;
    }

    pub fn find(&self, id: &str) -> Option<&LocalMachine> {
        self.rows.as_ref()?.iter().find(|m| m.id == id)
    }
}

impl AppState {
    pub fn poll_machines(&mut self, tx: &Tx) {
        if !self.demo_mode
            && self.screen == Screen::Main
            && self.me.as_ref().is_some_and(|me| me.signed_in)
            && (self.local_dive.starting()
                || (self.route == ActiveRoute::Desktops && tx.window_visible()))
            && !self.machines.loading
            && tx.clock() >= self.machines.refresh_at
        {
            self.machines.loading = true;
            self.machines.refresh_at = f64::INFINITY;
            self.send_cmd(BackendCmd::LoadMachines);
        }
    }

    pub fn machines_online(&self) -> bool {
        self.connected && self.linked && self.machines.load_error.is_none()
    }

    pub fn can_view_machine(&self, id: &str) -> bool {
        let m = &self.machines;
        self.machines_online()
            && !m.changing()
            && m.find(id)
                .is_some_and(|row| row.state == MachineState::Available)
            && m.local_id.as_deref() != Some(id)
    }

    pub fn begin_sharing(&mut self, id: &str) {
        if !self.can_share(id) {
            return;
        }
        #[cfg(target_os = "macos")]
        if nako_local_driver::guide_permissions(finish_permissions) {
            self.machines.permission_for = Some(id.to_owned());
            self.machines.error = None;
            return;
        }
        self.modal = ActiveModal::Machine(MachineDialog::Share {
            id: id.to_owned(),
            terminal: false,
        });
    }

    pub fn stop_sharing(&mut self) {
        self.machines.local_busy = true;
        self.send_cmd(BackendCmd::ShareMachine {
            enabled: false,
            terminal: false,
        });
    }

    pub fn stop_remote(&mut self, id: String) {
        self.machines.change = Some(Change::Stop(id.clone()));
        self.send_cmd(BackendCmd::StopMachine(id));
    }

    pub fn confirm_machine(&mut self) {
        let ActiveModal::Machine(dialog) = self.modal.clone() else {
            return;
        };
        let cmd = match dialog {
            MachineDialog::Share { id, terminal } => {
                if !self.can_share(&id) {
                    return;
                }
                self.machines.local_busy = true;
                BackendCmd::ShareMachine {
                    enabled: true,
                    terminal,
                }
            }
            MachineDialog::Forget(id) => {
                if self.machines.changing() || self.machines.find(&id).is_none() {
                    return;
                }
                if self.machines.local_id.as_ref() == Some(&id) {
                    self.stop_sharing();
                }
                self.machines.change = Some(Change::Forget(id.clone()));
                BackendCmd::ForgetMachine(id)
            }
        };
        self.close_modal();
        self.send_cmd(cmd);
    }

    pub fn can_share(&self, id: &str) -> bool {
        let m = &self.machines;
        self.machines_online()
            && !m.sharing
            && !m.local_busy
            && !m.changing()
            && m.local_id.as_deref() == Some(id)
            && m.find(id)
                .is_some_and(|row| row.state == MachineState::Online)
    }
}

#[cfg(target_os = "macos")]
extern "C" fn finish_permissions(restart: bool) {
    let Some(app) = crate::runtime::app_handle() else {
        return;
    };
    let window = app.clone();
    app.update(move |s, tx| {
        let Some(id) = s.machines.permission_for.take() else {
            return;
        };
        if s.screen != Screen::Main
            || s.machines.local_id.as_ref() != Some(&id)
            || s.machines.sharing
            || matches!(
                s.app_update,
                nako_client_model::AppUpdateState::Installing { .. }
            )
        {
            return;
        }
        if restart {
            s.store_drafts();
            tx.relaunch();
        } else if (s.route == ActiveRoute::Desktops || s.local_dive.starting())
            && matches!(s.modal, ActiveModal::None)
            && s.can_share(&id)
        {
            window.open();
            s.begin_sharing(&id);
        }
    });
}
