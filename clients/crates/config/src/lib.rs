#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::fs;
#[cfg(not(target_arch = "wasm32"))]
use std::path::PathBuf;

pub const DEFAULT_SIDEBAR_WIDTH: f32 = 256.0;
pub const DEFAULT_FILES_WIDTH: f32 = 314.0;
pub const DEFAULT_ORIGIN: &str = "https://portal.nako.bot";
#[cfg(target_arch = "wasm32")]
const WEB_CONFIG_STORAGE_KEY: &str = "nako-desktop-rune.config";
#[cfg(target_arch = "wasm32")]
const WEB_DRAFTS_STORAGE_KEY: &str = "nako-desktop-rune.drafts";

pub use nako_rune_ui::ThemePref;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedWindowPlacement {
    pub position: (i32, i32),
    pub content_position: (i32, i32),
    pub content_size: (u32, u32),
    pub scale: f64,
    pub maximized: bool,
    pub full_screen: bool,
    pub restore: Option<((i32, i32), (u32, u32))>,
    pub display: Option<((i32, i32), (u32, u32))>,
    pub work_area: Option<((i32, i32), (u32, u32))>,
}

impl SavedWindowPlacement {
    #[cfg_attr(any(target_arch = "wasm32", target_os = "android"), allow(dead_code))]
    pub fn has_valid_size(&self) -> bool {
        let (w, h) = self.restore.map(|(_, s)| s).unwrap_or(self.content_size);
        w > 0 && h > 0
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
impl From<rune::WindowPlacement> for SavedWindowPlacement {
    fn from(p: rune::WindowPlacement) -> Self {
        Self {
            position: p.position,
            content_position: p.content_position,
            content_size: p.content_size,
            scale: p.scale,
            maximized: p.maximized,
            full_screen: p.full_screen,
            restore: p.restore,
            display: p.display,
            work_area: p.work_area,
        }
    }
}

#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
impl From<SavedWindowPlacement> for rune::WindowPlacement {
    fn from(p: SavedWindowPlacement) -> Self {
        Self {
            position: p.position,
            content_position: p.content_position,
            content_size: p.content_size,
            scale: p.scale,
            maximized: p.maximized,
            minimized: false,
            full_screen: p.full_screen,
            restore: p.restore,
            display: p.display,
            work_area: p.work_area,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub origin: Option<String>,
    pub cookie: Option<String>,
    pub theme: ThemePref,
    pub sidebar_open: bool,
    pub sidebar_width: f32,
    pub files_open: bool,
    pub files_width: f32,
    pub notifications: bool,
    pub last_session: Option<String>,
    /// Chat to the desktop run whose preview was dismissed there.
    pub dismissed_desktops: HashMap<String, String>,
    pub window_placement: Option<SavedWindowPlacement>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            origin: None,
            cookie: None,
            theme: ThemePref::System,
            sidebar_open: true,
            sidebar_width: DEFAULT_SIDEBAR_WIDTH,
            files_open: true,
            files_width: DEFAULT_FILES_WIDTH,
            notifications: true,
            last_session: None,
            dismissed_desktops: HashMap::new(),
            window_placement: None,
        }
    }
}

impl AppConfig {
    #[cfg(not(target_arch = "wasm32"))]
    pub fn path() -> Option<PathBuf> {
        std::env::var_os("NAKO_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(dirs::config_dir)
            .map(|dir| dir.join("nako-desktop-rune").join("config.json"))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn load() -> Self {
        let mut cfg = Self::path()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<Self>(&raw).ok())
            .unwrap_or_default();

        if let Ok(origin) = std::env::var("NAKO_PORTAL_ORIGIN") {
            let trimmed = normalize_origin(&origin);
            if !trimmed.is_empty() {
                cfg.origin = Some(trimmed);
            }
        }
        if let Ok(cookie) = std::env::var("NAKO_PORTAL_COOKIE") {
            let trimmed = cookie.trim().to_owned();
            if !trimmed.is_empty() {
                cfg.cookie = Some(trimmed);
            }
        }
        cfg
    }

    #[cfg(target_arch = "wasm32")]
    pub fn load() -> Self {
        let mut cfg = web_sys::window()
            .and_then(|w| w.local_storage().ok().flatten())
            .and_then(|storage| storage.get_item(WEB_CONFIG_STORAGE_KEY).ok().flatten())
            .and_then(|raw| serde_json::from_str::<Self>(&raw).ok())
            .unwrap_or_default();
        cfg.origin = Some(browser_origin());
        cfg.cookie = None;
        cfg
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn save(&self) {
        if cfg!(test) && std::env::var_os("NAKO_CONFIG_DIR").is_none() {
            return;
        }
        let Some(path) = Self::path() else { return };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = fs::write(&path, json);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
            }
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub fn save(&self) {
        let mut copy = self.clone();
        copy.cookie = None;
        if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten())
            && let Ok(json) = serde_json::to_string(&copy)
        {
            let _ = storage.set_item(WEB_CONFIG_STORAGE_KEY, &json);
        }
    }
}

/// Unsent composer text per chat, kept across restarts.
#[cfg(not(target_arch = "wasm32"))]
fn drafts_path() -> Option<PathBuf> {
    if cfg!(test) && std::env::var_os("NAKO_CONFIG_DIR").is_none() {
        return None;
    }
    AppConfig::path().map(|path| path.with_file_name("drafts.json"))
}

#[cfg(not(target_arch = "wasm32"))]
pub fn load_drafts() -> HashMap<String, String> {
    drafts_path()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

#[cfg(not(target_arch = "wasm32"))]
pub fn save_drafts(drafts: &HashMap<String, String>) {
    let Some(path) = drafts_path() else { return };
    if drafts.is_empty() {
        let _ = fs::remove_file(path);
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(drafts) {
        let _ = fs::write(&path, json);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub fn load_drafts() -> HashMap<String, String> {
    web_sys::window()
        .and_then(|w| w.local_storage().ok().flatten())
        .and_then(|storage| storage.get_item(WEB_DRAFTS_STORAGE_KEY).ok().flatten())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

#[cfg(target_arch = "wasm32")]
pub fn save_drafts(drafts: &HashMap<String, String>) {
    let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten()) else {
        return;
    };
    if drafts.is_empty() {
        let _ = storage.remove_item(WEB_DRAFTS_STORAGE_KEY);
    } else if let Ok(json) = serde_json::to_string(drafts) {
        let _ = storage.set_item(WEB_DRAFTS_STORAGE_KEY, &json);
    }
}

#[cfg(target_arch = "wasm32")]
fn browser_origin() -> String {
    web_sys::window()
        .and_then(|w| w.location().origin().ok())
        .map(|o| normalize_origin(&o))
        .filter(|o| !o.is_empty())
        .unwrap_or_else(|| DEFAULT_ORIGIN.to_owned())
}

/// Normalizes a user-entered server URL into `scheme://host[:port]` without trailing slashes.
pub fn normalize_origin(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else if trimmed.starts_with("127.0.0.1") || trimmed.starts_with("localhost") {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    match url::Url::parse(&with_scheme) {
        Ok(parsed) => {
            let mut out = format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or(""));
            if let Some(port) = parsed.port() {
                out.push(':');
                out.push_str(&port.to_string());
            }
            out
        }
        Err(_) => trimmed.trim_end_matches('/').to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_user_origins() {
        assert_eq!(
            normalize_origin("portal.nako.bot/"),
            "https://portal.nako.bot"
        );
        assert_eq!(
            normalize_origin("https://portal.nako.bot/foo"),
            "https://portal.nako.bot"
        );
        assert_eq!(normalize_origin("127.0.0.1:8787/"), "http://127.0.0.1:8787");
        assert_eq!(normalize_origin("localhost:3000"), "http://localhost:3000");
        assert_eq!(normalize_origin("  "), "");
    }
}
