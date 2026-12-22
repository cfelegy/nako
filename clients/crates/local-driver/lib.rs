//! OS bindings stay outside Rune's unsafe-free client. No listening socket or background driver.
#![cfg(any(target_os = "macos", target_os = "windows"))]

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;

#[cfg(target_os = "macos")]
pub use platform::{guide_permissions, step_aside};
pub use platform::{ready, see_through, unlocked};
use std::process::Stdio;
use tokio::process::Child;

pub type Result<T> = std::result::Result<T, String>;

#[repr(u8)]
#[derive(Clone, Copy)]
pub enum Pointer {
    Move,
    Left,
    Right,
    Double,
}

#[derive(Clone, Copy, PartialEq)]
pub struct Display {
    id: u32,
    width: i32,
    height: i32,
}

impl Display {
    pub fn primary() -> Result<Self> {
        let d = platform::primary();
        if d.width <= 0 || d.height <= 0 {
            return Err("No primary display".into());
        }
        Ok(d)
    }

    pub fn size(self) -> (u32, u32) {
        let scale = (1600. / self.width.max(self.height) as f64).min(1.);
        // The live viewer and Dive share an even-sized video surface.
        let scaled = |n| ((n as f64 * scale * 0.5).round() as u32).max(1) * 2;
        (scaled(self.width), scaled(self.height))
    }

    pub fn capture(self, pending: std::sync::Weak<()>) -> Result<Vec<u8>> {
        ready()?;
        let (w, h) = self.size();
        let mut pixels = vec![0; (w * h * 4) as usize];
        if pending.strong_count() == 0
            || self != Self::primary()?
            || !platform::capture(self, w, h, &mut pixels, &pending)
            || pending.strong_count() == 0
            || self != Self::primary()?
        {
            return Err("Couldn't capture the primary display".into());
        }
        Ok(pixels)
    }

    pub fn pointer(self, action: Pointer, x: i64, y: i64) -> Result<()> {
        let (w, h) = self.size();
        let map = |n, size: u32, full: i32| {
            if !(0..i64::from(size)).contains(&n) {
                return Err("Outside the screenshot");
            }
            Ok(((2 * n + 1) * i64::from(full) / (2 * i64::from(size))) as i32)
        };
        let x = map(x, w, self.width)?;
        let y = map(y, h, self.height)?;
        if self != Self::primary()? || !platform::pointer(action, x, y) {
            return Err(BLOCKED.into());
        }
        Ok(())
    }
}

const BLOCKED: &str = "Input blocked. Target another app, not Nako or a protected window.";

pub fn scroll(dy: i64) -> Result<()> {
    if !(-10000..=10000).contains(&dy) || dy == 0 {
        return Err("Invalid scroll distance".into());
    }
    platform::scroll(None, 0, dy as i32, 0)
        .then_some(())
        .ok_or_else(|| BLOCKED.into())
}

pub fn text(s: &str) -> Result<()> {
    platform::text(s)
        .then_some(())
        .ok_or_else(|| BLOCKED.into())
}

pub fn key(chord: &str) -> Result<()> {
    let chord = chord.to_ascii_lowercase();
    let mut parts = chord.split('+').map(str::trim);
    let key = parts.next_back().unwrap_or_default();
    let mut modifiers = 0;
    for part in parts {
        modifiers |= match part {
            "ctrl" | "control" => 1,
            "shift" => 2,
            "alt" | "option" => 4,
            "cmd" | "command" | "meta" | "win" | "super" => 8,
            _ => return Err("Unknown modifier".into()),
        };
    }
    let code = platform::key_code(key).ok_or("Unknown key")?;
    platform::key(modifiers, code)
        .then_some(())
        .ok_or_else(|| BLOCKED.into())
}

type Point = (i32, i32);

#[derive(Default)]
pub struct Controls {
    keys: Vec<u32>,
    button: Option<bool>,
    position: Option<Point>,
    click: Option<(Point, bool, std::time::Instant, u8)>,
}

impl Controls {
    fn modifiers(&self) -> u8 {
        self.keys.iter().fold(0, |flags, code| {
            flags
                | match code {
                    97 => 1,
                    42 => 2,
                    56 => 4,
                    29 | 125 => 8,
                    _ => 0,
                }
        })
    }

    // macOS posts moves asynchronously. Use the commanded point for related
    // clicks and scrolls, not a possibly stale cursor sample. Between batches
    // the local user may have moved it, so discard the old target.
    pub fn begin_batch(&mut self) {
        self.position = None;
    }

    pub fn motion(&mut self, x: u32, y: u32) -> Result<()> {
        if x > 65535 || y > 65535 {
            return Err("Outside the desktop".into());
        }
        let d = Display::primary()?;
        let scale = |n, size: i32| ((i64::from(n) * i64::from(size - 1) + 32767) / 65535) as i32;
        let point = (scale(x, d.width), scale(y, d.height));
        if !platform::motion(point, self.button, self.modifiers()) {
            return Err(BLOCKED.into());
        }
        self.position = Some(point);
        Ok(())
    }

    pub fn button(&mut self, right: bool, down: bool) -> Result<()> {
        if !down && self.button.is_none() {
            return Ok(());
        }
        if self.button != (!down).then_some(right) {
            return Err("Unexpected mouse button".into());
        }
        let point = self.position.or_else(platform::cursor).ok_or(BLOCKED)?;
        let mut count = 1;
        if let Some((last, button, time, previous)) = self.click
            && button == right
            && last == point
        {
            if !down {
                count = previous;
            } else if time.elapsed().as_millis() < 500 && previous < 3 {
                count = previous + 1;
            }
        }
        if !platform::button(point, right, down, count, self.modifiers()) {
            return Err(BLOCKED.into());
        }
        self.button = down.then_some(right);
        if down {
            self.click = Some((point, right, std::time::Instant::now(), count));
        }
        Ok(())
    }

    pub fn scroll(&self, dx: f64, dy: f64) -> Result<()> {
        if !dx.is_finite() || !dy.is_finite() {
            return Err("Invalid scroll distance".into());
        }
        let delta = |n: f64| n.clamp(-4096., 4096.).round() as i32;
        platform::scroll(self.position, delta(dx), delta(dy), self.modifiers())
            .then_some(())
            .ok_or_else(|| BLOCKED.into())
    }

    pub fn key(&mut self, code: u32, down: bool) -> Result<()> {
        let key = evdev(code).ok_or("Unknown key")?;
        let position = self.keys.iter().position(|held| *held == code);
        if down {
            if position.is_none() {
                self.keys.push(code);
            }
        } else if let Some(index) = position {
            self.keys.remove(index);
        } else {
            return Ok(());
        }
        if !platform::key_edge(key, down, self.modifiers()) {
            if down && position.is_none() {
                self.keys.pop();
            } else if !down {
                self.keys.push(code);
            }
            return Err(BLOCKED.into());
        }
        Ok(())
    }

    pub fn release(&mut self) {
        // Never synthesize a release for a local user's unpaired press.
        if let Some(right) = self.button.take()
            && let Some(point) = platform::cursor()
        {
            platform::button(point, right, false, 1, self.modifiers());
        }
        while let Some(code) = self.keys.pop() {
            if let Some(key) = evdev(code) {
                platform::key_edge(key, false, self.modifiers());
            }
        }
        self.position = None;
        self.click = None;
    }
}

impl Drop for Controls {
    fn drop(&mut self) {
        self.release();
    }
}

// DesktopInput uses Linux evdev codes. The viewer sends printable text separately.
fn evdev(code: u32) -> Option<u16> {
    let name = match code {
        1 => "esc",
        14 => "backspace",
        15 => "tab",
        28 => "enter",
        29 => "primary",
        42 => "shift",
        56 => "alt",
        57 => "space",
        59..=68 => return platform::key_code(&format!("f{}", code - 58)),
        87 => "f11",
        88 => "f12",
        97 => "control",
        102 => "home",
        103 => "up",
        104 => "pageup",
        105 => "left",
        106 => "right",
        107 => "end",
        108 => "down",
        109 => "pagedown",
        110 => "insert",
        111 => "delete",
        125 => "meta",
        2..=53 => {
            &"1234567890-=  qwertyuiop[]  asdfghjkl;'` \\zxcvbnm,./"
                [code as usize - 2..code as usize - 1]
        }
        _ => return None,
    };
    platform::key_code(name)
}

// Don't write the command until the shell belongs to a kill-on-drop job/group.
pub fn shell() -> Result<(impl Send, Child)> {
    let mut command = platform::command()?;
    let child = command
        .current_dir(std::env::home_dir().ok_or("No home directory")?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Couldn't start shell: {e}"))?;
    let group = platform::group(&child)?;
    Ok((group, child))
}
