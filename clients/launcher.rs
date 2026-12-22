#![forbid(unsafe_code)]

/// Running app version stamped at build time (`NAKO_DESKTOP_VERSION`), falling
/// back to `Cargo.toml`'s package version for local dev builds. Kept in the
/// thin launcher crate so bumping the canary version never invalidates core
/// library compilation caches.
const APP_VERSION: &str = match option_env!("NAKO_DESKTOP_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen::prelude::wasm_bindgen(js_name = setVisibleBottom)]
pub fn set_visible_bottom(bottom: Option<f32>) {
    nako_client_core::set_visible_bottom(bottom);
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen(start))]
pub fn start() {
    nako_client_core::start_with_version(APP_VERSION);
}

rune::android_main!(start);
