#![forbid(unsafe_code)]

pub mod desktop_video;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub mod local_driver;
pub mod local_machines;
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub mod local_publish;
