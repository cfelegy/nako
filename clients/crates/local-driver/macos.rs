use super::{Display, Pointer, Result};
use tokio::process::{Child, Command};

unsafe extern "C" {
    fn nako_unlocked() -> bool;
    fn nako_supported() -> bool;
    fn nako_step_aside();
    fn nako_see_through(windows: *const u32, len: usize);
    fn nako_guide_permissions(done: extern "C" fn(bool));
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGPreflightPostEventAccess() -> bool;
    fn nako_primary(width: *mut i32, height: *mut i32) -> u32;
    fn nako_prepare(id: u32, width: i32, height: i32) -> bool;
    fn nako_capture(id: u32, width: u32, height: u32, pixels: *mut u8) -> bool;
    fn nako_pointer(action: u8, x: i32, y: i32) -> bool;
    fn nako_cursor(x: *mut i32, y: *mut i32) -> bool;
    fn nako_motion(x: i32, y: i32, drag: bool, right: bool, modifiers: u8) -> bool;
    fn nako_button(x: i32, y: i32, right: bool, down: bool, count: u8, modifiers: u8) -> bool;
    fn nako_scroll(x: i32, y: i32, dx: i32, dy: i32, modifiers: u8) -> bool;
    fn nako_key(modifiers: u8, key: u16, text: *const u16, len: usize, down: bool) -> bool;
}

fn permitted() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() && CGPreflightPostEventAccess() }
}

/// Only called from the local share switch. The callback requests either a
/// return to confirmation or a relaunch, never a grant.
pub fn guide_permissions(done: extern "C" fn(bool)) -> bool {
    unsafe {
        if !nako_supported() || !nako_unlocked() || permitted() {
            return false;
        }
        nako_guide_permissions(done);
        true
    }
}

/// Our own windows that pass clicks through right now, so input may land under them.
pub fn see_through(windows: &[u32]) {
    unsafe { nako_see_through(windows.as_ptr(), windows.len()) }
}

/// Hands focus to the app behind this one. Call on the main thread.
pub fn step_aside() {
    unsafe { nako_step_aside() }
}

// The client checks this while commands are in flight. Stop on revocation too.
pub fn unlocked() -> bool {
    unsafe { nako_unlocked() && permitted() }
}

pub fn ready() -> Result<()> {
    if !unsafe { nako_supported() } {
        return Err("Sharing requires macOS 14 or later".into());
    }
    if !unsafe { nako_unlocked() } {
        return Err("Unlock this Mac before sharing".into());
    }
    if !permitted() {
        return Err(
            "Mac permissions changed. Turn on Share this computer again to review them.".into(),
        );
    }
    Ok(())
}

pub fn primary() -> Display {
    let (mut width, mut height) = (0, 0);
    let id = unsafe { nako_primary(&mut width, &mut height) };
    Display { id, width, height }
}

pub fn capture(
    d: Display,
    w: u32,
    h: u32,
    pixels: &mut [u8],
    pending: &std::sync::Weak<()>,
) -> bool {
    assert_eq!(pixels.len(), w as usize * h as usize * 4);
    // Display enumeration can be slow. Check for cancellation again before
    // requesting any pixels. Neither async callback borrows the Rust buffer.
    unsafe {
        nako_prepare(d.id, d.width, d.height)
            && unlocked()
            && pending.strong_count() != 0
            && nako_capture(d.id, w, h, pixels.as_mut_ptr())
    }
}

pub fn pointer(action: Pointer, x: i32, y: i32) -> bool {
    unsafe { nako_pointer(action as u8, x, y) }
}

pub fn cursor() -> Option<super::Point> {
    let (mut x, mut y) = (0, 0);
    unsafe { nako_cursor(&mut x, &mut y) }.then_some((x, y))
}

pub fn motion((x, y): super::Point, button: Option<bool>, modifiers: u8) -> bool {
    unsafe { nako_motion(x, y, button.is_some(), button.unwrap_or(false), modifiers) }
}

pub fn button((x, y): super::Point, right: bool, down: bool, count: u8, modifiers: u8) -> bool {
    unsafe { nako_button(x, y, right, down, count, modifiers) }
}

pub fn scroll(point: Option<super::Point>, dx: i32, dy: i32, modifiers: u8) -> bool {
    point
        .or_else(cursor)
        .is_some_and(|(x, y)| unsafe { nako_scroll(x, y, dx, dy, modifiers) })
}

pub fn key_edge(code: u16, down: bool, modifiers: u8) -> bool {
    unsafe { nako_key(modifiers, code, std::ptr::null(), 0, down) }
}

pub fn key(modifiers: u8, code: u16) -> bool {
    key_edge(code, true, modifiers) && key_edge(code, false, modifiers)
}

pub fn text(s: &str) -> bool {
    let chars: Vec<_> = s.encode_utf16().collect();
    unsafe {
        nako_key(0, 0, chars.as_ptr(), chars.len(), true)
            && nako_key(0, 0, chars.as_ptr(), chars.len(), false)
    }
}

// Carbon virtual key codes for the physical US keyboard. Text uses Unicode instead.
pub fn key_code(key: &str) -> Option<u16> {
    Some(match key {
        "primary" => 55,
        "control" => 62,
        "shift" => 56,
        "alt" => 58,
        "meta" => 54,
        "insert" => 114,
        "enter" | "return" => 36,
        "tab" => 48,
        "space" => 49,
        "backspace" => 51,
        "escape" | "esc" => 53,
        "home" => 115,
        "pageup" => 116,
        "delete" => 117,
        "end" => 119,
        "pagedown" => 121,
        "left" => 123,
        "right" => 124,
        "down" => 125,
        "up" => 126,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        _ if key.len() == 1 => {
            "asdfhgzxcv bqweryt123465=97-80]ou[ip lj'k;\\,/nm.  `".find(key)? as u16
        }
        _ => return None,
    })
}

pub fn command() -> Result<Command> {
    // Keep a reader on the parent's pipe so a crash or force quit also tears down
    // the process group. The actual command has no access to the control pipe.
    let mut cmd = Command::new("/bin/sh");
    cmd.process_group(0).args([
        "-c",
        r#"
        IFS= read -r line || exit 1
        exec 3<&0
        (read -r _ <&3; kill -KILL -- -$$) &
        exec 3<&- </dev/null
        script=$(printf %s "$line" | /usr/bin/base64 -D) || exit 1
        exec /bin/sh -c "$script"
    "#,
    ]);
    Ok(cmd)
}

pub struct Group(i32);

pub fn group(child: &Child) -> Result<Group> {
    Ok(Group(child.id().ok_or("Shell exited")? as i32))
}

impl Drop for Group {
    fn drop(&mut self) {
        // process_group(0) created a group whose id is this shell's pid.
        unsafe {
            libc::killpg(self.0, libc::SIGKILL);
        }
    }
}
