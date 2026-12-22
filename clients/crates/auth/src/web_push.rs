//! Browser notifications for the web build.
use nako_client_contracts::PushSubscription;
use crate::web_auth::{bytes, js_error};
use js_sys::{JSON, Reflect};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    Notification, NotificationPermission, PushSubscriptionOptionsInit, ServiceWorkerRegistration,
};

pub enum PushState {
    Unsupported,
    Off,
    On,
    Blocked,
}

pub fn push_state() -> PushState {
    let has = |target: &JsValue, key: &str| Reflect::has(target, &key.into()).unwrap_or(false);
    let supported = web_sys::window().is_some_and(|w| {
        has(&w, "Notification")
            && has(&w, "PushManager")
            && has(&w.navigator(), "serviceWorker")
    });
    if !supported {
        return PushState::Unsupported;
    }
    match Notification::permission() {
        NotificationPermission::Granted => PushState::On,
        NotificationPermission::Denied => PushState::Blocked,
        _ => PushState::Off,
    }
}

/// Asks for permission and returns the subscription to hand to the server.
pub async fn subscribe(server_key: &str) -> Result<PushSubscription, String> {
    let permission = Notification::request_permission().map_err(js_error)?;
    let permission = JsFuture::from(permission).await.map_err(js_error)?;
    if permission.as_string().as_deref() != Some("granted") {
        return Err("Notifications weren't allowed.".to_owned());
    }
    let workers = web_sys::window()
        .map(|w| w.navigator().service_worker())
        .ok_or_else(|| "This browser can't show notifications.".to_owned())?;
    JsFuture::from(workers.register("/sw.js"))
        .await
        .map_err(js_error)?;
    let ready = workers.ready().map_err(js_error)?;
    let registration: ServiceWorkerRegistration = JsFuture::from(ready)
        .await
        .map_err(js_error)?
        .unchecked_into();
    let options = PushSubscriptionOptionsInit::new();
    options.set_user_visible_only(true);
    options.set_application_server_key(&bytes(server_key)?);
    let pending = registration
        .push_manager()
        .and_then(|m| m.subscribe_with_options(&options))
        .map_err(js_error)?;
    let subscription = JsFuture::from(pending).await.map_err(js_error)?;
    let raw = JSON::stringify(&subscription).map_err(js_error)?;
    serde_json::from_str(&String::from(raw)).map_err(|e| e.to_string())
}
