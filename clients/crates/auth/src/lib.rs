#![forbid(unsafe_code)]

#[cfg(not(target_arch = "wasm32"))]
pub mod native;
#[cfg(target_arch = "wasm32")]
pub mod web_auth;
#[cfg(target_arch = "wasm32")]
pub mod web_push;

/// The browser checks the loopback port, state and challenge. Portal receives only the challenge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopLink {
    pub port: u16,
    pub state: String,
    pub challenge: String,
}
