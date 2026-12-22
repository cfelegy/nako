#![forbid(unsafe_code)]

pub mod models;
pub use models::{manage_presets_dialog, presets_list};
pub mod modules;
pub use modules::module_dialog;

use nako_client_backend_types::{BackendCmd, Setting};
use nako_client_config::ThemePref;
use nako_client_ui_common::icons;
use nako_client_model::{build_commit, build_kind, is_semver_core};
use nako_client_state::{AppState, Feedback, SettingsPage};
use nako_client_ui_common::{is_phone, page_header, page_header_with_back, skeleton};
use nako_rune_ui::TextInput;
use rune::{Color, Cx, El, Icon, ScrollSpec, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit,
    SegmentedControl, scroll_bar,
};
#[cfg(not(target_arch = "wasm32"))]
use rune_kit::Switch;

const NAV_GROUPS: &[(&str, &[(SettingsPage, &Icon)])] = &[
    (
        "App",
        &[
            (SettingsPage::General, &icons::SLIDERS_HORIZONTAL),
            (SettingsPage::Notifications, &icons::BELL),
            (SettingsPage::Account, &icons::USER),
            (SettingsPage::Connections, &icons::MESSAGE_SQUARE),
            (SettingsPage::Users, &icons::USERS),
        ],
    ),
    (
        "Nako",
        &[
            (SettingsPage::Models, &icons::SPARKLES),
            (SettingsPage::Errors, &icons::CIRCLE_ALERT),
            (SettingsPage::Performance, &icons::GAUGE),
            (SettingsPage::Usage, &icons::CHART_LINE),
            (SettingsPage::Context, &icons::LIBRARY),
            (SettingsPage::Providers, &icons::PLUG),
            (SettingsPage::Secrets, &icons::KEY_ROUND),
            (SettingsPage::Mcp, &icons::BLOCKS),
            (SettingsPage::Modules, &icons::PUZZLE),
        ],
    ),
    (
        "Machines",
        &[
            (SettingsPage::Environments, &icons::BOXES),
        ],
    ),
];

pub fn view(
    s: &AppState,
    page: SettingsPage,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
    render_extra_page: impl FnOnce(&AppState, SettingsPage, &Kit, bool, &mut Vec<El>) -> Option<El>,
) -> El {
    let phone = is_phone(cx);
    let safe = cx.safe_area();
    let show_detail = !phone || s.settings_mobile_detail;

    let mut trailing = Vec::new();
    if show_detail {
        trailing.push(
            IconButton::new(&icons::REFRESH)
                .variant(IconButtonVariant::Ghost)
                .label("Refresh settings page")
                .on_press(move |s: &mut AppState| s.load_settings_page(page, true))
                .build(k)
                .key("settings-refresh-btn"),
        );
    }

    let reading_doc = page == SettingsPage::Context && s.docs.active_doc_id.is_some();

    let top = if phone && s.settings_mobile_detail {
        if reading_doc {
            page_header_with_back(
                "settings-header",
                s.active_doc_title().unwrap_or("Context"),
                s,
                k,
                cx,
                Some(|s: &mut AppState| s.close_context_doc()),
                trailing,
            )
        } else {
            page_header_with_back(
                "settings-header",
                page.label(),
                s,
                k,
                cx,
                Some(|s: &mut AppState| s.settings_mobile_detail = false),
                trailing,
            )
        }
    } else {
        page_header("settings-header", "Settings", s, k, cx, trailing)
    };

    if phone && !s.settings_mobile_detail {
        return col()
            .key("settings-view")
            .grow(1.0)
            .min_w(0.0)
            .min_h(0.0)
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .child(top)
            .child(nav_rail(s, page, k, true, safe[2]));
    }

    let pad_x = if phone { 16.0 } else { 24.0 };
    let mut content_col = col()
        .w_full()
        .gap(10.0)
        .px(pad_x)
        .pt(8.0)
        .pb(28.0 + safe[2]);
    if page != SettingsPage::Context {
        content_col = content_col.max_w(576.0);
    }

    if page == SettingsPage::Environments {
        let mut header = row().w_full().center_y().justify_between();
        if !phone {
            header = header.child(text(page.label()).font(k.ty.body_medium).color(k.c.text_base));
        }
        content_col = content_col.child(header.child(
            TextInput::new("settings-environment-filter", &s.settings.environment_filter)
                .width((!phone).then_some(178.0))
                .leading_icon(&icons::SEARCH)
                .placeholder("Search all")
                .label("Search all environments")
                .on_edit(|s: &mut AppState| &mut s.settings.environment_filter)
                .build(k),
        ));
    } else if !phone && page != SettingsPage::Users && !reading_doc {
        content_col = content_col.child(
            text(page.label())
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .pb(6.0),
        );
    }

    if let Some(error) = &s.settings.page_error {
        content_col = content_col.child(inline_error(error, k));
    }

    let page_body = render_extra_page(s, page, k, phone, layer).unwrap_or_else(|| match page {
        SettingsPage::General => general_page(s, k),
        SettingsPage::Notifications => notifications_page(s, k),
        SettingsPage::Account => account_page(s, k),
        SettingsPage::Models => models::view(s, k, layer),
        SettingsPage::Modules => modules::modules_page(s, k),
        _ => col().w_full(),
    });
    content_col = content_col.child(page_body.key(format!("settings-page-{}", page.label())));

    let viewport = col()
        .key("settings-body-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(content_col);

    let mut scroller = scroll_bar(k, "settings-body-area", "settings-body-scroll", viewport)
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h_full();
    if !phone {
        scroller = scroller.border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base);
    }

    let body = if phone {
        scroller
    } else {
        row()
            .grow(1.0)
            .min_h(0.0)
            .w_full()
            .child(nav_rail(s, page, k, false, safe[2]))
            .child(scroller)
    };

    col()
        .key("settings-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top)
        .child(body)
}

fn nav_rail(
    s: &AppState,
    active_page: SettingsPage,
    k: &Kit,
    phone: bool,
    safe_bottom: f32,
) -> El {
    let show_envs = s
        .me
        .as_ref()
        .and_then(|m| m.environments)
        .unwrap_or(true);
    let mut rail = col().w_full().gap(2.0).px(8.0).pt(4.0).pb(24.0 + safe_bottom);

    let visible = |page| s.settings_allowed(page) && (page != SettingsPage::Environments || show_envs);
    for &(group_label, items) in NAV_GROUPS {
        if !items.iter().any(|&(page, _)| visible(page)) {
            continue;
        }
        rail = rail.child(
            text(group_label)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .px(8.0)
                .pt(10.0)
                .pb(3.0),
        );
        for &(page, glyph) in items {
            if !visible(page) {
                continue;
            }
            let active = !phone && page == active_page;
            let mut item_row = row()
                .key(format!("snav-{page:?}"))
                .role("button")
                .label(page.label())
                .focusable(true)
                .w_full()
                .center_y()
                .gap(10.0)
                .px(8.0)
                .py(if phone { 10.0 } else { 7.0 })
                .radius(6.0)
                .fill(if active {
                    k.c.layer_03
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                    if page == SettingsPage::Context {
                        s.close_context_doc();
                    }
                    s.open_settings(page, tx);
                })
                .child(
                    icon(glyph, 15.0).color(if active {
                        k.c.text_base
                    } else {
                        k.c.icon_muted
                    }),
                )
                .child(
                    text(page.label())
                        .font(k.ty.ui)
                        .color(if active {
                            k.c.text_base
                        } else {
                            k.c.text_muted
                        })
                        .grow(1.0)
                        .truncate(),
                );
            if phone {
                item_row = item_row.child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_faint));
            }
            rail = rail.child(item_row);
        }
    }

    let viewport = col()
        .key("settings-nav-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(rail);

    // Transparent flat nav rail (divider is on content section).
    let nav = col()
        .key("settings-nav")
        .min_h(0.0)
        .child(viewport);
    if phone {
        nav.grow(1.0).w_full()
    } else {
        nav.w(208.0).h_full()
    }
}

pub use nako_client_ui_common::settings_ui::{action_button, action_error, control_row, form_error, inline_error, kv_row, section_heading, setting_row};

fn save_name(s: &mut AppState, tx: &mut rune::Tx) {
    let name = s.settings.name_input.text.trim().to_owned();
    if name.is_empty() || matches!(s.settings.feedback.get(&Setting::Name), Some(Feedback::Pending)) {
        return;
    }
    if s.demo_mode {
        s.apply_name_saved(name, tx);
    } else {
        s.settings.feedback.insert(Setting::Name, Feedback::Pending);
        s.send_cmd(BackendCmd::SetName { name });
    }
}

fn server_row(s: &AppState, k: &Kit) -> El {
    let mut controls = row().grow(1.0).min_w(0.0).justify_end().center_y().gap(6.0);
    if s.settings.editing_server {
        controls = controls
            .child(el().grow(1.0).min_w(0.0).child(
                TextInput::new("settings-server-input", &s.settings.server_input)
                    .width(None)
                    .label("Portal server URL")
                    .input_mode(rune::InputMode::Url)
                    .on_edit(|s: &mut AppState| &mut s.settings.server_input)
                    .on_change(|s, _| s.settings.page_error = None)
                    .on_submit(AppState::save_server)
                    .build(k),
            ))
            .child(
                IconButton::new(&icons::CLOSE)
                    .variant(IconButtonVariant::Ghost)
                    .label("Cancel server edit")
                    .on_press(|s: &mut AppState| {
                        s.settings.editing_server = false;
                        s.settings.page_error = None;
                    })
                    .build(k),
            )
            .child(
                IconButton::new(&icons::CHECK)
                    .variant(IconButtonVariant::Ghost)
                    .label("Change server")
                    .on_press(AppState::save_server)
                    .build(k),
            );
    } else {
        controls = controls
            .child(text(s.origin_str()).font(k.ty.mono).color(k.c.text_base).min_w(0.0).truncate())
            .child(
                IconButton::new(&icons::PENCIL)
                    .variant(IconButtonVariant::Ghost)
                    .label("Edit portal server")
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                        s.settings.server_input = rune::TextEdit::new(s.origin_str());
                        s.settings.editing_server = true;
                        tx.focus_when_shown("settings-server-input", false);
                    })
                    .build(k),
            );
    }
    control_row(text("Portal server").font(k.ty.text_small).color(k.c.text_muted), controls)
}

fn build_row(s: &AppState, k: &Kit) -> El {
    let Some(agent) = &s.agent else {
        return kv_row("Nako build", "disconnected", k);
    };
    let version = agent.version.as_str();
    let repo = env!("CARGO_PKG_REPOSITORY");
    let release = version.strip_prefix(['v', 'V']).unwrap_or(version);
    let (label, value, kind, url) = if let Some(sha) = build_commit(version) {
        let channel = build_kind(version).unwrap_or("Local").trim_end_matches(" build");
        (format!("{channel} {}", &sha[..7]), sha, "commit", format!("{repo}/commit/{sha}"))
    } else if is_semver_core(release) {
        let tag = format!("v{release}");
        (tag, release, "release", format!("{repo}/releases/tag/v{release}"))
    } else {
        return kv_row("Nako build", version, k);
    };
    let value = value.to_owned();
    let copy_icon = if s.settings.build_copy.is_copied() {
        icon(&icons::CHECK, 14.0).color(k.c.success.icon)
    } else {
        icon(&icons::COPY, 14.0).color(k.c.icon_muted)
    };
    let controls = row().center_y()
        .child(
            Button::new(label)
                .help(format!("Copy {kind}"))
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .trailing(copy_icon)
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                    tx.copy(value.clone());
                    s.settings.build_copy.trigger_tx(1.5, tx);
                    tx.announce("Copied", rune::LiveRegion::Polite);
                })
                .build(k),
        )
        .child(
            IconButton::new(&icons::EXTERNAL)
                .variant(IconButtonVariant::Ghost)
                .control_size(ControlSize::Regular)
                .label(format!("Open {kind} on GitHub"))
                .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                    let _ = tx.open_url(&url);
                })
                .build(k),
        );
    control_row(text("Nako build").font(k.ty.text_small).color(k.c.text_muted), controls)
}

fn general_page(s: &AppState, k: &Kit) -> El {
    let theme_idx = match s.config.theme {
        ThemePref::System => 0,
        ThemePref::Light => 1,
        ThemePref::Dark => 2,
    };
    let theme_seg = SegmentedControl::new(&["system", "light", "dark"], Some(theme_idx))
        .label("Theme")
        .fit()
        .on_pick(|s: &mut AppState, i, _| {
            let pref = match i {
                1 => ThemePref::Light,
                2 => ThemePref::Dark,
                _ => ThemePref::System,
            };
            s.set_theme(pref);
        })
        .build(k);

    let feedback = s.settings.feedback.get(&Setting::Name);
    let name_control = row()
        .center_y()
        .gap(6.0)
        .child(
            el().w(180.0).child(
                TextInput::new("settings-name-input", &s.settings.name_input)
                    .width(None)
                    .placeholder("for the greeting")
                    .label("Your name")
                    .on_edit(|s: &mut AppState| &mut s.settings.name_input)
                    .read_only(matches!(feedback, Some(Feedback::Pending)))
                    .on_change(|s: &mut AppState, _| { s.settings.feedback.remove(&Setting::Name); })
                    .on_submit(save_name)
                    .build(k),
            ),
        )
        .child(
            action_button("Save", ButtonVariant::Neutral, feedback, k)
                .on_press(save_name)
                .build(k),
        );

    col()
        .w_full()
        .gap(6.0)
        .child(setting_row("Theme", k, theme_seg))
        .child(setting_row("Your name", k, name_control))
        .children(action_error(feedback, k))
        .child(section_heading("Server & client", k))
        .child(server_row(s, k))
        .children(s.owner().then(|| build_row(s, k)))
        .child(
            row()
                .w_full()
                .pt(6.0)
                .child(
                    Button::new("Sign out")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(AppState::sign_out)
                        .build(k),
                ),
        )
}

#[cfg(target_arch = "wasm32")]
fn notifications_page(s: &AppState, k: &Kit) -> El {
    let feedback = s.settings.feedback.get(&Setting::Notifications);
    use nako_client_auth::web_push::{PushState, push_state};
    let status = |label: &str| text(label).font(k.ty.text_small).color(k.c.text_muted);
    let state = match (push_state(), feedback) {
        (PushState::On, Some(Feedback::Error(_))) => PushState::Off,
        (state, _) => state,
    };
    let control = match state {
        PushState::On if matches!(feedback, Some(Feedback::Done(_))) => {
            icon(&icons::CHECK, 16.0).color(k.c.success.icon)
        }
        PushState::On => status("On"),
        PushState::Blocked => status("Blocked in your browser"),
        PushState::Unsupported => status("Not available in this browser"),
        PushState::Off => action_button("Turn on", ButtonVariant::Neutral, feedback, k)
            .on_press(|s: &mut AppState| {
                s.settings.feedback.insert(Setting::Notifications, Feedback::Pending);
                s.send_cmd(BackendCmd::EnablePush);
            })
            .build(k),
    };
    col()
        .w_full()
        .gap(8.0)
        .child(setting_row("Notifications", k, control))
        .children(action_error(feedback, k))
}

#[cfg(not(target_arch = "wasm32"))]
fn notifications_page(s: &AppState, k: &Kit) -> El {
    let feedback = s.settings.feedback.get(&Setting::Notifications);
    let (label, about) = if cfg!(target_os = "android") {
        (
            "Notifications",
            "Alerts when a chat finishes or needs you, and an alarm when something can't wait.",
        )
    } else {
        (
            "Desktop alerts",
            "Show OS alerts when a turn finishes or needs approval while unfocused.",
        )
    };
    let toggle = Switch::new(s.config.notifications)
        .label(label)
        .hide_label()
        .on_toggle(|s: &mut AppState| s.set_notifications(!s.config.notifications))
        .build(k);

    let base = col()
        .w_full()
        .gap(8.0)
        .child(setting_row(label, k, toggle))
        .child(
            text(about)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap(),
        );

    #[cfg(target_os = "android")]
    let base = if s.config.notifications {
        base.child(
            row().pt(6.0).child(
                action_button("Test alarm", ButtonVariant::Neutral, feedback, k)
                    .on_press(|s: &mut AppState| {
                        s.settings.feedback.insert(Setting::Notifications, Feedback::Pending);
                        s.send_cmd(BackendCmd::TestWake);
                    })
                    .build(k),
            ),
        )
    } else {
        base
    };

    #[cfg(not(target_os = "android"))]
    let base = base.child(
        row().pt(6.0).child(
            action_button("Send test notification", ButtonVariant::Neutral, feedback, k)
                .on_press(|s: &mut AppState, tx: &mut rune::Tx| {
                    let note = rune_notify::Notification::new("nako-test", "Nako Desktop")
                        .body("Native notifications are working.")
                        .sound(true);
                    let result = rune_notify::post(&note).then_some(())
                        .ok_or_else(|| "Desktop notification was not delivered".to_owned());
                    s.setting_result(Setting::Notifications, result, tx);
                })
                .build(k),
        ),
    );

    base.children(action_error(feedback, k))
}

fn account_page(s: &AppState, k: &Kit) -> El {
    #[cfg(not(target_arch = "wasm32"))]
    let browser_url = format!("{}/#/settings/account", s.origin_str());

    let mut list = col().w_full().gap(4.0);
    if !s.settings.passkeys_loaded && !s.demo_mode {
        list = list.child(skeleton::list_rows(2, false, k));
    } else if s.settings.passkeys.is_empty() {
        list = list.child(
            text("No passkeys registered.")
                .font(k.ty.text_small)
                .color(k.c.text_muted),
        );
    } else {
        for pk in &s.settings.passkeys {
            let pid = pk.id.clone();
            let is_current = pk.current;
            let mut left = row()
                .center_y()
                .gap(8.0)
                .grow(1.0)
                .min_w(0.0)
                .child(icon(&icons::KEY_ROUND, 14.0).color(k.c.icon_muted))
                .child(text(&pk.label).font(k.ty.ui).color(k.c.text_base).truncate());
            if is_current {
                left = left.child(
                    Badge::new("this device")
                        .variant(BadgeVariant::Subtle)
                        .build(k),
                );
            }
            let mut item = row()
                .w_full()
                .min_h(36.0)
                .center_y()
                .gap(8.0)
                .child(left);
            if !is_current {
                item = item.child(
                    Button::new("Remove")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(move |s: &mut AppState| {
                            s.settings.passkeys.retain(|x| x.id != pid);
                            s.send_cmd(BackendCmd::RemovePasskey { id: pid.clone() });
                        })
                        .build(k),
                );
            }
            list = list.child(item);
        }
    }

    let add = Button::new("Add passkey")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small);
    #[cfg(target_arch = "wasm32")]
    let add = add.on_press(|s: &mut AppState| {
        s.send_cmd(BackendCmd::PasskeyCreate { origin: s.origin_str(), setup: None });
    });
    #[cfg(not(target_arch = "wasm32"))]
    let add = add.on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
        let _ = tx.open_url(&browser_url);
    });
    col()
        .w_full()
        .gap(6.0)
        .child(text("Session").font(k.ty.small).color(k.c.text_muted))
        .children(s.me.as_ref().and_then(|me| me.role).map(|role| {
            kv_row("Role", nako_client_ui_common::settings_ui::role_label(role), k)
        }))
        .child(setting_row(
            "Sign out of this device",
            k,
            Button::new("Sign out")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(AppState::sign_out)
                .build(k),
        ))
        .child(section_heading("Passkeys", k))
        .child(row().w_full().justify_end().child(add.build(k)))
        .child(list)
        .children(s.owner().then(|| nakopass(s, k)))
}

fn nakopass(s: &AppState, k: &Kit) -> El {
    let Some(configured) = s.settings.master_configured else { return el() };
    let mut section = col().w_full().gap(10.).child(section_heading("Nakopass", k));
    let feedback = s.settings.feedback.get(&Setting::MasterPassword);
    if !s.settings.master_editing {
        return section.child(setting_row(
            "Master password", k,
            action_button(if configured { "Change" } else { "Set up" }, ButtonVariant::Neutral, feedback, k)
                .on_press(|s: &mut AppState| s.edit_master_password(true))
                .build(k),
        ));
    };
    let pending = matches!(feedback, Some(Feedback::Pending));
    for (i, field) in s.settings.master_fields.iter().enumerate().skip(if configured { 0 } else { 1 }) {
        let label = match i {
            0 => "Current master password",
            1 if configured => "New master password",
            1 => "Master password",
            _ => "Confirm master password",
        };
        section = section.child(col().gap(6.)
            .child(text(label).font(k.ty.text_small).color(k.c.text_base))
            .child(TextInput::new(format!("master-{i}"), field)
                .label(label)
                .placeholder(if i == 1 { "At least 15 characters" } else { label })
                .secure().large().width(None).disabled(pending)
                .on_edit(move |s: &mut AppState| &mut s.settings.master_fields[i])
                .on_submit(|s, _| s.save_master_password())
                .build(k)));
    }
    section.children(action_error(feedback, k))
        .child(text(if configured { "Changing this locks all nakopass clients." } else { "Use this password to unlock nakopass on all your devices." })
            .font(k.ty.small).color(k.c.text_muted).wrap())
        .child(row().justify_end().gap(8.)
            .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(pending)
                .on_press(|s: &mut AppState| s.edit_master_password(false)).build(k))
            .child(Button::new(if configured { "Change password" } else { "Set password" })
                .variant(ButtonVariant::Submit).disabled(pending)
                .on_press(AppState::save_master_password).build(k)))
}
