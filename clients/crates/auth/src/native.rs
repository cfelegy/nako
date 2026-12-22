use nako_client_api as api;
use nako_client_contracts as contracts;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

const SIGNED_IN_HTML: &str = r#"<!doctype html><meta charset=utf-8><title>Nako</title><body style="background:#09090b;color:#ececef;font:16px Inter,system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0"><div style="text-align:center"><p style="margin:0 0 6px;font-weight:500">Signed in to Nako</p><p style="margin:0;color:#8e8e99;font-size:14px">You can close this tab and go back to the app.</p></div></body>"#;

pub struct PendingSignIn {
    pub browser_url: String,
    origin: String,
    state: String,
    verifier: String,
    listener: TcpListener,
}

fn random_b64url() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Starts an RFC 8252 loopback PKCE sign-in matching Portal's `/#/desktop` handoff.
pub async fn begin_signin(origin: &str) -> Result<PendingSignIn, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Could not start local sign-in listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read listener port: {e}"))?
        .port();

    let state = random_b64url();
    let verifier = random_b64url();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("port", &port.to_string());
    params.append_pair("state", &state);
    params.append_pair("challenge", &challenge);
    let browser_url = format!(
        "{}/#/desktop?{}",
        origin.trim_end_matches('/'),
        params.finish()
    );

    Ok(PendingSignIn {
        browser_url,
        origin: origin.trim_end_matches('/').to_owned(),
        state,
        verifier,
        listener,
    })
}

impl PendingSignIn {
    /// Waits for the browser callback, then exchanges `(code, verifier)` for the portal cookie.
    pub async fn finish(self, timeout: Duration) -> Result<String, String> {
        let code = tokio::time::timeout(timeout, self.wait_for_code())
            .await
            .map_err(|_| "Sign-in timed out. Try again.".to_owned())??;

        let exchange = api::desktop_session(contracts::DesktopSessionQuery {
            code,
            verifier: self.verifier.clone(),
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;

        let response = exchange
            .request(&client, &self.origin)?
            .header("User-Agent", "NakoDesktop/0.1.0-canary.1 (Rune)")
            .send()
            .await
            .map_err(|e| format!("Sign-in exchange failed: {}", e.without_url()))?;

        for value in response.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(raw) = value.to_str()
                && let Some(pair) = raw.split(';').next()
            {
                let trimmed = pair.trim();
                if trimmed.starts_with("__Host-portal=") || trimmed.starts_with("portal=") {
                    let val = trimmed.split_once('=').map(|(_, v)| v).unwrap_or("");
                    if !val.is_empty() && val != "\"\"" {
                        return Ok(trimmed.to_owned());
                    }
                }
            }
        }

        Err(
            "Portal rejected the sign-in code. Make sure you are signed in in your browser."
                .to_owned(),
        )
    }

    async fn wait_for_code(&self) -> Result<String, String> {
        loop {
            let (mut stream, _) = self
                .listener
                .accept()
                .await
                .map_err(|e| format!("Callback accept failed: {e}"))?;

            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let target = req
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");

            let parsed = Url::parse(&format!("http://127.0.0.1{target}")).ok();
            let valid_code = parsed.as_ref().and_then(|url| {
                if url.path() != "/callback" {
                    return None;
                }
                let mut got_state = None;
                let mut got_code = None;
                for (k, v) in url.query_pairs() {
                    if k == "state" {
                        got_state = Some(v.into_owned());
                    } else if k == "code" {
                        got_code = Some(v.into_owned());
                    }
                }
                if got_state.as_deref() == Some(self.state.as_str()) {
                    got_code.filter(|c| !c.is_empty())
                } else {
                    None
                }
            });

            if let Some(code) = valid_code {
                let body = SIGNED_IN_HTML;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
                return Ok(code);
            }

            let body = "This isn't a sign-in this app started.";
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pkce_loopback_exchanges_code_for_portal_cookie() {
        // Spin up a minimal Portal server checking SHA-256(verifier) == challenge.
        let portal = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let portal_port = portal.local_addr().unwrap().port();
        let origin = format!("http://127.0.0.1:{portal_port}");

        let pending = begin_signin(&origin).await.unwrap();
        let browser = Url::parse(&pending.browser_url).unwrap();
        let frag = browser.fragment().unwrap();
        let qs = frag.split_once('?').unwrap().1;
        let params: std::collections::HashMap<String, String> =
            url::form_urlencoded::parse(qs.as_bytes())
                .into_owned()
                .collect();
        let cb_port: u16 = params["port"].parse().unwrap();
        let state = params["state"].clone();
        let challenge = params["challenge"].clone();

        let server_task = tokio::spawn(async move {
            let (mut sock, _) = portal.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req.lines().next().unwrap().split_whitespace().nth(1).unwrap();
            let parsed = Url::parse(&format!("http://127.0.0.1{path}")).unwrap();
            let q: std::collections::HashMap<String, String> = parsed
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            assert_eq!(q.get("code").map(String::as_str), Some("one-time-code"));
            let proof = URL_SAFE_NO_PAD.encode(Sha256::digest(q["verifier"].as_bytes()));
            assert_eq!(proof, challenge);
            let resp = "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: portal=tok-abc; HttpOnly; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let finish_task = tokio::spawn(pending.finish(Duration::from_secs(5)));

        // Simulate browser redirecting to the loopback callback.
        let cb_url = format!("http://127.0.0.1:{cb_port}/callback?state={state}&code=one-time-code");
        let cb_resp = reqwest::get(&cb_url).await.unwrap();
        assert_eq!(cb_resp.status().as_u16(), 200);

        let cookie = finish_task.await.unwrap().unwrap();
        server_task.await.unwrap();
        assert_eq!(cookie, "portal=tok-abc");
    }
}
