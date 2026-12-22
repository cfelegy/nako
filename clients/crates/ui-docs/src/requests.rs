use nako_client_contracts::{OwnerRequest, RequestDecision};
use nako_client_ui_common::icons;
use nako_client_model::{format_datetime, format_time};
use nako_client_state::AppState;
use nako_client_ui_common::{is_phone, page_header};
use rune::{Cx, Edge, El, ScrollSpec, Transition, Tx, col, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, Collapsible, ControlSize, IconButton, IconButtonVariant, Kit, scroll_bar,
};

pub fn view(
    s: &AppState,
    k: &Kit,
    cx: &mut Cx<AppState>,
    layer: &mut Vec<El>,
    width: f32,
    composer_view: fn(&AppState, &Kit, &Cx<AppState>, &mut Vec<El>) -> El,
) -> El {
    let refresh = IconButton::new(&icons::REFRESH)
        .variant(IconButtonVariant::Ghost)
        .label("Refresh requests")
        .on_press(|s: &mut AppState| s.refresh_requests())
        .build(k);
    let top = page_header("requests-header", "Requests", s, k, cx, vec![refresh]);
    let phone = is_phone(cx);
    let pad = if phone { 18.0 } else { 32.0 };
    let list_width = width.min(780.0) - 2.0 * pad;
    let mut list = col()
        .w_full()
        .max_w(780.0)
        .px(pad)
        .pb(32.0 + cx.safe_area()[2].max(cx.keyboard_inset()));
    if let Some(error) = &s.requests.error {
        list = list.child(note(error, k).pt(16.0));
    }
    if let Some(items) = &s.requests.items {
        if items.is_empty() {
            list = list.child(note("No pending requests.", k).py(12.0));
        }
        for item in items.iter().filter(|i| i.decision.is_none() && !i.expired) {
            list = list.child(pending_request(s, item, k, cx, layer, list_width, composer_view));
        }
        let mut history = items
            .iter()
            .filter(|i| i.decision.is_some() || i.expired)
            .peekable();
        if history.peek().is_some() {
            let open = s.requests.history_open;
            let mut section = Collapsible::new("History", open)
                .key("request-history")
                .arrow_always()
                .arrow_glyph(&icons::CHEVRON_RIGHT)
                .control_size(if phone {
                    ControlSize::ExtraLarge
                } else {
                    ControlSize::Large
                })
                .on_toggle(|s: &mut AppState| s.requests.history_open = !s.requests.history_open);
            if s.requests.pending == 0 {
                section = section.trailing(note("No pending requests.", k));
            }
            if open {
                let mut rows: Vec<_> = history.collect();
                let handled = |r: &OwnerRequest| r.answered.or(r.expires).unwrap_or(r.created);
                rows.sort_by(|a, b| handled(b).total_cmp(&handled(a)));
                for item in rows {
                    section = section.child(history_row(s, item, k, phone));
                }
            }
            list = list.child(section.build(k));
        }
    } else if s.requests.error.is_none() {
        list = list.child(nako_client_ui_common::skeleton::list_rows(4, true, k).pt(12.0));
    }
    let viewport = col()
        .key("requests-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec::default())
        .child(list);
    col()
        .key("requests-view")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .child(top)
        .child(
            scroll_bar(k, "requests-area", "requests-scroll", viewport)
                .grow(1.0)
                .min_h(0.0)
                .w_full(),
        )
}

fn note(value: &str, k: &Kit) -> El {
    text(value).font(k.ty.small).color(k.c.text_muted).wrap()
}

fn thread_button(s: &AppState, item: &OwnerRequest, k: &Kit, phone: bool) -> El {
    let id = item.id.clone();
    let link = item.link.clone();
    let expanded = s.requests.expanded.as_ref() == Some(&id);
    Button::new(if expanded {
        "Close thread"
    } else {
        "Open thread"
    })
    .variant(ButtonVariant::Ghost)
    .control_size(if phone {
        ControlSize::Large
    } else {
        ControlSize::Small
    })
    .on_press(move |s: &mut AppState, tx: &mut Tx| {
        if let Some(url) = &link {
            if let Err(error) = tx.open_url(url) {
                s.requests.error = Some(error.to_string());
            }
        } else {
            s.request_conversation(id.clone());
        }
    })
    .build(k)
}

fn with_thread(mut content: El, s: &AppState, item: &OwnerRequest, k: &Kit) -> El {
    if s.requests.expanded.as_ref() == Some(&item.id) {
        match &s.requests.lines {
            None => content = content.child(note("Loading…", k)),
            Some(lines) if lines.is_empty() => {
                content = content.child(note("Thread unavailable.", k))
            }
            Some(lines) => {
                for line in lines {
                    content = content.child(text(line).font(k.ty.body).color(k.c.text_base).wrap());
                }
            }
        }
    }
    content
}

fn expiry(until: f64, expired: bool, k: &Kit) -> El {
    let verb = if expired { "Expired" } else { "Expires" };
    note(
        &format!(
            "{verb} {}. Verify and act manually.",
            format_datetime(until)
        ),
        k,
    )
}

fn nako_ask(question: &str, k: &Kit) -> El {
    col()
        .gap(2.0)
        .min_w(0.0)
        .child(
            text("Nako asks")
                .font(k.ty.body_medium)
                .color(k.c.text_base),
        )
        .child(
            text(question)
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap_anywhere(),
        )
}

fn history_row(s: &AppState, item: &OwnerRequest, k: &Kit, phone: bool) -> El {
    let id = item.id.clone();
    let open = s.requests.history_details.contains(&id);
    let status = match item.decision {
        Some(RequestDecision::Accept) => "Accepted",
        Some(RequestDecision::Decline) => "Declined",
        Some(RequestDecision::Reply) if item.delivery.as_deref() != Some("sent") => "Private chat",
        Some(RequestDecision::Reply) => "Replied",
        None => "Expired",
    };
    let when = item.answered.or(item.expires).unwrap_or(item.created);
    let name_width = if phone { 92.0 } else { 114.0 };
    let gap = if phone { 8.0 } else { 12.0 };
    let name = text(&item.requester)
        .font(k.ty.text_small_medium)
        .color(k.c.text_base)
        .w(name_width);
    let mut summary = row()
        .w_full()
        .shrink()
        .min_w(0.0)
        .center_y()
        .gap(gap)
        .min_h(if phone { 44.0 } else { 36.0 })
        .child(if open {
            name.wrap_anywhere().py(6.0)
        } else {
            name.truncate()
        });
    if open && phone {
        summary = summary.child(rune::spacer());
    } else {
        let ask = text(&item.ask)
            .font(k.ty.text_small)
            .color(k.c.text_base)
            .grow(1.0)
            .min_w(0.0);
        summary = summary.child(if open {
            ask.wrap_anywhere().py(7.0)
        } else {
            ask.wrap_anywhere().max_lines(1)
        });
    }
    if !phone || open {
        summary = summary.child(note(status, k)).child(
            row()
                .w(56.0)
                .justify_end()
                .child(note(&format_time(when), k)),
        );
    }
    let mut entry = Collapsible::new(format!("{}: {} · {status}", item.requester, item.ask), open)
        .key(format!("history-{id}"))
        .arrow_always()
        .arrow_end()
        .arrow_glyph(&icons::CHEVRON_RIGHT)
        .grow_header()
        .title_with(move |_, _| summary)
        .on_toggle(move |s: &mut AppState| {
            if !s.requests.history_details.remove(&id) {
                s.requests.history_details.insert(id.clone());
            }
        });
    if open {
        let mut details = col().w_full().gap(4.0).pb(8.0);
        if phone {
            details = details.child(
                text(&item.ask)
                    .font(k.ty.text_small)
                    .color(k.c.text_base)
                    .wrap_anywhere(),
            );
        } else {
            details = details.pl(name_width + gap);
        }
        if let Some(question) = &item.nako_ask {
            details = details.child(nako_ask(question, k).py(6.0));
        }
        let mut meta = col().grow(1.0).min_w(0.0).gap(4.0).child(note(
            &format!("{} · {}", item.place, format_datetime(item.created)),
            k,
        ));
        if let Some(until) = item.expires {
            meta = meta.child(expiry(until, item.expired, k));
        }
        if item.decision.is_some() {
            let delivery = match item.delivery.as_deref() {
                Some("sent" | "private") => "",
                Some("blocked") => " · Not delivered. Check the original thread.",
                Some("uncertain") => " · Delivery unconfirmed. Check the original thread.",
                _ => " · Sending…",
            };
            let mut outcome = status.to_owned();
            if let Some(when) = item.answered {
                outcome.push_str(&format!(" · {}", format_datetime(when)));
            }
            outcome.push_str(delivery);
            if let Some(value) = item.response.as_deref().filter(|v| !v.is_empty()) {
                outcome.push_str(" · ");
                outcome.push_str(value);
            }
            meta = meta.child(note(&outcome, k).wrap_anywhere());
        }
        details = details.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(meta)
                .child(thread_button(s, item, k, phone)),
        );
        entry = entry.child(with_thread(details, s, item, k));
    }
    entry
        .build(k)
        .radius(0.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], k.c.border_base)
}

fn pending_request(
    s: &AppState,
    item: &OwnerRequest,
    k: &Kit,
    cx: &Cx<AppState>,
    layer: &mut Vec<El>,
    width: f32,
    composer_view: fn(&AppState, &Kit, &Cx<AppState>, &mut Vec<El>) -> El,
) -> El {
    let phone = is_phone(cx);
    let expanded = s.requests.expanded.as_ref() == Some(&item.id);
    let header = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(3.0)
                .child(
                    text(&item.requester)
                        .font(k.ty.body_medium)
                        .color(k.c.text_base)
                        .wrap(),
                )
                .child(note(
                    &format!("{} · {}", item.place, format_datetime(item.created)),
                    k,
                )),
        )
        .child(thread_button(s, item, k, phone));
    let mut body = col()
        .key(format!("request-{}", item.id))
        .w_full()
        .gap(12.0)
        .py(20.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .child(header);
    let side = if phone { 34.0 } else { 30.0 };
    let gap = if phone { 14.0 } else { 18.0 };
    let mut content = col().min_w(0.0).gap(12.0);
    let show_ask =
        !expanded || item.expires.is_some() || s.requests.lines.as_ref().is_none_or(Vec::is_empty);
    let message_width = if item.nako_ask.is_some() {
        width
    } else {
        width - side - gap
    };
    if show_ask {
        let ask = text(&item.ask)
            .font(k.ty.body)
            .color(k.c.text_base)
            .w_full();
        let long = item.ask.contains(['\n', '\r'])
            || rune::text::measure(&item.ask, &[], k.ty.body, None).0 > message_width;
        if long {
            let id = item.id.clone();
            let full = s.requests.full_asks.contains(&id);
            let more = Button::new(if full { "Show less" } else { "Show more" })
                .variant(ButtonVariant::Ghost)
                .control_size(if phone {
                    ControlSize::Large
                } else {
                    ControlSize::Small
                })
                .expanded(full)
                .on_press(move |s: &mut AppState, tx: &mut Tx| {
                    tx.animated();
                    if !s.requests.full_asks.remove(&id) {
                        s.requests.full_asks.insert(id.clone());
                    }
                })
                .build(k)
                .px(0.0)
                .self_start();
            content = content.child(
                col()
                    .w_full()
                    .gap(4.0)
                    .child(if full { ask.wrap() } else { ask.max_lines(1) })
                    .child(more),
            );
        } else {
            content = content.child(ask.wrap());
        }
    }
    let id = item.id.clone();
    let open = s.requests.responding.as_ref() == Some(&id);
    let arrow = if open {
        &icons::CHEVRON_UP
    } else {
        &icons::CHEVRON_DOWN
    };
    let respond = IconButton::from_el(icon(arrow, 20.0).color(k.c.text_base))
        .variant(IconButtonVariant::Ghost)
        .side(side)
        .label(if open {
            "Close composer"
        } else {
            "Respond privately"
        })
        .expanded(open)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            tx.animated();
            s.toggle_instruction(&id, tx);
        })
        .build(k)
        .key(format!("respond-{}", item.id))
        .radius(side / 2.0)
        .fill(k.c.layer_02);
    let content = with_thread(content, s, item, k);
    let beside_response = if let Some(question) = &item.nako_ask {
        body = body.child(content.w_full());
        nako_ask(question, k)
    } else {
        content
    };
    body = body.child(
        row()
            .w_full()
            .items_start()
            .gap(gap)
            .child(
                beside_response
                    .grow(1.0)
                    .pt(((side - k.ty.body.line_height) / 2.0).max(0.0)),
            )
            .child(respond),
    );
    if let Some(until) = item.expires {
        body = body.child(expiry(until, false, k));
    }
    if open {
        body = body.child(composer_view(s, k, cx, layer).transition(Transition::reveal(Edge::Top)));
    }
    body
}
