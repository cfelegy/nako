use crate::icons;
use nako_client_config::{DEFAULT_FILES_WIDTH, DEFAULT_SIDEBAR_WIDTH};
use nako_client_state::AppState;
pub use nako_client_state::BOTH_SIDEBARS_WIDTH;
use rune::{Color, Cursor, Cx, Drag, El, Phase, Tx, el, icon, row, text};
use rune_kit::Kit;

pub const TOGGLE_SIZE: f32 = 24.0;

const MIN_FILES_WIDTH: f32 = 264.0;
const MIN_WIDTH: f32 = 200.0;
const MAX_WIDTH: f32 = 480.0;
const MIN_CHAT_WIDTH: f32 = 480.0;

pub fn fits(s: &AppState, viewport: f32) -> bool {
    !s.files_open(viewport) || viewport >= BOTH_SIDEBARS_WIDTH
}

fn max_files_width(s: &AppState, viewport: f32) -> f32 {
    let chats = if s.sidebar_open && fits(s, viewport) { MIN_WIDTH } else { 0.0 };
    (viewport - chats - MIN_CHAT_WIDTH).clamp(MIN_FILES_WIDTH, MAX_WIDTH)
}

pub fn files_width(s: &AppState, viewport: f32) -> f32 {
    s.chat_files.drag_width.unwrap_or(s.config.files_width)
        .clamp(MIN_FILES_WIDTH, max_files_width(s, viewport))
}

fn max_width(s: &AppState, viewport: f32) -> f32 {
    let dock = if s.files_open(viewport) { files_width(s, viewport) } else { 0.0 };
    (viewport - dock - MIN_CHAT_WIDTH).clamp(MIN_WIDTH, MAX_WIDTH)
}

pub fn width(s: &AppState, viewport: f32) -> f32 {
    s.sidebar_drag_width.unwrap_or(s.config.sidebar_width).clamp(MIN_WIDTH, max_width(s, viewport))
}

pub fn progress(s: &AppState, cx: &Cx<AppState>) -> f32 {
    if !fits(s, cx.window_size().0) {
        0.0
    } else if cx.is_reduced_motion() || cx.system_reduced_motion() {
        f32::from(s.sidebar_open)
    } else {
        s.sidebar_progress()
    }
}

#[derive(Clone, Copy)]
pub enum Panel {
    Chats,
    Files,
}

impl Panel {
    fn drag_width(self, s: &mut AppState) -> &mut Option<f32> {
        match self {
            Self::Chats => &mut s.sidebar_drag_width,
            Self::Files => &mut s.chat_files.drag_width,
        }
    }

    fn save(self, s: &mut AppState, width: f32, tx: &mut Tx) {
        match self {
            Self::Chats => s.config.sidebar_width = width,
            Self::Files => s.config.files_width = width,
        }
        s.save_sidebar_layout(tx);
    }

    pub fn divider(self, s: &AppState, k: &Kit, viewport: f32) -> El {
        let (key, label, width, min, max, default, dragging) = match self {
            Self::Chats => (
                "sidebar-divider", "Resize chats", width(s, viewport), MIN_WIDTH,
                max_width(s, viewport), DEFAULT_SIDEBAR_WIDTH, s.sidebar_drag_width.is_some(),
            ),
            Self::Files => (
                "chat-files-divider", "Resize chat files", files_width(s, viewport), MIN_FILES_WIDTH,
                max_files_width(s, viewport), DEFAULT_FILES_WIDTH, s.chat_files.drag_width.is_some(),
            ),
        };
        let (x, direction) = match self {
            Self::Chats => (width - 6.0, 1.0),
            Self::Files => (viewport - width - 5.0, -1.0),
        };
        let line = if dragging {
            el().w(3.0).fill(k.c.bg_accent)
        } else {
            el().w(1.0).group_fill(k.c.text_faint)
        };
        el().key(key)
            .role("separator")
            .label(label)
            .orientation(rune::Orientation::Vertical)
            .range_value(width.into(), min.into(), max.into())
            .absolute(x, 0.0)
            .w(11.0)
            .h_full()
            .cursor(Cursor::ResizeEw)
            .hover_group()
            .center()
            .child(line.h_full())
            .on_drag(move |s: &mut AppState, d: &mut Drag, tx: &mut Tx| {
                match d.phase {
                    Phase::Down => d.data = width,
                    Phase::Move => {
                        *self.drag_width(s) = Some((d.data + direction * d.dx).round().clamp(min, max));
                        s.sidebar_layout_changed(tx);
                    }
                    Phase::Up => {
                        if let Some(width) = self.drag_width(s).take() && !d.cancelled() {
                            self.save(s, width, tx);
                        }
                    }
                }
            })
            .on_double_press(move |s: &mut AppState, tx: &mut Tx| self.save(s, default, tx))
            .on_step(move |s: &mut AppState, steps, tx| {
                self.save(s, (width + steps as f32 * 8.0).clamp(min, max), tx);
            })
    }
}


pub fn section_label(label: &str, k: &Kit) -> El {
    let mut r = row()
        .key(format!("sb-sec-{label}"))
        .w_full()
        .center_y()
        .gap(5.0)
        .px(8.0)
        .pt(10.0)
        .pb(3.0);
    if label == "pinned" {
        r = r.child(icon(&icons::PIN, 11.0).color(k.c.icon_faint));
    }
    r.child(text(label).font(k.ty.small).color(k.c.text_faint))
}

pub fn dive_handoff(k: &Kit, key: String, label: &str, at: Option<f64>) -> El {
    let line = || el().grow(1.0).h(1.0).fill(k.c.border_base);
    let name = |s: &str| text(s.to_owned()).font(k.ty.small_medium).color(k.c.text_muted);
    let mut content = row().center_y().gap(6.0);
    content = if let Some((from, to)) = label.split_once(" → ") {
        content
            .child(name(from))
            .child(icon(&icons::ARROW_RIGHT, 15.0).color(k.c.text_muted))
            .child(name(to))
    } else {
        content.child(name(label))
    };
    if let Some(ts) = at {
        content = content.child(
            text(nako_client_model::format_time(ts)).font(k.ty.small).color(k.c.text_faint),
        );
    }
    row().key(key).w_full().center_y().gap(12.0)
        .child(line()).child(content).child(line())
}

pub fn dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(color)
}
