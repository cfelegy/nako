use nako_client_contracts::{DesktopInput, MachineAction, MachineOutput};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ExtendedColorType, codecs::jpeg::JpegEncoder};
use nako_local_driver::{self as native, Display, Pointer, Result};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

pub use native::{ready, see_through, unlocked};

pub async fn execute(action: MachineAction, terminal: bool) -> Result<MachineOutput> {
    use MachineAction::*;
    ready()?;
    let mut output = MachineOutput {
        text: None,
        image: None,
        width: None,
        height: None,
    };
    let display = Display::primary()?;
    match action {
        Screenshot => {
            let (w, h) = display.size();
            output.image = Some(STANDARD.encode(screenshot(display, MAX_FRAME / 4 * 3).await?));
            output.width = Some(w.into());
            output.height = Some(h.into());
        }
        Move { x, y } => display.pointer(Pointer::Move, x, y)?,
        Click { x, y } => display.pointer(Pointer::Left, x, y)?,
        DoubleClick { x, y } => display.pointer(Pointer::Double, x, y)?,
        RightClick { x, y } => display.pointer(Pointer::Right, x, y)?,
        Scroll { dy } => native::scroll(dy)?,
        Key { key } if key.len() <= 128 => native::key(&key)?,
        Type { text } if text.encode_utf16().count() <= 8192 => {
            // Don't split surrogate pairs. Give stop, lock and focus changes a
            // chance to interrupt typing between small batches of key events.
            let mut rest = text.as_str();
            while !rest.is_empty() {
                let (chunk, tail) = rest.split_at(rest.floor_char_boundary(32));
                native::text(chunk)?;
                rest = tail;
                tokio::time::sleep(Duration::from_millis(8)).await;
            }
        }
        Terminal { .. } if !terminal => return Err("Terminal access is off".into()),
        Terminal { command } if command.encode_utf16().count() <= 8192 => {
            output.text = Some(
                tokio::time::timeout(Duration::from_secs(18), run(&command))
                    .await
                    .map_err(|_| "Command timed out")?
                    .map_err(|e| e.to_string())?,
            );
        }
        _ => return Err("Input too long".into()),
    }
    ready()?;
    Ok(output)
}

#[derive(Default)]
pub struct Input(native::Controls);

impl Input {
    pub fn apply(&mut self, events: Vec<DesktopInput>) -> Result<()> {
        let result = self.batch(events);
        if result.is_err() {
            self.0.release();
        }
        result
    }

    fn batch(&mut self, events: Vec<DesktopInput>) -> Result<()> {
        use DesktopInput::*;
        let mut remaining = 8192usize;
        if events.len() > 256 {
            return Err("Too many desktop events".into());
        }
        // Bound synchronous work so a large paste can't starve the stop signal.
        let start = std::time::Instant::now();
        let check_time = || {
            (start.elapsed() < Duration::from_millis(150))
                .then_some(())
                .ok_or("Desktop input interrupted")
        };
        ready()?;
        self.0.begin_batch();
        for event in events {
            check_time()?;
            match event {
                Motion { x, y } => self.0.motion(x, y)?,
                Button { right, down } => self.0.button(right, down)?,
                Scroll { dx, dy } => self.0.scroll(dx, dy)?,
                Key { code, down } => self.0.key(code, down)?,
                Text { value } => {
                    remaining = remaining.checked_sub(value.len()).ok_or("Input too long")?;
                    let mut rest = value.as_str();
                    while !rest.is_empty() {
                        check_time()?;
                        let (chunk, tail) = rest.split_at(rest.floor_char_boundary(32));
                        native::text(chunk)?;
                        rest = tail;
                    }
                }
                Release => self.0.release(),
            }
        }
        ready()
    }
}

const MAX_FRAME: usize = 3 * 1024 * 1024;

pub async fn frame() -> Result<Vec<u8>> {
    let jpeg = screenshot(Display::primary()?, MAX_FRAME).await?;
    ready()?;
    Ok(jpeg)
}

async fn screenshot(display: Display, limit: usize) -> Result<Vec<u8>> {
    // Dropping the job cancels queued capture work. An OS snapshot
    // already in flight can finish, but its pixels are discarded.
    let live = std::sync::Arc::new(());
    let pending = std::sync::Arc::downgrade(&live);
    tokio::task::spawn_blocking(move || {
        let (w, h) = display.size();
        let pixels = display.capture(pending)?;
        let rgb: Vec<_> = pixels
            .chunks_exact(4)
            .flat_map(|p| [p[2], p[1], p[0]])
            .collect();
        for quality in [82, 60] {
            let mut jpeg = Vec::new();
            JpegEncoder::new_with_quality(&mut jpeg, quality)
                .encode(&rgb, w, h, ExtendedColorType::Rgb8)
                .map_err(|e| e.to_string())?;
            if jpeg.len() <= limit {
                return Ok(jpeg);
            }
        }
        Err("Screenshot too large".into())
    })
    .await
    .map_err(|_| "Screenshot interrupted")?
}

async fn read(pipe: impl AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut pipe = pipe.take(32768);
    pipe.read_to_end(&mut bytes).await?;
    tokio::io::copy(&mut pipe.into_inner(), &mut tokio::io::sink()).await?;
    Ok(bytes)
}

async fn run(command: &str) -> std::io::Result<String> {
    let (group, mut child) = native::shell().map_err(std::io::Error::other)?;
    let mut input = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    input.write_all(STANDARD.encode(command).as_bytes()).await?;
    input.write_all(b"\n").await?;
    // Keep stdin open as a lifetime signal on macOS. PowerShell expects EOF.
    #[cfg(windows)]
    drop(input);
    let (status, mut bytes, errors) = tokio::try_join!(
        async {
            let status = child.wait().await;
            drop(group);
            status
        },
        read(stdout),
        read(stderr)
    )?;
    if !errors.is_empty() {
        bytes.push(b'\n');
        bytes.extend(errors);
    }
    let mut result = format!("{status}\n{}", String::from_utf8_lossy(&bytes));
    if result.len() > 32768 {
        result.truncate(result.floor_char_boundary(32740));
        result.push_str("\n[output truncated]");
    }
    Ok(result)
}
