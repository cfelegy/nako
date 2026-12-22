use nako_client_api as api;
use nako_client_backend_types::SessionCreds;
use nako_client_contracts::DesktopStream;
use futures_util::StreamExt;
use rune::Pixels;
use rust_h264::decoder::{ChromaFormat, Decoder, Frame};
use rust_h264::nal::parse_annex_b;

const LOST: &str = "Desktop video disconnected";
const INVALID: &str = "Could not decode desktop video";

pub async fn play(
    creds: &SessionCreds,
    name: &str,
    machine: Option<&str>,
    ticket: String,
    resized: impl Fn(Pixels),
) -> Result<(), String> {
    let stream = DesktopStream { ticket };
    let call = match machine {
        Some(id) => api::machine_video(id, stream),
        None => api::desktop_video(name, stream),
    };
    let request = call.request(&creds.http, &creds.origin)?;
    // Normal calls time out after 30 seconds. The viewer owns this request
    // until it closes, including when a stationary desktop sends no updates.
    #[cfg(not(target_arch = "wasm32"))]
    let request = request.timeout(std::time::Duration::from_hours(24));
    let response = request
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| LOST)?;
    let mut stream = response.bytes_stream();
    let mut input = Vec::new();
    let pixels = Pixels::new();
    let mut rgba = Vec::new();
    let mut decoder = machine.is_none().then(Decoder::new);
    let limit = if machine.is_some() { 3 } else { 4 } * 1024 * 1024;
    while let Some(chunk) = stream.next().await {
        input.extend_from_slice(&chunk.map_err(|_| LOST)?);
        let mut bytes = input.as_slice();
        let mut latest = None;
        let mut jpeg = None;
        // HTTP chunks can split or combine any number of length-prefixed
        // access units. Decode every reference but paint only the latest.
        while bytes.len() >= 4 {
            let size = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
            if !(1..=limit).contains(&size) {
                return Err(INVALID.into());
            }
            if bytes.len() < size + 4 {
                break;
            }
            let frame = &bytes[4..4 + size];
            if let Some(decoder) = &mut decoder {
                for nal in parse_annex_b(frame) {
                    decoder.decode_nal(&nal).map_err(|_| INVALID)?;
                }
                latest = Some(decoder.flush().ok_or(INVALID)?);
            } else {
                // Every local JPEG stands alone. Skip decoding superseded frames.
                jpeg = Some(frame);
            }
            bytes = &bytes[4 + size..];
        }
        let consumed = input.len() - bytes.len();
        let (width, height) = if let Some(frame) = latest {
            convert(&frame, &mut rgba)?;
            (frame.width, frame.height)
        } else if let Some(bytes) = jpeg {
            let mut reader = image::ImageReader::with_format(
                std::io::Cursor::new(bytes),
                image::ImageFormat::Jpeg,
            );
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(1600);
            limits.max_image_height = Some(1600);
            reader.limits(limits);
            let frame = reader.decode().map_err(|_| INVALID)?.into_rgba8();
            let size = frame.dimensions();
            rgba = frame.into_raw();
            size
        } else {
            continue;
        };
        input.drain(..consumed);
        let changed = pixels.size() != (width, height);
        rgba = pixels.replace(width, height, rgba);
        if changed {
            resized(pixels.clone());
        }
    }
    Err(LOST.into())
}

// Waymote encodes 8-bit, limited-range 4:2:0. Rune's streaming surface takes RGBA.
fn convert(frame: &Frame, rgba: &mut Vec<u8>) -> Result<(), String> {
    if frame.bit_depth != 8
        || frame.chroma_format != ChromaFormat::Yuv420
        || frame.width == 0
        || frame.height == 0
        || frame.width > 4096
        || frame.height > 4096
    {
        return Err(INVALID.into());
    }
    let width = frame.width as usize;
    let chroma = frame.chroma_width() as usize;
    rgba.resize(width * frame.height as usize * 4, 0);
    for (row, line) in rgba.chunks_exact_mut(width * 4).enumerate() {
        for (x, pixel) in line.chunks_exact_mut(4).enumerate() {
            let i = row / 2 * chroma + x / 2;
            let u = i32::from(frame.u[i]) - 128;
            let v = i32::from(frame.v[i]) - 128;
            let y = 298 * (i32::from(frame.y[row * width + x]) - 16) + 128;
            let channel = |delta: i32| ((y + delta) >> 8).clamp(0, 255) as u8;
            pixel.copy_from_slice(&[
                channel(409 * v),
                channel(-100 * u - 208 * v),
                channel(516 * u),
                255,
            ]);
        }
    }
    Ok(())
}
