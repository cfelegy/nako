use std::cell::RefCell;

use nako_client_contracts::{
    HistoryMessage, SkydiveActivity, SkydiveAnnotation, SkydiveAnnotations, SkydiveCursor,
    SkydiveCursorDriver,
};
use nako_client_model::{
    LiveTailItem, TranscriptBlock, build_live_tail, build_transcript_blocks, format_time,
};
use nako_client_state::{
    AppState, Prompt, SkydiveControls, Viewer, skydive_cancel_task, skydive_send, skydive_set_mode,
    skydive_stop, skydive_voice,
};
use nako_client_ui_common::icons;
use nako_client_ui_common::layout as sidebar;
use nako_rune_ui::TextInput;
use nako_rune_ui::theme::user_bubble;
use rune::{
    BackdropBlur, Color, El, LineCap, Pixels, ScrollSpec, Shape, SurfaceFit, Tx, canvas, col, el, icon, row,
    text,
};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, scroll_bar};

pub fn stop_button(c: &SkydiveControls, k: &Kit, phone: bool) -> El {
    let label = if c.call.is_some() {
        "Hang up"
    } else if c.private_chat() {
        "Stop Nako"
    } else {
        "Stop Dive"
    };
    Button::new(label)
        .variant(ButtonVariant::Outline)
        .control_size(if phone {
            ControlSize::Regular
        } else {
            ControlSize::Small
        })
        .leading(icon(&icons::STOP_SQUARE, 10.).color(k.c.danger.fg))
        .on_press(skydive_stop)
        .build(k)
}

fn round_avatar(s: &AppState, size: f32) -> El {
    el().size(size, size)
        .radius(size * 0.5)
        .clip_rounded(size * 0.5)
        .pixels_fit(s.avatar_image.pixels(), SurfaceFit::Fit)
}

pub(super) fn chat_panel(
    s: &AppState,
    v: &Viewer,
    k: &Kit,
    width: f32,
    height: f32,
    stacked: bool,
    private_login: bool,
) -> El {
    let c = &v.skydive;
    let live = c.live();
    let takeover = c.takeover();
    let mode = v.active_prompt();
    let nako_driving = takeover || (live && mode == Prompt::PrivateChat);
    let session_id = v.chat.session.as_deref();

    let mut head = row()
        .w_full()
        .h(42.)
        .pb(10.)
        .center_y()
        .gap(8.)
        .border_sides([0., 0., 1., 0.], k.c.border_base);

    if nako_driving {
        head = head
            .child(round_avatar(s, if stacked { 26. } else { 28. }))
            .child(
                text("Nako is driving")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base)
                    .grow(1.)
                    .min_w(0.)
                    .truncate(),
            );
        if takeover {
            head = head.child(
                row()
                    .center_y()
                    .gap(5.)
                    .child(icon(&icons::PAUSE_OUTLINE, 13.).color(k.c.text_muted))
                    .child(text("Dive paused").font(k.ty.small).color(k.c.text_muted)),
            );
        } else {
            head = head.child(
                row()
                    .center_y()
                    .gap(5.)
                    .child(sidebar::dot(k.c.bg_accent))
                    .child(text("Private chat").font(k.ty.small).color(k.c.text_muted)),
            );
        }
    } else if live {
        head = head
            .child(icon(&icons::MOUSE_POINTER, 17.).color(k.c.text_muted))
            .child(
                text("Skydive is driving")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base)
                    .grow(1.)
                    .min_w(0.)
                    .truncate(),
            );
        let right_label = match &c.call {
            Some(call) if call.muted => "Mic muted",
            Some(_) => "Mic live",
            None => "Sharing screen",
        };
        let dot_color = match &c.call {
            Some(call) if call.muted => k.c.text_muted,
            _ => k.c.success.icon,
        };
        head = head.child(
            row()
                .center_y()
                .gap(5.)
                .child(sidebar::dot(dot_color))
                .child(text(right_label).font(k.ty.small).color(k.c.text_muted)),
        );
    } else if mode == Prompt::PrivateChat {
        head = head
            .child(round_avatar(s, 24.))
            .child(
                text("Ask Nako")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base)
                    .grow(1.)
                    .min_w(0.)
                    .truncate(),
            )
            .child(text("Private chat").font(k.ty.small).color(k.c.text_muted));
    } else {
        head = head
            .child(icon(&icons::MONITOR, 17.).color(k.c.text_muted))
            .child(
                text("You’re in control")
                    .font(k.ty.ui_medium)
                    .color(k.c.text_base)
                    .grow(1.)
                    .min_w(0.)
                    .truncate(),
            )
            .child(text("Dive off").font(k.ty.small).color(k.c.text_muted));
    }

    if let Some(sid) = session_id {
        let sid = sid.to_owned();
        head = head.child(
            IconButton::new(&icons::EXTERNAL)
                .variant(IconButtonVariant::Ghost)
                .side(26.)
                .label("Open full chat")
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    let _ = tx.open_url(&format!("{}/#/c/{sid}", s.origin_str()));
                })
                .build(k)
                .key("dive-open-chat"),
        );
    }

    // Transcript body: normal chat transcript (user bubbles + assistant replies + live streaming text).
    let transcript = transcript_area(v, k, stacked, !live, mode);

    // Bottom composer (idle start card vs active message bar + status row).
    let compose = if live {
        active_composer(s, v, k, nako_driving, takeover, private_login, stacked)
    } else {
        idle_composer(v, k, mode)
    };

    let mut inner = col()
        .w_full()
        .h_full()
        .child(head)
        .child(transcript)
        .child(compose);

    if stacked {
        inner = inner.px(13.).pt(12.).pb(14.);
    } else {
        inner = inner.pl(17.);
    }

    let mut panel = col()
        .key("dive-chat-panel")
        .size(width, height)
        .on_focus_within_change(|s: &mut AppState, focused, _| {
            if let Some(v) = &mut s.desktops.viewer {
                v.chat_focused = focused;
            }
        })
        .child(inner);

    if !stacked {
        panel = panel.border_sides([0., 0., 0., 1.], k.c.border_base);
    }
    panel
}

fn transcript_area(v: &Viewer, k: &Kit, stacked: bool, idle: bool, mode: Prompt) -> El {
    let blocks = build_transcript_blocks(&v.chat.messages, &[]);
    let mut stream = col()
        .w_full()
        .gap(if stacked { 13. } else { 15. })
        .px(4.)
        .pt(14.)
        .pb(10.);

    let mut count = 0usize;
    for block in blocks {
        match block {
            TranscriptBlock::User {
                key,
                text: body,
                at,
                ..
            } => {
                if body.trim().is_empty() {
                    continue;
                }
                count += 1;
                let bubble = col()
                    .max_w(320.)
                    .px(14.)
                    .py(10.)
                    .radius(18.)
                    .fill(user_bubble(k))
                    .child(text(body).font(k.ty.ui).color(k.c.text_base).wrap());
                let mut item = col().key(key).w_full().items_end().gap(3.).child(bubble);
                if let Some(ts) = at {
                    item = item.child(
                        text(format_time(ts))
                            .font(k.ty.small)
                            .color(k.c.text_faint),
                    );
                }
                stream = stream.child(item);
            }
            TranscriptBlock::Assistant {
                key,
                text: body,
                ..
            } => {
                if body.trim().is_empty() {
                    continue;
                }
                count += 1;
                stream = stream.child(
                    col().key(key).w_full().child(
                        text(body)
                            .font(k.ty.ui)
                            .color(k.c.text_base)
                            .w_full()
                            .wrap(),
                    ),
                );
            }
            TranscriptBlock::DiveHandoff { key, text, at } => {
                count += 1;
                stream = stream.child(sidebar::dive_handoff(k, key, &text, at));
            }
            // Skip raw tool traces, reasoning, system notices and thread handoffs in the compact viewer chat.
            TranscriptBlock::Tools { .. }
            | TranscriptBlock::Day { .. }
            | TranscriptBlock::System { .. }
            | TranscriptBlock::Handoff { .. }
            | TranscriptBlock::Note { .. } => {}
        }
    }

    if let Some(live) = &v.chat.live {
        for item in build_live_tail(&v.chat.messages, live, v.chat.running).items {
            let LiveTailItem::Message { id, text: body, .. } = item else {
                continue;
            };
            count += 1;
            stream = stream.child(
                col().key(format!("dive-live-{id}")).w_full().child(
                    text(body.trim())
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .w_full()
                        .wrap(),
                ),
            );
        }
    }

    // Empty idle state: show sharing disclosure cleanly aligned at the bottom above the composer.
    if count == 0 && idle {
        let hint = if mode == Prompt::PrivateChat {
            "Start a private chat with access to this computer."
        } else {
            "Starting Dive shares your screen with OpenAI for control. A call also shares your mic."
        };
        return col()
            .key("dive-chat-empty")
            .grow(1.)
            .min_h(0.)
            .w_full()
            .justify_end()
            .px(4.)
            .pb(10.)
            .child(text(hint).font(k.ty.small).color(k.c.text_muted).wrap());
    }

    let viewport = col()
        .key("dive-chat-scroll")
        .grow(1.)
        .min_h(0.)
        .w_full()
        .scroll(ScrollSpec::stick_bottom())
        .scroll_anchor()
        .child(stream);

    scroll_bar(k, "dive-chat-scroll-area", "dive-chat-scroll", viewport)
        .grow(1.)
        .min_h(0.)
        .w_full()
}

fn idle_composer(v: &Viewer, k: &Kit, mode: Prompt) -> El {
    let c = &v.skydive;
    let has_messages = !v.chat.messages.is_empty();
    let can_dive = v.machine.is_none() || v.local_dive;
    let is_private = mode == Prompt::PrivateChat;

    let mut wrapper = col().key("dive-composer-idle").w_full().gap(8.).pt(4.);

    if let Some(error) = &c.error {
        wrapper = wrapper.child(
            text(error)
                .font(k.ty.small)
                .color(k.c.danger.fg)
                .px(4.)
                .wrap(),
        );
    } else if has_messages {
        let hint = if is_private {
            "Private chat with access to this computer."
        } else {
            "Starting Dive shares your screen with OpenAI for control. A call also shares your mic."
        };
        wrapper = wrapper.child(
            text(hint)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .px(4.)
                .wrap(),
        );
    }

    let input = TextInput::new("skydive-prompt", &c.input)
        .width(None)
        .plain()
        .height(34.)
        .label(if is_private {
            "Ask Nako"
        } else {
            "What should Skydive do?"
        })
        .placeholder(if is_private {
            "Ask Nako to do something"
        } else {
            "What should Skydive do?"
        })
        .on_edit(|s: &mut AppState| &mut s.desktops.viewer.as_mut().unwrap().skydive.input)
        .on_submit(skydive_send)
        .read_only(c.waiting)
        .build(k);

    let mut actions = row().w_full().center_y().gap(6.);
    if can_dive && !is_private {
        actions = actions.child(
            Button::new("Call")
                .variant(ButtonVariant::Outline)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::MIC, 14.).color(k.c.icon_muted))
                .disabled(c.waiting)
                .on_press(skydive_voice)
                .build(k)
                .key("dive-call-btn"),
        );
    }
    if v.machine.is_some() && v.local_dive {
        let (toggle_label, next_mode) = if is_private {
            ("Dive", Prompt::Dive)
        } else {
            ("Ask Nako", Prompt::PrivateChat)
        };
        actions = actions.child(
            Button::new(toggle_label)
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut AppState, tx: &mut Tx| skydive_set_mode(s, next_mode, tx))
                .build(k)
                .key("dive-mode-toggle"),
        );
    }

    let send_empty = c.input.text.trim().is_empty();
    let send_label = if is_private { "Ask Nako" } else { "Start Dive" };
    actions = actions
        .child(el().grow(1.).min_w(0.))
        .child(
            Button::new(send_label)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Small)
                .trailing(icon(&icons::ARROW_RIGHT, 14.).color(Color::WHITE))
                .disabled(c.waiting || send_empty)
                .on_press(skydive_send)
                .build(k)
                .key("dive-start-btn"),
        );

    let card = col()
        .w_full()
        .px(12.)
        .pt(8.)
        .pb(8.)
        .gap(8.)
        .radius(18.)
        .fill(k.c.layer_01)
        .border(1., k.c.border_base)
        .child(input)
        .child(actions);

    wrapper.child(card)
}

fn repeats_reply(v: &Viewer, status: &str) -> bool {
    let Some(preview) = status.strip_prefix("Nako: ") else {
        return false;
    };
    let reply = v.chat.live.as_ref().and_then(|live| live.messages.last());
    let text = reply.map(|m| &m.text).or_else(|| {
        v.chat.messages.iter().rev().find_map(|m| match m {
            HistoryMessage::Assistant { text, .. } => Some(text),
            _ => None,
        })
    });
    // Dive also sends the first line of the reply as a short status preview.
    text.is_some_and(|text| {
        let first = text.trim().lines().next().unwrap_or_default();
        first == preview || (preview.encode_utf16().count() == 200 && first.starts_with(preview))
    })
}

fn active_composer(
    s: &AppState,
    v: &Viewer,
    k: &Kit,
    nako_driving: bool,
    takeover: bool,
    private_login: bool,
    stacked: bool,
) -> El {
    let c = &v.skydive;
    let status = c.status.as_ref();
    let connecting = c.call.as_ref().is_some_and(|call| !call.ready);
    let waiting_input = c.waiting_input();

    let mut status_row = row().w_full().min_h(26.).px(4.).center_y().gap(8.);

    if let Some(error) = &c.error {
        status_row = status_row.child(
            text(error)
                .font(k.ty.small)
                .color(k.c.danger.fg)
                .grow(1.)
                .min_w(0.)
                .truncate(),
        );
    } else if nako_driving {
        let left = if waiting_input {
            row()
                .center_y()
                .gap(6.)
                .child(sidebar::dot(k.c.warning.icon))
                .child(text("Waiting for you").font(k.ty.small).color(k.c.text_muted))
        } else if v.chat.running || c.waiting || takeover {
            let label = match &c.call {
                Some(call) if call.muted => "Mic muted · Working",
                Some(_) => "Mic live · Working",
                None => "Working",
            };
            row()
                .center_y()
                .gap(6.)
                .child(working_dots(k))
                .child(text(label).font(k.ty.small).color(k.c.text_muted))
        } else {
            row()
                .center_y()
                .gap(6.)
                .child(text("Ready").font(k.ty.small).color(k.c.text_muted))
        };
        status_row = status_row.child(left.grow(1.).min_w(0.));
        if let Some(call) = &c.call {
            status_row = status_row.child(mute_button(call.muted, call.started, k));
        }
        status_row = status_row.child(
            Button::new("Cancel task")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::STOP_SQUARE, 9.).color(k.c.danger.fg))
                .on_press(skydive_cancel_task)
                .build(k)
                .key("dive-cancel-task"),
        );
    } else {
        // Skydive driving: show current safe action on left, any active background Nako thread chip on right.
        let rows: &[SkydiveActivity] = c.activity().unwrap_or(&[]);
        let current_action = rows.iter().find(|r| r.session.is_none());
        let bg_thread = rows.iter().find(|r| r.session.is_some());

        let left_text = if connecting {
            "Connecting…".to_owned()
        } else if let Some(act) = current_action {
            act.label.clone()
        } else if let Some(st) = status
            && !st.message.is_empty()
            && !st.message.starts_with("Sharing")
            && !repeats_reply(v, &st.message)
        {
            st.message.clone()
        } else if c.call.as_ref().is_some_and(|call| call.muted) {
            "Mic muted".to_owned()
        } else {
            "Working".to_owned()
        };

        status_row = status_row.child(
            row()
                .center_y()
                .gap(5.)
                .grow(1.)
                .min_w(0.)
                .child(icon(&icons::MOUSE_POINTER, 13.).color(k.c.text_muted))
                .child(
                    text(left_text)
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .truncate(),
                ),
        );

        if let Some(call) = &c.call {
            status_row = status_row.child(mute_button(call.muted, call.started, k));
        }

        if let Some(thread) = bg_thread
            && let Some(sid) = &thread.session
        {
            let sid = sid.clone();
            status_row = status_row.child(
                row()
                    .key("dive-bg-thread")
                    .role("button")
                    .label(format!("Open chat {}", thread.label))
                    .focusable(true)
                    .center_y()
                    .gap(5.)
                    .px(6.)
                    .py(3.)
                    .radius(8.)
                    .hover_fill(k.c.hover)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        let _ = tx.open_url(&format!("{}/#/c/{sid}", s.origin_str()));
                    })
                    .child(round_avatar(s, 18.))
                    .child(
                        text(&thread.label)
                            .font(k.ty.small)
                            .color(k.c.text_muted)
                            .max_w(130.)
                            .truncate(),
                    )
                    .child(icon(&icons::EXTERNAL, 12.).color(k.c.text_muted)),
            );
        }
    }

    let submit = IconButton::new(&icons::ARROW_UP)
        .variant(IconButtonVariant::Submit)
        .side(32.)
        .label("Send message")
        .disabled(connecting || c.waiting || c.input.text.trim().is_empty())
        .on_press(skydive_send)
        .build(k);

    let placeholder = if waiting_input {
        "Reply to Nako"
    } else if nako_driving {
        "Message Nako"
    } else if private_login {
        "Answer Nako"
    } else {
        "Message Skydive"
    };

    let field = TextInput::new("skydive-prompt", &c.input)
        .width(None)
        .plain()
        .height(34.)
        .label(if nako_driving {
            "Message Nako"
        } else {
            "Message Skydive"
        })
        .placeholder(placeholder)
        .on_edit(|s: &mut AppState| &mut s.desktops.viewer.as_mut().unwrap().skydive.input)
        .on_submit(skydive_send)
        .read_only(c.waiting)
        .build(k)
        .grow(1.)
        .min_w(0.);

    let bar = row()
        .w_full()
        .h(if stacked { 44. } else { 46. })
        .pl(14.)
        .pr(6.)
        .center_y()
        .gap(8.)
        .radius(if stacked { 22. } else { 23. })
        .fill(k.c.layer_01)
        .border(1., k.c.border_base)
        .child(field)
        .child(submit);

    col()
        .key("dive-composer-active")
        .w_full()
        .gap(6.)
        .pt(4.)
        .child(status_row)
        .child(bar)
}

fn working_dots(k: &Kit) -> El {
    let dot = || {
        el().size(4., 4.)
            .radius(2.)
            .fill(k.c.text_muted)
    };
    row().center_y().gap(4.).child(dot()).child(dot()).child(dot())
}

fn mute_button(muted: bool, started: bool, k: &Kit) -> El {
    Button::new(if muted { "Unmute" } else { "Mute" })
        .variant(ButtonVariant::Outline)
        .control_size(ControlSize::Small)
        .leading(icon(&icons::MIC, 13.).color(if muted {
            k.c.icon_muted
        } else {
            k.c.success.icon
        }))
        .disabled(!started)
        .on_press(skydive_voice)
        .build(k)
        .key("dive-mute-btn")
}

pub(super) fn cursor_overlay(cursor: &SkydiveCursor, k: &Kit, width: f32, height: f32) -> El {
    let sx = width / cursor.width.max(1) as f32;
    let sy = height / cursor.height.max(1) as f32;
    let px = (cursor.x as f32 * sx).clamp(0., (width - 2.).max(0.));
    let py = (cursor.y as f32 * sy).clamp(0., (height - 2.).max(0.));

    let (glyph, label, bg, fg) = match cursor.driver {
        SkydiveCursorDriver::Nako => (
            &icons::CURSOR_NAKO,
            "Nako",
            k.c.bg_accent,
            Color::WHITE,
        ),
        SkydiveCursorDriver::Skydive => (
            &icons::CURSOR_SKYDIVE,
            "Skydive",
            Color::srgba_u8(16, 185, 129, 255),
            Color::srgba_u8(7, 24, 18, 255),
        ),
    };

    let mut flag_font = k.ty.small;
    flag_font.size = 11.;
    flag_font.weight = 600.;
    flag_font.line_height = 17.;

    // Keep the flag inside the viewport if the cursor is near the right or bottom edge.
    let flag_x = if px + 74. > width { -58. } else { 15. };
    let flag_y = if py + 34. > height { -18. } else { 14. };

    let flag = el()
        .absolute(flag_x, flag_y)
        .px(7.)
        .py(1.)
        .radius(7.)
        .fill(bg)
        .shadow(2., 8., Color::BLACK.alpha(0.35))
        .child(text(label).font(flag_font).color(fg));

    el().key("dive-cursor")
        .absolute(px, py)
        .child(icon(glyph, 18.))
        .child(flag)
}

fn parse_hex_color(raw: &str) -> Color {
    let hex = raw.trim().strip_prefix('#').unwrap_or("");
    if !hex.is_ascii() {
        return Color::srgba_u8(38, 224, 242, 235);
    }
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    if hex.len() == 8
        && let (Some(r), Some(g), Some(b), Some(a)) = (byte(0), byte(2), byte(4), byte(6))
    {
        return Color::srgba_u8(r, g, b, a);
    }
    if hex.len() == 6
        && let (Some(r), Some(g), Some(b)) = (byte(0), byte(2), byte(4))
    {
        return Color::srgba_u8(r, g, b, 235);
    }
    Color::srgba_u8(38, 224, 242, 235)
}

const LUMA_GRID_W: usize = 32;
const LUMA_GRID_H: usize = 18;
type LumaGrid = [u8; LUMA_GRID_W * LUMA_GRID_H];

thread_local! {
    static SNAPSHOT_LUMA: RefCell<Option<((u64, u64), LumaGrid)>> = const { RefCell::new(None) };
}

fn srgb_luma(r: u8, g: u8, b: u8) -> f32 {
    (0.2126 * r as f32 + 0.7152 * g as f32 + 0.0722 * b as f32) / 255.
}

fn sample_rgba_luma(w: u32, h: u32, rgba: &[u8], u0: f32, v0: f32, u1: f32, v1: f32) -> Option<f32> {
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgba.len() < w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    const COLS: usize = 5;
    const ROWS: usize = 3;
    let mut sum = 0.0f32;
    for r in 0..ROWS {
        let tv = (r as f32 + 0.5) / ROWS as f32;
        let v = (v0 + (v1 - v0) * tv).clamp(0., 1.);
        let py = ((v * (h - 1) as f32).round() as usize).min(h - 1);
        for c in 0..COLS {
            let tu = (c as f32 + 0.5) / COLS as f32;
            let u = (u0 + (u1 - u0) * tu).clamp(0., 1.);
            let px = ((u * (w - 1) as f32).round() as usize).min(w - 1);
            let idx = (py * w + px) * 4;
            sum += srgb_luma(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
        }
    }
    Some(sum / (COLS * ROWS) as f32)
}

fn sample_grid_luma(grid: &LumaGrid, u0: f32, v0: f32, u1: f32, v1: f32) -> f32 {
    const COLS: usize = 5;
    const ROWS: usize = 3;
    let mut sum = 0.0f32;
    for r in 0..ROWS {
        let tv = (r as f32 + 0.5) / ROWS as f32;
        let v = (v0 + (v1 - v0) * tv).clamp(0., 1.);
        let py = ((v * (LUMA_GRID_H - 1) as f32).round() as usize).min(LUMA_GRID_H - 1);
        for c in 0..COLS {
            let tu = (c as f32 + 0.5) / COLS as f32;
            let u = (u0 + (u1 - u0) * tu).clamp(0., 1.);
            let px = ((u * (LUMA_GRID_W - 1) as f32).round() as usize).min(LUMA_GRID_W - 1);
            sum += grid[py * LUMA_GRID_W + px] as f32 / 255.;
        }
    }
    sum / (COLS * ROWS) as f32
}

fn snapshot_luma_grid(frame: &Pixels) -> Option<LumaGrid> {
    let sig = frame.signature();
    if let Some(grid) = SNAPSHOT_LUMA.with(|cell| {
        cell.borrow()
            .as_ref()
            .filter(|(cached, _)| *cached == sig)
            .map(|(_, grid)| *grid)
    }) {
        return Some(grid);
    }
    let (w, h, rgba) = frame.to_rgba()?;
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgba.len() < w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    let mut grid = [0u8; LUMA_GRID_W * LUMA_GRID_H];
    for gy in 0..LUMA_GRID_H {
        let v = (gy as f32 + 0.5) / LUMA_GRID_H as f32;
        let py = ((v * (h - 1) as f32).round() as usize).min(h - 1);
        for gx in 0..LUMA_GRID_W {
            let u = (gx as f32 + 0.5) / LUMA_GRID_W as f32;
            let px = ((u * (w - 1) as f32).round() as usize).min(w - 1);
            let idx = (py * w + px) * 4;
            grid[gy * LUMA_GRID_W + gx] =
                (srgb_luma(rgba[idx], rgba[idx + 1], rgba[idx + 2]) * 255.)
                    .round()
                    .clamp(0., 255.) as u8;
        }
    }
    SNAPSHOT_LUMA.with(|cell| {
        *cell.borrow_mut() = Some((sig, grid));
    });
    Some(grid)
}

fn backdrop_is_dark(
    frame: &Pixels,
    u0: f32,
    v0: f32,
    u1: f32,
    v1: f32,
    fallback_dark: bool,
) -> bool {
    let luma = frame
        .with_rgba(|w, h, rgba| sample_rgba_luma(w, h, rgba, u0, v0, u1, v1))
        .flatten()
        .or_else(|| snapshot_luma_grid(frame).map(|grid| sample_grid_luma(&grid, u0, v0, u1, v1)));
    match luma {
        Some(l) => l < 0.50,
        None => fallback_dark,
    }
}

pub(crate) fn annotations_overlay(
    ann: &SkydiveAnnotations,
    frame: &Pixels,
    k: &Kit,
    width: f32,
    height: f32,
) -> El {
    let sx = width / ann.width.max(1) as f32;
    let sy = height / ann.height.max(1) as f32;
    let scale = sx.min(sy);
    let mut shape = Shape::new();
    let mut labels = Vec::new();
    for (idx, item) in ann.items.iter().enumerate() {
        match item {
            SkydiveAnnotation::Stroke {
                color,
                width: stroke_w,
                points,
            } => {
                if points.is_empty() {
                    continue;
                }
                let mut pts: Vec<[f32; 2]> = points
                    .iter()
                    .map(|p| [p.x as f32 * sx, p.y as f32 * sy])
                    .collect();
                if pts.len() == 1 {
                    let [x, y] = pts[0];
                    pts.push([x + 0.01, y]);
                }
                let stroke = (*stroke_w as f32 * scale * 0.82).clamp(1.5, 64.);
                let color = parse_hex_color(color).alpha(0.92);
                // A single stroke that crosses itself renders with stray filled areas.
                for pair in pts.windows(2) {
                    shape = shape.segment(pair[0], pair[1], stroke, LineCap::Round, color);
                }
            }
            SkydiveAnnotation::Label {
                color,
                size,
                x,
                y,
                text: label_text,
            } => {
                if label_text.trim().is_empty() {
                    continue;
                }
                let accent = parse_hex_color(color);
                let font_size = (*size as f32 * scale).clamp(11., 22.);
                let line_height = (font_size * 1.32).ceil();
                let pad_l = (font_size * 0.72).clamp(9., 16.);
                let pad_r = (font_size * 0.92).clamp(11., 20.);
                let pad_y = (font_size * 0.48).clamp(5., 10.);
                let dot_size = (font_size * 0.55).clamp(6., 9.);
                let dot_gap = (font_size * 0.58).clamp(6., 10.);
                let radius = (font_size * 0.80).clamp(9., 14.);
                let max_w = (width * 0.46).max(140.).min((width - 8.).max(1.));
                let max_text_w = (max_w - pad_l - pad_r - dot_size - dot_gap).max(24.);
                let raw_w = label_text.chars().count() as f32 * font_size * 0.56;
                let inner_w = raw_w.min(max_text_w).max(24.);
                let est_w = (inner_w + pad_l + pad_r + dot_size + dot_gap).min(max_w);
                let lines = (raw_w / inner_w).ceil().clamp(1., 6.);
                let est_h = lines * line_height + 2. * pad_y;
                let left = (*x as f32 * sx - pad_l).clamp(4., (width - est_w - 4.).max(4.));
                let top = (*y as f32 * sy).clamp(4., (height - est_h - 4.).max(4.));

                let inv_w = 1. / width.max(1.);
                let inv_h = 1. / height.max(1.);
                let dark_glass = backdrop_is_dark(
                    frame,
                    left * inv_w,
                    top * inv_h,
                    (left + est_w) * inv_w,
                    (top + est_h) * inv_h,
                    k.dark,
                );
                let (blur, bg, border_top, border_bottom, shadow, text_color, dot_ring) =
                    if dark_glass {
                        (
                            BackdropBlur::new(14.).saturate(1.9).brightness(0.82),
                            Color::srgba_u8(16, 20, 30, 133),
                            Color::WHITE.alpha(0.32),
                            Color::WHITE.alpha(0.12),
                            Color::BLACK.alpha(0.24),
                            Color::WHITE.alpha(0.96),
                            Color::WHITE.alpha(0.22),
                        )
                    } else {
                        (
                            BackdropBlur::new(14.).saturate(1.9).brightness(1.06),
                            Color::srgba_u8(255, 255, 255, 117),
                            Color::WHITE.alpha(0.82),
                            Color::srgba_u8(15, 23, 42, 41),
                            Color::srgba_u8(15, 23, 42, 36),
                            Color::srgba_u8(15, 23, 42, 240),
                            Color::srgba_u8(15, 23, 42, 31),
                        )
                    };
                let accent_lum = accent.luminance();
                let dot_color = if dark_glass && accent_lum < 0.04 {
                    Color::srgba_u8(226, 232, 240, 245)
                } else if !dark_glass && accent_lum > 0.85 {
                    Color::srgba_u8(100, 116, 139, 240)
                } else {
                    accent.alpha(0.98)
                };

                let mut font = k.ty.ui;
                font.size = font_size;
                font.weight = 500.;
                font.line_height = line_height;
                let dot = el().h(line_height).center_y().child(
                    el().size(dot_size, dot_size)
                        .radius(dot_size / 2.)
                        .fill(dot_color)
                        .border(1., dot_ring),
                );
                labels.push(
                    row()
                        .key(format!("dive-label-{idx}"))
                        .absolute(left, top)
                        .max_w(max_w)
                        .pl(pad_l)
                        .pr(pad_r)
                        .py(pad_y)
                        .gap(dot_gap)
                        .radius(radius)
                        .continuous_corners()
                        .backdrop_blur(blur)
                        .fill(bg)
                        .border_gradient(1., border_top, border_bottom)
                        .shadow(6., 20., shadow)
                        .child(dot)
                        .child(
                            text(label_text)
                                .font(font)
                                .color(text_color)
                                .max_w(max_text_w)
                                .wrap()
                                .max_lines(6),
                        ),
                );
            }
        }
    }
    let mut layer = el()
        .key("dive-annotations")
        .absolute(0., 0.)
        .size(width, height);
    if !shape.is_empty() {
        layer = layer.child(
            canvas(shape)
                .key("dive-strokes")
                .absolute(0., 0.)
                .size(width, height),
        );
    }
    for label in labels {
        layer = layer.child(label);
    }
    layer
}
