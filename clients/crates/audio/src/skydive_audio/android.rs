use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpStream};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;

const MAX_BYTES: usize = 33_600; // 350 ms of 48 kHz mono PCM16

pub(super) struct Device {
    socket: Arc<OnceLock<TcpStream>>,
    speaker: mpsc::SyncSender<Vec<u8>>,
    mic: mpsc::Receiver<io::Result<Vec<u8>>>,
    pending: bool,
    discard: bool,
    muted: bool,
}

impl Drop for Device {
    fn drop(&mut self) {
        if let Some(socket) = self.socket.get() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}

impl Device {
    pub(super) fn open() -> Result<Self, String> {
        let unavailable = "Android audio bridge is not available.";
        let port = std::env::var("NAKO_ANDROID_AUDIO_PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p != 0)
            .ok_or(unavailable)?;
        let token = std::env::var("NAKO_ANDROID_AUDIO_TOKEN")
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or(unavailable)?;
        let socket = Arc::new(OnceLock::new());
        let owner = socket.clone();
        let (speaker, playback) = mpsc::sync_channel::<Vec<u8>>(1);
        let (capture, mic) = mpsc::channel();
        std::thread::Builder::new()
            .name("skydive-audio".into())
            .spawn(move || {
                let run = || -> io::Result<()> {
                    let addr = (Ipv4Addr::LOCALHOST, port).into();
                    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
                    stream.set_nodelay(true)?;
                    let _ = owner.set(stream.try_clone()?);
                    if Arc::strong_count(&owner) == 1 {
                        return Ok(());
                    }
                    drop(owner);
                    writeln!(stream, "CALL {token}")?;
                    let mut status = String::new();
                    BufReader::new((&stream).take(512)).read_line(&mut status)?;
                    if status.trim() != "OK" {
                        return Err(io::Error::other(
                            status
                                .strip_prefix("ERR ")
                                .unwrap_or("Android audio disconnected.")
                                .trim()
                                .to_owned(),
                        ));
                    }
                    // One request in flight. Each direction prefixes PCM16LE with a u16 byte count.
                    for bytes in playback {
                        stream.write_all(&bytes)?;
                        let mut size = [0; 2];
                        stream.read_exact(&mut size)?;
                        let len = u16::from_be_bytes(size) as usize;
                        if len > MAX_BYTES || len % 2 != 0 {
                            return Err(io::Error::other("Invalid Android audio frame."));
                        }
                        let mut frame = vec![0; len];
                        stream.read_exact(&mut frame)?;
                        if capture.send(Ok(frame)).is_err() {
                            break;
                        }
                    }
                    Ok(())
                };
                if let Err(error) = run() {
                    let _ = capture.send(Err(error));
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            socket,
            speaker,
            mic,
            pending: false,
            discard: false,
            muted: false,
        })
    }

    pub(super) fn exchange(&mut self, playback: &[i16], muted: bool) -> Result<Vec<i16>, String> {
        let mut samples = Vec::new();
        self.discard |= muted;
        match self.mic.try_recv() {
            Ok(Ok(frame)) => {
                self.pending = false;
                if !self.discard {
                    samples.extend(
                        frame
                            .chunks_exact(2)
                            .map(|s| i16::from_le_bytes([s[0], s[1]])),
                    );
                } else if muted {
                    samples.resize(frame.len() / 2, 0);
                }
            }
            Ok(Err(error)) => return Err(error.to_string()),
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err("Android audio disconnected.".into());
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        if !self.pending {
            let playback = &playback[playback.len().saturating_sub(MAX_BYTES / 2)..];
            let mut bytes = Vec::with_capacity(2 + playback.len() * 2);
            bytes.extend(((playback.len() * 2) as u16).to_be_bytes());
            bytes.extend(playback.iter().flat_map(|s| s.to_le_bytes()));
            self.speaker
                .try_send(bytes)
                .map_err(|_| "Android audio disconnected.")?;
            self.pending = true;
            // Drain the recorder once after unmuting, including any in-flight capture.
            self.discard = self.muted || muted;
            self.muted = muted;
        } else if muted {
            self.muted = true;
        }
        Ok(samples)
    }
}
