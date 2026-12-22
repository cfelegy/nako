use crate::local_driver;
use nako_client_api as api;
use nako_client_backend_types::{SessionCreds, overlay::OVERLAY};
use nako_client_contracts::{DesktopInput, MachineControl, MachinePublish, MachineReceipt};
use futures_util::{SinkExt, StreamExt, TryStreamExt, stream};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, protocol::WebSocketConfig,
    protocol::frame::coding::CloseCode,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async_with_config};

const TIMEOUT: Duration = Duration::from_secs(4);
const FRAME: Duration = Duration::from_millis(50);
const LET_GO: Duration = Duration::from_millis(500);
const QUIET: Duration = Duration::from_millis(150);
const MAX_CONTROL: usize = 128 * 1024;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub type Publisher = stream::BoxStream<'static, Result<Event, ()>>;

pub enum Event {
    Accepted,
    Cancel,
    Closed,
}

// This stream and the driver live inside the grant, not in spawned tasks.
// Dropping it cancels capture, drops the socket and releases any held keys.
pub fn publish(creds: Arc<SessionCreds>, id: String, auth: MachinePublish) -> Publisher {
    stream::once(async move {
        let socket = timeout(TIMEOUT, connect(&creds, &id, auth))
            .await
            .map_err(|_| ())??;
        Ok(stream::try_unfold(
            Live::new(socket),
            |mut live| async move {
                let event = live.next().await?;
                Ok(Some((event, live)))
            },
        ))
    })
    .try_flatten()
    .boxed()
}

async fn connect(c: &SessionCreds, id: &str, auth: MachinePublish) -> Result<Socket, ()> {
    let url = c.socket_url(api::publish_machine(id).path());
    let mut req = url.into_client_request().map_err(|_| ())?;
    req.headers_mut()
        .extend(SessionCreds::headers(&c.origin, c.cookie.as_deref()));
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_CONTROL))
        .max_frame_size(Some(MAX_CONTROL));
    let (mut socket, _) = connect_async_with_config(req, Some(config), true)
        .await
        .map_err(|_| ())?;
    let auth = serde_json::to_string(&auth).map_err(|_| ())?;
    socket.send(Message::text(auth)).await.map_err(|_| ())?;
    Ok(socket)
}

/// Clicks pass through our own overlay while this is held.
struct Passage {
    until: Instant,
}

impl Passage {
    async fn open() -> Option<Self> {
        let overlay = OVERLAY.get()?;
        let passage = Self { until: Instant::now() };
        let (done, ready) = oneshot::channel();
        overlay.let_go(Box::new(move || {
            let _ = done.send(());
        }));
        // Without an answer the driver keeps refusing input over the overlay.
        timeout(LET_GO, ready).await.ok()?.ok()?;
        Some(passage)
    }
}

impl Drop for Passage {
    fn drop(&mut self) {
        local_driver::see_through(&[]);
        if let Some(overlay) = OVERLAY.get() {
            overlay.take_back();
        }
    }
}

struct Live {
    socket: Socket,
    // Before the passage, so a held button is released through it.
    input: local_driver::Input,
    passage: Option<Passage>,
    sequence: Option<u32>,
    cancel: Option<u32>,
    next_frame: Instant,
}

impl Live {
    fn new(socket: Socket) -> Self {
        Self {
            socket,
            input: Default::default(),
            passage: None,
            sequence: None,
            cancel: None,
            next_frame: Instant::now(),
        }
    }

    async fn send(&mut self, message: Message) -> Result<(), ()> {
        timeout(TIMEOUT, self.socket.send(message))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())
    }

    async fn receipt(&mut self, sequence: u32, ok: bool) -> Result<(), ()> {
        let receipt = serde_json::to_string(&MachineReceipt { sequence, ok }).map_err(|_| ())?;
        self.send(Message::text(receipt)).await
    }

    async fn apply(&mut self, events: Vec<DesktopInput>) -> bool {
        use DesktopInput::*;
        // The overlay never takes keys, so its buttons stay usable while typing.
        if events.iter().any(|e| matches!(e, Motion { .. } | Button { .. } | Scroll { .. })) {
            if self.passage.is_none() {
                self.passage = Passage::open().await;
            }
            if self.passage.is_some()
                && let Some(overlay) = OVERLAY.get()
            {
                local_driver::see_through(&overlay.windows());
            }
        }
        let ok = self.input.apply(events).is_ok();
        // The OS delivers posted events a little later.
        if let Some(passage) = &mut self.passage {
            passage.until = Instant::now() + QUIET;
        }
        ok
    }

    async fn next(&mut self) -> Result<Event, ()> {
        // Yield Cancel before acknowledging it. The owner must have dropped
        // the old job before the server allows manual takeover.
        if let Some(sequence) = self.cancel.take() {
            self.receipt(sequence, true).await?;
        }
        loop {
            let deadline = self.next_frame;
            let capture = async move {
                sleep_until(deadline).await;
                let start = Instant::now();
                let frame = local_driver::frame().await.map_err(|_| ())?;
                Ok::<_, ()>((start + FRAME, frame))
            };
            tokio::pin!(capture);
            loop {
                let quiet = self.passage.as_ref().map(|p| p.until);
                let msg = tokio::select! {
                    biased;
                    incoming = self.socket.next() => incoming.ok_or(())?.map_err(|_| ())?,
                    _ = sleep_until(deadline + TIMEOUT) => return Err(()),
                    _ = sleep_until(quiet.unwrap_or(deadline)), if quiet.is_some() => {
                        self.passage = None;
                        continue;
                    }
                    result = &mut capture, if self.sequence.is_some() => {
                        let (next, bytes) = result?;
                        if bytes.is_empty() || bytes.len() > 3 * 1024 * 1024 || !local_driver::unlocked() {
                            return Err(());
                        }
                        self.send(Message::binary(bytes)).await?;
                        self.next_frame = next.max(Instant::now());
                        tokio::task::yield_now().await;
                        break;
                    }
                };
                let text = match msg {
                    Message::Close(Some(frame)) if frame.code == CloseCode::Normal => {
                        return Ok(Event::Closed);
                    }
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Text(text) => text,
                    _ => return Err(()),
                };
                let MachineControl { sequence, events } =
                    serde_json::from_str(&text).map_err(|_| ())?;
                let previous = self.sequence.replace(sequence);
                match previous {
                    None if sequence == 0 && events.is_empty() => {
                        self.next_frame = Instant::now();
                        return Ok(Event::Accepted);
                    }
                    Some(last) if sequence > last => {}
                    _ => return Err(()),
                }
                if events.is_empty() {
                    self.input = Default::default();
                    self.cancel = Some(sequence);
                    return Ok(Event::Cancel);
                }
                let ok = self.apply(events).await;
                self.receipt(sequence, ok).await?;
                tokio::task::yield_now().await;
            }
        }
    }
}
