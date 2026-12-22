use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{ChatStatus, EnvironmentStatus, GroupStatus, UpdateGroup};
use nako_client_ui_common::icons;
use nako_client_model::{
    AgentBuild, AppUpdateState, ChatGroup, GROUP_COLORS, LOAD_CRITICAL_AT, LoadAlertKind,
    MachineLoad, ReleaseCheckStatus, SessionRow, SidebarEntry, app_version, build_kind,
    group_target_and_child_count, load_alert, partition_sidebar_buckets, version_label,
};
use nako_client_state::{ActiveModal, ActivePopover, ActiveRoute, AppState, SettingsPage};
use nako_rune_ui::theme::{group_color, rgb};
use nako_client_ui_common::skeleton;
use rune::{Color, Cx, El, TextStyle, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, MenuItem, Placement, Popover, Sidebar, SidebarRow,
    WindowTitlebar, context_menu,
};

pub use nako_client_ui_common::layout::{Panel, dot, files_width, fits, progress, section_label, width};

pub fn view(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
    phone: bool,
    width: f32,
) -> El {
    let safe = cx.safe_area();
    let new_chat = SidebarRow::new("New chat")
        .icon(&icons::PLUS)
        .height(32.0)
        .on_select(AppState::open_new_chat)
        .build(k)
        .key("sidebar-new-chat");

    // Full-width quiet Find button row.
    let shortcut_hint = if cfg!(target_os = "macos") {
        "⌘K"
    } else {
        "Ctrl+K"
    };
    let mut find_row = row()
        .key("sidebar-find-btn")
        .role("button")
        .label("Find chats")
        .focusable(true)
        .w_full()
        .h(32.0)
        .center_y()
        .gap(8.0)
        .px(8.0)
        .radius(6.0)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| s.open_search())
        .child(icon(&icons::SEARCH, 15.0).color(k.c.icon_muted))
        .child(
            text("Find")
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .grow(1.0),
        );
    if !phone {
        find_row = find_row.child(
            text(shortcut_hint)
                .font(k.ty.small)
                .color(k.c.text_faint),
        );
    }

    let open_id = match &s.route {
        ActiveRoute::Chat(id) => Some(id.as_str()),
        _ => None,
    };

    let buckets = partition_sidebar_buckets(&s.sessions);
    let mut sb = Sidebar::new()
        .label("Chats")
        .inset(8.0)
        .header_gap(4.0)
        .header_padding(if phone { 10.0 + safe[0] } else { 0.0 }, 6.0)
        .row_gap(2.0);
    if !phone {
        let mut insets = cx.chrome_insets();
        insets.trailing = 0.0;
        sb = sb.header(
            WindowTitlebar::from_insets(insets)
                .key("sidebar-top-bar")
                .height(insets.height.max(46.0))
                .leading_padding(4.0)
                .fill(k.c.bg_base)
                .build(k),
        );
    }
    sb = sb.header(new_chat).header(find_row);

    if s.owner() {
        if let Some(inbox) = buckets.inbox {
            sb = sb.child(inbox_row(inbox, open_id == Some(inbox.id.as_str()), k));
        }

        let mut requests = SidebarRow::new("Requests")
            .icon(&icons::INBOX)
            .selected(s.route == ActiveRoute::Requests)
            .height(32.0)
            .on_select(|s: &mut AppState, tx| s.open_requests(tx));
        if s.requests.pending > 0 {
            requests = requests.trailing(
                el().min_w(20.0).h(20.0).px(5.0).radius(10.0).center().fill(k.c.bg_accent)
                    .child(text(s.requests.pending.to_string()).font(k.ty.small).color(Color::WHITE)),
            );
        }
        sb = sb.child(requests.build(k).key("sb-requests"));
    }

    let mut desktops = SidebarRow::new("Desktops")
        .icon(&icons::MONITOR)
        .selected(s.route == ActiveRoute::Desktops)
        .height(32.0)
        .on_select(AppState::open_desktops);
    if s.machines.sharing {
        desktops = desktops.trailing(text("Sharing").font(k.ty.small).color(k.c.success.fg));
    }
    sb = sb.child(desktops.build(k).key("sb-desktops"));

    if !s.sessions_loaded && !s.demo_mode {
        sb = sb.child(skeleton::sidebar_rows(6, k));
    } else if s.sessions.is_empty() {
        sb = sb.child(
            el().px(8.0).py(10.0).child(
                text("no chats yet")
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            ),
        );
    } else {
        for (label, entries) in buckets.sections {
            sb = sb.child(section_label(label, k));
            for entry in entries {
                match entry {
                    SidebarEntry::Chat(r) => {
                        sb = sb.child(chat_row(s, r, open_id == Some(r.id.as_str()), k, layer));
                    }
                    SidebarEntry::Group(group, rows) => {
                        sb = sb.child(group_block(s, &group, &rows, open_id, k, layer));
                    }
                }
            }
        }
    }

    // Footer: connection dot + version on left, Settings gear on right (no theme toggle).
    sb = sb.footer(footer(s, k, layer, phone, safe[2]));

    col()
        .key("sidebar-frame")
        .w(width)
        .h_full()
        .min_h(0.0)
        .pl(safe[3])
        .fill(k.c.bg_base)
        .border_sides([0.0, 1.0, 0.0, 0.0], k.c.border_base)
        .child(sb.build(k))
}


fn inbox_row(r: &SessionRow, selected: bool, k: &Kit) -> El {
    let id = r.id.clone();
    let has_unread = r.unread || (r.finished && !selected);
    let mut item = SidebarRow::new("Notifications")
        .icon(&icons::BELL)
        .selected(selected)
        .height(32.0)
        .on_select(move |s: &mut AppState, tx| s.open_session(id.clone(), tx));
    if has_unread {
        item = item.trailing(dot(k.c.success.icon));
    }
    item.build(k).key(format!("sb-{}", r.id))
}

/// A chat group: always shown as a single collapsed sidebar row that opens the group's main
/// chat; child threads are accessed from the composer group dock inside the group.
fn group_block(
    s: &AppState,
    group: &ChatGroup,
    rows: &[&SessionRow],
    open_id: Option<&str>,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let swatch = group_color(&group.color);
    let gid_ctx = group.id.clone();

    let ctx_point = match &s.popover {
        ActivePopover::GroupContext { group_id, point } if group_id == &group.id => Some(*point),
        _ => None,
    };

    let (lead_id, child_count) = group_target_and_child_count(group, rows);
    let holds_open =
        lead_id.is_some_and(|l| open_id == Some(l)) || rows.iter().any(|r| open_id == Some(r.id.as_str()));

    let needs_attention = rows.iter().any(|r| {
        matches!(r.status, Some(ChatStatus::NeedsYou) | Some(ChatStatus::Failed))
            || r.group_status == Some(GroupStatus::NeedsYou)
    });
    let working = rows.iter().any(|r| {
        r.status == Some(ChatStatus::Working) || r.group_status == Some(GroupStatus::Working)
    });
    let unread = rows
        .iter()
        .any(|r| r.finished && open_id != Some(r.id.as_str()));

    let mut rollup = row().center_y().gap(6.0);
    let mut has_rollup = false;
    if needs_attention {
        rollup = rollup.child(small_dot(k.c.warning.icon));
        has_rollup = true;
    }
    if working {
        rollup = rollup.child(small_dot(k.c.bg_accent));
        has_rollup = true;
    }
    if !needs_attention && !working && unread {
        rollup = rollup.child(small_dot(k.c.success.icon));
        has_rollup = true;
    }
    if child_count > 0 {
        rollup = rollup.child(
            text(child_count.to_string())
                .font(k.ty.small)
                .color(k.c.text_muted),
        );
        has_rollup = true;
    }

    let mut item = SidebarRow::new(&group.name)
        .avatar(el().size(10.0, 10.0).radius(3.0).fill(swatch))
        .title_style(TextStyle {
            weight: 500.0,
            ..k.ty.ui
        })
        .selected(holds_open || ctx_point.is_some())
        .height(32.0);
    if has_rollup {
        item = item.trailing(rollup.key(format!("grp-rollup-{}", group.id)));
    }
    if let Some(tid) = lead_id {
        let open_target = tid.to_owned();
        item = item.on_select(move |s: &mut AppState, tx| s.open_session(open_target.clone(), tx));
    }

    let header = item
        .build(k)
        .key(format!("grp-hdr-{}", group.id))
        .on_secondary_press(move |s: &mut AppState, press, _| {
            s.popover = ActivePopover::GroupContext {
                group_id: gid_ctx.clone(),
                point: press,
            };
        });

    // Color swatches inside right-click context menu for group
    let mut swatches = row().w_full().center_y().gap(6.0).px(8.0).py(4.0);
    for &color_name in GROUP_COLORS {
        let gid_col = group.id.clone();
        let col_val = color_name.to_owned();
        let active = group.color == color_name;
        swatches = swatches.child(
            el().role("button")
                .label(format!("Group color {color_name}"))
                .focusable(true)
                .size(18.0, 18.0)
                .radius(5.0)
                .fill(group_color(color_name))
                .border(if active { 2.0 } else { 0.0 }, k.c.text_base)
                .on_press(move |s: &mut AppState| {
                    for row in &mut s.sessions {
                        if let Some(ref mut g) = row.group
                            && g.id == gid_col
                        {
                            g.color = col_val.clone();
                        }
                    }
                    s.send_cmd(BackendCmd::UpdateGroup {
                        group: gid_col.clone(),
                        body: UpdateGroup {
                            color: Some(col_val.clone()),
                            ..Default::default()
                        },
                    });
                    s.close_popovers();
                }),
        );
    }

    let g_rename = group.clone();
    let gid_arc = group.id.clone();
    let gid_del = group.id.clone();
    let member_ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();

    let mut menu = context_menu(format!("grp-ctx-{}", group.id), header, ctx_point);
    if let Some(tid) = lead_id {
        let open_target = tid.to_owned();
        menu = menu.item(
            MenuItem::new("Open main chat")
                .icon(&icons::MESSAGE_SQUARE)
                .on_select_tx(move |s: &mut AppState, tx| s.open_session(open_target.clone(), tx)),
        );
    }

    menu.item(
        MenuItem::new("Rename group")
            .icon(&icons::PENCIL)
            .on_select(move |s: &mut AppState| s.start_group_rename(&g_rename)),
    )
    .custom(swatches)
    .separator()
    .item(
        MenuItem::new("Ungroup")
            .icon(&icons::FOLDER_MINUS)
            .on_select(move |s: &mut AppState| {
                s.close_popovers();
                for row in &mut s.sessions {
                    if row.group.as_ref().is_some_and(|g| g.id == gid_del) {
                        row.group = None;
                    }
                }
                s.send_cmd(BackendCmd::DeleteGroup {
                    group: gid_del.clone(),
                });
            }),
    )
    .item(
        MenuItem::new("Archive group")
            .icon(&icons::ARCHIVE)
            .danger(true)
            .on_select(move |s: &mut AppState| {
                s.close_popovers();
                for sid in &member_ids {
                    s.invalidate_cached_session(sid);
                }
                s.send_cmd(BackendCmd::ArchiveGroup {
                    group: gid_arc.clone(),
                    sessions: member_ids.clone(),
                });
            }),
    )
    .on_close(|s: &mut AppState| s.close_popovers())
    .build(k, layer)
}

fn chat_row(
    s: &AppState,
    r: &SessionRow,
    selected: bool,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let id = r.id.clone();
    let id_ctx = r.id.clone();
    let title = if r.title.trim().is_empty() {
        "New chat"
    } else {
        r.title.as_str()
    };

    let ctx_point = match &s.popover {
        ActivePopover::ChatContext { session_id, point } if session_id == &r.id => Some(*point),
        _ => None,
    };

    let mut item = SidebarRow::new(title)
        .selected(selected || ctx_point.is_some())
        .height(32.0)
        .on_select(move |s: &mut AppState, tx| s.open_session(id.clone(), tx));

    if r.temporary == Some(true) {
        item = item.icon(&icons::TEMPORARY);
    }
    if let Some(status_dot) = status_dot(r, selected, k) {
        item = item.trailing(status_dot.key(format!("sb-dot-{}", r.id)));
    }

    let built = item
        .build(k)
        .key(format!("sb-row-{}", r.id))
        .on_secondary_press(move |s: &mut AppState, press, _| {
            s.popover = ActivePopover::ChatContext {
                session_id: id_ctx.clone(),
                point: press,
            };
        });

    let id_pin = r.id.clone();
    let pinned = r.is_pinned();
    let id_ren = r.id.clone();
    let id_grp = r.id.clone();
    let id_snz = r.id.clone();
    let id_arc = r.id.clone();
    let id_del = r.id.clone();

    let mut menu = context_menu(format!("sb-ctx-{}", r.id), built, ctx_point)
        .item(
            MenuItem::new(if pinned { "Unpin" } else { "Pin" })
                .icon(&icons::PIN)
                .on_select(move |s: &mut AppState| {
                    s.close_popovers();
                    if let Some(row) = s.sessions.iter_mut().find(|x| x.id == id_pin) {
                        row.pinned = !pinned;
                    }
                    s.send_cmd(BackendCmd::PinSession {
                        session: id_pin.clone(),
                        pinned: !pinned,
                    });
                }),
        )
        .item(
            MenuItem::new("Rename")
                .icon(&icons::PENCIL)
                .on_select(move |s: &mut AppState| s.start_rename(id_ren.clone())),
        );
    if s.owner() {
        menu = menu.item(
            MenuItem::new("Move to group…")
                .icon(&icons::FOLDER)
                .on_select(move |s: &mut AppState| s.open_group_picker(id_grp.clone())),
        );
    }
    if let Some(ref grp) = r.group {
        let gid = grp.id.clone();
        let is_lead = grp.lead_session.as_deref() == Some(r.id.as_str());
        let next_lead = (!is_lead).then(|| r.id.clone());
        menu = menu.item(
            MenuItem::new(if is_lead {
                "Clear main chat"
            } else {
                "Set as main chat"
            })
            .icon(if is_lead {
                &icons::ARROW_DOWN
            } else {
                &icons::ARROW_UP
            })
            .on_select(move |s: &mut AppState| s.set_group_lead(gid.clone(), next_lead.clone())),
        );
    }
    if s.owner() {
        menu = menu.separator().item(
            MenuItem::new("Snooze…")
                .icon(&icons::CLOCK)
                .on_select(move |s: &mut AppState| s.start_snooze(id_snz.clone())),
        );
    }
    menu.item(
        MenuItem::new("Archive")
            .icon(&icons::ARCHIVE)
            .on_select(move |s: &mut AppState| {
                s.close_popovers();
                s.sessions.retain(|x| x.id != id_arc);
                s.invalidate_cached_session(&id_arc);
                s.send_cmd(BackendCmd::ArchiveSession {
                    session: id_arc.clone(),
                    archived: true,
                });
            }),
    )
    .item(
        MenuItem::new("Delete")
            .danger(true)
            .icon(&icons::TRASH)
            .on_select(move |s: &mut AppState| s.start_delete_chat(id_del.clone())),
    )
        .on_close(|s: &mut AppState| s.close_popovers())
        .build(k, layer)
}

fn status_dot(r: &SessionRow, selected: bool, k: &Kit) -> Option<El> {
    match r.status {
        Some(ChatStatus::Working) => return Some(dot(k.c.bg_accent)),
        Some(ChatStatus::NeedsYou) => return Some(dot(k.c.warning.icon)),
        Some(ChatStatus::Failed) => return Some(dot(k.c.danger.icon)),
        _ => {}
    }
    match r.group_status {
        Some(GroupStatus::NeedsYou) => return Some(dot(k.c.warning.icon)),
        Some(GroupStatus::Working) => return Some(dot(k.c.bg_accent)),
        Some(GroupStatus::Waiting) => return Some(dot(k.c.info.icon)),
        _ => {}
    }
    if r.finished && !selected {
        return Some(dot(k.c.success.icon));
    }
    None
}


fn small_dot(color: Color) -> El {
    el().size(6.0, 6.0).radius(3.0).fill(color)
}

fn footer(s: &AppState, k: &Kit, layer: &mut Vec<El>, phone: bool, safe_bottom: f32) -> El {
    let conn_color = if !s.connected && s.connection_settled && !s.demo_mode {
        k.c.danger.icon
    } else if (!s.connected || !s.linked) && !s.demo_mode {
        k.c.warning.icon
    } else {
        k.c.success.icon
    };

    let settings_active = matches!(s.route, ActiveRoute::Settings(_));

    let mut bar = row()
        .key("sidebar-footer-bar")
        .w_full()
        .center_y()
        .gap(6.0)
        .pt(6.0)
        .pb(safe_bottom)
        .px(4.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
        .child(el().pl(4.0).child(dot(conn_color)));

    if !s.connected && s.connection_settled && !s.demo_mode {
        bar = bar.child(
            text("nako is offline")
                .font(k.ty.small)
                .color(k.c.text_muted)
                .px(4.0)
                .truncate(),
        );
        if s.any_update_ready() {
            bar = bar.child(standalone_update_button(s, k));
        }
    } else if s.owner() && (s.linked || s.demo_mode)
        && let Some(ref agent) = s.agent
    {
        bar = bar.child(agent_version(s, agent, k, layer));
    } else if s.any_update_ready() {
        bar = bar.child(standalone_update_button(s, k));
    }

    bar = bar.child(el().grow(1.0));
    if cfg!(any(target_os = "macos", target_os = "windows")) && s.owner() && s.linked {
        let diving = s.local_dive.active();
        let color = if diving { rgb(0xdb2777) } else { k.c.icon_muted };
        bar = bar.child(
            IconButton::from_el(icon(&icons::SCREEN_SHARE, 16.0).color(color))
                .variant(IconButtonVariant::Ghost)
                .pressed(diving)
                .label(if diving { "Stop local dive" } else { "Start local dive" })
                .on_press(AppState::toggle_local_dive)
                .build(k)
                .key("local-dive-btn"),
        );
    }
    if let Some(alerts) = load_alerts(s, k, layer) {
        bar = bar.child(alerts);
    }
    bar.child(
        IconButton::new(&icons::SETTINGS)
            .variant(IconButtonVariant::Ghost)
            .pressed(settings_active)
            .label("Settings")
            .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                if phone {
                    s.open_settings_menu(tx);
                } else {
                    s.open_settings(SettingsPage::General, tx);
                }
            })
            .build(k),
    )
}

/// How many of the biggest running environments the alert popover lists.
const BIGGEST_ENVIRONMENTS: usize = 4;

/// One icon by Settings while something needs a look (a low cache hit rate, high memory or
/// CPU); pressing it lists the details.
fn load_alerts(s: &AppState, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let open = matches!(s.popover, ActivePopover::LoadAlerts);
    let load = s.machine_load.as_ref();
    let alert = load_alert(load, &s.cache_warnings);
    if alert.is_none() && !open {
        return None;
    }
    let (glyph, color) = match alert {
        Some(a) => (
            match a.kind {
                LoadAlertKind::Memory => &icons::MEMORY_STICK,
                LoadAlertKind::Cpu => &icons::CPU,
                LoadAlertKind::Cache => &icons::DATABASE_ZAP,
            },
            if a.critical { k.c.danger.icon } else { k.c.warning.icon },
        ),
        None => (&icons::MEMORY_STICK, k.c.text_muted),
    };
    let mut names: Vec<String> = Vec::new();
    if let Some(l) = load {
        if l.memory_high() {
            names.push(format!("RAM {}%", l.memory.percent.round()));
        }
        if l.cpu_high() {
            names.push(format!("CPU {}%", l.cpu_percent().round()));
        }
    }
    names.extend(
        s.cache_warnings
            .iter()
            .map(|c| format!("Cache {}", percent_label(c.rate * 100.0))),
    );
    let trigger = IconButton::from_el(icon(glyph, 16.0).color(color))
        .variant(IconButtonVariant::Ghost)
        .pressed(open)
        .label(if names.is_empty() { "Warnings".to_owned() } else { names.join(", ") })
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::LoadAlerts);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::LoadAlerts;
                if s.me.as_ref().and_then(|m| m.environments).unwrap_or(false) {
                    s.send_cmd(BackendCmd::LoadEnvironments);
                }
            }
        })
        .build(k)
        .key("load-alerts-btn");

    let mut body = col().w_full().gap(12.0);
    for c in &s.cache_warnings {
        body = body.child(alert_row(
            &icons::DATABASE_ZAP,
            k.c.warning.icon,
            "Cache hit rate",
            Some(format!("{} · past 6h", c.label)),
            percent_label(c.rate * 100.0),
            k,
        ));
    }
    if let Some(l) = load
        && (alert.is_some_and(|a| a.kind != LoadAlertKind::Cache) || s.cache_warnings.is_empty())
    {
        body = body.child(machine_details(s, l, k));
    }

    Some(
        Popover::new("load-alerts")
            .trigger(trigger)
            .open(open)
            .placement(Placement::TopEnd)
            .gutter(6.0)
            .width(256.0)
            .padding(14.0)
            .on_close(|s: &mut AppState| s.close_popovers())
            .child(body)
            .build(k, layer),
    )
}

fn machine_details(s: &AppState, l: &MachineLoad, k: &Kit) -> El {
    let tone = |percent: f64| {
        if percent >= LOAD_CRITICAL_AT {
            k.c.danger.icon
        } else if percent >= l.warn_at {
            k.c.warning.icon
        } else {
            k.c.text_muted
        }
    };
    // Only what's high; if both settled while the list is open, keep both rather than an empty list.
    let calm = !l.memory_high() && !l.cpu_high();
    let mut body = col().w_full().gap(12.0);
    if calm || l.memory_high() {
        body = body.child(alert_row(
            &icons::MEMORY_STICK,
            tone(l.memory.percent),
            "Memory",
            Some(format!(
                "{} / {} GB",
                (l.memory.used / 1024f64.powi(3)).round(),
                (l.memory.total / 1024f64.powi(3)).round()
            )),
            percent_label(l.memory.percent),
            k,
        ));
    }
    if let Some(cpu) = l.cpu.percent
        && (calm || l.cpu_high())
    {
        body = body.child(alert_row(&icons::CPU, tone(cpu), "CPU", None, percent_label(cpu), k));
    }
    let Some(envs) = s
        .settings
        .environments
        .as_ref()
        .filter(|_| s.me.as_ref().and_then(|m| m.environments).unwrap_or(false))
    else {
        return body;
    };
    let mut biggest: Vec<_> = envs
        .environments
        .iter()
        .filter(|e| e.status != EnvironmentStatus::Stopped && e.memory.is_some())
        .collect();
    biggest.sort_by(|a, b| b.memory.unwrap_or(0.0).total_cmp(&a.memory.unwrap_or(0.0)));
    if !biggest.is_empty() {
        let mut list = col().w_full().child(
            text("Using the most")
                .font(k.ty.small)
                .color(k.c.text_muted)
                .pb(2.0),
        );
        for env in biggest.into_iter().take(BIGGEST_ENVIRONMENTS) {
            let status = match env.status {
                EnvironmentStatus::Running => k.c.success.icon,
                EnvironmentStatus::Starting => k.c.warning.icon,
                _ => k.c.text_faint,
            };
            list = list.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .py(4.0)
                    .child(dot(status))
                    .child(
                        text(&env.name)
                            .font(k.ty.small)
                            .color(k.c.text_base)
                            .grow(1.0)
                            .min_w(0.0)
                            .truncate(),
                    )
                    .child(
                        text(format!("{:.1} GB", env.memory.unwrap_or(0.0) / 1024f64.powi(3)))
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                    ),
            );
        }
        body = body.child(list);
    }
    let title = if envs.title.is_empty() { "environments".to_owned() } else { envs.title.to_lowercase() };
    body.child(
        Button::new(format!("Open {title}"))
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                s.close_popovers();
                s.open_settings(SettingsPage::Environments, tx);
            })
            .build(k)
            .w_full(),
    )
}

fn alert_row(
    glyph: &'static rune::Icon,
    color: Color,
    label: &str,
    detail: Option<String>,
    value: String,
    k: &Kit,
) -> El {
    let mut words = col()
        .grow(1.0)
        .min_w(0.0)
        .child(text(label).font(k.ty.small).color(k.c.text_base));
    if let Some(detail) = detail {
        words = words.child(text(detail).font(k.ty.small).color(k.c.text_muted).truncate());
    }
    row()
        .w_full()
        .center_y()
        .gap(10.0)
        .child(icon(glyph, 14.0).color(color))
        .child(words)
        .child(text(value).font(k.ty.small_medium).color(k.c.text_base))
}

/// A percentage with at most one decimal, like `92.3%`.
fn percent_label(percent: f64) -> String {
    let rounded = (percent * 10.0).round() / 10.0;
    if rounded.fract() == 0.0 {
        format!("{rounded:.0}%")
    } else {
        format!("{rounded:.1}%")
    }
}

fn standalone_update_button(s: &AppState, k: &Kit) -> El {
    let label = if s.app_update_ready() {
        version_label(app_version())
    } else {
        s.server_release
            .as_ref()
            .and_then(|r| r.installed.as_deref())
            .map(version_label)
            .unwrap_or("Update")
    };
    row()
        .key("standalone-app-update-btn")
        .role("button")
        .label("Update ready")
        .focusable(true)
        .center_y()
        .gap(4.0)
        .h(28.0)
        .px(8.0)
        .radius(6.0)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            s.close_popovers();
            s.modal = ActiveModal::UpdateReady;
        })
        .child(text(label).font(k.ty.small).color(k.c.text_muted))
        .child(icon(&icons::ARROW_DOWN_TO_LINE, 14.0).color(k.c.bg_accent))
}

fn agent_version(s: &AppState, agent: &AgentBuild, k: &Kit, layer: &mut Vec<El>) -> El {
    let label = version_label(&agent.version);
    let kind = build_kind(&agent.version);
    let pinned = matches!(s.popover, ActivePopover::VersionDetails);
    let open = pinned || s.version_trigger_hovered || s.version_popover_hovered;
    let update_ready = s.any_update_ready();
    let server_updating = s.server_release.as_ref().is_some_and(|r| r.updating);
    let status_label = if s.server_release_check == ReleaseCheckStatus::Checking
        || matches!(s.app_update, AppUpdateState::Checking)
    {
        Some("checking…")
    } else if matches!(s.app_update, AppUpdateState::Downloading { .. }) {
        Some("downloading…")
    } else if s.server_release_check == ReleaseCheckStatus::Error
        || matches!(s.app_update, AppUpdateState::Error(_))
    {
        Some("couldn't check")
    } else if update_ready {
        None
    } else if s.server_release_check == ReleaseCheckStatus::Latest
        || matches!(s.app_update, AppUpdateState::UpToDate)
    {
        Some("up to date")
    } else {
        None
    };

    let mut trigger = row()
        .key("agent-version-btn")
        .role("button")
        .label(
            if server_updating {
                s.server_release
                    .as_ref()
                    .and_then(|r| r.latest.as_deref())
                    .map(|to| format!("Updating to {to}"))
                    .unwrap_or_else(|| "Updating".to_owned())
            } else if update_ready {
                "Updates ready".to_owned()
            } else {
                agent
                    .queued
                    .as_deref()
                    .map(|q| format!("Restart queued: {q}"))
                    .unwrap_or_else(|| format!("Nako Agent {} build details", agent.version))
            },
        )
        .focusable(true)
        .center_y()
        .gap(4.0)
        .h(28.0)
        .px(8.0)
        .radius(6.0)
        .fill(if open {
            k.c.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(k.c.hover)
        .on_hover_change(|s: &mut AppState, over, _| {
            s.version_trigger_hovered = over;
        })
        .on_press(|s: &mut AppState| {
            if s.any_update_ready() {
                s.close_popovers();
                s.modal = ActiveModal::UpdateReady;
                return;
            }
            s.check_updates();
            let next = !matches!(s.popover, ActivePopover::VersionDetails);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::VersionDetails;
            }
        });

    if let Some(status) = status_label {
        trigger = trigger.child(
            text(status)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .max_w(112.0)
                .truncate(),
        );
    } else {
        trigger = trigger.child(
            text(label)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .max_w(96.0)
                .truncate(),
        );
        if kind.is_some() {
            trigger = trigger.child(icon(&icons::MOON, 12.0).color(k.c.text_muted));
        }
        if server_updating {
            trigger = trigger.child(
                el().pl(2.0)
                    .child(icon(&icons::LOADER, 14.0).color(k.c.text_muted)),
            );
        } else if update_ready {
            trigger = trigger.child(
                el().pl(2.0)
                    .child(icon(&icons::ARROW_DOWN_TO_LINE, 14.0).color(k.c.bg_accent)),
            );
        }
    }

    let mut body = col()
        .w_full()
        .gap(2.0)
        .on_hover_change(|s: &mut AppState, over, _| {
            s.version_popover_hovered = over;
        })
        .child(
            text(kind.unwrap_or("Nako Agent"))
                .font(k.ty.small_medium)
                .color(k.c.text_base),
        )
        .child(
            text(&agent.version)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap(),
        );

    if !agent.build.is_empty() && agent.build != agent.version {
        body = body.child(
            text(&agent.build)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap(),
        );
    }

    if !cfg!(target_arch = "wasm32") {
        let mut app_sec = col()
            .w_full()
            .gap(2.0)
            .pt(6.0)
            .mt(4.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
            .child(
                text(if cfg!(target_os = "android") { "Nako Android" } else { "Nako Desktop" })
                    .font(k.ty.small_medium)
                    .color(k.c.text_base),
            )
            .child(
                text(app_version())
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .wrap(),
            );
        if let AppUpdateState::Error(ref err) = s.app_update {
            app_sec = app_sec.child(
                text(err)
                    .font(k.ty.small)
                    .color(k.c.danger.fg)
                    .pt(2.0)
                    .wrap(),
            );
        }
        body = body.child(app_sec);
    }

    if let Some(ref queued) = agent.queued {
        body = body.child(
            text(format!("Restart queued for {queued}"))
                .font(k.ty.small)
                .color(k.c.text_base)
                .pt(6.0)
                .wrap(),
        );
    }

    if server_updating {
        let msg = s
            .server_release
            .as_ref()
            .and_then(|r| r.latest.as_deref())
            .map(|to| format!("Updating to {to}"))
            .unwrap_or_else(|| "Updating…".to_owned());
        body = body.child(
            text(msg)
                .font(k.ty.small)
                .color(k.c.text_base)
                .pt(6.0)
                .wrap(),
        );
    }

    if let Some(err) = s.server_release_error_text() {
        body = body.child(
            text(err)
                .font(k.ty.small)
                .color(k.c.danger.fg)
                .pt(6.0)
                .wrap(),
        );
    }

    for slot in agent.retiring.iter().flatten() {
        let mut sec = col()
            .w_full()
            .gap(4.0)
            .pt(6.0)
            .mt(4.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
            .child(
                text(format!(
                    "Finishing on {} · PID {}",
                    version_label(&slot.version),
                    slot.instance
                ))
                .font(k.ty.small_medium)
                .color(k.c.text_base),
            );
        if slot.threads.is_empty() {
            sec = sec.child(
                text("Finishing a gateway request")
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            );
        } else {
            for thread in &slot.threads {
                let title = s
                    .sessions
                    .iter()
                    .find(|row| row.id == thread.id)
                    .map(|row| row.title.as_str())
                    .unwrap_or(thread.title.as_str());
                let mut meta = thread.platform.clone();
                if !thread.tools.is_empty() {
                    meta.push_str(" · Running ");
                    meta.push_str(&thread.tools.join(", "));
                }
                sec = sec.child(
                    col()
                        .w_full()
                        .gap(1.0)
                        .child(
                            text(title)
                                .font(k.ty.small)
                                .color(k.c.text_base)
                                .truncate(),
                        )
                        .child(text(meta).font(k.ty.small).color(k.c.text_muted).wrap()),
                );
            }
        }
        body = body.child(sec);
    }

    Popover::new("agent-version")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .gutter(6.0)
        .min_width(220.0)
        .max_width(300.0)
        .padding(10.0)
        .non_blocking_dismiss(true)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(body)
        .build(k, layer)
}
