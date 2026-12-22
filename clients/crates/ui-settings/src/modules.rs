use super::control_row;
use nako_client_backend_types::BackendCmd;
use nako_client_ui_common::icons;
use nako_client_model::{ModuleChoice, ModuleField, ModuleFieldKind, ModuleInfo, ModuleValue};
use nako_client_state::{ActiveModal, AppState};
use nako_rune_ui::modal::{MODAL_PADDING, Modal};
use nako_rune_ui::slide_confirm::slide_to_confirm;
use nako_client_ui_common::{is_phone, skeleton};
use nako_rune_ui::{TextArea, TextInput, dropdown, dropdown_trigger};
use rune::{Cx, El, InputMode, Key, TextEdit, col, el, icon, row, text};
use rune_kit::headless::TextField;
use rune_kit::{
    Button, ButtonVariant, ComboboxOption, ControlSize, IconButton, IconButtonVariant, Kit,
    Switch,
};

/// Settings > Modules: what’s turned on; a row opens that module's settings.
pub fn modules_page(s: &AppState, k: &Kit) -> El {
    if s.settings.modules_unavailable {
        return text("Unavailable on this portal.")
            .font(k.ty.text_small)
            .color(k.c.text_muted);
    }
    let Some(ref modules) = s.settings.modules else {
        return skeleton::list_rows(3, false, k);
    };

    let mut list = col().w_full().gap(2.0);
    for module in modules {
        let open = module.name.clone();
        let toggle = module.name.clone();
        let next = !module.enabled;
        let mut title = col().grow(1.0).min_w(0.0).gap(2.0).child(
            text(&module.title)
                .font(k.ty.ui)
                .color(if module.enabled { k.c.text_base } else { k.c.text_muted })
                .truncate(),
        );
        if let Some(ref error) = module.error {
            title = title.child(nako_client_ui_common::settings_ui::inline_error(error, k));
        }
        list = list.child(
            row()
                .key(format!("module-row-{}", module.name))
                .role("button")
                .label(&module.title)
                .focusable(true)
                .w_full()
                .min_h(40.0)
                .center_y()
                .gap(12.0)
                .px(6.0)
                .py(9.0)
                .radius(6.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| s.open_module_settings(open.clone(), false))
                .child(title)
                .child(
                    Switch::new(module.enabled)
                        .label(format!("Use {}", module.title))
                        .hide_label()
                        .on_toggle(move |s: &mut AppState| {
                            s.send_cmd(BackendCmd::SetModule {
                                form: None,
                                name: toggle.clone(),
                                enabled: Some(next),
                                settings: None,
                            });
                        })
                        .build(k),
                )
                .child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_muted)),
        );
    }
    list
}

pub fn module_dialog(
    s: &AppState,
    module: &ModuleInfo,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let form = &s.settings.module_form;
    let mut popovers = Vec::new();
    let mut body = col().w_full().gap(14.0);
    for field in &form.fields {
        body = body.child(field_el(s, field, k, &mut popovers).key(format!("field-{}", field.key)));
    }

    let name = module.name.clone();
    let busy = form.saving || form.account_lookup.is_some();
    let save = move |s: &mut AppState| s.save_module_settings(name.clone());
    let error = form.error.as_deref().map(|error| nako_client_ui_common::settings_ui::inline_error(error, k));
    let footer = if is_phone(cx) {
        let label = if form.turn_on { "Slide to turn on" } else { "Slide to save" };
        let width = cx.window_size().0 - MODAL_PADDING * 2.0;
        let slide = slide_to_confirm("module-save-slide", label, busy, width, k, cx, save);
        col().w_full().gap(10.0).children(error).child(slide)
    } else {
        let save = Button::new(if form.turn_on { "Turn on" } else { "Save" })
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Large)
            .disabled(busy)
            .on_press(save)
            .build(k)
            .key("module-save-btn");
        row()
            .w_full()
            .center_y()
            .gap(12.0)
            .child(el().grow(1.0).min_w(0.0).children(error))
            .child(save)
    };

    Modal::new("module-dialog", &module.title)
        .width(480.0)
        .child(if form.saving { body.inert() } else { body })
        .footer(footer)
        .build(k, cx, layer);
    layer.append(&mut popovers);
}

/// Gives a closure the any-lifetime signature `on_edit` takes.
fn edit_lens<F: for<'a> Fn(&'a mut AppState) -> &'a mut TextEdit>(f: F) -> F {
    f
}

fn field_el(s: &AppState, field: &ModuleField, k: &Kit, layer: &mut Vec<El>) -> El {
    let form = &s.settings.module_form;
    let edit = form.edits.get(&field.key).cloned().unwrap_or_default();
    let key = field.key.clone();
    let edit_of = edit_lens(move |s| s.settings.module_form.edits.entry(key.clone()).or_default());
    let key = field.key.clone();
    match field.kind {
        ModuleFieldKind::Switch => {
            let on = form.values.get(&field.key) == Some(&Some(ModuleValue::Flag(true)));
            let switch = Switch::new(on)
                .label(&field.label)
                .hide_label()
                .on_toggle(move |s: &mut AppState| {
                    s.settings.module_form.values.insert(key.clone(), Some(ModuleValue::Flag(!on)));
                })
                .build(k);
            control_row(field_label(field, k), switch)
        }
        ModuleFieldKind::Number => {
            let input = TextInput::new(format!("module-{}", field.key), &edit)
                .width(Some(96.0))
                .label(&field.label)
                .input_mode(InputMode::Numeric)
                .on_edit(edit_of)
                .on_change(move |s: &mut AppState, _| {
                    if let Some(edit) = s.settings.module_form.edits.get_mut(&key)
                        && edit.text.contains(|c: char| !c.is_ascii_digit() && c != '.')
                    {
                        let digits: String =
                            edit.text.chars().filter(|c| c.is_ascii_digit() || *c == '.').collect();
                        edit.replace_text(&digits);
                    }
                })
                .build(k);
            control_row(field_label(field, k), input)
        }
        ModuleFieldKind::Secret | ModuleFieldKind::Preset => {
            control_row(field_label(field, k), picker(s, field, k, layer))
        }
        ModuleFieldKind::List if let Some(choices) = &field.choices => {
            labeled(field, k, order_list(s, field, choices, k))
        }
        ModuleFieldKind::List => labeled(field, k, list_box(s, field, k)),
        ModuleFieldKind::Longtext => labeled(
            field,
            k,
            TextArea::new(format!("module-{}", field.key), &edit)
                .width(None)
                .label(&field.label)
                .auto_grow(3, 12)
                .on_edit(edit_of)
                .build(k),
        ),
        ModuleFieldKind::Text if field.accounts.is_some() => picker(s, field, k, layer),
        ModuleFieldKind::Text if field.destinations.is_some() => {
            control_row(field_label(field, k), picker(s, field, k, layer))
        }
        ModuleFieldKind::Text => labeled(
            field,
            k,
            TextInput::new(format!("module-{}", field.key), &edit)
                .width(None)
                .label(&field.label)
                .on_edit(edit_of)
                .build(k),
        ),
    }
}

fn field_label(field: &ModuleField, k: &Kit) -> El {
    let label = text(&field.label).font(k.ty.ui).color(k.c.text_base);
    let Some(prompt) = field.setup_prompt.clone() else { return label };
    let title = field.label.clone();
    let help = IconButton::new(&icons::CIRCLE_HELP)
        .variant(IconButtonVariant::Ghost)
        .control_size(ControlSize::Small)
        .label(format!("Setup help for {}", field.label))
        .on_press(move |s: &mut AppState| {
            let ActiveModal::ModuleSettings { name } = &s.modal else { return };
            if s.settings.module_form.saving {
                return;
            }
            s.modal = ActiveModal::ModuleSetup {
                name: name.clone(),
                label: title.clone(),
                prompt: prompt.clone(),
                copied: false,
            };
        })
        .build(k)
        .key(format!("module-setup-{}", field.key));
    row().shrink().min_w(0.0).center_y().gap(4.0).child(label.shrink().min_w(0.0).wrap()).child(help)
}

fn labeled(field: &ModuleField, k: &Kit, control: El) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(field_label(field, k))
        .child(control)
}

fn platform(id: &str) -> &str {
    id.split(':').next().unwrap_or_default()
}

fn picker(s: &AppState, field: &ModuleField, k: &Kit, layer: &mut Vec<El>) -> El {
    let form = &s.settings.module_form;
    let options: Vec<ComboboxOption> = if let Some(destinations) = &field.destinations {
        let mut options = vec![ComboboxOption::new("portal:inbox", "Portal inbox")];
        options.extend(destinations.iter().map(|d| ComboboxOption::new(&d.target, &d.label)));
        for chat in &s.sessions {
            if chat.source == "portal" && !chat.is_notifications() {
                let title = if chat.title.is_empty() { &chat.id } else { &chat.title };
                options.push(ComboboxOption::new(format!("portal:{}", chat.id), title));
            }
        }
        options
    } else if let Some(accounts) = &field.accounts {
        accounts.iter().map(|a| ComboboxOption::new(&a.id, &a.label)).collect()
    } else if field.kind == ModuleFieldKind::Secret {
        let secrets = s.settings.secrets.as_deref().unwrap_or_default();
        secrets.iter().map(|x| ComboboxOption::new(&x.name, &x.name)).collect()
    } else {
        let presets = &s.model_picks.presets;
        presets.iter().map(|p| ComboboxOption::new(&p.id, &p.name)).collect()
    };
    let current = match form.values.get(&field.key) {
        Some(Some(ModuleValue::Text(v))) if !v.is_empty() => Some(v.as_str()),
        _ => None,
    };
    let current = if field.destinations.is_some() {
        Some(current.map(str::trim).filter(|v| !v.is_empty()).unwrap_or("portal:inbox"))
    } else {
        current
    };
    let state = form.pickers.get(&field.key).cloned().unwrap_or_default();
    let (state_key, pick_key) = (field.key.clone(), field.key.clone());
    let account = field.accounts.is_some();
    let mut picker = dropdown(
        k,
        &format!("module-pick-{}", field.key),
        &field.label,
        current,
        &state,
        &options,
        move |s: &mut AppState| s.settings.module_form.pickers.entry(state_key.clone()).or_default(),
    )
    .configure(|menu| {
        menu.menu_width(260.0).on_choose(move |s: &mut AppState, id, _| {
            if account {
                s.lookup_module_account(pick_key.clone(), id.to_owned());
            } else {
                s.settings.module_form.values.insert(pick_key.clone(), Some(ModuleValue::Text(id.to_owned())));
            }
        })
    });
    // A pick that's gone still shows what was saved.
    let shown = || current.map(|id| {
        options.iter().find(|o| o.id == id).map_or(id, |o| o.label.as_str())
    });
    if account || field.destinations.is_some() {
        let label = if account {
            match (form.account_lookup.is_some(), current) {
                (true, _) => "Looking up…",
                (_, Some(_)) => "Change",
                _ => "Choose",
            }
        } else {
            shown().unwrap_or("Choose")
        };
        let leading = current
            .filter(|_| field.destinations.is_some())
            .and_then(|id| icons::source_mark(s, platform(id), 14.0, k));
        picker = picker.configure(|menu| menu.trigger(dropdown_trigger(
            &format!("module-pick-trigger-{}", field.key), &field.label, label, leading, k,
        )));
    }
    if field.destinations.is_some() {
        let mut marks = std::collections::HashMap::new();
        for option in &options {
            let name = platform(&option.id);
            marks.entry(name.to_owned()).or_insert_with(|| icons::source_mark(s, name, 14.0, k));
        }
        picker = picker.configure(|menu| {
            menu.search_placeholder("Search destinations").option_leading(move |option| {
                marks.get(platform(&option.id)).cloned().flatten()
            })
        });
    }
    if account || field.kind == ModuleFieldKind::Secret {
        let mut actions = row().w_full().padding(4.0).justify_end().gap(4.0);
        if current.is_some() {
            let key = field.key.clone();
            actions = actions.child(
                Button::new("Clear selection")
                    .variant(ButtonVariant::Ghost)
                    .on_press(move |s: &mut AppState| {
                        let form = &mut s.settings.module_form;
                        if account {
                            form.error = None;
                            form.values.insert(key.clone(), Some(ModuleValue::Text(String::new())));
                        } else {
                            form.values.remove(&key);
                        }
                        if let Some(picker) = form.pickers.get_mut(&key) {
                            picker.close();
                        }
                    })
                    .build(k),
            );
        }
        if account {
            let id = state.search().text.trim().to_owned();
            let key = field.key.clone();
            let lookup = Button::new("Look up ID")
                .variant(ButtonVariant::Ghost)
                .disabled(id.is_empty())
                .on_press(move |s: &mut AppState| s.lookup_module_account(key.clone(), id.clone()))
                .build(k);
            let trigger = picker
                .configure(|menu| {
                    menu.disabled(form.saving || form.account_lookup.is_some())
                        .menu_width(320.0)
                        .search_placeholder("Search accounts or paste an ID")
                        .footer(actions.child(lookup))
                })
                .build(k, layer);
            return col().w_full().child(control_row(field_label(field, k), trigger)).children(
                shown().map(|label| text(label).font(k.ty.text_small).color(k.c.text_base).wrap()),
            );
        }
        let create = field.key.clone();
        let footer = actions.child(
            Button::new("Create secret")
                .variant(ButtonVariant::Ghost)
                .on_press(move |s: &mut AppState| s.open_module_secret(create.clone()))
                .build(k),
        );
        picker = picker.configure(|menu| menu.footer(footer));
    }
    picker.build(k, layer)
}

/// The options available now, in the saved order, with arrows to move them.
fn order_list(s: &AppState, field: &ModuleField, choices: &[ModuleChoice], k: &Kit) -> El {
    if choices.is_empty() {
        return text("None set up").font(k.ty.text_small).color(k.c.text_muted);
    }
    // Saved options that aren't available now keep their place in the list.
    let mut order = s.settings.module_form.list(&field.key);
    for choice in choices {
        if !order.contains(&choice.id) {
            order.push(choice.id.clone());
        }
    }
    let shown: Vec<(usize, &ModuleChoice)> = order
        .iter()
        .enumerate()
        .filter_map(|(at, id)| Some((at, choices.iter().find(|c| c.id == *id)?)))
        .collect();
    let mut list = col().w_full().gap(2.0);
    for (i, (at, choice)) in shown.iter().enumerate() {
        let arrow = |icon, name: &str, other: Option<&(usize, &ModuleChoice)>| {
            let (key, mut moved) = (field.key.clone(), order.clone());
            if let Some((other, _)) = other {
                moved.swap(*at, *other);
            }
            IconButton::new(icon)
                .variant(IconButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .label(format!("Move {} {name}", choice.label))
                .disabled(other.is_none())
                .on_press(move |s: &mut AppState| {
                    let value = Some(ModuleValue::List(moved.clone()));
                    s.settings.module_form.values.insert(key.clone(), value);
                })
                .build(k)
                .key(format!("move-{name}-{}", choice.id))
        };
        let up = arrow(&icons::CHEVRON_UP, "up", i.checked_sub(1).and_then(|i| shown.get(i)));
        let down = arrow(&icons::CHEVRON_DOWN, "down", shown.get(i + 1));
        list = list.child(
            row()
                .key(format!("choice-{}", choice.id))
                .w_full()
                .min_h(36.0)
                .center_y()
                .gap(4.0)
                .child(
                    text(format!("{}. {}", i + 1, choice.label))
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .min_w(0.0)
                        .truncate(),
                )
                .child(up)
                .child(down),
        );
    }
    list
}

/// A list's entries as chips inside its box, with the next one typed after them.
fn list_box(s: &AppState, field: &ModuleField, k: &Kit) -> El {
    let form = &s.settings.module_form;
    let items = form.list(&field.key);
    let edit = form.edits.get(&field.key).cloned().unwrap_or_default();
    let focused = edit.focused;

    let mut wrap = TextField::textbox_container(row())
        .w_full()
        .min_h(36.0)
        .flex_wrap()
        .center_y()
        .gap(4.0)
        .padding(5.0)
        .radius(18.0)
        .fill(k.c.bg_base);
    for item in &items {
        let (key, gone) = (field.key.clone(), item.clone());
        wrap = wrap.child(
            row()
                .key(format!("chip-{item}"))
                .h(24.0)
                .shrink()
                .min_w(0.0)
                .center_y()
                .gap(2.0)
                .pl(10.0)
                .pr(4.0)
                .radius(12.0)
                .fill(k.c.layer_03)
                .child(
                    text(item)
                        .font(k.ty.text_small)
                        .color(k.c.text_base)
                        .shrink()
                        .min_w(0.0)
                        .truncate(),
                )
                .child(
                    el().role("button")
                        .label(format!("Remove {item} from {}", field.label))
                        .focusable(true)
                        .size(18.0, 18.0)
                        .center()
                        .radius(9.0)
                        .hover_fill(k.c.hover)
                        .on_press(move |s: &mut AppState| {
                            let form = &mut s.settings.module_form;
                            let mut items = form.list(&key);
                            items.retain(|x| *x != gone);
                            form.values.insert(key.clone(), Some(ModuleValue::List(items)));
                        })
                        .child(icon(&icons::CLOSE, 11.0).color(k.c.icon_muted)),
                ),
        );
    }

    let keys = [(); 5].map(|()| field.key.clone());
    let [edit_key, change_key, submit_key, blur_key, back_key] = keys;
    let input = TextInput::new(format!("module-{}", field.key), &edit)
        .plain()
        .width(None)
        .height(24.0)
        .label(&field.label)
        .placeholder(if items.is_empty() { "Add..." } else { "" })
        .on_edit(move |s: &mut AppState| {
            s.settings.module_form.edits.entry(edit_key.clone()).or_default()
        })
        .on_change(move |s: &mut AppState, _| {
            let form = &mut s.settings.module_form;
            let typed = form.edits.get(&change_key).map_or("", |e| &e.text);
            if typed.contains(|c: char| c == ',' || c.is_whitespace()) {
                form.add_typed(&change_key);
            }
        })
        .on_submit(move |s: &mut AppState, _| s.settings.module_form.add_typed(&submit_key))
        .on_blur(move |s: &mut AppState, _| s.settings.module_form.add_typed(&blur_key))
        .on_key(move |s: &mut AppState, ev, _| {
            let form = &mut s.settings.module_form;
            if ev.key != Key::Backspace || form.edits.get(&back_key).is_some_and(|e| !e.text.is_empty()) {
                return false;
            }
            let mut items = form.list(&back_key);
            items.pop();
            form.values.insert(back_key.clone(), Some(ModuleValue::List(items)));
            true
        })
        .build(k);
    wrap = wrap.child(el().grow(1.0).min_w(96.0).child(input.key(format!("module-list-{}", field.key))));
    if focused {
        wrap.outline(1.0, -1.0, k.c.border_focus)
    } else {
        k.elevate(wrap, k.elevation.input())
    }
}
