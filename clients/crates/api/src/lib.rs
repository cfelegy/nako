#![forbid(unsafe_code)]

use nako_client_contracts::*;
use reqwest::{Client, Method, RequestBuilder};
use std::marker::PhantomData;

pub enum Raw {}

pub struct Call<T> {
    method: Method,
    path: String,
    body: Body,
    response: PhantomData<T>,
}

enum Body {
    None,
    Json(serde_json::Result<Vec<u8>>),
    Wav(Vec<u8>),
    Multipart(reqwest::multipart::Form),
}

impl<T> Call<T> {
    fn new(method: Method, path: String, body: Body) -> Self {
        Self {
            method,
            path,
            body,
            response: PhantomData,
        }
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn request(self, client: &Client, origin: &str) -> Result<RequestBuilder, String> {
        let req = client.request(self.method, format!("{origin}{}", self.path));
        #[cfg(target_arch = "wasm32")]
        let req = req.fetch_credentials_include();
        Ok(match self.body {
            Body::None => req,
            Body::Json(bytes) => req
                .header("Content-Type", "application/json")
                .body(bytes.map_err(|e| e.to_string())?),
            Body::Wav(bytes) => req.header("Content-Type", "audio/wav").body(bytes),
            Body::Multipart(form) => req.multipart(form),
        })
    }
}

fn segment(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

pub fn file_link(url: &str) -> Option<Call<Raw>> {
    is_file(url).then(|| Call::new(Method::GET, url.to_owned(), Body::None))
}

pub fn is_file(url: &str) -> bool {
    url.strip_prefix(FILE_PATH).is_some_and(|tail| tail.starts_with('?'))
}

#[allow(dead_code)]
mod generated {
    use super::*;
    include!("api.rs");
}
pub use generated::*;
