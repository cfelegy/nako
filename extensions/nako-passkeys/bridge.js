/** ISOLATED-world bridge between the armed MAIN-world WebAuthn hook and the background service worker. */
(() => {
  const LOADED = Symbol.for("nako.pk.bridge.loaded");
  const INIT = Symbol.for("nako.pk.bridge.init");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  let activeChannel = null;
  let onReq = null;

  function teardown() {
    if (activeChannel && onReq) {
      window.removeEventListener(`${activeChannel}:req`, onReq);
    }
    const prev = activeChannel;
    activeChannel = null;
    onReq = null;
    if (prev) {
      window.dispatchEvent(new CustomEvent(`${prev}:disarm`));
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "nako_disarm") teardown();
  });

  globalThis[INIT] = (channel, mode = "create") => {
    teardown();
    activeChannel = channel;
    onReq = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.detail);
      } catch {
        return;
      }
      if (payload.action === "native") {
        teardown();
        void chrome.runtime.sendMessage({ type: "webauthn_native", channel, mode });
        return;
      }
      const reqId = payload.reqId;
      const action = payload.action === "get" ? "get" : "create";
      if ((mode === "create" && action !== "create") || (mode === "assert" && action !== "get")) {
        window.dispatchEvent(new CustomEvent(`${channel}:res`, {
          detail: JSON.stringify({ reqId, ok: false, error: "Nako Passkeys mode mismatch" }),
        }));
        return;
      }
      // Consume the one-shot listener before the worker starts asynchronous vault work.
      window.removeEventListener(`${channel}:req`, onReq);
      chrome.runtime.sendMessage(
        {
          type: action === "get" ? "webauthn_get" : "webauthn_create",
          channel,
          publicKey: payload.publicKey,
          crossOrigin: Boolean(payload.crossOrigin),
        },
        (reply) => {
          const err = chrome.runtime.lastError;
          const result = err
            ? { reqId, ok: false, error: err.message || "Extension unavailable" }
            : { reqId, ...(reply || { ok: false, error: "No response from Nako Passkeys" }) };
          window.dispatchEvent(new CustomEvent(`${channel}:res`, { detail: JSON.stringify(result) }));
          if (activeChannel === channel) teardown();
        },
      );
    };
    window.addEventListener(`${channel}:req`, onReq);
  };
})();
