#[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
mod html;

use crate::lightbox;
use nako_rune_ui::modal::Modal;
use nako_client_ui_common::icons;
use nako_client_state::{AppState, Preview, PreviewContent as Content, Thumbnail};
use nako_client_preview::{COLS, ROWS, Table};
use rune::{Cx, El, col, row, text};
use rune_kit::{IconButton, IconButtonVariant, Kit};

pub fn build(p: &Preview, s: &AppState, k: &Kit, cx: &Cx<AppState>, layer: &mut Vec<El>) {
        let mut dialog = Modal::new("attachment-preview", &p.name);
        let mut footer = row().w_full().center_y().gap(8.0);
        let mut has_footer = false;
        let body = match &p.content {
            #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
            Content::Html(view) => {
                layer.push(html::fullscreen(view, &p.name, k, cx));
                return;
            }
            Content::Image(_) => {
                return lightbox::build_lightbox(s, k, cx, layer);
            }
            Content::Loading => text("Loading preview…").font(k.ty.ui).color(k.c.text_muted),
            Content::Error(err) => text(*err).font(k.ty.ui).color(k.c.text_muted).wrap(),
            Content::Text(body) => {
                dialog = dialog.width(780.0);
                text(body)
                    .font(k.ty.mono)
                    .color(k.c.text_base)
                    .wrap()
                    .w_full()
            }
            Content::Table(table) => {
                let (grid, width) = table_grid(table, k);
                dialog = dialog.width((width + 40.0).clamp(400.0, 980.0));
                if let Some(sheet) = &table.sheet {
                    has_footer = true;
                    footer = footer.child(
                        text(sheet)
                            .font(k.ty.ui_medium)
                            .color(k.c.text_base)
                            .truncate()
                            .grow(1.0),
                    );
                    if p.count > 1 {
                        footer = footer
                            .child(
                                IconButton::new(&icons::CHEVRON_LEFT)
                                    .variant(IconButtonVariant::Ghost)
                                    .label("Previous sheet")
                                    .disabled(p.index == 0)
                                    .on_press(|s: &mut AppState| s.step_preview(-1))
                                    .build(k)
                                    .key("prev-sheet"),
                            )
                            .child(
                                text(format!("{} / {}", p.index + 1, p.count))
                                    .font(k.ty.small)
                                    .color(k.c.text_muted),
                            )
                            .child(
                                IconButton::new(&icons::CHEVRON_RIGHT)
                                    .variant(IconButtonVariant::Ghost)
                                    .label("Next sheet")
                                    .disabled(p.index + 1 == p.count)
                                    .on_press(|s: &mut AppState| s.step_preview(1))
                                    .build(k)
                                    .key("next-sheet"),
                            );
                    }
                }
                grid
            }
        };
        if let Some(url) = &p.url
            && s.chat_files.has(url)
        {
            has_footer = true;
            footer = footer.justify_end().child(
                IconButton::new(&icons::MESSAGE_SQUARE)
                    .variant(IconButtonVariant::Ghost)
                    .label("Show in chat")
                    .on_press(AppState::show_in_chat)
                    .build(k)
                    .key("show-in-chat"),
            );
        }
        if p.downloadable() {
            has_footer = true;
            footer = footer.justify_end().child(
                IconButton::new(&icons::ARROW_DOWN_TO_LINE)
                    .variant(IconButtonVariant::Ghost)
                    .label("Download")
                    .on_press(|s: &mut AppState, tx: &mut rune::Tx| s.save_preview(tx))
                    .build(k)
                    .key("download-preview"),
            );
        }
        if has_footer {
            dialog = dialog.footer(footer);
        }
        dialog.child(body).build(k, cx, layer);
}

fn table_grid(table: &Table, k: &Kit) -> (El, f32) {
        if table.rows.is_empty() {
            return (
                text("No data to preview")
                    .font(k.ty.ui)
                    .color(k.c.text_muted),
                0.0,
            );
        }
        let cols = table.rows.iter().map(Vec::len).max().unwrap_or(0);
        let widths: Vec<f32> = (0..cols)
            .map(|c| {
                let chars = table
                    .rows
                    .iter()
                    .filter_map(|r| r.get(c))
                    .map(|v| v.chars().count())
                    .max()
                    .unwrap_or(0);
                (chars as f32 * 8.0 + 28.0).clamp(88.0, 280.0)
            })
            .collect();
        let width = widths.iter().sum();
        let mut grid = col().w(width);
        for (r, cells) in table.rows.iter().enumerate() {
            let mut line = row().w(width).h(34.0).center_y();
            if r == 0 {
                line = line.fill(k.c.layer_02);
            } else if r % 2 == 0 {
                line = line.fill(k.c.layer_02.alpha(0.4));
            }
            for (c, w) in widths.iter().enumerate() {
                let value = cells.get(c).map(String::as_str).unwrap_or("");
                line = line.child(
                    text(value)
                        .w(*w)
                        .px(12.0)
                        .font(if r == 0 { k.ty.ui_medium } else { k.ty.ui })
                        .color(k.c.text_base)
                        .truncate(),
                );
            }
            grid = grid.child(line);
        }
        let scroll = row()
            .key("preview-grid")
            .w_full()
            .scroll_x()
            .scroll_edge_fade(12.0)
            .radius(8.0)
            .clip_rounded(8.0)
            .border(1.0, k.c.border_base)
            .child(grid);
        let mut body = col().w_full().gap(8.0).child(scroll);
        if table.clipped {
            body = body.child(
                text(format!(
                    "Preview limited to {ROWS} rows and {COLS} columns."
                ))
                .font(k.ty.small)
                .color(k.c.text_muted),
            );
        }
        (body, width)
    }

pub fn render_thumbnail(thumb: &Thumbnail, k: &Kit, w: f32, h: f32, _grid: bool) -> El {
        let base = col().size(w, h).clip_rounded(8.0).fill(k.c.layer_01);
        match thumb {
            #[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
            Thumbnail::Html(views) => views[usize::from(_grid)].thumbnail(w, h),
            Thumbnail::Audio(levels) => base.center().child(
                waveform(levels, 0., k).size((w - 20.).max(1.), h * 0.6).a11y_hidden(),
            ),
            Thumbnail::Video(Some(frame)) => base.pixels_fit(frame.pixels(), rune::SurfaceFit::Fit),
            Thumbnail::Video(None) => base,
            Thumbnail::Page(page, ratio) => base.child(
                rune::el()
                    .size(w, w * ratio)
                    .pixels_fit(page.pixels(), rune::SurfaceFit::Fit),
            ),
            Thumbnail::Lines(rows) => {
                let cols = rows.iter().map(Vec::len).max().unwrap_or(1).clamp(1, 3);
                let line = h / 8.0;
                let mut grid = base;
                for (i, cells) in rows.iter().take(8).enumerate() {
                    let mut strip = row().size(w, line).center_y();
                    if i % 2 == 0 {
                        strip = strip.fill(k.c.layer_02);
                    }
                    for cell in cells.iter().take(cols) {
                        strip = strip.child(
                            text(cell)
                                .font(rune::TextStyle::new(line * 0.53, 400.0))
                                .color(k.c.text_base)
                                .w(w / cols as f32)
                                .px(2.0)
                                .truncate(),
                        );
                    }
                    grid = grid.child(strip);
                }
                grid
            }
            Thumbnail::Unavailable => base
                .center()
                .child(rune::icon(&icons::FILE_TEXT, 22.0).color(k.c.icon_muted)),
        }
    }

pub fn waveform(levels: &[u8; 256], progress: f32, k: &Kit) -> El {
    let levels = *levels;
    let (played, remaining) = (k.c.bg_accent, k.c.icon_muted);
    rune::canvas_with(move |[w, h], _| {
        let count = ((w / 4.) as usize).clamp(1, levels.len());
        let step = w / count as f32;
        let mut shape = rune::Shape::new();
        for i in 0..count {
            let slice = &levels[i * levels.len() / count..(i + 1) * levels.len() / count];
            let energy = slice.iter().map(|&n| (n as f32 / 255.).powi(2)).sum::<f32>();
            let height = (h * (energy / slice.len() as f32).powf(0.85)).max(3.);
            let x = i as f32 * step;
            let color = if x < w * progress { played } else { remaining };
            shape = shape.rounded_rect([x, (h - height) / 2., step - 1., height], 1.5, color);
        }
        shape
    })
}
