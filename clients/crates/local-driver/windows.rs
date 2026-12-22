use super::{Display, Pointer, Result};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{null, null_mut};
use tokio::process::{Child, Command};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, POINT},
    Graphics::Gdi::*,
    Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation},
    System::{JobObjects::*, RemoteDesktop::*, StationsAndDesktops::*, Threading::*},
    UI::{HiDpi::*, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

pub fn unlocked() -> bool {
    // WTS also reports disconnected sessions. Opening the input desktop fails
    // on the secure desktop (including elevation and sign-in prompts).
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desktop.is_null() {
            return false;
        }
        CloseDesktop(desktop);
        let mut buf = null_mut();
        let mut len = 0;
        if WTSQuerySessionInformationW(
            null_mut(),
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buf,
            &mut len,
        ) == 0
        {
            return false;
        }
        let info = buf.cast::<WTSINFOEXW>();
        let ok = !info.is_null()
            && len as usize >= size_of::<WTSINFOEXW>()
            && (*info).Level == 1
            && (*info).Data.WTSInfoExLevel1.SessionState == WTSActive
            && (*info).Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_UNLOCK as i32;
        WTSFreeMemory(buf.cast());
        ok
    }
}

pub fn ready() -> Result<()> {
    if !unlocked() {
        return Err("Unlock this PC before sharing".into());
    }
    unsafe {
        let mut token = null_mut();
        let mut elevation = TOKEN_ELEVATION::default();
        let mut len = 0;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err("Can't check user permissions".into());
        }
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            (&raw mut elevation).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        );
        CloseHandle(token);
        if ok == 0 || elevation.TokenIsElevated != 0 {
            return Err("Restart Nako without administrator privileges".into());
        }
        let dc = GetDC(null_mut());
        if dc.is_null() {
            return Err("Can't access the screen".into());
        }
        ReleaseDC(null_mut(), dc);
    }
    Ok(())
}

// Use the same physical pixels in GDI, hit testing and cursor placement,
// regardless of the display scale or the async runtime thread we landed on.
struct Dpi(DPI_AWARENESS_CONTEXT);
impl Dpi {
    fn physical() -> Self {
        Self(unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) })
    }
}
impl Drop for Dpi {
    fn drop(&mut self) {
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
        }
    }
}

pub fn primary() -> Display {
    let _dpi = Dpi::physical();
    unsafe {
        Display {
            id: 0,
            width: GetSystemMetrics(SM_CXSCREEN),
            height: GetSystemMetrics(SM_CYSCREEN),
        }
    }
}

pub fn capture(
    d: Display,
    w: u32,
    h: u32,
    pixels: &mut [u8],
    pending: &std::sync::Weak<()>,
) -> bool {
    let _dpi = Dpi::physical();
    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = w as i32;
    info.bmiHeader.biHeight = -(h as i32); // top-down BGRA
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    assert_eq!(pixels.len(), w as usize * h as usize * 4);
    unsafe {
        let screen = GetDC(null_mut());
        if screen.is_null() {
            return false;
        }
        let dc = CreateCompatibleDC(screen);
        let mut bits = null_mut();
        let bitmap = CreateDIBSection(screen, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        let mut ok = false;
        if !dc.is_null() && !bitmap.is_null() && !bits.is_null() {
            let old = SelectObject(dc, bitmap);
            SetStretchBltMode(dc, HALFTONE);
            SetBrushOrgEx(dc, 0, 0, null_mut());
            if !old.is_null()
                && pending.strong_count() != 0
                && StretchBlt(
                    dc,
                    0,
                    0,
                    w as i32,
                    h as i32,
                    screen,
                    0,
                    0,
                    d.width,
                    d.height,
                    SRCCOPY | CAPTUREBLT,
                ) != 0
            {
                draw_cursor(dc, d, w, h);
                // Flush before reading the DIB, which has a DWORD-aligned 4*w stride.
                if GdiFlush() != 0 {
                    std::ptr::copy_nonoverlapping(bits.cast(), pixels.as_mut_ptr(), pixels.len());
                    ok = true;
                }
            }
            SelectObject(dc, old);
        }
        if !dc.is_null() {
            DeleteDC(dc);
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        ReleaseDC(null_mut(), screen);
        ok
    }
}

// GDI screen blits omit the pointer. Draw it at the scaled hotspot.
fn draw_cursor(dc: HDC, d: Display, w: u32, h: u32) {
    let mut cursor = CURSORINFO {
        cbSize: size_of::<CURSORINFO>() as u32,
        ..Default::default()
    };
    let mut icon = ICONINFO::default();
    unsafe {
        if GetCursorInfo(&mut cursor) == 0
            || cursor.flags != CURSOR_SHOWING
            || GetIconInfo(cursor.hCursor, &mut icon) == 0
        {
            return;
        }
        let x = |v: i32| (v as f64 * w as f64 / d.width as f64).round() as i32;
        let y = |v: i32| (v as f64 * h as f64 / d.height as f64).round() as i32;
        DrawIconEx(
            dc,
            x(cursor.ptScreenPos.x - icon.xHotspot as i32),
            y(cursor.ptScreenPos.y - icon.yHotspot as i32),
            cursor.hCursor,
            x(GetSystemMetrics(SM_CXCURSOR)),
            y(GetSystemMetrics(SM_CYCURSOR)),
            0,
            null_mut(),
            DI_NORMAL,
        );
        for bitmap in [icon.hbmMask, icon.hbmColor] {
            if !bitmap.is_null() {
                DeleteObject(bitmap);
            }
        }
    }
}

/// `WindowFromPoint` already skips windows that pass clicks through.
pub fn see_through(_: &[u32]) {}

fn external(window: HWND) -> bool {
    // A WebView can live in another process inside our own top-level window.
    let mut pid = 0;
    let mut owner = 0;
    unsafe {
        GetWindowThreadProcessId(window, &mut pid);
        GetWindowThreadProcessId(GetAncestor(window, GA_ROOTOWNER), &mut owner);
    }
    [pid, owner]
        .into_iter()
        .all(|id| id != 0 && id != std::process::id())
}

fn send(events: &[INPUT]) -> bool {
    let count = events.len() as u32;
    unsafe { SendInput(count, events.as_ptr(), size_of::<INPUT>() as i32) == count }
}

fn mouse(flags: u32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dwFlags: flags,
                mouseData: data as u32,
                ..Default::default()
            },
        },
    }
}

pub fn pointer(action: Pointer, x: i32, y: i32) -> bool {
    let _dpi = Dpi::physical();
    let point = POINT { x, y };
    if !external(unsafe { WindowFromPoint(point) })
        || !unlocked()
        || unsafe { SetCursorPos(x, y) } == 0
    {
        return false;
    }
    let (down, up) = match action {
        Pointer::Move => return true,
        Pointer::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    let clicks = if matches!(action, Pointer::Double) {
        2
    } else {
        1
    };
    (0..clicks).all(|_| {
        let mut here = POINT::default();
        unsafe {
            GetCursorPos(&mut here) != 0
                && here.x == x
                && here.y == y
                && external(WindowFromPoint(here))
                && send(&[mouse(down, 0), mouse(up, 0)])
        }
    })
}

pub fn cursor() -> Option<super::Point> {
    let _dpi = Dpi::physical();
    let mut p = POINT::default();
    (unsafe { GetCursorPos(&mut p) } != 0).then_some((p.x, p.y))
}

fn external_cursor(point: super::Point) -> bool {
    let (x, y) = point;
    let d = primary();
    let _dpi = Dpi::physical();
    (0..d.width).contains(&x)
        && (0..d.height).contains(&y)
        && cursor() == Some(point)
        && external(unsafe { WindowFromPoint(POINT { x, y }) })
}

pub fn motion((x, y): super::Point, _: Option<bool>, _: u8) -> bool {
    pointer(Pointer::Move, x, y)
}

pub fn button(point: super::Point, right: bool, down: bool, _: u8, _: u8) -> bool {
    let flag = match (right, down) {
        (false, true) => MOUSEEVENTF_LEFTDOWN,
        (false, false) => MOUSEEVENTF_LEFTUP,
        (true, true) => MOUSEEVENTF_RIGHTDOWN,
        (true, false) => MOUSEEVENTF_RIGHTUP,
    };
    unlocked() && (!down || external_cursor(point)) && send(&[mouse(flag, 0)])
}

pub fn scroll(point: Option<super::Point>, dx: i32, dy: i32, _: u8) -> bool {
    unlocked()
        && point.or_else(cursor).is_some_and(external_cursor)
        && external(unsafe { GetForegroundWindow() })
        && (dy == 0 || send(&[mouse(MOUSEEVENTF_WHEEL, -dy)]))
        && (dx == 0 || send(&[mouse(MOUSEEVENTF_HWHEEL, dx)]))
}

fn keyboard(code: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: code,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn type_events(events: &[INPUT]) -> bool {
    unlocked() && external(unsafe { GetForegroundWindow() }) && send(events)
}

pub fn text(text: &str) -> bool {
    let events: Vec<_> = text
        .encode_utf16()
        .flat_map(|unit| {
            [
                keyboard(0, unit, KEYEVENTF_UNICODE),
                keyboard(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
            ]
        })
        .collect();
    type_events(&events)
}

pub fn key(modifiers: u8, code: u16) -> bool {
    let mut keys = Vec::new();
    for (i, vk) in [VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN]
        .into_iter()
        .enumerate()
    {
        if modifiers & (1 << i) != 0 {
            keys.push(vk);
        }
    }
    keys.push(code);
    let mut events = Vec::new();
    for &vk in &keys {
        events.push(key_event(vk, true));
    }
    for &vk in keys.iter().rev() {
        events.push(key_event(vk, false));
    }
    type_events(&events)
}

fn key_event(vk: u16, down: bool) -> INPUT {
    let mut flags = if down { 0 } else { KEYEVENTF_KEYUP };
    if matches!(
        vk,
        VK_PRIOR..=VK_DOWN | VK_INSERT | VK_DELETE | VK_LWIN | VK_RCONTROL
    ) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    keyboard(vk, 0, flags)
}

pub fn key_edge(code: u16, down: bool, _: u8) -> bool {
    unlocked()
        && (!down || external(unsafe { GetForegroundWindow() }))
        && send(&[key_event(code, down)])
}

pub fn key_code(key: &str) -> Option<u16> {
    Some(match key {
        "primary" => VK_CONTROL,
        "control" => VK_RCONTROL,
        "shift" => VK_SHIFT,
        "alt" => VK_MENU,
        "meta" => VK_LWIN,
        "insert" => VK_INSERT,
        "enter" | "return" => VK_RETURN,
        "tab" => VK_TAB,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "escape" | "esc" => VK_ESCAPE,
        "delete" => VK_DELETE,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "-" => VK_OEM_MINUS,
        "=" => VK_OEM_PLUS,
        "," => VK_OEM_COMMA,
        "." => VK_OEM_PERIOD,
        ";" => VK_OEM_1,
        "/" => VK_OEM_2,
        "`" => VK_OEM_3,
        "[" => VK_OEM_4,
        "\\" => VK_OEM_5,
        "]" => VK_OEM_6,
        "'" => VK_OEM_7,
        _ if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
            key.as_bytes()[0].to_ascii_uppercase().into()
        }
        _ => {
            VK_F1
                + key
                    .strip_prefix('f')?
                    .parse::<u16>()
                    .ok()
                    .filter(|n| (1..=12).contains(n))?
                - 1
        }
    })
}

pub fn command() -> Result<Command> {
    let root = std::env::var_os("SystemRoot").ok_or("No Windows directory")?;
    let mut cmd = Command::new(
        std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    cmd.creation_flags(CREATE_NO_WINDOW).args(["-NoProfile", "-NonInteractive", "-Command", r#"
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
        & ([ScriptBlock]::Create($script))
        if (!$?) { exit 1 }
    "#]);
    Ok(cmd)
}

pub fn group(child: &Child) -> Result<OwnedHandle> {
    let process = child.raw_handle().ok_or("Shell exited")?;
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err("Couldn't create a job".into());
        }
        let job = OwnedHandle::from_raw_handle(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
        {
            return Err("Couldn't bind the command to this share".into());
        }
        Ok(job)
    }
}
