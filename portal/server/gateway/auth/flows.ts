/** Nakopass browser sign-in flow (Google, Okta, generic password/TOTP/passkeys). */
import { z } from "zod";
import type { SignInCdp } from "./cdp.ts";
import { assertStoredPasskey, triggerElement } from "./passkeys.ts";
import { rpIdMatchesHost, toLoginSummary, type PasskeyEntry, type PasskeyStore, type PasskeySummary } from "./passkeys-store.ts";
import { isGooglePropertyHost, sanitizeUri, type LoginSecret, type LoginSummary } from "./providers.ts";
import type { LoginStore } from "./logins-store.ts";

export type SignInProvider = "google" | "okta" | "generic";

export type SignInStatus =
  | "signed_in"
  | "already_signed_in"
  | "needs_user_action"
  | "account_mismatch"
  | "origin_mismatch"
  | "failed";

export type SignInResult = {
  status: SignInStatus;
  credential_provider: string;
  provider: SignInProvider;
  account: string | null;
  verified: "account" | "session" | "unverified";
  url: string;
  viewer?: string;
  reason?: string;
  message: string;
  steps: string[];
  passkey?: PasskeySummary;
  timing_ms: {
    vault: number;
    browser: number;
    total: number;
  };
};

const DomStateSchema = z.object({
  url: z.string(),
  origin: z.string(),
  hostname: z.string(),
  pathname: z.string(),
  title: z.string(),
  readyState: z.string(),
  displayedAccount: z.string().nullable(),
  signedInAccount: z.string().nullable(),
  signedInHint: z.boolean(),
  hasYoutubeAvatar: z.boolean(),
  hasSignInLink: z.boolean(),
  hasAccountChooser: z.boolean(),
  chooserHasExpected: z.boolean(),
  hasUseAnotherAccount: z.boolean(),
  identifierSelector: z.string().nullable(),
  passwordSelector: z.string().nullable(),
  totpSelector: z.string().nullable(),
  hasOktaForm: z.boolean(),
  hasGoogleForm: z.boolean(),
  hasPasswordOption: z.boolean(),
  hasTotpOption: z.boolean(),
  hasTryAnotherWay: z.boolean(),
  hasPasskeyOption: z.boolean(),
  hasPasskeyPrompt: z.boolean(),
  hasDevicePrompt: z.boolean(),
  hasCaptcha: z.boolean(),
  hasPostAuthNudge: z.boolean(),
  hasError: z.boolean(),
  errorSummary: z.string().nullable(),
});

type DomState = z.infer<typeof DomStateSchema>;

type ClickKind =
  | "signin"
  | "chooser_account"
  | "another_account"
  | "password_option"
  | "totp_option"
  | "try_another_way"
  | "dismiss_nudge"
  | "submit";

const OKTA_HOST_RE = /\.(?:okta|oktapreview|okta-emea|okta-gov)\.com$/i;
const GOOGLE_AUTH_HOSTS = new Set([
  "accounts.google.com",
  "google.com",
  "www.google.com",
  "gmail.com",
  "mail.google.com",
  "youtube.com",
  "www.youtube.com",
  "drive.google.com",
  "docs.google.com",
  "calendar.google.com",
  "myaccount.google.com",
]);

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function accountsMatch(actual: string | null | undefined, expected: string | null | undefined): boolean {
  if (!actual || !expected) return false;
  return actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

function uriMatchesOrigin(page: URL, pageHost: string, isLoopback: boolean, rawUri: string): boolean {
  const candidate = URL.parse(rawUri.includes("://") ? rawUri : `https://${rawUri}`);
  if (!candidate) return false;
  const itemHost = candidate.hostname.toLowerCase();
  if (isLoopback) return candidate.protocol === "http:" && candidate.origin === page.origin;
  if (candidate.protocol !== "https:" || candidate.port !== page.port) return false;
  if (OKTA_HOST_RE.test(pageHost) || OKTA_HOST_RE.test(itemHost)) return pageHost === itemHost;
  if (pageHost === "accounts.google.com" && GOOGLE_AUTH_HOSTS.has(itemHost)) return true;
  return pageHost === itemHost || pageHost === `www.${itemHost}` || `www.${pageHost}` === itemHost;
}

/**
 * Strictly verify that the current page's origin is authorized for the selected login item
 * before any password, TOTP, or passkey is used.
 */
export function originAllowedForItem(pageUrl: string, item: Pick<LoginSecret, "uris">): boolean {
  const page = URL.parse(pageUrl);
  if (!page) return false;
  const pageHost = page.hostname.toLowerCase();
  const isLoopback = page.protocol === "http:" && isLoopbackHost(pageHost);
  if (page.protocol !== "https:" && !isLoopback) return false;
  return item.uris.some((raw) => uriMatchesOrigin(page, pageHost, isLoopback, raw));
}

const googleSignIn = "https://accounts.google.com";

function googleDestination(site: URL): boolean {
  return site.protocol === "https:" && !site.port && GOOGLE_AUTH_HOSTS.has(site.hostname);
}

export function matchesSignInSite(site: URL, item: Pick<LoginSummary, "uris" | "passkey_rp_ids">): boolean {
  if (googleDestination(site)) {
    return originAllowedForItem(googleSignIn, item) && (!item.passkey_rp_ids ||
      item.passkey_rp_ids.some((rp) => rp === "google.com" || rp === "accounts.google.com"));
  }
  return originAllowedForItem(site.href, item) && (!item.passkey_rp_ids || item.passkey_rp_ids.some((rp) => rpIdMatchesHost(rp, site.hostname)));
}

export function detectProvider(state: Pick<DomState, "hostname" | "hasGoogleForm" | "hasOktaForm">): SignInProvider {
  const host = state.hostname.toLowerCase();
  if (OKTA_HOST_RE.test(host) || state.hasOktaForm) return "okta";
  if (host === "accounts.google.com" || isGooglePropertyHost(host) || state.hasGoogleForm) return "google";
  return "generic";
}

function isAuthPath(pathname: string): boolean {
  return /(?:^|\/)(?:login|signin|sign-in|auth|oauth|saml|sso|challenge|servicelogin|accountchooser|identifier|pwd)(?:\/|$)/i.test(pathname);
}

function hasPendingAuthUi(state: DomState): boolean {
  return Boolean(
    state.hasError || state.hasCaptcha || state.hasPasskeyOption || state.hasPasskeyPrompt || state.hasDevicePrompt || state.hasPostAuthNudge ||
    state.identifierSelector || state.passwordSelector || state.totpSelector || state.hasAccountChooser ||
    state.hasPasswordOption || state.hasTotpOption || state.hasTryAnotherWay,
  );
}

function targetReached(state: DomState, target: URL): boolean {
  if (hasPendingAuthUi(state) || isAuthPath(state.pathname)) return false;
  if (!state.signedInAccount && !state.hasYoutubeAvatar) return false;
  if (state.origin === googleSignIn) return false;
  if (state.origin === target.origin) return true;
  if (!googleDestination(target)) return false;
  if (target.hostname === "accounts.google.com") return googleDestination(new URL(state.url));
  if (target.hostname === "google.com") return state.origin === "https://www.google.com";
  return (target.hostname === "youtube.com" && state.origin === "https://www.youtube.com") ||
    (target.hostname === "gmail.com" && state.origin === "https://mail.google.com");
}

const chooserMatch = String.raw`(el, expected) => {
  const id = el.getAttribute('data-identifier');
  if (id) return id.trim().toLowerCase() === expected;
  return el.innerText.toLowerCase().split(/\s+/).includes(expected);
}`;

export function scrubSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

const SIGN_IN_PAGE_SCRIPT = `(expected, passkeyUrl) => {
  const visible = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const ariaOf = (el) => (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
  const matchesLabel = (el, re) => re.test(ariaOf(el)) || re.test(textOf(el));
  const firstVisible = (selectors, pred) => {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (visible(el) && (!pred || pred(el))) return sel;
      }
    }
    return null;
  };
  const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 6000);
  const lower = bodyText.toLowerCase();
  const path = location.pathname.toLowerCase();
  const hasOktaForm = Boolean(document.querySelector('[data-se="o-form"], #okta-sign-in, [data-se="authenticator-button"], input[name="credentials.passcode"]'));
  const hasGoogleForm = Boolean(document.querySelector('#identifierId, #identifierNext, #passwordNext, input[name="Passwd"], input[name="totpPin"], [data-profile-identifier]'));

  const passwordSelector = firstVisible([
    'input[name="Passwd"][type="password"]',
    'input[name="credentials.passcode"][type="password"]',
    'input#okta-signin-password[type="password"]',
    'input[autocomplete="current-password"][type="password"]',
    'input[type="password"]',
  ], (el) => el instanceof HTMLInputElement && el.type === 'password' && !el.readOnly);

  const isTotpContext = /(?:authenticator|verification code|one-time|2-step|two-factor|enter (?:the |a )?code|6-digit|totp)/i.test(bodyText)
    || Boolean(document.querySelector('input#totpPin, input[name="totpPin"], input[autocomplete="one-time-code"]'));
  const totpSelector = passwordSelector ? null : firstVisible(
    isTotpContext
      ? ['input#totpPin', 'input[name="totpPin"]', 'input[autocomplete="one-time-code"]', 'input[name="credentials.passcode"]:not([type="password"])', 'input[name="answer"]', 'input[name="otp"]', 'input[name="code"]', 'input[name="pin"]', 'input[inputmode="numeric"]']
      : ['input#totpPin', 'input[name="totpPin"]', 'input[autocomplete="one-time-code"]'],
    (el) => el instanceof HTMLInputElement && el.type !== 'hidden' && el.type !== 'password' && !el.readOnly,
  );
  const identifierSelector = totpSelector ? null : firstVisible(
    ['input#identifierId', 'input[name="identifier"]', 'input#okta-signin-username', 'input[name="username"]', 'input[name="email"]', 'input[autocomplete="username"]', 'input[type="email"]'],
    (el) => el instanceof HTMLInputElement && el.type !== 'hidden' && el.type !== 'password' && !el.readOnly,
  );

  let displayedAccount = null;
  for (const el of document.querySelectorAll('[data-profile-identifier], #profileIdentifier, [data-se="identifier"], .user-identifier, .identifier, [data-account-email]')) {
    if (!visible(el)) continue;
    const txt = (el.getAttribute('data-profile-identifier') || el.getAttribute('data-account-email') || el.textContent || '').trim();
    const match = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(txt);
    if (match) { displayedAccount = match[0]; break; }
    if (txt && txt.length <= 120 && !/\\s/.test(txt)) { displayedAccount = txt; break; }
  }

  let signedInAccount = null;
  const googleAcctBtn = document.querySelector('a[aria-label*="Google Account:"], a[href*="SignOutOptions"][aria-label], button[aria-label*="Google Account:"]');
  if (visible(googleAcctBtn)) {
    const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(googleAcctBtn.getAttribute('aria-label') || '');
    if (m) signedInAccount = m[0];
  }
  if (!signedInAccount) {
    const explicit = document.querySelector('[data-signed-in-account], [data-se="user-menu"]');
    if (visible(explicit)) {
      const raw = explicit.getAttribute('data-signed-in-account') || explicit.getAttribute('aria-label') || explicit.textContent || '';
      const m = /[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/i.exec(raw);
      if (m) signedInAccount = m[0];
      else if (raw.trim() && raw.trim().length <= 120 && explicit.hasAttribute('data-signed-in-account')) signedInAccount = raw.trim();
    }
  }

  const ytLoggedIn = Boolean(window.ytcfg && typeof window.ytcfg.get === 'function' && window.ytcfg.get('LOGGED_IN'));
  const avatarBtn = document.querySelector('button#avatar-btn');
  const hasYoutubeAvatar = ytLoggedIn && visible(avatarBtn);
  if (ytLoggedIn || location.hostname === 'www.youtube.com' || location.hostname === 'youtube.com') signedInAccount = null;
  const signedInHint = Boolean(
    signedInAccount || ytLoggedIn || hasYoutubeAvatar ||
    document.querySelector('[data-signed-in="true"], [data-se="user-menu"], .okta-dashboard, a[href*="logout" i], button[aria-label*="Account menu" i]')
  );

  const clickables = Array.from(document.querySelectorAll('a, button, [role="button"], [role="link"], [data-identifier]')).filter(visible);
  const hasSignInLink = !identifierSelector && !passwordSelector && !totpSelector && !signedInHint && clickables.some((el) =>
    matchesLabel(el, /^(?:sign in|log in)$/i) || (el instanceof HTMLAnchorElement && /accounts\\.google\\.com\\/ServiceLogin/i.test(el.href))
  );

  const chooserItems = Array.from(document.querySelectorAll('[data-identifier], li[data-authuser]')).filter(visible);
  const hasAccountChooser = !identifierSelector && !passwordSelector && !totpSelector && chooserItems.length > 0;
  const chooserHasExpected = Boolean(expected && chooserItems.some((el) =>
    (${chooserMatch})(el, expected)
  ));
  const hasUseAnotherAccount = hasAccountChooser && clickables.some((el) => matchesLabel(el, /use another account/i));

  const optionMatches = (re) => clickables.some((el) => {
    const container = el.closest('[data-se], .authenticator-row, li');
    const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : '';
    return matchesLabel(el, re) || re.test(scope);
  });
  const isPickerPage = !passwordSelector && !totpSelector && (
    Boolean(document.querySelector('[data-se="authenticator-button"], [data-se="okta_password"], [data-se="google_otp"]')) ||
    /(?:choose how you want to sign in|select from the following options|verify it.?s you|2-step verification|select an authenticator)/i.test(bodyText)
  );
  const hasPasswordOption = isPickerPage && optionMatches(/\\b(?:enter your password|password|okta_password)\\b/i);
  const hasTotpOption = isPickerPage && optionMatches(/(?:google authenticator|google_otp|authenticator app|verification code from.*authenticator)/i);
  const hasTryAnotherWay = clickables.some((el) => matchesLabel(el, /^(?:try another way|verify with something else|more ways to verify)$/i));

  const hasCaptcha = Boolean(firstVisible(['iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], #captchaimg'],
    el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })))
    || /(?:verify you are human|type the text you hear or see|i.?m not a robot)/i.test(bodyText);
  const pickerHasSavedFactor = isPickerPage && (hasPasswordOption || hasTotpOption);
  const passkeyLabel = /^(?:passkey|(?:(?:sign in|log in|continue) with|use) (?:(?:a|your) )?passkey)$/i;
  const passkeyOptions = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"], [role="button"], [role="link"]')).filter((el) => {
    if (!visible(el)) return false;
    const label = ariaOf(el);
    const text = el instanceof HTMLInputElement ? el.value.trim() : textOf(el);
    return passkeyLabel.test(label || text) && (!text || passkeyLabel.test(text));
  });
  const hasPasskeyOption = passkeyOptions.length > 0 && !signedInHint && !hasAccountChooser;
  const hasPasskeyPrompt = !identifierSelector && !passwordSelector && !totpSelector && !pickerHasSavedFactor && (
    hasPasskeyOption || /\\/challenge\\/(?:pk|sk)\\b/.test(path) ||
    /(?:use your passkey|sign in with a passkey|touch your security key|insert your security key|confirm it.?s you with your passkey|windows hello|use a passkey)/i.test(bodyText)
  );
  const hasDevicePrompt = !passwordSelector && !totpSelector && !pickerHasSavedFactor && (
    /\\/challenge\\/dp\\b/.test(path) ||
    /(?:check your phone|tap yes on your phone|google sent a notification|open the (?:gmail|youtube|google) app|push notification sent|waiting for.*push|approve.*on your device)/i.test(bodyText)
  );
  const nudgeKeywords = /(?:add a selfie|simplify your sign-in|faster way to sign in|protect your account|confirm your recovery|add recovery|home address|stay signed in|passkeys.*faster|with passkeys)/i;
  const hasDismissButton = clickables.some((el) => /^(?:not now|skip|no thanks|maybe later|cancel)$/i.test(ariaOf(el)) || /^(?:not now|skip|no thanks|maybe later)$/i.test(textOf(el)));
  const hasPostAuthNudge = !identifierSelector && !passwordSelector && !totpSelector && !hasAccountChooser && hasDismissButton && nudgeKeywords.test(bodyText);

  let errorSummary = null;
  const errEl = document.querySelector('[role="alert"], .okta-form-infobox-error, [data-se="callout"] .error, [aria-live="assertive"], .o-form-has-errors');
  if (errEl && visible(errEl)) {
    const txt = textOf(errEl);
    if (txt && txt.length <= 240 && /(?:wrong|incorrect|invalid|couldn.?t|unable|failed|denied|expired|locked|try again)/i.test(txt)) errorSummary = txt;
  }
  if (!errorSummary && /(?:wrong password|couldn.?t find your google account|invalid passcode|unable to sign in|incorrect code|wrong code)/i.test(lower)) {
    const m = /(?:wrong password[^.]*|couldn.?t find your google account[^.]*|invalid passcode[^.]*|unable to sign in[^.]*|incorrect code[^.]*|wrong code[^.]*)/i.exec(bodyText);
    errorSummary = m ? m[0].slice(0, 200) : 'Authentication error';
  }

  if (passkeyUrl) {
    if (location.href !== passkeyUrl || !hasPasskeyOption || passkeyOptions.length !== 1) return false;
    if (hasCaptcha || hasDevicePrompt || hasPostAuthNudge || errorSummary) return false;
    if (displayedAccount && displayedAccount.toLowerCase() !== expected) return false;
    if (identifierSelector && Array.from(document.querySelectorAll(identifierSelector)).some(el => visible(el) && el.value && el.value.trim().toLowerCase() !== expected)) return false;
    const option = passkeyOptions[0];
    if (option instanceof HTMLAnchorElement && option.hasAttribute('href') && option.origin !== location.origin) return false;
    if (option.form && option.type === 'submit' && new URL(option.getAttribute('formaction') || option.form.action, document.baseURI).origin !== location.origin) return false;
    option.click();
    return true;
  }
  return {
    url: location.href, origin: location.origin, hostname: location.hostname, pathname: location.pathname,
    title: document.title, readyState: document.readyState, displayedAccount, signedInAccount, signedInHint,
    hasYoutubeAvatar, hasSignInLink, hasAccountChooser, chooserHasExpected, hasUseAnotherAccount,
    identifierSelector, passwordSelector, totpSelector, hasOktaForm, hasGoogleForm, hasPasswordOption,
    hasTotpOption, hasTryAnotherWay, hasPasskeyOption, hasPasskeyPrompt, hasDevicePrompt, hasCaptcha, hasPostAuthNudge,
    hasError: Boolean(errorSummary), errorSummary,
  };
}`;

async function inspectPage(cdp: SignInCdp, expectedAccount: string | null, timeoutMs?: number): Promise<DomState> {
  const raw = await cdp.evalRaw(`(${SIGN_IN_PAGE_SCRIPT})(${JSON.stringify(expectedAccount?.toLowerCase() ?? "")})`, timeoutMs);
  return DomStateSchema.parse(raw);
}

const CLICK_SCRIPT = `(kind, expected) => {
  const visible = (el) => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const ariaOf = (el) => (el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const textOf = (el) => (el.textContent || '').replace(/\\s+/g, ' ').trim();
  const matchesLabel = (el, re) => re.test(ariaOf(el)) || re.test(textOf(el));
  const click = (el) => { el.scrollIntoView({ block: 'center', inline: 'center' }); el.click(); return true; };

  if (kind === 'chooser_account' && expected) {
    const items = Array.from(document.querySelectorAll('[data-identifier], li[data-authuser]')).filter(visible);
    const hit = items.find((el) => (${chooserMatch})(el, expected));
    return hit ? click(hit) : false;
  }
  const clickables = Array.from(document.querySelectorAll('a, button, input[type="submit"], [role="button"], [role="link"]')).filter(visible);
  if (kind === 'signin') {
    const hit = clickables.find((el) => el instanceof HTMLAnchorElement && /accounts\\.google\\.com\\/ServiceLogin/i.test(el.href))
      || clickables.find((el) => matchesLabel(el, /^(?:sign in|log in)$/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'another_account') {
    const hit = clickables.find((el) => matchesLabel(el, /use another account/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'password_option') {
    for (const sel of ['[data-se="okta_password"] a', '[data-se="okta_password"] button', '[data-se="okta_password"] [role="button"]', '[data-se="okta_password"]']) {
      const okta = document.querySelector(sel);
      if (okta && visible(okta)) return click(okta);
    }
    const hit = clickables.find((el) => {
      const container = el.closest('[data-se], .authenticator-row, li');
      const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : (ariaOf(el) + ' ' + textOf(el));
      return /\\b(?:enter your password|password|okta_password)\\b/i.test(scope) && !/passkey|push|okta verify/i.test(scope);
    });
    return hit ? click(hit) : false;
  }
  if (kind === 'totp_option') {
    for (const sel of ['[data-se="google_otp"] a', '[data-se="google_otp"] button', '[data-se="google_otp"] [role="button"]', '[data-se="google_otp"]']) {
      const okta = document.querySelector(sel);
      if (okta && visible(okta)) return click(okta);
    }
    const hit = clickables.find((el) => {
      const container = el.closest('[data-se], .authenticator-row, li');
      const scope = container ? ((container.getAttribute('data-se') || '') + ' ' + (container.textContent || '')).replace(/\\s+/g, ' ').trim() : (ariaOf(el) + ' ' + textOf(el));
      return /(?:google authenticator|google_otp|authenticator app|verification code from.*authenticator)/i.test(scope) && !/okta verify/i.test(scope);
    });
    return hit ? click(hit) : false;
  }
  if (kind === 'try_another_way') {
    const hit = clickables.find((el) => matchesLabel(el, /^(?:try another way|verify with something else|more ways to verify)$/i));
    return hit ? click(hit) : false;
  }
  if (kind === 'dismiss_nudge') {
    const hit = clickables.find((el) => /^(?:not now|skip|no thanks|maybe later|cancel)$/i.test(ariaOf(el)) || /^(?:not now|skip|no thanks|maybe later)$/i.test(textOf(el)));
    return hit ? click(hit) : false;
  }
  if (kind === 'submit') {
    const passkey = (el) => matchesLabel(el, /passkey/i) || /passkey/i.test(el.value || '');
    for (const sel of ['#identifierNext button', '#identifierNext', '#passwordNext button', '#passwordNext', '#totpNext button', '#totpNext', 'input[type="submit"]', 'button[type="submit"]']) {
      const el = Array.from(document.querySelectorAll(sel)).find((el) => visible(el) && !passkey(el));
      if (el) return click(el);
    }
    const hit = clickables.find((el) => !passkey(el) && matchesLabel(el, /^(?:next|sign in|log in|verify|continue|submit)$/i));
    if (hit) return click(hit);
    // Enter can implicitly submit the first button, including a passkey action.
    return Array.from(document.querySelectorAll('button, input[type="submit"]')).some(passkey);
  }
  return false;
}`;

async function clickMatching(cdp: SignInCdp, kind: ClickKind, expectedAccount?: string | null): Promise<boolean> {
  return cdp.evalBool(`(${CLICK_SCRIPT})(${JSON.stringify(kind)}, ${JSON.stringify(expectedAccount?.toLowerCase() ?? "")})`);
}

async function verifyYoutubeAccount(flow: FlowContext, state: DomState): Promise<string | null> {
  const { cdp, assertHold } = flow.opts;
  const deadline = Math.min(flow.deadline, Date.now() + 2500);
  let opened = false;
  let switchedView = false;
  try {
    while (Date.now() < deadline) {
      assertHold();
      const result = await cdp.evalString(String.raw`(() => {
        if (location.href !== ${JSON.stringify(state.url)} || !window.ytcfg?.get('LOGGED_IN')) return null;
        const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length;
        const menus = Array.from(document.querySelectorAll('ytd-multi-page-menu-renderer, ytd-account-section-list-renderer, #account-header')).filter(visible);
        if (!menus.length && !${opened}) {
          document.querySelector('button#avatar-btn')?.click();
          return 'opened';
        }
        const emails = new Set(menus.flatMap(menu => menu.innerText.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? []));
        if (emails.size) return emails.size === 1 ? [...emails][0] : 'ambiguous';
        if (!${switchedView}) {
          const link = menus.flatMap(menu => [...menu.querySelectorAll('ytd-compact-link-renderer')])
            .find(el => visible(el) && el.innerText.trim() === 'Switch account');
          if (link) { link.click(); return 'switcher'; }
        }
        return null;
      })()`).catch(() => null);
      if (result === "ambiguous") return null;
      if (result === "opened") opened = true;
      else if (result === "switcher") switchedView = true;
      else if (result) return result;
      await Bun.sleep(80);
    }
    return null;
  } finally {
    assertHold();
    if (opened || switchedView) await cdp.pressEscape().catch(() => undefined);
  }
}

function stateSignature(s: DomState): string {
  return JSON.stringify([
    s.url, s.identifierSelector, s.passwordSelector, s.totpSelector, s.hasAccountChooser,
    s.hasPasswordOption, s.hasTotpOption, s.hasPasskeyOption, s.hasPasskeyPrompt, s.hasDevicePrompt, s.hasCaptcha,
    s.hasPostAuthNudge, s.hasError, s.errorSummary, s.signedInAccount, s.signedInHint, s.hasYoutubeAvatar, s.hasSignInLink,
  ]);
}

async function waitForStateChange(
  cdp: SignInCdp,
  previous: DomState,
  expectedAccount: string | null,
  deadline: number,
  maxWaitMs = 6000,
): Promise<DomState> {
  const until = Math.min(deadline, Date.now() + maxWaitMs);
  const prevSig = stateSignature(previous);
  while (Date.now() < until) {
    await Bun.sleep(60);
    try {
      const next = await inspectPage(cdp, expectedAccount);
      if (stateSignature(next) !== prevSig && (next.readyState === "interactive" || next.readyState === "complete")) {
        return next;
      }
    } catch {
      // Navigation in flight; execution context is being replaced.
    }
  }
  return inspectPage(cdp, expectedAccount).catch(() => previous);
}

export type RunSignInOptions = {
  cdp: SignInCdp;
  credentialProvider: LoginStore;
  passkeys?: PasskeyStore;
  entry?: PasskeyEntry;
  selector?: string;
  clickText?: string;
  itemId: string;
  url?: string;
  account?: string;
  selectedUsername?: string | null;
  viewer?: string;
  timeoutMs: number;
  assertHold: () => void;
};

type FlowOutcome = Omit<SignInResult, "credential_provider" | "provider" | "steps" | "timing_ms" | "viewer"> & { provider?: SignInProvider };

type FlowContext = {
  opts: RunSignInOptions;
  secret: LoginSecret;
  expectedAccount: string | null;
  target: URL;
  asserted?: PasskeyEntry;
  navigation?: Awaited<ReturnType<SignInCdp["watchMainFrame"]>>;
  passkey?: PasskeySummary;
  deadline: number;
  provider: SignInProvider;
  steps: string[];
  sensitiveValues: (string | null | undefined)[];
  identifierOrigins: Set<string>;
  triedAgentPasskey: boolean;
  triedPassword: boolean;
  triedTotp: boolean;
  triedAnotherWay: boolean;
  clickedSignIn: boolean;
  dismissedNudges: number;
  performedAuthAction: boolean;
};

async function submitForm(cdp: SignInCdp): Promise<void> {
  if (!(await clickMatching(cdp, "submit"))) await cdp.pressEnter();
}

async function handleTargetReached(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue"> {
  const revision = flow.navigation?.revision;
  const actual = state.hasYoutubeAvatar ? await verifyYoutubeAccount(flow, state) : state.signedInAccount;
  flow.opts.assertHold();
  if (await flow.opts.cdp.currentUrl() !== state.url || revision !== flow.navigation?.revision) return "continue";
  if (!actual) {
    return { status: "needs_user_action", account: null, verified: "unverified", url: state.url, reason: "account_unverified", message: "Could not verify the active destination account." };
  }
  if (!accountsMatch(actual, flow.expectedAccount)) {
    if (!flow.performedAuthAction && flow.opts.account && googleDestination(flow.target)) {
      const cont = encodeURIComponent(flow.target.href);
      await flow.opts.cdp.navigate(`${googleSignIn}/ServiceLogin?continue=${cont}`, Math.max(3000, flow.deadline - Date.now()));
      flow.steps.push("switch_account");
      flow.performedAuthAction = true;
      return "continue";
    }
    return {
      status: "account_mismatch",
      account: actual,
      verified: "account",
      url: state.url,
      reason: "wrong_signed_in_account",
      message: `Signed-in account (${actual}) does not match expected account (${flow.expectedAccount}).`,
    };
  }
  if (flow.asserted && !flow.triedPassword) flow.opts.passkeys?.markVerified(flow.asserted, flow.target.origin);
  return {
    status: flow.performedAuthAction ? "signed_in" : "already_signed_in",
    account: actual,
    verified: "account",
    url: state.url,
    message: flow.performedAuthAction ? `Signed in as ${actual}.` : `Already signed in as ${actual}.`,
  };
}

function hasSavedAlternative(flow: FlowContext): boolean {
  return (Boolean(flow.secret.password) && !flow.triedPassword) || (Boolean(flow.secret.totpSecret) && !flow.triedTotp);
}

function passkeyPending(url: string, providerTitle: string): FlowOutcome {
  return {
    status: "needs_user_action", account: null, verified: "unverified", url, reason: "passkey_pending",
    message: `Selected passkey sign-in, but the account is not verified. Check ${providerTitle} availability and any remaining browser prompt. Do not retry.`,
  };
}

function matchingKey(flow: FlowContext, state: DomState): PasskeyEntry | null {
  const { entry, passkeys } = flow.opts;
  const account = flow.expectedAccount;
  if (!passkeys || !account || flow.triedAgentPasskey) return null;
  if (googleDestination(flow.target) && state.origin !== googleSignIn) return null;
  if (entry) return entry;
  const matches = passkeys.signInCandidates(flow.target.origin).filter((key) =>
    accountsMatch(key.username, account) && matchesSignInSite(flow.target, key));
  const first = matches[0];
  if (!first || matches.some((key) => key.passkey_rp_ids?.[0] !== first.passkey_rp_ids?.[0])) return null;
  return passkeys.get(first.id);
}

async function clickPasskey(flow: FlowContext, state: DomState): Promise<string | null> {
  const { opts, expectedAccount } = flow;
  opts.assertHold();
  if (opts.selector || opts.clickText) {
    const result = await triggerElement(opts.cdp, "signin", opts.selector, opts.clickText);
    return result.ok ? null : result.message;
  }
  if (!state.hasPasskeyOption) return null;
  const clicked = await opts.cdp.evalBool(
    `(${SIGN_IN_PAGE_SCRIPT})(${JSON.stringify(expectedAccount?.toLowerCase())}, ${JSON.stringify(state.url)})`,
  );
  return clicked ? null : "Could not confirm a single passkey sign-in option for this account.";
}

function shouldArmBeforeSubmit(state: DomState, opts: RunSignInOptions): boolean {
  if (opts.selector || opts.clickText || state.hasPasskeyOption || state.passwordSelector) return false;
  return (state.origin === googleSignIn || Boolean(opts.entry)) && Boolean(state.identifierSelector || state.chooserHasExpected);
}

async function tryAgentPasskey(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  const { opts, expectedAccount } = flow;
  const store = opts.passkeys;
  if (!store || state.hasDevicePrompt) return null;
  // Google can request WebAuthn as soon as the identifier or account is submitted.
  const prearm = shouldArmBeforeSubmit(state, opts);
  if (!prearm && !state.hasPasskeyOption && !state.hasPasskeyPrompt && !opts.selector && !opts.clickText) return null;
  const entry = matchingKey(flow, state);
  if (!entry) return null;
  const navigation = await opts.cdp.watchMainFrame(Math.min(1000, flow.deadline - Date.now())).catch(() => undefined);
  if (Date.now() >= flow.deadline) return "continue";
  const verified = await verifySecretTarget(flow, state, "passkey");
  if (!verified.ok) return verified.outcome;
  if (!rpIdMatchesHost(entry.record.rpId, state.hostname) || !originAllowedForItem(state.url, toLoginSummary(entry))) {
    return { status: "origin_mismatch", account: null, verified: "unverified", url: state.url, reason: "rp_id_mismatch", message: "The passkey does not match this origin." };
  }
  flow.triedAgentPasskey = true;
  flow.sensitiveValues.push(entry.record.privateKey);
  const outcome = await assertStoredPasskey({
    cdp: opts.cdp, store, entry,
    deadline: Math.min(flow.deadline, Date.now() + 10_000),
    assertHold: opts.assertHold,
    trigger: async (asserted) => {
      if (asserted()) return null;
      if (!prearm) return clickPasskey(flow, state);
      if (state.chooserHasExpected) await handleNavigationChoices(flow, state);
      else await handleIdentifierStep(flow, state);
      if (asserted()) return null;
      const next = await inspectPage(opts.cdp, expectedAccount);
      if (next.origin !== state.origin || next.passwordSelector || next.totpSelector || next.hasError || next.hasDevicePrompt || next.hasCaptcha) return false;
      if (!next.hasPasskeyOption || asserted()) return null;
      return clickPasskey(flow, next);
    },
  }).catch(() => ({ asserted: false as const, triggerError: "Could not complete the private passkey step." }));
  if (outcome.asserted) {
    flow.asserted = entry;
    flow.navigation = navigation;
    flow.passkey = outcome.passkey;
    flow.performedAuthAction = true;
    flow.steps.push("nako_passkey");
    await waitForStateChange(opts.cdp, state, expectedAccount, flow.deadline);
    return "continue";
  }
  if (outcome.triggerError) {
    return { status: "failed", account: null, verified: "unverified", url: state.url, reason: "passkey_target_changed", message: outcome.triggerError };
  }
  if (prearm) {
    const next = await inspectPage(opts.cdp, expectedAccount);
    if (!next.hasPasskeyPrompt && !next.hasPasskeyOption) return "continue";
  }
  return passkeyPending(state.url, opts.credentialProvider.title);
}

async function handleBlockersAndPrompts(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (state.hasError) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "auth_error", message: state.errorSummary ?? "Site rejected the sign-in step." };
  }
  if (state.hasCaptcha) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "captcha", message: "CAPTCHA challenge requires owner completion on the desktop." };
  }
  if (state.hasPostAuthNudge && flow.dismissedNudges < 3 && (await clickMatching(flow.opts.cdp, "dismiss_nudge"))) {
    flow.dismissedNudges++;
    flow.steps.push("dismiss_prompt");
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return "continue";
  }
  if (flow.asserted && state.hasPasskeyPrompt) {
    const next = await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    if (stateSignature(next) !== stateSignature(state)) return "continue";
    return passkeyPending(state.url, flow.opts.credentialProvider.title);
  }
  const agentPasskey = await tryAgentPasskey(flow, state);
  if (agentPasskey) return agentPasskey;
  if (state.hasPasskeyPrompt || state.hasDevicePrompt) {
    const hasAutomated = hasSavedAlternative(flow);
    if (hasAutomated && state.hasTryAnotherWay && !flow.triedAnotherWay && (await clickMatching(flow.opts.cdp, "try_another_way"))) {
      flow.triedAnotherWay = true;
      flow.steps.push("try_another_way");
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return "continue";
    }
    return {
      status: "needs_user_action",
      account: flow.expectedAccount,
      verified: "unverified",
      url: state.url,
      reason: state.hasDevicePrompt ? "device_approval" : "passkey_approval",
      message: state.hasDevicePrompt ? "Device or phone approval is required by the owner." : "No matching saved passkey sign-in option was found on this page.",
    };
  }
  return null;
}

async function handleNavigationChoices(flow: FlowContext, state: DomState): Promise<boolean> {
  if (state.hasPasswordOption && flow.secret.password && !flow.triedPassword && (await clickMatching(flow.opts.cdp, "password_option"))) {
    flow.steps.push("select_password");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  if (state.hasTotpOption && flow.secret.totpSecret && !flow.triedTotp && (await clickMatching(flow.opts.cdp, "totp_option"))) {
    flow.steps.push("select_totp");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  if (state.hasAccountChooser) {
    if (state.chooserHasExpected && flow.expectedAccount && (await clickMatching(flow.opts.cdp, "chooser_account", flow.expectedAccount))) {
      flow.steps.push("choose_account");
      flow.performedAuthAction = true;
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return true;
    }
    if (state.hasUseAnotherAccount && (await clickMatching(flow.opts.cdp, "another_account"))) {
      flow.steps.push("use_another_account");
      flow.performedAuthAction = true;
      await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
      return true;
    }
  }
  if (state.hasSignInLink && !flow.clickedSignIn && (await clickMatching(flow.opts.cdp, "signin"))) {
    flow.clickedSignIn = true;
    flow.steps.push("click_sign_in");
    flow.performedAuthAction = true;
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return true;
  }
  return false;
}

async function verifySecretTarget(flow: FlowContext, state: DomState, kind: "password" | "TOTP" | "passkey"): Promise<{ ok: true; liveUrl: string } | { ok: false; outcome: FlowOutcome }> {
  flow.opts.assertHold();
  const liveUrl = await flow.opts.cdp.currentUrl();
  if (liveUrl !== state.url || !originAllowedForItem(liveUrl, flow.secret)) {
    return {
      ok: false,
      outcome: {
        status: "origin_mismatch",
        account: flow.expectedAccount,
        verified: "unverified",
        url: liveUrl,
        reason: "origin_mismatch",
        message: `Refused to autofill ${kind} on ${URL.parse(liveUrl)?.origin ?? "unknown origin"}: origin does not match the selected ${flow.opts.credentialProvider.title} login.`,
      },
    };
  }
  if (state.displayedAccount && flow.expectedAccount && !accountsMatch(state.displayedAccount, flow.expectedAccount)) {
    return {
      ok: false,
      outcome: {
        status: "account_mismatch",
        account: state.displayedAccount,
        verified: "unverified",
        url: liveUrl,
        reason: "account_mismatch",
        message: `Refused to autofill ${kind}: page shows ${state.displayedAccount}, expected ${flow.expectedAccount}.`,
      },
    };
  }
  return { ok: true, liveUrl };
}

async function handleIdentifierStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.identifierSelector || flow.identifierOrigins.has(state.origin)) return null;
  if (!flow.expectedAccount) return null;
  flow.opts.assertHold();
  if (!originAllowedForItem(state.url, flow.secret) || await flow.opts.cdp.currentUrl() !== state.url) {
    return {
      status: "origin_mismatch",
      account: flow.expectedAccount,
      verified: "unverified",
      url: state.url,
      reason: "origin_mismatch",
      message: `Refused to enter account on ${state.origin}: origin does not match the selected ${flow.opts.credentialProvider.title} login.`,
    };
  }
  if (!(await flow.opts.cdp.fillSelector(state.identifierSelector, flow.expectedAccount))) return null;
  flow.identifierOrigins.add(state.origin);
  flow.performedAuthAction = true;
  flow.steps.push("enter_identifier");
  if (!state.passwordSelector) {
    await submitForm(flow.opts.cdp);
    await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
    return "continue";
  }
  return null;
}

async function handlePasswordStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.passwordSelector) return null;
  if (flow.triedPassword) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "password_not_accepted", message: "Password step did not advance; refusing to retry credentials." };
  }
  if (!flow.secret.password) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "missing_password", message: `Site asked for a password, but the selected ${flow.opts.credentialProvider.title} login has no password saved.` };
  }
  const verified = await verifySecretTarget(flow, state, "password");
  if (!verified.ok) return verified.outcome;
  if (!(await flow.opts.cdp.fillSelector(state.passwordSelector, flow.secret.password, { passwordOnly: true }))) return null;
  flow.triedPassword = true;
  flow.performedAuthAction = true;
  flow.steps.push("enter_password");
  await submitForm(flow.opts.cdp);
  await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
  return "continue";
}

async function handleTotpStep(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | null> {
  if (!state.totpSelector) return null;
  if (flow.triedTotp) {
    return { status: "failed", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "totp_not_accepted", message: "TOTP code did not advance; refusing to retry." };
  }
  if (!flow.secret.totpSecret) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: state.url, reason: "missing_totp", message: `Site asked for an authenticator code, but this ${flow.opts.credentialProvider.title} login has no TOTP saved.` };
  }
  const verified = await verifySecretTarget(flow, state, "TOTP");
  if (!verified.ok) return verified.outcome;
  const code = await flow.opts.credentialProvider.getTotpCode(flow.opts.itemId, flow.secret.totpSecret);
  if (!code) {
    return { status: "needs_user_action", account: flow.expectedAccount, verified: "unverified", url: verified.liveUrl, reason: "missing_totp", message: `Could not generate TOTP code from ${flow.opts.credentialProvider.title}.` };
  }
  flow.sensitiveValues.push(code);
  if (!(await flow.opts.cdp.fillSelector(state.totpSelector, code))) return null;
  flow.triedTotp = true;
  flow.performedAuthAction = true;
  flow.steps.push("enter_totp");
  await submitForm(flow.opts.cdp);
  await waitForStateChange(flow.opts.cdp, state, flow.expectedAccount, flow.deadline);
  return "continue";
}

function allowedPage(flow: FlowContext, state: DomState): boolean {
  return state.url === "about:blank" || state.origin === flow.target.origin || originAllowedForItem(state.url, flow.secret) ||
    (googleDestination(flow.target) && googleDestination(new URL(state.url)));
}

// A page can show an error before its script starts the next navigation. Only
// confirm a quiet error; a pending load or a replaced document needs a fresh read.
async function readSignInPage(flow: FlowContext): Promise<DomState | "retry" | null> {
  const { cdp, assertHold } = flow.opts;
  if (!flow.asserted || flow.triedPassword || flow.triedTotp) {
    return inspectPage(cdp, flow.expectedAccount).catch(() => "retry" as const);
  }
  const nav = flow.navigation;
  const until = Math.min(flow.deadline, Date.now() + 3000);
  let confirmAt = 0;
  let previousError: string | undefined;
  while (Date.now() < until) {
    assertHold();
    const revision = nav?.revision;
    const state = await inspectPage(cdp, flow.expectedAccount, until - Date.now()).catch(() => null);
    assertHold();
    if (state && !allowedPage(flow, state)) return state;
    if (state && state.readyState !== "loading" && !nav?.pending && revision === nav?.revision) {
      if (!state.hasError) return state;
      const error = JSON.stringify([revision, state.url, state.errorSummary]);
      if (error !== previousError) {
        previousError = error;
        confirmAt = Math.min(Date.now() + 1000, until - 100);
      } else if (Date.now() >= confirmAt) {
        return state;
      }
    } else {
      previousError = undefined;
    }
    const ms = Math.min(100, until - Date.now());
    if (ms > 0) await (nav ? nav.waitForChange(ms) : Bun.sleep(ms));
  }
  return null;
}

async function stepFlow(flow: FlowContext, state: DomState): Promise<FlowOutcome | "continue" | "idle"> {
  if (targetReached(state, flow.target)) return handleTargetReached(flow, state);
  if (state.url === "about:blank") return "idle";
  if (!allowedPage(flow, state)) {
    return { status: "origin_mismatch", account: null, verified: "unverified", url: state.url, reason: "origin_mismatch", message: "The page left the expected sign-in site." };
  }
  const blocked = await handleBlockersAndPrompts(flow, state);
  if (blocked) return blocked;
  if (await handleNavigationChoices(flow, state)) return "continue";
  const idStep = await handleIdentifierStep(flow, state);
  if (idStep) return idStep;
  const pwStep = await handlePasswordStep(flow, state);
  if (pwStep) return pwStep;
  const totpStep = await handleTotpStep(flow, state);
  if (totpStep) return totpStep;
  return "idle";
}

/**
 * Look up credentials while navigating. Before using a password, TOTP or passkey, check
 * that the login allows the target and reject a visible mismatch with the expected account.
 */
export async function runSignInFlow(opts: RunSignInOptions): Promise<SignInResult> {
  const startedAt = performance.now();
  const deadline = Date.now() + opts.timeoutMs;
  const steps: string[] = [];
  let vaultMs = 0;

  const vaultPromise = (async () => {
    const t0 = performance.now();
    const secret: LoginSecret = opts.entry
      ? { ...toLoginSummary(opts.entry), password: null, totpSecret: null }
      : await opts.credentialProvider.getLoginSecret(opts.itemId);
    vaultMs = performance.now() - t0;
    return secret;
  })();

  const browserSetupStart = performance.now();
  const browserReadyPromise = (async () => {
    await opts.cdp.connect(opts.url);
    if (opts.url) {
      const current = await opts.cdp.currentUrl().catch(() => "");
      if (current !== new URL(opts.url).href) await opts.cdp.navigate(opts.url, Math.max(3000, deadline - Date.now()));
      steps.push("navigate");
    }
  })();

  const [secret] = await Promise.all([vaultPromise, browserReadyPromise]);
  const initialUrl = await opts.cdp.currentUrl();
  const flow: FlowContext = {
    opts,
    secret,
    expectedAccount: opts.account ?? opts.selectedUsername ?? secret.username,
    target: new URL(opts.url ?? initialUrl),
    deadline,
    provider: "generic",
    steps,
    sensitiveValues: [secret.password, secret.totpSecret],
    identifierOrigins: new Set<string>(),
    triedAgentPasskey: false,
    triedPassword: false,
    triedTotp: false,
    triedAnotherWay: false,
    clickedSignIn: false,
    dismissedNudges: 0,
    performedAuthAction: false,
  };

  const finish = (outcome: FlowOutcome): SignInResult => ({
    ...outcome,
    credential_provider: secret.provider,
    url: sanitizeUri(outcome.url) ?? "",
    passkey: flow.passkey,
    provider: outcome.provider ?? flow.provider,
    message: scrubSecrets(outcome.message, flow.sensitiveValues),
    viewer: opts.viewer,
    steps: flow.steps,
    timing_ms: {
      vault: Math.round(vaultMs),
      browser: Math.round(performance.now() - browserSetupStart),
      total: Math.round(performance.now() - startedAt),
    },
  });

  if (flow.expectedAccount && !accountsMatch(secret.username, flow.expectedAccount)) {
    return finish({ status: "account_mismatch", account: null, verified: "unverified", url: initialUrl, reason: "account_mismatch", message: "Selected credential does not belong to the requested account." });
  }
  if (!matchesSignInSite(flow.target, opts.entry ? toLoginSummary(opts.entry) : secret)) {
    return finish({ status: "origin_mismatch", account: null, verified: "unverified", url: initialUrl, reason: opts.entry ? "rp_id_mismatch" : "origin_mismatch", message: "The credential does not match this site." });
  }
  if (!flow.expectedAccount) {
    return finish({ status: "needs_user_action", account: null, verified: "unverified", url: initialUrl, reason: "missing_username", message: "The saved credential has no account to verify." });
  }
  let lastUrl = initialUrl;
  for (let iteration = 0; iteration < 20 && Date.now() < deadline; iteration++) {
    opts.assertHold();
    const state = await readSignInPage(flow);
    if (!state) break;
    if (state === "retry") {
      await Bun.sleep(100);
      continue;
    }
    lastUrl = state.url;
    const detected = detectProvider(state);
    if (detected !== "generic" || flow.provider === "generic") flow.provider = detected;

    const result = await stepFlow(flow, state);
    if (result === "continue") continue;
    if (result === "idle") {
      const next = await waitForStateChange(opts.cdp, state, flow.expectedAccount, deadline);
      if (stateSignature(next) === stateSignature(state)) break;
      continue;
    }
    return finish(result);
  }

  if (flow.asserted) return finish(passkeyPending(lastUrl, opts.credentialProvider.title));
  return finish({
    status: "needs_user_action",
    account: flow.expectedAccount,
    verified: "unverified",
    url: lastUrl,
    reason: "timeout_or_unrecognized_step",
    message: "Automated sign-in paused before completing. Check the desktop to finish any remaining prompt.",
  });
}
