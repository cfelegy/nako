#![forbid(unsafe_code)]

#[cfg(not(target_arch = "wasm32"))]
pub use nako_client_auth::native as auth;
pub use nako_client_api as api;
pub use nako_client_state::access;
pub use nako_client_backend as backend;
pub use nako_client_config as config;
pub use nako_client_contracts as contracts;
pub use nako_client_audio::dictation;
pub use nako_client_ui_common::icons;
pub use nako_client_links as links;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use nako_client_ui_desktops::local_dive;
pub use nako_client_state::machines;
pub use nako_client_model as model;
pub use nako_client_audio::skydive_audio;
pub use nako_client_state as state;
mod ui;
pub use nako_client_contracts::wire;
#[cfg(target_arch = "wasm32")]
pub use nako_client_auth::web_auth;
#[cfg(target_arch = "wasm32")]
pub use nako_client_auth::web_push;
#[cfg(not(target_arch = "wasm32"))]
pub use nako_client_updater as updater;
#[cfg(all(test, not(any(target_arch = "wasm32", target_os = "android"))))]
mod tests;

use crate::state::runtime::app_handle;
use crate::state::{ActiveRoute, AppState, SettingsPage};
use nako_client_demo as demo;
use nako_client_events::apply_event;
use rune::{AppSpec, TextEdit};
use std::sync::Arc;

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use crate::state::NAKO_AVATAR_PNG;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use rune::{AppHandle, Titlebar, Tray, TrayEvent, TrayIcon, TraySpec};

pub use nako_client_model::{app_version, set_app_version};

#[cfg(target_arch = "wasm32")]
pub fn set_visible_bottom(bottom: Option<f32>) {
    if let Some(app) = app_handle() {
        app.update_if(move |s, _| {
            let changed = s.visible_bottom != bottom;
            s.visible_bottom = bottom;
            changed
        });
    }
}

fn init_state() -> AppState {
    let img_waker: Arc<dyn Fn() + Send + Sync> = Arc::new(|| {
        if let Some(handle) = app_handle() {
            handle.wake();
        }
    });
    AppState::new(img_waker)
}

pub fn start_with_version(version: &'static str) {
    set_app_version(version);
    start();
}

pub fn start() {
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let _ = rune_notify::register(&rune_notify::Identity::new("bot.nako.desktop.rune", "Nako"));
    // The window, taskbar and Alt+Tab icon. macOS takes it from the app bundle instead.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let _ = rune::set_app_icon(&include_bytes!("../icons/icon.png")[..]);

    let spec = AppSpec::<AppState> {
        scenes: &[
            ("connect", |s| demo::load_demo_connect(s)),
            ("chat", |s| demo::load_demo_chat(s, false, false)),
            ("chat-light", |s| demo::load_demo_chat(s, false, true)),
            ("streaming", |s| demo::load_demo_chat(s, true, false)),
            ("dictation-recording", |s| demo::load_demo_dictation_recording(s)),
            ("search", |s| {
                demo::load_demo_chat(s, false, false);
                s.open_search();
                s.search_input = TextEdit::new("Rune");
                s.trigger_search();
            }),
            ("new-temporary", |s| {
                demo::load_demo_chat(s, false, false);
                s.route = ActiveRoute::NewChat;
                s.current = None;
                s.new_chat_temporary = true;
            }),
            ("new-chat", |s| {
                demo::load_demo_chat(s, false, false);
                s.route = ActiveRoute::NewChat;
                s.current = None;
            }),
            ("new-temporary-light", |s| {
                demo::load_demo_chat(s, false, true);
                s.route = ActiveRoute::NewChat;
                s.current = None;
                s.new_chat_temporary = true;
            }),
            ("chat-delete", |s| {
                demo::load_demo_chat(s, false, false);
                s.start_delete_chat("ses-rune-1".into());
            }),
            ("chat-delete-light", |s| {
                demo::load_demo_chat(s, false, true);
                s.start_delete_chat("ses-rune-1".into());
            }),
            ("settings-general", |s| demo::load_demo_settings(s, SettingsPage::General)),
            ("settings-models", |s| demo::load_demo_settings(s, SettingsPage::Models)),
            ("settings-providers", |s| demo::load_demo_settings(s, SettingsPage::Providers)),
            ("settings-secrets", |s| demo::load_demo_settings(s, SettingsPage::Secrets)),
            ("settings-usage", |s| demo::load_demo_settings(s, SettingsPage::Usage)),
            ("settings-context", |s| demo::load_demo_settings(s, SettingsPage::Context)),
            ("settings-mcp", |s| demo::load_demo_settings(s, SettingsPage::Mcp)),
            ("settings-modules", |s| demo::load_demo_settings(s, SettingsPage::Modules)),
            ("module-settings", |s| {
                demo::load_demo_settings(s, SettingsPage::Modules);
                s.open_module_settings("review".into(), false);
            }),
            ("desktops", |s| {
                demo::load_demo_chat(s, false, false);
                s.route = ActiveRoute::Desktops;
            }),
            ("docs", |s| demo::load_demo_docs(s)),
            ("lightbox", |s| demo::load_demo_lightbox(s, false)),
            ("lightbox-gallery", |s| demo::load_demo_lightbox(s, true)),
        ],
        poll: Some(|s, now, tx| {
            s.poll_machines(tx);
            s.poll_desktops(tx);
            s.poll_local_dive(tx);
            s.poll_account_signin(now);
            let context_changed = s.poll_context(now, tx);
            s.poll_services(now);
            let feedback_changed = s.poll_feedback(now);
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            s.mount_html_thumbnails();
            let video_changed = s.poll_video(tx);
            let original_changed = s.poll_original();
            let sidebar_changed = s.poll_sidebar(now, tx);
            s.finish_viewer_frame()
                || s.finish_desktop_frame()
                || s.finish_preview_decode(tx)
                || (s.lightbox.animating() && s.lightbox.poll(now, tx))
                || original_changed
                || sidebar_changed
                || video_changed
                || context_changed
                || feedback_changed
        }),
        ..AppSpec::new("Nako", (1180.0, 780.0), init_state, ui::view)
    };

    // The serif face of the new-chat greeting.
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-normal.ttf")[..]);
    rune::text::add_font(&include_bytes!("../assets/fonts/InstrumentSerif-italic.ttf")[..]);

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let headless = std::env::args().any(|a| a == "--scene" || a == "--snap");
    #[cfg(target_os = "android")]
    let headless = false;

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if !headless {
        rune::fast_exit(updater::finish_pending_relaunch);
    }

    let app = nako_rune_ui::input_app(spec).on_key_capture(ui::handle_global_keys);
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let app = {
        let mut app = app
            .titlebar(Titlebar::new(46.0).controls(cfg!(target_os = "macos")))
            .keep_running()
            .on_placement(|s, placement, _| {
                s.record_window_placement(placement);
                false
            })
            .on_close(|s, _| s.save_session_state())
            .on_quit(|s, _| s.save_session_state());
        if !headless {
            if let Some(saved) = crate::config::AppConfig::load().window_placement
                && saved.has_valid_size()
            {
                app = app.window_placement(saved.into());
            }
            app = app.on_ready(|_| {
                static CLEANUP_ONCE: std::sync::Once = std::sync::Once::new();
                CLEANUP_ONCE.call_once(|| {
                    std::thread::spawn(updater::cleanup_old_binary);
                });
            });
        }
        app
    };

    #[cfg(target_os = "android")]
    let app = app.on_open_url(|s, url, tx| s.open_notification(url, tx));
    let app = app.on_visibility(|s, visible, tx| {
        if visible {
            s.machines.refresh_at = 0.0;
            // Forcing a reconnect revokes personal machine sharing and viewing.
            let viewing = s.desktops.viewer.as_ref().is_some_and(|v| v.machine.is_some());
            if !s.machines.sharing && !s.machines.local_busy && !viewing && !s.local_dive.active() {
                s.relink();
            }
            s.load_services();
        } else {
            if let Some(v) = &mut s.desktops.viewer {
                v.hide(tx);
            }
            s.hide_video();
            s.store_drafts();
        }
        #[cfg(target_os = "android")]
        s.set_on_screen(visible);
    });

    let handle = app.handle();
    crate::state::runtime::set_app_handle(Some(handle.clone()));

    // Web: follow the address when it changes outside the app (back, forward, a pasted link).
    #[cfg(target_arch = "wasm32")]
    {
        let hash_handle = handle.clone();
        web_auth::on_page_hash_change(move |hash| {
            if matches!(links::parse_auth_hash(&hash), Some(links::AuthLink::Setup(_))) {
                if let Some(window) = web_sys::window() {
                    let _ = window.location().reload();
                }
                return;
            }
            hash_handle.update(move |s, tx| {
                if s.screen == crate::state::Screen::Main {
                    s.open_address(&hash, tx);
                }
            });
        });
    }

    // Wire native notification click -> focus app and open that chat.
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    {
        let click_handle = handle.clone();
        rune_notify::on_click(move |click| {
            let session = click.get("session").map(str::to_owned);
            click_handle.show();
            click_handle.focus();
            if let Some(sid) = session {
                click_handle.update(move |s, tx| s.open_session(sid, tx));
            }
        });
    }

    // Wire background HTTP + WebSocket bridge into Rune's UI state.
    let backend_handle = handle.clone();
    let bridge = Arc::new(crate::backend::spawn_backend(move |event| {
        backend_handle.update(move |s, tx| apply_event(s, event, tx));
    }));

    let attach_handle = handle.clone();
    let attach_bridge = bridge.clone();
    attach_handle.update(move |s, _| s.attach_backend(attach_bridge));

    #[cfg(not(target_arch = "wasm32"))]
    if !headless {
        bridge.send(crate::backend::BackendCmd::StartAutoUpdater);
    }

    // Native system tray (Linux SNI, macOS NSStatusItem, Windows Shell_NotifyIcon).
    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if let Some(tray) = setup_tray(handle.clone()) {
        handle.update(move |s, _| s.machines.tray = Some(tray));
    }

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    let app = {
        let mut app = app;
        let overlay = app.overlay(local_dive::spec(), local_dive::LocalDive::default());
        let pointer = app.overlay(local_dive::pointer_spec(), local_dive::Pointer::default());
        let drawings = app.overlay(local_dive::drawings_spec(), local_dive::Drawings::default());
        handle.update(move |s, _| {
            s.local_dive.overlay = Some(local_dive::overlay(overlay, pointer, drawings));
        });
        app
    };

    app.run();

    #[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
    if !headless {
        updater::finish_pending_relaunch();
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
fn setup_tray(handle: AppHandle<AppState>) -> Option<Tray> {
    let icon = TrayIcon::from_png(NAKO_AVATAR_PNG).ok()?;
    let spec = TraySpec::new("bot.nako.desktop.rune", "Nako", icon)
        .menu(crate::state::runtime::tray_menu(false));
    Tray::new(spec, move |event| match event {
        TrayEvent::Activate { .. } => {
            if handle.is_visible() {
                handle.focus();
            } else {
                handle.show();
                handle.focus();
            }
        }
        TrayEvent::Menu(id) => match id.as_str() {
            "show" => {
                handle.show();
                handle.focus();
            }
            "new" => {
                handle.show();
                handle.focus();
                handle.update(|s, tx| s.open_new_chat(tx));
            }
            "stop-sharing" => handle.update(|s, _| s.stop_sharing()),
            "signout" => {
                handle.show();
                handle.focus();
                handle.update(|s, tx| s.sign_out(tx));
            }
            "quit" => {
                handle.quit();
            }
            _ => {}
        },
        _ => {}
    })
    .ok()
}
