/** What a tool call was, in a form short enough to keep on its trace span and specific enough to group and search by. */

const DETAIL_LIMIT = 500;
/** The argument that says what a call did, most telling first. */
const TELLING = ["command", "CommandLine", "path", "Path", "file_path", "url", "urls", "query", "queries", "pattern", "name", "action", "title"];

function short(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT - 1)}…` : text;
}

export type CallDetail = { detail?: string; timeoutS?: number; background?: boolean };

export function callDetail(name: string, args: unknown): CallDetail {
  if (/^google_(drive|gmail|calendar)_/.test(name)) return {};
  if (!args || typeof args !== "object") return {};
  const a = args as Record<string, unknown>;
  if (name === "tool_call" && Array.isArray(a.calls)) {
    const inner = (a.calls as Array<{ name?: unknown; arguments?: unknown }>).map((call) => {
      const detail = typeof call?.name === "string" ? callDetail(call.name, call.arguments).detail : undefined;
      return detail ? `${String(call.name)}: ${detail}` : String(call?.name ?? "");
    });
    return { detail: short(inner.join(" | ")) };
  }
  const out: CallDetail = {};
  if (name === "skill_view" && typeof a.name === "string") out.detail = short(a.file_path ? `${a.name}/${String(a.file_path)}` : a.name);
  else if (name === "process_manage") out.detail = short([a.action, a.session_id].filter(Boolean).join(" "));
  else {
    const key = TELLING.find((k) => a[k] !== undefined && a[k] !== "");
    if (key) out.detail = short(a[key]);
  }
  if (typeof a.timeout === "number") out.timeoutS = a.timeout;
  if (a.background === true) out.background = true;
  return out;
}

/** The exit code a shell result reported, when it has one. */
export function exitCodeOf(value: unknown): number | undefined {
  const code = value && typeof value === "object" ? (value as { exit_code?: unknown }).exit_code : undefined;
  return typeof code === "number" ? code : undefined;
}
