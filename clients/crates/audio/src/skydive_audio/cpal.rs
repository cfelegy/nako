use crate::dictation::{downmix_to_mono, resample_mono};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, Sample, SampleFormat, SizedSample, Stream, StreamInstant};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, Weak, mpsc};

const RATE: u32 = 48_000;

pub(super) struct Device {
    _lifetime: Arc<mpsc::Sender<bool>>,
    events: mpsc::Receiver<Result<Audio, String>>,
    audio: Option<Audio>,
    muted: bool,
}

struct Audio {
    clock: Weak<Stream>,
    mic: Arc<Mutex<Capture>>,
    speaker: Arc<Mutex<VecDeque<f32>>>,
    input: cpal::StreamConfig,
    output_rate: u32,
}

struct Capture {
    since: StreamInstant,
    samples: VecDeque<f32>,
}

fn capacity(rate: u32) -> usize {
    rate as usize * 350 / 1000
}

fn append<T: Sample>(queue: &mut VecDeque<f32>, samples: &[T], limit: usize)
where
    f32: FromSample<T>,
{
    let samples = &samples[samples.len().saturating_sub(limit)..];
    queue.drain(..(queue.len() + samples.len()).saturating_sub(limit));
    queue.extend(samples.iter().copied().map(f32::from_sample));
}

impl Device {
    pub(super) fn open() -> Result<Self, String> {
        let (tx, lifetime) = mpsc::channel();
        let tx = Arc::new(tx);
        let (notify, events) = mpsc::sync_channel(2);
        std::thread::Builder::new()
            .name("skydive-audio".into())
            .spawn(move || {
                if let Err(err) = run(lifetime, &notify) {
                    let _ = notify.try_send(Err(err));
                }
            })
            .map_err(|e| format!("Could not start audio: {e}"))?;

        // Dropping Device disconnects the worker even while the OS prompt is open.
        #[cfg(target_os = "macos")]
        {
            use rune::privacy::{self, Permission};
            let pending = Arc::downgrade(&tx);
            privacy::request(Permission::Microphone, move |status| {
                if let Some(tx) = pending.upgrade() {
                    let _ = tx.send(status.is_granted());
                }
            });
        }
        #[cfg(not(target_os = "macos"))]
        let _ = tx.send(true);
        Ok(Self {
            _lifetime: tx,
            events,
            audio: None,
            muted: false,
        })
    }

    pub(super) fn exchange(&mut self, playback: &[i16], muted: bool) -> Result<Vec<i16>, String> {
        loop {
            match self.events.try_recv() {
                Ok(result) => self.audio = Some(result?),
                Err(mpsc::TryRecvError::Disconnected) => return Err("Audio stopped.".into()),
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        // Keep the mute barrier through startup and any tick that misses the lock.
        self.muted |= muted;
        let Some(audio) = &self.audio else {
            return Ok(Vec::new());
        };
        if !playback.is_empty() {
            let playback = &playback[playback.len().saturating_sub(capacity(RATE))..];
            let floats: Vec<_> = playback.iter().copied().map(f32::from_sample).collect();
            let samples = resample_mono(&floats, RATE, audio.output_rate);
            if let Ok(mut speaker) = audio.speaker.try_lock() {
                append(&mut speaker, &samples, capacity(audio.output_rate));
            }
        }
        let Ok(mut mic) = audio.mic.try_lock() else {
            return Ok(Vec::new());
        };
        if self.muted && !muted {
            // A callback arriving after unmute may still carry audio captured before it.
            mic.since = audio.clock.upgrade().ok_or("Microphone stopped.")?.now();
            mic.samples.clear();
            self.muted = false;
        }
        let samples: Vec<_> = mic.samples.drain(..).collect();
        drop(mic);
        let mono = downmix_to_mono(&samples, audio.input.channels as usize);
        let samples = resample_mono(&mono, audio.input.sample_rate, RATE);
        if muted {
            return Ok(vec![0; samples.len()]);
        }
        Ok(samples.into_iter().map(i16::from_sample).collect())
    }
}

fn run(
    lifetime: mpsc::Receiver<bool>,
    notify: &mpsc::SyncSender<Result<Audio, String>>,
) -> Result<(), String> {
    match lifetime.recv() {
        Ok(true) => {}
        Ok(false) => return Err("Microphone permission was denied.".into()),
        Err(_) => return Ok(()),
    }
    let host = cpal::default_host();
    let input = host.default_input_device().ok_or("No microphone found.")?;
    let output = host.default_output_device().ok_or("No speaker found.")?;
    let capture = input.default_input_config().map_err(|e| e.to_string())?;
    let playback = output.default_output_config().map_err(|e| e.to_string())?;
    let input_limit = capacity(capture.sample_rate()) * capture.channels() as usize;
    let output_rate = playback.sample_rate();
    let mic = Arc::new(Mutex::new(Capture {
        since: StreamInstant::ZERO,
        samples: VecDeque::with_capacity(input_limit),
    }));
    let speaker = Arc::new(Mutex::new(VecDeque::with_capacity(capacity(output_rate))));
    let errors = || {
        let notify = notify.clone();
        move |e: cpal::Error| {
            if !matches!(
                e.kind(),
                ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied
            ) {
                let _ = notify.try_send(Err(e.to_string()));
            }
        }
    };
    macro_rules! build {
        ($builder:ident, $device:ident, $config:ident, $queue:ident) => {{
            let config = $config.config();
            let queue = $queue.clone();
            match $config.sample_format() {
                SampleFormat::F32 => $builder::<f32>(&$device, config, queue, errors()),
                SampleFormat::I16 => $builder::<i16>(&$device, config, queue, errors()),
                SampleFormat::I24 => $builder::<cpal::I24>(&$device, config, queue, errors()),
                SampleFormat::I32 => $builder::<i32>(&$device, config, queue, errors()),
                SampleFormat::I64 => $builder::<i64>(&$device, config, queue, errors()),
                SampleFormat::F64 => $builder::<f64>(&$device, config, queue, errors()),
                SampleFormat::U8 => $builder::<u8>(&$device, config, queue, errors()),
                format => return Err(format!("Unsupported audio format: {format}")),
            }
            .map_err(|e| e.to_string())?
        }};
    }
    let record = Arc::new(build!(record, input, capture, mic));
    let output_stream = build!(play, output, playback, speaker);
    output_stream.play().map_err(|e| e.to_string())?;
    if matches!(lifetime.try_recv(), Err(mpsc::TryRecvError::Disconnected)) {
        return Ok(());
    }
    record.play().map_err(|e| e.to_string())?;
    let _ = notify.try_send(Ok(Audio {
        clock: Arc::downgrade(&record),
        mic,
        speaker,
        input: capture.config(),
        output_rate,
    }));
    let _ = lifetime.recv();
    Ok(())
}

fn record<T: SizedSample>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    mic: Arc<Mutex<Capture>>,
    error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<Stream, cpal::Error>
where
    f32: FromSample<T>,
{
    let limit = capacity(config.sample_rate) * config.channels as usize;
    device.build_input_stream(
        config,
        move |data: &[T], info| {
            if let Ok(mut mic) = mic.try_lock()
                && info.timestamp().capture >= mic.since
            {
                append(&mut mic.samples, data, limit);
            }
        },
        error,
        None,
    )
}

fn play<T: SizedSample + FromSample<f32>>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    speaker: Arc<Mutex<VecDeque<f32>>>,
    error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<Stream, cpal::Error> {
    device.build_output_stream(
        config,
        move |data: &mut [T], _| {
            data.fill(T::EQUILIBRIUM);
            if let Ok(mut speaker) = speaker.try_lock() {
                for frame in data.chunks_exact_mut(config.channels as usize) {
                    let Some(sample) = speaker.pop_front() else {
                        break;
                    };
                    frame.fill(T::from_sample(sample));
                }
            }
        },
        error,
        None,
    )
}
