use crate::icons;
use nako_client_state::AppState;
use nako_rune_ui::is_phone;
use rune::{Cx, El, SurfaceFit, el, icon, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, WindowTitlebar};

pub fn avatar_el(s: &AppState, size: f32) -> El {
    el().size(size, size)
        .radius(size * 0.25)
        .clip_rounded(size * 0.25)
        .pixels_fit(s.avatar_image.pixels(), SurfaceFit::Fit)
}

/// Borderless page header,
/// built on `rune_kit::WindowTitlebar` on desktop and a safe-area-aware bar on mobile.
pub fn page_header(
    key: &'static str,
    title: impl Into<String>,
    s: &AppState,
    k: &Kit,
    cx: &Cx<AppState>,
    trailing: Vec<El>,
) -> El {
    page_header_with_back(key, title, s, k, cx, None::<fn(&mut AppState)>, trailing)
}

pub fn page_header_with_back(
    key: &'static str,
    title: impl Into<String>,
    s: &AppState,
    k: &Kit,
    cx: &Cx<AppState>,
    on_back: Option<impl Fn(&mut AppState) + 'static>,
    trailing: Vec<El>,
) -> El {
    let safe = cx.safe_area();
    if is_phone(cx) {
        let leading = if let Some(back) = on_back {
            IconButton::new(&icons::CHEVRON_LEFT)
                .variant(IconButtonVariant::Ghost)
                .label("Back")
                .on_press(back)
                .build(k)
                .key("mobile-back-btn")
        } else {
            IconButton::new(&icons::MENU)
                .variant(IconButtonVariant::Ghost)
                .label("Chats")
                .on_press(|s: &mut AppState| s.open_mobile_drawer())
                .build(k)
                .key("mobile-menu-btn")
        };

        let mut bar = row()
            .key(key)
            .w_full()
            .h(46.0 + safe[0])
            .pt(safe[0])
            .pl(8.0 + safe[3])
            .pr(8.0 + safe[1])
            .center_y()
            .gap(4.0)
            .fill(k.c.bg_base)
            .child(leading)
            .child(
                text(title.into())
                    .key("page-header-title")
                    .font(k.ty.body_medium)
                    .color(k.c.text_base)
                    .px(4.0)
                    .grow(1.0)
                    .min_w(0.0)
                    .truncate(),
            );

        for item in trailing {
            bar = bar.child(item);
        }
        return bar;
    }

    let mut insets = cx.chrome_insets();
    // The traffic lights and toggle stay fixed while the title moves with the chat.
    insets.leading = (insets.leading + crate::layout::TOGGLE_SIZE + 4.0) * (1.0 - crate::layout::progress(s, cx));

    if s.files_open(cx.window_size().0) {
        // The files panel owns the right edge of the window.
        insets.trailing = 0.0;
    }

    let mut bar = WindowTitlebar::from_insets(insets)
        .key(key)
        .height(insets.height.max(46.0))
        .leading_padding(12.0)
        .trailing_padding(10.0)
        .gap(4.0)
        .fill(k.c.bg_base);

    bar = bar.tabs(
        text(title.into())
            .font(k.ty.body_medium)
            .color(k.c.text_base)
            .px(4.0)
            .truncate(),
    );

    for item in trailing {
        bar = bar.trailing(item);
    }

    if let Some(controls) = window_controls(k, !s.files_open(cx.window_size().0) && needs_custom_window_controls()) {
        bar = bar.trailing(controls);
    }

    bar.build(k)
}

/// Caption buttons with 10pt glyphs for frameless Windows and Linux windows.
pub fn window_controls(k: &Kit, show_controls: bool) -> Option<El> {
    if !show_controls {
        return None;
    }
    let btn = |key: &'static str, glyph: &'static rune::Icon, label: &'static str, danger: bool| {
        let hover_fill = if danger {
            nako_rune_ui::theme::rgb(0xe81123)
        } else {
            k.c.hover
        };
        el().key(key)
            .role("button")
            .label(label)
            .focusable(true)
            .size(34.0, 28.0)
            .radius(6.0)
            .center()
            .hover_fill(hover_fill)
            .child(icon(glyph, 10.0).color(k.c.icon_muted))
    };

    Some(
        row()
            .key("window-controls")
            .center_y()
            .gap(2.0)
            .pl(4.0)
            .child(
                btn("win-min", &icons::WIN_MINIMIZE, "Minimize", false)
                    .on_press(|_: &mut AppState, tx: &mut rune::Tx| tx.minimize()),
            )
            .child(
                btn("win-max", &icons::WIN_MAXIMIZE, "Maximize", false)
                    .on_press(|_: &mut AppState, tx: &mut rune::Tx| tx.toggle_maximized()),
            )
            .child(
                btn("win-close", &icons::WIN_CLOSE, "Close", true)
                    .on_press(|_: &mut AppState, tx: &mut rune::Tx| tx.close_window()),
            ),
    )
}

pub fn needs_custom_window_controls() -> bool {
    !cfg!(target_os = "macos") && !cfg!(target_arch = "wasm32") && !cfg!(target_os = "android")
}

