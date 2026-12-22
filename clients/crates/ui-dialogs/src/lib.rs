#![forbid(unsafe_code)]

use nako_client_backend_types::{BackendCmd, Setting};
use nako_client_contracts::ProviderKind;
use nako_client_ui_common::icons;
use nako_client_model::{
    AppUpdateState, ModelPresetPick, ProviderInfo, SecretInfo, SnoozePresetKind, format_datetime,
    format_short_age, format_snooze_time, model_provider_key, note_title, snooze_presets,
    update_label,
};
use nako_client_state::{
    ActiveModal, ActivePopover, AccountSignin, AppState, ModelConfirmState, SearchRow, SearchSection, short_model_name,
};
use nako_rune_ui::theme::{danger_submit_kit, group_color};
use nako_rune_ui::modal::Modal;
use nako_client_ui_common::settings_ui::{form_error, inline_error};
use nako_client_ui_common::{is_phone, skeleton};
use nako_rune_ui::{TextArea, TextInput, dropdown};
use rune::{Color, Cx, El, Key, ScrollSpec, Span, SurfaceFit, TextEdit, col, el, icon, row, text};
use rune_kit::search::Fold;
use rune_kit::{
    Button, ButtonVariant, ComboboxOption, ComboboxState, ControlSize, CopyButton, IconButton,
    IconButtonVariant, Kit, Menu, MenuItem, Placement,
};

pub fn build_dialogs(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    match &s.modal {
        ActiveModal::None => {}
        ActiveModal::Access(_) => {}

        // 1. Chat search (Ctrl/Cmd+K): chats by title, archived ones too, then message matches.
        ActiveModal::Search => search_dialog(s, k, cx, layer),

        // 2. Rename chat dialog
        ActiveModal::RenameChat { .. } => {
            let body = TextInput::new("rename-dialog-input", &s.rename_input)
                .width(None)
                .placeholder("Chat title")
                .label("Chat title")
                .on_edit(|s: &mut AppState| &mut s.rename_input)
                .on_submit(|s: &mut AppState, _| s.commit_rename())
                .build(k);

            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new("Save")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.commit_rename())
                        .build(k),
                );

            Modal::new("rename-dialog", "Rename chat")
                .width(380.0)
                .child(body)
                .footer(footer)
                .build(k, cx, layer);
        }

        // 2b. Snooze chat dialog
        ActiveModal::SnoozeChat { session_id } => {
            let sid = session_id.clone();
            let mut presets_col = col().w_full().gap(2.0);
            for preset in snooze_presets() {
                let glyph = match preset.kind {
                    SnoozePresetKind::OneHour => &icons::CLOCK,
                    SnoozePresetKind::LaterToday => &icons::SUN,
                    SnoozePresetKind::TomorrowMorning => &icons::SUNRISE,
                    SnoozePresetKind::NextWeek => &icons::CALENDAR_DAYS,
                };
                let sid_pick = sid.clone();
                let until = preset.until;
                let when = format_snooze_time(until);
                presets_col = presets_col.child(
                    row()
                        .key(format!("snz-preset-{}", preset.label))
                        .role("button")
                        .label(preset.label)
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(10.0)
                        .px(10.0)
                        .py(9.0)
                        .radius(10.0)
                        .hover_fill(k.c.hover)
                        .on_press(move |s: &mut AppState| s.snooze_session(sid_pick.clone(), until))
                        .child(icon(glyph, 15.0).color(k.c.icon_muted))
                        .child(
                            text(preset.label)
                                .font(k.ty.ui)
                                .color(k.c.text_base)
                                .grow(1.0),
                        )
                        .child(text(when).font(k.ty.small).color(k.c.text_muted)),
                );
            }

            let custom_row = row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new("snooze-date-input", &s.snooze_date_input)
                            .width(None)
                            .placeholder("YYYY-MM-DD")
                            .label("Wake date")
                            .on_edit(|s: &mut AppState| &mut s.snooze_date_input)
                            .on_change(|s: &mut AppState, _| s.snooze_error = None)
                            .on_submit(|s: &mut AppState, _| s.commit_custom_snooze())
                            .build(k),
                    ),
                )
                .child(
                    el().w(96.0).child(
                        TextInput::new("snooze-time-input", &s.snooze_time_input)
                            .width(None)
                            .placeholder("09:00")
                            .label("Wake time")
                            .on_edit(|s: &mut AppState| &mut s.snooze_time_input)
                            .on_change(|s: &mut AppState, _| s.snooze_error = None)
                            .on_submit(|s: &mut AppState, _| s.commit_custom_snooze())
                            .build(k),
                    ),
                )
                .child(
                    Button::new("Snooze")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.commit_custom_snooze())
                        .build(k),
                );

            let mut custom = col()
                .w_full()
                .gap(8.0)
                .pt(10.0)
                .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
                .child(text("Pick a time").font(k.ty.small).color(k.c.text_muted))
                .child(custom_row);
            if let Some(ref err) = s.snooze_error {
                custom = custom.child(text(err).font(k.ty.small).color(k.c.danger.fg));
            }

            let body = col().w_full().gap(10.0).child(presets_col).child(custom);
            Modal::new("snooze-dialog", "Snooze chat")
                .width(392.0)
                .child(body)
                .build(k, cx, layer);
        }

        // 3. Assign / create group dialog
        ActiveModal::GroupPicker { session_id } => {
            let sid = session_id.clone();
            let current_gid = s
                .sessions
                .iter()
                .find(|r| r.id == sid)
                .and_then(|r| r.group.as_ref().map(|g| g.id.clone()));

            let mut list = col()
                .w_full()
                .max_h(220.0)
                .gap(4.0)
                .scroll(ScrollSpec::default());
            for grp in &s.groups {
                let selected = current_gid.as_deref() == Some(grp.id.as_str());
                let sid_pick = sid.clone();
                let grp_clone = grp.clone();
                let swatch = group_color(&grp.color);
                list = list.child(
                    row()
                        .key(format!("gp-{}", grp.id))
                        .role("button")
                        .label(&grp.name)
                        .focusable(true)
                        .w_full()
                        .center_y()
                        .gap(8.0)
                        .px(10.0)
                        .py(7.0)
                        .radius(7.0)
                        .fill(if selected {
                            k.c.pressed
                        } else {
                            Color::TRANSPARENT
                        })
                        .hover_fill(if selected { k.c.pressed } else { k.c.hover })
                        .on_press(move |s: &mut AppState| {
                            let gid = grp_clone.id.clone();
                            if let Some(row) = s.sessions.iter_mut().find(|r| r.id == sid_pick) {
                                row.group = Some(grp_clone.clone());
                            }
                            s.close_modal();
                            s.send_cmd(BackendCmd::SetSessionGroup {
                                session: sid_pick.clone(),
                                group: Some(gid),
                            });
                        })
                        .child(el().size(9.0, 9.0).radius(4.5).fill(swatch))
                        .child(
                            text(&grp.name)
                                .font(k.ty.ui)
                                .color(k.c.text_base)
                                .grow(1.0)
                                .truncate(),
                        )
                        .child(if selected {
                            icon(&icons::CHECK, 13.0).color(k.c.icon_base)
                        } else {
                            el().w(13.0)
                        }),
                );
            }

            let mut body = col().w_full().gap(10.0).child(list);

            if current_gid.is_some() {
                let sid_rem = sid.clone();
                body = body.child(
                    Button::new("Remove from group")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            if let Some(row) = s.sessions.iter_mut().find(|r| r.id == sid_rem) {
                                row.group = None;
                            }
                            s.close_modal();
                            s.send_cmd(BackendCmd::SetSessionGroup {
                                session: sid_rem.clone(),
                                group: None,
                            });
                        })
                        .build(k),
                );
            }

            let sid_create = sid.clone();
            let sid_create_btn = sid;
            body = body.child(
                row()
                    .w_full()
                    .center_y()
                    .gap(8.0)
                    .pt(6.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
                    .child(
                        el().grow(1.0).min_w(0.0).child(
                            TextInput::new("group-picker-input", &s.group_picker_input)
                                .width(None)
                                .placeholder("New group name...")
                                .label("New group name")
                                .on_edit(|s: &mut AppState| &mut s.group_picker_input)
                                .on_submit(move |s: &mut AppState, _| {
                                    let name = s.group_picker_input.text.trim().to_owned();
                                    if !name.is_empty() {
                                        s.close_modal();
                                        s.group_picker_input = TextEdit::default();
                                        s.send_cmd(BackendCmd::CreateGroup {
                                            name,
                                            assign_session: Some(sid_create.clone()),
                                        });
                                    }
                                })
                                .build(k),
                        ),
                    )
                    .child(
                        Button::new("Create")
                            .variant(ButtonVariant::Submit)
                            .control_size(ControlSize::Large)
                            .on_press(move |s: &mut AppState| {
                                let name = s.group_picker_input.text.trim().to_owned();
                                if !name.is_empty() {
                                    s.close_modal();
                                    s.group_picker_input = TextEdit::default();
                                    s.send_cmd(BackendCmd::CreateGroup {
                                        name,
                                        assign_session: Some(sid_create_btn.clone()),
                                    });
                                }
                            })
                            .build(k),
                    ),
            );

            Modal::new("group-picker-dialog", "Chat group")
                .width(380.0)
                .child(body)
                .build(k, cx, layer);
        }

        // 4. Group rename dialog
        ActiveModal::RenameGroup { .. } => {
            let body = TextInput::new("group-rename-input", &s.group_rename_input)
                .width(None)
                .placeholder("Group name")
                .label("Group name")
                .on_edit(|s: &mut AppState| &mut s.group_rename_input)
                .on_submit(|s: &mut AppState, _| s.commit_group_rename())
                .build(k);

            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new("Save")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.commit_group_rename())
                        .build(k),
                );

            Modal::new("group-rename-dialog", "Rename group")
                .width(360.0)
                .child(body)
                .footer(footer)
                .build(k, cx, layer);
        }

        // 5. Model switch confirmation dialog
        ActiveModal::ModelConfirm(ModelConfirmState { message, .. }) => {
            let body = text(message)
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap();
            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new("Switch model")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.confirm_model_switch())
                        .build(k),
                );
            Modal::new("model-confirm-dialog", "Switch model?")
                .width(420.0)
                .child(body)
                .footer(footer)
                .build(k, cx, layer);
        }

        ActiveModal::Machine(_) => {}
        // 5a. New desktop dialog
        ActiveModal::CreateDesktop => {
            let can_submit = !s.desktops.new_desktop_name.text.trim().is_empty();
            let mut field = col().w_full().gap(6.0).child(
                TextInput::new("desktop-create-input", &s.desktops.new_desktop_name)
                    .width(None)
                    .large()
                    .placeholder("e.g. billing")
                    .label("Desktop name")
                    .invalid(s.desktops.new_desktop_error.is_some())
                    .on_edit(|s: &mut AppState| &mut s.desktops.new_desktop_name)
                    .on_change(|s: &mut AppState, _| s.desktops.new_desktop_error = None)
                    .on_submit(|s: &mut AppState, _| s.submit_create_desktop())
                    .build(k),
            );
            if let Some(ref err) = s.desktops.new_desktop_error {
                field = field.child(text(err).font(k.ty.small).color(k.c.danger.fg).wrap());
            }
            let actions = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k)
                        .key("desktop-create-cancel"),
                )
                .child(
                    Button::new("Create")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .disabled(!can_submit)
                        .on_press(|s: &mut AppState| s.submit_create_desktop())
                        .build(k)
                        .key("desktop-create-submit"),
                );
            Modal::new("desktop-create-dialog", "New desktop")
                .width(380.0)
                .child(field)
                .footer(actions)
                .build(k, cx, layer);
        }

        // 5b. Desktop delete confirmation dialog
        ActiveModal::ConfirmPurgeDesktop { name } => {
            let actions = delete_actions("desktop-delete", AppState::confirm_purge_desktop, k, cx);
            Modal::new("desktop-delete-dialog", format!("Delete {name}?"))
                .description("Its Chrome profile goes with it.")
                .width(380.0)
                .footer(actions)
                .build(k, cx, layer);
        }

        ActiveModal::ConfirmDeleteChat { .. } => {
            let actions = delete_actions("chat-delete", AppState::confirm_delete_chat, k, cx);
            Modal::new("chat-delete-dialog", "Delete this chat?")
                .description("Its messages and files are gone for good.")
                .width(380.0)
                .footer(actions)
                .build(k, cx, layer);
        }

        // 6. Preset editor dialog
        ActiveModal::EditPreset(preset) => {
            let filter = s
                .settings
                .preset_model_filter
                .text
                .trim()
                .to_ascii_lowercase();
            let mut model_list = col()
                .w_full()
                .max_h(160.0)
                .gap(2.0)
                .scroll(ScrollSpec::default());
            if let Some(ref mc) = s.default_model {
                for prov in mc.providers.iter().flatten() {
                    for m in &prov.models {
                        if !filter.is_empty()
                            && !m.to_ascii_lowercase().contains(&filter)
                            && !prov.label.to_ascii_lowercase().contains(&filter)
                        {
                            continue;
                        }
                        let active = preset.pick.model == *m
                            && model_provider_key(&preset.pick.provider)
                                == model_provider_key(&prov.provider);
                        let p = prov.provider.clone();
                        let mn = m.clone();
                        let mut r = row()
                            .role("button")
                            .label(m)
                            .focusable(true)
                            .w_full()
                            .center_y()
                            .gap(6.0)
                            .px(8.0)
                            .py(5.0)
                            .radius(6.0)
                            .fill(if active {
                                k.c.pressed
                            } else {
                                Color::TRANSPARENT
                            })
                            .hover_fill(if active { k.c.pressed } else { k.c.hover })
                            .on_press(move |s: &mut AppState| {
                                if !active && let ActiveModal::EditPreset(ref mut ed) = s.modal {
                                    ed.pick.select_model(&p, &mn, s.default_model.as_ref());
                                }
                            });
                        if let Some(mark) = icons::provider_mark(s, &prov.provider, 13.0, k) {
                            r = r.child(mark);
                        }
                        r = r
                            .child(
                                text(short_model_name(m))
                                    .font(k.ty.text_small)
                                    .color(k.c.text_base)
                                    .grow(1.0)
                                    .truncate(),
                            )
                            .child(text(&prov.label).font(k.ty.small).color(k.c.text_faint))
                            .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base)));
                        model_list = model_list.child(r);
                    }
                }
            }

            let model = preset.pick.catalog_model(s.default_model.as_ref());
            let mut menus = Vec::new();
            let body = col()
                .w_full()
                .gap(10.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .child(
                            el().w(68.0).child(
                                TextInput::new("settings-preset-icon-input", &s.settings.preset_icon_input)
                                    .width(None)
                                    .placeholder("Icon")
                                    .label("Preset icon")
                                    .on_edit(|s: &mut AppState| &mut s.settings.preset_icon_input)
                                    .build(k),
                            ),
                        )
                        .child(
                            el().grow(1.0).min_w(0.0).child(
                                TextInput::new("settings-preset-name-input", &s.settings.preset_name_input)
                                    .width(None)
                                    .placeholder("Preset name")
                                    .label("Preset name")
                                    .on_edit(|s: &mut AppState| &mut s.settings.preset_name_input)
                                    .build(k),
                            ),
                        ),
                )
                .child(
                    TextInput::new("settings-preset-model-filter", &s.settings.preset_model_filter)
                        .width(None)
                        .placeholder("Filter models...")
                        .label("Filter preset models")
                        .on_edit(|s: &mut AppState| &mut s.settings.preset_model_filter)
                        .build(k),
                )
                .child(model_list)
                .children(model.filter(|m| !m.efforts.is_empty()).map(|m| {
                    preset_row(
                        k,
                        &mut menus,
                        "Effort",
                        &m.efforts,
                        &preset.pick.effort,
                        &s.settings.preset_effort,
                        |s| &mut s.settings.preset_effort,
                        |p| &mut p.effort,
                    )
                }))
                .children(model.filter(|m| m.speeds.len() > 1).map(|m| {
                    preset_row(
                        k,
                        &mut menus,
                        "Speed",
                        &m.speeds,
                        &preset.pick.speed,
                        &s.settings.preset_speed,
                        |s| &mut s.settings.preset_speed,
                        |p| &mut p.speed,
                    )
                }))
                .child(
                    TextArea::new("settings-preset-instructions-input", &s.settings.preset_instructions_input)
                        .width(None)
                        .placeholder("Optional extra instructions for this preset...")
                        .label("Preset instructions")
                        .auto_grow(2, 4)
                        .on_edit(|s: &mut AppState| &mut s.settings.preset_instructions_input)
                        .build(k),
                );

            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_preset_editor())
                        .build(k),
                )
                .child(
                    Button::new("Save preset")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .disabled(s.settings.saving)
                        .on_press(AppState::save_editing_preset)
                        .build(k),
                );

            let body = if s.settings.saving { body.inert() } else { body };
            Modal::new("preset-editor-dialog", "Model preset")
                .width(480.0)
                .child(body.children(form_error(s, k)))
                .footer(footer)
                .on_close(|s: &mut AppState| s.close_preset_editor())
                .build(k, cx, layer);
            layer.extend(menus);
        }

        ActiveModal::ManagePresets => {}

        // 7. Provider detail dialog
        ActiveModal::ProviderDetail { slug, replacing } => {
            if let Some(prov) = s
                .settings
                .providers
                .as_ref()
                .and_then(|list| list.iter().find(|p| p.slug == *slug))
            {
                build_provider_detail_dialog(s, prov, *replacing, k, cx, layer);
            }
        }

        ActiveModal::Confirmed { key, width, title, message, .. } => {
            Modal::new(*key, title)
                .width(*width)
                .child(
                    row().w_full().center_y().gap(8.0)
                        .child(icon(&icons::CHECK, 18.0).color(k.c.success.icon))
                        .child(text(*message).font(k.ty.ui_medium).color(k.c.text_base)),
                )
                .footer(row().w_full())
                .build(k, cx, layer);
        }
        ActiveModal::AccountSignin { slug, step } => account_signin_dialog(s, slug, step, k, cx, layer),

        // 8. Add provider picker dialog
        ActiveModal::AddProvider => {
            build_add_provider_dialog(s, k, cx, layer);
        }

        // 8b. Add or edit an OpenAI-compatible provider
        ActiveModal::CustomProvider { slug } => {
            build_custom_provider_dialog(s, slug.clone(), k, cx, layer);
        }

        // 9. Secret detail dialog
        ActiveModal::SecretDetail { name, replacing } => {
            if let Some(sec) = s
                .settings
                .secrets
                .as_ref()
                .and_then(|list| list.iter().find(|x| x.name == *name))
            {
                build_secret_detail_dialog(s, sec, *replacing, k, cx, layer);
            }
        }

        // 10. New secret dialog
        ActiveModal::NewSecret { .. } => {
            let saving = s.settings.saving;
            let body = col()
                .w_full()
                .gap(10.0)
                .child(
                    TextInput::new("settings-new-secret-name", &s.settings.new_secret_name)
                        .width(None)
                        .placeholder("SECRET_NAME")
                        .label("Secret name")
                        .read_only(saving)
                        .on_edit(|s: &mut AppState| &mut s.settings.new_secret_name)
                        .build(k),
                )
                .child(
                    TextInput::new("settings-new-secret-note", &s.settings.new_secret_note)
                        .width(None)
                        .placeholder("What it's for")
                        .label("Secret note")
                        .read_only(saving)
                        .on_edit(|s: &mut AppState| &mut s.settings.new_secret_note)
                        .build(k),
                )
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(
                            el().grow(1.0).min_w(0.0).child(
                                TextInput::new("settings-new-secret-value", &s.settings.new_secret_value)
                                    .width(None)
                                    .placeholder("Paste the value")
                                    .label("Secret value")
                                    .secure()
                                    .revealed(s.settings.new_secret_revealed)
                                    .read_only(saving)
                                    .on_edit(|s: &mut AppState| &mut s.settings.new_secret_value)
                                    .build(k),
                            ),
                        )
                        .child(
                            IconButton::new(if s.settings.new_secret_revealed {
                                &icons::EYE_OFF
                            } else {
                                &icons::EYE
                            })
                            .variant(IconButtonVariant::Ghost)
                            .label("Toggle visibility")
                            .on_press(|s: &mut AppState| {
                                s.settings.new_secret_revealed = !s.settings.new_secret_revealed;
                            })
                            .build(k),
                        ),
                );

            let footer = row()
                .w_full()
                .justify_end()
                .gap(8.0)
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .disabled(saving)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new(if saving { "Saving…" } else { "Save secret" })
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .disabled(saving)
                        .on_press(AppState::save_new_secret)
                        .build(k),
                );

            Modal::new("new-secret-dialog", "Add secret")
                .width(420.0)
                .child(body.children(form_error(s, k)))
                .footer(footer)
                .build(k, cx, layer);
        }

        ActiveModal::ModuleSettings { .. } => {}

        ActiveModal::ModuleSetup { label, prompt, copied, .. } => {
            let copy = CopyButton::new(prompt)
                .show_label(true)
                .control_size(ControlSize::Large)
                .copied(*copied)
                .on_copy(|s: &mut AppState, _| {
                    if let ActiveModal::ModuleSetup { copied, .. } = &mut s.modal {
                        *copied = true;
                    }
                })
                .build(k)
                .key("module-setup-copy");
            let ask = Button::new("Ask")
                .icon(&icons::MESSAGE_SQUARE)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Large)
                .help("Send this prompt in a new chat")
                .disabled(!s.connected && !s.demo_mode)
                .on_press(AppState::ask_for_setup)
                .build(k)
                .key("module-setup-ask");
            Modal::new("module-setup", label)
                .back_button()
                .width(520.0)
                .child(text(prompt).font(k.ty.ui).color(k.c.text_base).w_full().wrap())
                .footer(row().w_full().justify_end().gap(8.0).child(copy).child(ask))
                .build(k, cx, layer);
        }

        // 11. Background process log viewer dialog
        ActiveModal::ProcessLog { pid, output } => {
            let body = col()
                .w_full()
                .max_h(380.0)
                .padding(10.0)
                .radius(8.0)
                .fill(k.c.layer_02)
                .scroll(ScrollSpec::default())
                .child(
                    text(if output.is_empty() {
                        "(no output yet)"
                    } else {
                        output.as_str()
                    })
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .wrap()
                    .selectable(true),
                );

            let footer = row().w_full().justify_end().child(
                Button::new("Close")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Large)
                    .on_press(|s: &mut AppState| s.close_modal())
                    .build(k),
            );

            Modal::new("process-log-dialog", format!("Process {pid}"))
                .width(640.0)
                .child(body)
                .footer(footer)
                .build(k, cx, layer);
        }

        ActiveModal::ChatFiles | ActiveModal::DesktopViewer | ActiveModal::Video | ActiveModal::Attachment(_) | ActiveModal::Lightbox { .. } => {}

        ActiveModal::UpdateReady => {
            let mut labels: Vec<(&'static str, String)> = Vec::new();
            let mut changes: Vec<&str> = Vec::new();
            if s.server_update_ready()
                && let Some(ref rel) = s.server_release
                && let Some(ref latest) = rel.latest
            {
                labels.push(("Nako", update_label(latest)));
                if let Some(ref list) = rel.changes {
                    changes.extend(list.iter().map(String::as_str));
                }
            }
            if let AppUpdateState::Ready {
                ref version,
                ref notes,
                ..
            } = s.app_update
            {
                labels.push(("App", update_label(version)));
                if let Some(note) = notes
                    && !note.trim().is_empty()
                    && !changes.contains(&note_title(note))
                {
                    changes.push(note.trim());
                }
            }

            if !labels.is_empty() {
                let title = if labels.len() > 1 {
                    "Updates ready"
                } else {
                    "Update ready"
                };

                let mut body = col().w_full().gap(10.0);

                if !changes.is_empty() {
                    let mut list = col().w_full().gap(4.0);
                    for change in &changes {
                        list = list.child(
                            text(format!("• {change}"))
                                .font(k.ty.small)
                                .color(k.c.text_muted)
                                .wrap(),
                        );
                    }
                    body = body.child(list.max_h(224.0).scroll(ScrollSpec::default()));
                }

                if let Some(err) = s.server_release_error_text() {
                    body = body.child(
                        text(format!("Last try: {err}"))
                            .font(k.ty.small)
                            .color(k.c.danger.fg)
                            .wrap(),
                    );
                }

                let footer = row()
                    .w_full()
                    .gap(8.0)
                    .child(el().grow(1.0))
                    .child(
                        Button::new("Cancel")
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Large)
                            .on_press(|s: &mut AppState| s.close_modal())
                            .build(k),
                    )
                    .child(
                        Button::new("Update")
                            .variant(ButtonVariant::Submit)
                            .control_size(ControlSize::Large)
                            .on_press(|s: &mut AppState| s.install_pending_updates())
                            .build(k),
                    );
                Modal::new("app-update-dialog", title)
                    .description(if labels.len() > 1 {
                        labels
                            .iter()
                            .map(|(name, label)| format!("{name} {label}"))
                            .collect::<Vec<_>>()
                            .join(" · ")
                    } else if cfg!(target_os = "android") {
                        format!("{} {}", labels[0].0, labels[0].1)
                    } else {
                        labels[0].1.clone()
                    })
                    .width(420.0)
                    .child(body)
                    .footer(footer)
                    .build(k, cx, layer);
            }
        }
    }
}

fn preset_row(
    k: &Kit,
    menus: &mut Vec<El>,
    label: &str,
    options: &[String],
    selected: &str,
    state: &ComboboxState,
    access: fn(&mut AppState) -> &mut ComboboxState,
    field: fn(&mut ModelPresetPick) -> &mut String,
) -> El {
    let choices: Vec<_> = std::iter::once(ComboboxOption::new("", "default"))
        .chain(options.iter().map(|v| ComboboxOption::new(v, v)))
        .collect();
    let select = dropdown(k, &format!("preset-{label}"), label, Some(selected), state, &choices, access)
        .configure(|menu| {
            menu.menu_width(200.0).on_choose(move |s, value, _| {
                if let ActiveModal::EditPreset(ed) = &mut s.modal {
                    value.clone_into(field(&mut ed.pick));
                }
            })
        })
        .build(k, menus);
    row()
        .w_full()
        .center_y()
        .justify_between()
        .child(text(label).font(k.ty.small_medium).color(k.c.text_muted))
        .child(select)
}

fn account_signin_dialog(
    s: &AppState,
    slug: &str,
    step: &AccountSignin,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let mut body = col().w_full().gap(12.0);
    let mut footer = row().w_full().center_y().justify_end().gap(8.0);
    let google = slug == "antigravity";
    let message = match step {
        AccountSignin::Starting(_) => "Getting your sign-in link…",
        AccountSignin::Finishing(_) => "Checking your sign-in…",
        AccountSignin::Failed(error) => {
            let slug = slug.to_owned();
            footer = footer.child(
                Button::new("Try again")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Large)
                    .on_press(move |s: &mut AppState| s.start_account_signin(slug.clone()))
                    .build(k).key("signin-retry"),
            );
            error.as_str()
        }
        AccountSignin::Device { code, .. } => {
            body = body.child(
                row().key("signin-device-code").center_y().gap(8.0)
                    .child(text(code).font(k.ty.ui_medium).color(k.c.text_base))
                    .child(CopyButton::new(code.clone()).label("Copy code").build(k)),
            );
            footer = footer.child(
                Button::new("Open sign-in page")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Large)
                    .leading(icon(&icons::EXTERNAL, 13.0).color(k.c.submit_icon))
                    .on_press(AppState::open_account_link)
                    .build(k).key("signin-open"),
            );
            "Enter this code on the sign-in page. We’ll check for approval automatically."
        }
        AccountSignin::Paste { opened, .. } => {
            let label = match (google, opened) {
                (true, true) => "Reopen Google",
                (true, false) => "Sign in with Google",
                (false, true) => "Reopen page",
                (false, false) => "Open sign-in page",
            };
            footer = footer.child(
                Button::new(label)
                    .variant(if *opened { ButtonVariant::Ghost } else { ButtonVariant::Submit })
                    .control_size(ControlSize::Large)
                    .leading(icon(&icons::EXTERNAL, 13.0).color(if *opened { k.c.icon_base } else { k.c.submit_icon }))
                    .on_press(AppState::open_account_link)
                    .build(k).key("signin-open"),
            );
            if *opened {
                footer = footer.child(
                    Button::new("Finish sign-in")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .disabled(s.settings.signin_code.text.trim().is_empty())
                        .on_press(|s: &mut AppState| s.finish_account_signin())
                        .build(k).key("signin-finish"),
                );
                if google {
                    "Paste the code from Google or the full callback URL."
                } else {
                    "Paste the authorization code from the sign-in page."
                }
            } else if google {
                "Sign in with Google, then come back here with the code."
            } else {
                "Sign in, then come back here with the authorization code."
            }
        }
    };
    body = body.child(if matches!(step, AccountSignin::Failed(_)) {
        inline_error(message, k)
    } else {
        text(message).font(k.ty.text_small).color(k.c.text_muted).wrap()
    });
    if matches!(step, AccountSignin::Paste { opened: true, .. }) {
        body = body.child(
            TextInput::new("signin-code", &s.settings.signin_code)
                .width(None)
                .placeholder(if google { "Code or callback URL" } else { "Authorization code" })
                .label(if google { "Google authorization code or callback URL" } else { "Authorization code" })
                .secure()
                .on_edit(|s: &mut AppState| &mut s.settings.signin_code)
                .on_submit(|s: &mut AppState, _| s.finish_account_signin())
                .build(k),
        );
    }
    Modal::new("account-signin", s.signin_title(slug))
        .width(440.0)
        .child(body)
        .footer(footer)
        .build(k, cx, layer);
}

fn build_provider_detail_dialog(
    s: &AppState,
    prov: &ProviderInfo,
    replacing: bool,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let mut body = col().w_full().gap(12.0);
    let mut footer_row = row().w_full().center_y().gap(8.0);

    // Header badge with real ProviderMark
    let mut hdr = row().center_y().gap(10.0);
    if let Some(mark) = icons::provider_mark(s, &prov.slug, 20.0, k) {
        hdr = hdr.child(mark);
    }
    hdr = hdr.child(
        text(prov.description.as_deref().unwrap_or(""))
            .font(k.ty.text_small)
            .color(k.c.text_muted)
            .wrap(),
    );
    if s.owner() || prov.description.is_some() {
        body = body.child(hdr);
    }

    if prov.accounts.is_some() || prov.kind == ProviderKind::Signin || prov.login.is_some() {
        let accounts = prov.accounts.as_deref().unwrap_or_default();
        let mut alist = col().w_full().gap(4.0);
        if accounts.is_empty() {
            alist = alist.child(
                text("No accounts yet.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            );
        } else {
            for acct in accounts {
                let slug_a = prov.slug.clone();
                let aid = acct.id.clone();
                let title = if acct.email.is_empty() {
                    acct.label.as_str()
                } else {
                    acct.email.as_str()
                };
                let mut detail_parts = Vec::new();
                if !acct.email.is_empty() && acct.label != acct.email && !acct.label.is_empty() {
                    detail_parts.push(acct.label.as_str());
                }
                if !acct.plan.is_empty() {
                    detail_parts.push(acct.plan.as_str());
                }
                detail_parts.push(if acct.signed_in {
                    "signed in"
                } else {
                    "signed out"
                });

                let mut arow = row()
                    .w_full()
                    .center_y()
                    .gap(10.0)
                    .py(6.0)
                    .child(
                        el().size(8.0, 8.0)
                            .radius(4.0)
                            .fill(if acct.signed_in {
                                k.c.bg_accent
                            } else {
                                Color::TRANSPARENT
                            })
                            .border(
                                if acct.signed_in { 0.0 } else { 1.5 },
                                k.c.icon_muted,
                            ),
                    )
                    .child(
                        col()
                            .grow(1.0)
                            .min_w(0.0)
                            .gap(1.0)
                            .child(text(title).font(k.ty.ui).color(k.c.text_base).truncate())
                            .child(
                                text(detail_parts.join(" · "))
                                    .font(k.ty.small)
                                    .color(k.c.text_muted)
                                    .truncate(),
                            ),
                    );
                if acct.removable.unwrap_or(true) {
                    arow = arow.child(
                        IconButton::new(&icons::TRASH)
                            .variant(IconButtonVariant::Ghost)
                            .label(format!("Remove {title}"))
                            .on_press(move |s: &mut AppState| {
                                s.send_cmd(BackendCmd::RemoveProviderAccount {
                                    slug: slug_a.clone(),
                                    account: aid.clone(),
                                });
                            })
                            .build(k),
                    );
                }
                alist = alist.child(arow);
            }
        }
        body = body.child(alist);

        let slug = prov.slug.clone();
        footer_row = footer_row.justify_end().child(
            Button::new(if s.owner() { "Add an account" } else { "Add or refresh account" })
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Large)
                .on_press(move |s: &mut AppState| s.start_account_signin(slug.clone()))
                .build(k),
        );
    } else if prov.kind == ProviderKind::Key {
        let slug_rem = prov.slug.clone();
        let slug_rep = prov.slug.clone();

        if !prov.connected || replacing {
            body = body
                .child(
                    text("Paste your API key.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted)
                        .wrap(),
                )
                .child(
                    row()
                        .w_full()
                        .center_y()
                        .gap(6.0)
                        .child(
                            el().grow(1.0).min_w(0.0).child(
                                TextInput::new("settings-provider-key-input", &s.settings.provider_key_input)
                                    .width(None)
                                    .placeholder(format!(
                                        "Paste {}",
                                        prov.env_var.as_deref().unwrap_or("API key")
                                    ))
                                    .label(format!("API key for {}", prov.label))
                                    .secure()
                                    .revealed(s.settings.provider_key_revealed)
                                    .on_edit(|s: &mut AppState| &mut s.settings.provider_key_input)
                                    .read_only(s.settings.saving)
                                    .on_submit(AppState::save_provider_key)
                                    .build(k),
                            ),
                        )
                        .child(
                            IconButton::new(if s.settings.provider_key_revealed {
                                &icons::EYE_OFF
                            } else {
                                &icons::EYE
                            })
                            .variant(IconButtonVariant::Ghost)
                            .label("Toggle visibility")
                            .on_press(|s: &mut AppState| {
                                s.settings.provider_key_revealed =
                                    !s.settings.provider_key_revealed;
                            })
                            .build(k),
                        ),
                );
            if let Some(signup) = prov.signup_url.clone().filter(|url| !url.is_empty()) {
                body = body.child(
                    row().child(
                        Button::new(format!(
                            "Get one at {}",
                            signup.trim_start_matches("https://").trim_end_matches('/')
                        ))
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                            let _ = tx.open_url(&signup);
                        })
                        .build(k),
                    ),
                );
            }
            footer_row = footer_row
                .justify_end()
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(|s: &mut AppState| s.close_modal())
                        .build(k),
                )
                .child(
                    Button::new("Save key")
                        .variant(ButtonVariant::Submit)
                        .control_size(ControlSize::Large)
                        .disabled(s.settings.saving || s.settings.provider_key_input.text.trim().is_empty())
                        .on_press(AppState::save_provider_key)
                        .build(k),
                );
        } else {
            body = body.child(
                text("An API key is saved.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted)
                    .wrap(),
            );
            footer_row = footer_row
                .child(
                    Button::new("Remove")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Large)
                        .on_press(move |s: &mut AppState| {
                            s.close_modal();
                            s.send_cmd(BackendCmd::RemoveProviderKey {
                                slug: slug_rem.clone(),
                            });
                        })
                        .build(k),
                )
                .child(el().grow(1.0))
                .child(
                    Button::new("Replace key")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Large)
                        .on_press(move |s: &mut AppState| {
                            s.settings.provider_key_input = TextEdit::default();
                            s.modal = ActiveModal::ProviderDetail {
                                slug: slug_rep.clone(),
                                replacing: true,
                            };
                        })
                        .build(k),
                );
        }
    } else {
        let command = prov.command.as_deref().filter(|cmd| !cmd.is_empty());
        let message = command.map_or_else(|| "Sign-in is unavailable for this provider.".to_owned(),
            |cmd| format!("Run {cmd} on the host to sign in."));
        body = body.child(text(message).font(k.ty.text_small).color(k.c.text_muted).wrap());
    }

    Modal::new("provider-detail-dialog", &prov.label)
        .width(440.0)
        .child(body.children(form_error(s, k)))
        .footer(footer_row)
        .build(k, cx, layer);
}

fn build_add_provider_dialog(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let q = s
        .settings
        .add_provider_filter
        .text
        .trim()
        .to_ascii_lowercase();
    let mut list = col()
        .w_full()
        .max_h(if s.owner() { 320.0 } else { 360.0 })
        .gap(2.0)
        .scroll(ScrollSpec::default());

    if let Some(ref providers) = s.settings.providers {
        let matching: Vec<_> = providers
            .iter()
            .filter(|p| p.kind != ProviderKind::Custom)
            .filter(|p| {
                q.is_empty()
                    || p.label.to_ascii_lowercase().contains(&q)
                    || p.slug.to_ascii_lowercase().contains(&q)
                    || p.description
                        .as_ref()
                        .is_some_and(|d| d.to_ascii_lowercase().contains(&q))
            })
            .collect();

        for prov in matching {
            let slug = prov.slug.clone();
            let sign_in = !s.owner()
                && prov.kind == ProviderKind::Signin
                && prov.accounts.as_ref().is_none_or(Vec::is_empty);
            let mut item = row()
                .key(format!("add-prov-{}", prov.slug))
                .role("button")
                .label(&prov.label)
                .focusable(true)
                .w_full()
                .center_y()
                .gap(10.0)
                .px(8.0)
                .py(8.0)
                .radius(6.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| {
                    if sign_in {
                        s.start_account_signin(slug.clone());
                    } else {
                        s.open_provider_detail(slug.clone());
                    }
                });
            if let Some(mark) = icons::provider_mark(s, &prov.slug, 18.0, k) {
                item = item.child(mark);
            } else if !s.owner() {
                item = item.child(icon(&icons::PLUG, 18.0).color(k.c.icon_muted));
            }
            item = item.child(
                text(&prov.label)
                    .font(k.ty.ui)
                    .color(k.c.text_base)
                    .grow(1.0)
                    .truncate(),
            );
            if prov.connected {
                item = item.child(icon(&icons::CHECK, 15.0).color(k.c.icon_accent));
            }
            item = item.child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_muted));
            list = list.child(item);
        }
    }

    if "openai-compatible".contains(&q)
        || "openai compatible".contains(&q)
        || (!s.owner() && "custom".contains(&q))
    {
        list = list.child(el().w_full().h(1.0).my(4.0).fill(k.c.border_base)).child(
            row()
                .key("add-prov-openai-compatible")
                .role("button")
                .label("OpenAI-compatible")
                .focusable(true)
                .w_full()
                .center_y()
                .gap(10.0)
                .px(8.0)
                .py(8.0)
                .radius(6.0)
                .hover_fill(k.c.hover)
                .on_press(|s: &mut AppState| s.open_custom_provider(None))
                .child(icon(&icons::PLUG, 18.0).color(k.c.icon_base))
                .child(
                    text("OpenAI-compatible")
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_muted)),
        );
    }

    let body = col()
        .w_full()
        .gap(10.0)
        .child(
            TextInput::new("settings-add-provider-filter", &s.settings.add_provider_filter)
                .width(None)
                .placeholder("Search providers")
                .label("Search providers")
                .on_edit(|s: &mut AppState| &mut s.settings.add_provider_filter)
                .build(k),
        )
        .child(list);

    Modal::new("add-provider-dialog", "Add a provider")
        .width(440.0)
        .child(body)
        .build(k, cx, layer);
}

fn field_label(label: &str, optional: bool, k: &Kit) -> El {
    let mut r = row()
        .gap(4.0)
        .child(text(label).font(k.ty.small_medium).color(k.c.text_base));
    if optional {
        r = r.child(text("(optional)").font(k.ty.small).color(k.c.text_muted));
    }
    r
}

fn build_custom_provider_dialog(
    s: &AppState,
    slug: Option<String>,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let st = &s.settings;
    let saved = slug.as_ref().and_then(|slug| {
        st.providers
            .as_ref()
            .and_then(|list| list.iter().find(|p| &p.slug == slug))
    });
    let has_saved_key = saved.is_some_and(|p| p.has_key == Some(true)) && !st.custom_key_cleared;

    let icon_tile = el()
        .key("custom-provider-icon")
        .role("button")
        .label("Choose icon")
        .focusable(true)
        .size(40.0, 40.0)
        .radius(8.0)
        .center()
        .border(1.0, k.c.border_base)
        .hover_fill(k.c.hover)
        .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.pick_custom_provider_icon(tx))
        .child(match st.custom_icon_image {
            Some(ref img) if !st.custom_icon.is_empty() => {
                el().size(24.0, 24.0).pixels_fit(img.pixels(), SurfaceFit::Fit)
            }
            _ => icon(&icons::PLUS, 16.0).color(k.c.icon_muted),
        });

    let mut name_row = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(icon_tile)
        .child(
            el().grow(1.0).min_w(0.0).child(
                TextInput::new("custom-provider-name", &st.custom_name)
                    .width(None)
                    .large()
                    .placeholder("Provider name")
                    .label("Provider name")
                    .on_edit(|s: &mut AppState| &mut s.settings.custom_name)
                    .build(k),
            ),
        );
    if !st.custom_icon.is_empty() {
        name_row = name_row.child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Remove icon")
                .on_press(|s: &mut AppState| {
                    s.settings.custom_icon.clear();
                    s.settings.custom_icon_image = None;
                })
                .build(k),
        );
    }

    let mut key_row = row().w_full().center_y().gap(6.0).child(
        el().grow(1.0).min_w(0.0).child(
            TextInput::new("custom-provider-key", &st.custom_key)
                .width(None)
                .large()
                .placeholder(if has_saved_key {
                    "Saved. Paste a new key to replace it."
                } else {
                    "Paste the API key"
                })
                .label("API key")
                .secure()
                .revealed(st.custom_key_revealed)
                .on_edit(|s: &mut AppState| &mut s.settings.custom_key)
                .build(k),
        ),
    );
    key_row = key_row.child(
        IconButton::new(if st.custom_key_revealed {
            &icons::EYE_OFF
        } else {
            &icons::EYE
        })
        .variant(IconButtonVariant::Ghost)
        .label("Toggle visibility")
        .on_press(|s: &mut AppState| {
            s.settings.custom_key_revealed = !s.settings.custom_key_revealed;
        })
        .build(k),
    );
    if has_saved_key {
        key_row = key_row.child(
            Button::new("Clear")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.settings.custom_key_cleared = true;
                    s.settings.custom_key = TextEdit::default();
                })
                .build(k)
                .key("custom-provider-key-clear"),
        );
    }

    let mut models = col().w_full().gap(6.0);
    for (i, m) in st.custom_models.iter().enumerate() {
        models = models.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new(format!("custom-provider-model-{i}"), m)
                            .width(None)
                            .large()
                            .placeholder("model-id")
                            .label("Model ID")
                            .on_edit(move |s: &mut AppState| &mut s.settings.custom_models[i])
                            .build(k),
                    ),
                )
                .child(
                    IconButton::new(&icons::CLOSE)
                        .variant(IconButtonVariant::Ghost)
                        .label("Remove model")
                        .on_press(move |s: &mut AppState| {
                            if i < s.settings.custom_models.len() {
                                s.settings.custom_models.remove(i);
                            }
                        })
                        .build(k),
                ),
        );
    }
    models = models.child(
        row().child(
            Button::new("Add model")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .leading(icon(&icons::PLUS, 13.0).color(k.c.icon_base))
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                    s.settings.custom_models.push(TextEdit::default());
                    let i = s.settings.custom_models.len() - 1;
                    tx.focus_when_shown(&format!("custom-provider-model-{i}"), false);
                })
                .build(k)
                .key("custom-provider-add-model"),
        ),
    );

    let mut body = col()
        .w_full()
        .gap(14.0)
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(field_label("Provider name", false, k))
                .child(name_row),
        )
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(field_label("Base URL", false, k))
                .child(
                    TextInput::new("custom-provider-url", &st.custom_url)
                        .width(None)
                        .large()
                        .placeholder("https://api.example.com/v1")
                        .label("Base URL")
                        .on_edit(|s: &mut AppState| &mut s.settings.custom_url)
                        .build(k),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(field_label("API key", true, k))
                .child(key_row),
        )
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(field_label("Model IDs", true, k))
                .child(models),
        );
    if let Some(ref err) = st.custom_error {
        body = body.child(inline_error(err, k));
    }

    let mut footer = row().w_full().center_y().gap(8.0);
    if let Some(ref slug) = slug {
        let slug_rm = slug.clone();
        footer = footer
            .child(
                Button::new("Remove")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Large)
                    .on_press(move |s: &mut AppState| {
                        s.close_modal();
                        s.send_cmd(BackendCmd::RemoveProviderKey {
                            slug: slug_rm.clone(),
                        });
                    })
                    .build(k)
                    .key("custom-provider-remove"),
            )
            .child(el().grow(1.0));
    } else {
        footer = footer.justify_end();
    }
    let save_label = if st.custom_saving {
        "Checking models…"
    } else if slug.is_some() {
        "Save"
    } else {
        "Add provider"
    };
    footer = footer
        .child(
            Button::new("Cancel")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Large)
                .on_press(|s: &mut AppState| s.close_modal())
                .build(k),
        )
        .child(
            Button::new(save_label)
                .disabled(st.custom_saving || st.custom_icon_loading)
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Large)
                .on_press(move |s: &mut AppState| s.save_custom_provider(slug.clone()))
                .build(k)
                .key("custom-provider-save"),
        );

    Modal::new(
        "custom-provider-dialog",
        saved.map_or("OpenAI-compatible", |p| p.label.as_str()),
    )
    .width(460.0)
    .child(if st.custom_saving { body.inert() } else { body })
    .footer(footer)
    .build(k, cx, layer);
}

fn build_secret_detail_dialog(
    s: &AppState,
    sec: &SecretInfo,
    replacing: bool,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let revealed = s.revealed_secrets.get(&sec.name);
    let n_rev = sec.name.clone();
    let n_copy = sec.name.clone();
    let n_del = sec.name.clone();
    let copied = matches!(
        s.settings.feedback.get(&Setting::CopySecret(sec.name.clone())),
        Some(nako_client_state::Feedback::Done(_))
    );
    let copy = if copied {
        IconButton::from_el(icon(&icons::CHECK, 16.0).color(k.c.success.icon))
    } else {
        IconButton::new(&icons::COPY)
    };
    let n_rep = sec.name.clone();
    let n_save = sec.name.clone();
    let note_save = sec.note.clone();

    let mut body = col().w_full().gap(10.0);

    if replacing {
        body = body.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .child(
                    el().grow(1.0).min_w(0.0).child(
                        TextInput::new("settings-secret-replace-input", &s.settings.secret_replace_input)
                            .width(None)
                            .placeholder("Paste new value")
                            .label(format!("New value for {}", sec.name))
                            .secure()
                            .revealed(s.settings.secret_replace_revealed)
                            .read_only(s.settings.saving)
                            .on_edit(|s: &mut AppState| &mut s.settings.secret_replace_input)
                            .build(k),
                    ),
                )
                .child(
                    IconButton::new(if s.settings.secret_replace_revealed {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label("Toggle visibility")
                    .on_press(|s: &mut AppState| {
                        s.settings.secret_replace_revealed = !s.settings.secret_replace_revealed;
                    })
                    .build(k),
                ),
        );
    } else {
        body = body.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .px(12.0)
                .py(8.0)
                .radius(14.0)
                .fill(k.c.layer_02)
                .border(1.0, k.c.border_base)
                .child(
                    text(
                        revealed
                            .map(String::as_str)
                            .unwrap_or("••••••••••••••••"),
                    )
                    .font(k.ty.mono)
                    .color(if revealed.is_some() {
                        k.c.text_base
                    } else {
                        k.c.text_muted
                    })
                    .grow(1.0)
                    .wrap()
                    .selectable(revealed.is_some()),
                )
                .child(
                    IconButton::new(if revealed.is_some() {
                        &icons::EYE_OFF
                    } else {
                        &icons::EYE
                    })
                    .variant(IconButtonVariant::Ghost)
                    .label(if revealed.is_some() { "Hide" } else { "Show" })
                    .on_press(move |s: &mut AppState| {
                        if s.revealed_secrets.remove(&n_rev).is_none() {
                            if s.demo_mode {
                                s.revealed_secrets
                                    .insert(n_rev.clone(), "demo-secret-1234".into());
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
                    copy
                        .variant(IconButtonVariant::Ghost)
                        .label(format!("Copy {}", sec.name))
                        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                            if s.demo_mode {
                                s.setting_result(Setting::CopySecret(n_copy.clone()), Ok(()), tx);
                            } else {
                                s.send_cmd(BackendCmd::RevealSecret {
                                    name: n_copy.clone(),
                                    copy: true,
                                });
                            }
                        })
                        .build(k),
                ),
        );
    }

    if !sec.note.is_empty() {
        body = body.child(
            text(&sec.note)
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap(),
        );
    }
    body = body.child(
        text(format!("Updated {}", format_datetime(sec.updated_at)))
            .font(k.ty.small)
            .color(k.c.text_muted),
    );

    let mut footer = row()
        .w_full()
        .center_y()
        .gap(8.0)
        .child(
            Button::new("Delete")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Large)
                .disabled(s.settings.saving)
                .leading(icon(&icons::TRASH, 13.0).color(k.c.danger.fg))
                .on_press(move |s: &mut AppState| {
                    if let Some(ref mut list) = s.settings.secrets {
                        list.retain(|x| x.name != n_del);
                    }
                    s.revealed_secrets.remove(&n_del);
                    s.close_modal();
                    if !s.demo_mode {
                        s.send_cmd(BackendCmd::RemoveSecret {
                            name: n_del.clone(),
                        });
                    }
                })
                .build(k),
        )
        .child(el().grow(1.0));

    if replacing {
        let name_cancel = sec.name.clone();
        footer = footer
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Large)
                    .disabled(s.settings.saving)
                    .on_press(move |s: &mut AppState| s.open_secret_detail(name_cancel.clone()))
                    .build(k),
            )
            .child(
                Button::new("Save")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Large)
                    .disabled(s.settings.saving || s.settings.secret_replace_input.text.is_empty())
                    .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                        s.replace_secret(n_save.clone(), note_save.clone(), tx);
                    })
                    .build(k),
            );
    } else {
        footer = footer.child(
            Button::new("Replace value")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Large)
                .on_press(move |s: &mut AppState| {
                    s.settings.form_error = None;
                    s.settings.secret_replace_input = TextEdit::default();
                    s.modal = ActiveModal::SecretDetail {
                        name: n_rep.clone(),
                        replacing: true,
                    };
                })
                .build(k),
        );
    }

    Modal::new("secret-detail-dialog", &sec.name)
        .width(440.0)
        .child(body.children(form_error(s, k)))
        .footer(footer)
        .build(k, cx, layer);
}

/// The words of `query` found in `snippet`, drawn brighter.
fn match_spans(snippet: &str, query: &str, k: &Kit) -> Vec<Span> {
    let fold = Fold::default();
    let mut ranges: Vec<_> = query
        .split_whitespace()
        .flat_map(|word| fold.find(snippet, word))
        .collect();
    ranges.sort_by_key(|r| r.start);
    let mut end = 0;
    ranges
        .into_iter()
        .filter(|r| {
            let fresh = r.start >= end;
            if fresh {
                end = r.end;
            }
            fresh
        })
        .map(|r| Span::new(r.start, r.end).color(k.c.text_base).weight(500.0))
        .collect()
}

fn search_row(row: &SearchRow, selected: bool, query: &str, k: &Kit) -> El {
    let glyph = if row.archived {
        &icons::ARCHIVE
    } else if row.snoozed_until.is_some() {
        &icons::CLOCK
    } else if row.notifications {
        &icons::BELL
    } else {
        &icons::MESSAGE_SQUARE
    };
    let title = if row.title.trim().is_empty() {
        "New chat"
    } else {
        row.title.as_str()
    };
    let mut body = col().grow(1.0).min_w(0.0).gap(1.0).child(
        text(title)
            .font(k.ty.ui_medium)
            .color(if row.archived {
                k.c.text_muted
            } else {
                k.c.text_base
            })
            .truncate(),
    );
    if let Some(snippet) = &row.snippet {
        body = body.child(
            text(snippet)
                .font(k.ty.small.lh(k.text_size(16.0)))
                .color(k.c.text_muted)
                .spans(match_spans(snippet, query, k))
                .truncate(),
        );
    }
    let picked = row.clone();
    rune::row()
        .key(format!("sr-{}", row.id))
        .role("button")
        .label(title)
        .w_full()
        .items_start()
        .gap(10.0)
        .px(10.0)
        .py(7.0)
        .radius(6.0)
        .fill(if selected {
            k.c.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| s.open_search_row(&picked, tx))
        .child(
            icon(glyph, 14.0)
                .color(if row.archived {
                    k.c.icon_faint
                } else {
                    k.c.icon_muted
                })
                .mt(2.0),
        )
        .child(body)
        .child(
            text(
                row.snoozed_until
                    .map(format_snooze_time)
                    .unwrap_or_else(|| format_short_age(row.at)),
            )
            .font(k.ty.small)
            .color(k.c.text_faint)
            .mt(2.0),
        )
}

fn search_dialog(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let phone = is_phone(cx);
    let query = s.search_input.text.trim();
    let rows = s.search_rows();

    let mut results = col()
        .key("search-results")
        .w_full()
        .padding(4.0)
        .scroll(ScrollSpec::default());
    results = if phone {
        results.grow(1.0).min_h(0.0)
    } else {
        results.max_h(420.0)
    };
    if rows.is_empty() {
        results = results.child(if s.search_loading {
            skeleton::list_rows(3, true, k)
        } else {
            el().w_full().py(22.0).center().child(
                text(if s.sessions.is_empty() && query.is_empty() {
                    "no chats yet"
                } else {
                    "no chats match"
                })
                .font(k.ty.ui)
                .color(k.c.text_muted),
            )
        });
    }
    let mut menus = Vec::new();
    let mut section = None;
    for (i, row) in rows.iter().enumerate() {
        if section != Some(row.section) {
            section = Some(row.section);
            results = results.child(
                text(match row.section {
                    SearchSection::Chats => "chats",
                    SearchSection::Snoozed => "snoozed",
                    SearchSection::Archived => "archived",
                    SearchSection::Messages => "messages",
                })
                .font(k.ty.small)
                .color(k.c.text_faint)
                .px(10.0)
                .pt(8.0)
                .pb(4.0),
            );
        }
        let result = search_row(row, i == s.search_sel, query, k);
        results = if row.snoozed_until.is_some() {
            results.child(
                rune::row()
                    .w_full()
                    .center_y()
                    .child(result.grow(1.0).min_w(0.0))
                    .child(snoozed_actions(s, row, k, &mut menus)),
            )
        } else {
            results.child(result)
        };
    }

    let mut input = TextInput::new("search-input", &s.search_input)
        .width(None)
        .height(44.0)
        .plain()
        .leading_icon(&icons::SEARCH)
        .placeholder("Find")
        .label("Search chats")
        .on_edit(|s: &mut AppState| &mut s.search_input)
        .on_change(|s: &mut AppState, _| s.trigger_search())
        .on_key(|s: &mut AppState, ev, tx| match ev.key {
            Key::Down => {
                s.step_search(1, tx);
                true
            }
            Key::Up => {
                s.step_search(-1, tx);
                true
            }
            _ => false,
        })
        .on_submit(|s: &mut AppState, tx| {
            if let Some(row) = s.search_rows().get(s.search_sel).cloned() {
                s.open_search_row(&row, tx);
            }
        });
    if phone {
        input = input.trailing(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Close search")
                .on_press(|s: &mut AppState| s.close_modal())
                .build(k),
        );
    }
    let bar = el()
        .w_full()
        .px(6.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(input.build(k).key("search-dialog-input"));

    let safe = cx.safe_area();
    let panel = col()
        .w_full()
        .fill(k.c.layer_01)
        .child(rune_kit::headless::Dialog::focus_shield())
        .child(bar)
        .child(results);
    let (panel, frame) = if phone {
        (panel.h_full().pt(safe[0]).pb(safe[2]), col().items_center())
    } else {
        (
            k.elevate(
                panel
                    .max_w(520.0)
                    .shrink()
                    .min_h(0.0)
                    .radius(12.0)
                    .token_motion(k.motion.overlay),
                &k.elevation.overlay,
            ),
            col()
                .padding(16.0)
                .pt((cx.window_size().1 * 0.14).max(16.0))
                .items_center(),
        )
    };
    rune_kit::headless::Dialog::new("search-dialog")
        .open(true)
        .label("Search chats")
        .scrim(el().fill(k.c.scrim).token_motion(k.motion.overlay))
        .layer_box(frame)
        .content(panel)
        .on_close(|s: &mut AppState| s.close_modal())
        .build(layer);
    layer.extend(menus);
}

/// Cancel and Delete, or a slide to confirm on phones.
fn delete_actions(key: &'static str, confirm: fn(&mut AppState), k: &Kit, cx: &Cx<AppState>) -> El {
    if is_phone(cx) {
        nako_rune_ui::slide_confirm::slide_to_confirm(
            &format!("{key}-slide"),
            "Slide to delete",
            false,
            cx.window_size().0 - nako_rune_ui::modal::MODAL_PADDING * 2.0,
            &danger_submit_kit(k),
            cx,
            confirm,
        )
    } else {
        row()
            .w_full()
            .justify_end()
            .gap(8.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Large)
                    .on_press(|s: &mut AppState| s.close_modal())
                    .build(k)
                    .key(format!("{key}-cancel")),
            )
            .child(
                Button::new("Delete")
                    .variant(ButtonVariant::Submit)
                    .control_size(ControlSize::Large)
                    .on_press(confirm)
                    .build(&danger_submit_kit(k))
                    .key(format!("{key}-confirm")),
            )
    }
}

fn snoozed_actions(s: &AppState, r: &SearchRow, k: &Kit, layer: &mut Vec<El>) -> El {
    let id = r.id.clone();
    let open = matches!(&s.popover, ActivePopover::SnoozedActions(chat) if chat == &id);
    let id_un = r.id.clone();
    let id_res = r.id.clone();
    let id_ren = r.id.clone();
    let id_arc = r.id.clone();
    let id_del = r.id.clone();

    Menu::new(format!("snoozed-actions-{}", r.id))
        .open(open)
        .placement(Placement::BottomEnd)
        .standard()
        .trigger(
            IconButton::new(&icons::MORE)
                .variant(IconButtonVariant::Ghost)
                .label(format!("Actions for {}", r.title))
                .on_press(move |s: &mut AppState| {
                    s.popover = ActivePopover::SnoozedActions(id.clone());
                })
                .build(k),
        )
        .item(
            MenuItem::new("Unsnooze")
                .icon(&icons::BELL)
                .on_select(move |s: &mut AppState| s.unsnooze_session(id_un.clone())),
        )
        .item(
            MenuItem::new("Snooze…")
                .icon(&icons::CLOCK)
                .on_select(move |s: &mut AppState| s.start_snooze(id_res.clone())),
        )
        .item(
            MenuItem::new("Rename")
                .icon(&icons::PENCIL)
                .on_select(move |s: &mut AppState| s.start_rename(id_ren.clone())),
        )
        .separator()
        .item(
            MenuItem::new("Archive")
                .icon(&icons::ARCHIVE)
                .on_select(move |s: &mut AppState| {
                    s.close_popovers();
                    s.snoozed_sessions.retain(|x| x.id != id_arc);
                    s.search_hits.retain(|hit| hit.id != id_arc);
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
