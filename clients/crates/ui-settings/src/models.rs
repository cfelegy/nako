use super::{section_heading, setting_row};
use nako_client_backend_types::BackendCmd;
use nako_client_audio::dictation::{dictation_model_label, dictation_status_text};
use nako_client_ui_common::icons;
use nako_client_model::{DictationState, DictationStatus, DictationUpdate, ModelChoice, ModelPreset, ModelSelection};
use nako_client_state::{ActivePopover, AppState, short_model_name};
use nako_client_ui_common::preset_picker::{self, PresetPickerConfig, PresetPickerReset};
use nako_rune_ui::{TextInput, dropdown_trigger};
use rune::{Color, El, ScrollSpec, TextEdit, col, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Placement, Popover,
    Switch,
};

/// The presets dialog shows five rows and half of a sixth, fading under the edge, so a longer
/// list reads as one that scrolls.
const PRESETS_SHOWN: f32 = 5.5;
const PRESET_ROW_H: f32 = 52.0;
const PRESET_ROW_GAP: f32 = 2.0;
const VOICE_SPEEDS: [(f64, &str); 4] = [(0.9, "0.9x"), (1.0, "1.0x"), (1.15, "1.15x"), (1.25, "1.25x")];

pub fn view(s: &AppState, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut out = col().w_full().gap(6.0);

    if s.needs_provider() {
        return out.child(setting_row(
            "Default model",
            k,
            preset_picker::connect_provider(k),
        ));
    }

    // Default model picker
    let def_preset = s
        .default_model
        .as_ref()
        .and_then(|m| m.preset_id.as_deref())
        .and_then(|pid| s.model_picks.presets.iter().find(|p| p.id == pid));
    let def_label = if s.needs_model() {
        "Choose model".to_owned()
    } else if let Some(preset) = def_preset {
        preset.name.clone()
    } else {
        s.default_model
            .as_ref()
            .map(|m| {
                if m.model.is_empty() {
                    "automatic".to_owned()
                } else {
                    short_model_name(&m.model)
                }
            })
            .unwrap_or_else(|| "Loading...".to_owned())
    };
    let def_trigger = dropdown_trigger(
        "default-model-trigger",
        if s.owner() {
            "Choose default preset"
        } else {
            "Choose default model"
        },
        def_label,
        def_preset.and_then(|p| preset_picker::preset_icon_el(&p.icon, k)),
        k,
    )
    .on_press(|s: &mut AppState| {
        if toggle_popover(s, ActivePopover::DefaultModelPicker) && !s.demo_mode {
            s.send_cmd(BackendCmd::RefreshModelPicks);
        }
    });
    let def_picker = Popover::new("default-model-popover")
        .trigger(def_trigger)
        .open(matches!(s.popover, ActivePopover::DefaultModelPicker))
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .width(320.0)
        .padding(0.0)
        .surface_fill(k.c.surface_float)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(preset_picker_body(s, k, false))
        .build(k, layer);
    out = out.child(setting_row("Default model", k, def_picker));

    if !s.owner() {
        return out.child(presets_row(k));
    }

    // Slack triage judge preset
    let judge_preset = s
        .settings
        .slack_judge
        .as_ref()
        .and_then(|m| m.preset_id.as_deref())
        .and_then(|pid| s.model_picks.presets.iter().find(|p| p.id == pid));
    let judge_label = judge_preset
        .map(|p| p.name.clone())
        .unwrap_or_else(|| "Chat's model".to_owned());
    let judge_trigger = dropdown_trigger(
        "slack-judge-trigger",
        "Choose Slack judge preset",
        judge_label,
        judge_preset.and_then(|p| preset_picker::preset_icon_el(&p.icon, k)),
        k,
    )
    .on_press(|s: &mut AppState| {
        if toggle_popover(s, ActivePopover::SlackJudgePicker) && !s.demo_mode {
            s.send_cmd(BackendCmd::RefreshModelPicks);
        }
    });
    let judge_picker = Popover::new("slack-judge-popover")
        .trigger(judge_trigger)
        .open(matches!(s.popover, ActivePopover::SlackJudgePicker))
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .width(320.0)
        .padding(0.0)
        .surface_fill(k.c.surface_float)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(preset_picker_body(s, k, true))
        .build(k, layer);
    out = out.child(setting_row("Slack triage judge", k, judge_picker));

    out = out.child(presets_row(k));
    out = out.child(replies_section(s, k, layer));

    // Local Hex dictation (when available on the server)
    if let Some(ref dict) = s.dictation.server
        && dict.available
    {
        out = out.child(section_heading("Dictation", k));
        let enabled = dict.enabled;
        out = out.child(setting_row(
            "Dictation",
            k,
            Switch::new(enabled)
                .label("Dictation")
                .hide_label()
                .on_toggle(move |s: &mut AppState| {
                    s.update_dictation(DictationUpdate {
                        enabled: Some(!enabled),
                        ..Default::default()
                    });
                })
                .build(k)
                .key("dictation-toggle"),
        ));

        if enabled {
            out = out.child(dictation_model_row(s, dict, k, layer));
        }
    }

    out
}

/// One fixed row: the list itself lives in the Manage presets dialog.
fn presets_row(k: &Kit) -> El {
    setting_row(
        "Presets",
        k,
        Button::new("Manage")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.open_manage_presets())
            .build(k)
            .key("presets-manage-btn"),
    )
}

/// The Manage presets dialog body: click a row to edit, trash asks once before deleting.
pub fn presets_list(s: &AppState, k: &Kit) -> El {
    let mut list = col()
        .key("presets-list")
        .w_full()
        .max_h(PRESETS_SHOWN * (PRESET_ROW_H + PRESET_ROW_GAP))
        .gap(PRESET_ROW_GAP)
        .scroll(ScrollSpec::default())
        .scroll_edge_fade(24.0);
    if s.model_picks.presets.is_empty() {
        list = list.child(
            text("No saved presets yet.")
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .py(8.0),
        );
    }
    for preset in &s.model_picks.presets {
        list = list.child(preset_row(s, preset, k));
    }
    list
}

fn preset_row(s: &AppState, preset: &ModelPreset, k: &Kit) -> El {
    let is_star_icon = matches!(preset.icon.trim(), "*" | "★" | "star");
    let title_el = if is_star_icon {
        row()
            .center_y()
            .gap(5.0)
            .child(icon(&icons::STAR_FILLED, 12.0).color(k.c.warning.fg))
            .child(text(&preset.name).font(k.ty.ui).color(k.c.text_base).truncate())
    } else if preset.icon.is_empty() {
        row().child(text(&preset.name).font(k.ty.ui).color(k.c.text_base).truncate())
    } else {
        row().child(
            text(format!("{} {}", preset.icon, preset.name))
                .font(k.ty.ui)
                .color(k.c.text_base)
                .truncate(),
        )
    };

    let p_edit = preset.clone();
    let mut body = row()
        .key(format!("preset-edit-{}", preset.id))
        .role("button")
        .label(format!("Edit {}", preset.name))
        .focusable(true)
        .grow(1.0)
        .min_w(0.0)
        .center_y()
        .gap(10.0)
        .on_press(move |s: &mut AppState| {
            s.settings.preset_delete_confirm = None;
            s.start_edit_preset(Some(p_edit.clone()));
        });
    if let Some(mark) = icons::provider_mark(s, &preset.pick.provider, 16.0, k) {
        body = body.child(mark);
    }
    body = body.child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(1.0)
            .child(title_el)
            .child(
                text(preset.details())
                    .font(k.ty.small)
                    .color(k.c.text_muted)
                    .truncate(),
            ),
    );

    let confirming = s.settings.preset_delete_confirm.as_deref() == Some(preset.id.as_str());
    let actions = if confirming {
        let p_del = preset.id.clone();
        row()
            .center_y()
            .gap(4.0)
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.settings.preset_delete_confirm = None)
                    .build(k)
                    .key(format!("preset-cancel-{}", preset.id)),
            )
            .child(
                Button::new("Delete")
                    .variant(ButtonVariant::Danger)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState| {
                        s.settings.preset_delete_confirm = None;
                        s.model_picks.presets.retain(|x| x.id != p_del);
                        if !s.demo_mode {
                            s.send_cmd(BackendCmd::RemoveModelPreset { id: p_del.clone() });
                        }
                    })
                    .build(k)
                    .key(format!("preset-delete-{}", preset.id)),
            )
    } else {
        let p_ask = preset.id.clone();
        row().child(
            IconButton::new(&icons::TRASH)
                .variant(IconButtonVariant::GhostDanger)
                .control_size(ControlSize::Small)
                .label(format!("Delete {}", preset.name))
                .on_press(move |s: &mut AppState| {
                    s.settings.preset_delete_confirm = Some(p_ask.clone());
                })
                .build(k)
                .key(format!("preset-trash-{}", preset.id)),
        )
    };

    row()
        .w_full()
        .h(PRESET_ROW_H)
        .center_y()
        .gap(10.0)
        .px(8.0)
        .radius(8.0)
        .hover_fill(k.c.hover)
        .child(body)
        .child(actions)
}

/// Whether and how fast replies are read aloud.
fn replies_section(s: &AppState, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut out = col().w_full().gap(6.0).child(section_heading("Replies", k));

    let Some(ref voice) = s.settings.voice else {
        return out;
    };

    let mut options = vec![(String::new(), "Off".to_owned())];
    options.extend(voice.providers.iter().map(|vp| {
        let name = if vp.voice_name.is_empty() { &vp.voice } else { &vp.voice_name };
        (vp.id.clone(), format!("{} · {}", vp.kind, name))
    }));
    let current = voice.active.clone().unwrap_or_default();
    let label = options
        .iter()
        .find(|(id, _)| *id == current)
        .map(|(_, l)| l.clone())
        .unwrap_or_else(|| "Off".to_owned());
    let voice_picker = dropdown(
        s,
        k,
        layer,
        Dropdown {
            key: "voice",
            popover: ActivePopover::VoicePicker,
            a11y: "Choose voice",
            label,
            options,
            current,
            on_pick: pick_voice,
        },
    );
    out = out.child(setting_row("Voice", k, voice_picker));

    if voice.active.is_some() {
        let current = VOICE_SPEEDS
            .iter()
            .find(|(sp, _)| (voice.speed - sp).abs() < 0.03)
            .map(|(sp, _)| sp.to_string())
            .unwrap_or_default();
        let label = VOICE_SPEEDS
            .iter()
            .find(|(sp, _)| sp.to_string() == current)
            .map(|(_, l)| (*l).to_owned())
            .unwrap_or_else(|| format!("{:.2}x", voice.speed));
        let speed_picker = dropdown(
            s,
            k,
            layer,
            Dropdown {
                key: "voice-speed",
                popover: ActivePopover::VoiceSpeedPicker,
                a11y: "Choose voice speed",
                label,
                options: VOICE_SPEEDS
                    .iter()
                    .map(|(sp, l)| (sp.to_string(), (*l).to_owned()))
                    .collect(),
                current,
                on_pick: pick_voice_speed,
            },
        );
        out = out.child(setting_row("Voice speed", k, speed_picker));
    }

    out
}

/// Opens `which` unless it's already open; returns whether it's now open.
fn toggle_popover(s: &mut AppState, which: ActivePopover) -> bool {
    let next = s.popover != which;
    s.close_popovers();
    if next {
        s.popover = which;
    }
    next
}

struct Dropdown {
    key: &'static str,
    popover: ActivePopover,
    a11y: &'static str,
    label: String,
    /// `(value, label)` pairs.
    options: Vec<(String, String)>,
    current: String,
    on_pick: fn(&mut AppState, &str),
}

fn dropdown(s: &AppState, k: &Kit, layer: &mut Vec<El>, d: Dropdown) -> El {
    let which = d.popover.clone();
    let trigger = dropdown_trigger(&format!("{}-trigger", d.key), d.a11y, d.label, None, k)
        .on_press(move |s: &mut AppState| {
            toggle_popover(s, which.clone());
        });

    let mut list = col().w_full().padding(4.0).gap(2.0);
    for (value, label) in d.options {
        let active = value == d.current;
        let on_pick = d.on_pick;
        let picked = value.clone();
        list = list.child(
            row()
                .key(format!("{}-opt-{}", d.key, if value.is_empty() { "off" } else { &value }))
                .role("button")
                .label(&label)
                .focusable(true)
                .w_full()
                .center_y()
                .gap(6.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(if active { k.c.pressed } else { Color::TRANSPARENT })
                .hover_fill(if active { k.c.pressed } else { k.c.hover })
                .on_press(move |s: &mut AppState| {
                    s.close_popovers();
                    on_pick(s, &picked);
                })
                .child(
                    text(label)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
        );
    }

    Popover::new(format!("{}-popover", d.key))
        .trigger(trigger)
        .open(s.popover == d.popover)
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .width(240.0)
        .padding(0.0)
        .surface_fill(k.c.surface_float)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(list)
        .build(k, layer)
}

/// `""` turns reading aloud off.
fn pick_voice(s: &mut AppState, id: &str) {
    let id = (!id.is_empty()).then(|| id.to_owned());
    if s.demo_mode {
        if let Some(ref mut v) = s.settings.voice {
            v.active = id;
        }
    } else {
        s.send_cmd(BackendCmd::SetVoiceActive { id });
    }
}

fn pick_voice_speed(s: &mut AppState, value: &str) {
    let Ok(speed) = value.parse::<f64>() else {
        return;
    };
    if s.demo_mode {
        if let Some(ref mut v) = s.settings.voice {
            v.speed = speed;
        }
    } else {
        s.send_cmd(BackendCmd::SetVoiceSpeed { speed });
    }
}

fn dictation_model_row(
    s: &AppState,
    dict: &DictationState,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let models = dict.models.as_deref().unwrap_or(&s.dictation.models);
    let current_label = models
        .iter()
        .find(|m| m.id == dict.model)
        .map(dictation_model_label)
        .unwrap_or_else(|| dict.model.clone());

    let mut controls = row().center_y().gap(8.0);

    if let Some(status_text) = dictation_status_text(dict.status.as_str(), dict.progress) {
        controls = controls.child(
            row()
                .center_y()
                .gap(5.0)
                .child(icon(&icons::LOADER, 12.0).color(k.c.icon_muted))
                .child(text(status_text).font(k.ty.small).color(k.c.text_muted)),
        );
    }

    if dict.status == DictationStatus::Error {
        if let Some(ref err) = dict.error
            && !err.is_empty()
        {
            controls = controls.child(
                text(err)
                    .font(k.ty.small)
                    .color(k.c.danger.fg)
                    .max_w(200.0)
                    .truncate(),
            );
        }
        controls = controls.child(
            Button::new("Retry")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(|s: &mut AppState| {
                    s.update_dictation(DictationUpdate {
                        prepare: Some(true),
                        ..Default::default()
                    });
                })
                .build(k)
                .key("dictation-retry-btn"),
        );
    }

    let open = matches!(s.popover, ActivePopover::DictationModelPicker);
    let trigger = dropdown_trigger(
        "dictation-model-trigger",
        "Choose dictation model",
        current_label,
        None,
        k,
    )
    .on_press(|s: &mut AppState| {
        if toggle_popover(s, ActivePopover::DictationModelPicker)
            && !s.demo_mode
            && s.dictation.models.is_empty()
        {
            s.send_cmd(BackendCmd::LoadDictation {
                include_models: true,
            });
        }
    });

    let picker = Popover::new("dictation-model-popover")
        .trigger(trigger)
        .open(open)
        .placement(Placement::BottomEnd)
        .width(300.0)
        .padding(10.0)
        .on_close(|s: &mut AppState| s.close_popovers())
        .child(dictation_model_list(s, dict, k))
        .build(k, layer);

    controls = controls.child(picker);
    setting_row("Dictation model", k, controls)
}

fn dictation_model_list(s: &AppState, dict: &DictationState, k: &Kit) -> El {
    let filter = s
        .settings
        .dictation_model_filter
        .text
        .trim()
        .to_ascii_lowercase();
    let models = dict.models.as_deref().unwrap_or(&s.dictation.models);

    let mut list = col()
        .w_full()
        .max_h(240.0)
        .gap(3.0)
        .scroll(ScrollSpec::default());

    if models.is_empty() {
        let id = dict.model.clone();
        list = list.child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .px(8.0)
                .py(6.0)
                .radius(6.0)
                .fill(k.c.pressed)
                .child(
                    text(id)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .truncate(),
                )
                .child(icon(&icons::CHECK, 13.0).color(k.c.icon_base)),
        );
    } else {
        for m in models {
            let label = dictation_model_label(m);
            if !filter.is_empty()
                && !label.to_ascii_lowercase().contains(&filter)
                && !m.id.to_ascii_lowercase().contains(&filter)
            {
                continue;
            }
            let active = m.id == dict.model;
            let mid = m.id.clone();
            list = list.child(
                row()
                    .key(format!("dictation-model-opt-{}", m.id))
                    .role("button")
                    .label(&label)
                    .focusable(true)
                    .w_full()
                    .center_y()
                    .gap(6.0)
                    .px(8.0)
                    .py(6.0)
                    .radius(6.0)
                    .fill(if active {
                        k.c.pressed
                    } else {
                        Color::TRANSPARENT
                    })
                    .hover_fill(if active { k.c.pressed } else { k.c.hover })
                    .on_press(move |s: &mut AppState| {
                        s.settings.dictation_model_filter = TextEdit::default();
                        s.close_popovers();
                        s.update_dictation(DictationUpdate {
                            model: Some(mid.clone()),
                            ..Default::default()
                        });
                    })
                    .child(
                        text(label)
                            .font(k.ty.text_small)
                            .color(k.c.text_base)
                            .grow(1.0)
                            .truncate(),
                    )
                    .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
            );
        }
    }

    col()
        .w_full()
        .gap(8.0)
        .child(
            TextInput::new("settings-dictation-model-filter", &s.settings.dictation_model_filter)
                .width(None)
                .placeholder("Filter dictation models...")
                .label("Filter dictation models")
                .on_edit(|s: &mut AppState| &mut s.settings.dictation_model_filter)
                .build(k),
        )
        .child(list)
}

fn preset_picker_body(s: &AppState, k: &Kit, for_slack_judge: bool) -> El {
    let active_preset_id = if for_slack_judge {
        s.settings
            .slack_judge
            .as_ref()
            .and_then(|m| m.preset_id.as_deref())
    } else {
        s.default_model
            .as_ref()
            .and_then(|m| m.preset_id.as_deref())
    };
    let providers = s.default_model.as_ref().and_then(|m| m.providers.as_deref());

    preset_picker::body(
        s,
        k,
        PresetPickerConfig {
            width: 320.0,
            input_key: if for_slack_judge {
                "slack-judge-filter-input"
            } else {
                "default-model-filter-input"
            },
            row_key_prefix: if for_slack_judge {
                "sj-preset-"
            } else {
                "dm-preset-"
            },
            filter: &s.settings.default_model_filter,
            edit_filter: |s| &mut s.settings.default_model_filter,
            active_preset_id,
            providers,
            reset: (for_slack_judge && active_preset_id.is_some()).then(|| PresetPickerReset {
                key: "slack-judge-reset",
                label: "Use chat's model",
                on_press: Box::new(|s: &mut AppState| {
                    s.close_popovers();
                    if s.demo_mode {
                        s.settings.slack_judge = None;
                    } else {
                        s.send_cmd(BackendCmd::SetSlackJudge {
                            pick: ModelSelection {
                                reset: Some(true),
                                ..Default::default()
                            },
                        });
                    }
                }),
            }),
            show_manage: false,
            on_pick: if for_slack_judge {
                pick_slack_judge_preset
            } else {
                pick_default_model_preset
            },
        },
    )
}

fn pick_default_model_preset(s: &mut AppState, preset: &ModelPreset) {
    let pick = ModelSelection {
        preset_id: Some(preset.id.clone()),
        provider: Some(preset.pick.provider.clone()),
        model: Some(preset.pick.model.clone()),
        effort: Some(preset.pick.effort.clone()),
        speed: Some(preset.pick.speed.clone()),
        ..Default::default()
    };
    s.close_popovers();
    if s.demo_mode {
        if let Some(ref mut d) = s.default_model {
            d.preset_id = Some(preset.id.clone());
            d.provider = preset.pick.provider.clone();
            d.model = preset.pick.model.clone();
            d.effort = Some(preset.pick.effort.clone());
            d.speed = Some(preset.pick.speed.clone());
        }
    } else {
        s.send_cmd(BackendCmd::SetDefaultModel { pick });
    }
}

fn pick_slack_judge_preset(s: &mut AppState, preset: &ModelPreset) {
    let pick = ModelSelection {
        preset_id: Some(preset.id.clone()),
        provider: Some(preset.pick.provider.clone()),
        model: Some(preset.pick.model.clone()),
        effort: Some(preset.pick.effort.clone()),
        speed: Some(preset.pick.speed.clone()),
        ..Default::default()
    };
    s.close_popovers();
    if s.demo_mode {
        s.settings.slack_judge = Some(ModelChoice {
            preset_id: Some(preset.id.clone()),
            provider: preset.pick.provider.clone(),
            model: preset.pick.model.clone(),
            ..Default::default()
        });
    } else {
        s.send_cmd(BackendCmd::SetSlackJudge { pick });
    }
}

pub fn manage_presets_dialog(
    s: &AppState,
    k: &Kit,
    cx: &rune::Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let footer = Button::new("New preset")
        .variant(ButtonVariant::Submit)
        .control_size(ControlSize::Large)
        .on_press(|s: &mut AppState| s.start_edit_preset(None))
        .build(k)
        .key("preset-new-btn");
    nako_rune_ui::modal::Modal::new("presets-dialog", "Presets")
        .width(480.0)
        .child(presets_list(s, k))
        .footer(footer)
        .build(k, cx, layer);
}
