/** MAIN-world WebAuthn hook: click-to-arm create & get, plus Nakopass suggestions on unlocked desktops. Passive otherwise. */
(() => {
  const LOADED = Symbol.for("nako.pk.hook.loaded");
  const INIT = Symbol.for("nako.pk.hook.init");
  // Set by browser_sign_in while it answers the passkey request itself.
  const NATIVE = Symbol.for("nako.pk.native");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  const origCreate = CredentialsContainer.prototype.create;
  const origGet = CredentialsContainer.prototype.get;

  let armedMode = null;
  let suggesting = false;
  let activeChannel = null;
  let onRes = null;
  let onDisarm = null;
  let nextReqId = 1;
  const pending = new Map();

  function bufToB64Url(source) {
    if (!source) return "";
    let bytes;
    if (source instanceof ArrayBuffer) {
      bytes = new Uint8Array(source);
    } else if (ArrayBuffer.isView(source)) {
      bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    } else {
      return "";
    }
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function b64UrlToBuf(text) {
    const padded = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
    const mod = padded.length % 4;
    const bin = atob(mod ? padded + "=".repeat(4 - mod) : padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function buildAttestationCredential(pub) {
    const rawIdBuf = b64UrlToBuf(pub.rawId);
    const clientDataBuf = b64UrlToBuf(pub.clientDataJSON);
    const attestationBuf = b64UrlToBuf(pub.attestationObject);
    const authDataBuf = b64UrlToBuf(pub.authenticatorData);
    const spkiBuf = b64UrlToBuf(pub.publicKey);
    const transports = Array.isArray(pub.transports) ? pub.transports.slice() : ["internal"];
    const extResults = pub.clientExtensionResults || {};

    const response = Object.create(AuthenticatorAttestationResponse.prototype);
    Object.defineProperties(response, {
      clientDataJSON: { value: clientDataBuf, enumerable: true },
      attestationObject: { value: attestationBuf, enumerable: true },
      getTransports: { value: () => transports.slice() },
      getAuthenticatorData: { value: () => authDataBuf.slice(0) },
      getPublicKey: { value: () => spkiBuf.slice(0) },
      getPublicKeyAlgorithm: { value: () => pub.publicKeyAlgorithm ?? -7 },
    });

    const jsonValue = {
      id: pub.id,
      rawId: pub.rawId,
      type: "public-key",
      authenticatorAttachment: pub.authenticatorAttachment,
      response: {
        clientDataJSON: pub.clientDataJSON,
        attestationObject: pub.attestationObject,
        transports,
        publicKeyAlgorithm: pub.publicKeyAlgorithm ?? -7,
        publicKey: pub.publicKey,
        authenticatorData: pub.authenticatorData,
      },
      clientExtensionResults: extResults,
    };

    const cred = Object.create(PublicKeyCredential.prototype);
    Object.defineProperties(cred, {
      id: { value: pub.id, enumerable: true },
      rawId: { value: rawIdBuf, enumerable: true },
      type: { value: "public-key", enumerable: true },
      authenticatorAttachment: { value: pub.authenticatorAttachment, enumerable: true },
      response: { value: response, enumerable: true },
      getClientExtensionResults: { value: () => JSON.parse(JSON.stringify(extResults)) },
      toJSON: { value: () => JSON.parse(JSON.stringify(jsonValue)) },
    });
    return cred;
  }

  function buildAssertionCredential(pub) {
    const rawIdBuf = b64UrlToBuf(pub.rawId);
    const clientDataBuf = b64UrlToBuf(pub.clientDataJSON);
    const authDataBuf = b64UrlToBuf(pub.authenticatorData);
    const signatureBuf = b64UrlToBuf(pub.signature);
    const userHandleBuf = pub.userHandle ? b64UrlToBuf(pub.userHandle) : null;

    const response = Object.create(AuthenticatorAssertionResponse.prototype);
    Object.defineProperties(response, {
      clientDataJSON: { value: clientDataBuf, enumerable: true },
      authenticatorData: { value: authDataBuf, enumerable: true },
      signature: { value: signatureBuf, enumerable: true },
      userHandle: { value: userHandleBuf, enumerable: true },
    });

    const jsonResponse = {
      clientDataJSON: pub.clientDataJSON,
      authenticatorData: pub.authenticatorData,
      signature: pub.signature,
      ...(pub.userHandle ? { userHandle: pub.userHandle } : {}),
    };
    const jsonValue = {
      id: pub.id,
      rawId: pub.rawId,
      type: "public-key",
      authenticatorAttachment: pub.authenticatorAttachment || "platform",
      response: jsonResponse,
      clientExtensionResults: {},
    };

    const cred = Object.create(PublicKeyCredential.prototype);
    Object.defineProperties(cred, {
      id: { value: pub.id, enumerable: true },
      rawId: { value: rawIdBuf, enumerable: true },
      type: { value: "public-key", enumerable: true },
      authenticatorAttachment: { value: pub.authenticatorAttachment || "platform", enumerable: true },
      response: { value: response, enumerable: true },
      getClientExtensionResults: { value: () => ({}) },
      toJSON: { value: () => JSON.parse(JSON.stringify(jsonValue)) },
    });
    return cred;
  }

  function disarmLocal() {
    armedMode = null;
    if (activeChannel) {
      if (onRes) window.removeEventListener(`${activeChannel}:res`, onRes);
      if (onDisarm) window.removeEventListener(`${activeChannel}:disarm`, onDisarm);
    }
    activeChannel = null;
    onRes = null;
    onDisarm = null;
  }

  function serializeCreatePublicKey(pk) {
    return {
      challenge: bufToB64Url(pk.challenge),
      rp: pk.rp ? { id: pk.rp.id, name: pk.rp.name } : {},
      user: pk.user
        ? {
            id: bufToB64Url(pk.user.id),
            name: pk.user.name,
            displayName: pk.user.displayName,
          }
        : {},
      pubKeyCredParams: Array.isArray(pk.pubKeyCredParams)
        ? pk.pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg }))
        : [],
      authenticatorSelection: pk.authenticatorSelection
        ? {
            authenticatorAttachment: pk.authenticatorSelection.authenticatorAttachment,
            residentKey: pk.authenticatorSelection.residentKey,
            requireResidentKey: pk.authenticatorSelection.requireResidentKey,
            userVerification: pk.authenticatorSelection.userVerification,
          }
        : {},
      extensions: pk.extensions ? { credProps: Boolean(pk.extensions.credProps) } : {},
    };
  }

  function serializeGetPublicKey(pk) {
    return {
      challenge: bufToB64Url(pk.challenge),
      rpId: typeof pk.rpId === "string" ? pk.rpId : undefined,
      allowCredentials: Array.isArray(pk.allowCredentials)
        ? pk.allowCredentials
            .filter((c) => c && c.type === "public-key" && c.id)
            .map((c) => bufToB64Url(c.id))
            .filter(Boolean)
        : [],
    };
  }

  function dispatchBridgeRequest(action, publicKey, signal, buildCred) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    }

    const channel = activeChannel;
    armedMode = null; // One-shot: immediately prevent concurrent interceptions.
    const reqId = `r${nextReqId++}`;

    return new Promise((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        pending.delete(reqId);
        cleanupAbort();
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      pending.set(reqId, {
        resolve: (pub) => {
          cleanupAbort();
          disarmLocal();
          resolve(buildCred(pub));
        },
        reject: (err) => {
          cleanupAbort();
          disarmLocal();
          reject(err);
        },
      });

      const detail = JSON.stringify({
        reqId,
        action,
        publicKey,
        crossOrigin: window.top !== window.self,
      });
      window.dispatchEvent(new CustomEvent(`${channel}:req`, { detail }));
    });
  }

  // Portal authorizes vault access, not a fresh identity check for this site.
  function handOffToBrowser() {
    const channel = activeChannel;
    disarmLocal();
    window.dispatchEvent(new CustomEvent(`${channel}:req`, { detail: JSON.stringify({ action: "native" }) }));
  }

  CredentialsContainer.prototype.create = function nakoCredentialsCreate(options) {
    if (armedMode !== "create" || !activeChannel || !options || !options.publicKey) {
      return origCreate.call(this, options);
    }
    if (options.publicKey.authenticatorSelection?.userVerification === "required") {
      handOffToBrowser();
      return origCreate.call(this, options);
    }
    return dispatchBridgeRequest(
      "create",
      serializeCreatePublicKey(options.publicKey),
      options.signal,
      buildAttestationCredential,
    );
  };

  // Unlocked desktops: the page's passkey request waits until a Nakopass suggestion is clicked.
  function askSuggestion(container, options) {
    if (options.signal?.aborted) return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    const reqId = `s${nextReqId++}`;
    return new Promise((resolve, reject) => {
      const onNative = () => {
        window.removeEventListener("nakopass:res", onRes);
        options.signal?.removeEventListener("abort", onAbort);
        window.dispatchEvent(new CustomEvent("nakopass:cancel", { detail: reqId }));
        resolve(origGet.call(container, options));
      };
      const onAbort = () => {
        window.removeEventListener("nakopass:native", onNative);
        window.removeEventListener("nakopass:res", onRes);
        window.dispatchEvent(new CustomEvent("nakopass:cancel", { detail: reqId }));
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      const onRes = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.detail);
        } catch {
          return;
        }
        if (msg.reqId !== reqId) return;
        window.removeEventListener("nakopass:res", onRes);
        window.removeEventListener("nakopass:native", onNative);
        options.signal?.removeEventListener("abort", onAbort);
        if (msg.native) resolve(origGet.call(container, options));
        else if (msg.ok && msg.publicResponse) resolve(buildAssertionCredential(msg.publicResponse));
        else reject(new DOMException(msg.error || "Nakopass sign-in failed", "NotAllowedError"));
      };
      window.addEventListener("nakopass:res", onRes);
      window.addEventListener("nakopass:native", onNative, { once: true });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      window.dispatchEvent(new CustomEvent("nakopass:req", {
        detail: JSON.stringify({ reqId, publicKey: serializeGetPublicKey(options.publicKey), crossOrigin: window.top !== window.self }),
      }));
    });
  }

  CredentialsContainer.prototype.get = function nakoCredentialsGet(options) {
    if (suggesting && !globalThis[NATIVE] && armedMode !== "assert" && options?.publicKey) return askSuggestion(this, options);
    if (
      armedMode !== "assert"
      || !activeChannel
      || !options
      || !options.publicKey
      || options.mediation === "conditional"
    ) {
      return origGet.call(this, options);
    }
    if (options.publicKey.userVerification === "required") {
      handOffToBrowser();
      return origGet.call(this, options);
    }
    return dispatchBridgeRequest(
      "get",
      serializeGetPublicKey(options.publicKey),
      options.signal,
      buildAssertionCredential,
    );
  };

  globalThis[INIT] = (channel, mode = "create") => {
    if (mode === "suggest") {
      suggesting = true;
      return;
    }
    disarmLocal();
    activeChannel = channel;
    armedMode = mode === "assert" ? "assert" : "create";
    onRes = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.detail);
      } catch {
        return;
      }
      const entry = pending.get(msg.reqId);
      if (!entry) return;
      pending.delete(msg.reqId);
      if (msg.ok && msg.publicResponse) {
        entry.resolve(msg.publicResponse);
      } else {
        entry.reject(new DOMException(msg.error || "Nako Passkeys request failed", "NotAllowedError"));
      }
    };
    onDisarm = () => {
      for (const [, entry] of pending) {
        entry.reject(new DOMException("Nako Passkeys was disarmed", "AbortError"));
      }
      pending.clear();
      disarmLocal();
    };
    window.addEventListener(`${channel}:res`, onRes);
    window.addEventListener(`${channel}:disarm`, onDisarm);
  };
})();
