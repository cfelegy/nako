use nako_client_state::{AppState, Login, login_point};
use rune::{El, ScrollSpec, Tx, col, text};
use rune_kit::{Button, ButtonVariant, Kit};

pub(super) fn panel(login: &Login, k: &Kit, w: f32, h: f32) -> El {
        let width = (w - 36.).clamp(1., 400.);
        let title = if login.choice.is_some() {
            "Which account?"
        } else {
            "Signing in privately…"
        };
        let mut body = col()
            .w(width)
            .gap(12.)
            .child(text(title).font(k.ty.ui_medium).color(k.c.text_base))
            .child(
                text(login.origin.as_deref().unwrap_or_default())
                    .font(k.ty.mono)
                    .color(k.c.text_muted)
                    .w_full()
                    .wrap(),
            );
        if let Some(choice) = &login.choice {
            for (i, account) in choice.accounts.iter().enumerate() {
                let id = choice.id.clone();
                let click = id.clone();
                body = body.child(
                    Button::new(format!("{}. {account}", i + 1))
                        .variant(ButtonVariant::Outline)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            login_point(s, tx, &click, i as u32, true)
                        })
                        .build(k)
                        .w_full()
                        .on_hover_change(move |s: &mut AppState, over, tx| {
                            login_point(s, tx, &id, if over { i as u32 } else { u32::MAX }, false)
                        }),
                );
            }
            let id = choice.id.clone();
            body = body.child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        login_point(s, tx, &id, u32::MAX, true)
                    })
                    .build(k),
            );
        }
        body.max_h((h - 20.).max(1.)).scroll(ScrollSpec::default())
    }
