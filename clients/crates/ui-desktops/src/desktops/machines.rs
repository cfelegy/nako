use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{LocalMachine, MachinePlatform, MachineState};
use nako_client_ui_common::icons;
use nako_client_state::machines::MachineDialog;
use nako_client_state::{ActiveModal, AppState};
use nako_rune_ui::theme::danger_submit_kit;
use nako_client_ui_common::settings_ui::inline_error;
use nako_rune_ui::modal::Modal;
use rune::{Cx, El, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, Checkbox, ControlSize, IconButton, IconButtonVariant, Kit, Skeleton,
    Switch,
};

pub fn section(s: &AppState, k: &Kit, width: f32) -> El {
    let m = &s.machines;
    let mut body = col()
        .w_full()
        .gap(8.0)
        .py(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base);
    if let Some(error) = m.error.as_ref().or(m.load_error.as_ref()) {
        body = body.child(inline_error(error, k));
    }
    if m.sharing && !m.local_id.as_ref().is_some_and(|id| m.find(id).is_some()) {
        body = body.child(
            Button::new("Stop sharing this computer")
                .on_press(AppState::stop_sharing)
                .build(k),
        );
    }
    let Some(rows) = &m.rows else {
        if m.load_error.is_none() {
            body = body.child(Skeleton::new().size(160.0, 12.0).lines(2).build(k));
        }
        return body;
    };
    if cfg!(any(target_os = "macos", target_os = "windows")) && m.local_id.is_none() {
        body = body.child(
            row().child(
                Button::new("Pair this computer")
                    .disabled(!s.machines_online() || m.local_busy)
                    .on_press(|s: &mut AppState| {
                        s.machines.local_busy = true;
                        s.send_cmd(BackendCmd::PairMachine);
                    })
                    .build(k),
            ),
        );
    } else if rows.is_empty() && m.load_error.is_none() {
        body = body.child(
            text("Sign in to Nako on a Mac or Windows PC to add a computer.")
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap(),
        );
    }
    for machine in rows {
        body = body.child(machine_row(s, machine, k, width));
    }
    body
}

fn access(terminal: bool) -> &'static str {
    if terminal {
        "Screen control and terminal"
    } else {
        "Screen control"
    }
}

fn machine_row(s: &AppState, machine: &LocalMachine, k: &Kit, width: f32) -> El {
    let m = &s.machines;
    let local = m.local_id.as_ref() == Some(&machine.id);
    let available = if local {
        m.sharing
    } else {
        machine.state == MachineState::Available
    };
    let platform = match machine.platform {
        MachinePlatform::Windows => "Windows",
        MachinePlatform::Macos => "macOS",
    };
    let (color, status) = if local && m.sharing {
        (k.c.success.fg, format!("{} · Only you", access(m.terminal)))
    } else if !s.machines_online() {
        (k.c.text_muted, format!("{platform} · Status unavailable"))
    } else if available {
        (
            k.c.success.fg,
            format!("{} · Only you", access(machine.terminal)),
        )
    } else if machine.state == MachineState::Offline {
        (k.c.text_muted, format!("{platform} · Offline"))
    } else {
        (k.c.warning.fg, format!("{platform} · Online · Not shared"))
    };
    let mut title = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(el().size(7.0, 7.0).radius(3.5).fill(color))
        .child(
            text(&machine.name)
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .shrink()
                .min_w(0.0)
                .truncate()
                .help(&machine.name),
        );
    if local {
        title = title.child(text("· This computer").font(k.ty.ui).color(k.c.text_muted));
    }
    let mut info = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(12.0)
        .center_y()
        .child(icon(&icons::MONITOR, 20.0).color(k.c.icon_muted))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(title)
                .child(text(status).font(k.ty.small).color(k.c.text_muted).wrap()),
        );
    let mut controls = row().center_y().gap(10.0);
    if available && !local {
        let enabled = s.can_view_machine(&machine.id);
        let id = machine.id.clone();
        let open = move |s: &mut AppState, tx: &mut rune::Tx| s.open_machine(&id, tx);
        if enabled {
            info = info
                .role("button")
                .label(format!("Open {}", machine.name))
                .radius(6.)
                .hover_fill(k.c.hover)
                .on_press(open.clone());
        }
        controls = controls.child(
            Button::new("Open")
                .disabled(!enabled)
                .on_press(open)
                .build(k),
        );
    }
    if local {
        let id = machine.id.clone();
        controls = controls.child(
            Switch::new(m.sharing)
                .label("Share this computer")
                .disabled(!m.sharing && !s.can_share(&id))
                .on_toggle(move |s: &mut AppState| {
                    if s.machines.sharing {
                        s.stop_sharing();
                    } else {
                        s.begin_sharing(&id);
                    }
                })
                .build(k),
        );
    } else if available {
        let id = machine.id.clone();
        controls = controls.child(
            Button::new("Stop sharing")
                .variant(ButtonVariant::Outline)
                .disabled(m.changing())
                .on_press(move |s: &mut AppState| s.stop_remote(id.clone()))
                .build(k),
        );
    }
    let id = machine.id.clone();
    let forget = IconButton::new(&icons::TRASH)
        .variant(IconButtonVariant::Ghost)
        .label(format!("Remove {}", machine.name))
        .disabled(m.changing())
        .on_press(move |s: &mut AppState| {
            s.modal = ActiveModal::Machine(MachineDialog::Forget(id.clone()))
        })
        .build(k);
    let entry = if width < 620.0 && (local || available) {
        col()
            .gap(8.0)
            .child(row().w_full().center_y().child(info).child(forget))
            .child(controls)
    } else {
        row()
            .center_y()
            .gap(10.0)
            .child(info)
            .child(controls)
            .child(forget)
    };
    entry
        .key(format!("machine-{}", machine.id))
        .w_full()
        .py(8.0)
}

pub fn dialog(
    s: &AppState,
    dialog: &MachineDialog,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let m = &s.machines;
    let name = |id: &str| m.find(id).map_or("computer", |row| row.name.as_str());
    let (modal, submit, enabled) = match dialog {
        MachineDialog::Share { id, terminal } => {
            let account =
                s.me.as_ref()
                    .and_then(|me| me.name.as_deref())
                    .filter(|n| !n.is_empty())
                    .map_or(String::new(), |name| format!("Signed in as {name}. "));
            let modal = Modal::new("machine-share", format!("Share {} with Nako?", name(id)))
                .description(format!("{account}Only your account can watch and control this computer. The live screen goes to {}. Dive shares the screen with OpenAI for control. Call also shares the viewer’s mic. Chats can send screen images and tool output to the AI model.", s.origin_str()))
                .child(text("Nako gets full control as you. It can open apps, change files and type commands into a terminal even with the terminal tool off.").font(k.ty.body).color(k.c.text_base).wrap())
                .child(text("Switch to another app to let Nako use it. Closing the window keeps sharing on. To stop, turn sharing off, lock this computer or quit Nako.").font(k.ty.ui).color(k.c.text_muted).wrap())
                .child(Checkbox::new(*terminal).label("Also allow the terminal tool").wrap()
                    .on_toggle(|s: &mut AppState| {
                        if let ActiveModal::Machine(MachineDialog::Share { terminal, .. }) = &mut s.modal {
                            *terminal = !*terminal;
                        }
                    }).build(k));
            (modal, "Share computer", s.can_share(id))
        }
        MachineDialog::Forget(id) => {
            let modal = Modal::new("machine-remove", format!("Remove {}?", name(id)))
                .description("Sharing will stop. To add this computer again, pair it from the desktop app on that computer.");
            (modal, "Remove", !m.changing() && m.find(id).is_some())
        }
    };
    let danger = danger_submit_kit(k);
    let submit_kit = if matches!(dialog, MachineDialog::Forget(_)) {
        &danger
    } else {
        k
    };
    let actions = row()
        .w_full()
        .justify_end()
        .gap(8.0)
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Large)
                .on_press(AppState::close_modal)
                .build(k),
        )
        .child(
            Button::new(submit)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Large)
                .disabled(!enabled)
                .on_press(AppState::confirm_machine)
                .build(submit_kit),
        );
    modal.footer(actions).build(k, cx, layer);
}
