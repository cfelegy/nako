use crate::icons;
use nako_client_state::{AppState, Feedback};
use rune::{El, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

/// Quiet flat section label.
pub fn section_heading(title: &str, k: &Kit) -> El {
    text(title)
        .font(k.ty.small)
        .color(k.c.text_muted)
        .pt(14.0)
        .pb(2.0)
}

/// Flat label-left, control-right row (36pt minimum height).
pub fn setting_row(label: &str, k: &Kit, control: El) -> El {
    control_row(text(label).font(k.ty.ui).color(k.c.text_base), control)
}

pub fn control_row(label: El, control: El) -> El {
    row()
        .w_full()
        .min_h(36.0)
        .center_y()
        .justify_between()
        .gap(16.0)
        .child(label)
        .child(control)
}

pub fn kv_row(label: &str, value: impl Into<String>, k: &Kit) -> El {
    row()
        .w_full()
        .min_h(32.0)
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(text(label).font(k.ty.text_small).color(k.c.text_muted))
        .child(text(value.into()).font(k.ty.mono).color(k.c.text_base).truncate())
}

pub fn inline_error(error: &str, k: &Kit) -> El {
    row().w_full().center_y().gap(8.0)
        .child(icon(&icons::CIRCLE_ALERT, 16.0).color(k.c.danger.icon))
        .child(
            rune_kit::headless::TextField::error_live_region(text(error))
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .grow(1.0).min_w(0.0).wrap(),
        )
}

pub fn form_error(s: &AppState, k: &Kit) -> Option<El> {
    s.settings.form_error.as_deref().map(|e| inline_error(e, k))
}

pub fn action_error(feedback: Option<&Feedback>, k: &Kit) -> Option<El> {
    match feedback {
        Some(Feedback::Error(error)) => Some(inline_error(error, k)),
        _ => None,
    }
}

pub fn action_button(label: &'static str, variant: ButtonVariant, feedback: Option<&Feedback>, k: &Kit) -> Button {
    let button = Button::new(label).control_size(ControlSize::Small);
    match feedback {
        Some(Feedback::Pending) => button.variant(variant).disabled(true),
        Some(Feedback::Done(_)) => {
            let color = k.c.success.icon;
            button.variant(ButtonVariant::Neutral).disabled(true).label_with(move |font, ink| {
                // Keep the label's measured width while showing the check.
                row().child(text(label).font(font).color(ink.alpha(0.0)))
                    .child(row().absolute(0.0, 0.0).w_full().h_full().center()
                        .child(icon(&icons::CHECK, 16.0).color(color)))
            })
        }
        _ => button.variant(variant),
    }
}


pub fn role_label(role: nako_client_contracts::PortalRole) -> &'static str {
    match role {
        nako_client_contracts::PortalRole::Owner => "Owner",
        nako_client_contracts::PortalRole::Admin => "Admin",
        nako_client_contracts::PortalRole::User => "User",
    }
}
