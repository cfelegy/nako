import { createHash } from "node:crypto";
import { mkdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MAX_IMAGE_BASE64_BYTES, sniffImageType } from "../tools/vision.ts";
import type { SessionRow } from "../db/schemas.ts";
import type { InboundFile } from "./runtime.ts";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;

// Only local decoding can supply prompt images. RPC and handover metadata can't.
const prepared = new WeakMap<InboundFile, string | null>();

function checkSize(files: InboundFile[], count = 0, bytes = 0) {
  if (count + files.length > MAX_UPLOAD_FILES) throw new Error("Too many files");
  for (const file of files) {
    if (!(file.data instanceof Uint8Array) || !file.data.length || !file.filename?.trim()) throw new Error("Invalid upload");
    bytes += file.data.length;
    if (bytes > MAX_UPLOAD_BYTES) throw new Error("Files exceed 25 MiB");
  }
  return bytes;
}

export async function prepareTeamUploads(files: InboundFile[]) {
  checkSize(files);
  for (const file of files) {
    if (prepared.has(file)) continue;
    if (!sniffImageType(file.data)) {
      if (/^image\//i.test(file.content_type ?? "") || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.filename)) throw new Error("Invalid image");
      prepared.set(file, null);
      continue;
    }
    const image = await new Bun.Image(file.data, { maxPixels: 24_000_000 })
      .resize(1800, 1800, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBase64();
    if (!image || image.length > MAX_IMAGE_BASE64_BYTES) throw new Error("Invalid image");
    prepared.set(file, image);
  }
}

// A handoff changes the session ID but not the member or the Portal chat.
export function teamUploadRoot(home: string, session: SessionRow) {
  if (session.source !== "portal") {
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(session.id)) throw new Error("Invalid chat");
    return resolve(home, "team-uploads", session.id);
  }
  if (!session.chat_id) throw new Error("Invalid chat");
  const key = createHash("sha256").update(JSON.stringify([session.account_id, session.chat_id])).digest("hex");
  return resolve(home, "team-uploads", key);
}

/** Only this turn's files count toward limits or qualify for sharing. */
export class TeamUploads {
  readonly paths: string[] = [];
  // Keep originals for non-image uploads on the initiating message only, never later steers.
  readonly inputs: InboundFile[] = [];
  // A relay can use only the locally decoded snapshot, never a mutable file or a steer.
  initialImage?: string;
  #initial = true;
  readonly #dirs = new Set<string>();
  #bytes = 0;

  constructor(readonly root: string) {}

  save(text: string, files: InboundFile[]) {
    const bytes = checkSize(files, this.#dirs.size, this.#bytes);
    const images = [];
    const content = [text];
    const paths: string[] = [];
    try {
      for (const file of files) {
        const base64 = prepared.get(file);
        if (base64 === undefined) throw new Error("Unverified upload");
        if (base64) images.push({ type: "image", mimeType: "image/jpeg", base64 });
        const name = file.filename.trim().replace(/[^a-zA-Z0-9_. -]/g, "_").replace(/^[.-]/, "_").slice(0, 120).trimEnd();
        if (this.#initial && !base64) this.inputs.push({ filename: name, data: file.data });
        const id = crypto.randomUUID();
        const dir = resolve(this.root, id);
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        mkdirSync(dir, { mode: 0o700 });
        const path = resolve(dir, name);
        paths.push(path);
        writeFileSync(path, file.data, { flag: "wx", mode: 0o600 });
        content.push(`[uploaded: /inputs/${id}/${name}]`);
      }
    } catch {
      for (const path of paths) rmSync(dirname(path), { recursive: true, force: true });
      throw new Error("Upload failed");
    }
    if (this.#initial && files.length === 1) this.initialImage = images[0]?.base64;
    this.#initial = false;
    for (const path of paths) this.#dirs.add(dirname(path));
    this.paths.push(...paths);
    this.#bytes = bytes;
    return { content: content.filter(Boolean).join("\n"), promptImages: images.length || text.includes("[Image attached at:") ? JSON.stringify(images) : null };
  }

  cleanup() {
    for (const dir of this.#dirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { console.warn("Failed to remove temporary upload"); }
    }
    if (this.#dirs.size) {
      try { rmdirSync(this.root); } catch { /* Another turn may be using this session. */ }
    }
  }
}
