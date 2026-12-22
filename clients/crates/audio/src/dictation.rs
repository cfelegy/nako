use nako_client_model::DictationModel;

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
#[cfg(not(target_arch = "wasm32"))]
const MAX_RECORDING_SECONDS: usize = 600;

pub fn format_elapsed(seconds: u32) -> String {
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

pub fn format_model_size(bytes: u64) -> String {
    if bytes >= 1_000_000_000 {
        format!("{:.1} GB", bytes as f64 / 1e9)
    } else if bytes >= 1_000_000 {
        format!("{} MB", (bytes as f64 / 1e6).round() as u64)
    } else {
        String::new()
    }
}

pub fn dictation_model_label(model: &DictationModel) -> String {
    if model.installed {
        return model.name.clone();
    }
    let size = format_model_size(model.download_bytes.max(0) as u64);
    if size.is_empty() {
        model.name.clone()
    } else {
        format!("{} ({size})", model.name)
    }
}

pub fn dictation_status_text(status: &str, progress: Option<f64>) -> Option<String> {
    match status {
        "downloading" => Some(match progress {
            Some(p) => format!("Downloading {}%", (p.clamp(0.0, 1.0) * 100.0).round() as u32),
            None => "Downloading…".to_owned(),
        }),
        "verifying" => Some("Verifying…".to_owned()),
        "loading" => Some("Loading…".to_owned()),
        _ => None,
    }
}

pub fn append_transcript(existing: &str, transcript: &str) -> String {
    if transcript.is_empty() {
        return existing.to_owned();
    }
    let mut out = String::with_capacity(existing.len() + transcript.len() + 1);
    out.push_str(existing);
    if !existing.is_empty() && !existing.ends_with(char::is_whitespace) {
        out.push(' ');
    }
    out.push_str(transcript);
    out
}

#[cfg_attr(
    all(not(test), not(any(target_os = "macos", target_os = "windows"))),
    allow(dead_code)
)]
pub fn downmix_to_mono(interleaved: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return interleaved.to_vec();
    }
    let frames = interleaved.len() / channels;
    let inv = 1.0 / channels as f32;
    let mut out = Vec::with_capacity(frames);
    for frame in interleaved.chunks_exact(channels) {
        let sum: f32 = frame.iter().copied().sum();
        out.push(sum * inv);
    }
    out
}

#[cfg_attr(
    all(not(test), not(any(target_os = "macos", target_os = "windows"))),
    allow(dead_code)
)]
pub fn resample_mono(samples: &[f32], src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if samples.is_empty() || src_rate == 0 || dst_rate == 0 {
        return Vec::new();
    }
    if src_rate == dst_rate {
        return samples.to_vec();
    }
    let out_len = ((samples.len() as f64 * dst_rate as f64) / src_rate as f64)
        .ceil()
        .max(1.0) as usize;
    let ratio = src_rate as f64 / dst_rate as f64;
    let last = samples.len() - 1;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = (pos.floor() as usize).min(last);
        let next = (idx + 1).min(last);
        let frac = (pos - idx as f64) as f32;
        let s = samples[idx] + (samples[next] - samples[idx]) * frac;
        out.push(s);
    }
    out
}

#[cfg_attr(
    all(
        not(test),
        not(target_arch = "wasm32"),
        not(any(target_os = "macos", target_os = "windows"))
    ),
    allow(dead_code)
)]
pub fn encode_wav_pcm16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(samples.len());
    for &sample in samples {
        let clamped = sample.clamp(-1.0, 1.0);
        let scaled = if clamped < 0.0 {
            (clamped * 32768.0).round() as i32
        } else {
            (clamped * 32767.0).round() as i32
        };
        pcm.push(scaled.clamp(i16::MIN as i32, i16::MAX as i32) as i16);
    }
    encode_wav_i16(&pcm, sample_rate)
}

pub fn encode_wav_i16(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let byte_rate = sample_rate * 2;
    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    buf.extend_from_slice(&1u16.to_le_bytes()); // Mono
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // Block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // Bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        buf.extend_from_slice(&sample.to_le_bytes());
    }
    buf
}

// Give softer speech more bar height without moving the -50 dBFS noise floor or -10 dBFS peak.
fn meter_level(mean_square: f64) -> f32 {
    let db = 10.0 * mean_square.log10();
    let level = ((db + 50.0) / 40.0).clamp(0.0, 1.0);
    level.sqrt() as f32
}

#[cfg_attr(
    not(any(target_arch = "wasm32", target_os = "macos", target_os = "windows")),
    allow(dead_code)
)]
pub fn rms_level_f32(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    meter_level(sum / samples.len() as f64)
}

#[cfg_attr(
    any(target_arch = "wasm32", target_os = "macos", target_os = "windows"),
    allow(dead_code)
)]
pub fn rms_level_i16(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples
        .iter()
        .map(|&s| {
            let norm = s as f64 / 32768.0;
            norm * norm
        })
        .sum();
    meter_level(sum / samples.len() as f64)
}

// ── Native macOS / Windows recorder (cpal) ───────────────────────────────────

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod platform {
    use super::{
        MAX_RECORDING_SECONDS, TARGET_SAMPLE_RATE, downmix_to_mono, encode_wav_pcm16,
        resample_mono, rms_level_f32,
    };
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, Sample, SampleFormat, SizedSample};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, mpsc as std_mpsc};
    use std::time::{Duration, Instant};
    use tokio::sync::oneshot;

    enum Ctrl {
        Finish(oneshot::Sender<Result<Vec<u8>, String>>),
        Cancel,
    }

    pub struct ActiveRecorder {
        ctrl: std_mpsc::Sender<Ctrl>,
    }

    impl ActiveRecorder {
        pub async fn start(
            on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
        ) -> Result<Self, String> {
            let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
            let (ctrl_tx, ctrl_rx) = std_mpsc::channel::<Ctrl>();

            std::thread::Builder::new()
                .name("nako-dictation-audio".into())
                .spawn(move || {
                    run_cpal_capture(ready_tx, ctrl_rx, on_tick);
                })
                .map_err(|e| format!("Could not start audio thread: {e}"))?;

            ready_rx
                .await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())??;

            Ok(Self { ctrl: ctrl_tx })
        }

        pub async fn finish(self) -> Result<Vec<u8>, String> {
            let (tx, rx) = oneshot::channel();
            self.ctrl
                .send(Ctrl::Finish(tx))
                .map_err(|_| "Recording already stopped".to_owned())?;
            rx.await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())?
        }

        pub fn cancel(self) {
            let _ = self.ctrl.send(Ctrl::Cancel);
        }
    }

    fn build_typed_stream<T>(
        device: &cpal::Device,
        config: cpal::StreamConfig,
        channels: usize,
        max_samples: usize,
        samples: Arc<Mutex<Vec<f32>>>,
        level_bits: Arc<AtomicU32>,
        stream_err: Arc<Mutex<Option<String>>>,
    ) -> Result<cpal::Stream, String>
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        device
            .build_input_stream(
                config,
                move |data: &[T], _| {
                    let floats: Vec<f32> = data.iter().map(|&s| f32::from_sample(s)).collect();
                    let mono = downmix_to_mono(&floats, channels);
                    let lvl = rms_level_f32(&mono);
                    level_bits.store(lvl.to_bits(), Ordering::Relaxed);
                    if let Ok(mut guard) = samples.lock() {
                        let remaining = max_samples.saturating_sub(guard.len());
                        if remaining > 0 {
                            let take = mono.len().min(remaining);
                            guard.extend_from_slice(&mono[..take]);
                        }
                    }
                },
                move |err| {
                    if let Ok(mut guard) = stream_err.lock()
                        && guard.is_none()
                    {
                        *guard = Some(format!("Microphone error: {err}"));
                    }
                },
                None,
            )
            .map_err(|e| friendly_cpal_error(&e.to_string()))
    }

    fn friendly_cpal_error(raw: &str) -> String {
        let low = raw.to_ascii_lowercase();
        if low.contains("permission") || low.contains("denied") || low.contains("unauthorized") {
            "Microphone permission was denied".to_owned()
        } else if low.contains("not found") || low.contains("no device") {
            "No microphone found".to_owned()
        } else if low.contains("in use") || low.contains("busy") {
            "Microphone is already in use".to_owned()
        } else {
            format!("Could not open microphone: {raw}")
        }
    }

    fn run_cpal_capture(
        ready_tx: oneshot::Sender<Result<(), String>>,
        ctrl_rx: std_mpsc::Receiver<Ctrl>,
        on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
    ) {
        let host = cpal::default_host();
        let Some(device) = host.default_input_device() else {
            let _ = ready_tx.send(Err("No microphone found".to_owned()));
            return;
        };
        let supported = match device.default_input_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                let _ = ready_tx.send(Err(friendly_cpal_error(&err.to_string())));
                return;
            }
        };

        let sample_rate = supported.sample_rate();
        let channels = supported.channels().max(1) as usize;
        let sample_format = supported.sample_format();
        let config: cpal::StreamConfig = supported.into();
        let max_samples = sample_rate as usize * MAX_RECORDING_SECONDS;

        let samples = Arc::new(Mutex::new(Vec::<f32>::with_capacity(
            sample_rate as usize * 10,
        )));
        let level_bits = Arc::new(AtomicU32::new(0));
        let stream_err = Arc::new(Mutex::new(None::<String>));

        let stream_res = match sample_format {
            SampleFormat::F32 => build_typed_stream::<f32>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::I16 => build_typed_stream::<i16>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::I32 => build_typed_stream::<i32>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::U16 => build_typed_stream::<u16>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::I8 => build_typed_stream::<i8>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::U8 => build_typed_stream::<u8>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            SampleFormat::F64 => build_typed_stream::<f64>(
                &device,
                config,
                channels,
                max_samples,
                samples.clone(),
                level_bits.clone(),
                stream_err.clone(),
            ),
            other => Err(format!("Unsupported microphone format: {other}")),
        };

        let stream = match stream_res {
            Ok(s) => s,
            Err(msg) => {
                let _ = ready_tx.send(Err(msg));
                return;
            }
        };

        if let Err(err) = stream.play() {
            let _ = ready_tx.send(Err(friendly_cpal_error(&err.to_string())));
            return;
        }

        let _ = ready_tx.send(Ok(()));
        let started = Instant::now();

        loop {
            match ctrl_rx.recv_timeout(Duration::from_millis(80)) {
                Ok(Ctrl::Finish(reply)) => {
                    drop(stream);
                    let recorded = samples
                        .lock()
                        .map(|mut g| std::mem::take(&mut *g))
                        .unwrap_or_default();
                    if recorded.is_empty() {
                        let msg = stream_err
                            .lock()
                            .ok()
                            .and_then(|g| g.clone())
                            .unwrap_or_else(|| "No audio recorded".to_owned());
                        let _ = reply.send(Err(msg));
                    } else {
                        let resampled = resample_mono(&recorded, sample_rate, TARGET_SAMPLE_RATE);
                        let wav = encode_wav_pcm16(&resampled, TARGET_SAMPLE_RATE);
                        let _ = reply.send(Ok(wav));
                    }
                    return;
                }
                Ok(Ctrl::Cancel) | Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    drop(stream);
                    return;
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {
                    let elapsed = started.elapsed().as_secs() as u32;
                    let level = f32::from_bits(level_bits.load(Ordering::Relaxed));
                    on_tick(elapsed, level);
                }
            }
        }
    }
}

// ── Native Android recorder (NakoActivity AudioRecord bridge) ────────────────

#[cfg(not(target_arch = "wasm32"))]
#[cfg_attr(not(any(target_os = "android", test)), allow(dead_code))]
pub mod android_bridge {
    use super::{MAX_RECORDING_SECONDS, TARGET_SAMPLE_RATE, encode_wav_i16, rms_level_i16};
    use std::io::{Read, Write};
    use std::net::{Shutdown, SocketAddr, TcpStream};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::{Arc, Mutex, mpsc as std_mpsc};
    use std::time::{Duration, Instant};
    use tokio::sync::oneshot;

    const MAX_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * MAX_RECORDING_SECONDS;

    enum Ctrl {
        Finish(oneshot::Sender<Result<Vec<u8>, String>>),
        Cancel,
    }

    pub struct AndroidBridgeRecorder {
        ctrl: std_mpsc::Sender<Ctrl>,
    }

    impl AndroidBridgeRecorder {
        pub async fn start(
            addr: SocketAddr,
            token: String,
            on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
        ) -> Result<Self, String> {
            let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
            let (ctrl_tx, ctrl_rx) = std_mpsc::channel::<Ctrl>();

            std::thread::Builder::new()
                .name("nako-dictation-audio".into())
                .spawn(move || {
                    run_android_capture(addr, &token, ready_tx, ctrl_rx, on_tick);
                })
                .map_err(|e| format!("Could not start audio thread: {e}"))?;

            ready_rx
                .await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())??;

            Ok(Self { ctrl: ctrl_tx })
        }

        pub async fn finish(self) -> Result<Vec<u8>, String> {
            let (tx, rx) = oneshot::channel();
            self.ctrl
                .send(Ctrl::Finish(tx))
                .map_err(|_| "Recording already stopped".to_owned())?;
            rx.await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())?
        }

        pub fn cancel(self) {
            let _ = self.ctrl.send(Ctrl::Cancel);
        }
    }

    fn read_line_bounded(stream: &mut TcpStream, max_bytes: usize) -> std::io::Result<Option<String>> {
        let mut buf = Vec::with_capacity(64);
        let mut byte = [0u8; 1];
        while buf.len() < max_bytes {
            match stream.read(&mut byte) {
                Ok(0) => {
                    if buf.is_empty() {
                        return Ok(None);
                    }
                    break;
                }
                Ok(_) => {
                    if byte[0] == b'\n' {
                        if buf.last() == Some(&b'\r') {
                            buf.pop();
                        }
                        return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
                    }
                    buf.push(byte[0]);
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            }
        }
        if buf.is_empty() {
            Ok(None)
        } else {
            Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
        }
    }

    fn run_android_capture(
        addr: SocketAddr,
        token: &str,
        ready_tx: oneshot::Sender<Result<(), String>>,
        ctrl_rx: std_mpsc::Receiver<Ctrl>,
        on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
    ) {
        let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
            Ok(s) => s,
            Err(err) => {
                let _ = ready_tx.send(Err(format!("Could not reach microphone bridge: {err}")));
                return;
            }
        };
        let _ = stream.set_nodelay(true);

        if let Err(err) = stream
            .write_all(format!("{token}\n").as_bytes())
            .and_then(|()| stream.flush())
        {
            let _ = ready_tx.send(Err(format!("Microphone bridge handshake failed: {err}")));
            return;
        }

        let status = match read_line_bounded(&mut stream, 512) {
            Ok(Some(line)) => line,
            Ok(None) => {
                let _ = ready_tx.send(Err("Microphone bridge closed unexpectedly".to_owned()));
                return;
            }
            Err(err) => {
                let _ = ready_tx.send(Err(format!("Microphone bridge error: {err}")));
                return;
            }
        };

        if status != "OK" {
            let msg = status
                .strip_prefix("ERR ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Could not open microphone")
                .to_owned();
            let _ = ready_tx.send(Err(msg));
            return;
        }

        let mut write_stream = match stream.try_clone() {
            Ok(s) => s,
            Err(err) => {
                let _ = ready_tx.send(Err(format!("Could not clone microphone stream: {err}")));
                return;
            }
        };

        let _ = ready_tx.send(Ok(()));

        let samples = Arc::new(Mutex::new(Vec::<i16>::with_capacity(
            TARGET_SAMPLE_RATE as usize * 10,
        )));
        let cancelled = Arc::new(AtomicBool::new(false));
        let level_bits = Arc::new(AtomicU32::new(0));
        let started = Instant::now();

        let reader_samples = samples.clone();
        let reader_cancelled = cancelled.clone();
        let reader_level = level_bits.clone();
        let reader_tick = on_tick.clone();
        let reader = std::thread::spawn(move || {
            let mut buf = [0u8; 3200];
            let mut leftover: Option<u8> = None;
            let mut chunk_samples = Vec::with_capacity(1600);
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if reader_cancelled.load(Ordering::Relaxed) {
                            break;
                        }
                        chunk_samples.clear();
                        let mut i = 0;
                        if let Some(prev) = leftover.take() {
                            chunk_samples.push(i16::from_le_bytes([prev, buf[0]]));
                            i = 1;
                        }
                        while i + 1 < n {
                            chunk_samples.push(i16::from_le_bytes([buf[i], buf[i + 1]]));
                            i += 2;
                        }
                        if i < n {
                            leftover = Some(buf[i]);
                        }
                        if !chunk_samples.is_empty() {
                            let level = rms_level_i16(&chunk_samples);
                            reader_level.store(level.to_bits(), Ordering::Relaxed);
                            if let Ok(mut guard) = reader_samples.lock() {
                                let remaining = MAX_SAMPLES.saturating_sub(guard.len());
                                if remaining > 0 {
                                    let take = chunk_samples.len().min(remaining);
                                    guard.extend_from_slice(&chunk_samples[..take]);
                                }
                            }
                            reader_tick(started.elapsed().as_secs() as u32, level);
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

        loop {
            match ctrl_rx.recv_timeout(Duration::from_millis(200)) {
                Ok(Ctrl::Finish(reply)) => {
                    let _ = write_stream.write_all(b"STOP\n");
                    let _ = write_stream.flush();
                    let _ = write_stream.shutdown(Shutdown::Write);
                    let _ = reader.join();
                    let recorded = samples
                        .lock()
                        .map(|mut g| std::mem::take(&mut *g))
                        .unwrap_or_default();
                    if recorded.is_empty() {
                        let _ = reply.send(Err("No audio recorded".to_owned()));
                    } else {
                        let _ = reply.send(Ok(encode_wav_i16(&recorded, TARGET_SAMPLE_RATE)));
                    }
                    return;
                }
                Ok(Ctrl::Cancel) | Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    cancelled.store(true, Ordering::Relaxed);
                    let _ = write_stream.shutdown(Shutdown::Both);
                    let _ = reader.join();
                    return;
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {
                    let level = f32::from_bits(level_bits.load(Ordering::Relaxed));
                    on_tick(started.elapsed().as_secs() as u32, level);
                }
            }
        }
    }
}

#[cfg(target_os = "android")]
mod platform {
    use super::android_bridge::AndroidBridgeRecorder;
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
    use std::sync::Arc;

    pub struct ActiveRecorder(AndroidBridgeRecorder);

    impl ActiveRecorder {
        pub async fn start(
            on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
        ) -> Result<Self, String> {
            let port: u16 = std::env::var("NAKO_ANDROID_AUDIO_PORT")
                .ok()
                .and_then(|raw| raw.trim().parse().ok())
                .filter(|&p| p > 0)
                .ok_or_else(|| "Android microphone bridge is not available".to_owned())?;
            let token = std::env::var("NAKO_ANDROID_AUDIO_TOKEN")
                .ok()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Android microphone bridge is not available".to_owned())?;
            let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
            AndroidBridgeRecorder::start(addr, token, on_tick)
                .await
                .map(Self)
        }

        pub async fn finish(self) -> Result<Vec<u8>, String> {
            self.0.finish().await
        }

        pub fn cancel(self) {
            self.0.cancel();
        }
    }
}

// ── Native Linux recorder (pw-record / parecord / arecord) ───────────────────

#[cfg(all(
    not(target_arch = "wasm32"),
    not(any(target_os = "macos", target_os = "windows", target_os = "android"))
))]
mod platform {
    use super::{
        MAX_RECORDING_SECONDS, TARGET_SAMPLE_RATE, encode_wav_i16, rms_level_i16,
    };
    use std::io::Read;
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, mpsc as std_mpsc};
    use std::time::{Duration, Instant};
    use tokio::sync::oneshot;

    const MAX_SAMPLES: usize = TARGET_SAMPLE_RATE as usize * MAX_RECORDING_SECONDS;

    const CANDIDATES: &[(&str, &[&str])] = &[
        (
            "pw-record",
            &[
                "--raw",
                "--rate",
                "16000",
                "--channels",
                "1",
                "--format",
                "s16",
                "-",
            ],
        ),
        (
            "parecord",
            &["--raw", "--rate=16000", "--channels=1", "--format=s16le"],
        ),
        (
            "arecord",
            &["-q", "-t", "raw", "-f", "S16_LE", "-r", "16000", "-c", "1"],
        ),
    ];

    enum Ctrl {
        Finish(oneshot::Sender<Result<Vec<u8>, String>>),
        Cancel,
    }

    pub struct ActiveRecorder {
        ctrl: std_mpsc::Sender<Ctrl>,
    }

    impl ActiveRecorder {
        pub async fn start(
            on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
        ) -> Result<Self, String> {
            let (ready_tx, ready_rx) = oneshot::channel::<Result<(), String>>();
            let (ctrl_tx, ctrl_rx) = std_mpsc::channel::<Ctrl>();

            std::thread::Builder::new()
                .name("nako-dictation-audio".into())
                .spawn(move || {
                    run_linux_capture(ready_tx, ctrl_rx, on_tick);
                })
                .map_err(|e| format!("Could not start audio thread: {e}"))?;

            ready_rx
                .await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())??;

            Ok(Self { ctrl: ctrl_tx })
        }

        pub async fn finish(self) -> Result<Vec<u8>, String> {
            let (tx, rx) = oneshot::channel();
            self.ctrl
                .send(Ctrl::Finish(tx))
                .map_err(|_| "Recording already stopped".to_owned())?;
            rx.await
                .map_err(|_| "Audio capture stopped unexpectedly".to_owned())?
        }

        pub fn cancel(self) {
            let _ = self.ctrl.send(Ctrl::Cancel);
        }
    }

    fn spawn_recorder() -> Result<Child, String> {
        let mut last_err = None;
        let mut found_any = false;
        for &(bin, args) in CANDIDATES {
            let spawned = Command::new(bin)
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn();
            let mut child = match spawned {
                Ok(c) => {
                    found_any = true;
                    c
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) => {
                    last_err = Some(format!("{bin}: {err}"));
                    continue;
                }
            };

            // Give the capture daemon a brief moment to fail immediately if no server/device is active.
            std::thread::sleep(Duration::from_millis(80));
            match child.try_wait() {
                Ok(None) => return Ok(child),
                Ok(Some(status)) => {
                    let mut stderr = String::new();
                    if let Some(mut err_pipe) = child.stderr.take() {
                        let _ = err_pipe.read_to_string(&mut stderr);
                    }
                    let detail = stderr.trim();
                    last_err = Some(if detail.is_empty() {
                        format!("{bin} exited with {status}")
                    } else {
                        detail.to_owned()
                    });
                }
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    last_err = Some(format!("{bin}: {err}"));
                }
            }
        }

        if !found_any {
            Err("Install pw-record, parecord, or arecord to record audio on Linux".to_owned())
        } else {
            Err(last_err.unwrap_or_else(|| "No microphone found".to_owned()))
        }
    }

    fn run_linux_capture(
        ready_tx: oneshot::Sender<Result<(), String>>,
        ctrl_rx: std_mpsc::Receiver<Ctrl>,
        on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
    ) {
        let mut child = match spawn_recorder() {
            Ok(c) => c,
            Err(msg) => {
                let _ = ready_tx.send(Err(msg));
                return;
            }
        };

        let Some(mut stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            let _ = ready_tx.send(Err("Could not read microphone stream".to_owned()));
            return;
        };

        let _ = ready_tx.send(Ok(()));

        let samples = Arc::new(Mutex::new(Vec::<i16>::with_capacity(
            TARGET_SAMPLE_RATE as usize * 10,
        )));
        let cancelled = Arc::new(AtomicBool::new(false));
        let started = Instant::now();

        let reader_samples = samples.clone();
        let reader_cancelled = cancelled.clone();
        let reader_tick = on_tick.clone();
        let reader = std::thread::spawn(move || {
            let mut buf = [0u8; 3200];
            let mut leftover: Option<u8> = None;
            let mut chunk_samples = Vec::with_capacity(1600);
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if reader_cancelled.load(Ordering::Relaxed) {
                            break;
                        }
                        chunk_samples.clear();
                        let mut i = 0;
                        if let Some(prev) = leftover.take() {
                            chunk_samples.push(i16::from_le_bytes([prev, buf[0]]));
                            i = 1;
                        }
                        while i + 1 < n {
                            chunk_samples.push(i16::from_le_bytes([buf[i], buf[i + 1]]));
                            i += 2;
                        }
                        if i < n {
                            leftover = Some(buf[i]);
                        }
                        if !chunk_samples.is_empty() {
                            let level = rms_level_i16(&chunk_samples);
                            if let Ok(mut guard) = reader_samples.lock() {
                                let remaining = MAX_SAMPLES.saturating_sub(guard.len());
                                if remaining > 0 {
                                    let take = chunk_samples.len().min(remaining);
                                    guard.extend_from_slice(&chunk_samples[..take]);
                                }
                            }
                            reader_tick(started.elapsed().as_secs() as u32, level);
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

        loop {
            match ctrl_rx.recv_timeout(Duration::from_millis(200)) {
                Ok(Ctrl::Finish(reply)) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    let recorded = samples
                        .lock()
                        .map(|mut g| std::mem::take(&mut *g))
                        .unwrap_or_default();
                    if recorded.is_empty() {
                        let mut stderr = String::new();
                        if let Some(mut err_pipe) = child.stderr.take() {
                            let _ = err_pipe.read_to_string(&mut stderr);
                        }
                        let detail = stderr.trim();
                        let msg = if detail.is_empty() {
                            "No audio recorded".to_owned()
                        } else {
                            detail.to_owned()
                        };
                        let _ = reply.send(Err(msg));
                    } else {
                        let _ = reply.send(Ok(encode_wav_i16(&recorded, TARGET_SAMPLE_RATE)));
                    }
                    return;
                }
                Ok(Ctrl::Cancel) | Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    cancelled.store(true, Ordering::Relaxed);
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return;
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {
                    on_tick(started.elapsed().as_secs() as u32, 0.0);
                }
            }
        }
    }
}

// ── WebAssembly browser recorder (MediaRecorder + OfflineAudioContext) ───────

#[cfg(target_arch = "wasm32")]
mod platform {
    use super::{TARGET_SAMPLE_RATE, encode_wav_pcm16, rms_level_f32};
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::sync::Arc;
    use tokio::sync::oneshot;
    use wasm_bindgen::JsCast;
    use wasm_bindgen::JsValue;
    use wasm_bindgen::closure::Closure;
    use wasm_bindgen_futures::JsFuture;
    use web_sys::{
        AnalyserNode, AudioBuffer, AudioContext, Blob, BlobEvent, BlobPropertyBag, DomException,
        MediaRecorder, MediaRecorderOptions, MediaStream, MediaStreamConstraints, MediaStreamTrack,
        OfflineAudioContext,
    };

    const MIME_TYPES: &[&str] = &["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];

    pub struct ActiveRecorder {
        stream: MediaStream,
        recorder: MediaRecorder,
        mime_type: String,
        chunks: Rc<RefCell<Vec<Blob>>>,
        _on_data: Closure<dyn FnMut(BlobEvent)>,
        meter_ctx: Option<AudioContext>,
        interval_id: Option<i32>,
        _on_tick: Option<Closure<dyn FnMut()>>,
        closed: bool,
    }

    fn js_error_message(err: JsValue) -> String {
        if let Ok(dom) = err.clone().dyn_into::<DomException>() {
            match dom.name().as_str() {
                "NotAllowedError" | "PermissionDeniedError" => {
                    return "Microphone permission was denied".to_owned();
                }
                "NotFoundError" | "DevicesNotFoundError" => {
                    return "No microphone found".to_owned();
                }
                "NotReadableError" => return "Microphone is already in use".to_owned(),
                _ => return dom.message(),
            }
        }
        if let Ok(js_err) = err.clone().dyn_into::<js_sys::Error>() {
            return js_err.message().into();
        }
        err.as_string()
            .unwrap_or_else(|| "Microphone recording failed".to_owned())
    }

    impl ActiveRecorder {
        pub async fn start(
            on_tick: Arc<dyn Fn(u32, f32) + Send + Sync>,
        ) -> Result<Self, String> {
            let window = web_sys::window().ok_or("No browser window available")?;
            let media_devices = window
                .navigator()
                .media_devices()
                .map_err(|_| "Microphone recording is not supported in this browser".to_owned())?;

            let audio_opts = js_sys::Object::new();
            let _ = js_sys::Reflect::set(&audio_opts, &"echoCancellation".into(), &JsValue::TRUE);
            let _ = js_sys::Reflect::set(&audio_opts, &"noiseSuppression".into(), &JsValue::TRUE);
            let _ = js_sys::Reflect::set(&audio_opts, &"autoGainControl".into(), &JsValue::TRUE);

            let constraints = MediaStreamConstraints::new();
            constraints.set_audio(&audio_opts.into());

            let promise = media_devices
                .get_user_media_with_constraints(&constraints)
                .map_err(js_error_message)?;
            let stream_val = JsFuture::from(promise).await.map_err(js_error_message)?;
            let stream: MediaStream = stream_val
                .dyn_into()
                .map_err(|_| "Could not open microphone stream".to_owned())?;

            let picked_mime = MIME_TYPES
                .iter()
                .copied()
                .find(|mime| MediaRecorder::is_type_supported(mime));

            let recorder = if let Some(mime) = picked_mime {
                let opts = MediaRecorderOptions::new();
                opts.set_mime_type(mime);
                MediaRecorder::new_with_media_stream_and_media_recorder_options(&stream, &opts)
            } else {
                MediaRecorder::new_with_media_stream(&stream)
            }
            .map_err(|e| {
                stop_tracks(&stream);
                js_error_message(e)
            })?;

            let mime_type = {
                let actual = recorder.mime_type();
                if !actual.is_empty() {
                    actual
                } else {
                    picked_mime.unwrap_or("audio/webm").to_owned()
                }
            };

            let chunks = Rc::new(RefCell::new(Vec::<Blob>::new()));
            let chunks_cb = chunks.clone();
            let on_data = Closure::wrap(Box::new(move |ev: BlobEvent| {
                if let Some(blob) = ev.data()
                    && blob.size() > 0.0
                {
                    chunks_cb.borrow_mut().push(blob);
                }
            }) as Box<dyn FnMut(BlobEvent)>);
            recorder.set_ondataavailable(Some(on_data.as_ref().unchecked_ref()));

            // Optional RMS audio meter + elapsed ticker.
            let mut meter_ctx: Option<AudioContext> = None;
            let mut analyser_opt: Option<AnalyserNode> = None;
            if let Ok(ctx) = AudioContext::new() {
                if let (Ok(source), Ok(analyser)) =
                    (ctx.create_media_stream_source(&stream), ctx.create_analyser())
                {
                    analyser.set_fft_size(256);
                    if source.connect_with_audio_node(&analyser).is_ok() {
                        meter_ctx = Some(ctx);
                        analyser_opt = Some(analyser);
                    } else {
                        let _ = ctx.close();
                    }
                } else {
                    let _ = ctx.close();
                }
            }

            let started_ms = js_sys::Date::now();
            let mut sample_buf = [0.0; 256];
            let tick_cb = Closure::wrap(Box::new(move || {
                let elapsed = ((js_sys::Date::now() - started_ms).max(0.0) / 1000.0) as u32;
                let level = if let Some(ref analyser) = analyser_opt {
                    analyser.get_float_time_domain_data(&mut sample_buf);
                    rms_level_f32(&sample_buf)
                } else {
                    0.0
                };
                on_tick(elapsed, level);
            }) as Box<dyn FnMut()>);

            let interval_id = window
                .set_interval_with_callback_and_timeout_and_arguments_0(
                    tick_cb.as_ref().unchecked_ref(),
                    100,
                )
                .ok();

            if let Err(err) = recorder.start_with_time_slice(250) {
                if let Some(id) = interval_id {
                    window.clear_interval_with_handle(id);
                }
                if let Some(ctx) = meter_ctx {
                    let _ = ctx.close();
                }
                stop_tracks(&stream);
                return Err(js_error_message(err));
            }

            Ok(Self {
                stream,
                recorder,
                mime_type,
                chunks,
                _on_data: on_data,
                meter_ctx,
                interval_id,
                _on_tick: Some(tick_cb),
                closed: false,
            })
        }

        fn cleanup(&mut self) {
            if self.closed {
                return;
            }
            self.closed = true;
            if let Some(id) = self.interval_id.take()
                && let Some(window) = web_sys::window()
            {
                window.clear_interval_with_handle(id);
            }
            self._on_tick = None;
            stop_tracks(&self.stream);
            if let Some(ctx) = self.meter_ctx.take() {
                let _ = ctx.close();
            }
        }

        pub fn cancel(mut self) {
            if self.recorder.state() != web_sys::RecordingState::Inactive {
                let _ = self.recorder.stop();
            }
            self.recorder.set_ondataavailable(None);
            self.recorder.set_onstop(None);
            self.recorder.set_onerror(None);
            self.cleanup();
        }

        pub async fn finish(mut self) -> Result<Vec<u8>, String> {
            if self.recorder.state() != web_sys::RecordingState::Inactive {
                let (tx, rx) = oneshot::channel::<Result<(), String>>();
                let tx = Rc::new(RefCell::new(Some(tx)));
                let tx_stop = tx.clone();
                let on_stop = Closure::once(move || {
                    if let Some(sender) = tx_stop.borrow_mut().take() {
                        let _ = sender.send(Ok(()));
                    }
                });
                let tx_err = tx.clone();
                let on_err = Closure::once(move || {
                    if let Some(sender) = tx_err.borrow_mut().take() {
                        let _ = sender.send(Err("Recording failed".to_owned()));
                    }
                });
                self.recorder
                    .set_onstop(Some(on_stop.as_ref().unchecked_ref()));
                self.recorder
                    .set_onerror(Some(on_err.as_ref().unchecked_ref()));
                if let Err(err) = self.recorder.stop() {
                    self.cleanup();
                    return Err(js_error_message(err));
                }
                let wait_res = rx
                    .await
                    .map_err(|_| "Recording stopped unexpectedly".to_owned())?;
                self.recorder.set_onstop(None);
                self.recorder.set_onerror(None);
                drop((on_stop, on_err));
                if let Err(msg) = wait_res {
                    self.cleanup();
                    return Err(msg);
                }
            }

            self.recorder.set_ondataavailable(None);
            self.cleanup();

            let parts = js_sys::Array::new();
            for blob in self.chunks.borrow().iter() {
                parts.push(blob);
            }
            let bag = BlobPropertyBag::new();
            bag.set_type(&self.mime_type);
            let blob = Blob::new_with_blob_sequence_and_options(&parts, &bag)
                .map_err(js_error_message)?;

            blob_to_wav_16k(&blob).await
        }
    }

    fn stop_tracks(stream: &MediaStream) {
        let tracks = stream.get_tracks();
        for i in 0..tracks.length() {
            if let Ok(track) = tracks.get(i).dyn_into::<MediaStreamTrack>() {
                track.stop();
            }
        }
    }

    async fn blob_to_wav_16k(blob: &Blob) -> Result<Vec<u8>, String> {
        let ab_val = JsFuture::from(blob.array_buffer())
            .await
            .map_err(js_error_message)?;
        let ab: js_sys::ArrayBuffer = ab_val
            .dyn_into()
            .map_err(|_| "Could not read recorded audio".to_owned())?;
        if ab.byte_length() == 0 {
            return Err("No audio recorded".to_owned());
        }

        let audio_ctx = AudioContext::new().map_err(js_error_message)?;
        let decoded_res = match audio_ctx.decode_audio_data(&ab) {
            Ok(promise) => JsFuture::from(promise).await.map_err(js_error_message),
            Err(err) => Err(js_error_message(err)),
        };
        let _ = audio_ctx.close();
        let decoded: AudioBuffer = decoded_res?
            .dyn_into()
            .map_err(|_| "Could not decode recorded audio".to_owned())?;

        let target_len = ((decoded.duration() * TARGET_SAMPLE_RATE as f64).ceil() as u32).max(1);
        let offline = OfflineAudioContext::new_with_number_of_channels_and_length_and_sample_rate(
            1,
            target_len,
            TARGET_SAMPLE_RATE as f32,
        )
        .map_err(js_error_message)?;

        let source = offline
            .create_buffer_source()
            .map_err(js_error_message)?;
        source.set_buffer(Some(&decoded));
        source
            .connect_with_audio_node(&offline.destination())
            .map_err(js_error_message)?;
        source.start().map_err(js_error_message)?;

        let render_promise = offline.start_rendering().map_err(js_error_message)?;
        let rendered_val = JsFuture::from(render_promise)
            .await
            .map_err(js_error_message)?;
        let rendered: AudioBuffer = rendered_val
            .dyn_into()
            .map_err(|_| "Could not resample recorded audio".to_owned())?;
        let samples = rendered.get_channel_data(0).map_err(js_error_message)?;
        Ok(encode_wav_pcm16(&samples, TARGET_SAMPLE_RATE))
    }
}

pub use platform::ActiveRecorder;
