//! Browser passkeys and the page address, for the web build.
use nako_client_contracts::{
    PasskeyAssertion, PasskeyAttestation, PasskeyCreationOptions, PasskeyRequestOptions,
};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use js_sys::{Array, ArrayBuffer, JSON, Object, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AuthenticatorAssertionResponse, AuthenticatorAttestationResponse, PublicKeyCredential,
};

pub enum ServiceReturn {
    Connected,
    Failed,
    Launch(String),
}

/// Keep a pending launch only in memory while the user signs in with a passkey.
pub fn take_service_return() -> Option<ServiceReturn> {
    let location = web_sys::window()?.location();
    let result = match location.search().ok()?.as_str() {
        "?services=connected" => ServiceReturn::Connected,
        "?services=failed" => ServiceReturn::Failed,
        "?services=login" => service_launch(&page_hash()).unwrap_or(ServiceReturn::Failed),
        _ => return None,
    };
    replace_page_hash("/");
    Some(result)
}

fn service_launch(hash: &str) -> Option<ServiceReturn> {
    let (service, id) = hash.strip_prefix("#service_launch=")?.split_once(':')?;
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
    {
        return None;
    }
    let callback = match service {
        "erp" => nako_client_api::service_callback(),
        "google" => nako_client_api::google_service_callback(),
        _ => return None,
    };
    Some(ServiceReturn::Launch(format!(
        "{}?launch={id}",
        callback.path()
    )))
}

/// Current URL fragment, including `#` when present.
pub fn page_hash() -> String {
    web_sys::window()
        .and_then(|w| w.location().hash().ok())
        .unwrap_or_default()
}

/// Shows `hash` in the address bar, as a new history entry unless the page had no address yet.
pub fn show_page_hash(hash: &str) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let shown = window.location().hash().unwrap_or_default();
    let Ok(history) = window.history() else {
        return;
    };
    if shown.is_empty() {
        let _ = history.replace_state_with_url(&JsValue::NULL, "", Some(hash));
    } else if shown != hash {
        let _ = history.push_state_with_url(&JsValue::NULL, "", Some(hash));
    }
}

/// Shows `hash` in the address bar in place of the current history entry.
pub fn replace_page_hash(hash: &str) {
    if let Some(history) = web_sys::window().and_then(|w| w.history().ok()) {
        let _ = history.replace_state_with_url(&JsValue::NULL, "", Some(hash));
    }
}

/// Runs `f` with the new `#...` part whenever the address changes outside the app
/// (back and forward, a typed or clicked link).
pub fn on_page_hash_change(f: impl Fn(String) + 'static) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let cb = wasm_bindgen::closure::Closure::<dyn Fn()>::new(move || f(page_hash()));
    window.set_onhashchange(Some(cb.as_ref().unchecked_ref()));
    cb.forget();
}

/// Drops the `#...` part without a reload or a history entry.
pub fn clear_page_hash() {
    let Some(window) = web_sys::window() else {
        return;
    };
    let location = window.location();
    let path = location.pathname().unwrap_or_default() + &location.search().unwrap_or_default();
    if let Ok(history) = window.history() {
        let _ = history.replace_state_with_url(&JsValue::NULL, "", Some(&path));
    }
}

/// Asks the browser for a passkey matching the server's sign-in options.
pub async fn get_credential(
    public_key: &PasskeyRequestOptions,
) -> Result<PasskeyAssertion, String> {
    let options = to_js(public_key)?;
    set(&options, "challenge", &bytes(&public_key.challenge)?)?;
    let promise = credentials()?
        .get_with_options(wrap(&options)?.unchecked_ref())
        .map_err(js_error)?;
    let credential = await_credential(promise).await?;
    let response: AuthenticatorAssertionResponse = credential.response().unchecked_into();
    Ok(PasskeyAssertion {
        id: b64(&credential.raw_id()),
        client_data_json: b64(&response.client_data_json()),
        authenticator_data: b64(&response.authenticator_data()),
        signature: b64(&response.signature()),
    })
}

/// Has the browser make a passkey from the server's registration options.
pub async fn create_credential(
    public_key: &PasskeyCreationOptions,
) -> Result<PasskeyAttestation, String> {
    let options = to_js(public_key)?;
    set(&options, "challenge", &bytes(&public_key.challenge)?)?;
    let user = Reflect::get(&options, &"user".into()).map_err(js_error)?;
    set(&user, "id", &bytes(&public_key.user.id)?)?;
    let exclude = Array::new();
    for (i, c) in public_key.exclude_credentials.iter().enumerate() {
        let item = to_js(c)?;
        set(&item, "id", &bytes(&c.id)?)?;
        exclude.set(i as u32, item);
    }
    set(&options, "excludeCredentials", &exclude)?;
    let promise = credentials()?
        .create_with_options(wrap(&options)?.unchecked_ref())
        .map_err(js_error)?;
    let credential = await_credential(promise).await?;
    let response: AuthenticatorAttestationResponse = credential.response().unchecked_into();
    Ok(PasskeyAttestation {
        id: b64(&credential.raw_id()),
        client_data_json: b64(&response.client_data_json()),
        attestation_object: b64(&response.attestation_object()),
    })
}

/// The name a new passkey gets in Settings.
pub fn device_label() -> &'static str {
    let ua = web_sys::window()
        .and_then(|w| w.navigator().user_agent().ok())
        .unwrap_or_default();
    if ua.contains("iPhone") || ua.contains("iPad") {
        "iphone"
    } else if ua.contains("Android") {
        "android"
    } else if ua.contains("Mac") {
        "mac"
    } else if ua.contains("Windows") {
        "windows"
    } else if ua.contains("Linux") {
        "linux"
    } else {
        "passkey"
    }
}

fn credentials() -> Result<web_sys::CredentialsContainer, String> {
    web_sys::window()
        .map(|w| w.navigator().credentials())
        .ok_or_else(|| "This browser can't use passkeys.".to_owned())
}

async fn await_credential(promise: js_sys::Promise) -> Result<PublicKeyCredential, String> {
    JsFuture::from(promise)
        .await
        .map_err(js_error)?
        .dyn_into::<PublicKeyCredential>()
        .map_err(|_| "No passkey was picked.".to_owned())
}

fn wrap(public_key: &JsValue) -> Result<Object, String> {
    let options = Object::new();
    set(&options, "publicKey", public_key)?;
    Ok(options)
}

fn to_js(value: &impl serde::Serialize) -> Result<JsValue, String> {
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    JSON::parse(&text).map_err(js_error)
}

fn set(target: &JsValue, key: &str, value: &JsValue) -> Result<(), String> {
    Reflect::set(target, &key.into(), value)
        .map(|_| ())
        .map_err(js_error)
}

pub fn bytes(value: &str) -> Result<JsValue, String> {
    let raw = URL_SAFE_NO_PAD
        .decode(value.trim_end_matches('='))
        .map_err(|_| "The server sent a malformed key.".to_owned())?;
    Ok(Uint8Array::from(raw.as_slice()).buffer().into())
}

fn b64(buffer: &ArrayBuffer) -> String {
    URL_SAFE_NO_PAD.encode(Uint8Array::new(buffer).to_vec())
}

pub fn js_error(err: JsValue) -> String {
    if let Some(dom) = err.dyn_ref::<web_sys::DomException>() {
        return if dom.name() == "NotAllowedError" {
            "Cancelled.".to_owned()
        } else {
            dom.message()
        };
    }
    if let Some(e) = err.dyn_ref::<js_sys::Error>() {
        return e.message().into();
    }
    err.as_string()
        .unwrap_or_else(|| "The browser refused.".to_owned())
}
