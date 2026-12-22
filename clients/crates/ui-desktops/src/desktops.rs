pub mod machines;

use nako_client_ui_common::{is_phone, layout as sidebar, page_header};
use nako_client_ui_common::icons;
use nako_client_model::{DesktopInfo, DesktopState, format_uptime};
use nako_client_state::{ActivePopover, AppState, SettingsPage};
use rune::{Cx, El, Icon, ScrollSpec, SurfaceFit, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Loader, Menu, MenuItem,
    Placement, Skeleton, scroll_bar,
};

pub fn view(s: &AppState, k: &Kit, cx: &mut Cx<AppState>, layer: &mut Vec<El>) -> El {
    let phone = is_phone(cx);
    let safe = cx.safe_area();
    let (w, _) = cx.window_size();
    let sidebar = if !phone {
        (sidebar::width(s, w) * sidebar::progress(s, cx)).round()
    } else {
        0.0
    };
    let width =
        (w - sidebar - safe[1] - safe[3] - if phone { 32.0 } else { 64.0 }).clamp(0.0, 820.0);
    let compact = width < 620.0 || phone;
    let enabled = s.connected && s.desktops_enabled();
    let refresh = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::Ghost)
        .label("Refresh desktops")
        .on_press(AppState::refresh_desktops)
        .build(k);
    let new = if phone {
        IconButton::new(&icons::PLUS)
            .label("New desktop")
            .disabled(!enabled)
            .on_press(AppState::open_create_desktop)
            .build(k)
    } else {
        Button::new("New")
            .variant(ButtonVariant::Outline)
            .leading(icon(&icons::PLUS, 14.0).color(k.c.icon_base))
            .disabled(!enabled)
            .on_press(AppState::open_create_desktop)
            .build(k)
    };
    let mut controls = vec![refresh];
    if s.desktops_enabled() {
        controls.push(new);
    }
    let header = page_header("desktops-header", "Desktops", s, k, cx, controls);
    let mut body = col()
        .w(width)
        .gap(if compact { 0.0 } else { 24.0 })
        .pt(if phone { 0.0 } else { 20.0 })
        .pb(24.0 + safe[2])
        .child(machines::section(s, k, width));
    let state = &s.desktops;
    if s.owner() && !enabled && (s.settings.modules.is_some() || s.settings.modules_unavailable || !s.connected)
    {
        body = body.child(
            col()
                .gap(12.0)
                .py(20.0)
                .items_start()
                .child(
                    text(if !s.connected {
                        "Not connected to Nako."
                    } else if s.settings.modules_unavailable {
                        "Modules are unavailable."
                    } else {
                        "Hosted desktops aren’t enabled."
                    })
                    .font(k.ty.ui)
                    .color(k.c.text_muted),
                )
                .child(
                    Button::new("Manage modules")
                        .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                            s.open_settings(SettingsPage::Modules, tx)
                        })
                        .build(k),
                ),
        );
    } else if enabled {
        if let Some(error) = state.error.as_ref().or(state.load_error.as_ref()) {
            body = body.child(
                row()
                    .w_full()
                    .center_y()
                    .child(
                        text(error)
                            .font(k.ty.small)
                            .color(k.c.danger.fg)
                            .grow(1.0)
                            .min_w(0.0)
                            .wrap(),
                    )
                    .child(
                        IconButton::new(&icons::CLOSE)
                            .variant(IconButtonVariant::Ghost)
                            .label("Dismiss")
                            .on_press(|s: &mut AppState| {
                                s.desktops.error = None;
                                s.desktops.load_error = None;
                            })
                            .build(k),
                    ),
            );
        }
        if state.loaded && state.rows.is_empty() {
            body = body.child(
                text("No desktops yet.")
                    .font(k.ty.ui)
                    .color(k.c.text_muted)
                    .py(16.0),
            );
        }
        let columns = if compact { 1 } else { 2 };
        let card_width = if compact { width } else { (width - 20.0) / 2.0 };
        let count = if !state.loaded && state.error.is_none() && state.load_error.is_none() {
            4
        } else {
            state.rows.len()
        };
        for start in (0..count).step_by(columns) {
            let mut line = row().w_full().gap(20.0);
            for i in start..(start + columns).min(count) {
                line = line.child(desktop(s, state.rows.get(i), card_width, compact, k, layer));
            }
            body = body.child(line);
        }
    }
    let viewport = col()
        .key("desktop-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .items_center()
        .pl(safe[3])
        .pr(safe[1])
        .scroll(ScrollSpec::default())
        .child(body);
    col()
        .key("desktops-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full()
        .fill(k.c.bg_base)
        .child(header)
        .child(
            scroll_bar(k, "desktop-area", "desktop-scroll", viewport)
                .grow(1.0)
                .min_h(0.0)
                .w_full(),
        )
}

fn desktop(
    s: &AppState,
    desktop: Option<&DesktopInfo>,
    card_width: f32,
    compact: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let preview_width = if compact {
        (card_width * 0.39).min(210.0)
    } else {
        card_width
    };
    let entry = if compact {
        row()
            .center_y()
            .gap(12.0)
            .py(18.0)
            .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
    } else {
        col().gap(12.0)
    }
    .w(card_width);
    let screen = el()
        .size(preview_width, preview_width * 9.0 / 16.0)
        .radius(if compact { 6.0 } else { 10.0 });
    let Some(d) = desktop else {
        return entry
            .a11y_hidden()
            .child(screen.fill(k.c.layer_01))
            .child(Skeleton::new().size(108.0, 12.0).lines(2).build(k));
    };
    let busy = s.desktops.busy.contains(&d.name);
    let mut preview = thumbnail(screen, s, d, compact, k);
    let action = primary_action(d).filter(|_| !busy);
    if let Some(action) = action.clone() {
        preview = preview
            .role("button")
            .focusable(compact)
            .label(format!("{} {}", action.label(), d.name))
            .on_press(move |s: &mut AppState, tx: &mut rune::Tx| action.run(s, tx));
    }
    let mut details = row()
        .grow(1.0)
        .min_w(0.0)
        .center_y()
        .gap(6.0)
        .child(description(s, d, compact, action.clone(), k));
    if busy {
        details = details.child(Loader::new().size(16.0).color(k.c.icon_muted).build(k));
    } else {
        if !compact && let Some(action) = action.clone() {
            let mut button = Button::new(action.label()).control_size(ControlSize::Regular);
            if matches!(action, Primary::Open(..)) {
                button = button.trailing(icon(&icons::EXPAND_DESKTOP, 13.0).color(k.c.icon_base));
            }
            details = details.child(
                button
                    .on_press(move |s: &mut AppState, tx: &mut rune::Tx| action.run(s, tx))
                    .build(k),
            );
        }
        details = details.child(actions(s, d, action, k, layer));
    }
    if !compact {
        details = details.w_full();
    }
    entry
        .key(format!("desktop-{}", d.name))
        .child(preview)
        .child(details)
}

fn thumbnail(screen: El, s: &AppState, d: &DesktopInfo, compact: bool, k: &Kit) -> El {
    let screen = screen
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .center();
    if d.state != DesktopState::Stopped
        && let Some(image) = s.desktops.previews.get(&d.name)
        && image.error().is_none()
    {
        return screen.pixels_fit(image.pixels(), SurfaceFit::Fit);
    }
    let (glyph, label) = match d.state {
        DesktopState::Stopped => (&icons::MONITOR_OFF, "Stopped"),
        DesktopState::Starting => (&icons::MONITOR, "Starting"),
        DesktopState::Running => (&icons::MONITOR, "No preview"),
    };
    screen.child(
        col()
            .items_center()
            .gap(if compact { 4.0 } else { 8.0 })
            .child(icon(glyph, if compact { 18.0 } else { 28.0 }).color(k.c.icon_muted))
            .child(text(label).color(k.c.text_muted).font(if compact {
                k.ty.small
            } else {
                k.ty.ui
            })),
    )
}

fn description(
    s: &AppState,
    d: &DesktopInfo,
    compact: bool,
    action: Option<Primary>,
    k: &Kit,
) -> El {
    let (color, status) = match d.state {
        DesktopState::Running => (
            k.c.success.fg,
            d.since.map_or_else(
                || "Running".into(),
                |ts| format!("Running · {}", format_uptime(ts)),
            ),
        ),
        DesktopState::Starting => (k.c.warning.fg, "Starting".into()),
        DesktopState::Stopped => (k.c.text_muted, "Stopped".into()),
    };
    let mut title = row()
        .w_full()
        .center_y()
        .gap(7.0)
        .child(el().size(7.0, 7.0).radius(3.5).fill(color).help(&status))
        .child(
            text(&d.name)
                .font(k.ty.ui_medium)
                .color(k.c.text_base)
                .min_w(0.0)
                .shrink()
                .truncate()
                .help(&d.name),
        );
    if compact && let Some(action) = action {
        title = title.on_press(move |s: &mut AppState, tx: &mut rune::Tx| action.run(s, tx));
    }
    let mut info = col().grow(1.0).min_w(0.0).gap(4.0).child(title);
    let meta = |glyph: &'static Icon, label: &str| {
        row()
            .center_y()
            .gap(5.0)
            .w_full()
            .help(label)
            .child(icon(glyph, 13.0).color(k.c.icon_muted))
            .child(
                text(label)
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .min_w(0.0)
                    .shrink()
                    .truncate(),
            )
    };
    if let Some(task) = &d.task {
        info = info.child(meta(&icons::CALENDAR_CLOCK, task));
    }
    if let Some(id) = &d.owner_chat {
        let title = s
            .sessions
            .iter()
            .find(|r| r.id == *id)
            .map(|r| r.title.as_str())
            .filter(|t| !t.is_empty())
            .unwrap_or("Open chat");
        let id = id.clone();
        info = info.child(
            meta(&icons::MESSAGE_SQUARE, title)
                .role("button")
                .label(format!("Open chat {title}"))
                .focusable(true)
                .radius(4.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_session(id.clone(), tx)),
        );
    }
    if let Some(stack) = &d.stack {
        info = info.child(meta(&icons::BOXES, &format!("Stack · {stack}")));
    }
    if compact || (d.task.is_none() && d.owner_chat.is_none() && d.stack.is_none()) {
        info = info.child(
            text(status)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate(),
        );
    }
    info
}

pub use nako_client_ui_common::desktop_actions::{Primary, primary_action};

fn actions(
    s: &AppState,
    d: &DesktopInfo,
    action: Option<Primary>,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let id = d.name.clone();
    let open = matches!(&s.popover, ActivePopover::DesktopActions(name) if *name == id);
    let mut menu = Menu::new(format!("desktop-actions-{id}"))
        .open(open)
        .standard()
        .placement(Placement::BottomEnd)
        .on_close(AppState::close_popovers)
        .trigger(
            IconButton::new(&icons::MORE)
                .variant(IconButtonVariant::Ghost)
                .label(format!("Actions for {id}"))
                .on_press(move |s: &mut AppState| {
                    s.popover = ActivePopover::DesktopActions(id.clone())
                })
                .build(k),
        );
    if let Some(action) = action {
        menu = menu.item(
            MenuItem::new(action.label())
                .icon(if matches!(action, Primary::Open(..)) {
                    &icons::EXPAND_DESKTOP
                } else {
                    &icons::MONITOR
                })
                .on_select_tx(move |s: &mut AppState, tx| action.run(s, tx)),
        );
    }
    if d.state != DesktopState::Stopped {
        let name = d.name.clone();
        menu = menu.item(MenuItem::new("Stop").icon(&icons::STOP_SQUARE).on_select(
            move |s: &mut AppState| {
                s.close_popovers();
                s.stop_desktop(name.clone());
            },
        ));
    }
    let name = d.name.clone();
    menu.separator()
        .item(
            MenuItem::new("Delete")
                .danger(true)
                .icon(&icons::TRASH)
                .on_select(move |s: &mut AppState| {
                    s.close_popovers();
                    s.open_confirm_purge_desktop(name.clone());
                }),
        )
        .build(k, layer)
}
