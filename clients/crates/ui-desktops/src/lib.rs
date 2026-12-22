#![forbid(unsafe_code)]

pub mod desktop_viewer;
pub mod desktops;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub mod local_dive;
