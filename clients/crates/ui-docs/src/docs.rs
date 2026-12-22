use nako_client_backend_types::BackendCmd;
use nako_client_model::{DocContentResponse, DocSearchHit, DocSummary};
use nako_client_state::AppState;
use nako_client_ui_common::{icons, markdown as chat, skeleton};
use rune::{Color, El, Icon, col, el, icon, row, text};
use rune_kit::{
    Badge, BadgeVariant, Button, ButtonVariant, Collapsible, ControlSize, Kit, SegmentedControl,
};
use std::collections::BTreeMap;
use std::rc::Rc;

pub fn doc_type_icon(doc_type: &str) -> &'static Icon {
    match doc_type {
        "sheet" | "csv" => &icons::TABLE_2,
        "slides" => &icons::PRESENTATION,
        _ => &icons::FILE_TEXT,
    }
}

pub fn sync_chip(s: &AppState, k: &Kit) -> Option<El> {
    let list = s.docs.list.as_ref()?;
    if !list.initialized {
        return None;
    }
    let failing = !list.healthy;
    let sync_label = if failing {
        "sync failing".to_owned()
    } else if let Some(ref at) = list.synced_at {
        format!("synced {}", at.get(..10).unwrap_or(at))
    } else {
        return None;
    };
    Some(
        row()
            .key("docs-sync-chip")
            .center_y()
            .gap(6.0)
            .child(
                el().size(6.0, 6.0).radius(3.0).fill(if failing {
                    k.c.danger.icon
                } else {
                    k.c.success.icon
                }),
            )
            .child(text(sync_label).font(k.ty.small).color(k.c.text_muted)),
    )
}

pub fn doc_hit_row(hit: &DocSearchHit, k: &Kit) -> El {
    let doc_id = hit.doc_id.clone();
    let tab = (!hit.tab.is_empty()).then(|| hit.tab.clone());
    let folder = hit.folder_path.trim();

    let source = row()
        .center_y()
        .gap(8.0)
        .min_w(0.0)
        .child(icon(doc_type_icon(&hit.doc_type), 14.0).color(k.c.icon_muted))
        .child(
            text(&hit.name)
                .font(k.ty.small_medium)
                .color(k.c.text_base)
                .min_w(0.0)
                .truncate(),
        );

    let mut details = row().center_y().gap(8.0).grow(1.0).min_w(0.0);
    if !folder.is_empty() {
        details = details.child(
            text(folder)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .min_w(0.0)
                .grow(1.0)
                .truncate(),
        );
    } else {
        details = details.child(el().grow(1.0));
    }
    if !hit.heading.is_empty() {
        details = details.child(
            text(&hit.heading)
                .font(k.ty.small)
                .color(k.c.text_faint)
                .truncate(),
        );
    }
    details = details.child(Badge::new("Doc").variant(BadgeVariant::Subtle).build(k));

    let hdr = row()
        .w_full()
        .center_y()
        .gap(6.0)
        .flex_wrap()
        .child(source)
        .child(details);

    let mut content = col().grow(1.0).min_w(0.0).gap(4.0).child(hdr);
    if !hit.snippet.trim().is_empty() {
        content = content.child(
            text(hit.snippet.trim())
                .font(k.ty.text_small)
                .color(k.c.text_base)
                .wrap()
                .max_lines(2),
        );
    }

    row()
        .key(format!("dhit-{}-{}", hit.doc_id, hit.location))
        .role("button")
        .label(&hit.name)
        .focusable(true)
        .w_full()
        .center_y()
        .gap(8.0)
        .px(8.0)
        .py(8.0)
        .min_h(44.0)
        .radius(6.0)
        .hover_fill(k.c.hover)
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
            s.open_context_doc(doc_id.clone(), tab.clone(), tx);
        })
        .child(content)
        .child(
            el().size(44.0, 44.0)
                .center()
                .child(icon(&icons::CHEVRON_RIGHT, 14.0).color(k.c.icon_muted)),
        )
}

pub fn docs_browser(s: &AppState, k: &Kit) -> El {
    let mut list = col().w_full().gap(4.0);
    let q = s.settings.context.bar.query().text.as_str();

    let active_search = !s.demo_mode
        && !s.docs.search_query.is_empty()
        && s.docs.search_query.trim() == q;

    if s.docs.searching && active_search {
        return list.child(skeleton::gateway_log_rows(4, k));
    }

    if active_search {
        if s.docs.search_hits.is_empty() && s.settings.page_error.is_some() {
            return list;
        }
        if s.docs.search_hits.is_empty() {
            return list.child(
                el().py(8.0).child(
                    text("No matching docs.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                ),
            );
        }
        for hit in &s.docs.search_hits {
            list = list.child(doc_hit_row(hit, k));
        }
        return list;
    }

    if s.docs.loading_list && s.docs.list.is_none() {
        return list.child(skeleton::list_rows(6, false, k));
    }

    let Some(ref resp) = s.docs.list else {
        return list.child(
            el().py(8.0).child(
                text("No synced docs found.")
                    .font(k.ty.text_small)
                    .color(k.c.text_muted),
            ),
        );
    };

    if !resp.sync_error.is_empty() {
        list = list.child(
            el().px(10.0)
                .py(8.0)
                .radius(6.0)
                .fill(k.c.danger.bg)
                .child(
                    text(&resp.sync_error)
                        .font(k.ty.small)
                        .color(k.c.danger.fg)
                        .wrap(),
                ),
        );
    }

    let low = q.to_ascii_lowercase();
    let mut by_folder: BTreeMap<&str, Vec<&DocSummary>> = BTreeMap::new();
    for doc in &resp.docs {
        if !low.is_empty()
            && !doc.name.to_ascii_lowercase().contains(&low)
            && !doc.folder_path.to_ascii_lowercase().contains(&low)
        {
            continue;
        }
        let folder = if doc.folder_path.trim().is_empty() {
            "Root"
        } else {
            doc.folder_path.as_str()
        };
        by_folder.entry(folder).or_default().push(doc);
    }

    if by_folder.is_empty() {
        return list.child(
            el().py(8.0).child(
                text(if low.is_empty() {
                    "No synced docs found."
                } else {
                    "No matching docs."
                })
                .font(k.ty.text_small)
                .color(k.c.text_muted),
            ),
        );
    }

    for (folder, docs) in by_folder {
        let open = !s.docs.folded_folders.contains(folder);
        let fkey = folder.to_owned();
        let folder_name = folder.to_owned();
        let muted = k.c.text_muted;

        let mut items = col().w_full().gap(2.0);
        for doc in docs {
            let id = doc.doc_id.clone();
            let date = doc.modified_time.get(..10).unwrap_or(&doc.modified_time);
            let mut item = row()
                .key(format!("doc-{}", doc.doc_id))
                .role("button")
                .label(&doc.name)
                .focusable(true)
                .w_full()
                .center_y()
                .gap(8.0)
                .px(8.0)
                .py(8.0)
                .radius(6.0)
                .fill(Color::TRANSPARENT)
                .hover_fill(k.c.hover)
                .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
                    s.open_context_doc(id.clone(), None, tx);
                })
                .child(icon(doc_type_icon(&doc.doc_type), 14.0).color(k.c.icon_muted))
                .child(
                    text(&doc.name)
                        .font(k.ty.ui)
                        .color(k.c.text_base)
                        .grow(1.0)
                        .min_w(0.0)
                        .truncate(),
                );
            if !date.is_empty() {
                item = item.child(text(date).font(k.ty.small).color(k.c.text_faint));
            }
            items = items.child(item);
        }

        list = list.child(
            Collapsible::new(folder, open)
                .ghost()
                .control_size(ControlSize::Small)
                .arrow_always()
                .title_with(move |font, _| text(folder_name).font(font).color(muted).truncate())
                .on_toggle(move |s: &mut AppState| {
                    if !s.docs.folded_folders.remove(&fkey) {
                        s.docs.folded_folders.insert(fkey.clone());
                    }
                })
                .child(items)
                .build(k)
                .key(format!("dfolder-{folder}")),
        );
    }

    list
}

pub fn doc_reader_inline(s: &AppState, k: &Kit, phone: bool) -> El {
    let mut inner = col()
        .key("context-doc-reader")
        .w_full()
        .max_w(820.0)
        .gap(14.0);

    if !phone {
        let mut bar = row()
            .w_full()
            .center_y()
            .justify_between()
            .gap(8.0)
            .pb(10.0)
            .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
            .child(
                Button::new("Back to context")
                    .icon(&icons::ARROW_LEFT)
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut AppState| s.close_context_doc())
                    .build(k)
                    .key("context-doc-back"),
            );
        if let Some(ref content) = s.docs.content {
            let remotes = &content.doc().remotes;
            if !remotes.is_empty() {
                let mut links = row().center_y().gap(6.0);
                for remote in remotes {
                    let url = remote.url.clone();
                    links = links.child(
                        Button::new(&remote.label)
                            .variant(ButtonVariant::Ghost)
                            .control_size(ControlSize::Small)
                            .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                                let _ = tx.open_url(&url);
                            })
                            .build(k),
                    );
                }
                bar = bar.child(links);
            }
        }
        inner = inner.child(bar);
    }

    if s.docs.loading_doc {
        inner = inner.child(skeleton::doc_reader(k));
    } else if let Some(ref content) = s.docs.content {
        inner = render_doc_content(s, inner, content, phone, k);
    } else {
        inner = inner.child(
            col()
                .w_full()
                .py(32.0)
                .center()
                .gap(8.0)
                .child(icon(&icons::LIBRARY, 24.0).color(k.c.icon_faint))
                .child(
                    text("Document unavailable.")
                        .font(k.ty.text_small)
                        .color(k.c.text_muted),
                ),
        );
    }

    inner
}

fn render_doc_content(
    s: &AppState,
    mut col_el: El,
    content: &DocContentResponse,
    phone: bool,
    k: &Kit,
) -> El {
    let doc = content.doc();
    let mut meta = row().w_full().flex_wrap().center_y().gap(8.0);
    if !doc.folder_path.is_empty() {
        meta = meta.child(
            Badge::new(&doc.folder_path)
                .variant(BadgeVariant::Subtle)
                .build(k),
        );
    }
    if !doc.doc_type.is_empty() {
        meta = meta.child(
            Badge::new(&doc.doc_type)
                .variant(BadgeVariant::Subtle)
                .build(k),
        );
    }
    if !doc.modified_time.is_empty() {
        meta = meta.child(
            text(format!("Updated {}", doc.modified_time))
                .font(k.ty.small)
                .color(k.c.text_faint),
        );
    }
    if phone {
        for remote in &doc.remotes {
            let url = remote.url.clone();
            meta = meta.child(
                Button::new(&remote.label)
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |_: &mut AppState, tx: &mut rune::Tx| {
                        let _ = tx.open_url(&url);
                    })
                    .build(k),
            );
        }
    }

    col_el = col_el
        .child(
            text(&doc.name)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .wrap(),
        )
        .child(meta);

    if let DocContentResponse::Sheet {
        tabs, active_tab, ..
    } = content
        && !tabs.is_empty()
    {
        let labels: Vec<String> = tabs.iter().map(|t| t.title.clone()).collect();
        let active_idx = tabs
            .iter()
            .position(|t| t.title == *active_tab)
            .or(Some(0));
        let doc_id = doc.doc_id.clone();
        let tab_titles = labels.clone();
        col_el = col_el.child(
            SegmentedControl::new(&labels, active_idx)
                .as_tabs()
                .fit()
                .on_pick(move |s: &mut AppState, idx, _| {
                    if let Some(title) = tab_titles.get(idx) {
                        s.docs.loading_doc = true;
                        s.send_cmd(BackendCmd::LoadDocItem {
                            id: doc_id.clone(),
                            tab: Some(title.clone()),
                        });
                    }
                })
                .build(k),
        );
    }

    if let DocContentResponse::Markdown { markdown: md, .. }
    | DocContentResponse::Slides { markdown: md, .. } = content
        && !md.trim().is_empty()
    {
        let refs = Rc::new(s.ref_lookup());
        col_el = col_el.child(
            chat::portal_markdown(
                md,
                false,
                None,
                false,
                &refs,
                k,
                chat::CodeFrames::new(s, phone, ("doc", &doc.doc_id)),
            )
            .key(format!("doc-md-{}", doc.doc_id)),
        );
    } else if let DocContentResponse::Sheet {
        rows, truncated, ..
    } = content
    {
        let mut table = col().w_full().gap(4.0).py(6.0);
        for (idx, r) in rows.iter().take(120).enumerate() {
            table = table.child(
                el().w_full()
                    .py(4.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                    .child(
                        text(r.join("  |  "))
                            .font(if idx == 0 {
                                k.ty.small_medium
                            } else {
                                k.ty.mono
                            })
                            .color(if idx == 0 {
                                k.c.text_base
                            } else {
                                k.c.text_muted
                            })
                            .wrap()
                            .selectable(true),
                    ),
            );
        }
        if *truncated {
            table = table.child(
                text("(table truncated)")
                    .font(k.ty.small)
                    .color(k.c.text_faint),
            );
        }
        col_el = col_el.child(table);
    } else if let DocContentResponse::Text { text: plain, .. } = content {
        col_el = col_el.child(
            text(plain)
                .font(k.ty.body)
                .color(k.c.text_base)
                .wrap()
                .selectable(true),
        );
    } else if let DocContentResponse::Slides { slides, .. } = content {
        for slide in slides {
            col_el = col_el.child(
                col()
                    .w_full()
                    .gap(6.0)
                    .py(10.0)
                    .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_base)
                    .child(
                        text(format!("Slide {}: {}", slide.index + 1, slide.title))
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base),
                    )
                    .child(
                        text(&slide.notes)
                            .font(k.ty.text_small)
                            .color(k.c.text_muted)
                            .wrap(),
                    ),
            );
        }
    }

    col_el
}
