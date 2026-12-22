/** Login metadata and site matching shared by Nakopass passwords and passkeys. */

export type LoginMethod = "password" | "totp" | "passkey";

/** Non-secret login metadata returned by browser_list_logins across providers. */
export type LoginSummary = {
  provider: string;
  id: string;
  name: string;
  username: string | null;
  uris: string[];
  methods: LoginMethod[];
  passkey_rp_ids?: string[];
};

/** Secret material held strictly in local memory during a single sign-in call. */
export type LoginSecret = {
  provider: string;
  id: string;
  name: string;
  username: string | null;
  password: string | null;
  totpSecret: string | null;
  uris: string[];
};

export type ProviderListResult = {
  logins: LoginSummary[];
  total: number;
  cached: boolean;
  synced_at: number | null;
};

const MAX_RETURNED_LOGINS = 50;

const GOOGLE_SERVICE_HOSTS = new Set([
  "accounts.google.com",
  "calendar.google.com",
  "cloud.google.com",
  "console.cloud.google.com",
  "docs.google.com",
  "drive.google.com",
  "gmail.com",
  "google.com",
  "mail.google.com",
  "meet.google.com",
  "myaccount.google.com",
  "photos.google.com",
  "play.google.com",
  "www.google.com",
  "www.youtube.com",
  "youtu.be",
  "youtube.com",
]);

export function sanitizeUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.origin}${path}`;
  }
  // Hostname-only entries in password managers (e.g. "google.com" or "acme.okta.com").
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:\/[^?#]*)?$/i.test(trimmed)) {
    return trimmed.replace(/[?#].*$/, "");
  }
  const stripped = trimmed.replace(/[?#].*$/, "");
  return stripped || null;
}

export function extractHost(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  if (!parsed || !parsed.hostname) return null;
  return parsed.hostname.toLowerCase();
}

export function baseDomain(host: string): string {
  const clean = host.toLowerCase().replace(/^www\./, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  // Handle common two-label public suffixes (e.g. co.uk, com.au).
  const lastTwo = parts.slice(-2).join(".");
  if (/^(?:co|com|org|net|gov|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

export function isGooglePropertyHost(host: string): boolean {
  const lower = host.toLowerCase();
  return GOOGLE_SERVICE_HOSTS.has(lower) || lower.endsWith(".google.com") || lower.endsWith(".youtube.com");
}

export function scoreLoginMatch(item: LoginSummary, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;
  const queryHost = extractHost(q);
  const queryDomain = queryHost ? baseDomain(queryHost) : null;
  const googleQuery = queryHost ? isGooglePropertyHost(queryHost) : false;

  const hosts = item.uris.map(extractHost).filter((h): h is string => Boolean(h));
  const rpIds = item.passkey_rp_ids ?? [];
  const allHosts = [...hosts, ...rpIds];

  if (queryHost) {
    if (allHosts.some((h) => h === queryHost || h === queryHost.replace(/^www\./, "") || `www.${h}` === queryHost)) {
      return 100;
    }
    if (queryDomain && allHosts.some((h) => baseDomain(h) === queryDomain)) {
      return 80;
    }
    if (googleQuery && allHosts.some((h) => h === "google.com" || h === "accounts.google.com" || h === "www.google.com")) {
      return 70;
    }
  }
  const name = item.name.toLowerCase();
  const username = (item.username ?? "").toLowerCase();
  if (username === q || name === q) return 90;
  if (username.includes(q) || name.includes(q) || item.uris.some((u) => u.toLowerCase().includes(q))) {
    return 50;
  }
  return 0;
}

export function filterLogins(items: readonly LoginSummary[], query?: string): { logins: LoginSummary[]; total: number } {
  if (!query?.trim()) {
    return { logins: items.slice(0, MAX_RETURNED_LOGINS), total: items.length };
  }
  const scored = items
    .map((item) => ({ item, score: scoreLoginMatch(item, query) }))
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return {
    logins: scored.slice(0, MAX_RETURNED_LOGINS).map((entry) => entry.item),
    total: scored.length,
  };
}
