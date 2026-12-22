/** Nakopass suggestions drawn in the page: one row per login saved for this site, filled on one click. */
(() => {
  const LOADED = Symbol.for("nako.pk.suggest.loaded");
  if (globalThis[LOADED]) return;
  globalThis[LOADED] = true;

  const CODE_RE = /one.?time|otp|totp|2fa|mfa|passcode|verification|authenticator|security.?code|\bcode\b/i;
  const USER_RE = /user|e-?mail|login|identifier|account/i;

  const host = document.createElement("nakopass-suggestions");
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;display:none";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    .list{font:14px/1.3 system-ui,sans-serif;color:#111827;background:#fff;border:1px solid #d1d5db;border-radius:8px;
      box-shadow:0 8px 24px rgba(0,0,0,.18);min-width:260px;max-width:360px;overflow:hidden}
    .head{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;font-size:12px;color:#6b7280;border-bottom:1px solid #e5e7eb}
    .close{all:unset;cursor:pointer;padding:0 4px;font-size:16px;color:#6b7280}
    .row{all:unset;box-sizing:border-box;display:block;width:100%;padding:9px 12px;cursor:pointer;border-bottom:1px solid #f3f4f6}
    .row:hover{background:#eef2ff}
    .acct{font-weight:600}
    .sub{font-size:12px;color:#6b7280}
    .note{padding:10px 12px;color:#b91c1c}
  </style><div class="list" role="listbox" aria-label="Nakopass"></div>`;
  const list = root.querySelector(".list");

  let anchor = null;
  let pending = null; // passkey request waiting for a click
  let shownFor = null;

  function fieldKind(el) {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return null;
    const type = el.type.toLowerCase();
    const auto = (el.autocomplete || "").toLowerCase();
    const hints = [el.name, el.id, el.placeholder, el.getAttribute("aria-label") || ""].join(" ");
    if (type === "password") return auto.includes("one-time-code") ? "totp" : "password";
    if (!["text", "email", "tel", "number", ""].includes(type)) return null;
    if (auto.includes("one-time-code") || CODE_RE.test(hints)) return "totp";
    if (auto.includes("username") || auto.includes("email") || type === "email" || USER_RE.test(hints)) return "username";
    return null;
  }

  function place() {
    if (!anchor || !anchor.isConnected) {
      host.style.top = "16px";
      host.style.left = `${Math.max(16, window.innerWidth / 2 - 150)}px`;
      return;
    }
    const rect = anchor.getBoundingClientRect();
    host.style.top = `${Math.round(rect.bottom + 4)}px`;
    host.style.left = `${Math.round(Math.max(4, rect.left))}px`;
  }

  function hide() {
    host.style.display = "none";
    shownFor = null;
  }

  function show(title, rows, note) {
    list.replaceChildren();
    const head = document.createElement("div");
    head.className = "head";
    head.textContent = title;
    const close = document.createElement("button");
    close.className = "close";
    close.textContent = "×";
    close.setAttribute("aria-label", "Close Nakopass");
    close.addEventListener("click", () => { hide(); answerPasskey({ native: true }); });
    head.append(close);
    list.append(head);
    if (note) {
      const p = document.createElement("div");
      p.className = "note";
      p.textContent = note;
      list.append(p);
    }
    for (const { account, detail, use } of rows) {
      const row = document.createElement("button");
      row.className = "row";
      row.setAttribute("role", "option");
      const a = document.createElement("div");
      a.className = "acct";
      a.textContent = account;
      const d = document.createElement("div");
      d.className = "sub";
      d.textContent = detail;
      row.append(a, d);
      row.addEventListener("mousedown", (e) => e.preventDefault());
      row.addEventListener("click", (event) => { if (event.isTrusted) void use(); });
      list.append(row);
    }
    if (!host.isConnected) document.documentElement.append(host);
    host.style.display = "block";
    place();
  }

  function setValue(el, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const ask = (msg) => chrome.runtime.sendMessage({ ...msg, url: location.href });

  function lockedNote(res) {
    return res?.locked ? "Nakopass is locked. Unlock it again to see saved logins." : res?.error || "Nakopass is unavailable.";
  }

  // Fill the clicked field plus empty username/password fields of the same form, then submit once nothing is left empty.
  async function fill(field, login) {
    const form = field.form;
    const visible = (form ? [...form.elements] : [field])
      .filter((el) => fieldKind(el) && (el === field || el.offsetParent));
    const targets = visible.filter((el) => el === field || (!el.value && fieldKind(el) !== "totp" && fieldKind(el) !== fieldKind(field)));
    for (const el of targets) {
      const res = await ask({ type: "suggest_fill", id: login.id, field: fieldKind(el) });
      if (!res?.ok) {
        if (el !== field) continue;
        show("Nakopass", [], lockedNote(res));
        return;
      }
      setValue(el, res.value);
    }
    hide();
    if (form && visible.every((el) => el.value)) form.requestSubmit();
  }

  function passkeyRows(request, passkeys) {
    return passkeys.map((passkey) => ({
      account: passkey.account || passkey.rp_id,
      detail: `Passkey · ${passkey.label}`,
      use: async () => {
        const reply = await ask({ type: "suggest_passkey", name: passkey.name, publicKey: request.publicKey, crossOrigin: request.crossOrigin });
        hide();
        answerPasskey(reply?.ok ? { ok: true, publicResponse: reply.publicResponse } : { ok: false, error: reply?.error });
      },
    }));
  }

  // One list per step: logins that fit the focused field, plus passkeys while the site is asking for one.
  async function offer(field) {
    const kind = field ? fieldKind(field) : null;
    const request = pending;
    const active = document.activeElement;
    const target = field || (active instanceof HTMLElement && active !== document.body ? active : null);
    anchor = target;
    const res = await ask({ type: "suggest_list" });
    if (anchor !== target || pending !== request) return;
    if (!res?.ok) {
      show("Nakopass", [], lockedNote(res));
      return;
    }
    const logins = kind ? res.logins.filter((login) =>
      kind === "password" ? login.has_password : kind === "totp" ? login.has_totp : Boolean(login.username)) : [];
    const passkeys = request ? res.passkeys : [];
    if (request && !passkeys.length && !kind) {
      answerPasskey({ native: true });
      return;
    }
    if (!logins.length && !passkeys.length) {
      hide();
      return;
    }
    const what = kind === "totp" ? "one-time code" : kind;
    const title = logins.length ? `Nakopass · fill ${what}` : "Nakopass · sign in with passkey";
    show(title, [
      ...passkeyRows(request, passkeys),
      ...logins.map((login) => ({ account: login.username || login.label, detail: login.label, use: () => fill(field, login) })),
    ]);
  }

  function offerFor(field) {
    if (!fieldKind(field) || shownFor === field) return;
    shownFor = field;
    void offer(field);
  }

  function answerPasskey(result) {
    if (!pending) return;
    const { reqId } = pending;
    pending = null;
    window.dispatchEvent(new CustomEvent("nakopass:res", { detail: JSON.stringify({ reqId, ...result }) }));
  }

  window.addEventListener("nakopass:req", (event) => {
    let request;
    try {
      request = JSON.parse(event.detail);
    } catch {
      return;
    }
    if (pending) answerPasskey({ ok: false, error: "Replaced by a newer passkey request" });
    pending = request;
    const active = document.activeElement;
    shownFor = fieldKind(active) ? active : null;
    void offer(shownFor);
  });
  window.addEventListener("nakopass:cancel", (event) => {
    if (pending?.reqId === event.detail) {
      pending = null;
      hide();
    }
  });

  document.addEventListener("focusin", (event) => offerFor(event.target), true);
  document.addEventListener("click", (event) => {
    if (event.composedPath().includes(host)) return;
    if (fieldKind(event.target)) offerFor(event.target);
    else if (!pending) hide();
  }, true);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !pending) hide(); }, true);
  window.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  if (document.activeElement) offerFor(document.activeElement);
})();
