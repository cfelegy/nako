#![forbid(unsafe_code)]

pub mod attachment_preview;
pub mod chat_files;
pub mod lightbox;
pub mod video;

/// On web, a gif Rune shows as a still plays in the browser over that still.
#[cfg(target_arch = "wasm32")]
fn gif_overlay(
    s: &nako_client_state::AppState,
    url: &str,
    image: &rune::Image,
    view: usize,
    fit: &'static str,
) -> Option<rune::El> {
    let views = s.gif_views.get(url)?;
    (image.is_ready() && !image.is_animated()).then(|| views[view].image(fit))
}

#[cfg(not(target_arch = "wasm32"))]
fn gif_overlay(
    _: &nako_client_state::AppState,
    _: &str,
    _: &rune::Image,
    _: usize,
    _: &'static str,
) -> Option<rune::El> {
    None
}
