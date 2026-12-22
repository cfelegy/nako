#![forbid(unsafe_code)]

use nako_client_ui_files::chat_files::{self, media_strip};
use nako_client_backend_types::BackendCmd;
use nako_client_ui_common::icons;
use nako_client_links::{self as links, RefLookup};
use nako_client_model::{
    ChatGroup, HistoryMessage, Live, LiveTail, LiveTailItem, PortalRequest, ToolStep,
    TranscriptBlock, build_live_tail, build_transcript_blocks, format_time,
    merge_history_with_sent, pending_sending, split_user_media,
};
use nako_client_state::{ActivePopover, ActiveRoute, AppState};
use nako_rune_ui::theme::{group_color, user_bubble};
use nako_client_ui_common::{layout, page_header, skeleton};
use nako_rune_ui::TextInput;
use rune::memo::{digest, memo_with_hash};
use rune::{
    Color, Cx, Easing, El, Link, LinkPaint, LoopSpec, ScrollSpec, Span, TextStyle, col, el, icon,
    rich, row, text,
};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, ControlSize, CopyButton, FindBar,
    FindBarAppearance, IconButton, IconButtonVariant, Kit, Placement, Popover, Spinner, TextRole,
    scroll_bar,
};
use std::rc::Rc;

const APPROVAL_LABELS: &[(&str, &str)] = &[
    ("once", "Allow once"),
    ("thread_read", "Always allow this read in thread"),
    ("session", "Allow this session"),
    ("always", "Always allow"),
    ("deny", "Deny"),
];

pub fn header(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let title = match &s.route {
        ActiveRoute::NewChat => "New chat".to_owned(),
        ActiveRoute::Chat(id) => s
            .current
            .as_ref()
            .filter(|cur| &cur.session == id)
            .map(|cur| cur.title.clone())
            .filter(|t| !t.is_empty())
            .or_else(|| {
                s.sessions
                    .iter()
                    .find(|r| &r.id == id)
                    .map(|r| r.title.clone())
            })
            .unwrap_or_else(|| "Chat".to_owned()),
        ActiveRoute::Settings(page) => format!("Settings · {}", page.label()),
        ActiveRoute::Desktops => "Desktops".to_owned(),
        ActiveRoute::Requests => "Requests".to_owned(),
    };

    let open_in_browser_url = match &s.route {
        ActiveRoute::Chat(id) => format!("{}/#/c/{id}", s.origin_str()),
        ActiveRoute::NewChat => format!("{}/#/new", s.origin_str()),
        ActiveRoute::Settings(_) => format!("{}/#/settings", s.origin_str()),
        ActiveRoute::Desktops => format!("{}/#/desktops", s.origin_str()),
        ActiveRoute::Requests => format!("{}/#/requests", s.origin_str()),
    };

    let mut trailing = Vec::new();
    if let ActiveRoute::Chat(ref id) = s.route {
        if let Some(group) = s.current_session_group() {
            let lead = s
                .group_overviews
                .get(&group.id)
                .and_then(|ov| ov.lead_session.as_deref())
                .or(group.lead_session.as_deref())
                .filter(|l| !l.is_empty());
            if let Some(lead_id) = lead
                && lead_id != id.as_str()
            {
                trailing.push(group_back_chip(group, lead_id, k));
            }
        }
        if s.owner()
            && cx.window_size().0 < nako_client_state::BOTH_SIDEBARS_WIDTH
            && (!s.chat_files.is_empty()
                || !s.chat_desktops().is_empty()
                || s.current
                    .as_ref()
                    .is_some_and(|c| c.older_cursor().is_some()))
        {
            trailing.push(chat_files::trigger(s, k, cx));
        }
        if !s.processes.is_empty() {
            trailing.push(processes_popover(s, id, k, cx, layer));
        }

        trailing.push(
            IconButton::new(&icons::SEARCH)
                .variant(IconButtonVariant::Ghost)
                .pressed(s.chat_find_open)
                .label("Find in chat")
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                    s.chat_find_open = !s.chat_find_open;
                    s.chat_find_idx = 0;
                    if s.chat_find_open {
                        tx.focus_when_shown("chat-find-input", true);
                    }
                })
                .build(k)
                .key("chat-header-find"),
        );

        if nako_rune_ui::is_phone(cx) {
            trailing.push(chat_actions(s, open_in_browser_url, k, layer));
            return page_header("chat-header", title, s, k, cx, trailing);
        }
        trailing.push(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh chat")
                .on_press(refresh_chat)
                .build(k)
                .key("chat-header-refresh"),
        );
    }

    let viewport = cx.window_size().0;
    if s.files_wide(viewport) && !s.files_open(viewport) {
        trailing.push(chat_files::trigger(s, k, cx));
    }

    trailing.push(
        IconButton::new(&icons::EXTERNAL)
            .variant(IconButtonVariant::Ghost)
            .label("Open in browser")
            .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                let _ = tx.open_url(&open_in_browser_url);
            })
            .build(k)
            .key("chat-header-open"),
    );

    page_header("chat-header", title, s, k, cx, trailing)
}

fn refresh_chat(s: &mut AppState) {
    s.close_popovers();
    if let ActiveRoute::Chat(id) = s.route.clone() {
        s.refresh_session(id.clone());
        s.ensure_group_overview(true);
        s.send_cmd(BackendCmd::LoadProcesses { session: id });
    }
}

fn chat_actions(s: &AppState, url: String, k: &Kit, layer: &mut Vec<El>) -> El {
    let action = |label: &'static str, glyph: &'static rune::Icon| {
        row()
            .w_full()
            .h(44.0)
            .px(12.0)
            .center_y()
            .gap(10.0)
            .radius(8.0)
            .role("button")
            .focusable(true)
            .label(label)
            .hover_fill(k.c.hover)
            .child(icon(glyph, 16.0).color(k.c.icon_muted))
            .child(text(label).font(k.ty.ui).color(k.c.text_base))
    };
    Popover::new("chat-actions")
        .trigger(
            IconButton::new(&icons::MORE)
                .variant(IconButtonVariant::Ghost)
                .label("More")
                .on_press(|s: &mut AppState| {
                    let open = s.popover == ActivePopover::ChatActions;
                    s.close_popovers();
                    if !open {
                        s.popover = ActivePopover::ChatActions;
                    }
                })
                .build(k)
                .key("chat-more"),
        )
        .open(s.popover == ActivePopover::ChatActions)
        .placement(Placement::BottomEnd)
        .width(194.0)
        .padding(5.0)
        .on_close(AppState::close_popovers)
        .child(
            action("Refresh chat", &icons::REFRESH)
                .key("chat-header-refresh")
                .on_press(refresh_chat),
        )
        .child(
            action("Open in browser", &icons::EXTERNAL)
                .key("chat-header-open")
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                    s.close_popovers();
                    let _ = tx.open_url(&url);
                }),
        )
        .build(k, layer)
}

/// Quiet one-click header back-link shown only inside child/worker threads of a group.
fn group_back_chip(group: &ChatGroup, lead_session: &str, k: &Kit) -> El {
    let target = lead_session.to_owned();
    row()
        .key("group-back-chip")
        .role("button")
        .label(format!("Back to {} main chat", group.name))
        .focusable(true)
        .h(28.0)
        .max_w(220.0)
        .center_y()
        .gap(6.0)
        .px(8.0)
        .radius(6.0)
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_session(target.clone(), tx))
        .child(icon(&icons::ARROW_UP, 12.0).color(k.c.icon_muted))
        .child(
            el().size(6.0, 6.0)
                .radius(3.0)
                .fill(group_color(&group.color)),
        )
        .child(
            text(&group.name)
                .font(k.ty.small_medium)
                .color(k.c.text_muted)
                .truncate(),
        )
}

/// Compact scrollable transcript used inside Stage 3 of the composer group dock.
pub fn render_mini_transcript(
    s: &AppState,
    session_id: &str,
    messages: &[HistoryMessage],
    live: Option<&Live>,
    running: bool,
    reduced_motion: bool,
    k: &Kit,
) -> El {
    let blocks = build_transcript_blocks(messages, &[]);
    let refs = Rc::new(s.ref_lookup().with_files(session_id, &blocks));
    let mut stream = col().w_full().gap(12.0).px(14.0).py(10.0);
    for block in blocks {
        stream = stream.child(render_block(s, session_id, block, None, &refs, false, k));
    }
    if let Some(live) = live {
        let live_tail = build_live_tail(messages, live, running);
        if !live_tail.is_empty() {
            stream = stream.child(render_live_turn(
                s,
                session_id,
                &live_tail,
                k.c.layer_01,
                reduced_motion,
                &refs,
                false,
                k,
            ));
        }
    }
    let viewport = col()
        .key("group-mini-scroll")
        .w_full()
        .h(260.0)
        .scroll(ScrollSpec::stick_bottom())
        .child(stream);
    scroll_bar(k, "group-mini-scroll-area", "group-mini-scroll", viewport)
        .w_full()
        .h(260.0)
}

fn processes_popover(
    s: &AppState,
    session_id: &str,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let open = matches!(s.popover, ActivePopover::Processes);
    let running_count = s.processes.iter().filter(|p| p.running).count();
    let label = if running_count > 0 {
        format!("{running_count} running")
    } else {
        format!("{} jobs", s.processes.len())
    };
    let trigger = row()
        .key("processes-trigger")
        .role("button")
        .label("Background processes")
        .focusable(true)
        .center_y()
        .gap(5.0)
        .px(8.0)
        .py(4.0)
        .radius(999.0)
        .fill(k.c.layer_02)
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState| {
            let next = !matches!(s.popover, ActivePopover::Processes);
            s.close_popovers();
            if next {
                s.popover = ActivePopover::Processes;
            }
        })
        .child(icon(&icons::TERMINAL, 12.0).color(if running_count > 0 {
            k.c.icon_accent
        } else {
            k.c.icon_muted
        }))
        .child(text(label).font(k.ty.small).color(k.c.text_base));

    let mut list = col().w_full().max_h(260.0).gap(6.0).scroll(ScrollSpec::default());
    for proc in &s.processes {
        let sid = session_id.to_owned();
        let pid = proc.id.clone();
        let dot_color = if proc.running {
            k.c.bg_accent
        } else if proc.exit_code.unwrap_or(0) == 0 {
            k.c.success.icon
        } else {
            k.c.danger.icon
        };
        list = list.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(k.c.layer_02)
                .child(el().size(7.0, 7.0).radius(3.5).fill(dot_color))
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .gap(2.0)
                        .child(text(&proc.command).font(k.ty.mono).color(k.c.text_base).truncate())
                        .child(
                            text(if proc.running {
                                "running".to_owned()
                            } else {
                                format!("exit {}", proc.exit_code.unwrap_or(0))
                            })
                            .font(k.ty.small)
                            .color(k.c.text_muted),
                        ),
                )
                .child(
                    Button::new("Log")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.close_popovers();
                            s.send_cmd(BackendCmd::LoadProcessLog {
                                session: sid.clone(),
                                process_id: pid.clone(),
                            });
                        })
                        .build(k),
                ),
        );
    }

    let pop_w = (cx.window_size().0 - 24.0).clamp(220.0, 340.0);
    Popover::new("processes-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .width(pop_w)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(list)
        .build(k, layer)
}

pub fn body(s: &AppState, k: &Kit, cx: &Cx<AppState>, _layer: &mut Vec<El>) -> El {
    let phone = nako_rune_ui::is_phone(cx);
    let mut outer = col().grow(1.0).min_h(0.0).w_full();

    if let Some(ref err) = s.banner_error {
        outer = outer.child(
            row()
                .key("error-banner")
                .w_full()
                .center_y()
                .gap(8.0)
                .px(16.0)
                .py(8.0)
                .fill(k.c.danger.bg)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.danger.border)
                .child(
                    text(err)
                        .font(k.ty.text_small)
                        .color(k.c.danger.fg)
                        .grow(1.0)
                        .wrap(),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::Ghost)
                        .label("Dismiss error")
                        .on_press(|s: &mut AppState| s.banner_error = None)
                        .build(k),
                ),
        );
    }

    if s.chat_find_open && matches!(s.route, ActiveRoute::Chat(_)) {
        outer = outer.child(chat_find_bar(s, k));
    }

    match &s.route {
        // On wide screens the shell draws the greeting next to the composer; only the error banner
        // stays up here.
        ActiveRoute::NewChat if !phone => outer.grow(0.0),
        ActiveRoute::NewChat => outer.child(empty_new_chat(s, k, true, phone)),
        ActiveRoute::Chat(id) => {
            if let Some(cur) = s.current.as_ref().filter(|cur| &cur.session == id) {
                outer
                    .child(transcript_view(
                        s,
                        cur,
                        k,
                        phone,
                        cx.is_reduced_motion() || cx.system_reduced_motion(),
                    ))
                    .on_layout(|s: &mut AppState, r| s.desktops.chat_bottom = r[1] + r[3])
            } else if s.loading_session {
                let pad_x = if phone { 12.0 } else { 24.0 };
                outer.child(
                    col()
                        .key("chat-loading-skeleton")
                        .grow(1.0)
                        .min_h(0.0)
                        .w_full()
                        .items_center()
                        .clip_soft(0.0)
                        .child(
                            col()
                                .w_full()
                                .max_w(780.0)
                                .px(pad_x)
                                .py(16.0)
                                .child(skeleton::turn_skeletons(3, k)),
                        ),
                )
            } else {
                outer.child(empty_new_chat(s, k, true, phone))
            }
        }
        ActiveRoute::Settings(_) | ActiveRoute::Desktops | ActiveRoute::Requests => outer,
    }
}

fn count_chat_matches(s: &AppState) -> usize {
    let q = s.chat_find_input.text.trim().to_ascii_lowercase();
    if q.is_empty() {
        return 0;
    }
    let Some(ref cur) = s.current else {
        return 0;
    };
    cur.messages
        .iter()
        .filter(|m| match m {
            nako_client_model::HistoryMessage::User { text, .. }
            | nako_client_model::HistoryMessage::Assistant { text, .. } => {
                text.to_ascii_lowercase().contains(&q)
            }
            nako_client_model::HistoryMessage::Tool { name, context, .. } => {
                name.to_ascii_lowercase().contains(&q)
                    || context
                        .as_deref()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .contains(&q)
            }
        })
        .count()
}

fn chat_find_bar(s: &AppState, k: &Kit) -> El {
    let total = count_chat_matches(s);
    let active = (total > 0).then(|| s.chat_find_idx % total);
    FindBar::new(&s.chat_find_input)
        .appearance(FindBarAppearance::Inline)
        .placeholder("Find in chat...")
        .label("Find in chat")
        .input_key("chat-find-input")
        .matches(active, total)
        .on_edit(|s: &mut AppState| &mut s.chat_find_input)
        .on_change(|s: &mut AppState, _| s.chat_find_idx = 0)
        .on_step(|s: &mut AppState, forward, _| {
            let count = count_chat_matches(s);
            if count > 0 {
                s.chat_find_idx = if forward {
                    (s.chat_find_idx + 1) % count
                } else if s.chat_find_idx == 0 {
                    count - 1
                } else {
                    s.chat_find_idx - 1
                };
            }
        })
        .on_close(|s: &mut AppState, _| s.chat_find_open = false)
        .build(k)
        .key("chat-find-bar")
}

fn part_of_day(hour: u32) -> &'static str {
    match hour {
        0..=4 => "evening",
        5..=11 => "morning",
        12..=17 => "afternoon",
        _ => "evening",
    }
}

/// The new-chat greeting: "good <part of day>, <name>" in the serif
/// face, the part of day in pink italics. `grow` lets it fill the space above the composer on
/// phones; on wide screens it sits right above the composer.
pub fn empty_new_chat(s: &AppState, k: &Kit, grow: bool, phone: bool) -> El {
    use chrono::Timelike;
    let part = part_of_day(chrono::Local::now().hour());
    let name =
        s.me.as_ref()
            .and_then(|m| m.name.as_deref())
            .map(str::trim)
            .filter(|n| !n.is_empty());
    let greeting = match name {
        Some(n) => format!("good {part}, {n}"),
        None => format!("good {part}"),
    };
    let start = "good ".len();
    let size = if phone { 40.0 } else { 46.0 };
    let font = TextStyle {
        family: rune::Family::Named("Instrument Serif"),
        line_height: size * 1.1,
        tracking: -size * 0.01,
        ..TextStyle::new(size, 400.0)
    };
    let title = rich(
        greeting,
        vec![Span::new(start, start + part.len()).italic().color(k.c.bg_accent)],
    )
    .font(font)
    .color(k.c.text_base);

    let mut c = col()
        .key("empty-chat")
        .w_full()
        .center()
        .px(16.0)
        .child(title);
    if grow {
        c = c.grow(1.0);
    } else {
        c = c.pb(28.0);
    }
    c
}

fn transcript_view(
    s: &AppState,
    cur: &nako_client_model::OpenSession,
    k: &Kit,
    phone: bool,
    reduced_motion: bool,
) -> El {
    let notes = s
        .command_notes
        .get(&cur.session)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let shown_messages = merge_history_with_sent(&cur.messages, &s.outbox, &s.sent_images, &cur.session);
    let blocks = build_transcript_blocks(&shown_messages, notes);
    let find_q = if s.chat_find_open {
        let q = s.chat_find_input.text.trim().to_ascii_lowercase();
        (!q.is_empty()).then_some(q)
    } else {
        None
    };

    let pad_x = if phone { 12.0 } else { 24.0 };
    let mut stream = col().w_full().max_w(780.0).gap(16.0).px(pad_x).py(16.0);

    if let Some(before) = cur.older_cursor() {
        let sentinel_key = format!("older-sentinel-{}-{before}", cur.session);
        stream = stream.child(
            col()
                .key(sentinel_key)
                .no_scroll_anchor()
                .w_full()
                .on_visible(|s: &mut AppState, visible, _| {
                    if visible {
                        s.load_older();
                    }
                })
                .on_press(|s: &mut AppState| s.load_older())
                .child(skeleton::turn_skeletons(2, k)),
        );
    }

    if let Some(ref moved) = cur.moved_to {
        let next_id = moved.clone();
        stream = stream.child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .px(12.0)
                .py(8.0)
                .radius(10.0)
                .fill(k.c.layer_02)
                .child(
                    text("This chat continued in a fresh thread.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(
                    Button::new("Open thread")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                            s.open_session(next_id.clone(), tx)
                        })
                        .build(k),
                ),
        );
    }

    let refs = Rc::new(s.ref_lookup().with_files(&cur.session, &blocks));

    let look = digest(&(&cur.session, refs.rev, phone, k.c, k.ty, k.radius, k.roles)).0;
    for block in blocks {
        let version = block_version(s, &block, find_q.as_deref(), look);
        let key = block.key().to_owned();
        let build = || render_block(s, &cur.session, block, find_q.as_deref(), &refs, phone, k);
        stream = stream.child(match version {
            Some(version) => memo_with_hash(key, version, build),
            None => build(),
        });
    }

    let live_tail = build_live_tail(&shown_messages, &s.live, cur.running);
    if !live_tail.is_empty() {
        stream = stream.child(render_live_turn(
            s,
            &cur.session,
            &live_tail,
            k.c.bg_base,
            reduced_motion,
            &refs,
            phone,
            k,
        ));
    }

    if let Some(ref queued) = cur.queued {
        let can_steer = cur.running
            && s.owner()
            && s.connected
            && cur.requests.is_empty()
            && s.active_model_choice()
                .is_some_and(|m| nako_client_model::model_provider_key(&m.provider) == "antigravity");
        for q in queued {
            let mut status = row()
                .center_y()
                .gap(8.0)
                .child(text("Queued").font(k.ty.small).color(k.c.text_muted));
            if can_steer {
                let session = cur.session.clone();
                let id = q.id.clone();
                let timestamp = q.timestamp;
                let pending = s.sending_now.get(&session);
                status = status.child(
                    Button::new(if pending == Some(&id) { "Sending…" } else { "Send now" })
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .disabled(pending.is_some())
                        .on_press(move |s: &mut AppState| {
                            s.sending_now.insert(session.clone(), id.clone());
                            s.send_cmd(BackendCmd::SendNow {
                                session: session.clone(),
                                id: id.clone(),
                                timestamp,
                            });
                        })
                        .build(k),
                );
            }
            stream = stream.child(
                row()
                    .key(format!("pending-{}", q.id))
                    .w_full()
                    .justify_end()
                    .child(
                        col()
                            .shrink()
                            .max_w(560.0)
                            .gap(4.0)
                            .px(14.0)
                            .py(10.0)
                            .radius(18.0)
                            .fill(user_bubble(k).alpha(0.75))
                            .child(render_pending_body(s, &cur.session, &q.id, &q.text, &refs, k))
                            .child(status),
                    ),
            );
        }
    }

    for item in pending_sending(cur.queued.as_deref(), &s.outbox, &cur.session) {
        stream = stream.child(
            row()
                .key(format!("pending-{}", item.id))
                .w_full()
                .justify_end()
                .child(
                    col()
                        .shrink()
                        .max_w(560.0)
                        .gap(4.0)
                        .px(14.0)
                        .py(10.0)
                        .radius(18.0)
                        .fill(user_bubble(k).alpha(0.75))
                        .child(render_pending_body(s, &cur.session, &item.id, &item.text, &refs, k))
                        .child(text("Sending").font(k.ty.small).color(k.c.text_muted)),
                ),
        );
    }

    for req in &cur.requests {
        if !req.is_secret() {
            stream = stream.child(render_request(s, req, k));
        }
    }

    let centered = col().w_full().items_center().child(stream);
    let viewport = col()
        .key("chat-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::stick_bottom())
        .scroll_anchor()
        .on_at_bottom_if(|s: &mut AppState, at| {
            s.chat_at_bottom = at;
            false
        })
        .child(centered);

    scroll_bar(k, "chat-scroll-area", "chat-scroll", viewport)
        .grow(1.0)
        .min_h(0.0)
        .w_full()
}

/// Hash of everything `render_block` reads for a block, so an unchanged one is reused.
/// None for blocks with media, whose thumbnails load outside the block.
fn block_version(
    s: &AppState,
    block: &TranscriptBlock,
    find_q: Option<&str>,
    look: u64,
) -> Option<u64> {
    let matched = |body: &str| find_q.is_some_and(|q| body.to_ascii_lowercase().contains(q));
    let time = |at: &Option<f64>| at.map(format_time);
    let copied = s.copied_code.as_ref().map(|(id, _)| *id);
    let content = match block {
        TranscriptBlock::Day { label, .. } => digest(&("day", label)),
        TranscriptBlock::User { text, at, images, steered, .. } => {
            if !images.is_empty() {
                return None;
            }
            digest(&("user", text, time(at), steered, matched(text)))
        }
        TranscriptBlock::Assistant {
            key, text, files, secrets, at, reasoning, label, sender_title, ..
        } => {
            if !files.is_empty() {
                return None;
            }
            let revealed: Vec<_> = secrets.iter().map(|n| (n, s.revealed_secrets.get(n))).collect();
            let open = reasoning.is_some() && s.expanded_reasoning.contains(&format!("reason-{key}"));
            digest(&(
                "assistant", text, revealed, time(at), reasoning, label, sender_title,
                matched(text), open, copied,
            ))
        }
        TranscriptBlock::Tools { key, steps } => {
            digest(&("tools", steps, s.expanded_tools.contains(key)))
        }
        TranscriptBlock::System { key, first_line, rest, at } => {
            digest(&("system", first_line, rest, time(at), s.expanded_system.contains(key)))
        }
        TranscriptBlock::DiveHandoff { text, at, .. } => digest(&("dive", text, time(at))),
        TranscriptBlock::Handoff { key, note } => {
            digest(&("handoff", note, s.expanded_handoff.contains(key), copied))
        }
        TranscriptBlock::Note { text, .. } => digest(&("note", text)),
    };
    Some(digest(&(look, content)).0)
}

fn render_block(
    s: &AppState,
    session_id: &str,
    block: TranscriptBlock,
    find_q: Option<&str>,
    refs: &Rc<RefLookup>,
    phone: bool,
    k: &Kit,
) -> El {
    match block {
        TranscriptBlock::DiveHandoff { key, text, at } => layout::dive_handoff(k, key, &text, at),
        TranscriptBlock::Day { key, label } => row()
            .key(key)
            .w_full()
            .center_y()
            .gap(12.0)
            .py(4.0)
            .child(el().grow(1.0).h(1.0).fill(k.c.border_base))
            .child(text(label).font(k.ty.small).color(k.c.text_faint))
            .child(el().grow(1.0).h(1.0).fill(k.c.border_base)),

        TranscriptBlock::User {
            key,
            row_id,
            text: body,
            at,
            images,
            steered,
        } => {
            let matched = find_q.is_some_and(|q| body.to_ascii_lowercase().contains(q));
            let mut bubble = col()
                .max_w(580.0)
                .gap(8.0)
                .px(14.0)
                .py(10.0)
                .radius(18.0)
                .fill(user_bubble(k))
                .border(
                    if matched { 1.5 } else { 0.0 },
                    if matched {
                        k.c.bg_accent
                    } else {
                        Color::TRANSPARENT
                    },
                );

            if images.len() > 1 || images.first().is_some_and(|p| nako_client_model::is_video_path(p)) {
                bubble = bubble.w_full();
            }
            if !body.is_empty() {
                bubble = bubble.child(render_user_text(&body, refs, k));
            }

            if !images.is_empty() {
                bubble = bubble.child(media_strip(s, session_id, row_id, &images, true, k));
            }

            let mut meta = row().gap(8.0).justify_end();
            if steered {
                meta = meta.child(text("steered").font(k.ty.small).color(k.c.text_faint));
            }
            if let Some(ts) = at {
                meta = meta.child(text(format_time(ts)).font(k.ty.small).color(k.c.text_faint));
            }

            col()
                .key(key)
                .w_full()
                .items_end()
                .gap(4.0)
                .child(bubble)
                .child(meta)
        }

        TranscriptBlock::Assistant {
            key,
            row_id,
            text: body,
            files,
            secrets,
            at,
            reasoning,
            label,
            sender_title,
        } => {
            let matched = find_q.is_some_and(|q| body.to_ascii_lowercase().contains(q));
            let mut msg = col().key(key.clone()).w_full().gap(8.0);
            if matched {
                msg = msg
                    .pl(10.0)
                    .border_sides([0.0, 0.0, 0.0, 2.0], k.c.bg_accent);
            }

            if let Some(title) = sender_title.or(label) {
                msg = msg.child(
                    row()
                        .center_y()
                        .gap(6.0)
                        .child(Badge::new(title).variant(BadgeVariant::Subtle).build(k)),
                );
            }

            // Quiet borderless Reasoning disclosure
            if let Some(reason) = reasoning {
                let rkey = format!("reason-{key}");
                let open = s.expanded_reasoning.contains(&rkey);
                let toggle_key = rkey.clone();
                let muted = k.c.text_muted;
                let disclosure = Collapsible::new("Thought for a few seconds", open)
                    .ghost()
                    .control_size(ControlSize::Regular)
                    .arrow_always()
                    .leading(icon(&icons::BRAIN, 14.0).color(k.c.icon_muted))
                    .title_with(move |font, _| {
                        text("Thought for a few seconds").font(font).color(muted)
                    })
                    .on_toggle(move |s: &mut AppState| {
                        if !s.expanded_reasoning.remove(&toggle_key) {
                            s.expanded_reasoning.insert(toggle_key.clone());
                        }
                    })
                    .child(
                        col().w_full().pt(6.0).pb(4.0).pl(20.0).child(
                            portal_markdown(
                                &reason,
                                false,
                                Some(muted_markdown_style(k)),
                                true,
                                refs,
                                k,
                                CodeFrames::new(s, phone, (session_id, "reason", &key)),
                            )
                            .key(format!("reason-md-{key}")),
                        ),
                    )
                    .build(k)
                    .key(rkey);
                msg = msg.child(disclosure);
            }

            if !body.is_empty() {
                let md = portal_markdown(
                    &body, false, None, true, refs, k,
                    CodeFrames::new(s, phone, (session_id, "reply", &key)),
                )
                .key(format!("md-{key}"));
                msg = msg.child(md);
            }

            if !files.is_empty() {
                msg = msg.child(media_strip(s, session_id, row_id, &files, false, k));
            }

            for secret_name in secrets {
                msg = msg.child(secret_share_card(s, &secret_name, k));
            }

            // Quiet footer row with timestamp + native CopyButton
            let mut meta = row().center_y().gap(6.0);
            if let Some(ts) = at {
                meta = meta.child(text(format_time(ts)).font(k.ty.small).color(k.c.text_faint));
            }
            if !body.is_empty() {
                meta = meta.child(
                    CopyButton::new(body.clone())
                        .label("Copy reply")
                        .control_size(ControlSize::Mini)
                        .build(k),
                );
            }
            msg = msg.child(meta);

            msg
        }

        TranscriptBlock::Tools { key, steps } => render_tools_group(s, key, &steps, k),

        TranscriptBlock::System {
            key,
            first_line,
            rest,
            at,
        } => {
            let open = s.expanded_system.contains(&key);
            let tkey = key.clone();
            let mut box_el = col().key(key).w_full().gap(4.0);
            let mut line = row()
                .role("button")
                .label("Toggle system notice")
                .focusable(true)
                .center_y()
                .gap(6.0)
                .on_press(move |s: &mut AppState| {
                    if !s.expanded_system.remove(&tkey) {
                        s.expanded_system.insert(tkey.clone());
                    }
                })
                .child(
                    text(first_line)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .truncate(),
                );
            if let Some(ts) = at {
                line = line.child(
                    text(format!("· {}", format_time(ts)))
                        .font(k.ty.small)
                        .color(k.c.text_faint),
                );
            }
            box_el = box_el.child(line);
            if open && !rest.is_empty() {
                box_el = box_el.child(
                    text(rest)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .wrap()
                        .selectable(true),
                );
            }
            box_el
        }

        TranscriptBlock::Handoff { key, note } => {
            let open = s.expanded_handoff.contains(&key);
            let hkey = key.clone();
            let md_key = format!("handoff-md-{key}");
            let muted = k.c.text_muted;
            col()
                .key(key)
                .w_full()
                .gap(6.0)
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(12.0)
                        .child(el().grow(1.0).h(1.0).fill(k.c.border_base))
                        .child(text("new thread").font(k.ty.small).color(k.c.text_faint))
                        .child(el().grow(1.0).h(1.0).fill(k.c.border_base)),
                )
                .child(
                    Collapsible::new("handoff note", open)
                        .ghost()
                        .control_size(ControlSize::Small)
                        .arrow_always()
                        .title_with(move |font, _| text("handoff note").font(font).color(muted))
                        .on_toggle(move |s: &mut AppState| {
                            if !s.expanded_handoff.remove(&hkey) {
                                s.expanded_handoff.insert(hkey.clone());
                            }
                        })
                        .child(
                            col()
                                .w_full()
                                .pt(4.0)
                                .pl(12.0)
                                .border_sides([0.0, 0.0, 0.0, 2.0], k.c.border_base)
                                .child(
                                    portal_markdown(
                                        &note,
                                        false,
                                        Some(muted_markdown_style(k)),
                                        true,
                                        refs,
                                        k,
                                        CodeFrames::new(s, phone, (session_id, &md_key)),
                                    )
                                    .key(md_key),
                                ),
                        )
                        .build(k),
                )
        }

        TranscriptBlock::Note { key, text: body } => col()
            .key(key)
            .w_full()
            .gap(2.0)
            .child(
                text(body)
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .wrap()
                    .selectable(true),
            ),
    }
}

use nako_client_ui_common::markdown::{
    CodeFrames, PlacedPill, apply_placed_pills, muted_markdown_style, portal_link_help,
    portal_markdown, portal_pill,
};
use nako_client_ui_common::tags::user_tag_bg;

fn push_user_plain(
    display: &mut String,
    run: &str,
    color: Color,
    spans: &mut Vec<Span>,
    link_entries: &mut Vec<Link>,
) {
    let base = display.len();
    display.push_str(run);
    for r in links::find_bare_urls(run) {
        let (start, end) = (base + r.start, base + r.end);
        spans.push(
            Span::new(start, end)
                .color(color)
                .underline(color.alpha(0.4)),
        );
        link_entries
            .push(Link::new(start..end, &run[r]).hover(LinkPaint::new().underline(color)));
    }
}

fn render_user_text(body: &str, refs: &RefLookup, k: &Kit) -> El {
    let normalized = links::normalize_portal_chat_links(body, &refs.origin);
    let src = normalized.as_ref();
    let matches = links::find_tag_matches(src, refs);
    let mut display = String::with_capacity(src.len());
    let mut spans = Vec::with_capacity(matches.len());
    let mut link_entries = Vec::with_capacity(matches.len());
    let mut pills: Vec<PlacedPill> = Vec::with_capacity(matches.len());
    let mut last = 0usize;
    let pill_bg = user_tag_bg(k);
    let link_color = k.role_color(TextRole::Link);

    for m in matches {
        push_user_plain(
            &mut display,
            &src[last..m.range.start],
            link_color,
            &mut spans,
            &mut link_entries,
        );
        let start = display.len();
        display.push_str(&m.label);
        let end = display.len();
        let help = portal_link_help(&m.target, refs).unwrap_or_default();
        if let Some(target) = links::parse_portal_target(&m.target, &refs.origin)
            && let Some(placed) = portal_pill(start..end, &target, refs, pill_bg, k.c.text_base)
        {
            spans.push(Span::new(start, end).weight(500.0));
            pills.push(placed);
            link_entries.push(
                Link::new(start..end, m.target.clone())
                    .hover(LinkPaint::new().color(k.c.text_base.alpha(0.72)))
                    .help(help),
            );
        } else {
            spans.push(Span::new(start, end).color(link_color).underline(link_color.alpha(0.4)));
            link_entries.push(Link::new(start..end, m.target.clone()).help(help));
        }
        last = m.range.end;
    }
    push_user_plain(
        &mut display,
        &src[last..],
        link_color,
        &mut spans,
        &mut link_entries,
    );

    if link_entries.is_empty() {
        return text(body)
            .font(k.ty.body)
            .color(k.c.text_base)
            .wrap_anywhere()
            .selectable(true);
    }

    let body_font = TextStyle {
        line_height: k.text_size(22.4),
        ..k.ty.body
    };
    let mut el = rich(display, spans)
        .font(body_font)
        .color(k.c.text_base)
        .exact_lines()
        .wrap_anywhere()
        .selectable(true)
        .link_menu(false)
        .on_link(|s: &mut AppState, url, tx| s.open_link(url, tx));
    el = apply_placed_pills(el, pills);
    for link in link_entries {
        el = el.link(link);
    }
    el
}

fn secret_share_card(s: &AppState, name: &str, k: &Kit) -> El {
    let revealed = s.revealed_secrets.get(name);
    let n_rev = name.to_owned();
    let n_copy = name.to_owned();

    let mut card = col()
        .key(format!("secret-card-{name}"))
        .w_full()
        .max_w(420.0)
        .gap(6.0)
        .px(12.0)
        .py(8.0)
        .radius(14.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_base)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(icon(&icons::KEY_ROUND, 14.0).color(k.c.icon_accent))
                .child(
                    text(name)
                        .font(k.ty.mono)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .child(
                    IconButton::new(if revealed.is_some() {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label(if revealed.is_some() {
                        "Hide secret"
                    } else {
                        "Reveal secret"
                    })
                    .on_press(move |s: &mut AppState| {
                        if s.revealed_secrets.remove(&n_rev).is_none() {
                            if s.demo_mode {
                                s.revealed_secrets
                                    .insert(n_rev.clone(), "demo-secret-value-****".into());
                            } else {
                                s.send_cmd(BackendCmd::RevealSecret {
                                    name: n_rev.clone(),
                                    copy: false,
                                });
                            }
                        }
                    })
                    .build(k),
                )
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::Ghost)
                        .label(format!("Copy {name}"))
                        .on_press(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::RevealSecret {
                                name: n_copy.clone(),
                                copy: true,
                            });
                        })
                        .build(k),
                ),
        );

    if let Some(val) = revealed {
        card = card.child(
            el().w_full()
                .px(8.0)
                .py(6.0)
                .radius(8.0)
                .fill(k.c.layer_02)
                .child(
                    text(val)
                        .w_full()
                        .font(k.ty.mono)
                        .color(k.c.text_base)
                        .wrap_anywhere()
                        .selectable(true),
                ),
        );
    }

    card
}

/// Quiet borderless tool call disclosure.
fn render_tools_group(s: &AppState, key: String, steps: &[ToolStep], k: &Kit) -> El {
    let open = s.expanded_tools.contains(&key);
    let tkey = key.clone();
    let count = steps.len();
    let label = if count == 1 {
        "1 tool call".to_owned()
    } else {
        format!("{count} tool calls")
    };
    let label_title = label.clone();
    let muted = k.c.text_muted;

    let mut collapsible = Collapsible::new(label, open)
        .ghost()
        .control_size(ControlSize::Regular)
        .arrow_always()
        .leading(icon(&icons::HAMMER, 14.0).color(k.c.icon_muted))
        .title_with(move |font, _| text(label_title).font(font).color(muted))
        .on_toggle(move |s: &mut AppState| {
            if !s.expanded_tools.remove(&tkey) {
                s.expanded_tools.insert(tkey.clone());
            }
        });

    if open {
        let mut inner = col().w_full().gap(6.0).pt(4.0).pl(20.0);
        for step in steps {
            let leading = match step.state.as_str() {
                "running" => Spinner::new().size(13.0).color(k.c.icon_accent).build(k),
                "failed" => icon(&icons::CLOSE, 13.0).color(k.c.danger.icon),
                _ => icon(&icons::CHECK, 13.0).color(k.c.icon_muted),
            };
            inner = inner.child(
                row()
                    .key(step.key.clone())
                    .center_y()
                    .gap(8.0)
                    .child(leading)
                    .child(
                        text(&step.name)
                            .font(k.ty.small_medium)
                            .color(if step.state == "running" {
                                k.c.text_base
                            } else {
                                k.c.text_muted
                            }),
                    )
                    .child(
                        text(&step.context)
                            .font(k.ty.small)
                            .color(k.c.text_faint)
                            .grow(1.0)
                            .truncate(),
                    ),
            );
        }
        collapsible = collapsible.child(inner);
    }

    collapsible.build(k).key(key)
}

pub fn working_shimmer(status: &str, surface_bg: Color, reduced_motion: bool, k: &Kit) -> El {
    let mut wrapper = row()
        .key("working-shimmer")
        .self_start()
        .w_fit()
        .clip_soft(0.0)
        .child(text(status).font(k.ty.body).color(k.c.text_muted));

    if !reduced_motion {
        // Shimmer: 250%-wide strip sweeping left-to-right over 2s
        // (CSS background-position 100% -> 0%, i.e. -0.6..=0.0 of strip width), with a
        // linear background-colored band centered at 50% ± ~10.5% over muted text.
        let clear = surface_bg.alpha(0.0);
        let sweep = el()
            .key("working-shimmer-sweep")
            .absolute(0.0, 0.0)
            .w_frac(2.5)
            .h_full()
            .linear_gradient(
                std::f32::consts::FRAC_PI_2,
                [
                    (0.0, clear),
                    (0.39, clear),
                    (0.5, surface_bg),
                    (0.61, clear),
                    (1.0, clear),
                ],
            )
            .looping(LoopSpec::slide(2.0, [-0.6, 0.0], [0.0, 0.0]).easing(Easing::LINEAR))
            .a11y_hidden();
        wrapper = wrapper.child(sweep);
    }

    wrapper
}

fn render_live_turn(
    s: &AppState,
    session_id: &str,
    tail: &LiveTail,
    surface_bg: Color,
    reduced_motion: bool,
    refs: &Rc<RefLookup>,
    phone: bool,
    k: &Kit,
) -> El {
    let mut live_col = col().key("live-turn").w_full().gap(10.0);

    for item in &tail.items {
        match item {
            LiveTailItem::Tools { start_idx, steps } => {
                let key = format!("live-tools-{session_id}-{start_idx}");
                live_col = live_col.child(render_tools_group(s, key, steps, k));
            }
            LiveTailItem::Message {
                id,
                text,
                streaming,
            } => {
                live_col = live_col.child(
                    portal_markdown(
                        text, *streaming, None, true, refs, k,
                        CodeFrames::new(s, phone, (session_id, "live", id)),
                    )
                    .key(format!("live-md-{id}")),
                );
            }
        }
    }

    if tail.show_working {
        let status = if tail.handoff_running {
            "starting a new thread\u{2026}"
        } else {
            "working\u{2026}"
        };
        live_col = live_col.child(working_shimmer(status, surface_bg, reduced_motion, k));
    }

    live_col
}

/// Text and local image previews of a message that isn't in the saved transcript yet.
fn render_pending_body(
    s: &AppState,
    session_id: &str,
    id: &str,
    body: &str,
    refs: &RefLookup,
    k: &Kit,
) -> El {
    let Some(images) = s.sent_images.get(id) else {
        return render_user_text(body, refs, k);
    };
    let (body, _) = split_user_media(body);
    let mut out = col().gap(8.0);
    if !body.is_empty() {
        out = out.child(render_user_text(&body, refs, k));
    }
    out.child(media_strip(s, session_id, None, images, true, k))
}

fn render_request(s: &AppState, req: &PortalRequest, k: &Kit) -> El {
    match req {
        PortalRequest::Approval { id, params, .. } => {
            let mut card = col()
                .key(format!("req-{}", id))
                .w_full()
                .gap(10.0)
                .padding(14.0)
                .radius(14.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.warning.border)
                .child(
                    text("Needs your ok.")
                        .font(k.ty.ui_medium)
                        .color(k.c.warning.fg),
                );
            if let Some(ref description) = params.description {
                card = card.child(
                    text(description)
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .w_full()
                        .wrap_anywhere()
                        .selectable(true),
                );
            }
            if let Some(ref cmd) = params.command {
                card = card.child(
                    el().w_full()
                        .padding(10.0)
                        .radius(8.0)
                        .fill(k.c.layer_02)
                        .child(
                            text(cmd)
                                .font(k.ty.mono)
                                .color(k.c.text_base)
                                .w_full()
                                .wrap_anywhere()
                                .selectable(true),
                        ),
                );
            }
            let mut actions = row().flex_wrap().gap(8.0);
            for choice in &params.choices {
                let label = APPROVAL_LABELS
                    .iter()
                    .find(|(k, _)| k == &choice.as_str())
                    .map(|(_, v)| *v)
                    .unwrap_or(choice.as_str());
                let rid = id.clone();
                let ch = choice.clone();
                let variant = if choice == "deny" {
                    ButtonVariant::Neutral
                } else {
                    ButtonVariant::Submit
                };
                actions = actions.child(
                    Button::new(label)
                        .variant(variant)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.answer_approval(rid.clone(), ch.clone())
                        })
                        .build(k),
                );
            }
            card.child(actions)
        }
        PortalRequest::Clarify { id, params, .. } => {
            let mut card = col()
                .key(format!("req-{}", id))
                .w_full()
                .gap(12.0)
                .padding(14.0)
                .radius(14.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.border_strong);
            let questions = &params.questions;
            for q in questions {
                let current_val = s
                    .clarify_answers
                    .get(id)
                    .and_then(|m| m.get(&q.qid))
                    .map(|e| e.text.clone())
                    .unwrap_or_default();
                let mut qcol = col()
                    .w_full()
                    .gap(8.0)
                    .child(text(&q.question).font(k.ty.ui_medium).color(k.c.text_base).wrap());
                if let Some(ref choices) = q.choices {
                    let mut chips = row().flex_wrap().gap(6.0);
                    for choice in choices {
                        let rid = id.clone();
                        let qid = q.qid.clone();
                        let val = choice.clone();
                        let active = current_val == *choice;
                        chips = chips.child(
                            Button::new(choice)
                                .variant(if active {
                                    ButtonVariant::Submit
                                } else {
                                    ButtonVariant::Neutral
                                })
                                .control_size(ControlSize::Small)
                                .on_press(move |s: &mut AppState| {
                                    s.set_clarify_choice(&rid, &qid, val.clone());
                                })
                                .build(k),
                        );
                    }
                    qcol = qcol.child(chips);
                }
                let edit = s
                    .clarify_answers
                    .get(id)
                    .and_then(|m| m.get(&q.qid))
                    .cloned()
                    .unwrap_or_default();
                let rid_e = id.clone();
                let qid_e = q.qid.clone();
                let rid_s = id.clone();
                qcol = qcol.child(
                    TextInput::new(format!("clarify-{id}-{}", q.qid), &edit)
                        .width(None)
                        .placeholder("Type your answer...")
                        .label(&q.question)
                        .on_edit(move |s: &mut AppState| {
                            s.clarify_answers
                                .entry(rid_e.clone())
                                .or_default()
                                .entry(qid_e.clone())
                                .or_default()
                        })
                        .on_submit(move |s: &mut AppState, _| {
                            s.submit_clarify(rid_s.clone());
                        })
                        .build(k),
                );
                card = card.child(qcol);
            }
            let rid_submit = id.clone();
            card = card.child(
                row().w_full().justify_end().child(
                    Button::new("Send answers")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| s.submit_clarify(rid_submit.clone()))
                        .build(k),
                ),
            );
            card
        }
        PortalRequest::Secret { .. } => el(),
    }
}
