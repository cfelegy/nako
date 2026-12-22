use nako_client_contracts::GroupStatus;
use nako_client_ui_common::icons;
use nako_client_model::{
    ChatGroup, GroupArchiveIdleResult, GroupThread, collect_peer_threads, format_group_span,
    group_status_label, summarize_group_active_hint,
};
use nako_client_state::{ActiveRoute, AppState, GroupDockStage};
use nako_rune_ui::theme::group_color;
use nako_client_ui_common::skeleton;
use rune::{Color, El, ScrollSpec, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, scroll_bar};

/// Returns the active Stage-3 mini-thread target if the composer is currently fused to one.
pub fn active_mini_thread(s: &AppState) -> Option<(&ChatGroup, &GroupThread)> {
    if s.group_dock.stage != GroupDockStage::Chat {
        return None;
    }
    let mini_id = s.group_dock.mini_id.as_deref()?;
    let ActiveRoute::Chat(ref session_id) = s.route else {
        return None;
    };
    let group = s.current_session_group()?;
    let data = s.group_overviews.get(&group.id)?;
    let (active, archived, _) = collect_peer_threads(data, session_id);
    active
        .into_iter()
        .chain(archived)
        .find(|t| t.id == mini_id)
        .map(|t| (group, t))
}

/// Renders the group top-addon / thread list drawer / mini-chat section fused onto the top of
/// the composer pill.
pub fn top_section(s: &AppState, reduced_motion: bool, k: &Kit, render_mini: crate::RenderMini) -> Option<El> {
    let ActiveRoute::Chat(ref session_id) = s.route else {
        return None;
    };
    if let Some(cur) = s.current.as_ref().filter(|c| &c.session == session_id)
        && (cur.is_read_only() || cur.requests.iter().any(|r| r.is_secret()))
    {
        return None;
    }
    let group = s.current_session_group()?;
    let data = s.group_overviews.get(&group.id)?;
    let (active, archived, archivable) = collect_peer_threads(data, session_id);
    if active.is_empty() && archived.is_empty() {
        return None;
    }

    let lead_session = data
        .lead_session
        .as_deref()
        .or(group.lead_session.as_deref())
        .filter(|id| !id.is_empty());

    if s.group_dock.stage == GroupDockStage::Chat
        && let Some(mini_id) = s.group_dock.mini_id.as_deref()
        && let Some(thread) = active
            .iter()
            .chain(archived.iter())
            .copied()
            .find(|t| t.id == mini_id)
    {
        return Some(stage_mini_chat(s, thread, reduced_motion, k, render_mini));
    }

    let expanded = s.group_dock.stage == GroupDockStage::List;
    let mut section = col()
        .key("group-dock-top")
        .w_full()
        .clip_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(addon_header(
            s,
            group,
            session_id,
            lead_session,
            expanded,
            &active,
            archived.len(),
            archivable,
            k,
        ));

    if expanded {
        let mut list = col().w_full();
        for thread in &active {
            list = list.child(thread_row(thread, data.now, k));
        }
        if active.is_empty() {
            list = list.child(
                row().w_full().justify_center().px(12.0).py(14.0).child(
                    text("No active threads in this group")
                        .font(k.ty.small)
                        .color(k.c.text_muted),
                ),
            );
        }
        if s.group_dock.show_archived && !archived.is_empty() {
            list = list.child(
                row()
                    .w_full()
                    .px(12.0)
                    .py(5.0)
                    .fill(k.c.layer_02.alpha(0.45))
                    .child(
                        text("Archived & background")
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                    ),
            );
            for thread in &archived {
                list = list.child(thread_row(thread, data.now, k));
            }
        }

        let viewport = col()
            .key("group-dock-list-scroll")
            .w_full()
            .max_h(240.0)
            .scroll(ScrollSpec::default())
            .child(list);

        section = section.child(
            col()
                .w_full()
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
                .child(
                    scroll_bar(k, "group-dock-list-area", "group-dock-list-scroll", viewport)
                        .w_full()
                        .max_h(240.0),
                ),
        );

        if let Some(ref preview) = s.group_dock.archive_preview {
            section = section.child(archive_preview_strip(
                &group.id,
                preview,
                s.group_dock.archive_busy,
                k,
            ));
        }
    }

    Some(section)
}

#[allow(clippy::too_many_arguments)]
fn addon_header(
    s: &AppState,
    group: &ChatGroup,
    session_id: &str,
    lead_session: Option<&str>,
    expanded: bool,
    active: &[&GroupThread],
    archived_count: usize,
    archivable: usize,
    k: &Kit,
) -> El {
    let hint = summarize_group_active_hint(active, archived_count);

    let mut summary = row()
        .key("group-dock-toggle")
        .role("button")
        .label(if expanded {
            "Collapse group threads"
        } else {
            "Expand group threads"
        })
        .focusable(true)
        .grow(1.0)
        .min_w(0.0)
        .h(44.0)
        .center_y()
        .gap(8.0)
        .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.toggle_group_dock_list(tx))
        .child(
            el().size(10.0, 10.0)
                .radius(3.0)
                .fill(group_color(&group.color)),
        )
        .child(
            text(&group.name)
                .font(k.ty.small_medium)
                .color(k.c.text_base)
                .truncate(),
        )
        .child(
            text(format!("· {}", active.len()))
                .font(k.ty.small)
                .color(k.c.text_muted),
        );

    if !active.is_empty() {
        let mut dots = row().center_y().gap(4.0);
        for t in active.iter().take(6) {
            dots = dots.child(
                el().size(6.0, 6.0)
                    .radius(3.0)
                    .fill(status_dot_color(t.status, k)),
            );
        }
        if active.len() > 6 {
            dots = dots.child(
                text(format!("+{}", active.len() - 6))
                    .font(k.ty.small)
                    .color(k.c.text_muted),
            );
        }
        summary = summary.child(dots);
    }

    if !hint.is_empty() {
        summary = summary.child(
            text(format!("· {hint}"))
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate(),
        );
    }

    let mut actions = row().center_y().gap(4.0);
    if expanded && lead_session.is_none() {
        let gid = group.id.clone();
        let sid = session_id.to_owned();
        actions = actions.child(
            Button::new("Set as main")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState| s.set_group_lead(gid.clone(), Some(sid.clone())))
                .build(k),
        );
    }
    if expanded && archived_count > 0 {
        let label = if s.group_dock.show_archived {
            "Hide archived".to_owned()
        } else {
            format!("Archived ({archived_count})")
        };
        actions = actions.child(
            Button::new(label)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| s.group_dock.show_archived = !s.group_dock.show_archived)
                .build(k),
        );
    }
    if expanded && archivable > 0 {
        let gid = group.id.clone();
        actions = actions.child(
            Button::new("Archive idle")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .disabled(s.group_dock.archive_busy)
                .on_press(move |s: &mut AppState| s.preview_archive_idle(gid.clone()))
                .build(k),
        );
    }

    actions = actions.child(
        el().role("button")
            .label(if expanded {
                "Collapse thread list"
            } else {
                "Expand thread list"
            })
            .focusable(true)
            .size(24.0, 24.0)
            .radius(12.0)
            .center()
            .hover_fill(k.c.hover)
            .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.toggle_group_dock_list(tx))
            .child(
                icon(
                    if expanded {
                        &icons::CHEVRON_DOWN
                    } else {
                        &icons::CHEVRON_UP
                    },
                    14.0,
                )
                .color(k.c.icon_muted),
            ),
    );

    row()
        .w_full()
        .h(44.0)
        .center_y()
        .gap(8.0)
        .pl(17.0)
        .pr(10.0)
        .fill(k.c.layer_02.alpha(0.55))
        .hover_fill(if expanded {
            k.c.layer_02.alpha(0.55)
        } else {
            k.c.layer_02.alpha(0.85)
        })
        .child(summary)
        .child(actions)
}

fn thread_row(thread: &GroupThread, now: f64, k: &Kit) -> El {
    let tid_mini = thread.id.clone();
    let tid_open = thread.id.clone();
    let snippet = if !thread.activity.trim().is_empty() {
        thread.activity.as_str()
    } else {
        thread.summary.as_str()
    };

    let status_text = if now > 0.0 && thread.last_active > 0.0 {
        format!(
            "{} · {}",
            group_status_label(thread.status),
            format_group_span(now - thread.last_active)
        )
    } else {
        group_status_label(thread.status).to_owned()
    };

    let mut top = row().w_full().center_y().gap(8.0).child(
        text(&thread.title)
            .font(k.ty.small_medium)
            .color(k.c.text_base)
            .grow(1.0)
            .truncate(),
    );
    if thread.is_lead {
        top = top.child(text("Main").font(k.ty.small).color(k.c.text_muted));
    }
    top = top.child(
        text(status_text)
            .font(k.ty.small)
            .color(status_text_color(thread.status, k)),
    );

    let mut body = col().grow(1.0).min_w(0.0).gap(2.0).child(top);
    if !snippet.trim().is_empty() {
        body = body.child(
            text(snippet)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate(),
        );
    }

    let main_btn = row()
        .key(format!("group-dock-thread-{}", thread.id))
        .role("button")
        .label(format!("Preview {}", thread.title))
        .focusable(true)
        .grow(1.0)
        .min_w(0.0)
        .gap(10.0)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_mini_thread(tid_mini.clone(), tx))
        .child(
            el().pt(3.0).child(
                el().size(6.0, 6.0)
                    .radius(3.0)
                    .fill(status_dot_color(thread.status, k)),
            ),
        )
        .child(body);

    let open_full = el()
        .key(format!("group-dock-open-{}", thread.id))
        .role("button")
        .label(format!("Open {} in full view", thread.title))
        .focusable(true)
        .size(24.0, 24.0)
        .radius(12.0)
        .center()
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_session(tid_open.clone(), tx))
        .child(icon(&icons::ARROW_UP_RIGHT, 14.0).color(k.c.icon_muted));

    row()
        .w_full()
        .center_y()
        .gap(6.0)
        .pl(19.0)
        .pr(10.0)
        .py(8.0)
        .hover_fill(k.c.hover)
        .child(main_btn)
        .child(open_full)
}

fn archive_preview_strip(
    group_id: &str,
    result: &GroupArchiveIdleResult,
    busy: bool,
    k: &Kit,
) -> El {
    let n = result.targets.len();
    let noun = if n == 1 { "thread" } else { "threads" };
    let title = if result.read_only {
        format!("Preview: would archive {n} idle {noun}")
    } else {
        format!("Archive {n} idle {noun}?")
    };

    let mut btns = row().center_y().gap(6.0);
    if !result.read_only && n > 0 {
        let gid = group_id.to_owned();
        btns = btns.child(
            Button::new("Archive")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .disabled(busy)
                .on_press(move |s: &mut AppState| s.confirm_archive_idle(gid.clone()))
                .build(k),
        );
    }
    btns = btns.child(
        Button::new(if result.read_only { "Done" } else { "Cancel" })
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.group_dock.archive_preview = None)
            .build(k),
    );

    let mut strip = col()
        .w_full()
        .gap(4.0)
        .px(12.0)
        .py(8.0)
        .fill(k.c.layer_02.alpha(0.65))
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .gap(8.0)
                .child(text(title).font(k.ty.small_medium).color(k.c.text_base))
                .child(btns),
        );

    if !result.targets.is_empty() {
        let names = result
            .targets
            .iter()
            .map(|t| t.title.as_str())
            .collect::<Vec<_>>()
            .join(" · ");
        strip = strip.child(text(names).font(k.ty.small).color(k.c.text_muted).truncate());
    }
    strip
}

fn stage_mini_chat(
    s: &AppState,
    thread: &GroupThread,
    reduced_motion: bool,
    k: &Kit,
    render_mini: crate::RenderMini,
) -> El {
    let tid_open = thread.id.clone();

    let header = row()
        .w_full()
        .h(34.0)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .fill(k.c.layer_02.alpha(0.75))
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(
            el().key("group-mini-back")
                .role("button")
                .label("Back to thread list")
                .focusable(true)
                .size(24.0, 24.0)
                .radius(6.0)
                .center()
                .hover_fill(k.c.hover)
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.close_mini_to_list(tx))
                .child(icon(&icons::ARROW_LEFT, 14.0).color(k.c.icon_muted)),
        )
        .child(
            el().size(6.0, 6.0)
                .radius(3.0)
                .fill(status_dot_color(thread.status, k)),
        )
        .child(
            text(&thread.title)
                .font(k.ty.small_medium)
                .color(k.c.text_base)
                .grow(1.0)
                .truncate(),
        )
        .child(
            el().key("group-mini-open-full")
                .role("button")
                .label("Open full chat")
                .focusable(true)
                .size(24.0, 24.0)
                .radius(6.0)
                .center()
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_session(tid_open.clone(), tx))
                .child(icon(&icons::ARROW_UP_RIGHT, 14.0).color(k.c.icon_muted)),
        )
        .child(
            el().key("group-mini-collapse")
                .role("button")
                .label("Collapse mini chat")
                .focusable(true)
                .size(24.0, 24.0)
                .radius(6.0)
                .center()
                .hover_fill(k.c.hover)
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.collapse_group_dock(tx))
                .child(icon(&icons::CHEVRON_DOWN, 14.0).color(k.c.icon_muted)),
        );

    let body = match s.mini_threads.get(&thread.id) {
        None => col()
            .key("group-mini-skeleton")
            .w_full()
            .h(260.0)
            .px(14.0)
            .py(12.0)
            .clip_soft(0.0)
            .child(skeleton::turn_skeletons(2, k)),
        Some(cache) if !cache.loaded => col()
            .key("group-mini-skeleton")
            .w_full()
            .h(260.0)
            .px(14.0)
            .py(12.0)
            .clip_soft(0.0)
            .child(skeleton::turn_skeletons(2, k)),
        Some(cache) if cache.error.is_some() => col().w_full().h(260.0).px(14.0).py(12.0).child(
            text(cache.error.as_deref().unwrap_or("Failed to load thread"))
                .font(k.ty.small)
                .color(k.c.danger.fg)
                .wrap(),
        ),
        Some(cache) if cache.messages.is_empty() => col().w_full().h(260.0).center().child(
            text("No messages yet")
                .font(k.ty.small)
                .color(k.c.text_muted),
        ),
        Some(cache) => render_mini(
            s,
            &thread.id,
            &cache.messages,
            cache.live.as_ref(),
            cache.running || thread.status == GroupStatus::Working,
            reduced_motion,
            k,
        ),
    };

    col()
        .key("group-dock-mini")
        .w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(header)
        .child(body)
}

fn status_dot_color(status: GroupStatus, k: &Kit) -> Color {
    match status {
        GroupStatus::NeedsYou => k.c.warning.icon,
        GroupStatus::Working => k.c.bg_accent,
        GroupStatus::Waiting => k.c.info.icon,
        GroupStatus::Done => k.c.success.icon.alpha(0.75),
        GroupStatus::Idle => k.c.text_faint.alpha(0.5),
    }
}

fn status_text_color(status: GroupStatus, k: &Kit) -> Color {
    match status {
        GroupStatus::NeedsYou => k.c.warning.icon,
        GroupStatus::Working => k.c.text_accent,
        GroupStatus::Waiting => k.c.info.icon,
        GroupStatus::Done => k.c.success.icon,
        GroupStatus::Idle => k.c.text_muted,
    }
}
