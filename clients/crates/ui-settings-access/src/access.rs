use nako_client_ui_common::settings_ui::{inline_error, role_label, section_heading, setting_row};
use nako_client_state::access::{AccessDialog, AccessRequest};
use nako_client_contracts::{
    AccountStatus, ChatContact, ChatPlatform, GoogleAccess, InviteUser, MemberRole, PortalRole,
    PortalUser, SetConnection, WorkService,
};
use nako_client_ui_common::icons;
use nako_client_state::{ActiveModal, AppState};
use nako_client_ui_common::{is_phone, skeleton};
use nako_rune_ui::modal::{MODAL_PADDING, Modal};
use nako_rune_ui::slide_confirm::slide_to_confirm;
use nako_rune_ui::{TextInput, dropdown};
use rune::{Cx, El, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ComboboxOption, ControlSize, CopyButton, Kit, SegmentedControl,
};

fn note(label: &str, k: &Kit) -> El {
    text(label)
        .font(k.ty.text_small)
        .color(k.c.text_muted)
        .w_full()
        .wrap()
}

fn two_lines(title: &str, meta: &str, k: &Kit) -> El {
    with_subtitle(title, subtitle(meta, k), k)
}

fn subtitle(label: &str, k: &Kit) -> El {
    text(label)
        .font(k.ty.small)
        .color(k.c.text_muted)
        .truncate()
}

fn with_subtitle(title: &str, meta: El, k: &Kit) -> El {
    col()
        .grow(1.0)
        .min_w(0.0)
        .gap(3.0)
        .child(
            text(title)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .truncate(),
        )
        .child(meta)
}

mod connections;
mod prompt;
pub use connections::connections;

fn platform_name(platform: ChatPlatform) -> &'static str {
    match platform {
        ChatPlatform::Slack => "Slack",
        ChatPlatform::Discord => "Discord",
    }
}

fn platform_mark(platform: ChatPlatform, size: f32) -> El {
    match platform {
        ChatPlatform::Slack => icon(&connections::SLACK, size),
        ChatPlatform::Discord => {
            icon(&icons::SOURCE_DISCORD, size).color(nako_rune_ui::theme::rgb(0x6673f6))
        }
    }
}

fn platform_label(platform: ChatPlatform, k: &Kit) -> El {
    row()
        .center_y()
        .gap(4.0)
        .child(platform_mark(platform, 12.0))
        .child(subtitle(platform_name(platform), k))
}

fn connection_rows(s: &AppState, account_id: &str, k: &Kit) -> El {
    let Some(rows) = &s.access.connections else {
        return if s.access.error.is_none() {
            skeleton::list_rows(2, true, k)
        } else {
            el()
        };
    };
    let mut list = col().w_full().gap(2.0);
    for platform in [ChatPlatform::Slack, ChatPlatform::Discord] {
        let linked_id = rows
            .iter()
            .find(|c| c.account_id == account_id && c.platform == platform)
            .map(|c| c.user_id.clone());
        let mut item = row()
            .w_full()
            .center_y()
            .min_h(52.0)
            .gap(12.0)
            .child(platform_mark(platform, 20.0))
            .child(two_lines(
                platform_name(platform),
                linked_id.as_deref().unwrap_or("Not linked"),
                k,
            ));
        if linked_id.is_some() || s.owner() {
            let action = if linked_id.is_some() {
                "Unlink"
            } else {
                "Link"
            };
            item = item.child(
                Button::new(action)
                    .control_size(ControlSize::Small)
                    .variant(ButtonVariant::Neutral)
                    .disabled(s.access.busy)
                    .on_press(move |s: &mut AppState| {
                        let back = match &s.modal {
                            ActiveModal::Access(AccessDialog::User {
                                user: Some(user),
                                role,
                            }) => Some((user.clone(), *role)),
                            _ => None,
                        };
                        s.access.external_id = Default::default();
                        s.access.error = None;
                        s.modal = ActiveModal::Access(AccessDialog::Connection {
                            back,
                            platform,
                            linked_id: linked_id.clone(),
                        });
                    })
                    .build(k),
            );
        }
        list = list.child(item);
    }
    list
}

fn person_row(key: String, title: &str, subtitle: El, status: &str, phone: bool, k: &Kit) -> El {
    let initial = title
        .chars()
        .next()
        .unwrap_or('?')
        .to_uppercase()
        .to_string();
    row()
        .key(key)
        .w_full()
        .h(if phone { 70.0 } else { 66.0 })
        .center_y()
        .gap(12.0)
        .child(
            el().size(34.0, 34.0)
                .radius(17.0)
                .center()
                .fill(k.c.layer_03)
                .child(text(initial).font(k.ty.ui).color(k.c.text_base)),
        )
        .child(with_subtitle(title, subtitle, k))
        .child(text(status).font(k.ty.ui).color(k.c.text_muted))
}

pub fn users(s: &AppState, k: &Kit, phone: bool) -> El {
    let mut header = row().w_full().center_y().gap(8.0);
    if !phone {
        header = header.child(text("Users").font(k.ty.body_medium).color(k.c.text_base));
    }
    let search = TextInput::new("settings-users-filter", &s.access.users_filter)
        .width(None)
        .leading_icon(&icons::SEARCH)
        .placeholder("Search users")
        .label("Search users")
        .on_edit(|s: &mut AppState| &mut s.access.users_filter)
        .build(k);
    let invite = Button::new("Invite user")
        .variant(ButtonVariant::Submit)
        .icon(&icons::PLUS)
        .disabled(s.access.busy || s.access.users.is_none())
        .on_press(|s: &mut AppState| s.edit_user(None))
        .build(k);
    let mut list = col().w_full().child(
        header
            .child(el().grow(1.0).min_w(0.0).child(search))
            .child(invite),
    );
    if !matches!(s.modal, ActiveModal::Access(_))
        && let Some(err) = s.access.error.as_deref()
    {
        return list.child(inline_error(err, k));
    }
    let Some(data) = &s.access.users else {
        return list.child(skeleton::list_rows(4, true, k));
    };
    let query = s.access.users_filter.text.trim().to_lowercase();
    let matches = |value: &str| query.is_empty() || value.to_lowercase().contains(&query);
    let mut empty = true;
    for user in &data.users {
        let owner = user.role == PortalRole::Owner;
        let name = user.name.trim();
        let title = match (owner, name) {
            (true, "") => "You".to_owned(),
            (true, _) => format!("{name} (you)"),
            _ => name.to_owned(),
        };
        let mut found =
            matches(&title) || matches("Portal") || user.account_id.eq_ignore_ascii_case(&query);
        let mut platforms = Vec::new();
        if let Some(intent) = &user.invite_connection {
            platforms.push(intent.platform);
            found |= matches(&intent.user_id) || matches(platform_name(intent.platform));
        }
        for link in data
            .connections
            .iter()
            .flatten()
            .filter(|c| c.account_id == user.account_id)
        {
            platforms.push(link.platform);
            found |= matches(&link.user_id) || matches(platform_name(link.platform));
        }
        if !found {
            continue;
        }
        let status = if user.status == AccountStatus::Active && !platforms.is_empty() {
            "Portal"
        } else {
            user.status.as_str()
        };
        let mut meta = row().center_y().gap(4.0).child(subtitle(status, k));
        for platform in platforms {
            meta = meta
                .child(subtitle("·", k))
                .child(platform_label(platform, k));
        }
        let mut item = person_row(
            format!("user-{}", user.account_id),
            &title,
            meta,
            role_label(user.role),
            phone,
            k,
        );
        if !empty {
            item = item.border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base);
        }
        empty = false;
        item = if owner {
            item.child(el().w(15.0))
        } else {
            let user = user.clone();
            item.role("button")
                .label(format!("Manage {}", user.name))
                .focusable(true)
                .hover_fill(k.c.hover)
                .on_press(move |s: &mut AppState| s.edit_user(Some(&user)))
                .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted))
        };
        list = list.child(item);
    }
    for contact in data.contacts.iter().flatten() {
        let platform = platform_name(contact.platform);
        if !matches(&contact.name) && !matches(platform) && !matches(&contact.user_id) {
            continue;
        }
        let mut item = person_row(
            format!("contact-{platform}-{}", contact.user_id),
            &contact.name,
            platform_label(contact.platform, k),
            "Not linked",
            phone,
            k,
        );
        if !empty {
            item = item.border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base);
        }
        empty = false;
        let contact = contact.clone();
        list = list.child(
            item.role("button")
                .focusable(true)
                .hover_fill(k.c.hover)
                .label(format!("Manage {platform} account {}", contact.name))
                .on_press(move |s: &mut AppState| s.edit_contact(contact.clone()))
                .child(icon(&icons::CHEVRON_RIGHT, 15.0).color(k.c.icon_muted)),
        );
    }
    if empty && !query.is_empty() {
        list = list.child(note("No matching users", k).pt(12.0));
    }
    list
}

fn contact_form(
    s: &AppState,
    contact: &ChatContact,
    invite: bool,
    target: Option<&str>,
    role: MemberRole,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let platform = platform_name(contact.platform);
    let tabs = SegmentedControl::new(&["Link existing", "Invite new"], Some(invite as usize))
        .label("Portal access")
        .on_pick(|s: &mut AppState, i, _| {
            if let ActiveModal::Access(AccessDialog::Contact { invite, .. }) = &mut s.modal {
                *invite = i == 1;
                s.access.role_picker = Default::default();
                s.access.error = None;
            }
        })
        .build(k);
    let body = col()
        .w_full()
        .gap(14.0)
        .child(row().w_full().child(two_lines(
            &contact.name,
            &format!("{platform} · {}", contact.user_id),
            k,
        )))
        .child(tabs);
    if invite {
        return body.child(user_form(s, None, role, k, layer));
    }
    let options: Vec<_> = s
        .link_targets(contact.platform)
        .map(|u| ComboboxOption::new(&u.account_id, &u.name))
        .collect();
    if options.is_empty() {
        return body.child(note(
            &format!("No Portal users available to link to {platform}."),
            k,
        ));
    }
    let picker = dropdown(
        k,
        "portal-target",
        "Portal account",
        target,
        &s.access.role_picker,
        &options,
        |s: &mut AppState| &mut s.access.role_picker,
    )
    .configure(|menu| {
        menu.on_choose(|s: &mut AppState, id, _| {
            if let ActiveModal::Access(AccessDialog::Contact { target, .. }) = &mut s.modal {
                *target = Some(id.to_owned());
            }
        })
    })
    .build(k, layer);
    body.child(setting_row("Portal account", k, picker))
}

fn user_form(
    s: &AppState,
    user: Option<&PortalUser>,
    role: MemberRole,
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let mut body = col().w_full().gap(12.0);
    if let Some(user) = user {
        body = body.child(
            text(&user.name)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .w_full()
                .wrap(),
        );
    } else {
        body = body.child(
            TextInput::new("invite-name", &s.access.invite_name)
                .width(None)
                .placeholder("Display name")
                .label("Display name")
                .on_edit(|s: &mut AppState| &mut s.access.invite_name)
                .build(k),
        );
    }
    let roles = [
        ComboboxOption::new("user", "User"),
        ComboboxOption::new("admin", "Admin"),
    ];
    let picker = dropdown(
        k,
        "invite-role",
        "Role",
        Some(role.as_str()),
        &s.access.role_picker,
        &roles,
        |s: &mut AppState| &mut s.access.role_picker,
    )
    .configure(|menu| {
        menu.on_choose(|s: &mut AppState, id, _| {
            if let ActiveModal::Access(
                AccessDialog::User { role, .. } | AccessDialog::Contact { role, .. },
            ) = &mut s.modal
            {
                *role = if id == "admin" {
                    MemberRole::Admin
                } else {
                    MemberRole::User
                };
            }
        })
    })
    .build(k, layer);
    body = body.child(setting_row("Role", k, picker));
    let Some(user) = user else { return body };
    if user.active_member() {
        body = body
            .child(prompt::entry(k))
            .child(section_heading("Connected accounts", k))
            .child(connection_rows(s, &user.account_id, k));
    }
    if user.status == AccountStatus::Revoked {
        body = body.child(note(
            "Only invite the same person again. They’ll regain access to their chat history.",
            k,
        ));
    }
    if let Some(intent) = &user.invite_connection {
        body = body.child(note(
            &format!(
                "Links {} · {} on signup.",
                platform_name(intent.platform),
                intent.user_id
            ),
            k,
        ));
    }
    if user.status == AccountStatus::Invited {
        body = body.child(note(
            "Creating another link cancels the previous invite.",
            k,
        ));
    }
    if user.status != AccountStatus::Revoked {
        let user = user.clone();
        body = body.child(
            Button::new("Revoke access")
                .variant(ButtonVariant::Ghost)
                .icon(&icons::TRASH)
                .on_press(move |s: &mut AppState| {
                    s.modal = ActiveModal::Access(AccessDialog::Revoke(user.clone()))
                })
                .build(k),
        );
    }
    body
}

fn incomplete(s: &AppState, dialog: &AccessDialog) -> bool {
    match dialog {
        AccessDialog::Slack => s.access.link_code.text.trim().is_empty(),
        AccessDialog::Github => s.access.github_token.text.trim().is_empty(),
        AccessDialog::Google { products, .. } => products.is_empty(),
        AccessDialog::Application => {
            s.access.client_id.text.trim().is_empty()
                || s.access.client_secret.text.trim().is_empty()
        }
        _ => false,
    }
}

fn submit(s: &mut AppState) {
    let ActiveModal::Access(dialog) = &s.modal else {
        return;
    };
    if s.access.busy || incomplete(s, dialog) {
        return;
    }
    let request = match dialog.clone() {
        AccessDialog::Slack => s.access.claim(),
        AccessDialog::Github => s.access.github(),
        AccessDialog::Google { products, .. } => {
            AccessRequest::StartGoogle(GoogleAccess { products })
        }
        AccessDialog::Application => s.access.application(),
        AccessDialog::DisconnectService(service) => AccessRequest::DisconnectService(service),
        AccessDialog::Connection {
            back,
            platform,
            linked_id,
        } => {
            let target = back.map(|(u, _)| u.account_id);
            if let Some(user_id) = linked_id {
                AccessRequest::Disconnect(target, SetConnection { platform, user_id })
            } else {
                let Some(id) = target else { return };
                let user_id = s.access.external_id.text.trim().to_owned();
                if user_id.is_empty() {
                    return;
                }
                AccessRequest::Connect(id, SetConnection { platform, user_id })
            }
        }
        AccessDialog::User {
            user: Some(user),
            role,
        } if user.status == AccountStatus::Active => AccessRequest::Role(user.account_id, role),
        AccessDialog::User { user, role } => {
            let (name, account_id) = match user {
                Some(user) => (user.name, Some(user.account_id)),
                None => (s.access.invite_name.text.trim().to_owned(), None),
            };
            AccessRequest::Invite(InviteUser {
                name,
                role,
                account_id,
                connection: None,
            })
        }
        AccessDialog::Contact {
            contact,
            invite,
            target,
            role,
        } => {
            let connection = SetConnection {
                platform: contact.platform,
                user_id: contact.user_id,
            };
            if invite {
                AccessRequest::Invite(InviteUser {
                    name: s.access.invite_name.text.trim().to_owned(),
                    role,
                    account_id: None,
                    connection: Some(connection),
                })
            } else {
                let Some(id) = target else { return };
                AccessRequest::Connect(id, connection)
            }
        }
        AccessDialog::Revoke(user) => AccessRequest::Revoke(user.account_id),
        AccessDialog::InviteLink { .. } | AccessDialog::Prompt { .. } => return,
    };
    s.request_access(request);
}

pub fn dialog(
    s: &AppState,
    dialog: &AccessDialog,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
) {
    let mut menus = Vec::new();
    let (title, action, body) = match dialog {
        AccessDialog::Slack => ("Connect Slack", "Connect", connections::slack_form(s, k)),
        AccessDialog::Github => ("Connect GitHub", "Connect", connections::github_form(s, k)),
        AccessDialog::Google { products, expanded } => (
            "Connect Google",
            "Continue to Google",
            connections::google_form(products, *expanded, k),
        ),
        AccessDialog::Application => (
            "Connect ERP application",
            "Connect",
            connections::application_form(s, k),
        ),
        AccessDialog::DisconnectService(service) => (
            match service {
                WorkService::Github => "Disconnect GitHub?",
                WorkService::Erp => "Disconnect ERP?",
                WorkService::Google => "Disconnect Google?",
            },
            "Disconnect",
            note(
                if *service == WorkService::Google {
                    "Google access stops in all chats. Private Google chats become read-only. Past messages stay."
                } else {
                    "Nako will lose access until you reconnect. It won’t switch back to the shared account."
                },
                k,
            ),
        ),
        AccessDialog::Connection {
            back,
            platform,
            linked_id,
        } => {
            let name = platform_name(*platform);
            let member = back
                .as_ref()
                .map_or("your Portal account", |(u, _)| u.name.as_str());
            if let Some(id) = linked_id {
                (
                    "Unlink account?",
                    "Unlink",
                    note(
                        &format!(
                            "Unlink {name} ID {id} from {member}? This stops access through that account. Linking again starts a new chat history."
                        ),
                        k,
                    ),
                )
            } else {
                let label = format!("{name} user ID");
                let help = format!(
                    "Verify that this {name} ID belongs to {member}. It will use their Portal permissions."
                );
                let input = TextInput::new("connection-user-id", &s.access.external_id)
                    .width(None)
                    .label(&label)
                    .placeholder(&label)
                    .on_edit(|s: &mut AppState| &mut s.access.external_id)
                    .build(k);
                (
                    "Link account",
                    "Link",
                    col().w_full().gap(12.0).child(note(&help, k)).child(input),
                )
            }
        }
        AccessDialog::Prompt {
            user,
            data,
            selected,
            copied,
            ..
        } => {
            let content = match data {
                Some(data) => prompt::profiles(data.prompt(), *selected, *copied, k),
                None => match &s.access.error {
                    Some(error) => inline_error(error, k),
                    None => skeleton::list_rows(3, true, k),
                },
            };
            Modal::new("user-prompt", "User prompt")
                .back_button()
                .width(390.0)
                .child(
                    text(&user.name)
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .w_full()
                        .wrap(),
                )
                .child(content.mt(16.0))
                .build(k, cx, layer);
            return;
        }
        AccessDialog::InviteLink { url, copied } => {
            let copy = CopyButton::new(url)
                .show_label(true)
                .control_size(ControlSize::Large)
                .copied(*copied)
                .on_copy(|s: &mut AppState, _| {
                    if let ActiveModal::Access(AccessDialog::InviteLink { copied, .. }) =
                        &mut s.modal
                    {
                        *copied = true;
                    }
                })
                .build(k);
            Modal::new("invite-link", "Invite link")
                .width(390.0)
                .child(note(
                    "Send this link privately. It works once and expires in one hour.",
                    k,
                ))
                .child(
                    text(url)
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .truncate()
                        .selectable(true),
                )
                .footer(row().w_full().justify_end().child(copy))
                .build(k, cx, layer);
            return;
        }
        AccessDialog::User { user, role } => {
            let active = user
                .as_ref()
                .is_some_and(|u| u.status == AccountStatus::Active);
            (
                if active { "Manage user" } else { "Invite user" },
                if active {
                    "Save role"
                } else {
                    "Create invite link"
                },
                user_form(s, user.as_ref(), *role, k, &mut menus),
            )
        }
        AccessDialog::Contact {
            contact,
            invite,
            target,
            role,
        } => (
            match contact.platform {
                ChatPlatform::Slack => "Slack account",
                ChatPlatform::Discord => "Discord account",
            },
            if *invite {
                "Create invite link"
            } else {
                "Link accounts"
            },
            contact_form(s, contact, *invite, target.as_deref(), *role, k, &mut menus),
        ),
        AccessDialog::Revoke(user) => (
            "Revoke access?",
            "Revoke",
            note(
                &format!(
                    "Sign {} out on every device, unlink their accounts and cancel their invites. Their Portal chats will be kept.",
                    user.name
                ),
                k,
            ),
        ),
    };
    let busy = s.access.busy;
    let destructive = matches!(
        dialog,
        AccessDialog::Revoke(_)
            | AccessDialog::DisconnectService(_)
            | AccessDialog::Connection {
                linked_id: Some(_),
                ..
            }
    );
    let danger = nako_rune_ui::theme::danger_submit_kit(k);
    let kit = if destructive { &danger } else { k };
    let phone = is_phone(cx);
    let linking = matches!(
        dialog,
        AccessDialog::Connection {
            linked_id: None,
            ..
        }
    );
    let footer = if phone && destructive {
        slide_to_confirm(
            "access-confirm",
            &format!("Slide to {}", action.to_lowercase()),
            busy,
            cx.window_size().0 - MODAL_PADDING * 2.0,
            kit,
            cx,
            submit,
        )
    } else {
        let mut footer = row().w_full().justify_end().gap(8.0);
        if !phone {
            footer = footer.child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Large)
                    .disabled(busy)
                    .on_press(AppState::close_modal)
                    .build(k),
            );
        }
        let missing_target = matches!(
            dialog,
            AccessDialog::Contact {
                invite: false,
                target: None,
                ..
            }
        );
        let missing_name = matches!(
            dialog,
            AccessDialog::User { user: None, .. } | AccessDialog::Contact { invite: true, .. }
        ) && s.access.invite_name.text.trim().is_empty();
        let action = Button::new(action)
            .variant(ButtonVariant::Submit)
            .control_size(ControlSize::Large)
            .disabled(
                busy || incomplete(s, dialog)
                    || missing_target
                    || missing_name
                    || (linking && s.access.external_id.text.trim().is_empty()),
            )
            .on_press(submit)
            .build(kit);
        footer.child(if phone { action.grow(1.0) } else { action })
    };
    Modal::new("access-dialog", title)
        .width(390.0)
        .child(if busy { body.inert() } else { body })
        .footer(
            col()
                .w_full()
                .gap(10.0)
                .children(s.access.error.as_deref().map(|e| inline_error(e, k)))
                .child(footer),
        )
        .build(k, cx, layer);
    layer.append(&mut menus);
}
