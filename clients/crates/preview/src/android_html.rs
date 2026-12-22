use jni::errors::{Error, Result};
use jni::objects::{JByteArray, JObject};
use jni::refs::Weak;
use jni::{Env, JValue, JavaVM, jni_sig, jni_str, native_method};
use std::sync::Mutex;

// The activity owns the host. Never retain it across Android recreating the window.
static HOST: Mutex<Option<Weak<JObject<'static>>>> = Mutex::new(None);

#[allow(deprecated)] // jni 0.22 generates a call to AtomicBool::fetch_update.
const _: jni::NativeMethod = native_method! {
    java_type = "bot.nako.rune.HtmlPreview",
    extern fn bind(),
};

fn bind(env: &mut Env, host: JObject) -> Result<()> {
    *HOST.lock().unwrap() = Some(env.new_weak_ref(host)?);
    Ok(())
}

fn render<T>(
    html: &[u8],
    call: impl FnOnce(&mut Env, JObject, JByteArray) -> Result<T>,
) -> Result<T> {
    JavaVM::singleton()?.attach_current_thread(|env| {
        let host = HOST
            .lock()
            .unwrap()
            .as_ref()
            .ok_or(Error::ObjectFreed)?
            .upgrade_local(env)?
            .ok_or(Error::ObjectFreed)?;
        let bytes = env.byte_array_from_slice(html)?;
        call(env, host, bytes)
    })
}

pub fn show(html: &[u8], name: &str) -> bool {
    render(html, |env, host, bytes| {
        let title = env.new_string(name)?;
        env.call_method(
            host,
            jni_str!("show"),
            jni_sig!("([BLjava/lang/String;)Z"),
            &[JValue::Object(&bytes), JValue::Object(&title)],
        )?
        .z()
    })
    .unwrap_or(false)
}

pub fn thumbnail(html: &[u8]) -> Option<Vec<u8>> {
    render(html, |env, host, bytes| {
        let frame = env
            .call_method(
                host,
                jni_str!("thumbnail"),
                jni_sig!("([B)[B"),
                &[JValue::Object(&bytes)],
            )?
            .l()?;
        let frame = env.cast_local::<JByteArray>(frame)?;
        env.convert_byte_array(frame)
    })
    .ok()
}
