use nako_client_ui_common::icons;
use nako_client_links::AuthLink;
use nako_client_state::AppState;
use nako_client_ui_common::{avatar_el, is_phone, needs_custom_window_controls, window_controls};
use nako_rune_ui::TextInput;
use rune::{Align, Cx, El, Family, Span, TextStyle, col, el, icon, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Spinner, WindowTitlebar};

pub fn connect_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let safe = cx.safe_area();
    let pad_b = safe[2].max(cx.keyboard_inset());
    let top_bar = auth_titlebar(k, cx);

    let mut form = col()
        .key("connect-form")
        .w_full()
        .max_w(360.0)
        .gap(16.0)
        .padding(24.0)
        .child(
            row()
                .center_y()
                .gap(10.0)
                .child(avatar_el(s, 32.0))
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Nako Portal").font(k.ty.body_medium).color(k.c.text_base))
                        .child(
                            text("Connect to your portal server")
                                .font(k.ty.text_small)
                                .color(k.c.text_muted),
                        ),
                ),
        )
        .child(
            col()
                .gap(6.0)
                .child(
                    text("Server URL")
                        .font(k.ty.small_medium)
                        .color(k.c.text_muted),
                )
                .child(
                    TextInput::new("origin-input", &s.origin_input)
                        .width(None)
                        .placeholder("https://portal.nako.bot")
                        .label("Portal server URL")
                        .on_edit(|s: &mut AppState| &mut s.origin_input)
                        .on_submit(|s: &mut AppState, _| s.submit_origin())
                        .build(k),
                ),
        );

    if let Some(ref err) = s.auth_error {
        form = form.child(text(err).font(k.ty.text_small).color(k.c.danger.fg).wrap());
    }

    form = form.child(
        row().justify_end().child(
            Button::new("Continue")
                .variant(ButtonVariant::Submit)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.submit_origin())
                .build(k),
        ),
    );

    col()
        .key("connect-screen")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top_bar)
        .child(
            col()
                .grow(1.0)
                .w_full()
                .pt(safe[0])
                .pr(safe[1])
                .pb(pad_b)
                .pl(safe[3])
                .center()
                .child(form),
        )
}

pub fn signin_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    if cfg!(target_arch = "wasm32") {
        return web_signin_screen(s, k, cx);
    }
    let safe = cx.safe_area();
    let pad_b = safe[2].max(cx.keyboard_inset());
    let top_bar = auth_titlebar(k, cx);

    let mut form = col()
        .key("signin-card")
        .w_full()
        .max_w(380.0)
        .gap(16.0)
        .padding(24.0)
        .child(
            row()
                .center_y()
                .gap(10.0)
                .child(avatar_el(s, 32.0))
                .child(
                    col()
                        .gap(2.0)
                        .child(text("Sign in to Nako").font(k.ty.body_medium).color(k.c.text_base))
                        .child(text(s.origin_str()).font(k.ty.text_small).color(k.c.text_muted)),
                ),
        )
        .child(
            text(
                "Approve sign-in in your browser using your passkey. Your session will link back to this app automatically.",
            )
            .font(k.ty.text_small)
            .color(k.c.text_muted)
            .wrap(),
        );

    if let Some(ref err) = s.auth_error {
        form = form.child(text(err).font(k.ty.text_small).color(k.c.danger.fg).wrap());
    }

    let actions = if s.signing_in {
        row()
            .center_y()
            .justify_between()
            .gap(10.0)
            .child(
                row()
                    .center_y()
                    .gap(8.0)
                    .child(Spinner::new().build(k))
                    .child(
                        text("Waiting for browser...")
                            .font(k.ty.text_small)
                            .color(k.c.text_muted),
                    ),
            )
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.cancel_signin())
                    .build(k),
            )
    } else {
        row()
            .center_y()
            .justify_between()
            .gap(8.0)
            .child(
                Button::new("Change server")
                    .variant(ButtonVariant::Ghost)
                    .on_press(|s: &mut AppState| s.change_server())
                    .build(k),
            )
            .child(
                Button::new("Sign in with browser")
                    .variant(ButtonVariant::Submit)
                    .leading(icon(&icons::EXTERNAL, 14.0).color(k.c.submit_icon))
                    .on_press(|s: &mut AppState| s.start_browser_signin())
                    .build(k),
            )
    };

    form = form.child(actions);

    col()
        .key("signin-screen")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top_bar)
        .child(
            col()
                .grow(1.0)
                .w_full()
                .pt(safe[0])
                .pr(safe[1])
                .pb(pad_b)
                .pl(safe[3])
                .center()
                .child(form),
        )
}

/// Web: passkey sign-in, or the first passkey from a setup link.
fn web_signin_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    #[cfg(target_arch = "wasm32")]
    let press = |s: &mut AppState| s.passkey_sign_in();
    #[cfg(not(target_arch = "wasm32"))]
    let press = |_: &mut AppState| {};
    let setup = matches!(s.auth_link, Some(AuthLink::Setup(_)));
    let note = setup.then_some("CREATE A PASSKEY ON THIS DEVICE. IT IS THE ONLY WAY IN.");
    #[cfg(target_arch = "wasm32")]
    let note = note.or(s.service_return.as_ref().map(|_| "SIGN IN TO CONTINUE CONNECTING YOUR ACCOUNT."));
    let action = caps_action(if setup { "CREATE PASSKEY" } else { "ENTER" }, true, s.signing_in, k)
        .on_press(press)
        .build(k);
    wordmark_screen("signin-screen", s, note, row().child(action), k, cx)
}

/// Web: approve the desktop app's sign-in from this signed-in browser.
pub fn approve_desktop_screen(s: &AppState, k: &Kit, cx: &mut Cx<AppState>) -> El {
    let valid = matches!(s.auth_link, Some(AuthLink::Desktop(Some(_))));
    #[cfg(target_arch = "wasm32")]
    let approve = |s: &mut AppState| s.approve_desktop();
    #[cfg(not(target_arch = "wasm32"))]
    let approve = |_: &mut AppState| {};
    let note = if valid {
        "SIGN IN THE DESKTOP APP? ONLY IF YOU JUST ASKED THE APP"
    } else {
        "THIS SIGN-IN LINK IS BROKEN. START AGAIN FROM THE APP."
    };
    let actions = row()
        .center_y()
        .gap(16.0)
        .child(
            caps_action("CANCEL", false, false, k)
                .on_press(|s: &mut AppState| s.finish_auth_link())
                .build(k),
        )
        .child(
            caps_action("APPROVE", true, !valid || s.signing_in, k)
                .on_press(approve)
                .build(k),
        );
    wordmark_screen("approve-desktop-screen", s, Some(note), actions, k, cx)
}

/// The web sign-in layout: an italic serif NAKO (NA pink), an optional note, the actions, any
/// error, and the server at the foot of the page.
fn wordmark_screen(
    key: &'static str,
    s: &AppState,
    note: Option<&str>,
    actions: El,
    k: &Kit,
    cx: &mut Cx<AppState>,
) -> El {
    let safe = cx.safe_area();
    let size = if is_phone(cx) { 72.0 } else { 96.0 };
    let wordmark = rich(
        "NAKO",
        vec![
            Span::new(0, 2).italic().color(k.c.bg_accent),
            Span::new(2, 4).italic(),
        ],
    )
    .font(TextStyle {
        family: Family::Named("Instrument Serif"),
        line_height: size * 1.1,
        tracking: size * 0.03,
        ..TextStyle::new(size, 400.0)
    })
    .color(k.c.text_base);

    let mut body = col().w_full().max_w(340.0).center().child(wordmark);
    if let Some(note) = note {
        body = body.child(el().h(12.0)).child(
            text(note)
                .font(caps_font(11.0, 500.0))
                .color(k.c.text_muted)
                .wrap()
                .align(Align::Center),
        );
    }
    body = body.child(el().h(22.0)).child(actions);
    if let Some(ref err) = s.auth_error {
        body = body.child(el().h(12.0)).child(
            text(err)
                .font(k.ty.text_small)
                .color(k.c.danger.fg)
                .wrap()
                .align(Align::Center),
        );
    }

    let origin = s.origin_str();
    let host = origin.split("://").nth(1).unwrap_or(&origin).to_uppercase();
    col()
        .key(key)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .pt(safe[0])
        .pr(safe[1].max(24.0))
        .pb(safe[2].max(28.0))
        .pl(safe[3].max(24.0))
        .child(col().w_full().grow(1.0).center().child(body))
        .child(
            row()
                .w_full()
                .justify_center()
                .child(text(host).font(caps_font(13.0, 600.0)).color(k.c.text_faint)),
        )
}

fn caps_font(size: f32, weight: f32) -> TextStyle {
    TextStyle {
        tracking: size * 0.16,
        ..TextStyle::new(size, weight)
    }
}

/// A spaced-caps text action: pink with an arrow when it goes ahead, muted otherwise.
fn caps_action(label: &'static str, go: bool, disabled: bool, k: &Kit) -> Button {
    let ink = if go { k.c.bg_accent } else { k.c.text_muted };
    Button::new(label)
        .variant(ButtonVariant::Ghost)
        .disabled(disabled)
        .label_with(move |_, _| {
            let label = if go { format!("{label}  \u{2192}") } else { label.to_owned() };
            text(label).font(caps_font(13.0, 600.0)).color(ink)
        })
}

fn auth_titlebar(k: &Kit, cx: &Cx<AppState>) -> El {
    if cfg!(target_os = "android") {
        return col().key("auth-titlebar");
    }
    let insets = cx.chrome_insets();
    let mut bar = WindowTitlebar::from_insets(insets)
        .key("auth-titlebar")
        .height(insets.height.max(40.0))
        .fill(k.c.bg_base);
    if let Some(controls) = window_controls(k, needs_custom_window_controls()) {
        bar = bar.trailing(controls);
    }
    bar.build(k)
}
