use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};

pub(super) struct Device {
    record: Child,
    play: Child,
    input: Receiver<[u8; 1920]>,
    output: SyncSender<Vec<u8>>,
}

fn stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

impl Drop for Device {
    fn drop(&mut self) {
        stop(&mut self.record);
        stop(&mut self.play);
    }
}

impl Device {
    pub(super) fn open() -> Result<Self, String> {
        let stream = |mode| {
            let mut cmd = Command::new("pacat");
            cmd.args([
                mode,
                "--raw",
                "--format=s16le",
                "--rate=48000",
                "--channels=1",
                "--latency-msec=60",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null());
            cmd
        };
        let mut record = stream("--record")
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|_| "Could not start pacat for microphone input.")?;
        let mut play = stream("--playback")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|_| {
                stop(&mut record);
                "Could not start pacat for speaker output."
            })?;
        let mut mic = record.stdout.take().unwrap();
        let mut speaker = play.stdin.take().unwrap();
        // Keep device I/O off the viewer thread. Drop audio instead of replaying
        // a backlog if the viewer stalls.
        let (capture, input) = mpsc::sync_channel(15);
        let (output, playback) = mpsc::sync_channel::<Vec<u8>>(2);
        std::thread::spawn(move || {
            let mut frame = [0; 1920];
            while mic.read_exact(&mut frame).is_ok() {
                if matches!(capture.try_send(frame), Err(TrySendError::Disconnected(_))) {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            for bytes in playback {
                if speaker.write_all(&bytes).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            record,
            play,
            input,
            output,
        })
    }

    pub(super) fn exchange(&mut self, playback: &[i16], muted: bool) -> Result<Vec<i16>, String> {
        if self.record.try_wait().ok() != Some(None) || self.play.try_wait().ok() != Some(None) {
            return Err("Check your microphone and speakers.".into());
        }
        if !playback.is_empty() {
            let bytes = playback.iter().flat_map(|s| s.to_le_bytes()).collect();
            if let Err(TrySendError::Disconnected(_)) = self.output.try_send(bytes) {
                return Err("Speaker disconnected.".into());
            }
        }
        let mut samples = Vec::new();
        for frame in self.input.try_iter() {
            if !muted {
                samples.extend(
                    frame
                        .chunks_exact(2)
                        .map(|p| i16::from_le_bytes([p[0], p[1]])),
                );
            }
        }
        Ok(samples)
    }
}
