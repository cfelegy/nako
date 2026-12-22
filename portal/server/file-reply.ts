import { statSync } from "node:fs";

function date(value: string | null) {
  // HTTP dates, not numeric strings or entity tags (notably on If-Range).
  return value && /[a-z]{3}/i.test(value) && !value.includes('"') ? Date.parse(value) : NaN;
}

function tags(value: string | null) {
  if (value === "*") return [value];
  const found: string[] = [];
  const pattern = /(?:W\/)?"[!#-~\x80-\xff]*"\s*(?:,\s*|$)/gy;
  for (let match; (match = pattern.exec(value ?? ""));) found.push(match[0].trim().replace(/,\s*$/, ""));
  return found;
}

function range(value: string, size: number): [number, number] | null {
  const parts = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const limit = BigInt(size);
  const [left, right] = [parts[1]!, parts[2]!];
  const last = right === "" ? 0n : BigInt(right);
  let start = left === "" ? limit - last : BigInt(left);
  let end = limit;
  if (left === "" && last === 0n) start = 0n;
  if (left !== "" && right !== "" && last < limit) end = last + 1n;
  if (start < 0n) start = 0n;
  return start >= end ? null : [Number(start), Number(end)];
}

/** Serve a cached file with HTTP preconditions, cache validation and single byte ranges. */
export function fileReply(request: Request, path: string, headers: Headers) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return new Response(null, { status: 404, headers });
  const size = Number(stat.size);
  const modified = Number(stat.mtimeNs) / 1_000_000;
  const etag = `"${stat.mtimeNs.toString(16)}-${stat.size.toString(16)}"`;
  const get = (name: string) => request.headers.get(name);
  const ifMatch = tags(get("If-Match"));
  if (ifMatch.length ? !ifMatch.includes("*") && !ifMatch.includes(etag) : modified > date(get("If-Unmodified-Since"))) {
    return new Response(null, { status: 412, headers });
  }
  const ifNoneMatch = tags(get("If-None-Match"));
  const notModified = ifNoneMatch.length
    ? ifNoneMatch.some((tag) => tag === "*" || tag.replace(/^W\//, "") === etag)
    : modified <= date(get("If-Modified-Since"));
  const validators = new Headers(headers);
  validators.set("ETag", etag);
  validators.set("Last-Modified", new Date(Math.ceil(modified / 1000) * 1000).toUTCString());
  if (notModified) return new Response(null, { status: 304, headers: validators });

  const requested = get("Range");
  const partial = requested !== null && !(date(get("If-Range")) < modified);
  const slice: [number, number] | null = partial ? range(requested, size) : [0, size];
  if (!slice) {
    headers.set("Content-Range", `bytes */${size}`);
    // A direct stream preserves the empty chunked response instead of Bun sending Content-Length: 0.
    const source: Bun.DirectUnderlyingSource<Uint8Array> = { type: "direct", async pull(controller) { await controller.flush(); controller.close(); } };
    return new Response(new ReadableStream(source as unknown as UnderlyingSource<Uint8Array>), { status: 416, headers });
  }
  const [start, end] = slice;
  validators.set("Accept-Ranges", "bytes");
  validators.set("Content-Length", String(end - start));
  if (partial) validators.set("Content-Range", `bytes ${start}-${end - 1}/${size}`);
  let body = request.method === "HEAD" || start === end ? null : Bun.file(path).slice(start, end).stream();
  // Bun otherwise handles the Range header itself on a 200 file response.
  if (body && requested !== null && !partial) body = body.pipeThrough(new TransformStream());
  return new Response(body, { status: partial ? 206 : 200, headers: validators });
}
