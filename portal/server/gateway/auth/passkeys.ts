/** CDP WebAuthn virtual authenticator flows for Nako agent passkeys (registration and assertion). */
import { z } from "zod";
import type { SignInCdp } from "./cdp.ts";
import {
  isAllowedPasskeyUrl,
  isValidRpId,
  rpIdMatchesHost,
  type PasskeyEntry,
  type PasskeyStore,
  type PasskeySummary,
  type StoredPasskey,
} from "./passkeys-store.ts";

const CdpWebAuthnCredentialSchema = z.object({
  credentialId: z.string().min(1),
  isResidentCredential: z.boolean().default(true),
  rpId: z.string().optional(),
  privateKey: z.string().min(1),
  userHandle: z.string().optional(),
  signCount: z.number().int().min(0).default(0),
  backupEligibility: z.boolean().optional(),
  backupState: z.boolean().optional(),
  userName: z.string().optional(),
  userDisplayName: z.string().optional(),
});

type CdpWebAuthnCredential = z.infer<typeof CdpWebAuthnCredentialSchema>;

const AddVirtualAuthResultSchema = z.object({
  authenticatorId: z.string().min(1),
});

const GetCredentialsResultSchema = z.object({
  credentials: z.array(CdpWebAuthnCredentialSchema).default([]),
});

const PartialCredentialSchema = z.object({
  signCount: z.number().optional(),
  backupState: z.boolean().optional(),
});

export type PasskeyRegisterResult = {
  status: "registered" | "origin_mismatch" | "timeout" | "failed";
  passkey?: PasskeySummary;
  url: string;
  reason?: string;
  message: string;
};

const VIRTUAL_AUTH_OPTIONS = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
};

export function toAddCredentialParam(record: StoredPasskey): Record<string, unknown> {
  return {
    credentialId: record.credentialId,
    isResidentCredential: record.isResidentCredential,
    rpId: record.rpId,
    privateKey: record.privateKey,
    ...(record.userHandle ? { userHandle: record.userHandle } : {}),
    signCount: record.signCount,
    ...(record.backupEligibility !== undefined ? { backupEligibility: record.backupEligibility } : {}),
    ...(record.backupState !== undefined ? { backupState: record.backupState } : {}),
  };
}

function scrubKey(text: string, keys: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const key of keys) {
    if (key && key.length >= 6) out = out.replaceAll(key, "[REDACTED]");
  }
  return out;
}

// The Nakopass extension holds passkey requests for a click. Let them reach the virtual authenticator
// instead, including one already waiting on the page and any made after the next navigation.
const NATIVE_ON = `globalThis[Symbol.for("nako.pk.native")] = true; window.dispatchEvent(new Event("nakopass:native"));`;
const NATIVE_OFF = `delete globalThis[Symbol.for("nako.pk.native")];`;
const ScriptSchema = z.object({ identifier: z.string() });

export async function withVirtualAuthenticator<T>(
  cdp: SignInCdp,
  assertHold: () => void,
  fn: (authenticatorId: string) => Promise<T>,
): Promise<T> {
  assertHold();
  await cdp.cdp("WebAuthn.enable", { enableUI: false });
  let authenticatorId: string | null = null;
  let script: string | undefined;
  try {
    const added = AddVirtualAuthResultSchema.parse(
      await cdp.cdp("WebAuthn.addVirtualAuthenticator", { options: VIRTUAL_AUTH_OPTIONS }),
    );
    authenticatorId = added.authenticatorId;
    script = ScriptSchema.safeParse(await cdp.cdp("Page.addScriptToEvaluateOnNewDocument", { source: NATIVE_ON })).data?.identifier;
    return await fn(authenticatorId);
  } finally {
    if (script) await cdp.cdp("Page.removeScriptToEvaluateOnNewDocument", { identifier: script }, { ignoreAbort: true, timeoutMs: 3000 }).catch(() => undefined);
    await cdp.cdp("Runtime.evaluate", { expression: NATIVE_OFF }, { ignoreAbort: true, timeoutMs: 3000 }).catch(() => undefined);
    if (authenticatorId) {
      await cdp.cdp("WebAuthn.removeVirtualAuthenticator", { authenticatorId }, { ignoreAbort: true, timeoutMs: 3000 }).catch(() => undefined);
    }
    await cdp.cdp("WebAuthn.disable", {}, { ignoreAbort: true, timeoutMs: 3000 }).catch(() => undefined);
  }
}

async function readStoredCredential(
  cdp: SignInCdp,
  authenticatorId: string,
  credentialId: string,
): Promise<CdpWebAuthnCredential | undefined> {
  const list = GetCredentialsResultSchema.parse(
    await cdp.cdp("WebAuthn.getCredentials", { authenticatorId }),
  );
  return list.credentials.find((c) => c.credentialId === credentialId);
}

/**
 * Briefly load one stored Nako passkey into a virtual authenticator, run `trigger` to initiate
 * assertion, wait until Chrome asserts it, persist updated signCount, and remove the authenticator.
 */
export async function assertStoredPasskey(opts: {
  cdp: SignInCdp;
  store: PasskeyStore;
  entry: PasskeyEntry;
  deadline: number;
  assertHold: () => void;
  // False means the site advanced to another factor without a passkey prompt.
  trigger: (isAsserted: () => boolean) => Promise<string | null | false>;
}): Promise<{ asserted: true; passkey?: PasskeySummary } | { asserted: false; triggerError?: string }> {
  const { record } = opts.entry;
  const state = {
    asserted: false,
    signCount: record.signCount,
    backupState: record.backupState,
    triggerError: null as string | null,
  };
  const noteCredential = (cred?: { signCount?: number; backupState?: boolean }) => {
    if (!cred) return;
    state.signCount = Math.max(state.signCount, cred.signCount ?? 0);
    if (cred.backupState !== undefined) state.backupState = cred.backupState;
  };

  await withVirtualAuthenticator(opts.cdp, opts.assertHold, async (authenticatorId) => {
    const off = opts.cdp.onEvent("WebAuthn.credentialAsserted", (params) => {
      if (params.authenticatorId !== authenticatorId) return;
      state.asserted = true;
      const parsed = PartialCredentialSchema.safeParse(params.credential);
      if (parsed.success) noteCredential(parsed.data);
    });
    try {
      opts.assertHold();
      await opts.cdp.cdp("WebAuthn.addCredential", {
        authenticatorId,
        credential: toAddCredentialParam(record),
      });
      await opts.cdp.cdp("Runtime.evaluate", { expression: NATIVE_ON });

      const triggerError = await opts.trigger(() => state.asserted);
      if (triggerError === false && !state.asserted) return;
      if (triggerError) {
        state.triggerError = triggerError;
        return;
      }

      while (!state.asserted && Date.now() < opts.deadline) {
        opts.assertHold();
        const found = await readStoredCredential(opts.cdp, authenticatorId, record.credentialId);
        if (found && found.signCount > record.signCount) {
          state.asserted = true;
          noteCredential(found);
          break;
        }
        await Bun.sleep(150);
      }

      if (state.asserted) {
        await Bun.sleep(200);
        noteCredential(await readStoredCredential(opts.cdp, authenticatorId, record.credentialId));
      }
    } finally {
      off();
    }
  });

  if (state.triggerError) return { asserted: false, triggerError: state.triggerError };
  if (!state.asserted) return { asserted: false };
  const updated = opts.store.updateSignCount(opts.entry.name, state.signCount, state.backupState) ?? undefined;
  return { asserted: true, passkey: updated };
}

export async function triggerElement(
  cdp: SignInCdp,
  kind: "register" | "signin",
  selector?: string,
  clickText?: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (selector) {
    const clicked = await cdp.clickSelector(selector);
    return clicked ? { ok: true } : { ok: false, message: `No visible element matched selector ${selector}.` };
  }
  if (clickText) {
    const res = await cdp.clickText(clickText);
    if (res.clicked) return { ok: true };
    return {
      ok: false,
      message: res.ambiguous
        ? `Multiple visible buttons matched "${clickText}"; pass a more specific selector.`
        : `No visible button matched "${clickText}".`,
    };
  }
  const clicked = await cdp.clickAutoPasskeyButton(kind);
  return clicked
    ? { ok: true }
    : { ok: false, message: `No single passkey ${kind === "register" ? "registration" : "sign-in"} button found; pass selector or click_text.` };
}

async function waitForPageSettle(cdp: SignInCdp, previousUrl: string, maxMs: number): Promise<string> {
  const end = Date.now() + maxMs;
  let lastUrl = previousUrl;
  while (Date.now() < end) {
    await Bun.sleep(150);
    try {
      const url = await cdp.currentUrl();
      const ready = await cdp.evalString("document.readyState");
      if (url !== previousUrl && ready === "complete") return url;
      lastUrl = url;
    } catch {
      /* navigation in flight */
    }
  }
  return cdp.currentUrl().catch(() => lastUrl);
}

export async function registerPasskeyFlow(opts: {
  cdp: SignInCdp;
  store: PasskeyStore;
  url?: string;
  selector?: string;
  clickText?: string;
  account?: string;
  name?: string;
  label: string;
  timeoutMs: number;
  assertHold: () => void;
}): Promise<PasskeyRegisterResult> {
  const deadline = Date.now() + opts.timeoutMs;
  await opts.cdp.connect(opts.url);
  if (opts.url) {
    const current = await opts.cdp.currentUrl().catch(() => "");
    const target = URL.parse(opts.url)?.href ?? opts.url;
    if (current !== target) await opts.cdp.navigate(opts.url, Math.max(3000, deadline - Date.now()));
  }

  const liveUrl = await opts.cdp.currentUrl();
  const allowed = isAllowedPasskeyUrl(liveUrl);
  if (!allowed.ok) {
    return { status: "origin_mismatch", url: liveUrl, reason: "disallowed_origin", message: allowed.reason };
  }
  const triggerOrigin = allowed.url.origin;
  const triggerHost = allowed.url.hostname.toLowerCase();

  const capture: { cred: CdpWebAuthnCredential | null; triggerError: string | null } = { cred: null, triggerError: null };

  try {
    await withVirtualAuthenticator(opts.cdp, opts.assertHold, async (authenticatorId) => {
      const off = opts.cdp.onEvent("WebAuthn.credentialAdded", (params) => {
        if (params.authenticatorId !== authenticatorId) return;
        const parsed = CdpWebAuthnCredentialSchema.safeParse(params.credential);
        if (parsed.success) capture.cred = parsed.data;
      });
      try {
        opts.assertHold();
        const triggered = await triggerElement(opts.cdp, "register", opts.selector, opts.clickText);
        if (!triggered.ok) {
          await Bun.sleep(300);
          if (!capture.cred) {
            capture.triggerError = triggered.message;
            return;
          }
        }
        while (!capture.cred && Date.now() < deadline) {
          opts.assertHold();
          const list = GetCredentialsResultSchema.parse(
            await opts.cdp.cdp("WebAuthn.getCredentials", { authenticatorId }),
          );
          if (list.credentials.length > 0) {
            capture.cred = list.credentials[0] ?? null;
            break;
          }
          await Bun.sleep(150);
        }
        if (capture.cred) {
          const list = GetCredentialsResultSchema.parse(
            await opts.cdp.cdp("WebAuthn.getCredentials", { authenticatorId }),
          );
          const fresh = list.credentials.find((c) => c.credentialId === capture.cred?.credentialId) ?? list.credentials[0];
          if (fresh) capture.cred = fresh;
        }
      } finally {
        off();
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "failed", url: liveUrl, reason: "cdp_error", message: scrubKey(msg, [capture.cred?.privateKey]) };
  }

  if (capture.triggerError) {
    return { status: "failed", url: liveUrl, reason: "trigger_not_found", message: capture.triggerError };
  }
  if (!capture.cred) {
    return {
      status: "timeout",
      url: await opts.cdp.currentUrl().catch(() => liveUrl),
      reason: "registration_timeout",
      message: "Timed out waiting for the site to register a passkey.",
    };
  }

  const cred = capture.cred;
  const rpId = (cred.rpId ?? triggerHost).trim().toLowerCase();
  if (!isValidRpId(rpId) || !rpIdMatchesHost(rpId, triggerHost)) {
    return {
      status: "origin_mismatch",
      url: liveUrl,
      reason: "rp_id_mismatch",
      message: `Refused to store passkey: RP ID "${rpId}" does not match page host "${triggerHost}".`,
    };
  }

  const summary = opts.store.save({
    name: opts.name,
    rpId,
    origin: triggerOrigin,
    account: opts.account ?? cred.userName ?? null,
    label: opts.label,
    credentialId: cred.credentialId,
    privateKey: cred.privateKey,
    userHandle: cred.userHandle ?? null,
    isResidentCredential: Boolean(cred.isResidentCredential),
    signCount: cred.signCount ?? 0,
    backupEligibility: cred.backupEligibility,
    backupState: cred.backupState,
    userName: cred.userName,
    userDisplayName: cred.userDisplayName,
  });

  const finalUrl = await waitForPageSettle(opts.cdp, liveUrl, 1200);
  return {
    status: "registered",
    passkey: summary,
    url: finalUrl,
    message: `Saved passkey ${summary.name} for ${summary.rp_id}${summary.account ? ` (${summary.account})` : ""}.`,
  };
}
