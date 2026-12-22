use base64::{Engine, engine::general_purpose::STANDARD};

#[cfg_attr(target_arch = "wasm32", path = "skydive_audio/web.rs")]
#[cfg_attr(target_os = "android", path = "skydive_audio/android.rs")]
#[cfg_attr(target_os = "linux", path = "skydive_audio/linux.rs")]
#[cfg_attr(
    any(target_os = "macos", target_os = "windows"),
    path = "skydive_audio/cpal.rs"
)]
mod platform;

pub struct Call {
    device: platform::Device,
    pub muted: bool,
    pub started: bool,
    pub ready: bool,
    /// Loudness of the latest mic samples, 0 to 1.
    pub level: f32,
    deadline: f64,
}

impl Call {
    pub fn open(now: f64) -> Result<Self, String> {
        Ok(Self {
            device: platform::Device::open()?,
            muted: false,
            started: false,
            ready: false,
            level: 0.,
            deadline: now + 45.,
        })
    }

    pub fn toggle_mute(&mut self) -> Result<(), String> {
        self.device.exchange(&[], true)?;
        self.muted = !self.muted;
        Ok(())
    }

    pub fn exchange(&mut self, now: f64, audio: Option<String>) -> Result<Option<String>, String> {
        if !self.ready && now >= self.deadline {
            return Err("Call timed out. Check your microphone and connection.".into());
        }
        let mut samples = Vec::new();
        if let Some(pcm) = audio {
            let bytes = STANDARD.decode(pcm).map_err(|_| "Invalid Dive audio.")?;
            samples.extend(
                bytes
                    .chunks_exact(2)
                    .map(|s| i16::from_le_bytes([s[0], s[1]])),
            );
            self.ready = true;
        }
        let mic = self.device.exchange(&samples, self.muted)?;
        if !self.started && mic.is_empty() {
            // Permission may still be pending. Don't start sharing the screen yet.
            return Ok(None);
        }
        self.level = loudness(&mic);
        if self.muted || !self.ready {
            return Ok(Some(String::new()));
        }
        let bytes: Vec<_> = mic
            .iter()
            .rev()
            .take(16800)
            .rev()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        Ok(Some(STANDARD.encode(bytes)))
    }
}

/// Maps -50 dB..-10 dB, the range of speech into a desk mic, onto 0..1.
fn loudness(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.;
    }
    let power: f32 = samples.iter().map(|s| (f32::from(*s) / 32768.).powi(2)).sum();
    let db = 10. * (power / samples.len() as f32).max(1e-10).log10();
    ((db + 50.) / 40.).clamp(0., 1.)
}
