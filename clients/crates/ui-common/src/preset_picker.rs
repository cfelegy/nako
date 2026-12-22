use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{ModelRoute, ModelSelection};
use crate::icons;
use nako_client_model::{ModelPreset, ModelProvider, model_provider_key};
use nako_client_state::{ActivePopover, ActiveRoute, AppState, SettingsPage, short_model_name};
use nako_rune_ui::TextInput;
use rune::{Color, El, ScrollSpec, TextEdit, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit};

pub fn connect_provider(k: &Kit) -> El {
    Button::new("Connect a provider")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .leading(icon(&icons::PLUG, 13.0).color(k.c.icon_base))
        .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
            s.open_settings(SettingsPage::Providers, tx)
        })
        .build(k)
        .key("connect-provider")
}

pub struct PresetPickerReset {
    pub key: &'static str,
    pub label: &'static str,
    pub on_press: Box<dyn Fn(&mut AppState) + 'static>,
}

pub struct PresetPickerConfig<'a> {
    pub width: f32,
    pub input_key: &'static str,
    pub row_key_prefix: &'static str,
    pub filter: &'a TextEdit,
    pub edit_filter: fn(&mut AppState) -> &mut TextEdit,
    pub active_preset_id: Option<&'a str>,
    pub providers: Option<&'a [ModelProvider]>,
    pub reset: Option<PresetPickerReset>,
    pub show_manage: bool,
    pub on_pick: fn(&mut AppState, &ModelPreset),
}

/// Renders a preset's icon glyph (star vector for `*`/`★`/`star`, or trimmed emoji/text).
pub fn preset_icon_el(raw: &str, k: &Kit) -> Option<El> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if matches!(trimmed, "*" | "★" | "star") {
        Some(
            el().size(15.0, 15.0)
                .center()
                .child(icon(&icons::STAR_FILLED, 12.0).color(k.c.warning.fg)),
        )
    } else {
        Some(
            el().size(15.0, 15.0)
                .center()
                .child(text(trimmed).font(k.ty.text_small).color(k.c.text_base)),
        )
    }
}

/// Renders the compact single-line preset menu body (flush top search + single-line rows with
/// right-aligned model details + optional inset divider and "Manage presets" menu action).
pub fn body(s: &AppState, k: &Kit, cfg: PresetPickerConfig<'_>) -> El {
    let show_models = !s.owner();
    let providers = if show_models {
        if !matches!(
            s.popover,
            ActivePopover::ModelPicker | ActivePopover::DefaultModelPicker
        ) {
            return el();
        }
        // Session choices don't carry a catalog.
        s.default_model
            .as_ref()
            .and_then(|m| m.providers.as_deref())
    } else {
        cfg.providers
    };
    let mut search = TextInput::new(cfg.input_key, cfg.filter)
        .plain()
        .width(None)
        .height(36.0)
        .text_style(k.ty.text_xsmall)
        .placeholder(if show_models {
            "Search models and presets..."
        } else {
            "Search presets..."
        })
        .label(if show_models {
            "Filter models and presets"
        } else {
            "Filter presets"
        })
        .leading(icon(&icons::SEARCH, 13.0).color(k.c.icon_faint))
        .on_edit(cfg.edit_filter);

    if let Some(reset) = cfg.reset {
        let on_reset = reset.on_press;
        search = search.trailing(
            el().key(reset.key)
                .role("button")
                .label(reset.label)
                .focusable(true)
                .px(6.0)
                .py(3.0)
                .radius(5.0)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| on_reset(s))
                .child(text("use default").font(k.ty.small).color(k.c.text_muted)),
        );
    }

    let search_bar = el()
        .w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(search.build(k).key(cfg.input_key));

    let query = cfg.filter.text.trim().to_ascii_lowercase();
    let matching: Vec<&ModelPreset> = s
        .model_picks
        .presets
        .iter()
        .filter(|p| {
            query.is_empty()
                || p.name.to_ascii_lowercase().contains(&query)
                || p.pick.model.to_ascii_lowercase().contains(&query)
                || p.details().to_ascii_lowercase().contains(&query)
                || p.compact_details().to_ascii_lowercase().contains(&query)
        })
        .collect();

    let name_max_w = (cfg.width * 0.44).clamp(96.0, 136.0);
    let mut list = col()
        .w_full()
        .max_h(224.0)
        .gap(2.0)
        .scroll(ScrollSpec::default());

    let (favorites, models) = if show_models {
        model_rows(s, k, providers.unwrap_or_default(), &query)
    } else {
        Default::default()
    };
    if matching.is_empty() && favorites.is_empty() && models.is_empty() {
        let empty = if show_models {
            "No matching models or presets."
        } else if s.model_picks.presets.is_empty() {
            "No presets yet."
        } else {
            "No preset matches."
        };
        list = list.child(
            el().w_full()
                .px(8.0)
                .py(10.0)
                .center()
                .child(text(empty).font(k.ty.text_xsmall).color(k.c.text_muted)),
        );
    } else {
        list = list.children(favorites);
        for preset in matching {
            let active = cfg.active_preset_id == Some(preset.id.as_str());
            let available = providers.is_none_or(|provs| {
                let key = model_provider_key(&preset.pick.provider);
                provs.iter().any(|prov| {
                    model_provider_key(&prov.provider) == key
                        && prov.models.iter().any(|m| m == &preset.pick.model)
                })
            });
            let meta = if available {
                preset.compact_details()
            } else {
                "Unavailable".to_owned()
            };
            let mut item = row()
                .key(format!("{}{}", cfg.row_key_prefix, preset.id))
                .role("button")
                .label(&preset.name)
                .focusable(available)
                .w_full()
                .h(34.0)
                .center_y()
                .gap(7.0)
                .px(8.0)
                .radius(6.0)
                .fill(if active {
                    k.c.pressed
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(if !available {
                    Color::TRANSPARENT
                } else if active {
                    k.c.pressed
                } else {
                    k.c.hover
                });

            if let Some(glyph) = preset_icon_el(&preset.icon, k) {
                item = item.child(glyph);
            }

            item = item
                .child(
                    text(&preset.name)
                        .font(k.ty.text_small_medium)
                        .color(if available {
                            k.c.text_base
                        } else {
                            k.c.text_faint
                        })
                        .max_w(name_max_w)
                        .truncate(),
                )
                .child(
                    row()
                        .grow(1.0)
                        .min_w(0.0)
                        .justify_end()
                        .child(
                            text(meta)
                                .font(k.ty.small)
                                .color(if !available {
                                    k.c.text_faint
                                } else if active {
                                    k.c.text_muted
                                } else {
                                    k.c.text_faint
                                })
                                .shrink()
                                .min_w(0.0)
                                .truncate(),
                        ),
                )
                .child(
                    el().size(14.0, 14.0)
                        .center()
                        .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base))),
                );

            if available {
                let p_clone = preset.clone();
                let on_pick = cfg.on_pick;
                item = item.on_press(move |s: &mut AppState| on_pick(s, &p_clone));
            }
            list = list.child(item);
        }
    }

    let mut menu_body = col()
        .w_full()
        .padding(5.0)
        .gap(2.0)
        .child(list.children(models));

    if cfg.show_manage {
        menu_body = menu_body
            .child(
                el().w_full()
                    .px(6.0)
                    .py(3.0)
                    .child(el().w_full().h(1.0).fill(k.c.border_base)),
            )
            .child(
                row()
                    .key("mp-manage-presets")
                    .role("button")
                    .label("Manage presets")
                    .focusable(true)
                    .w_full()
                    .h(30.0)
                    .center_y()
                    .gap(7.0)
                    .px(8.0)
                    .radius(6.0)
                    .hover_fill(k.c.hover)
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                        s.open_settings(SettingsPage::Models, tx);
                    })
                    .child(icon(&icons::SLIDERS_HORIZONTAL, 13.0).color(k.c.icon_muted))
                    .child(
                        text("Manage presets")
                            .font(k.ty.text_xsmall)
                            .color(k.c.text_muted),
                    ),
            );
    }

    col().w_full().child(search_bar).child(menu_body)
}

fn model_rows(
    s: &AppState,
    k: &Kit,
    providers: &[ModelProvider],
    query: &str,
) -> (Vec<El>, Vec<El>) {
    let choice = s.active_model_choice();
    let mut favorites = Vec::new();
    let mut rows = Vec::new();
    for provider in providers {
        for model in &provider.models {
            if !model.to_ascii_lowercase().contains(query)
                && !provider.label.to_ascii_lowercase().contains(query)
            {
                continue;
            }
            let route = ModelRoute {
                provider: provider.provider.clone(),
                model: model.clone(),
                effort: None,
                speed: None,
            };
            let favorite = s.model_picks.favorites.contains(&route);
            let active = choice.as_ref().is_some_and(|m| {
                m.preset_id.is_none() && m.provider == route.provider && m.model == route.model
            });
            let group = if favorite { &mut favorites } else { &mut rows };
            group.push(model_row(s, k, route, favorite, active));
        }
    }
    (favorites, rows)
}

fn model_row(s: &AppState, k: &Kit, route: ModelRoute, favorite: bool, active: bool) -> El {
    let key = format!("model-{}-{}", route.provider, route.model);
    let pick = ModelSelection {
        provider: Some(route.provider.clone()),
        model: Some(route.model.clone()),
        ..Default::default()
    };
    let item = row()
        .key(&key)
        .role("button")
        .label(&route.model)
        .focusable(true)
        .grow(1.0)
        .min_w(0.0)
        .h(34.0)
        .center_y()
        .gap(7.0)
        .px(8.0)
        .radius(6.0)
        .fill(if active {
            k.c.pressed
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(k.c.hover)
        .on_press(move |s: &mut AppState| {
            if s.route == ActiveRoute::Settings(SettingsPage::Models) {
                s.close_popovers();
                s.send_cmd(BackendCmd::SetDefaultModel { pick: pick.clone() });
            } else {
                s.apply_chat_model_pick(pick.clone());
            }
        })
        .children(icons::provider_mark(s, &route.provider, 14.0, k))
        .child(
            text(short_model_name(&route.model))
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .grow(1.0)
                .truncate(),
        )
        .children(active.then(|| icon(&icons::CHECK, 13.0).color(k.c.icon_base)));
    let color = if favorite {
        k.c.warning.fg
    } else {
        k.c.icon_faint
    };
    let action = if favorite { "Unfavorite" } else { "Favorite" };
    let star = IconButton::from_el(icon(&icons::STAR_FILLED, 14.0).color(color))
        .variant(IconButtonVariant::Ghost)
        .label(format!("{action} {}", route.model))
        .on_press(move |s: &mut AppState| {
            s.send_cmd(BackendCmd::ToggleModelFavorite(route.clone()))
        })
        .build(k)
        .key(format!("favorite-{key}"));
    row().w_full().center_y().gap(4.0).child(item).child(star)
}
