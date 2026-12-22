/** Parse Nako's `<signoff>line</signoff>` tag for the agent and Portal server. */

export const SIGN_OFF_TAG = /\s*<signoff>((?:(?!<\/?signoff>)[\s\S])*?)<\/signoff>\s*/gi;
export const SIGN_OFF_OPEN = /(?:^|\n)\s*(?:<signoff>[^<\n]*|<s(?:i(?:g(?:n(?:o(?:f(?:f)?)?)?)?)?)?)\n?$/i;
const ANY_TAG = /<signoff>[\s\S]*?<\/signoff>/gi;

const squash = (text: string) => text.trim().replace(/\s+/g, " ");

/** A reply without its sign-off tag (or the start of one still streaming), plus the sign-off line. */
export function splitSignOff(text: unknown): [string, string | null] {
  const raw = text ? String(text) : "";
  const found = Array.from(raw.matchAll(SIGN_OFF_TAG), (m) => m[1]!);
  const clean = raw.replace(SIGN_OFF_TAG, "\n\n").replace(SIGN_OFF_OPEN, "").trim();
  const line = found.length ? squash(found.at(-1)!).replace(/^["'` ]+|["'` ]+$/g, "") : "";
  const trimmed = Array.from(line).slice(0, 80).join("");
  return [clean, trimmed || null];
}

export const withoutSignOffForSpeech = (text: string) => text.replace(ANY_TAG, " ");
export const withoutSignOffForOverview = (text: string) => text.replace(ANY_TAG, "");
