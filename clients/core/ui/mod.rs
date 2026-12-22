use nako_client_ui_chat as chat;
use nako_client_ui_composer as composer;
use nako_client_ui_desktops::{desktop_viewer, desktops};
use nako_client_ui_dialogs as dialogs;
use nako_client_ui_docs::requests;
use nako_client_ui_files::{attachment_preview, chat_files, lightbox, video};
use nako_client_ui_settings as settings;
use nako_client_ui_settings_access as settings_access;
use nako_client_ui_settings_observability as settings_obs;
use nako_client_ui_sidebar::{connect, sidebar};

use crate::config::DEFAULT_SIDEBAR_WIDTH;
use crate::icons;
use crate::model::{AppUpdateState, short_build_label};
use crate::state::{ActiveModal, ActivePopover, ActiveRoute, AppState, Screen, SettingsPage};
use nako_client_ui_common::chrome::{needs_custom_window_controls, window_controls};
use rune::{Cx, El, Key, KeyEvent, Tx, col, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, KitCx, WindowTitlebar};
use nako_rune_ui::{PHONE_BREAKPOINT, is_phone};
use nako_rune_ui::drawer::{self, clear_excluded_rect as clear_composer_rect};

#[cfg(target_arch = "wasm32")]
fn sync_browser_theme(k: &Kit) {
    use wasm_bindgen::JsCast;

    thread_local! {
        static LAST: std::cell::Cell<Option<rune::Color>> = const { std::cell::Cell::new(None) };
    }
    let bg = k.c.bg_base;
    if LAST.replace(Some(bg)) == Some(bg) {
        return;
    }
    let Some(doc) = web_sys::window().and_then(|w| w.document()) else {
        return;
    };
    let color = &bg.hex()[..7];
    if let Ok(Some(meta)) = doc.query_selector("meta[name=theme-color]") {
        let _ = meta.set_attribute("content", color);
        let _ = meta.remove_attribute("media");
    }
    if let Some(root) = doc.document_element() {
        let style = root.unchecked_into::<web_sys::HtmlElement>().style();
        let _ = style.set_property("color-scheme", if k.dark { "dark" } else { "light" });
        let _ = style.set_property("background-color", color);
    }
}

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    cx.with_kit(&s.kit_theme, |cx| {
        let k = cx.kit();
        #[cfg(target_arch = "wasm32")]
        sync_browser_theme(&k);
        let mut layer = Vec::new();

        let updating_note = if let AppUpdateState::Installing { ref version } = s.app_update {
            let label = short_build_label(version);
            Some(format!("Installing {label}. Nako restarts when it's done."))
        } else if let Some(ref running) = s.running_server_update {
            let label = running
                .to
                .as_deref()
                .map(short_build_label)
                .unwrap_or_else(|| "the update".to_owned());
            Some(format!(
                "Installing {label}. Nako comes back when it's done."
            ))
        } else {
            None
        };

        let body = if let Some(ref note) = updating_note {
            updating_screen(note, &k, cx)
        } else {
            match s.screen {
                Screen::Connect => connect::connect_screen(s, &k, cx),
                Screen::SignIn => connect::signin_screen(s, &k, cx),
                Screen::Main => main_shell(s, &k, cx, &mut layer),
                Screen::ApproveDesktop => connect::approve_desktop_screen(s, &k, cx),
            }
        };

        if updating_note.is_none() {
            build_all_dialogs(s, &k, cx, &mut layer);
        }

        let root = col()
            .key("nako-root")
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .on_key_preview(handle_global_keys)
            .child(body)
            .children(chat_files::floating_preview(s, &k, cx));

        rune_kit::root(root, layer).on_paste_content(|s: &mut AppState, content, _| {
            if s.can_paste_attachment() {
                s.handle_clipboard_paste(content);
            }
        })
    })
}

pub fn handle_global_keys(s: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if matches!(s.modal, ActiveModal::DesktopViewer) {
        return s.viewer_key(ev, tx);
    }
    let cmd_char = match &ev.key {
        Key::Command(c) => Some(c.to_ascii_lowercase()),
        Key::Text(ch) if ev.mods.primary() => ch.chars().next().map(|c| c.to_ascii_lowercase()),
        _ => None,
    };
    if let Some(ch) = cmd_char {
        match ch {
            'k' if s.screen == Screen::Main => {
                if matches!(s.modal, ActiveModal::Search) {
                    s.close_modal();
                } else {
                    s.open_search();
                }
                return true;
            }
            'b' if s.screen == Screen::Main => {
                toggle_chats(s, tx);
                return true;
            }
            'n' if s.screen == Screen::Main => {
                s.open_new_chat(tx);
                return true;
            }
            'f' if s.screen == Screen::Main && matches!(s.modal, ActiveModal::None)
                && s.route == ActiveRoute::Settings(SettingsPage::Context)
                && s.docs.active_doc_id.is_none() => {
                tx.focus("settings-context-text", true);
                return true;
            }
            'f' if s.screen == Screen::Main && matches!(s.route, ActiveRoute::Chat(_)) => {
                s.chat_find_open = !s.chat_find_open;
                s.chat_find_idx = 0;
                if s.chat_find_open {
                    tx.focus_when_shown("chat-find-input", true);
                }
                return true;
            }
            ',' if s.screen == Screen::Main => {
                s.open_settings(SettingsPage::General, tx);
                return true;
            }
            _ => {}
        }
    }
    if ev.key == Key::Escape {
        if s.dictation_is_capturing() {
            s.cancel_dictation();
            return true;
        }
        if let Some(video) = &mut s.chat_files.video && video.speed_open {
            video.speed_open = false;
            return true;
        }
        if matches!(s.popover, ActivePopover::SnoozedActions(_)) {
            s.close_popovers();
            return true;
        }
        if matches!(s.modal, ActiveModal::EditPreset(_))
            && (s.settings.preset_effort.is_open() || s.settings.preset_speed.is_open())
        {
            s.settings.preset_effort.close();
            s.settings.preset_speed.close();
            return true;
        }
        if matches!(s.modal, ActiveModal::ModuleSettings { .. })
            && let Some(open) = s.settings.module_form.pickers.values_mut().find(|p| p.is_open())
        {
            open.close();
            return true;
        }
        if !matches!(s.modal, ActiveModal::None) {
            s.close_modal();
            return true;
        }
        if s.chat_find_open {
            s.chat_find_open = false;
            return true;
        }
        if !matches!(s.popover, ActivePopover::None) {
            s.close_popovers();
            return true;
        }
        if s.chat_files.docked {
            s.set_files_docked(false, tx);
            return true;
        }
        if s.step_back_group_dock(tx) {
            return true;
        }
        if s.mobile_drawer_open {
            s.close_mobile_drawer();
            return true;
        }
    }
    false
}

// Keep at least a small desktop's worth of space for the conversation and files together.
const BOTH_SIDEBARS_WIDTH: f32 = PHONE_BREAKPOINT + DEFAULT_SIDEBAR_WIDTH;
const TOGGLE_SIZE: f32 = 24.0;

fn sidebar_toggle(k: &Kit, label: &'static str) -> El {
    IconButton::new(&icons::PANEL_LEFT)
        .variant(IconButtonVariant::Ghost)
        .side(TOGGLE_SIZE)
        .label(label)
        .on_press(toggle_chats)
        .build(k)
}

fn toggle_chats(s: &mut AppState, tx: &mut Tx) {
    if !s.chat_files.docked {
        return s.toggle_sidebar(tx);
    }
    tx.read_layout("main-shell", |s: &mut AppState, rect, tx| {
        // On compact desktops the two side panels take turns, without changing preferences.
        if rect.is_some_and(|r| r[2] < BOTH_SIDEBARS_WIDTH) {
            s.set_files_docked(false, tx);
            if s.sidebar_open {
                return;
            }
        }
        s.toggle_sidebar(tx);
    });
}

fn main_shell(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
) -> El {
    let (vw, _) = cx.window_size();
    let phone = vw < PHONE_BREAKPOINT;

    if !matches!(s.route, ActiveRoute::NewChat | ActiveRoute::Chat(_)) {
        clear_composer_rect();
    }

    let width = sidebar::width(s, vw);
    let progress = if phone { 0.0 } else { sidebar::progress(s, cx) };
    let visible = (width * progress).round();
    let right_pane = match s.route {
        ActiveRoute::Settings(page) => settings::view(s, page, k, cx, layer, render_extra_settings_page),
        ActiveRoute::Desktops => desktops::view(s, k, cx, layer),
        ActiveRoute::Requests => requests::view(s, k, cx, layer, vw - visible, composer_view),
        ActiveRoute::NewChat | ActiveRoute::Chat(_) => {
            let main_col = col()
                .key("main-column")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .h_full()
                .fill(k.c.bg_base)
                .child(chat::header(s, k, cx, layer));
            // A new chat on a wide screen puts the greeting and the composer together a little
            // above the middle; on a phone the composer stays at the
            // bottom, under the thumb.
            let main_col = if matches!(s.route, ActiveRoute::NewChat) && !phone {
                let (_, vh) = cx.window_size();
                main_col.child(chat::body(s, k, cx, layer)).child(
                    col()
                        .key("new-chat-center")
                        .grow(1.0)
                        .min_h(0.0)
                        .w_full()
                        .justify_center()
                        .pb(vh * 0.16)
                        .child(chat::empty_new_chat(s, k, false, phone))
                        .child(composer_view(s, k, cx, layer)),
                )
            } else {
                main_col
                    .child(chat::body(s, k, cx, layer))
                    .child(composer_view(s, k, cx, layer))
            };

            let mut content = row()
                .key("chat-pane")
                .grow(1.0)
                .min_w(0.0)
                .min_h(0.0)
                .w_full()
                .h_full()
                .on_drop_hover(|s: &mut AppState, hovering, _| {
                    s.drop_hover = hovering && s.can_attach();
                })
                .on_drop_file_handles(|s: &mut AppState, handles, _| {
                    s.drop_hover = false;
                    s.add_attachment_handles(handles);
                })
                .child(main_col)
                .children((!phone && s.files_open(vw)).then(|| chat_files::dock(s, k, cx)));

            if s.drop_hover {
                let overlay = col()
                    .key("drop-overlay")
                    .absolute(0.0, 0.0)
                    .w_full()
                    .h_full()
                    .center()
                    .padding(16.0)
                    .fill(k.c.bg_base.alpha(0.86))
                    .child(
                        col()
                            .w_full()
                            .h_full()
                            .center()
                            .gap(8.0)
                            .radius(14.0)
                            .border(1.5, k.c.bg_accent.alpha(0.6))
                            .child(icon(&icons::PAPERCLIP, 24.0).color(k.c.icon_accent))
                            .child(
                                text("Drop files to attach")
                                    .font(k.ty.body_medium)
                                    .color(k.c.text_base),
                            ),
                    );
                content = content.child(overlay);
            }
            content
        }
    };

    if !phone {
        drawer::reset_drawer();
        let mut split = row().key("main-shell").w_full().h_full().min_h(0.0);
        if visible > 0.0 {
            let panel = sidebar::view(s, k, cx, layer, false, width);
            split = split.child(panel.ml(visible - width));
        }
        split = split.child(right_pane);
        if progress == 1.0 {
            split = split.child(sidebar::Panel::Chats.divider(s, k, vw));
        }
        if s.files_open(vw) {
            split = split.child(sidebar::Panel::Files.divider(s, k, vw));
        }
        let insets = cx.chrome_insets();
        let label = if s.sidebar_open && sidebar::fits(s, vw) {
            "Hide chats"
        } else {
            "Show chats"
        };
        return split.child(sidebar_toggle(k, label).absolute(
            insets.leading + 12.0,
            (insets.height.max(46.0) - TOGGLE_SIZE) / 2.0,
        ));
    }

    let drawer_w = drawer::mobile_drawer_width(vw);
    let panel = sidebar::view(s, k, cx, layer, true, drawer_w);
    drawer::mobile_drawer(
        s, k, cx, "Chats", matches!(s.modal, ActiveModal::None), right_pane, panel,
    )
}

fn composer_view(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) -> El {
    composer::view(s, k, cx, layer, chat::render_mini_transcript)
}

fn render_extra_settings_page(
    s: &AppState,
    page: SettingsPage,
    k: &Kit,
    phone: bool,
    layer: &mut Vec<El>,
) -> Option<El> {
    Some(match page {
        SettingsPage::Connections => settings_access::access::connections(s, k, phone, layer),
        SettingsPage::Users => settings_access::access::users(s, k, phone),
        SettingsPage::Providers => settings_access::integrations::providers_page(s, k),
        SettingsPage::Secrets => settings_access::integrations::secrets_page(s, k),
        SettingsPage::Mcp => settings_access::integrations::mcp_page(s, k),
        SettingsPage::Environments => settings_access::integrations::environments_page(s, k, phone),
        SettingsPage::Errors => settings_obs::errors_page(s, k),
        SettingsPage::Performance => settings_obs::performance_page(s, k),
        SettingsPage::Usage => settings_obs::usage_page(s, k),
        SettingsPage::Context => settings_obs::context_page(s, k, phone, layer),
        _ => return None,
    })
}

fn build_all_dialogs(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    match &s.modal {
        ActiveModal::Access(dialog) => settings_access::access::dialog(s, dialog, k, cx, layer),
        ActiveModal::Machine(dialog) => desktops::machines::dialog(s, dialog, k, cx, layer),
        ActiveModal::ManagePresets => settings::manage_presets_dialog(s, k, cx, layer),
        ActiveModal::ModuleSettings { name } => {
            let modules = s.settings.modules.as_deref().unwrap_or_default();
            if let Some(module) = modules.iter().find(|m| m.name == *name) {
                settings::module_dialog(s, module, k, cx, layer);
            }
        }
        ActiveModal::ChatFiles => {
            if is_phone(cx) {
                chat_files::sheet(s, k, cx, layer);
            }
        }
        ActiveModal::DesktopViewer => desktop_viewer::show(s, k, cx, layer),
        ActiveModal::Video => video::fullscreen(s, k, cx, layer),
        ActiveModal::Attachment(preview) => attachment_preview::build(preview, s, k, cx, layer),
        ActiveModal::Lightbox { .. } => lightbox::build_lightbox(s, k, cx, layer),
        _ => dialogs::build_dialogs(s, k, cx, layer),
    }
}

fn updating_screen(note: &str, k: &Kit, cx: &Cx<AppState>) -> El {
    let reduced = cx.is_reduced_motion() || cx.system_reduced_motion();
    let insets = cx.chrome_insets();
    let mut top = WindowTitlebar::from_insets(insets)
        .key("updating-titlebar")
        .height(insets.height.max(40.0))
        .fill(k.c.bg_base);
    if let Some(ctrl) = window_controls(k, needs_custom_window_controls()) {
        top = top.trailing(ctrl);
    }
    col()
        .key("updating-screen")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top.build(k))
        .child(
            col()
                .grow(1.0)
                .w_full()
                .center()
                .gap(10.0)
                .px(24.0)
                .child(
                    text("Updating")
                        .font(k.ty.body_medium)
                        .color(k.c.text_base),
                )
                .child(
                    text(note)
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                )
                .child(
                    el().pt(4.0).child(chat::working_shimmer(
                        "installing…",
                        k.c.bg_base,
                        reduced,
                        k,
                    )),
                ),
        )
}
