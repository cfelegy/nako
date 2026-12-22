//! The local dive overlay: a dot at the top of the screen that listens, works and asks.

use crate::desktop_viewer::skydive::annotations_overlay;
use nako_client_backend_types::overlay::{self, OVERLAY};
use nako_client_contracts::{SkydiveAnnotation, SkydiveAnnotations, SkydivePoint};
use nako_client_state::AppState;
use nako_client_state::local_dive::{Overlay, Shown};
use nako_client_ui_common::icons;
use nako_rune_ui::theme::{nako_kit, rgb};
use rune::{
    Align, AnimExt, Color, Curve, Cx, DisplayTarget, Easing, El, KeyPolicy, LineCap, Live, LiveShape,
    LoopSpec, OverlayHandle, OverlayInput, OverlayOptions, OverlayPlacement, OverlaySpec, Pixels,
    PointerEdgePolicy, ScreenEdge, Shape, Spring, TextStyle, Transition, Tx, canvas, canvas_live, el, icon, row,
    text,
};
use rune_kit::Kit;
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const SIZE: (f32, f32) = (560.0, 200.0);
const DOT: f32 = 34.0;
const PILL: f32 = 200.0;
const COLUMNS: usize = 38;
const COLUMN_SECONDS: f64 = 0.035;
const WORD_GAP: f32 = 3.64;
const MAX_LINE: f32 = 460.0;
const CHIP_SECONDS: f64 = 1.7;
const RESULT_SECONDS: f64 = 6.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Phase {
    #[default]
    Listening,
    Speaking,
    Working,
    Asking,
    Answering,
    Done,
}

#[derive(Default)]
pub struct LocalDive {
    pub phase: Phase,
    pub muted: bool,
    pub chip: Option<String>,
    pub request: String,
    pub step: String,
    pub question: [String; 2],
    pub answer: String,
    pub result: String,
    /// Current mic level, 0 to 1.
    pub level: f32,
    levels: VecDeque<f32>,
    next_column: f64,
    chip_until: f64,
    result_until: f64,
    last: Option<Shown>,
    answer_seen: Option<String>,
    wave: LiveShape,
    ring: Option<Live<[f32; 2]>>,
}

impl LocalDive {
    fn set_muted(&mut self, muted: bool, tx: &mut Tx) {
        self.muted = muted;
        self.chip = Some(if muted { "Muted" } else { "Listening" }.into());
        self.chip_until = tx.clock() + CHIP_SECONDS;
        tx.wake_at(self.chip_until);
    }

    /// Follows the call. Returns whether the view has to be drawn again.
    pub fn follow(&mut self, shown: Shown, tx: &mut Tx) -> bool {
        self.level = shown.level;
        if self.last.as_ref().is_some_and(|last| Shown { level: last.level, ..shown.clone() } == *last)
        {
            return false;
        }
        let before = self.last.replace(shown.clone()).unwrap_or_default();
        tx.animated();
        if shown.starting || shown.ended.is_some() {
            self.muted = false;
            self.answer_seen = None;
            self.enter(Phase::Listening);
            self.chip = Some(shown.ended.map_or("Connecting…".into(), |reason| fit(&reason, 12.0)));
            self.chip_until = f64::INFINITY;
            return true;
        }
        if before.starting || before.ended.is_some() || shown.muted != self.muted {
            self.set_muted(shown.muted, tx);
        }
        self.request = shown.request.as_deref().map(|line| fit(line, 13.0)).unwrap_or_default();
        if shown.answer != self.answer_seen {
            self.answer_seen = shown.answer.clone();
            if let Some(answer) = &shown.answer {
                self.result = fit(answer, 13.0);
                self.result_until = tx.clock() + RESULT_SECONDS;
                tx.wake_at(self.result_until);
            }
        }
        let phase = if shown.speaking && !shown.muted {
            // The words on hand are from the request before this one.
            self.request.clear();
            Phase::Speaking
        } else if shown.answer.is_some() && tx.clock() < self.result_until {
            Phase::Done
        } else if let Some(step) = &shown.step {
            self.step = fit(step, 13.0);
            Phase::Working
        } else {
            Phase::Listening
        };
        if phase != self.phase {
            self.enter(phase);
        }
        // The card opens where the label sits.
        if phase != Phase::Listening && !(phase == Phase::Speaking && self.request.is_empty()) {
            self.chip = None;
        }
        true
    }

    /// Moves to `phase`, closing or opening the ring from where it is.
    pub fn enter(&mut self, phase: Phase) {
        let span = [0.0, if phase == Phase::Working { 0.28 } else { 1.0 }];
        match (&self.ring, phase) {
            (_, Phase::Listening | Phase::Speaking | Phase::Answering) => self.ring = None,
            (Some(ring), _) => {
                ring.set(span);
            }
            (None, _) => self.ring = Some(Live::new(span)),
        }
        self.phase = phase;
    }

    fn open(&self) -> bool {
        matches!(self.phase, Phase::Speaking | Phase::Answering)
    }

    fn poll(&mut self, now: f64, tx: &mut Tx) -> bool {
        if self.open() {
            if now >= self.next_column {
                self.next_column = now + COLUMN_SECONDS;
                self.push_level(self.level);
            }
            tx.wake_after(Duration::from_secs_f64(COLUMN_SECONDS));
        }
        if self.phase == Phase::Done && self.result_until > 0.0 && now >= self.result_until {
            self.result_until = 0.0;
            self.enter(Phase::Listening);
            // Lets the next update pick the phase again.
            self.last = None;
            tx.animated();
            return true;
        }
        if self.chip.is_some() && now >= self.chip_until {
            self.chip = None;
            tx.animated();
            return true;
        }
        false
    }

    fn push_level(&mut self, level: f32) {
        self.levels.push_back(level.clamp(0.0, 1.0));
        while self.levels.len() > COLUMNS {
            self.levels.pop_front();
        }
        let blank = COLUMNS - self.levels.len();
        let levels = &self.levels;
        self.wave.update(|mut shape| {
            for column in 0..COLUMNS {
                let level = column.checked_sub(blank).map_or(0.0, |i| levels[i]) * 3.4;
                for line in 0..7usize {
                    let away = line.abs_diff(3) as f32;
                    let low = if away == 0.0 { 0.5 } else { 0.12 };
                    let lit = (level - away + if away == 0.0 { 0.0 } else { 1.0 }).clamp(0.0, 1.0);
                    shape = shape.rounded_rect(
                        [column as f32 * 4.0, line as f32 * 3.5, 2.0, 2.0],
                        1.0,
                        Color::WHITE.alpha(low + (0.95 - low) * lit),
                    );
                }
            }
            shape
        });
    }
}

pub fn spec() -> OverlaySpec<LocalDive> {
    OverlaySpec::new("local-dive", SIZE, view)
        .options(OverlayOptions {
            display: DisplayTarget::UnderPointer,
            follow_pointer: true,
            placement: Some(OverlayPlacement::Edge {
                edge: ScreenEdge::Top,
                margin: 0.0,
                align: Align::Center,
                inset: 0.0,
            }),
            input: OverlayInput::Regions,
            exclude_from_capture: true,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .srgb_blend(true)
        .poll(|s, now, tx| s.poll(now, tx))
        .scenes(SCENES)
}

/// The tag that rides on the pointer while Nako has it.
#[derive(Default)]
pub struct Pointer {
    driving: bool,
}

pub fn pointer_spec() -> OverlaySpec<Pointer> {
    OverlaySpec::new("local-dive-pointer", (72.0, 40.0), pointer)
        .options(OverlayOptions {
            display: DisplayTarget::UnderPointer,
            follow_pointer: true,
            placement: Some(OverlayPlacement::FollowPointer { offset: (-4.0, -4.0) }),
            input: OverlayInput::None,
            exclude_from_capture: true,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .pointer_edge(PointerEdgePolicy::AllowOverflow)
        .srgb_blend(true)
        .scenes(&[("driving", |s| s.driving = true)])
}

fn pointer(s: &Pointer, _: &mut Cx<Pointer>) -> El {
    let root = el().w_full().h_full();
    if !s.driving {
        return root;
    }
    let tag = row()
        .absolute(17.0, 17.0)
        .px(5.0)
        .py(1.0)
        .radius(5.0)
        .fill(rgb(0xdb2777))
        .child(text("Nako").font(TextStyle::new(10.0, 500.0)).color(Color::WHITE).nowrap());
    root.child(
        el().key("pointer")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .origin(0.1, 0.1)
            .child(el().absolute(1.5, 1.5).child(icon(&icons::CURSOR_NAKO, 16.0)))
            .child(tag)
            .transition(Transition::scale(0.7).combined(Transition::opacity()))
            .transition_motion(Curve::from(Spring::from_omega_zeta(22.0, 0.8)), fade(0.2)),
    )
}

/// Dive's marks, over the display it controls.
pub struct Drawings {
    shown: Option<SkydiveAnnotations>,
    kit: Kit,
}

impl Default for Drawings {
    fn default() -> Self {
        // Nothing here knows what is behind a label, so it always gets the dark style.
        Self { shown: None, kit: nako_kit(true) }
    }
}

pub fn drawings_spec() -> OverlaySpec<Drawings> {
    OverlaySpec::new("local-dive-drawings", (1280.0, 720.0), drawings)
        .options(OverlayOptions {
            display: DisplayTarget::Primary,
            placement: Some(OverlayPlacement::FullScreen),
            input: OverlayInput::None,
            // Dive checks its own marks in the next frame.
            exclude_from_capture: false,
            keys: KeyPolicy::None,
            ..Default::default()
        })
        .srgb_blend(true)
        .scenes(&[("drawn", |s| {
            let points = [(150.0, 220.0), (233.0, 480.0), (15.0, 320.0), (285.0, 320.0), (67.0, 480.0), (150.0, 220.0)];
            s.shown = Some(SkydiveAnnotations {
                width: 1280,
                height: 720,
                items: vec![
                    SkydiveAnnotation::Stroke {
                        color: "#ffd926eb".into(),
                        width: 8.0,
                        points: points.map(|(x, y)| SkydivePoint { x, y }).into(),
                    },
                    SkydiveAnnotation::Label {
                        color: "#40bffff2".into(),
                        size: 24.0,
                        x: 420.0,
                        y: 300.0,
                        text: "Click Export here".into(),
                    },
                ],
            });
        })])
}

fn drawings(s: &Drawings, cx: &mut Cx<Drawings>) -> El {
    let root = el().w_full().h_full();
    let Some(shown) = &s.shown else { return root };
    let (width, height) = cx.window_size();
    root.child(annotations_overlay(shown, &Pixels::default(), &s.kit, width, height))
}

const SCENES: &[(&str, fn(&mut LocalDive))] = &[
    ("listening", |_| {}),
    ("speech", |s| {
        s.enter(Phase::Speaking);
        s.request = "Nako, total the Q3 column and paste it".into();
        for i in 0..COLUMNS {
            let x = i as f32;
            s.push_level((x * 0.46).sin().abs() * 0.6 + (x * 1.03 + 1.3).sin().abs() * 0.4);
        }
    }),
    ("working", |s| {
        s.enter(Phase::Working);
        s.request = "Nako, total the Q3 column and paste it into my notes".into();
        s.step = "Finding the Q3 column".into();
    }),
    ("question", |s| {
        s.enter(Phase::Asking);
        s.question = [
            "Q3 has two totals, with tax and without.".into(),
            "Which one goes in your notes?".into(),
        ];
    }),
    ("answer", |s| {
        s.enter(Phase::Answering);
        s.question = [
            "Q3 has two totals, with tax and without.".into(),
            "Which one goes in your notes?".into(),
        ];
        s.answer = "Without tax".into();
        s.push_level(0.7);
    }),
    ("done", |s| {
        s.enter(Phase::Done);
        s.result = "Pasted the Q3 total into Notes".into();
    }),
    ("muted", |s| {
        s.muted = true;
        s.chip = Some("Muted".into());
        s.chip_until = f64::INFINITY;
    }),
];

fn body() -> TextStyle {
    TextStyle::new(13.0, 400.0)
}

fn width(line: &str) -> f32 {
    rune::text::measure(line, &[], body(), None).0
}

fn words_width(line: &str) -> f32 {
    let count = line.split_whitespace().count();
    line.split_whitespace().map(width).sum::<f32>() + count.saturating_sub(1) as f32 * WORD_GAP
}

/// One line that fits the overlay, cut at a word.
fn fit(line: &str, size: f32) -> String {
    let line = line.lines().find(|line| !line.trim().is_empty()).unwrap_or_default().trim();
    let wide = |line: &str| rune::text::measure(line, &[], TextStyle::new(size, 400.0), None).0 > MAX_LINE;
    if !wide(line) {
        return line.to_owned();
    }
    let mut end = line.len();
    while end > 0 && wide(&format!("{}…", &line[..end])) {
        end = line[..end].trim_end().rfind(char::is_whitespace).unwrap_or(0);
    }
    if end == 0 {
        return line.chars().take(40).chain(['…']).collect();
    }
    format!("{}…", line[..end].trim_end())
}

fn app(f: impl FnOnce(&mut AppState, &mut Tx) + Send + 'static) {
    if let Some(app) = nako_client_state::runtime::app_handle() {
        app.update(f);
    }
}

struct Floating {
    dive: OverlayHandle<LocalDive>,
    pointer: OverlayHandle<Pointer>,
    drawings: OverlayHandle<Drawings>,
    visible: Arc<AtomicBool>,
}

impl overlay::Overlay for Floating {
    fn let_go(&self, done: Box<dyn FnOnce() + Send>) {
        if !self.visible.load(Ordering::Relaxed) {
            return done();
        }
        self.dive.set_input(OverlayInput::None);
        self.dive.after_committed(move |_, _, _| done());
    }

    fn take_back(&self) {
        self.dive.set_input(OverlayInput::Regions);
    }

    fn windows(&self) -> Vec<u32> {
        [self.dive.window_number(), self.pointer.window_number(), self.drawings.window_number()]
            .into_iter()
            .flatten()
            .collect()
    }
}

/// Shows, follows and hides the overlay as the call goes.
pub fn overlay(
    dive: OverlayHandle<LocalDive>,
    pointer: OverlayHandle<Pointer>,
    drawings: OverlayHandle<Drawings>,
) -> Overlay {
    let visible = Arc::new(AtomicBool::new(false));
    let _ = OVERLAY.set(Box::new(Floating {
        dive: dive.clone(),
        pointer: pointer.clone(),
        drawings: drawings.clone(),
        visible: visible.clone(),
    }));
    let fade = Duration::from_millis(200);
    Box::new(move |mut shown| {
        let driving = shown.as_ref().is_some_and(|shown| shown.driving);
        pointer.update_if(move |s, tx| {
            tx.animated();
            std::mem::replace(&mut s.driving, driving) != driving
        });
        let drawn = shown.as_mut().and_then(|shown| shown.drawings.take());
        drawings.update_if(move |s, _| {
            let changed = s.shown != drawn;
            s.shown = drawn;
            changed
        });
        match shown {
            Some(shown) => {
                dive.update_if(move |s, tx| s.follow(shown, tx));
                if !visible.swap(true, Ordering::Relaxed) {
                    dive.fade_in(fade);
                    // Up front, so its window never appears in the middle of an input batch.
                    pointer.fade_in(fade);
                    drawings.fade_in(fade);
                }
            }
            None => {
                if visible.swap(false, Ordering::Relaxed) {
                    dive.fade_out(fade);
                    pointer.fade_out(fade);
                    drawings.fade_out(fade);
                }
            }
        }
    })
}

fn fade(seconds: f32) -> Curve {
    Curve::tween(seconds, Easing::EASE_OUT)
}

fn view(s: &LocalDive, _: &mut Cx<LocalDive>) -> El {
    let center = SIZE.0 / 2.0;
    let mut root = el().w_full().h_full();
    if let Some(card) = card(s) {
        root = root.child(card);
    }
    if let Some(label) = &s.chip {
        let w = rune::text::measure(label, &[], TextStyle::new(12.0, 400.0), None).0 + 20.0;
        root = root.child(
            row()
                .key(label.clone())
                .absolute(center - w / 2.0, 54.0)
                .size(w, 26.0)
                .center()
                .radius(13.0)
                .fill(rgb(0x111114))
                .border(1.0, Color::WHITE.alpha(0.14))
                .shadow(6.0, 20.0, Color::BLACK.alpha(0.4))
                .child(text(label.clone()).font(TextStyle::new(12.0, 400.0)).color(rgb(0x8e8e99)))
                .transition(Transition::offset(0.0, -4.0).combined(Transition::opacity()))
                .transition_motion(fade(0.25), fade(0.3)),
        );
    }
    root.child(pill(s))
}

fn pill(s: &LocalDive) -> El {
    let open = s.open();
    let done = s.phase == Phase::Done;
    let color = if open {
        rgb(0xdb2777)
    } else if s.muted {
        rgb(0x8e8e99)
    } else {
        rgb(0xececef)
    };
    let glyph = |shape: Shape| canvas(shape.view_box(24.0, 24.0)).absolute(9.0, 9.0).size(16.0, 16.0);
    let stroke = |d: &str, w: f32, c: Color| Shape::new().stroke_svg(d, w * 16.0 / 24.0, LineCap::Round, c);

    let shell = el()
        .key("pill")
        .hit()
        .label(if s.muted { "Unmute" } else { "Mute" })
        .h(DOT)
        .radius(DOT / 2.0)
        .fill(rgb(0x111114))
        .border(1.0, Color::WHITE.alpha(0.14))
        .shadow(6.0, 20.0, Color::BLACK.alpha(0.4))
        .animated_width(
            if open { PILL } else { DOT },
            if open {
                Curve::from(Spring::from_omega_zeta(19.3, 0.75))
            } else {
                Curve::ease_in_out(0.38)
            },
        )
        .scale(if s.muted { 0.8 } else { 1.0 })
        .scale_motion(Curve::ease_in_out(0.25))
        .hover_scale(1.06)
        .press_scale(0.9)
        .on_press(|s: &mut LocalDive, tx: &mut Tx| {
            if s.last.as_ref().is_some_and(|last| last.starting || last.ended.is_some()) {
                return;
            }
            s.set_muted(!s.muted, tx);
            app(AppState::mute_local_dive);
        });

    let mut face = el().key("face").absolute(0.0, 0.0).w_full().h_full().clip_rounded(DOT / 2.0);
    face = if done {
        face.child(
            glyph(stroke("M20 6 9 17l-5-5", 2.0, rgb(0xececef)))
                .key("check")
                .transition(Transition::draw())
                .transition_motion(fade(0.35).delay(0.2), fade(0.25)),
        )
    } else {
        let mic = "M12 19v3M19 10v2a7 7 0 0 1-14 0v-2M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3z";
        face.child(
            glyph(stroke(mic, 2.0, color))
                .key(if open { "mic-live" } else if s.muted { "mic-muted" } else { "mic" })
                .transition(Transition::opacity())
                .transition_motion(fade(0.2), fade(0.25)),
        )
    };
    if s.muted {
        face = face.child(
            glyph(stroke("M3 3 21 21", 6.0, rgb(0x111114)).stroke_svg(
                "M3 3 21 21",
                2.0 * 16.0 / 24.0,
                LineCap::Round,
                color,
            ))
                .key("slash")
                .transition(Transition::draw())
                .transition_motion(Curve::ease_in_out(0.25), Curve::ease_in_out(0.25)),
        );
    }
    if open {
        face = face.child(
            canvas_live(&s.wave)
                .key("wave")
                .absolute(37.0, 6.5)
                .size(150.0, 23.0)
                .transition(Transition::opacity())
                .transition_motion(fade(0.1), fade(0.26)),
        );
    }

    let mut holder = row()
        .absolute(0.0, 12.0)
        .size(SIZE.0, DOT)
        .center()
        .key("pill-row")
        .child(shell.child(face));
    if let Some(trim) = &s.ring {
        let asking = s.phase == Phase::Asking;
        let mut ring = el()
            .key("ring")
            .absolute(SIZE.0 / 2.0 - 20.0, -3.0)
            .size(40.0, 40.0)
            .child(arc("ring-work", rgb(0xdb2777), trim, !asking))
            .child(arc("ring-ask", rgb(0xf59e0b), trim, asking))
            .transition(Transition::opacity())
            .transition_motion(fade(0.3).delay(0.3), fade(if s.phase == Phase::Done { 0.35 } else { 0.08 }));
        if s.phase == Phase::Working {
            ring = ring.looping(LoopSpec::rotation(1.2));
        }
        holder = holder.child(ring);
    }
    holder
}

fn arc(key: &'static str, color: Color, trim: &Live<[f32; 2]>, on: bool) -> El {
    let points: Vec<[f32; 2]> = (0..=96)
        .map(|i| {
            let a = i as f32 / 96.0 * std::f32::consts::TAU;
            [20.0 + 16.25 * a.cos(), 20.0 + 16.25 * a.sin()]
        })
        .collect();
    canvas(Shape::new().stroke_with(points, false, 1.75, LineCap::Round, color))
        .key(key)
        .absolute(0.0, 0.0)
        .size(40.0, 40.0)
        .live_trim(trim.smooth_with(Curve::ease_in_out(0.45)))
        .opacity(if on { 1.0 } else { 0.0 })
        .opacity_motion(Curve::ease_in_out(0.4))
}

fn words(key: &str, line: &str, top: f32, color: Color) -> El {
    row()
        .key(key.to_owned())
        .absolute(15.0, top + 1.0)
        .h(36.0)
        .center_y()
        .gap(WORD_GAP)
        .children(line.split_whitespace().enumerate().map(|(i, word)| {
            text(word.to_owned())
                .key(format!("{key}-{i}"))
                .font(body())
                .color(color)
                .nowrap()
                .transition(Transition::offset(0.0, 4.0).combined(Transition::opacity()))
                .transition_motion(fade(0.18).delay(0.08), fade(0.12))
        }))
        .transition(Transition::opacity())
        .transition_motion(fade(0.16).delay(0.09), fade(0.12))
}

fn card(s: &LocalDive) -> Option<El> {
    let (fg, muted) = (rgb(0xececef), rgb(0x8e8e99));
    let asked = || words_width(&s.question[0]).max(words_width(&s.question[1]));
    let (w, h) = match s.phase {
        Phase::Listening => return None,
        Phase::Speaking if s.request.is_empty() => return None,
        Phase::Speaking => (28.0 + words_width(&s.request), 36.0),
        Phase::Working => (60.0 + words_width(&s.request).max(width(&s.step)), 66.0),
        Phase::Asking => (60.0 + asked(), 58.0),
        Phase::Answering => (60.0 + asked(), 82.0),
        Phase::Done => (28.0 + words_width(&s.result), 36.0),
    };
    let card = el()
        .key("card")
        .radius(14.0)
        .fill(rgb(0x111114))
        .border(1.0, Color::WHITE.alpha(0.14))
        .shadow(12.0, 36.0, Color::BLACK.alpha(0.45))
        .origin(0.5, 0.0)
        .animated_width(
            w,
            if s.phase == Phase::Speaking { fade(0.24) } else { Curve::ease_in_out(0.35) },
        )
        .animated_height(h, Curve::ease_in_out(0.35))
        .transition(
            Transition::offset(0.0, -6.0)
                .combined(Transition::scale(0.97))
                .combined(Transition::opacity()),
        )
        .transition_motion(fade(0.25), Curve::ease_in_out(0.35));
    let mut face = el().key("face").absolute(0.0, 0.0).w_full().h_full().clip_rounded(14.0);
    face = match s.phase {
        Phase::Speaking => face.child(words("request", &s.request, 0.0, fg)),
        Phase::Working => face.child(
            words("request", &s.request, 0.0, muted)
                .transition_motion(fade(0.14).delay(0.2), fade(0.12)),
        ).child(
            el().key("steps")
                .absolute(0.0, 33.0)
                .size(w, 26.0)
                .clip_soft(0.0)
                .child(
                    row()
                        .key(s.step.clone())
                        .absolute(15.0, 0.0)
                        .h(26.0)
                        .center_y()
                        .child(text(s.step.clone()).font(body()).color(fg).nowrap())
                        .transition(Transition::roll(rune::Edge::Bottom).combined(Transition::opacity()))
                        .transition_motion(Curve::ease_in_out(0.36), Curve::ease_in_out(0.36)),
                )
                .transition(Transition::opacity())
                .transition_motion(fade(0.16).delay(0.3), fade(0.12)),
        ),
        Phase::Asking | Phase::Answering => {
            let color = if s.phase == Phase::Asking { fg } else { muted };
            let face = face
                .child(words("question-0", &s.question[0], 1.0, color))
                .child(words("question-1", &s.question[1], 20.0, color));
            if s.phase == Phase::Answering {
                face.child(words("answer", &s.answer, 43.0, fg))
            } else {
                face
            }
        }
        Phase::Done => face.child(words("result", &s.result, 0.0, fg)),
        Phase::Listening => face,
    };
    if matches!(s.phase, Phase::Working | Phase::Asking | Phase::Answering) {
        face = face.child(
            row()
                .key("stop")
                .hit()
                .label("Stop")
                .pin(None, Some(8.0), Some(9.0), None)
                .size(22.0, 22.0)
                .center()
                .radius(11.0)
                .fill(Color::WHITE.alpha(0.06))
                .child(el().size(7.0, 7.0).radius(1.5).fill(fg))
                .on_press(|_: &mut LocalDive| app(|s, _| s.stop_local_dive()))
                .transition(Transition::opacity())
                .transition_motion(fade(0.25).delay(0.4), fade(0.15)),
        );
    }
    Some(row().key("card-row").absolute(0.0, 54.0).w(SIZE.0).justify_center().child(card.child(face)))
}
