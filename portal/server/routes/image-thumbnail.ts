import { closeSync, fstatSync, openSync } from "node:fs";
import { httpError } from "../reply.ts";

// Keep at most 32 MiB of encoded previews. Multiple devices can share a render,
// but opening a long chat shouldn't decode the whole history at once.
const cache = new Map<string, Blob>();
const pending = new Map<string, Promise<Blob | null>>();
const waiting: (() => void)[] = [];
let active = 0;

async function render(fd: number, size: number) {
  if (active >= 2) await new Promise<void>(resolve => waiting.push(resolve));
  else active++;
  try {
    const data = Buffer.from(await Bun.file(fd).slice(0, size).arrayBuffer());
    const image = new Bun.Image(data, { maxPixels: 33_554_432 });
    const { format } = await image.metadata();
    // Leave animation to the client's streaming decoder instead of freezing frame one.
    if (format === "gif" || (format === "png" && data.includes("acTL"))
      || (format === "webp" && data.toString("ascii", 12, 16) === "VP8X" && (data.readUInt8(20) & 2))) return null;
    const blob = await image.resize(512, 512, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 85 }).blob();
    return blob.size && blob.size <= 256 * 1024 ? blob : null;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

async function preview(path: string, maxSize: number) {
  const fd = openSync(path, "r");
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.size > maxSize) return null;
    const key = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const current = pending.get(key);
    if (current) return current;
    if (pending.size >= 128) return null;
    const work = render(fd, Number(file.size));
    pending.set(key, work);
    try {
      const blob = await work;
      if (blob) {
        if (cache.size >= 128) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        cache.set(key, blob);
      }
      return blob;
    } finally {
      pending.delete(key);
    }
  } finally {
    closeSync(fd);
  }
}

export async function imageThumbnail(request: Request, path: string, maxSize: number) {
  const blob = await preview(path, maxSize).catch(() => null);
  if (!blob) throw httpError(404);
  return new Response(request.method === "HEAD" ? null : blob, { headers: {
    "Content-Type": "image/webp", "Content-Length": String(blob.size),
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}
