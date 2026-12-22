use crate::AppState;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use crate::NAKO_AVATAR_PNG;
use rune::AppHandle;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
use rune::{Tray, TrayIcon, TrayItem};
use std::sync::Mutex;

// Android can create a new Rune host without restarting the process.
static WAKE_SLOT: Mutex<Option<AppHandle<AppState>>> = Mutex::new(None);

pub fn set_app_handle(handle: Option<AppHandle<AppState>>) {
    *WAKE_SLOT.lock().unwrap() = handle;
}

pub fn app_handle() -> Option<AppHandle<AppState>> {
    WAKE_SLOT.lock().unwrap().clone()
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub fn tray_menu(sharing: bool) -> Vec<TrayItem> {
    let mut menu = vec![
        TrayItem::Action {
            id: "show".into(),
            label: "Show Nako".into(),
            enabled: true,
        },
        TrayItem::Action {
            id: "new".into(),
            label: "New Chat".into(),
            enabled: true,
        },
    ];
    if sharing {
        menu.push(TrayItem::Action {
            id: "stop-sharing".into(),
            label: "Stop Sharing This Computer".into(),
            enabled: true,
        });
    }
    menu.extend([
        TrayItem::Separator,
        TrayItem::Action {
            id: "signout".into(),
            label: "Sign Out".into(),
            enabled: true,
        },
        TrayItem::Action {
            id: "quit".into(),
            label: "Quit Nako".into(),
            enabled: true,
        },
    ]);

    menu
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub fn update_tray(tray: &Tray, sharing: bool) {
    tray.set_menu(tray_menu(sharing));
    tray.set_tooltip(if sharing {
        "Nako is sharing this computer"
    } else {
        "Nako"
    });
    if let Ok(mut icon) = TrayIcon::from_png(NAKO_AVATAR_PNG) {
        if sharing {
            // Recording dot with a dark rim so it stays visible on either taskbar theme.
            let size = icon.width.min(icon.height) as i32;
            let center = size * 3 / 4;
            for (i, pixel) in icon.rgba.chunks_exact_mut(4).enumerate() {
                let x = (i as u32 % icon.width) as i32 - center;
                let y = (i as u32 / icon.width) as i32 - center;
                let d = x * x + y * y;
                if d <= (size / 4).pow(2) {
                    pixel.copy_from_slice(if d <= (size / 5).pow(2) {
                        &[248, 70, 76, 255]
                    } else {
                        &[24, 24, 27, 255]
                    });
                }
            }
        }
        let _ = tray.set_icon(icon);
    }
}
