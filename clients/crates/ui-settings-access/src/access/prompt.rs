use super::{note, platform_mark, platform_name};
use nako_client_state::access::AccessDialog;
use nako_client_contracts::{PromptProfile, UserPrompt};
use nako_client_ui_common::icons;
use nako_client_state::{ActiveModal, AppState};
use rune::{El, col, icon, row, text};
use rune_kit::{ControlSize, CopyButton, Kit, SegmentedControl};

pub(super) fn entry(k: &Kit) -> El {
    row()
        .w_full()
        .min_h(36.0)
        .center_y()
        .gap(8.0)
        .role("button")
        .label("User prompt")
        .focusable(true)
        .hover_fill(k.c.hover)
        .on_press(AppState::view_user_prompt)
        .child(icon(&icons::FILE_TEXT, 16.0).color(k.c.icon_muted))
        .child(
            text("User prompt")
                .font(k.ty.ui)
                .color(k.c.text_base)
                .grow(1.0),
        )
        .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted))
}

fn section(label: &str, value: &str, k: &Kit, action: Option<El>) -> El {
    col()
        .w_full()
        .gap(6.0)
        .child(
            row()
                .w_full()
                .center_y()
                .child(text(label).font(k.ty.small).color(k.c.text_muted).grow(1.0))
                .children(action),
        )
        .child(
            text(value)
                .font(k.ty.body)
                .color(k.c.text_base)
                .w_full()
                .wrap()
                .selectable(true),
        )
}

pub(super) fn profiles(prompt: &UserPrompt, selected: usize, copied: bool, k: &Kit) -> El {
    let mut body = col().w_full().gap(18.0);
    let mut groups: Vec<(&PromptProfile, Vec<&str>)> = Vec::new();
    for profile in &prompt.profiles {
        let name = profile.platform.map_or("Portal", platform_name);
        if let Some((_, names)) = groups.iter_mut().find(|(other, _)| {
            other.permissions == profile.permissions
                && other.individual == profile.individual
                && other.context.as_deref().unwrap_or_default()
                    == profile.context.as_deref().unwrap_or_default()
        }) {
            names.push(name);
        } else {
            groups.push((profile, vec![name]));
        }
    }
    if groups.len() > 1 {
        let labels: Vec<_> = groups.iter().map(|(_, names)| names.join(" + ")).collect();
        let mut tabs = SegmentedControl::new(&labels, Some(selected))
            .label("Prompt account")
            .width(None)
            .on_pick(|s: &mut AppState, i, _| {
                if let ActiveModal::Access(AccessDialog::Prompt {
                    selected, copied, ..
                }) = &mut s.modal
                {
                    *selected = i;
                    *copied = false;
                }
            });
        for (i, (profile, names)) in groups.iter().enumerate() {
            if let Some(platform) = profile.platform
                && names.len() == 1
            {
                tabs = tabs.icon_el(i, platform_mark(platform, 15.0));
            }
        }
        body = body.child(tabs.build(k));
    }
    if let Some((profile, _)) = groups.get(selected) {
        let label = if profile.individual {
            "Individual permissions"
        } else {
            "Team default permissions"
        };
        let copy = CopyButton::new(&profile.permissions)
            .label("Copy permissions")
            .control_size(ControlSize::Small)
            .copied(copied)
            .on_copy(|s: &mut AppState, _| {
                if let ActiveModal::Access(AccessDialog::Prompt { copied, .. }) = &mut s.modal {
                    *copied = true;
                }
            })
            .build(k);
        body = body.child(section(label, &profile.permissions, k, Some(copy)));
        if let Some(context) = profile.context.as_deref().filter(|c| !c.is_empty()) {
            body = body.child(section("User context", context, k, None));
        }
    } else {
        body = body.child(note("No permissions prompt configured.", k));
    }
    if let Some(instructions) = &prompt.instructions {
        body = body.child(section("Team instructions", instructions, k, None));
    }
    body
}
