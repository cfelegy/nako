use nako_rune_ui::modal::{MODAL_PADDING, Modal};
use nako_client_ui_common::desktop_actions::primary_action;
use nako_client_ui_common::layout as sidebar;
use nako_client_backend_types::file_api_url;
use nako_client_ui_common::icons;
use nako_client_model::{
    DesktopInfo, DesktopState, is_html_path, is_image_path, is_video_path, previewable_file,
};
use nako_client_state::{
    ActiveModal, AppState, ChatFiles, LightboxItem, Thumbnail, chat_file_item, inline_key,
};
use nako_rune_ui::TextInput;
use rune::{
    Align, Color, Cursor, Cx, Drag, El, Phase, ScrollSpec, Spring, SurfaceFit, TextEdit, Tx, col,
    el, icon, row, text,
};
use rune_kit::{
    Button, ButtonVariant, IconButton, IconButtonVariant, Kit, SidebarRow, WindowTitlebar,
};
use std::sync::Arc;

const DOCK_PADDING: f32 = 16.0;

pub fn trigger(s: &AppState, k: &Kit, cx: &Cx<AppState>) -> El {
    let phone = nako_rune_ui::is_phone(cx);
    let wide = s.files_wide(cx.window_size().0);
    let mut images = s
        .chat_files
        .all()
        .filter_map(|f| s.fetched_images.get(&f.url))
        .filter(|img| img.error().is_none());
    let folder = if let Some(front) = images.next() {
        let card = |img: &rune::Image, x, y, angle| {
            el().absolute(x, y)
                .size(18.0, 18.0)
                .radius(3.5)
                .fill(k.c.bg_base)
                .center()
                .rotate(angle)
                .child(
                    el().size(16.0, 16.0)
                        .clip_rounded(2.5)
                        .pixels_fit(img.pixels(), SurfaceFit::Fill),
                )
        };
        el().size(32.0, 32.0)
            .child(
                el().absolute(3.0, 9.0)
                    .size(26.0, 18.0)
                    .radius(4.0)
                    .fill(k.c.icon_muted),
            )
            .children(images.next().map(|back| card(back, 11.0, 3.0, 0.19)))
            .child(card(front, 3.0, 5.0, -0.17))
            .child(
                icon(&icons::FOLDER_FRONT, 32.0)
                    .absolute(0.0, 0.0)
                    .color(k.c.icon_base),
            )
            .child(
                icon(&icons::FOLDER_FRONT, 29.0)
                    .absolute(1.5, 2.0)
                    .color(k.c.layer_03),
            )
    } else {
        icon(&icons::FOLDER, 18.0).color(k.c.icon_base)
    };
    let open = s.chat_files.docked || matches!(s.modal, ActiveModal::ChatFiles);
    row()
        .key("chat-files-trigger")
        .expanded(open)
        .fill(if open {
            k.c.pressed
        } else {
            Color::TRANSPARENT
        })
        .role("button")
        .label("Chat files")
        .focusable(true)
        .cursor(Cursor::Pointer)
        .center()
        .min_w(44.0)
        .h(if phone { 44.0 } else { 34.0 })
        .px(6.0)
        .gap(5.0)
        .radius(8.0)
        .hover_fill(k.c.hover)
        .child(folder)
        .children((!phone).then(|| text("Files").font(k.ty.ui_medium).color(k.c.text_base)))
        .on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
            s.close_popovers();
            if s.chat_files.docked {
                s.set_files_docked(false, tx);
                return;
            }
            s.chat_files.query = TextEdit::default();
            s.chat_files.folded = [false; 3];
            if phone {
                s.modal = ActiveModal::ChatFiles;
            } else {
                s.set_files_open(wide, true, tx);
            }
        })
}

pub fn dock(s: &AppState, k: &Kit, cx: &Cx<AppState>) -> El {
    let wide = s.files_wide(cx.window_size().0);
    let width = sidebar::files_width(s, cx.window_size().0);
    let mut insets = cx.chrome_insets();
    insets.leading = 0.0;
    let mut header = WindowTitlebar::from_insets(insets)
        .key("chat-files-header")
        .height(insets.height.max(46.0))
        .leading_padding(DOCK_PADDING)
        .trailing_padding(10.0)
        .fill(Color::TRANSPARENT)
        .leading(icon(&icons::FOLDER, 17.0).color(k.c.icon_base))
        .leading(
            text("Chat files")
                .font(k.ty.body_medium)
                .color(k.c.text_base),
        )
        .leading(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .label("Close chat files")
                .on_press(move |s: &mut AppState, tx: &mut Tx| s.set_files_open(wide, false, tx))
                .build(k)
                .key("chat-files-close"),
        );
    if let Some(controls) = nako_client_ui_common::window_controls(k, nako_client_ui_common::needs_custom_window_controls()) {
        header = header.trailing(controls);
    }
    col()
        .key("chat-files-dock")
        .role("region")
        .label("Chat files")
        .w(width)
        .h_full()
        .min_h(0.0)
        .fill(k.c.bg_base)
        .border_sides([0.0, 0.0, 0.0, 1.0], k.c.border_base)
        .child(header.build(k))
        .child(
            content(s, k, cx)
                .grow(1.0)
                .min_h(0.0)
                .px(8.0)
                .pb(DOCK_PADDING),
        )
        .children(
            (s.desktops.position.is_none() && live_desktop(s).is_some()).then(|| {
                el().key("chat-desktop-slot")
                    .h(preview_height(false, s.desktops.minimized, preview_width(width) - 14.) + 12.)
            }),
        )
        .on_mount(|s: &mut AppState, tx| {
            // The window widened with the phone sheet still open.
            if matches!(s.modal, ActiveModal::ChatFiles) {
                s.close_modal();
                s.set_files_docked(true, tx);
            }
        })
}

pub fn sheet(s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
    Modal::new("chat-files", "Chat files")
        .child(content(s, k, cx))
        .build(k, cx, layer);
}

fn content(s: &AppState, k: &Kit, cx: &Cx<AppState>) -> El {
    let phone = nako_rune_ui::is_phone(cx);
    let (vw, vh) = cx.window_size();
    let width = if phone {
        vw - 2.0 * MODAL_PADDING
    } else {
        sidebar::files_width(s, vw) - 1.0 - 2.0 * DOCK_PADDING
    };
    let edge = ((width - 12.0) / 3.0).floor();
    let height = (edge * if phone { 0.96 } else { 0.90 }).round();
    let files = &s.chat_files;
    let filter = files.query.text.trim().to_lowercase();
    let mut results = col()
        .key("chat-files-results")
        .w_full()
        .scroll(ScrollSpec::default());
    let mut empty = true;
    for desk in s
        .chat_desktops()
        .iter()
        .filter(|d| d.name.to_lowercase().contains(&filter))
    {
        if empty {
            results = results.child(rail_heading("desktops", 2, files, k));
            empty = false;
        }
        if files.folded[2] {
            break;
        }
        let status = match desk.state {
            DesktopState::Running => sidebar::dot(k.c.success.icon),
            DesktopState::Starting => sidebar::dot(k.c.warning.icon),
            DesktopState::Stopped => icon(&icons::PLAY, 13.0).color(k.c.icon_faint),
        };
        let mut item = SidebarRow::new(&desk.name)
            .icon(&icons::MONITOR)
            .selected(s.desktops.active.as_ref() == Some(&desk.name))
            .height(if phone { 44.0 } else { 32.0 })
            .trailing(status);
        if !s.desktops.busy.contains(&desk.name)
            && let Some(action) = primary_action(desk)
        {
            let active = s.desktops.active.as_ref() == Some(&desk.name);
            item = item.on_select(move |s: &mut AppState, tx| {
                if active {
                    s.set_desktop_dismissed(false, tx);
                }
                action.run(s, tx)
            });
        }
        results = results.child(item.build(k).key(format!("chat-desktop-{}", desk.name)));
    }
    if let Some(error) = &s.desktops.error
        && !s.chat_desktops().is_empty()
    {
        results = results.child(text(error).font(k.ty.small).color(k.c.text_muted).wrap());
    }
    for (idx, (title, items)) in [("outputs", &files.outputs), ("sources", &files.sources)]
        .into_iter()
        .enumerate()
    {
        let visible: Vec<_> = items
            .iter()
            .filter(|f| filter.is_empty() || f.name.to_lowercase().contains(&filter))
            .collect();
        if visible.is_empty() {
            continue;
        }
        empty = false;
        results = results.child(rail_heading(title, idx, files, k));
        if !files.folded[idx] {
            let images = gallery(s, visible.iter().copied());
            for chunk in visible.chunks(3) {
                let mut line = row()
                    .w_full()
                    .gap(6.0)
                    .px(if phone { 0.0 } else { 8.0 })
                    .pt(8.0);
                for file in chunk {
                    line = line.child(tile(s, file, &images, Tile::Grid(edge, height), k));
                }
                results = results.child(line);
            }
        }
    }
    if empty && !filter.is_empty() {
        results = results.child(
            text("No matches")
                .px(8.0)
                .font(k.ty.ui)
                .color(k.c.text_muted)
                .wrap(),
        );
    }
    if s.current
        .as_ref()
        .is_some_and(|c| c.older_cursor().is_some())
    {
        results = results.child(
            Button::new(if s.loading_older {
                "Loading…"
            } else {
                "Load older messages"
            })
            .variant(ButtonVariant::Ghost)
            .disabled(s.loading_older)
            .on_press(AppState::load_older)
            .build(k)
            .key("files-older"),
        );
    }
    let search = TextInput::new("files-query", &files.query)
        .width(None)
        .plain()
        .height(if phone { 44.0 } else { 32.0 })
        .text_style(k.ty.ui)
        .leading_icon(&icons::SEARCH)
        .label("Find files or desktops")
        .placeholder("Find")
        .on_edit(|s: &mut AppState| &mut s.chat_files.query)
        .on_change(|s: &mut AppState, tx| {
            s.chat_files.folded = [false; 3];
            tx.scroll_to_y("chat-files-results", 0.0);
        })
        .build(k)
        .key("file-search");
    let results = if phone {
        results.h(
            (vh - cx.keyboard_inset() - cx.safe_area()[0] - cx.safe_area()[2] - 180.0)
                .clamp(76.0, 514.0),
        )
    } else {
        results.grow(1.0).min_h(0.0)
    };
    col().w_full().gap(4.0).child(search).child(results)
}

fn rail_heading(label: &str, index: usize, files: &ChatFiles, k: &Kit) -> El {
    let open = !files.folded[index];
    sidebar::section_label(label, k)
        .role("button")
        .label(label)
        .focusable(true)
        .expanded(open)
        .cursor(Cursor::Pointer)
        .children((!open).then(|| icon(&icons::CHEVRON_RIGHT, 12.0).color(k.c.icon_faint)))
        .on_press(move |s: &mut AppState| s.chat_files.folded[index] = open)
}

fn live_desktop(s: &AppState) -> Option<&DesktopInfo> {
    let active = s.desktops.active.as_ref()?;
    if s.desktop_dismissed() {
        return None;
    }
    s.chat_desktops()
        .iter()
        .find(|d| &d.name == active && d.state == DesktopState::Running)
}

fn preview_width(dock_width: f32) -> f32 {
    (dock_width - 10.).min(304.)
}

fn preview_bar_height(phone: bool) -> f32 {
    if phone { 40. } else { 44. }
}

fn preview_height(phone: bool, mini: bool, image_width: f32) -> f32 {
    preview_bar_height(phone) + if mini { 0. } else { image_width * 9. / 16. }
}

pub fn floating_preview(s: &AppState, k: &Kit, cx: &Cx<AppState>) -> Option<El> {
    if s.mobile_drawer_open || !matches!(s.modal, ActiveModal::None) {
        return None;
    }
    let desk = live_desktop(s)?;
    let active = &desk.name;
    let action = primary_action(desk)?;
    let phone = nako_rune_ui::is_phone(cx);
    let (vw, vh) = cx.window_size();
    let [top, right, bottom, left] = cx.safe_area();
    let mini = s.desktops.minimized;
    let dock = !phone && s.files_open(vw);
    let (width, inset, radius) = if phone {
        (190., 5., 8.)
    } else if dock && s.desktops.position.is_none() {
        (preview_width(sidebar::files_width(s, vw)), 7., 11.)
    } else {
        (304., 7., 11.)
    };
    let image_width = width - 2. * inset;
    let height = preview_height(phone, mini, image_width);
    let min_x = left + 10.;
    let min_y = top.max(cx.chrome_insets().top) + 10.;
    let max_x = (vw - width - right - 10.).max(min_x);
    let max_y = (vh - bottom.max(cx.keyboard_inset()) - height - 10.).max(min_y);
    let home = if dock {
        [max_x + 5., max_y]
    } else {
        [
            max_x,
            (s.desktops.chat_bottom - height - 10.).clamp(min_y, max_y),
        ]
    };
    let clamp = move |[x, y]: [f32; 2]| [x.clamp(min_x, max_x), y.clamp(min_y, max_y)];
    let pos = s.desktops.position.map(clamp).unwrap_or(home);
    let open = action.clone();
    let drag = move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
        if matches!(d.phase, Phase::Down) {
            d.set_data_xy(pos);
            return;
        }
        if d.cancelled() {
            return;
        }
        if d.data == 0. && d.dx.hypot(d.dy) < 5. {
            if matches!(d.phase, Phase::Up) {
                action.run(s, tx);
            }
            return;
        }
        d.data = 1.;
        let [x, y] = d.data_xy();
        let at = [x + d.dx, y + d.dy];
        if matches!(d.phase, Phase::Move) {
            s.desktops.position = Some(clamp(at));
            tx.instant();
            return;
        }
        let [vx, vy] = d.velocity();
        let coast = if vx.hypot(vy) > 480. { 0.145 } else { 0. };
        let [mut x, y] = clamp([at[0] + vx * coast, at[1] + vy * coast]);
        if phone {
            x = if x < (min_x + max_x) / 2. {
                min_x
            } else {
                max_x
            };
        }
        s.desktops.position = if dock && x > max_x - 48. && y > max_y - 88. {
            None
        } else {
            Some([x, y])
        };
        tx.animated();
        tx.motion(Spring::new(0.34, 0.12));
    };
    let handle = row()
        .grow(1.)
        .min_w(0.)
        .h_full()
        .center_y()
        .pl(4.)
        .cursor(Cursor::Grab)
        .on_drag(drag.clone())
        .child(sidebar::dot(k.c.success.icon))
        .child(
            text(active)
                .pl(8.)
                .font(k.ty.text_small)
                .color(k.c.text_muted)
                .min_w(0.)
                .grow(1.)
                .truncate(),
        );
    let bar = row()
        .w_full()
        .h(preview_bar_height(phone) - inset - 1.)
        .center_y()
        .child(handle)
        .child(
            IconButton::new(if mini {
                &icons::PLUS
            } else {
                &icons::WIN_MINIMIZE
            })
            .variant(IconButtonVariant::Ghost)
            .side(28.0)
            .label(if mini {
                "Restore preview"
            } else {
                "Minimize preview"
            })
            .on_press(|s: &mut AppState, tx: &mut Tx| {
                s.desktops.minimized = !s.desktops.minimized;
                s.update_desktop_preview(tx);
            })
            .build(k)
            .key("desktop-minimize"),
        )
        .child(
            IconButton::new(&icons::EXPAND_DESKTOP)
                .variant(IconButtonVariant::Ghost)
                .side(28.0)
                .label("Open interactive desktop")
                .on_press(move |s: &mut AppState, tx: &mut Tx| open.run(s, tx))
                .build(k)
                .key("desktop-open"),
        )
        .child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::Ghost)
                .side(28.0)
                .label("Dismiss preview")
                .on_press(|s: &mut AppState, tx: &mut Tx| s.set_desktop_dismissed(true, tx))
                .build(k)
                .key("desktop-dismiss"),
        );
    let mut panel = col()
        .key("chat-desktop-preview")
        .absolute(pos[0], pos[1])
        .size(width, height)
        .px(inset - 1.)
        .fill(k.c.bg_base)
        .radius(radius + inset);
    panel = if dock && s.desktops.position.is_none() {
        panel.border_sides([1., 1., 1., 1.], k.c.bg_base)
    } else {
        panel
            .border(1., k.c.border_base)
            .shadow(6., 22., Color::BLACK.alpha(0.22))
    }
    .child(bar);
    if !mini {
        let mut screen = el()
            .size(image_width, image_width * 9.0 / 16.0)
            .radius(radius)
            .fill(k.c.layer_01)
            .role("button")
            .cursor(Cursor::Pointer)
            .label(format!("Open {}", desk.name))
            .on_drag(drag);
        if let Some(frame) = s.desktops.previews.get(active) {
            screen = screen.pixels_fit(frame.pixels(), SurfaceFit::Fit);
        } else {
            screen = screen
                .center()
                .child(icon(&icons::MONITOR, 20.0).color(k.c.icon_muted));
        }
        panel = panel.child(screen);
    }
    Some(panel)
}

fn disclosure(label: &str, open: bool, k: &Kit) -> El {
    row()
        .role("button")
        .label(label)
        .focusable(true)
        .expanded(open)
        .cursor(Cursor::Pointer)
        .center_y()
        .gap(6.0)
        .py(2.0)
        .child(text(label).font(k.ty.text_small).color(k.c.text_muted))
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(k.c.icon_muted),
        )
}

fn gallery<'a>(
    s: &AppState,
    files: impl Iterator<Item = &'a LightboxItem>,
) -> Arc<Vec<LightboxItem>> {
    Arc::new(
        files
            .filter(|f| is_image_path(&f.name) && !s.failed_images.contains(&f.url))
            .cloned()
            .collect(),
    )
}

fn export_name<'a>(session: &str, path: &'a str) -> Option<&'a str> {
    let path = path.strip_prefix("/team-exports/")?;
    let (chat, path) = path.split_once('/')?;
    let (id, name) = path.split_once('/')?;
    if chat != session || id.len() != 36 || !id.bytes().enumerate().all(|(i, c)| match i {
        8 | 13 | 18 | 23 => c == b'-',
        14 => c == b'4',
        19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
        _ => c.is_ascii_hexdigit(),
    }) {
        return None;
    }
    (name.len() <= 120 && name.as_bytes().first()?.is_ascii_alphanumeric()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)))
        .then_some(name)
}

pub fn media_strip(
    s: &AppState,
    session: &str,
    row_id: Option<i64>,
    paths: &[String],
    user: bool,
    k: &Kit,
) -> El {
    if !s.owner() {
        let mut downloads = col().gap(6.0).min_w(0.0);
        if !user && s.can_attach() {
            for path in paths {
                let Some(name) = export_name(session, path) else { continue };
                let name = name.to_owned();
                let url = file_api_url(session, path, row_id);
                downloads = downloads.child(
                    Button::new(&name)
                        .icon(&icons::ARROW_DOWN_TO_LINE)
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
                            s.download_chat_file(url.clone(), name.clone(), tx);
                        })
                        .build(k),
                );
            }
        }
        return downloads;
    }
    let files: Vec<_> = paths.iter().map(|p| chat_file_item(session, p, row_id)).collect();
    let images = gallery(s, files.iter());
    let mut reel = col().gap(6.0).min_w(0.0);
    if files.len() > 1 {
        let key = files[0].url.clone();
        let open = !s.chat_files.collapsed.contains_key(&key);
        let kind = if images.len() == files.len() {
            "images"
        } else {
            "files"
        };
        let group: Vec<_> = files.iter().map(|f| f.url.clone()).collect();
        reel = reel.child(
            disclosure(&format!("{} {kind}", files.len()), open, k)
                .key("toggle-files")
                .on_press(move |s: &mut AppState| {
                    if s.chat_files.collapsed.remove(&key).is_none() {
                        s.chat_files.collapsed.insert(key.clone(), group.clone());
                    }
                }),
        );
        if !open {
            return reel;
        }
    }
    if files.len() == 1
        && (images.len() == 1 || is_video_path(&files[0].name) || is_html_path(&files[0].name))
    {
        return tile(s, &files[0], &images, Tile::Single, k);
    }
    let (w, h) = if user { (117.0, 78.0) } else { (156.0, 104.0) };
    let mut strip = row()
        .key("file-reel")
        .gap(7.0)
        .scroll_x()
        .scroll_edge_fade(20.0)
        .scroll_x_wheel(true);
    let videos: Arc<[_]> = files.iter()
        .filter(|f| is_video_path(&f.name) && nako_client_api::is_file(&f.url))
        .cloned()
        .collect();
    for file in &files {
        strip = strip.child(tile(s, file, &images, Tile::Reel(w, h, videos.clone()), k));
    }
    reel.child(strip)
}

enum Tile {
    Single,
    Reel(f32, f32, Arc<[LightboxItem]>),
    Grid(f32, f32),
}

fn tile(
    s: &AppState,
    file: &LightboxItem,
    images: &Arc<Vec<LightboxItem>>,
    layout: Tile,
    k: &Kit,
) -> El {
    let (w, h) = match layout {
        Tile::Single => (220.0, 150.0),
        Tile::Reel(w, h, _) | Tile::Grid(w, h) => (w, h),
    };
    let grid = matches!(layout, Tile::Grid(..));
    let image = is_image_path(&file.name);
    let audio = nako_client_model::audio_format(&file.name).is_some();
    let playable = (audio || is_video_path(&file.name)) && nako_client_api::is_file(&file.url);
    let failed = s.failed_images.contains(&file.url)
        || s.fetched_images
            .get(&file.url)
            .is_some_and(|img| img.error().is_some());
    let browser_preview = file.name.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "html" | "htm" | "avi" | "mkv" | "webm" | "3gp"
        )
    });
    let download = failed || (!previewable_file(&file.name) && !browser_preview);
    let action = if download {
        "Download"
    } else if playable {
        "Play"
    } else {
        "View"
    };
    let mut tile = col()
        .key(if grid {
            format!("grid-{}", file.url)
        } else {
            inline_key(file)
        })
        .w(w)
        .gap(4.0)
        .radius(8.0);
    let mut visual = if let Some(img) = s
        .fetched_images
        .get(&file.url)
        .filter(|img| img.error().is_none())
    {
        let single = matches!(layout, Tile::Single);
        let covered = matches!(s.modal, ActiveModal::Lightbox { .. } | ActiveModal::Attachment(_));
        let pixels = s
            .paused_images
            .get(&file.url)
            .filter(|_| covered && img.is_animated())
            .unwrap_or(img.pixels());
        el().size(w, h)
            .pixels_fit(pixels, if single { SurfaceFit::Fit } else { SurfaceFit::Fill })
            .children(crate::gif_overlay(
                s,
                &file.url,
                img,
                usize::from(grid),
                if single { "contain" } else { "cover" },
            ).map(|gif| gif.radius(8.0)))
    } else if let Some(thumb) = s.chat_files.thumbnails.get(&file.url) {
        if audio && matches!(thumb, Thumbnail::Unavailable) {
            el().size(w, h).fill(k.c.layer_01)
        } else {
            crate::attachment_preview::render_thumbnail(thumb, k, w, h, grid)
        }
    } else if failed || !previewable_file(&file.name) {
        crate::attachment_preview::render_thumbnail(&Thumbnail::Unavailable, k, w, h, grid)
    } else {
        if !image && nako_client_api::is_file(&file.url) {
            let pending = file.clone();
            tile = tile.on_visible(move |s: &mut AppState, visible, _| {
                if visible {
                    s.queue_thumbnail(&pending)
                }
            });
        }
        let placeholder = el().size(w, h).fill(k.c.layer_02);
        if is_html_path(&file.name) {
            placeholder.center().child(
                rune_kit::Loader::new().size(20.).color(k.c.icon_muted).build(k),
            )
        } else {
            placeholder
        }
    };
    if playable {
        visual = visual.child(
            el().absolute((w - 32.) / 2., (h - 32.) / 2.)
                .size(32., 32.)
                .radius(16.)
                .fill(Color::BLACK)
                .center()
                .child(icon(&icons::PLAY, 16.).color(Color::WHITE)),
        );
    }
    let visual = visual.radius(8.0).clip_rounded(8.0).border(1.0, k.c.border_base);
    if !grid && !download && is_html_path(&file.name) {
        let url = file.url.clone();
        let expand = IconButton::from_el(
            el().size(28., 28.)
                .radius(14.)
                .fill(Color::BLACK)
                .center()
                .child(icon(&icons::EXPAND_DESKTOP, 14.).color(Color::WHITE)),
        )
        .variant(IconButtonVariant::Ghost)
        .side(40.)
        .label(format!("Expand {}", file.name))
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.open_link(&format!("{}{url}", s.origin_str()), tx);
        })
        .build(k);
        return tile.child(visual).child(expand.absolute(w - 40., 0.));
    }
    let mut button = tile
        .role("button")
        .focusable(true)
        .cursor(Cursor::Pointer)
        .label(format!("{action} {}", file.name))
        .hover_fill(k.c.hover)
        .child(visual);
    if grid || !image || failed {
        button = button.child(
            text(&file.name)
                .w(w)
                .truncate()
                .font(if grid && w < 100.0 {
                    k.ty.small
                } else {
                    k.ty.text_small
                })
                .align(if grid { Align::Center } else { Align::Start })
                .color(k.c.text_muted),
        );
    }
    let file = file.clone();
    let images = images.clone();
    button.on_press(move |s: &mut AppState, tx: &mut rune::Tx| {
        let from_sheet = matches!(s.modal, ActiveModal::ChatFiles);
        if download {
            s.download_chat_file(file.url.clone(), file.name.clone(), tx);
        } else if playable && !grid {
            let reel = match &layout {
                Tile::Reel(_, _, videos) if !audio => videos.clone(),
                _ => Arc::default(),
            };
            s.play_media(file.clone(), reel);
        } else if let Some(index) = images.iter().position(|img| img.url == file.url) {
            s.open_lightbox(images.as_ref().clone(), index, tx);
        } else if nako_client_api::is_file(&file.url) {
            s.open_link(&format!("{}{}", s.origin_str(), file.url), tx);
        }
        s.chat_files.return_to_grid = from_sheet
            && matches!(
                s.modal,
                ActiveModal::Attachment(_) | ActiveModal::Lightbox { .. } | ActiveModal::Video
            );
    })
}
