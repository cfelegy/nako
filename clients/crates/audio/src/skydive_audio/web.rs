use wasm_bindgen::prelude::*;

// Load the same wasm-bindgen snippet in the audio thread. Portal serves it as
// same-origin JS, so this needs neither a blob script nor a second public asset.
#[wasm_bindgen(inline_js = r#"
const rate = 48000;
const capacity = rate * 350 / 1000;
const empty = new Int16Array();

if (typeof registerProcessor === 'function') {
    registerProcessor('skydive', class extends AudioWorkletProcessor {
        constructor() {
            super();
            this.input = new Int16Array(capacity);
            this.output = new Int16Array(capacity);
            this.recorded = 0;
            this.queued = 0;
            this.port.onmessage = ({ data: { playback, muted, generation } }) => {
                const mic = this.input.slice(0, this.recorded);
                if (muted || this.muted) mic.fill(0);
                this.muted = muted;
                this.recorded = 0;
                this.port.postMessage({ mic, generation }, [mic.buffer]);

                // Drop the oldest audio if the viewer falls behind.
                const keep = Math.min(this.queued, capacity - playback.length);
                this.output.copyWithin(0, this.queued - keep, this.queued);
                this.output.set(playback, keep);
                this.queued = keep + playback.length;
            };
        }

        process(inputs, outputs) {
            const input = inputs[0][0];
            const output = outputs[0][0];
            const overflow = this.recorded + output.length - capacity;
            if (overflow > 0) {
                this.input.copyWithin(0, overflow);
                this.recorded -= overflow;
            }
            for (let i = 0; i < output.length; i++) {
                const sample = this.muted || !input ? 0 : input[i] * 32768;
                this.input[this.recorded++] = Math.max(-32768, Math.min(32767, sample));
                if (i < this.queued) output[i] = this.output[i] / 32768;
            }
            const played = Math.min(output.length, this.queued);
            this.output.copyWithin(0, played, this.queued);
            this.queued -= played;
            return true;
        }
    });
}

export function open() {
    if (!navigator.mediaDevices?.getUserMedia || document.hidden)
        throw 'Open the call in a visible, secure browser tab with microphone access.';
    if (!globalThis.AudioContext || !globalThis.AudioWorkletNode)
        throw 'This browser does not support call audio.';
    const context = new AudioContext({ sampleRate: rate });
    const device = { context, muted: false, generation: 0, mic: empty };
    const fail = message => {
        if (device.closed) return;
        device.error = message;
        close(device);
    };
    device.hide = () => {
        if (document.hidden) setMuted(device, true);
    };
    document.addEventListener('visibilitychange', device.hide);
    async function start() {
        // Both calls need the original user gesture. The permission prompt can
        // outlive the viewer, so stop even a stream that arrives after close.
        await Promise.all([
            context.resume(),
            navigator.mediaDevices.getUserMedia({ audio: {
                channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true
            }}).then(stream => {
                const [track] = stream.getAudioTracks();
                if (device.closed) return track.stop();
                device.track = track;
                track.enabled = !device.muted;
                track.onended = () => fail('Microphone disconnected.');
                device.source = context.createMediaStreamSource(stream);
            }),
            context.audioWorklet.addModule(import.meta.url),
        ]);
        if (device.closed) return;
        if (context.sampleRate !== rate) return fail('Call audio needs a 48 kHz audio device.');
        const node = device.node = new AudioWorkletNode(context, 'skydive', {
            channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1]
        });
        node.onprocessorerror = () => fail('Call audio stopped.');
        node.port.onmessage = ({ data }) => {
            if (data.generation === device.generation) device.mic = data.mic;
        };
        device.source.connect(node).connect(context.destination);
    }
    start().catch(error => fail(error.name === 'NotAllowedError'
        ? 'Microphone permission was denied.' : 'Could not start call audio. Check your microphone and speakers.'));
    return device;
}

function setMuted(device, muted) {
    if (device.muted !== muted) {
        device.muted = muted;
        if (device.track) device.track.enabled = !muted;
        // Invalidate both buffered and in-flight samples across mute changes.
        device.generation++;
        device.mic = empty;
    }
}

export function exchange(device, playback, muted) {
    if (device.error) throw device.error;
    muted = muted || document.hidden;
    setMuted(device, muted);
    if (!device.node) return empty;
    if (device.context.state !== 'running' || device.track.readyState !== 'live')
        throw 'Call audio disconnected.';
    // One outstanding read at a time, even if the audio thread stalls.
    const mic = device.mic;
    if (!mic) return empty;
    device.mic = undefined;
    // A view into Wasm memory would clone the entire heap on postMessage.
    const pcm = playback.slice(-capacity);
    device.node.port.postMessage({ playback: pcm, muted, generation: device.generation }, [pcm.buffer]);
    return mic;
}

export function close(device) {
    if (device.closed) return;
    device.closed = true;
    document.removeEventListener('visibilitychange', device.hide);
    device.track?.stop();
    device.source?.disconnect();
    device.node?.port.close();
    device.node?.disconnect();
    device.context.close();
}
"#)]
extern "C" {
    #[wasm_bindgen(catch)]
    fn open() -> Result<JsValue, JsValue>;
    #[wasm_bindgen(catch)]
    fn exchange(device: &JsValue, playback: &[i16], muted: bool) -> Result<Vec<i16>, JsValue>;
    fn close(device: &JsValue);
}

pub(super) struct Device(JsValue);

fn audio_error(error: JsValue) -> String {
    error
        .as_string()
        .unwrap_or_else(|| "Call audio unavailable.".into())
}

impl Device {
    pub(super) fn open() -> Result<Self, String> {
        open().map(Self).map_err(audio_error)
    }

    pub(super) fn exchange(&mut self, playback: &[i16], muted: bool) -> Result<Vec<i16>, String> {
        exchange(&self.0, playback, muted).map_err(audio_error)
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        close(&self.0);
    }
}
