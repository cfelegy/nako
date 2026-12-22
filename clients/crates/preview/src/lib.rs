#![forbid(unsafe_code)]

#[cfg(target_os = "android")]
pub mod android_html;
#[cfg(any(target_arch = "wasm32", target_os = "macos", target_os = "windows"))]
pub mod html;

use calamine::{Data, Reader, Xlsx};
use hayro::{PixmapSettings, hayro_syntax::Pdf, vello_cpu::color::palette::css::WHITE};
use nako_client_model::is_text_path;
use std::io::Cursor;
use std::sync::Arc;

pub const MAX_BYTES: u64 = 32 * 1024 * 1024;
pub const ROWS: usize = 100;
pub const COLS: usize = 20;
pub const UNAVAILABLE: &str = "Couldn’t preview this file.";
pub const TOO_LARGE: &str = "Preview is limited to files up to 32 MB.";

#[derive(Clone, Debug, Default)]
pub struct Table {
    pub sheet: Option<String>,
    pub rows: Vec<Vec<String>>,
    pub clipped: bool,
}

impl Table {
    pub fn set(&mut self, r: usize, c: usize, value: &str) {
        if r >= self.rows.len() {
            self.rows.resize_with(r + 1, Vec::new);
        }
        let row = &mut self.rows[r];
        if c >= row.len() {
            row.resize(c + 1, String::new());
        }
        row[c] = value.chars().take(256).collect();
    }
}

pub enum Page {
    Image(Vec<u8>),
    Pdf {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        count: usize,
    },
    Table(Table, usize),
    Text(String),
}

pub fn parse(name: &str, bytes: &Arc<Vec<u8>>, index: usize, edge: f32) -> Result<Page, &'static str> {
    if name.ends_with(".pdf") {
        let pdf = Pdf::new(bytes.clone()).map_err(|_| UNAVAILABLE)?;
        let page = pdf.pages().get(index).ok_or(UNAVAILABLE)?;
        let (w, h) = page.render_dimensions();
        let scale = edge / w.max(h);
        if !scale.is_finite() || !(w * scale >= 1.0 && h * scale >= 1.0) {
            return Err(UNAVAILABLE);
        }
        let settings = PixmapSettings {
            x_scale: scale,
            y_scale: scale,
            bg_color: WHITE,
        };
        let bitmap = hayro::render(
            page,
            &Default::default(),
            &Default::default(),
            &Default::default(),
            &settings,
        );
        return Ok(Page::Pdf {
            rgba: bitmap.data_as_u8_slice().to_vec(),
            width: bitmap.width().into(),
            height: bitmap.height().into(),
            count: pdf.pages().len(),
        });
    }
    let mut table = Table::default();
    if name.ends_with(".xlsx") {
        // A small workbook on disk can still expand into a huge shared string table.
        let archive =
            zip::ZipArchive::new(Cursor::new(bytes.as_slice())).map_err(|_| UNAVAILABLE)?;
        let mut total = 0u64;
        for i in 0..archive.len() {
            let entry = archive.by_index_data(i).map_err(|_| UNAVAILABLE)?;
            total = total.saturating_add(entry.size());
            if total > 64 * 1024 * 1024 {
                return Err("Workbook is too large to preview.");
            }
        }
        let mut book = Xlsx::new(Cursor::new(bytes.as_slice())).map_err(|_| UNAVAILABLE)?;
        let sheets = book.sheet_names();
        let sheet = sheets.get(index).ok_or(UNAVAILABLE)?;
        table.sheet = Some(sheet.clone());
        // Stream cells instead of allocating a rectangle up to the last formatted cell.
        let mut cells = book
            .worksheet_cells_reader(sheet)
            .map_err(|_| UNAVAILABLE)?;
        while let Some(cell) = cells.next_cell().map_err(|_| UNAVAILABLE)? {
            let (r, c) = cell.get_position();
            if r as usize >= ROWS {
                table.clipped = true;
                break;
            }
            if (c as usize) < COLS {
                table.set(
                    r as usize,
                    c as usize,
                    &Data::from(cell.get_value().clone()).to_string(),
                );
            } else {
                table.clipped = true;
            }
        }
        return Ok(Page::Table(table, sheets.len()));
    }
    if name.ends_with(".csv") || name.ends_with(".tsv") {
        let mut reader = csv::ReaderBuilder::new()
            .has_headers(false)
            .flexible(true)
            .delimiter(if name.ends_with(".tsv") { b'\t' } else { b',' })
            .from_reader(bytes.as_slice());
        for (r, record) in reader.records().enumerate() {
            if r == ROWS {
                table.clipped = true;
                break;
            }
            let record = record.map_err(|_| UNAVAILABLE)?;
            table.clipped |= record.len() > COLS;
            for (c, value) in record.iter().take(COLS).enumerate() {
                table.set(r, c, value);
            }
        }
        return Ok(Page::Table(table, 1));
    }
    if is_text_path(name) {
        let end = bytes.len().min(32768);
        let mut body = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if end < bytes.len() {
            body.push_str("\n…");
        }
        return Ok(Page::Text(body));
    }
    Err("No preview for this file type.")
}
