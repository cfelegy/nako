//! Build as src/bin/freefall-signal.rs in Freefall v0.13.1. One local RTC offer per invocation.
use anyhow::{Result, ensure};
use serde::Deserialize;
use std::io::{self, Read};
use std::time::Duration;

#[derive(Deserialize)]
struct Offer {
    session: Session,
    transport: Transport,
}

#[derive(Deserialize)]
struct Session {
    r#type: String,
}

#[derive(Deserialize)]
struct Transport {
    r#type: String,
    dcid: u8,
    sdp: String,
}

#[derive(Deserialize)]
struct Answer {
    transport: Description,
}

#[derive(Deserialize)]
struct Description {
    sdp: String,
}

async fn signal() -> Result<String> {
    let mut body = Vec::new();
    io::stdin().take(300_001).read_to_end(&mut body)?;
    ensure!(body.len() <= 300_000);
    let Offer { session, transport } = serde_json::from_slice(&body)?;
    ensure!(session.r#type == "skydive" && transport.r#type == "webrtc");
    ensure!(transport.dcid == 0 && !transport.sdp.is_empty());
    let client = freefall::auth::resolve().await?.client()?;
    let answer: Answer = client
        .post("https://chatgpt.com/realtime/sd")
        .timeout(Duration::from_secs(12))
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    ensure!(answer.transport.sdp.len() <= 256 * 1024);
    Ok(answer.transport.sdp)
}

#[tokio::main]
async fn main() {
    match signal().await {
        Ok(sdp) => print!("{sdp}"),
        Err(_) => std::process::exit(1),
    }
}
