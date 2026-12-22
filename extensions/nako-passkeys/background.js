/** MV3 background service worker for Nako Passkeys (click-to-arm passkey saver & browser sign-in). */
import { createPasskeyCredential, isAllowedPasskeyUrl, normalizePortalOrigin, rpIdMatchesHost } from "./webauthn.js";

const ARM_TTL_MS = 3 * 60 * 1000;
const DISARM_ALARM_PREFIX = "nako-disarm-";

async function readLocal() {
  return chrome.storage.local.get({
    portalUrl: "",
    defaultLabel: "nako agent",
    lastResult: null,
  });
}

// Desktop provisioning stores portalUrl and vaultToken. Both set means suggestions run on every page.
async function readVault() {
  const { portalUrl, vaultToken } = await chrome.storage.local.get({ portalUrl: "", vaultToken: "" });
  return portalUrl && vaultToken ? { portalUrl, vaultToken } : null;
}

const SUGGEST_SCRIPTS = ["nakopass-suggest", "nakopass-hook"];

let syncing = Promise.resolve();
function syncSuggestions() {
  syncing = syncing.then(registerSuggestions, registerSuggestions);
  return syncing;
}

async function registerSuggestions() {
  const vault = await readVault();
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: SUGGEST_SCRIPTS });
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map((script) => script.id) });
  if (!vault) return;
  const matches = ["https://*/*", "http://localhost/*", "http://127.0.0.1/*"];
  const portal = new URL(vault.portalUrl);
  const excludeMatches = [`${portal.protocol}//${portal.hostname}/*`];
  await chrome.scripting.registerContentScripts([
    { id: "nakopass-hook", matches, excludeMatches, js: ["page-hook.js", "page-suggest.js"], world: "MAIN", runAt: "document_start" },
    { id: "nakopass-suggest", matches, excludeMatches, js: ["suggest.js"], runAt: "document_start" },
  ]);
}

async function vaultPost(path, payload) {
  const vault = await readVault();
  if (!vault) return { ok: false, locked: true };
  let res;
  try {
    res = await fetch(`${vault.portalUrl}${path}`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Nako-Extension": "1", "X-Nako-Vault": vault.vaultToken },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, error: `Could not reach Nako Portal at ${vault.portalUrl}` };
  }
  if (res.status === 401) return { ok: false, locked: true };
  const body = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, error: body && typeof body.error === "string" ? body.error : `Portal returned HTTP ${res.status}` };
  return { ok: true, data: body };
}

// The page URL comes from Chrome's sender, never from the page, so Portal matches logins to the real site.
async function handleSuggestion(msg, sender) {
  const url = sender.url || "";
  if (msg.type === "suggest_list") {
    const res = await vaultPost("/api/nakopass/suggestions", { url });
    return res.ok ? { ok: true, ...res.data } : res;
  }
  if (msg.type === "suggest_fill") {
    const res = await vaultPost("/api/nakopass/fill", { url, id: String(msg.id || ""), field: msg.field });
    return res.ok ? { ok: true, value: res.data.value } : res;
  }
  const page = URL.parse(url);
  if (!page) return { ok: false, error: "Invalid page URL" };
  const armed = { passkeyName: String(msg.name || "") };
  const payload = buildAssertPayload(armed, page.origin, msg);
  // Portal's vault assert also reports user verification, but only for an exact top-level site.
  const exact = !payload.cross_origin && page.protocol === "https:" && (payload.rp_id ?? page.hostname) === page.hostname;
  const res = await vaultPost(exact ? "/api/nakopass/assert" : "/api/agent-passkeys/assert", exact ? { ...payload, rp_id: page.hostname } : payload);
  if (!res.ok) return res.locked ? { ok: false, error: "Nakopass is locked" } : res;
  const data = res.data;
  return {
    ok: true,
    publicResponse: {
      id: data.credential_id,
      rawId: data.credential_id,
      authenticatorAttachment: data.authenticator_attachment || "platform",
      clientDataJSON: data.client_data_json,
      authenticatorData: data.authenticator_data,
      signature: data.signature,
      userHandle: data.user_handle ?? null,
    },
  };
}

async function readArmedTabs() {
  const { armedTabs } = await chrome.storage.session.get({ armedTabs: {} });
  return armedTabs && typeof armedTabs === "object" ? armedTabs : {};
}

async function writeArmedTabs(armedTabs) {
  await chrome.storage.session.set({ armedTabs });
}

async function setBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (color) await chrome.action.setBadgeBackgroundColor({ tabId, color });
  } catch {
    /* tab may already be closed */
  }
}

async function disarmTab(tabId, { clearBadge = true } = {}) {
  const key = String(tabId);
  const armedTabs = await readArmedTabs();
  const existed = Boolean(armedTabs[key]);
  if (existed) {
    delete armedTabs[key];
    await writeArmedTabs(armedTabs);
  }
  await chrome.alarms.clear(`${DISARM_ALARM_PREFIX}${tabId}`).catch(() => undefined);
  if (clearBadge) await setBadge(tabId, "", null);
  if (existed) {
    await chrome.tabs.sendMessage(tabId, { type: "nako_disarm" }).catch(() => undefined);
  }
}

async function hasPortalPermission(portalOrigin) {
  try {
    return await chrome.permissions.contains({ origins: [`${portalOrigin}/*`] });
  } catch {
    return false;
  }
}

async function checkPortal(portalUrl) {
  if (!portalUrl) return { status: "unconfigured" };
  const permitted = await hasPortalPermission(portalUrl);
  if (!permitted) return { status: "permission_required", portalUrl };

  try {
    const res = await fetch(`${portalUrl}/api/me`, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) return { status: "error", message: `Portal returned HTTP ${res.status}` };
    const me = await res.json();
    if (!me || typeof me !== "object") return { status: "error", message: "Unexpected reply from Portal" };
    if (!me.signed_in) {
      if (typeof me.origin === "string" && me.origin && me.origin !== portalUrl) {
        return { status: "wrong_origin", portalUrl, message: `This Portal lives at ${me.origin}. Click Change and use that URL.` };
      }
      return { status: "signed_out", portalUrl };
    }
    if (me.role !== "owner") return { status: "not_owner", message: "Sign in as the Nako owner to use Nako Passkeys" };
    if (!me.connected) return { status: "offline", message: "Nako agent is offline right now" };
    return { status: "connected", portalUrl: me.origin || portalUrl };
  } catch {
    return { status: "unreachable", message: `Could not reach ${portalUrl}` };
  }
}

async function listPasskeys(portalUrl) {
  try {
    const res = await fetch(`${portalUrl}/api/agent-passkeys`, {
      method: "GET",
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function portalPost(portalUrl, path, payload) {
  let res;
  try {
    res = await fetch(`${portalUrl}${path}`, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      headers: {
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
        "X-Nako-Extension": "1",
      },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
  } catch {
    return { ok: false, error: `Could not reach Nako Portal at ${portalUrl}` };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = body && typeof body.error === "string" ? body.error : `Portal returned HTTP ${res.status}`;
    return { ok: false, error: res.status === 401 ? "Sign in to Nako Portal and try again" : detail };
  }
  return { ok: true, data: body };
}

async function armTab(tabId, tabUrl, { mode = "create", label, passkeyName } = {}) {
  const { portalUrl, defaultLabel } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    const msg = portal.message || (portal.status === "signed_out"
      ? "Sign in to Nako Portal first"
      : "Connect your Nako Portal first");
    return { ok: false, error: msg };
  }

  const allowed = isAllowedPasskeyUrl(tabUrl);
  if (!allowed.ok) return { ok: false, error: allowed.reason };

  const armMode = mode === "assert" ? "assert" : "create";
  const tabHost = allowed.url.hostname.toLowerCase();
  let armDetails;

  if (armMode === "assert") {
    const all = await listPasskeys(portalUrl);
    const chosen = all.find((p) => p && p.name === passkeyName);
    if (!chosen) return { ok: false, error: "Passkey not found in Nako" };
    if (!rpIdMatchesHost(chosen.rp_id, tabHost)) {
      return { ok: false, error: `Passkey for ${chosen.rp_id} does not match ${tabHost}` };
    }
    armDetails = {
      passkeyName: chosen.name,
      passkeyRpId: chosen.rp_id,
      passkeyAccount: chosen.account || null,
      passkeyLabel: chosen.label || "",
    };
  } else {
    const cleanLabel = String(label ?? defaultLabel ?? "nako agent").trim().slice(0, 100) || "nako agent";
    await chrome.storage.local.set({ defaultLabel: cleanLabel });
    armDetails = { label: cleanLabel };
  }

  const channel = `nako-pk-${crypto.randomUUID()}`;
  const target = { tabId };

  try {
    await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["bridge.js"] });
    await chrome.scripting.executeScript({
      target,
      world: "ISOLATED",
      func: (ch, m) => { globalThis[Symbol.for("nako.pk.bridge.init")]?.(ch, m); },
      args: [channel, armMode],
    });
    await chrome.scripting.executeScript({ target, world: "MAIN", files: ["page-hook.js"] });
    await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      func: (ch, m) => { globalThis[Symbol.for("nako.pk.hook.init")]?.(ch, m); },
      args: [channel, armMode],
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Could not arm this tab" };
  }

  const now = Date.now();
  const armedTabs = await readArmedTabs();
  armedTabs[String(tabId)] = {
    mode: armMode,
    portalUrl,
    channel,
    origin: allowed.url.origin,
    host: tabHost,
    ...armDetails,
    armedAt: now,
    expiresAt: now + ARM_TTL_MS,
  };
  await writeArmedTabs(armedTabs);
  await chrome.alarms.create(`${DISARM_ALARM_PREFIX}${tabId}`, { delayInMinutes: 3 });
  await setBadge(tabId, "ON", "#16a34a");

  return { ok: true, armed: armedTabs[String(tabId)] };
}

async function recordFailure(tabId, message) {
  await chrome.storage.local.set({ lastResult: { ok: false, message, at: Date.now(), tabId } });
  await setBadge(tabId, "!", "#dc2626");
  return { ok: false, error: message };
}

async function recordSuccess(tabId, message, passkey) {
  await chrome.storage.local.set({
    lastResult: { ok: true, message, passkey, at: Date.now(), tabId },
  });
  await setBadge(tabId, "OK", "#16a34a");
  setTimeout(async () => {
    const latest = await readArmedTabs();
    if (!latest[String(tabId)]) await setBadge(tabId, "", null);
  }, 5000);
}

async function consumeArm(tabId, channel, expectedMode) {
  const armedTabs = await readArmedTabs();
  const armed = armedTabs[String(tabId)];
  if (!armed || armed.channel !== channel || armed.mode !== expectedMode) return null;
  if (armed.expiresAt < Date.now()) {
    await disarmTab(tabId);
    return null;
  }
  delete armedTabs[String(tabId)];
  await writeArmedTabs(armedTabs);
  await chrome.alarms.clear(`${DISARM_ALARM_PREFIX}${tabId}`).catch(() => undefined);
  return armed;
}

async function handleWebAuthnCreate(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, error: "Missing tab context" };

  const armed = await consumeArm(tabId, msg.channel, "create");
  if (!armed) return { ok: false, error: "Nako Passkeys is not armed to save on this tab" };

  const allowed = isAllowedPasskeyUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return recordFailure(tabId, allowed.reason);

  const { portalUrl } = await readLocal();
  if (allowed.url.origin !== armed.origin || portalUrl !== armed.portalUrl) {
    return recordFailure(tabId, "Site or Portal changed. Select the passkey action again.");
  }

  let created;
  try {
    created = await createPasskeyCredential({
      origin: allowed.url.origin,
      hostname: allowed.url.hostname.toLowerCase(),
      publicKey: msg.publicKey,
      crossOrigin: Boolean(msg.crossOrigin),
      label: armed.label,
    });
  } catch (err) {
    return recordFailure(tabId, err instanceof Error ? err.message : "Could not create passkey");
  }

  const savedRes = await portalPost(portalUrl, "/api/agent-passkeys", created.vaultPayload);
  if (!savedRes.ok) return recordFailure(tabId, savedRes.error);

  const saved = savedRes.data;
  const who = saved?.account ? ` (${saved.account})` : "";
  await recordSuccess(tabId, `Saved ${saved?.rp_id || allowed.url.hostname}${who}`, saved);

  // Portal gets the vault payload. The page gets only the public WebAuthn response.
  return { ok: true, publicResponse: created.publicResponse, passkey: saved };
}

function buildAssertPayload(armed, origin, msg) {
  const pk = msg.publicKey || {};
  const payload = {
    name: armed.passkeyName,
    origin,
    challenge: typeof pk.challenge === "string" ? pk.challenge : "",
    cross_origin: Boolean(msg.crossOrigin),
  };
  if (typeof pk.rpId === "string" && pk.rpId) payload.rp_id = pk.rpId;
  if (Array.isArray(pk.allowCredentials) && pk.allowCredentials.length) {
    payload.allow_credentials = pk.allowCredentials;
  }
  return payload;
}

async function handleWebAuthnGet(msg, sender) {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") return { ok: false, error: "Missing tab context" };

  const armed = await consumeArm(tabId, msg.channel, "assert");
  if (!armed) return { ok: false, error: "Nako Passkeys is not armed to sign in on this tab" };

  const allowed = isAllowedPasskeyUrl(sender.url || sender.tab?.url || "");
  if (!allowed.ok) return recordFailure(tabId, allowed.reason);

  const { portalUrl } = await readLocal();
  if (allowed.url.origin !== armed.origin || portalUrl !== armed.portalUrl) {
    return recordFailure(tabId, "Site or Portal changed. Select the passkey action again.");
  }

  const assertedRes = await portalPost(portalUrl, "/api/agent-passkeys/assert", buildAssertPayload(armed, allowed.url.origin, msg));
  if (!assertedRes.ok) return recordFailure(tabId, assertedRes.error);

  const data = assertedRes.data;
  const saved = data?.passkey;
  const who = saved?.account ? ` (${saved.account})` : "";
  await recordSuccess(tabId, `Signed in to ${saved?.rp_id || allowed.url.hostname}${who}`, saved);

  const publicResponse = {
    id: data.credential_id,
    rawId: data.credential_id,
    authenticatorAttachment: data.authenticator_attachment || "platform",
    clientDataJSON: data.client_data_json,
    authenticatorData: data.authenticator_data,
    signature: data.signature,
    userHandle: data.user_handle ?? null,
  };
  return { ok: true, publicResponse, passkey: saved };
}

async function removePasskey(name, tabId) {
  const clean = String(name || "").trim();
  if (!/^PASSKEY_[A-Z0-9_]+$/.test(clean)) return { ok: false, error: "Invalid passkey name" };
  const { portalUrl } = await readLocal();
  const portal = await checkPortal(portalUrl);
  if (portal.status !== "connected") {
    return { ok: false, error: portal.message || "Connect your Nako Portal first" };
  }
  const res = await portalPost(portalUrl, `/api/agent-passkeys/${encodeURIComponent(clean)}/remove`);
  if (!res.ok) return res;
  if (typeof tabId === "number") {
    const armedTabs = await readArmedTabs();
    if (armedTabs[String(tabId)]?.passkeyName === clean) await disarmTab(tabId);
  }
  await chrome.storage.local.set({
    lastResult: { ok: true, message: res.data?.removed ? "Deleted passkey" : "Passkey already removed", at: Date.now(), tabId: tabId ?? null },
  });
  return { ok: true, removed: Boolean(res.data?.removed) };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.portalUrl || changes.vaultToken)) void syncSuggestions();
});
chrome.runtime.onStartup.addListener(() => { void syncSuggestions(); });
chrome.runtime.onInstalled.addListener(() => { void syncSuggestions(); });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm.name.startsWith(DISARM_ALARM_PREFIX)) return;
  const tabId = Number(alarm.name.slice(DISARM_ALARM_PREFIX.length));
  if (Number.isInteger(tabId)) void disarmTab(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void disarmTab(tabId, { clearBadge: false });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading") return;
  void (async () => {
    const armedTabs = await readArmedTabs();
    if (armedTabs[String(tabId)]) await disarmTab(tabId);
  })();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "suggest_list" || msg.type === "suggest_fill" || msg.type === "suggest_passkey") {
    handleSuggestion(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "webauthn_native") {
    const tabId = sender.tab?.id;
    if (typeof tabId !== "number") return false;
    consumeArm(tabId, msg.channel, msg.mode).then(async armed => {
      if (armed) await setBadge(tabId, "", null);
      return sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "webauthn_create") {
    handleWebAuthnCreate(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "webauthn_get") {
    handleWebAuthnGet(msg, sender).then(sendResponse);
    return true;
  }

  if (msg.type === "get_state") {
    (async () => {
      const { portalUrl, defaultLabel, lastResult } = await readLocal();
      const tabId = typeof msg.tabId === "number" ? msg.tabId : null;
      const tabUrl = typeof msg.tabUrl === "string" ? msg.tabUrl : "";
      const allowed = isAllowedPasskeyUrl(tabUrl);
      const tabHost = allowed.ok ? allowed.url.hostname.toLowerCase() : null;

      let armed = null;
      if (tabId !== null) {
        const armedTabs = await readArmedTabs();
        const entry = armedTabs[String(tabId)];
        if (entry && entry.expiresAt > Date.now()) {
          armed = entry;
        } else if (entry) {
          await disarmTab(tabId);
        }
      }

      const portal = await checkPortal(portalUrl);
      let allPasskeys = [];
      let sitePasskeys = [];
      if (portal.status === "connected") {
        allPasskeys = await listPasskeys(portalUrl);
        sitePasskeys = tabHost ? allPasskeys.filter((p) => rpIdMatchesHost(p.rp_id, tabHost)) : allPasskeys;
      }

      sendResponse({
        portalUrl,
        defaultLabel,
        lastResult,
        armed,
        tabAllowed: allowed.ok,
        tabReason: allowed.ok ? null : allowed.reason,
        tabHost,
        portal,
        sitePasskeys,
        allPasskeys,
      });
    })();
    return true;
  }

  if (msg.type === "set_portal") {
    (async () => {
      const normalized = normalizePortalOrigin(msg.url);
      if (!normalized.ok) {
        sendResponse({ ok: false, error: normalized.reason });
        return;
      }
      await chrome.storage.local.set({ portalUrl: normalized.origin, lastResult: null });
      const portal = await checkPortal(normalized.origin);
      sendResponse({ ok: true, portalUrl: normalized.origin, portal });
    })();
    return true;
  }

  if (msg.type === "arm_tab") {
    armTab(msg.tabId, msg.tabUrl, {
      mode: msg.mode,
      label: msg.label,
      passkeyName: msg.passkeyName,
    }).then(sendResponse);
    return true;
  }

  if (msg.type === "disarm_tab") {
    disarmTab(msg.tabId).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "remove_passkey") {
    removePasskey(msg.name, msg.tabId).then(sendResponse);
    return true;
  }

  return false;
});
