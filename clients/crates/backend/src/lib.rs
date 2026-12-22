#![forbid(unsafe_code)]

mod worker;

pub use nako_client_backend_types::*;
pub use worker::spawn_backend;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
pub use worker::wait_for_server_release_update;
