use rune::{Color, PillStyle, Pixels};
use rune_kit::Kit;
use std::cell::RefCell;
use std::collections::HashMap;

fn group_swatch_hex(name: &str) -> u32 {
    match name {
        "blue" => 0x3b82f6,
        "green" => 0x22c55e,
        "yellow" => 0xeab308,
        "orange" => 0xf97316,
        "red" => 0xef4444,
        "teal" => 0x14b8a6,
        "purple" => 0xa855f7,
        _ => 0x71717a,
    }
}

/// Crisp, anti-aliased rounded square swatch for inline `@group:` capsule pills, cached per color.
pub fn group_swatch_pixels(name: &str) -> Pixels {
    thread_local! {
        static CACHE: RefCell<HashMap<u32, Pixels>> = RefCell::new(HashMap::new());
    }
    let hex = group_swatch_hex(name);
    CACHE.with(|cache| {
        if let Some(px) = cache.borrow().get(&hex) {
            return px.clone();
        }
        // 52x52 px (4x supersampled for a 13pt icon slot): 8.4x8.4pt rounded square, 2.5pt radius,
        // shifted slightly left of center to balance the spacing around the label.
        const SIZE: u32 = 52;
        const HALF: f32 = 16.8; // 8.4pt * 4 / 2
        const RAD: f32 = 10.0; // 2.5pt * 4
        const CX: f32 = 24.5;
        const CY: f32 = 26.0;
        let r = ((hex >> 16) & 0xff) as u8;
        let g = ((hex >> 8) & 0xff) as u8;
        let b = (hex & 0xff) as u8;
        let mut rgba = vec![0u8; (SIZE * SIZE * 4) as usize];
        for y in 0..SIZE {
            for x in 0..SIZE {
                let px = x as f32 + 0.5 - CX;
                let py = y as f32 + 0.5 - CY;
                let qx = px.abs() - (HALF - RAD);
                let qy = py.abs() - (HALF - RAD);
                let dist = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - RAD;
                let cov = (0.5 - dist).clamp(0.0, 1.0);
                if cov > 0.0 {
                    let i = ((y * SIZE + x) * 4) as usize;
                    rgba[i] = r;
                    rgba[i + 1] = g;
                    rgba[i + 2] = b;
                    rgba[i + 3] = (cov * 255.0).round() as u8;
                }
            }
        }
        let pixels = Pixels::from_rgba(SIZE, SIZE, rgba);
        cache.borrow_mut().insert(hex, pixels.clone());
        pixels
    })
}


pub fn user_tag_bg(k: &Kit) -> Color {
    k.c.text_base.alpha(if k.dark { 0.11 } else { 0.08 })
}

pub fn tag_style(bg: Color, fg: Color) -> PillStyle {
    PillStyle::new()
        .bg(bg)
        .fg(fg)
        .radius(999.0)
        .pad_x(7.5)
        .margin_x(1.0)
}

