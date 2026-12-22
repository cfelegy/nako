use nako_client_ui_common::tags as chat;
use nako_client_backend_types::BackendCmd;
use nako_client_audio::dictation::format_elapsed;
use nako_client_ui_common::icons;
use nako_client_model::{PortalRequest, source_display_name};
use nako_client_state::{ATTACHMENT_THUMB_PT, ActivePopover, ActiveRoute, AppState, DictationPhase};
use nako_client_ui_common::preset_picker::{self, PresetPickerConfig, PresetPickerReset};
use nako_rune_ui::{TextArea, TextInput};
use rune::{
    Color, Cx, El, FileDialogOptions, Key, KeyEvent, Spring, SurfaceFit, TextEdit, TextStyle, Tx, col, el,
    icon, row,
    text,
};
use rune_kit::{
    IconButton, IconButtonVariant, Kit, Placement, Popover, PopupItem, PopupList,
};

const MENTION_ROWS: usize = 6;
const MENTION_DIVIDER_HEIGHT: f32 = 10.0;

#[derive(Clone)]
enum MentionKind {
    Chat { group: Option<String> },
    Group { color: String },
}

#[derive(Clone)]
enum ComposerPopupItem {
    Slash {
        name: String,
        description: String,
        replace_text: String,
    },
    Skill {
        name: String,
        description: String,
        token_start: usize,
        insert: String,
    },
    Mention {
        label: String,
        kind: MentionKind,
        token_start: usize,
        insert: String,
    },
}

fn active_popup_items(s: &AppState) -> Vec<ComposerPopupItem> {
    if !s.owner() || (s.route == ActiveRoute::Requests && s.requests.sending) {
        return Vec::new();
    }
    let raw = &s.composer.text;
    // A title can itself end in a slash command, skill or mention.
    if let Some((pill, _)) = s.composer.pills().last()
        && !raw[pill.end..].contains(char::is_whitespace)
    {
        return Vec::new();
    }
    let in_chat = matches!(s.route, ActiveRoute::Chat(_));

    // 1. Leading `/` slash commands (only in an open chat, no whitespace yet).
    if in_chat
        && let Some(prefix) = raw
            .strip_prefix('/')
            .filter(|rest| !rest.contains(char::is_whitespace))
    {
        let low = prefix.to_ascii_lowercase();
        let items: Vec<_> = s
            .commands
            .iter()
            .filter(|cmd| {
                !cmd.skill && (low.is_empty() || cmd.name.to_ascii_lowercase().contains(&low))
            })
            .take(7)
            .map(|cmd| ComposerPopupItem::Slash {
                name: format!("/{}", cmd.name),
                description: cmd.description.clone(),
                replace_text: format!("/{} ", cmd.name),
            })
            .collect();
        if !items.is_empty() {
            return items;
        }
    }

    // 2. Trailing `$skill` token anywhere in the composer.
    if let Some((start, token)) = last_token_starting_with(raw, '$') {
        let low = token.to_ascii_lowercase();
        let items: Vec<_> = s
            .commands
            .iter()
            .filter(|cmd| {
                cmd.skill && (low.is_empty() || cmd.name.to_ascii_lowercase().contains(&low))
            })
            .take(7)
            .map(|cmd| ComposerPopupItem::Skill {
                name: format!("${}", cmd.name),
                description: cmd.description.clone(),
                token_start: start,
                insert: format!("${} ", cmd.name),
            })
            .collect();
        if !items.is_empty() {
            return items;
        }
    }

    // 3. Trailing `@mention` token for chats & groups (`@session:<id>`, `@group:<id>`).
    if let Some((start, token)) = last_token_starting_with(raw, '@') {
        let query = token.to_lowercase();
        let chats = s.sessions.iter().filter(|row| {
            !row.is_notifications() && !matches!(&s.route, ActiveRoute::Chat(id) if id == &row.id)
        });
        let matches = |name: &str| query.is_empty() || name.to_lowercase().contains(&query);
        // Only fall back to IDs when there are no visible name matches.
        let by_id = !s.groups.iter().any(|g| matches(&g.name))
            && !chats.clone().any(|row| matches(&row.title));
        let groups: Vec<_> = s
            .groups
            .iter()
            .filter(|g| matches(if by_id { &g.id } else { &g.name }))
            .collect();
        // Reserve space for groups on bare @, but let a search scroll through every match.
        let chat_limit = if query.is_empty() {
            MENTION_ROWS - groups.len().min(MENTION_ROWS / 2)
        } else {
            s.sessions.len()
        };
        let mut items: Vec<_> = chats
            .filter(|row| matches(if by_id { &row.id } else { &row.title }))
            .take(chat_limit)
            .map(|row| ComposerPopupItem::Mention {
                label: row.title.clone(),
                kind: MentionKind::Chat {
                    group: row.group.as_ref().map(|g| g.name.clone()),
                },
                token_start: start,
                insert: format!("@session:{} ", row.id),
            })
            .collect();
        items.extend(groups.into_iter().map(|g| ComposerPopupItem::Mention {
            label: g.name.clone(),
            kind: MentionKind::Group { color: g.color.clone() },
            token_start: start,
            insert: format!("@group:{} ", g.id),
        }));
        return items;
    }

    Vec::new()
}

fn mention_option(id: String, label: &str, kind: &MentionKind, width: f32, k: &Kit) -> PopupItem {
    let name = match kind {
        MentionKind::Chat { group: Some(group) } => format!("Chat: {label}, {group}"),
        MentionKind::Chat { group: None } => format!("Chat: {label}"),
        MentionKind::Group { .. } => format!("Group: {label}"),
    };
    let option = PopupItem::new(id, name)
        .label_with(text(label).font(k.ty.ui_compact).color(k.c.text_base).truncate());
    match kind {
        MentionKind::Chat { group } => {
            let option = option.leading(icon(&icons::MESSAGE_SQUARE, 16.0).color(k.c.icon_muted));
            if let Some(name) = group {
                option.trailing(
                    text(name)
                        .font(k.ty.text_xsmall)
                        .color(k.c.text_muted)
                        .max_w(width * 0.32)
                        .truncate(),
                )
            } else {
                option
            }
        }
        MentionKind::Group { color } => option.leading(
            el().size(16.0, 16.0).center().child(
                el().size(10.0, 10.0)
                    .radius(3.0)
                    .fill(nako_rune_ui::theme::group_color(color)),
            ),
        ),
    }
}

fn last_token_starting_with(text: &str, sigil: char) -> Option<(usize, &str)> {
    let token = text.rsplit(char::is_whitespace).next()?;
    let rest = token.strip_prefix(sigil)?;
    Some((text.len() - token.len(), rest))
}

fn apply_popup_item(s: &mut AppState, item: &ComposerPopupItem) {
    match item {
        ComposerPopupItem::Slash { replace_text, .. } => {
            s.composer = TextEdit::new(replace_text.clone());
        }
        ComposerPopupItem::Skill {
            token_start,
            insert,
            ..
        }
        | ComposerPopupItem::Mention {
            token_start,
            insert,
            ..
        } => {
            s.composer.undo_group(|edit| {
                let range = *token_start..edit.text.len();
                if let ComposerPopupItem::Mention { label, .. } = item
                    && TextArea::<AppState>::supports_pills()
                    && !label.trim().is_empty()
                {
                    edit.replace_with_pill(range, insert.trim_end(), label.trim());
                    edit.insert(" ");
                } else {
                    edit.set_selection(range.start, range.end);
                    edit.insert(insert);
                }
            });
        }
    }
    s.composer.focused = true;
    s.composer_menu_idx = 0;
}

fn handle_composer_keys(s: &mut AppState, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    let items = active_popup_items(s);
    if items.is_empty() {
        return false;
    }
    match ev.key {
        Key::Down => {
            s.composer_menu_idx = (s.composer_menu_idx + 1) % items.len();
            true
        }
        Key::Up => {
            s.composer_menu_idx = if s.composer_menu_idx == 0 {
                items.len() - 1
            } else {
                s.composer_menu_idx - 1
            };
            true
        }
        Key::Tab | Key::Enter if !ev.mods.shift => {
            let idx = s.composer_menu_idx.min(items.len() - 1);
            let picked = items[idx].clone();
            apply_popup_item(s, &picked);
            true
        }
        Key::Escape => {
            s.composer_menu_idx = 0;
            false
        }
        _ => false,
    }
}

pub fn view(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>, render_mini: crate::RenderMini) -> El {
    let (vw, _) = cx.window_size();
    let phone = nako_rune_ui::is_phone(cx);
    let safe = cx.safe_area();
    let pad_x = if phone { 10.0 } else { 16.0 };
    let keyboard = cx.keyboard_inset();
    #[cfg(target_arch = "wasm32")]
    let keyboard = s.visible_bottom.map_or(keyboard, |bottom| cx.window_size().1 - bottom);
    let pad_b = 12.0 + safe[2].max(keyboard);

    let matching_current = match &s.route {
        ActiveRoute::Chat(id) => s.current.as_ref().filter(|cur| &cur.session == id),
        _ => None,
    };

    // 1. Read-only chats (Slack, Discord, Cron, etc.) show a read-only banner instead of a composer.
    if let Some(cur) = matching_current
        && cur.is_read_only()
    {
        nako_rune_ui::drawer::clear_excluded_rect();
        let raw_src = cur.source.as_deref().unwrap_or("external");
        let src = source_display_name(raw_src);
        let mut inner = row()
            .w_full()
            .max_w(780.0)
            .center()
            .gap(8.0)
            .px(16.0)
            .py(12.0)
            .radius(20.0)
            .fill(k.c.layer_01)
            .border(1.0, k.c.border_base);
        if let Some(mark) = icons::source_mark(s, raw_src, 14.0, k) {
            inner = inner.child(mark);
        }
        inner = inner.child(
            text(if cur.is_private_google_chat() {
                "Read-only private Google chat".to_owned()
            } else {
                format!("Read-only, from {src}")
            })
            .font(k.ty.text_small)
            .color(k.c.text_muted),
        );
        return col()
            .key("composer-readonly")
            .w_full()
            .items_center()
            .pl(pad_x + safe[3])
            .pr(pad_x + safe[1])
            .pt(12.0)
            .pb(pad_b)
            .child(inner);
    }

    // 2. A pending secret request takes over the composer.
    if let Some(cur) = matching_current
        && let Some(PortalRequest::Secret { id, params, .. }) = cur.requests.iter().find(|r| r.is_secret())
    {
        return secret_dock_view(s, id, params, k, pad_x, safe, pad_b);
    }

    let private = s.route == ActiveRoute::Requests;
    let sending = private && s.requests.sending;
    let mini_target = crate::group_dock::active_mini_thread(s);
    let running = if let Some((_, mt)) = mini_target {
        mt.status == nako_client_contracts::GroupStatus::Working || s.mini_threads.get(&mt.id).is_some_and(|c| c.running)
    } else {
        matching_current.is_some_and(|cur| cur.running)
    };
    let has_text = !s.composer.text.trim().is_empty() || !s.attachments.is_empty();
    let offline = !s.connected && !s.demo_mode;

    // Native rune-kit PopupList for `/` commands, `$` skills, or `@` mentions.
    let popup_items = active_popup_items(s);
    if !popup_items.is_empty() {
        let active_idx = s.composer_menu_idx.min(popup_items.len() - 1);
        let mentions = matches!(popup_items[0], ComposerPopupItem::Mention { .. });
        let popup_w = if mentions {
            vw - 2.0 * pad_x - safe[1] - safe[3]
        } else {
            vw - 24.0
        }
        .clamp(220.0, 420.0);
        let row_h = if phone { 42.0 } else { 36.0 };
        let mut rows = Vec::with_capacity(popup_items.len() + 1);
        let mut first_group = None;
        for (i, item) in popup_items.iter().enumerate() {
            let id = i.to_string();
            let option = match item {
                ComposerPopupItem::Slash { name, description, .. }
                | ComposerPopupItem::Skill { name, description, .. } => PopupItem::new(id, name)
                    .label_with(text(name).font(k.ty.mono).color(k.c.text_accent))
                    .description(description),
                ComposerPopupItem::Mention { label, kind, .. } => {
                    if matches!(kind, MentionKind::Group { .. }) {
                        first_group.get_or_insert(i);
                    }
                    mention_option(id, label, kind, popup_w, k).height(row_h)
                }
            };
            rows.push(option);
        }
        let mut max_height = if mentions { row_h * MENTION_ROWS as f32 } else { 240.0 };
        let divider = first_group.filter(|&i| i > 0);
        if let Some(i) = divider {
            rows.insert(i, PopupItem::divider("groups").height(MENTION_DIVIDER_HEIGHT));
            if i < MENTION_ROWS {
                max_height += MENTION_DIVIDER_HEIGHT;
            }
        }
        // PopupList counts the divider; the composer only indexes selectable options.
        let active_row = active_idx + usize::from(divider.is_some_and(|i| active_idx >= i));
        PopupList::<AppState>::new("composer-popup", "composer-pill")
            .open(true)
            .placement(Placement::TopStart)
            .gutter(6.0)
            .width(popup_w)
            .max_height(max_height)
            .items(rows)
            .active(Some(active_row))
            .non_blocking_dismiss(true)
            .on_active(move |s, row| {
                s.composer_menu_idx = row - usize::from(divider.is_some_and(|i| row > i));
            })
            .on_choose(move |s, id, _| {
                if let Ok(idx) = id.parse::<usize>()
                    && let Some(picked) = popup_items.get(idx)
                {
                    apply_popup_item(s, picked);
                }
            })
            .build(k, layer);
    }

    // Always-mounted keyed attachment slot above the input so the composer pill grows smoothly
    // upward while clipping the entering/exiting chips away from the text editor.
    let mut attach_slot = col()
        .key("composer-attachments")
        .w_full()
        .clip_soft(0.0);
    if s.attachments.is_empty() {
        attach_slot = attach_slot.h(0.0);
    } else {
        let mut strip = row()
            .key("composer-attachments-strip")
            .w_full()
            .scroll_x()
            .scroll_edge_fade(16.0)
            .gap(6.0)
            .px(10.0)
            .pt(6.0)
            .pb(2.0);
        for (idx, item) in s.attachments.iter().enumerate() {
            let remove = el()
                .role("button")
                .label(format!("Remove {}", item.name))
                .on_press(move |s: &mut AppState| s.remove_attachment(idx));
            let close = remove
                .absolute(ATTACHMENT_THUMB_PT - 26.0, 6.0)
                .size(20.0, 20.0)
                .radius(10.0)
                .center()
                .fill(Color::BLACK.alpha(0.6))
                .hover_fill(Color::BLACK.alpha(0.8))
                .child(icon(&icons::CLOSE, 10.0).color(Color::WHITE.alpha(0.92)));
            let tile = el()
                .key(format!("att-{}", item.key))
                .role("button")
                .label(format!("Preview {}", item.name))
                .focusable(true)
                .cursor(rune::Cursor::Pointer)
                .on_press(move |s: &mut AppState| s.preview_attachment(idx))
                .size(ATTACHMENT_THUMB_PT, ATTACHMENT_THUMB_PT)
                .radius(12.0)
                .clip_rounded(12.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.border_base);
            let chip = if let Some(img) = &item.preview {
                tile.pixels_fit(img.pixels(), SurfaceFit::Fill).child(close)
            } else {
                let body = match &item.snippet {
                    Some(snippet) => el()
                        .w_full()
                        .h(ATTACHMENT_THUMB_PT - 30.0)
                        .px(8.0)
                        .pt(8.0)
                        .clip_soft(0.0)
                        .child(
                        text(snippet)
                            .font(TextStyle {
                                size: 7.0,
                                line_height: 0.0,
                                ..k.ty.mono
                            })
                            .color(k.c.text_muted)
                            .wrap(),
                    ),
                    None => el()
                        .w_full()
                        .h(ATTACHMENT_THUMB_PT - 30.0)
                        .center()
                        .child(icon(attachment_icon(&item.name), 28.0).color(k.c.icon_faint)),
                };
                tile.child(
                    col()
                        .w_full().h_full()
                        .child(body)
                        .child(
                            row()
                                .w_full()
                                .h(30.0)
                                .center_y()
                                .gap(6.0)
                                .px(8.0)
                                .fill(k.c.layer_02)
                                .child(icon(attachment_icon(&item.name), 12.0).color(k.c.icon_muted))
                                .child(
                                    text(&item.name)
                                        .font(k.ty.small)
                                        .color(k.c.text_base)
                                        .truncate(),
                                ),
                        ),
                )
                .child(close)
            };
            strip = strip.child(chip);
        }
        attach_slot = attach_slot.child(strip);
    }

    let recording = s.dictation.phase == DictationPhase::Recording;
    let placeholder = if recording {
        "Listening…".to_owned()
    } else if s.dictation.phase == DictationPhase::Transcribing {
        "Transcribing…".to_owned()
    } else if offline {
        "Nako is offline...".to_owned()
    } else if private {
        "Tell nako what to do".to_owned()
    } else if let Some((_, mt)) = mini_target {
        format!("Message {}…", mt.title)
    } else if running {
        "Steer or queue a message".to_owned()
    } else if matches!(s.route, ActiveRoute::NewChat) {
        "what are we working on?".to_owned()
    } else {
        "Message".to_owned()
    };

    let style = chat::tag_style(chat::user_tag_bg(k), k.c.text_base).icon(&icons::CHAT_PILL);
    let mut swatches = std::collections::HashMap::new();
    for (_, token) in s.composer.pills() {
        if token.starts_with("@group:") {
            nako_client_links::for_each_mention(token, |_, _, id| {
                let color = s.groups.iter().find(|g| g.id == id).map_or("", |g| &g.color);
                swatches.insert(token.to_owned(), chat::group_swatch_pixels(color));
            });
        }
    }
    let label = if private { "Private instruction to Nako" } else { "Message composer" };
    let editor = editor(s.composer_input_key(), &s.composer, placeholder, label)
        .read_only(sending)
        .pills(style, move |id| swatches.get(id).cloned())
        .on_edit(|s: &mut AppState| &mut s.composer)
        .on_paste_files(|s: &mut AppState, files| {
            if s.can_paste_attachment() {
                s.add_attachment_handles(files);
            }
        })
        .on_input_paste(|s: &mut AppState, content, _| s.handle_clipboard_paste(content))
        .on_change(|s: &mut AppState, _| {
            s.resolve_mentions();
            s.composer_menu_idx = 0;
        })
        .on_key_preview(handle_composer_keys)
        .on_submit(|s: &mut AppState, tx| s.send_composer(tx))
        .build(k);

    let attach_btn = IconButton::new(&icons::PAPERCLIP)
        .variant(IconButtonVariant::Ghost)
        .label("Attach files")
        .disabled(sending)
        .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
            let target = s.composer_target();
            tx.pick_files(FileDialogOptions::default(), move |s: &mut AppState, res, _| {
                if target != s.composer_target() { return; }
                match res {
                    Ok(Some(handles)) => s.add_attachment_handles(&handles),
                    Ok(None) => {}
                    Err(err) => {
                        s.banner_error = Some(format!("Could not open file picker: {err}"));
                    }
                }
            });
        })
        .build(k);

    let model_btn = if s.needs_provider() {
        preset_picker::connect_provider(k)
    } else {
        model_trigger(s, k, vw, layer, running || sending)
    };

    let mut left_controls = row()
        .min_w(0.0)
        .shrink()
        .center_y()
        .gap(4.0)
        .children(s.can_attach().then_some(attach_btn))
        .child(model_btn)
        .children((s.owner() && !private && matches!(s.route, ActiveRoute::NewChat)).then(|| temporary_toggle(s, k, sending)));

    let mut right_btns = row().center_y().gap(6.0);
    if running {
        right_btns = right_btns.child(
            el().key("stop-btn")
                .role("button")
                .label("Stop turn")
                .focusable(true)
                .size(30.0, 30.0)
                .radius(15.0)
                .center()
                .fill(k.c.layer_02)
                .border(1.0, k.c.border_strong)
                .hover_fill(k.c.danger.bg)
                .on_press(|s: &mut AppState| s.stop_turn())
                .child(icon(&icons::STOP_SQUARE, 12.0).color(k.c.text_base)),
        );
    }

    let can_submit = recording || (s.dictation.phase == DictationPhase::Idle && has_text);
    let send_enabled = can_submit && !sending && !offline && !s.needs_model();
    let send_label = match (private, recording) {
        (true, true) => "Transcribe and send privately",
        (true, false) => "Send to Nako privately",
        (false, true) => "Transcribe and send",
        (false, false) => "Send message",
    };
    let send_btn = send_button(k, "send-btn", send_label, send_enabled, move |s, tx| {
        if send_enabled || offline {
            s.send_composer(tx);
        }
    });

    if s.dictation_enabled() {
        match s.dictation.phase {
            DictationPhase::Recording => {
                left_controls = recording_controls(s, k);
                let finish_btn = el()
                    .key("dictation-finish-btn")
                    .role("button")
                    .label("Transcribe to draft")
                    .focusable(true)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .fill(k.c.bg_accent)
                    .hover_fill(k.c.bg_accent.alpha(0.88))
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.finish_dictation(false, tx))
                    .child(icon(&icons::CHECK, 15.0).color(k.c.submit_icon));

                right_btns = right_btns.child(finish_btn).child(send_btn);
            }
            DictationPhase::Starting | DictationPhase::Transcribing => {
                let label = if s.dictation.phase == DictationPhase::Starting {
                    "Starting microphone"
                } else {
                    "Transcribing dictation"
                };
                let busy_btn = el()
                    .key("dictation-busy-btn")
                    .role("button")
                    .label(label)
                    .focusable(false)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .fill(k.c.layer_02)
                    .child(icon(&icons::LOADER, 15.0).color(k.c.icon_muted));
                right_btns = right_btns.child(busy_btn).child(send_btn);
            }
            DictationPhase::Idle => {
                let preparing = s.dictation_preparing();
                let mic_enabled = !offline && !preparing && !sending;
                let mic_btn = el()
                    .key("dictation-mic-btn")
                    .role("button")
                    .label(if preparing {
                        "Preparing dictation model"
                    } else {
                        "Dictate"
                    })
                    .focusable(mic_enabled)
                    .size(30.0, 30.0)
                    .radius(15.0)
                    .center()
                    .hover_fill(if mic_enabled {
                        k.c.hover
                    } else {
                        Color::TRANSPARENT
                    })
                    .on_press(move |s: &mut AppState| {
                        if mic_enabled {
                            s.start_dictation();
                        }
                    })
                    .child(
                        icon(
                            if preparing {
                                &icons::LOADER
                            } else {
                                &icons::MIC
                            },
                            15.0,
                        )
                        .color(if mic_enabled {
                            k.c.icon_muted
                        } else {
                            k.c.icon_faint
                        }),
                    );
                right_btns = right_btns.child(mic_btn).child(send_btn);
            }
        }
    } else {
        right_btns = right_btns.child(send_btn);
    }

    let group_top =
        crate::group_dock::top_section(s, cx.is_reduced_motion() || cx.system_reduced_motion(), k, render_mini);
    let pill = pill(
        k,
        "composer",
        editor,
        group_top,
        Some(attach_slot),
        Some(left_controls),
        right_btns,
    );
    if private {
        return pill.on_drop_file_handles(|s: &mut AppState, handles, _| s.add_attachment_handles(handles));
    }
    let set_composer_rect = nako_rune_ui::drawer::excluded_rect_writer();
    let pill = pill.on_layout_any(move |rect, tx| {
        set_composer_rect(rect);
        tx.live_only();
    });

    col()
        .key("composer-dock")
        .w_full()
        .items_center()
        .gap(6.0)
        .pl(pad_x + safe[3])
        .pr(pad_x + safe[1])
        .pt(12.0)
        .pb(pad_b)
        .child(pill)
}

fn temporary_toggle(s: &AppState, k: &Kit, disabled: bool) -> El {
    let on = s.new_chat_temporary;
    el().key("temporary-toggle")
        .role("button")
        .label(if on { "Temporary chat, on" } else { "Temporary chat, off" })
        .focusable(!disabled)
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .fill(if on { k.c.bg_accent } else { Color::TRANSPARENT })
        .hover_fill(if on { k.c.bg_accent } else { k.c.hover })
        .on_press(move |s: &mut AppState| {
            if !disabled {
                s.new_chat_temporary = !s.new_chat_temporary;
            }
        })
        .child(icon(&icons::TEMPORARY, 15.0).color(if on { k.c.submit_icon } else { k.c.icon_muted }))
}

fn recording_controls(s: &AppState, k: &Kit) -> El {
    let cancel = IconButton::new(&icons::CLOSE)
        .variant(IconButtonVariant::Ghost)
        .label("Cancel dictation")
        .on_press(|s: &mut AppState| s.cancel_dictation())
        .build(k);
    let level = s.dictation.level.clamp(0.0, 1.0);
    let motion = Spring::new(if s.dictation.level_falling { 0.30 } else { 0.10 }, 0.0);
    let mut wave = row().center_y().h(30.0).gap(2.0).min_w(0.0).shrink().clip_soft(0.0);
    for weight in [4., 9., 5., 16., 26., 12., 21., 7., 4., 5., 12., 19., 28., 16., 7., 14., 5., 4.] {
        let height = 2.0 + (level * weight).round();
        wave = wave.child(
            el().w(2.0)
                .animated_height(height, motion)
                .radius(1.0)
                .fill(k.c.text_muted),
        );
    }
    row()
        .min_w(0.0)
        .shrink()
        .center_y()
        .gap(8.0)
        .child(cancel)
        .child(el().size(7.0, 7.0).radius(4.0).fill(k.c.danger.fg))
        .child(
            text(format_elapsed(s.dictation.elapsed_secs))
                .font(k.ty.small_medium)
                .color(k.c.text_base),
        )
        .child(wave)
}

fn editor<'a>(
    key: impl Into<String>,
    draft: &'a TextEdit,
    placeholder: impl Into<String>,
    label: &str,
) -> TextArea<'a, AppState> {
    TextArea::new(key, draft)
        .width(None)
        .placeholder(placeholder)
        .label(label)
        .plain()
        .auto_grow(2, 8)
        .max_height(180.0)
        .scroll_bar(true)
}

fn send_button(
    k: &Kit,
    key: impl Into<String>,
    label: &'static str,
    send_enabled: bool,
    submit: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    el()
        .key(key.into())
        .role("button")
        .label(label)
        .focusable(send_enabled)
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .fill(if send_enabled {
            k.c.bg_accent
        } else {
            k.c.layer_02
        })
        .hover_fill(if send_enabled {
            k.c.bg_accent.alpha(0.88)
        } else {
            k.c.layer_02
        })
        .on_press(submit)
        .child(icon(&icons::ARROW_UP, 15.0).color(if send_enabled {
            k.c.submit_icon
        } else {
            k.c.icon_faint
        }))
}

fn pill(
    k: &Kit,
    key: &str,
    editor: El,
    group_top: Option<El>,
    attach_slot: Option<El>,
    left_controls: Option<El>,
    right_btns: El,
) -> El {
    let controls_row = row()
        .key(format!("{key}-controls"))
        .w_full()
        .center_y()
        .gap(6.0)
        .pl(4.0)
        .pr(1.0)
        .pt(4.0)
        .pb(1.0)
        .children(left_controls)
        .child(el().grow(1.0))
        .child(right_btns);

    col()
        .key(format!("{key}-pill"))
        .w_full()
        .max_w(780.0)
        .radius(22.0)
        .clip_rounded(22.0)
        .fill(k.c.layer_01)
        .border(1.0, k.c.border_strong)
        .children(group_top)
        .child(
            col()
                .key(format!("{key}-body"))
                .w_full()
                .padding(6.0)
                .children(attach_slot)
                .child(
                    el().key(format!("{key}-editor-wrap"))
                        .w_full()
                        .px(4.0)
                        .pb(2.0)
                        .child(editor),
                )
                .child(controls_row),
        )
}

fn secret_dock_view(
    s: &AppState,
    id: &str,
    params: &nako_client_contracts::SecretParams,
    k: &Kit,
    pad_x: f32,
    safe: [f32; 4],
    pad_b: f32,
) -> El {
    let name = params.name.as_str();
    let note = params.note.as_str();
    let replace = params.replace;
    let has_value = !s.secret_dock_input.text.is_empty();
    let req_id_decline = id.to_owned();
    let req_id_submit = id.to_owned();
    let req_id_btn = id.to_owned();

    let mut top = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .px(10.0)
        .pt(6.0)
        .child(icon(&icons::KEY_ROUND, 15.0).color(k.c.icon_accent))
        .child(text(name).font(k.ty.mono).color(k.c.text_base));
    if replace {
        top = top.child(text("new value").font(k.ty.small).color(k.c.text_muted));
    }
    if !note.is_empty() {
        top = top.child(
            text(note)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .grow(1.0)
                .truncate(),
        );
    } else {
        top = top.child(el().grow(1.0));
    }
    top = top.child(
        IconButton::new(&icons::CLOSE)
            .variant(IconButtonVariant::Ghost)
            .label("Not now")
            .on_press(move |s: &mut AppState| s.answer_secret(req_id_decline.clone(), None))
            .build(k),
    );

    let input = TextInput::new("secret-dock-input", &s.secret_dock_input)
        .width(None)
        .placeholder("Paste the secret")
        .label(format!("Secret value for {name}"))
        .secure()
        .revealed(s.secret_dock_revealed)
        .on_edit(|s: &mut AppState| &mut s.secret_dock_input)
        .on_submit(move |s: &mut AppState, _| {
            let val = s.secret_dock_input.text.clone();
            if !val.is_empty() {
                s.answer_secret(req_id_submit.clone(), Some(val));
            }
        })
        .build(k)
        .key("secret-dock-input");

    let eye = IconButton::new(if s.secret_dock_revealed {
        &icons::EYE_OFF
    } else {
        &icons::EYE
    })
    .variant(IconButtonVariant::Ghost)
    .label(if s.secret_dock_revealed {
        "Hide secret"
    } else {
        "Show secret"
    })
    .on_press(|s: &mut AppState| s.secret_dock_revealed = !s.secret_dock_revealed)
    .build(k);

    let save_btn = el()
        .key("secret-save-btn")
        .role("button")
        .label("Save secret")
        .focusable(has_value)
        .size(30.0, 30.0)
        .radius(15.0)
        .center()
        .fill(if has_value {
            k.c.bg_accent
        } else {
            k.c.layer_02
        })
        .on_press(move |s: &mut AppState| {
            let val = s.secret_dock_input.text.clone();
            if !val.is_empty() {
                s.answer_secret(req_id_btn.clone(), Some(val));
            }
        })
        .child(icon(&icons::ARROW_UP, 15.0).color(if has_value {
            k.c.submit_icon
        } else {
            k.c.icon_faint
        }));

    let bottom = row()
        .w_full()
        .center_y()
        .gap(6.0)
        .px(10.0)
        .pb(6.0)
        .child(el().grow(1.0).min_w(0.0).child(input))
        .child(eye)
        .child(save_btn);

    let set_composer_rect = nako_rune_ui::drawer::excluded_rect_writer();
    col()
        .key("secret-dock")
        .w_full()
        .items_center()
        .pl(pad_x + safe[3])
        .pr(pad_x + safe[1])
        .pt(12.0)
        .pb(pad_b)
        .child(
            col()
                .w_full()
                .max_w(780.0)
                .gap(8.0)
                .padding(6.0)
                .radius(22.0)
                .fill(k.c.layer_01)
                .border(1.0, k.c.bg_accent.alpha(0.5))
                .on_layout_any(move |rect, tx| {
                    set_composer_rect(rect);
                    tx.live_only();
                })
                .child(top)
                .child(bottom),
        )
}

/// The type icon for a non-image attachment tile.
fn attachment_icon(name: &str) -> &'static rune::Icon {
    let lower = name.to_ascii_lowercase();
    if [".csv", ".tsv", ".xlsx", ".xls"].iter().any(|ext| lower.ends_with(ext)) {
        &icons::TABLE_2
    } else if [".pptx", ".ppt", ".key"].iter().any(|ext| lower.ends_with(ext)) {
        &icons::PRESENTATION
    } else {
        &icons::FILE_TEXT
    }
}

fn model_trigger(s: &AppState, k: &Kit, vw: f32, layer: &mut Vec<El>, disabled: bool) -> El {
    let open = matches!(s.popover, ActivePopover::ModelPicker);
    let active_preset = s.active_preset();
    let label = active_preset
        .map(|p| p.name.clone())
        .unwrap_or_else(|| s.active_model_label());

    let mut trigger = row()
        .key("model-picker-trigger")
        .role("button")
        .label(if s.owner() {
            "Choose preset"
        } else {
            "Choose model or preset"
        })
        .focusable(!disabled)
        .center_y()
        .gap(6.0)
        .px(10.0)
        .py(5.0)
        .radius(999.0)
        .fill(if open && !disabled {
            k.c.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(if disabled {
            Color::TRANSPARENT
        } else {
            k.c.hover
        })
        .on_press(move |s: &mut AppState| {
            if !disabled {
                let next = !matches!(s.popover, ActivePopover::ModelPicker);
                s.close_popovers();
                if next {
                    s.popover = ActivePopover::ModelPicker;
                    if !s.demo_mode {
                        s.send_cmd(BackendCmd::RefreshModelPicks);
                    }
                }
            }
        })
        .min_w(0.0)
        .shrink();

    if let Some(glyph) = active_preset.and_then(|p| preset_picker::preset_icon_el(&p.icon, k)) {
        trigger = trigger.child(glyph);
    }

    trigger = trigger
        .child(
            text(label)
                .font(k.ty.text_xsmall_medium)
                .color(if disabled {
                    k.c.text_faint
                } else if open {
                    k.c.text_base
                } else {
                    k.c.text_muted
                })
                .shrink()
                .min_w(0.0)
                .truncate(),
        )
        .child(icon(&icons::CHEVRON_DOWN, 12.0).color(k.c.icon_faint));

    let pop_w = (vw - 24.0).clamp(240.0, 320.0);
    let choice = s.active_model_choice();
    let overridden = choice.as_ref().and_then(|m| m.overridden).unwrap_or(false);
    let pop = preset_picker::body(
        s,
        k,
        PresetPickerConfig {
            width: pop_w,
            input_key: "model-filter-input",
            row_key_prefix: "mp-preset-",
            filter: &s.model_filter,
            edit_filter: |s| &mut s.model_filter,
            active_preset_id: choice.as_ref().and_then(|m| m.preset_id.as_deref()),
            providers: choice.as_ref().and_then(|m| m.providers.as_deref()),
            reset: overridden.then(|| PresetPickerReset {
                key: "model-picker-reset",
                label: if s.owner() {
                    "Use default preset"
                } else {
                    "Use default model"
                },
                on_press: Box::new(|s: &mut AppState| s.reset_chat_model()),
            }),
            show_manage: true,
            on_pick: |s, preset| s.pick_preset(preset),
        },
    );

    Popover::new("model-picker")
        .trigger(trigger)
        .open(open)
        .placement(Placement::TopStart)
        .gutter(6.0)
        .width(pop_w)
        .padding(0.0)
        .surface_fill(k.c.surface_float)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(pop)
        .build(k, layer)
}
