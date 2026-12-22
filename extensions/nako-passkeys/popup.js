/** Popup controller for Nako Passkeys. */
import { normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";

const $ = (id) => document.getElementById(id);

const els = {
  dot: $("dot"),
  viewSetup: $("view-setup"),
  viewAuth: $("view-auth"),
  viewMain: $("view-main"),
  portalInput: $("portal-input"),
  connectBtn: $("connect-btn"),
  cancelSetupBtn: $("cancel-setup-btn"),
  setupError: $("setup-error"),
  authMessage: $("auth-message"),
  signinBtn: $("signin-btn"),
  retryBtn: $("retry-btn"),
  portal: $("portal"),
  siteRow: $("site-row"),
  saveRow: $("save-row"),
  labelInput: $("label-input"),
  armBtn: $("arm-btn"),
  disarmBtn: $("disarm-btn"),
  armed: $("armed"),
  armedTitle: $("armed-title"),
  armedAccount: $("armed-account"),
  armedNote: $("armed-note"),
  statusMsg: $("status-msg"),
  passkeysList: $("passkeys-list"),
  portalHost: $("portal-host"),
  toggleAllBtn: $("toggle-all-btn"),
  changePortalBtn: $("change-portal-btn"),
};

let currentTab = null;
let currentState = null;
let editingPortal = false;
let showAll = false;
let confirmingDelete = null;

function showView(name) {
  els.portal.classList.toggle("hidden", name === "setup");
  els.toggleAllBtn.classList.add("hidden");
  els.viewSetup.classList.toggle("hidden", name !== "setup");
  els.viewAuth.classList.toggle("hidden", name !== "auth");
  els.viewMain.classList.toggle("hidden", name !== "main");
}

function setDot(kind, title) {
  els.dot.className = `dot${kind ? ` ${kind}` : ""}`;
  els.dot.title = title;
}

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function showSetupError(text) {
  els.setupError.textContent = text || "";
  els.setupError.classList.toggle("hidden", !text);
}

function showStatusError(text) {
  els.statusMsg.textContent = text;
  els.statusMsg.className = "msg error";
  els.statusMsg.classList.remove("hidden");
}

async function armSignIn(item) {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  els.statusMsg.classList.add("hidden");
  const res = await send({
    type: "arm_tab",
    mode: "assert",
    tabId: currentTab.id,
    tabUrl: currentTab.url || "",
    passkeyName: item.name,
  });
  if (!res?.ok) {
    showStatusError(res?.error || "Could not arm sign-in on this tab");
    return;
  }
  await refresh();
}

async function deletePasskey(item) {
  if (confirmingDelete !== item.name) {
    confirmingDelete = item.name;
    if (currentState) renderMain(currentState);
    return;
  }
  confirmingDelete = null;
  const res = await send({
    type: "remove_passkey",
    name: item.name,
    tabId: currentTab?.id ?? null,
  });
  if (!res?.ok) {
    showStatusError(res?.error || "Could not delete passkey");
    return;
  }
  await refresh();
}

function renderPasskeyRow(item, { showHost, canSignIn }) {
  const row = $("passkey-row").content.firstElementChild.cloneNode(true);
  const account = item.account || item.rp_id;
  const label = showHost && item.account ? `${item.rp_id} · ${item.label}` : item.label;
  row.querySelector(".pk-acct").textContent = account;
  row.querySelector(".muted").textContent = label;
  row.querySelector(".pk-info").title = `${account} · ${label}`;

  const useBtn = row.querySelector(".primary");
  useBtn.hidden = !canSignIn;
  useBtn.addEventListener("click", () => { void armSignIn(item); });

  const delBtn = row.querySelector(".del");
  const isConfirm = confirmingDelete === item.name;
  if (isConfirm) {
    delBtn.classList.add("confirm");
    delBtn.textContent = "Delete";
  }
  delBtn.title = `${isConfirm ? "Confirm deletion of" : "Delete"} ${account} from Nako`;
  delBtn.setAttribute("aria-label", delBtn.title);
  delBtn.addEventListener("click", () => { void deletePasskey(item); });
  return row;
}

function renderPasskeys(state) {
  els.passkeysList.replaceChildren();
  if (state.armed) {
    showAll = false;
    els.passkeysList.classList.add("hidden");
    return;
  }
  const all = Array.isArray(state.allPasskeys) ? state.allPasskeys : [];
  const site = Array.isArray(state.sitePasskeys) ? state.sitePasskeys : [];
  const canToggle = Boolean(state.tabAllowed && all.length > site.length);
  if (!canToggle) showAll = false;

  els.toggleAllBtn.classList.toggle("hidden", !canToggle);
  if (canToggle) els.toggleAllBtn.textContent = showAll ? "This site" : "All passkeys";

  const showHost = showAll || !state.tabAllowed;
  const items = showHost ? all : site;
  if (items.length === 0) {
    els.passkeysList.classList.add("hidden");
    return;
  }

  for (const item of items) {
    const canSignIn = Boolean(state.tabAllowed && state.tabHost && rpIdMatchesHost(item.rp_id, state.tabHost));
    els.passkeysList.append(renderPasskeyRow(item, { showHost, canSignIn }));
  }
  els.passkeysList.classList.remove("hidden");
}

function renderSetup(state) {
  setDot("", "Not connected");
  showView("setup");
  if (!els.portalInput.value && state.portalUrl) els.portalInput.value = state.portalUrl;
  els.cancelSetupBtn.classList.toggle("hidden", !state.portalUrl || state.portal.status === "permission_required");
  if (state.portal.status === "permission_required") {
    showSetupError("Grant access to your Nako Portal origin to connect.");
  }
}

function renderAuth(state) {
  const isWarn = state.portal.status === "signed_out" || state.portal.status === "offline";
  setDot(isWarn ? "warn" : "err", state.portal.status);
  showView("auth");
  if (state.portal.status === "signed_out") {
    els.authMessage.textContent = "Sign in to Nako Portal in this browser, then click Retry.";
    els.signinBtn.classList.remove("hidden");
    return;
  }
  els.authMessage.textContent = state.portal.message || "Could not connect to Nako Portal.";
  els.signinBtn.classList.toggle("hidden", state.portal.status !== "not_owner");
}

function renderMain(state) {
  setDot("ok", "Connected");
  showView("main");
  if (!els.labelInput.value) els.labelInput.value = state.defaultLabel || "nako agent";

  const isArmed = Boolean(state.armed);
  renderPasskeys(state);
  els.siteRow.textContent = showAll ? "All passkeys" : state.tabHost || state.tabReason;
  els.siteRow.classList.toggle("unavailable", !state.tabAllowed);
  els.saveRow.classList.toggle("hidden", !state.tabAllowed || isArmed || showAll);
  els.armBtn.classList.toggle("primary", !state.sitePasskeys.length);
  els.armed.classList.toggle("hidden", !isArmed);
  if (isArmed) {
    const signIn = state.armed.mode === "assert";
    els.armedTitle.textContent = signIn ? "Ready for one sign-in" : "Ready to save one passkey";
    els.armedAccount.textContent = signIn
      ? state.armed.passkeyAccount || state.armed.passkeyLabel
      : state.armed.label;
    els.armedNote.textContent = signIn
      ? "On the site, choose “Sign in with a passkey”."
      : "On the site, choose “Add a passkey”.";
  }

  const recent = state.lastResult;
  if (recent && !isArmed && Date.now() - recent.at < 5 * 60 * 1000) {
    els.statusMsg.textContent = recent.message;
    els.statusMsg.className = `msg ${recent.ok ? "ok" : "error"}`;
    els.statusMsg.classList.remove("hidden");
  } else {
    els.statusMsg.classList.add("hidden");
  }
}

function render(state) {
  currentState = state;
  const needsSetup = editingPortal || !state.portalUrl
    || state.portal.status === "unconfigured" || state.portal.status === "permission_required";
  if (needsSetup) return renderSetup(state);
  els.portalHost.textContent = new URL(state.portalUrl).host;
  els.portalHost.title = state.portalUrl;
  if (state.portal.status !== "connected") return renderAuth(state);
  return renderMain(state);
}

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  const state = await send({
    type: "get_state",
    tabId: currentTab?.id ?? null,
    tabUrl: currentTab?.url ?? "",
  });
  render(state);
}

els.connectBtn.addEventListener("click", async () => {
  showSetupError("");
  const normalized = normalizePortalOrigin(els.portalInput.value);
  if (!normalized.ok) {
    showSetupError(normalized.reason);
    return;
  }

  els.connectBtn.disabled = true;
  try {
    if (!normalized.isLoopback) {
      const granted = await chrome.permissions.request({ origins: [`${normalized.origin}/*`] });
      if (!granted) {
        showSetupError("Permission is required to talk to your Nako Portal.");
        return;
      }
    }
    const res = await send({ type: "set_portal", url: normalized.origin });
    if (!res?.ok) {
      showSetupError(res?.error || "Could not save Portal URL");
      return;
    }
    editingPortal = false;
    await refresh();
  } finally {
    els.connectBtn.disabled = false;
  }
});

els.portalInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") els.connectBtn.click();
});

els.cancelSetupBtn.addEventListener("click", () => {
  editingPortal = false;
  showSetupError("");
  if (currentState) render(currentState);
});

els.changePortalBtn.addEventListener("click", () => {
  editingPortal = true;
  confirmingDelete = null;
  showSetupError("");
  els.portalInput.value = currentState?.portalUrl || "";
  if (currentState) render(currentState);
  els.portalInput.focus();
});

els.toggleAllBtn.addEventListener("click", () => {
  showAll = !showAll;
  confirmingDelete = null;
  if (currentState) renderMain(currentState);
});

els.signinBtn.addEventListener("click", () => {
  if (currentState?.portalUrl) chrome.tabs.create({ url: currentState.portalUrl });
});

els.retryBtn.addEventListener("click", () => {
  void refresh();
});

els.armBtn.addEventListener("click", async () => {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  els.armBtn.disabled = true;
  els.statusMsg.classList.add("hidden");
  try {
    const res = await send({
      type: "arm_tab",
      mode: "create",
      tabId: currentTab.id,
      tabUrl: currentTab.url || "",
      label: els.labelInput.value,
    });
    if (!res?.ok) {
      showStatusError(res?.error || "Could not arm this tab");
      return;
    }
    await refresh();
  } finally {
    els.armBtn.disabled = false;
  }
});

els.disarmBtn.addEventListener("click", async () => {
  if (!currentTab || typeof currentTab.id !== "number") return;
  confirmingDelete = null;
  await send({ type: "disarm_tab", tabId: currentTab.id });
  await refresh();
});

void refresh();
