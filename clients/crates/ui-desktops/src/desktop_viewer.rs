mod sign_in;
pub(crate) mod skydive;

use nako_client_contracts::DesktopInput as Input;
use nako_client_state::{AppState, Viewer};
use nako_client_ui_common::icons;
use nako_client_ui_common::layout as sidebar;
use nako_rune_ui::{TextInput, is_phone};
use rune::{Color, Cx, Drag, El, Icon, Phase, Pixels, SurfaceFit, TextEdit, Tx, col, el, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit, Loader};

fn button(glyph: &'static Icon, label: &str, phone: bool) -> IconButton {
    IconButton::new(glyph)
        .variant(IconButtonVariant::Ghost)
        .label(label)
        .side(if phone { 38. } else { 34. })
}

pub fn show(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    let Some(v) = &s.desktops.viewer else { return };
    let phone = is_phone(cx);
    let full = phone || v.maximized;
    let (vw, vh) = cx.window_size();
    let [top, right, bottom, left] = cx.safe_area();
    let top = top.max(cx.chrome_insets().top);
    let available_h = (vh - top - bottom.max(cx.keyboard_inset())).max(1.);
    let header_h = if phone { 54. } else { 44. };
    let inset = if full { 0. } else { 14. };
    let outer_margin = if full { 0. } else { 48. };
    let max_w = (vw - left - right - outer_margin).max(1.);
    let max_body_h = (available_h - header_h - if full { 0. } else { 48. + inset }).max(1.);

    let prompt = v.login.visible();
    let live = v.skydive.live();
    let takeover = v.skydive.takeover();
    let nako_driving = takeover || (live && v.skydive.private_chat());
    let show_chat = v.skydive.panel_visible() && (v.machine.is_none() || v.frame.is_some());

    // Side-by-side on wide viewports; stacked (chat underneath) on phones & narrow windows.
    let side_by_side = show_chat && !phone && max_w >= 900.;
    let chat_w = if side_by_side {
        if max_w >= 1240. { 370. } else { 320. }
    } else {
        0.
    };
    let split_gap = if side_by_side { 18. } else { 0. };

    let (iw, ih) = v.frame.as_ref().map(Pixels::size).unwrap_or((16, 9));
    let aspect = iw as f32 / ih as f32;

    let (screen_w, screen_h, panel_w, panel_h, stacked_chat_h) = if side_by_side {
        let avail_screen_w = (max_w - chat_w - split_gap - 2. * inset).max(1.);
        let sw = if full {
            avail_screen_w
        } else if prompt {
            avail_screen_w.min(620.)
        } else {
            avail_screen_w.min(1040.).min(max_body_h * aspect)
        };
        let sh = if full {
            max_body_h
        } else if prompt {
            max_body_h.min(380.)
        } else {
            (sw / aspect).max(425.0_f32.min(max_body_h))
        };
        (sw, sh, sw + chat_w + split_gap + 2. * inset, sh, 0.)
    } else if show_chat {
        let content_w = (max_w - 2. * inset).max(1.);
        let sw = if full {
            content_w
        } else {
            content_w.min(820.)
        };
        let max_sh = (max_body_h * 0.44).max(180.).min(sw / aspect);
        let sh = if prompt {
            max_sh.min(280.)
        } else {
            max_sh
        };
        let chat_h = (max_body_h - sh).max(260.0_f32.min(max_body_h));
        (sw, sh, sw + 2. * inset, sh + chat_h, chat_h)
    } else {
        let avail_w = (max_w - 2. * inset).max(1.);
        let sw = if full {
            avail_w
        } else if prompt {
            avail_w.min(620.)
        } else {
            avail_w.min(1228.).min(max_body_h * aspect)
        };
        let sh = if full {
            max_body_h
        } else if prompt {
            max_body_h.min(380.)
        } else {
            sw / aspect
        };
        (sw, sh, sw + 2. * inset, sh, 0.)
    };

    let feedback = v.skydive.status.as_ref().filter(|status| {
        v.machine.is_some() && !live && !status.active && !status.message.is_empty()
    });
    let mut bar = row()
        .w_full()
        .h(header_h)
        .center_y()
        .px(if full { 12. } else { 2. })
        .gap(6.)
        .child(sidebar::dot(if v.error.is_some() {
            k.c.danger.fg
        } else if nako_driving {
            k.c.bg_accent
        } else {
            k.c.success.icon
        }))
        .child(
            text(feedback.map_or(&v.name, |status| &status.message))
                .font(k.ty.ui)
                .color(if feedback.is_some() {
                    k.c.warning.fg
                } else {
                    k.c.text_base
                })
                .grow(1.)
                .min_w(0.)
                .truncate(),
        );

    // Stop Dive / Hang up / Stop Nako button appears ONLY while automation is live.
    if show_chat && live {
        bar = bar.child(skydive::stop_button(&v.skydive, k, phone).key("skydive-stop"));
    }

    if !prompt && !live && (phone || (full && cx.touch_controls())) {
        let show_kb = cx.keyboard_inset() <= 0.;
        bar = bar.child(
            button(&icons::DESKTOP_KEYBOARD, "Keyboard", true)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    if let Some(v) = &mut s.desktops.viewer {
                        v.set_keyboard(show_kb, tx);
                    }
                })
                .build(k)
                .key("desktop-keyboard-toggle"),
        );
    }

    let zoomed = v.zoom > 1.;
    if !prompt {
        bar = bar.child(
            button(
                if phone {
                    &icons::SEARCH
                } else if full {
                    &icons::WIN_MAXIMIZE
                } else {
                    &icons::EXPAND_DESKTOP
                },
                if phone {
                    if zoomed { "Fit" } else { "Zoom" }
                } else if full {
                    "Restore"
                } else {
                    "Maximize"
                },
                phone,
            )
            .on_press(move |s: &mut AppState| {
                if let Some(v) = &mut s.desktops.viewer {
                    v.cancel_focus_check();
                    if phone {
                        v.zoom = if zoomed { 1. } else { 3. };
                    } else {
                        v.maximized = !v.maximized;
                    }
                    v.pan = [0., 0.];
                }
            })
            .build(k),
        );
    }
    bar = bar.child(
        button(&icons::CLOSE, "Close desktop", phone)
            .on_press(AppState::close_modal)
            .build(k),
    );

    let screen_radius = if full { 0. } else { 10. };
    let mut viewport = el()
        .key("desktop-viewport")
        .size(screen_w, screen_h)
        .radius(screen_radius)
        .clip_rounded(screen_radius)
        .fill(k.c.layer_01)
        .center();
    if let Some(error) = &v.error {
        viewport = viewport.child(text(error).font(k.ty.ui).color(k.c.text_muted).wrap());
    } else if prompt {
        viewport = viewport.child(sign_in::panel(&v.login, k, screen_w, screen_h));
    } else if let Some(frame) = &v.frame {
        viewport = viewport.child(
            screen(v, k, frame, screen_w, screen_h, aspect, phone)
                .preserve_focus_on_press(cx.keyboard_inset() > 0.),
        );
    } else {
        viewport = viewport.child(Loader::new().size(24.).color(k.c.icon_muted).build(k));
    }

    let body = if side_by_side {
        row()
            .key("desktop-body")
            .w_full()
            .h(panel_h)
            .gap(split_gap)
            .child(viewport)
            .child(skydive::chat_panel(s, v, k, chat_w, panel_h, false, prompt))
    } else if show_chat {
        col()
            .key("desktop-body")
            .w_full()
            .h(panel_h)
            .child(viewport)
            .child(skydive::chat_panel(
                s,
                v,
                k,
                screen_w,
                stacked_chat_h,
                true,
                prompt,
            ))
    } else {
        col().key("desktop-body").w(screen_w).child(viewport)
    };

    let mut panel = col()
        .key("desktop-panel")
        .w(panel_w)
        .px(inset)
        .pb(inset)
        .radius(if full { 0. } else { 20. })
        .fill(k.c.bg_base)
        .child(bar)
        .child(body);

    if !prompt && let Some(edit) = &v.keyboard {
        let keyboard = TextInput::new("desktop-keyboard", edit)
            .width(Some(64.))
            .plain()
            .secure()
            .label("Desktop keyboard")
            .on_edit(|s: &mut AppState| {
                s.desktops
                    .viewer
                    .as_mut()
                    .unwrap()
                    .keyboard
                    .as_mut()
                    .unwrap()
            })
            .on_change(|s: &mut AppState, tx| {
                s.remote(tx, |v| {
                    let Some(edit) = &mut v.keyboard else { return };
                    let old = std::mem::replace(edit, TextEdit::new(" "));
                    if old.text.is_empty() {
                        v.tap_key(14);
                    } else {
                        v.push(Input::Text {
                            value: old.text.strip_prefix(' ').unwrap_or(&old.text).into(),
                        });
                    }
                })
            })
            .on_submit(|s: &mut AppState, tx| s.remote(tx, |v| v.tap_key(28)))
            .build(k)
            .absolute(0., 0.);
        panel = panel.child(
            el().absolute(0., 0.)
                .size(0., 0.)
                .clip_rounded(0.)
                .child(keyboard),
        );
    }

    layer.push(
        col()
            .key("desktop-viewer")
            .absolute(0., 0.)
            .w_full()
            .h_full()
            .pt(top)
            .pl(left)
            .pr(right)
            .pb(bottom.max(cx.keyboard_inset()))
            .fill(Color::BLACK.alpha(0.64))
            .center()
            .focusable(true)
            .autofocus()
            .no_focus_ring()
            .modal_tx(false, |s: &mut AppState, _| s.close_modal())
            .child(panel),
    );
}

fn screen(v: &Viewer, k: &Kit, frame: &Pixels, w: f32, h: f32, aspect: f32, phone: bool) -> El {
    let width = w.min(h * aspect) * v.zoom;
    let height = width / aspect;
    let mx = ((width - w) / 2.).max(0.);
    let my = ((height - h) / 2.).max(0.);
    let x = v.pan[0].clamp(-mx, mx);
    let y = v.pan[1].clamp(-my, my);
    let motion = |x: f32, y: f32, w: f32, h: f32| Input::Motion {
        x: (65535. * (x / w).clamp(0., 1.)).round() as u32,
        y: (65535. * (y / h).clamp(0., 1.)).round() as u32,
    };
    let mut surface = el()
        .key("desktop-screen")
        .absolute((w - width) / 2. + x, (h - height) / 2. + y)
        .size(width, height)
        .pixels_fit(frame, SurfaceFit::Fit)
        .on_magnify(|s: &mut AppState, e, tx| {
            s.remote(tx, |v| {
                v.cancel_focus_check();
                v.zoom = (v.zoom * (1. + e.delta)).clamp(1., 5.);
                if v.zoom == 1. {
                    v.pan = [0., 0.];
                }
            });
            tx.instant();
            true
        })
        .on_wheel(move |s: &mut AppState, e, tx| {
            s.remote(tx, |v| {
                v.push(motion(e.x, e.y, width, height));
                v.push(Input::Scroll {
                    dx: -f64::from(e.dx),
                    dy: -f64::from(e.dy),
                });
            });
            true
        })
        .on_pointer_move_local(move |s: &mut AppState, p, tx| {
            if !phone && !p.pressing {
                s.remote(tx, |v| {
                    if v.machine.is_none() || !v.skydive.live() {
                        v.push(motion(p.x, p.y, p.w, p.h));
                    }
                });
            }
        })
        .on_secondary_press_local(move |s: &mut AppState, p, tx| {
            let mut blur_chat = false;
            s.remote(tx, |v| {
                if v.chat_focused {
                    v.chat_focused = false;
                    blur_chat = true;
                }
                v.push(motion(p.x, p.y, p.w, p.h));
                v.push(Input::Button {
                    right: true,
                    down: true,
                });
                v.push(Input::Button {
                    right: true,
                    down: false,
                });
            });
            if blur_chat {
                tx.focus("desktop-viewer", false);
            }
        })
        .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
            let mut blur_chat = false;
            s.remote(tx, |v| {
                if matches!(d.phase, Phase::Down) && v.chat_focused {
                    v.chat_focused = false;
                    blur_chat = true;
                }
                if d.cancelled() {
                    v.push(Input::Release);
                    return;
                }
                let point = if v.machine.is_some() {
                    if matches!(d.phase, Phase::Down) {
                        d.set_data_rect([d.x, d.y, d.w, d.h]);
                    }
                    let [x, y, w, h] = d.data_rect();
                    motion(x + d.dx, y + d.dy, w, h)
                } else {
                    motion(d.x, d.y, d.w, d.h)
                };
                if phone || d.touch() {
                    if matches!(d.phase, Phase::Down) {
                        v.cancel_focus_check();
                        d.set_data_xy([x, y]);
                    }
                    if d.dx.hypot(d.dy) > 5. {
                        d.data = 1.;
                    }
                    if d.data != 0. {
                        let [x, y] = d.data_xy();
                        if mx > 0. || my > 0. {
                            v.pan = [(x + d.dx).clamp(-mx, mx), (y + d.dy).clamp(-my, my)];
                        } else {
                            v.push(point);
                            v.push(Input::Scroll {
                                dx: 0.,
                                dy: f64::from(y - d.dy),
                            });
                            d.set_data_xy([0., d.dy]);
                        }
                    } else if matches!(d.phase, Phase::Up) {
                        v.check_focus = v.machine.is_none()
                            && !v.skydive.live()
                            && (phone || v.maximized)
                            && d.touch();
                        v.push(point);
                        v.push(Input::Button {
                            right: false,
                            down: true,
                        });
                        v.push(Input::Button {
                            right: false,
                            down: false,
                        });
                    }
                } else {
                    v.push(point);
                    if !matches!(d.phase, Phase::Move) {
                        v.push(Input::Button {
                            right: false,
                            down: matches!(d.phase, Phase::Down),
                        });
                    }
                }
            });
            if blur_chat {
                tx.focus("desktop-viewer", false);
            }
            tx.instant();
        });
    if let Some(ann) = v.skydive.annotations() {
        surface = surface.child(skydive::annotations_overlay(ann, frame, k, width, height));
    }
    if let Some(cursor) = v.skydive.cursor() {
        surface = surface.child(skydive::cursor_overlay(cursor, k, width, height));
    }
    surface
}
