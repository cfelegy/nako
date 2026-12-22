use nako_client_ui_common::icons;
use nako_client_state::AppState;
use nako_client_preview::html::View;
use rune::{Cx, El, Tx, col, el, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, WindowTitlebar};

pub fn fullscreen(view: &View, name: &str, k: &Kit, cx: &Cx<AppState>) -> El {
        let [top, right, bottom, left] = cx.safe_area();
        let chrome = cx.chrome_insets();
        let header = WindowTitlebar::from_insets(chrome)
            .key("html-header")
            .height(chrome.height.max(40.))
            .trailing_padding(5.)
            .gap(0.)
            .fill(k.c.bg_base)
            .tabs(
                text(name)
                    .pl(10.)
                    .grow(1.)
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .truncate()
                    .min_w(0.),
            )
            .trailing(
                IconButton::new(&icons::ARROW_DOWN_TO_LINE)
                    .variant(IconButtonVariant::Ghost)
                    .side(40.)
                    .label("Download")
                    .on_press(|s: &mut AppState, tx: &mut Tx| s.save_preview(tx))
                    .build(k),
            )
            .trailing(
                IconButton::new(&icons::CLOSE)
                    .variant(IconButtonVariant::Ghost)
                    .side(40.)
                    .label("Close preview")
                    .on_press(|s: &mut AppState| s.close_modal())
                    .build(k),
            )
            .build(k);
        col()
            .key("html-viewer")
            .absolute(0., 0.)
            .w_full()
            .h_full()
            .fill(k.c.bg_base)
            .pt(top.max(chrome.top))
            .pr(right)
            .pb(bottom)
            .pl(left)
            .focusable(true)
            .autofocus()
            .no_focus_ring()
            .modal_tx(false, |s: &mut AppState, _| s.close_modal())
            .child(header)
            .child(view.host(el().w_full().grow(1.), false))
    }

