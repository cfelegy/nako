#![forbid(unsafe_code)]

pub mod composer;
pub mod group_dock;

pub type RenderMini = fn(
    &nako_client_state::AppState,
    &str,
    &[nako_client_model::HistoryMessage],
    Option<&nako_client_model::Live>,
    bool,
    bool,
    &rune_kit::Kit,
) -> rune::El;

pub use composer::view;
