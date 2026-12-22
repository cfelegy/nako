import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveDocStoreRoot } from "../../../../agent/src/docs/index-reader.ts";
import { HttpStatusError, type FetchLike } from "./http.ts";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const DOC_MIME = "application/vnd.google-apps.document";
export const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
export const SLIDES_MIME = "application/vnd.google-apps.presentation";
export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const PDF_MIME = "application/pdf";

export const DRIVE_META_FIELDS =
  "id,name,mimeType,parents,owners(emailAddress,displayName)," +
  "modifiedTime,version,headRevisionId,lastModifyingUser(emailAddress,displayName)," +
  "webViewLink,exportLinks,md5Checksum,size,trashed";

export type DriveFileMeta = {
  sharedWithMeTime?: string;
  driveId?: string;
  id: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  owners?: Array<{ emailAddress?: string; displayName?: string }>;
  lastModifyingUser?: { emailAddress?: string; displayName?: string };
  modifiedTime?: string;
  version?: string | number;
  headRevisionId?: string;
  webViewLink?: string;
  exportLinks?: Record<string, string>;
  md5Checksum?: string;
  size?: string | number;
  trashed?: boolean;
};

export type DriveChange = {
  changeType?: string;
  fileId?: string;
  removed?: boolean;
  file?: DriveFileMeta;
};

export type DriveChangesPage = {
  changes?: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
};

export type SpreadsheetMeta = {
  spreadsheetId?: string;
  properties?: { title?: string };
  sheets?: Array<{
    properties?: {
      sheetId?: number | string;
      title?: string;
      gridProperties?: { rowCount?: number; columnCount?: number };
    };
  }>;
};

export type ValueRange = {
  range?: string;
  values?: unknown[][];
};

export type DriveCommentAuthor = { displayName?: string; me?: boolean };

export type DriveCommentReply = {
  id: string;
  author?: DriveCommentAuthor;
  content?: string;
  action?: string;
  createdTime?: string;
  modifiedTime?: string;
  deleted?: boolean;
};

export type DriveComment = DriveCommentReply & {
  quotedFileContent?: { value?: string };
  resolved?: boolean;
  replies?: DriveCommentReply[];
};

const COMMENT_FIELDS = "id,author(displayName,me),content,createdTime,modifiedTime,deleted";

export interface GoogleBackend {
  apiCalls: number;
  getFileMeta(fileId: string): Promise<DriveFileMeta>;
  listFolderChildren(folderId: string): Promise<DriveFileMeta[]>;
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
  getDocument(docId: string): Promise<Record<string, unknown>>;
  exportDocMarkdown(fileId: string): Promise<string>;
  exportPresentationPptx(fileId: string): Promise<Uint8Array>;
  exportPresentationPdf?(fileId: string, exportUrl?: string): Promise<Uint8Array>;
  getSpreadsheetMeta(sheetId: string): Promise<SpreadsheetMeta>;
  batchGetSheetValues(sheetId: string, ranges: string[], valueRenderOption?: "FORMATTED_VALUE" | "FORMULA"): Promise<ValueRange[]>;
  downloadFileBytes(fileId: string): Promise<Uint8Array>;
}

const RATE_LIMIT_REASONS = [
  "ratelimitexceeded",
  "userratelimitexceeded",
  "sharingratelimitexceeded",
  "quotaexceeded",
  "toomanyrequests",
];

function classifyRetryableError(err: unknown): { retryable: boolean; retryAfterSeconds: number | null } {
  if (!(err instanceof HttpStatusError)) return { retryable: false, retryAfterSeconds: null };
  if (err.status === 429 || err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504) {
    return { retryable: true, retryAfterSeconds: err.retryAfterSeconds };
  }
  if (err.status === 403) {
    const lowered = `${err.body} ${err.message}`.toLowerCase();
    if (RATE_LIMIT_REASONS.some((r) => lowered.includes(r))) {
      return { retryable: true, retryAfterSeconds: err.retryAfterSeconds };
    }
  }
  return { retryable: false, retryAfterSeconds: null };
}

export function inaccessibleDriveItem(error: unknown): boolean {
  return error instanceof HttpStatusError && (error.status === 404 || (error.status === 403 && !classifyRetryableError(error).retryable));
}

export async function retryGoogleCall<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    jitterFn?: (min: number, max: number) => number;
  } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? 6;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const sleepFn = options.sleepFn ?? ((ms: number) => Bun.sleep(ms));
  const jitterFn = options.jitterFn ?? ((min: number, max: number) => min + Math.random() * (max - min));

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const { retryable, retryAfterSeconds } = classifyRetryableError(err);
      if (!retryable || attempt >= maxRetries) throw err;
      const baseMs = retryAfterSeconds !== null ? retryAfterSeconds * 1000 : Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delayMs = Math.max(0, baseMs * jitterFn(0.8, 1.2));
      await sleepFn(delayMs);
      attempt += 1;
    }
  }
}

const ACCOUNT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/;
const SIDECAR_SUFFIXES = [".pending.json", ".client.json"];

export function validateGoogleAccount(name: string | null | undefined): string | null {
  if (!name || name === "default") return null;
  if (!ACCOUNT_NAME_RE.test(name) || SIDECAR_SUFFIXES.some((s) => name.endsWith(s))) {
    throw new Error(`Invalid Google account name "${name}"`);
  }
  return name;
}

export function googleTokenPath(rootHome: string, account: string | null | undefined): string {
  const acct = validateGoogleAccount(account);
  return acct === null ? join(rootHome, "google_token.json") : join(rootHome, "google_tokens", `${acct}.json`);
}

export function googleClientSecretPath(rootHome: string, account: string | null | undefined): string {
  const shared = join(rootHome, "google_client_secret.json");
  const acct = validateGoogleAccount(account);
  if (acct === null) return shared;
  const own = join(rootHome, "google_tokens", `${acct}.client.json`);
  return existsSync(own) ? own : shared;
}

type StoredGoogleToken = {
  token?: string;
  access_token?: string;
  refresh_token?: string;
  token_uri?: string;
  client_id?: string;
  client_secret?: string;
  expiry?: string;
  [key: string]: unknown;
};

function readClientFallback(rootHome: string, account: string | null | undefined): { client_id?: string; client_secret?: string; token_uri?: string } {
  const path = googleClientSecretPath(rootHome, account);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const inner = (raw.installed ?? raw.web ?? raw) as Record<string, unknown>;
    return {
      client_id: typeof inner.client_id === "string" ? inner.client_id : undefined,
      client_secret: typeof inner.client_secret === "string" ? inner.client_secret : undefined,
      token_uri: typeof inner.token_uri === "string" ? inner.token_uri : undefined,
    };
  } catch {
    return {};
  }
}

function parseRetryAfter(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

const DEFAULT_GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const TOKEN_REFRESH_SKEW_MS = 60_000;

function safeGoogleExportUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    if (u.hostname !== "docs.google.com" && u.hostname !== "www.googleapis.com") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function isPdfHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

export class RealGoogleBackend implements GoogleBackend {
  apiCalls = 0;
  readonly #rootHome: string;
  readonly #account: string | null;
  readonly #fetch: FetchLike;
  readonly #sleepFn: ((ms: number) => Promise<void>) | undefined;
  readonly #now: () => number;
  #cachedAccessToken: string | null = null;
  #cachedExpiryMs: number | null = null;

  constructor(
    rootHome: string,
    account: string | null | undefined = "work",
    options: { fetch?: FetchLike; sleepFn?: (ms: number) => Promise<void>; now?: () => number } = {},
  ) {
    this.#rootHome = rootHome;
    this.#account = validateGoogleAccount(account);
    this.#fetch = options.fetch ?? fetch;
    this.#sleepFn = options.sleepFn;
    this.#now = options.now ?? (() => Date.now());
  }

  get tokenPath(): string {
    return googleTokenPath(this.#rootHome, this.#account);
  }

  #readTokenFile(): StoredGoogleToken {
    if (!existsSync(this.tokenPath)) {
      throw new Error(`Google OAuth token file not found at ${this.tokenPath}`);
    }
    return JSON.parse(readFileSync(this.tokenPath, "utf8")) as StoredGoogleToken;
  }

  #writeTokenFile(data: StoredGoogleToken): void {
    mkdirSync(dirname(this.tokenPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.tokenPath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.tokenPath);
  }

  async #refreshAccessToken(stored: StoredGoogleToken, refreshToken: string): Promise<string> {
    const fallback = readClientFallback(this.#rootHome, this.#account);
    const clientId = (stored.client_id ?? fallback.client_id ?? "").trim();
    const clientSecret = (stored.client_secret ?? fallback.client_secret ?? "").trim();
    const tokenUri = (stored.token_uri ?? fallback.token_uri ?? DEFAULT_GOOGLE_TOKEN_URI).trim();
    if (!clientId) throw new Error(`Cannot refresh Google token at ${this.tokenPath}: missing client_id`);

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    });
    if (clientSecret) form.set("client_secret", clientSecret);

    const res = await this.#fetch(tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new HttpStatusError(`Google OAuth refresh failed (${res.status}): ${text.slice(0, 300)}`, {
        status: res.status,
        body: text,
        retryAfterSeconds: parseRetryAfter(res.headers),
      });
    }
    const refreshed = JSON.parse(text) as { access_token?: string; expires_in?: number; refresh_token?: string };
    const newAccess = (refreshed.access_token ?? "").trim();
    if (!newAccess) throw new Error(`Google OAuth refresh response did not include access_token`);

    const nextExpiryMs = typeof refreshed.expires_in === "number" && refreshed.expires_in > 0 ? this.#now() + refreshed.expires_in * 1000 : null;
    const updated: StoredGoogleToken = {
      ...stored,
      token: newAccess,
      ...(refreshed.refresh_token ? { refresh_token: refreshed.refresh_token } : {}),
      ...(nextExpiryMs !== null ? { expiry: new Date(nextExpiryMs).toISOString() } : {}),
    };
    this.#writeTokenFile(updated);
    this.#cachedAccessToken = newAccess;
    this.#cachedExpiryMs = nextExpiryMs;
    return newAccess;
  }

  async #accessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.#cachedAccessToken && this.#cachedExpiryMs !== null && this.#cachedExpiryMs - TOKEN_REFRESH_SKEW_MS > this.#now()) {
      return this.#cachedAccessToken;
    }

    const stored = this.#readTokenFile();
    const current = (stored.token ?? stored.access_token ?? "").trim();
    const expiryMs = stored.expiry ? Date.parse(stored.expiry) : Number.NaN;
    const expired = Number.isFinite(expiryMs) && expiryMs - TOKEN_REFRESH_SKEW_MS <= this.#now();

    if (!forceRefresh && current && !expired) {
      this.#cachedAccessToken = current;
      this.#cachedExpiryMs = Number.isFinite(expiryMs) ? expiryMs : null;
      return current;
    }

    const refreshToken = (stored.refresh_token ?? "").trim();
    if (!refreshToken) {
      if (!forceRefresh && current) return current;
      throw new Error(`Google OAuth token at ${this.tokenPath} is expired and has no refresh_token`);
    }

    return this.#refreshAccessToken(stored, refreshToken);
  }

  async #request(url: string, options: { accept?: string; method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Response> {
    return retryGoogleCall(
      async () => {
        const exec = async (forceRefresh: boolean): Promise<Response> => {
          this.apiCalls += 1;
          const token = await this.#accessToken(forceRefresh);
          return this.#fetch(url, {
            method: options.method ?? "GET",
            signal: options.signal,
            body: options.body instanceof Blob ? options.body : JSON.stringify(options.body),
            headers: {
              ...(options.body ? { "Content-Type": options.body instanceof Blob ? options.body.type : "application/json" } : {}),
              Authorization: `Bearer ${token}`,
              ...(options.accept ? { Accept: options.accept } : {}),
            },
          });
        };

        let res = await exec(false);
        if (res.status === 401) {
          res = await exec(true);
        }
        if (!res.ok) {
          const body = await res.text();
          throw new HttpStatusError(`Google API error ${res.status} for ${new URL(url).pathname}: ${body.slice(0, 300)}`, {
            status: res.status,
            body,
            retryAfterSeconds: parseRetryAfter(res.headers),
          });
        }
        return res;
      },
      { sleepFn: this.#sleepFn, ...(options.signal ? { maxRetries: 0 } : {}) },
    );
  }

  /** Fixed work services only. Never automatically retry a batch after a lost response. */
  async documentRequest(service: "drive" | "docs" | "sheets", path: string, signal: AbortSignal, body?: object, method: "GET" | "POST" | "PATCH" = body ? "POST" : "GET"): Promise<unknown> {
    if (this.#account !== "work") throw Error();
    const base = body instanceof Blob ? "www.googleapis.com/upload/drive/v3/files" : service === "drive" ? "www.googleapis.com/drive/v3/files" :
      service === "docs" ? "docs.googleapis.com/v1/documents" : "sheets.googleapis.com/v4/spreadsheets";
    const response = await this.#request(`https://${base}${path.startsWith("?") ? "" : "/"}${path}`, { method, body, signal });
    return JSON.parse((await this.#documentBytes(response)).toString("utf8"));
  }

  async downloadWorkFile(id: string, signal: AbortSignal, format?: string) {
    if (this.#account !== "work") throw Error();
    const suffix = format ? `/export?mimeType=${encodeURIComponent(format)}` : "?alt=media&supportsAllDrives=true";
    return this.#documentBytes(await this.#request(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}${suffix}`, { signal }));
  }

  async #documentBytes(response: Response) {
    if (!response.body) throw Error();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) throw Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /** Event calls retry on the listener's next pass, not inside a stopped long poll. */
  async eventRequest<T>(service: "workspaceevents" | "pubsub", path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
    const res = await this.#request(`https://${service}.googleapis.com/v1/${path}`, { method, body, signal });
    return (await res.json()) as T;
  }

  async #getJson<T>(url: string): Promise<T> {
    const res = await this.#request(url, { accept: "application/json" });
    return (await res.json()) as T;
  }

  async getFileMeta(fileId: string): Promise<DriveFileMeta> {
    const params = new URLSearchParams({ fields: DRIVE_META_FIELDS, supportsAllDrives: "true" });
    return this.#getJson<DriveFileMeta>(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`);
  }

  async listFolderChildren(folderId: string): Promise<DriveFileMeta[]> {
    const out: DriveFileMeta[] = [];
    let pageToken: string | undefined;
    while (true) {
      const params = new URLSearchParams({
        q: `'${folderId.replaceAll("'", "\\'")}' in parents and trashed = false`,
        fields: `nextPageToken,files(${DRIVE_META_FIELDS})`,
        pageSize: "100",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await this.#getJson<{ files?: DriveFileMeta[]; nextPageToken?: string }>(
        `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      );
      out.push(...(res.files ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  async sharedDriveIds(): Promise<string[]> {
    const ids: string[] = [];
    const query = new URLSearchParams({ fields: "nextPageToken,drives(id)", pageSize: "100" });
    for (;;) {
      const page = await this.#getJson<{ drives?: { id: string }[]; nextPageToken?: string }>(`https://www.googleapis.com/drive/v3/drives?${query}`);
      for (const drive of page.drives ?? []) ids.push(drive.id);
      if (!page.nextPageToken) return ids;
      query.set("pageToken", page.nextPageToken);
    }
  }

  async sharedWithMe(): Promise<DriveFileMeta[]> {
    const files: DriveFileMeta[] = [];
    const query = new URLSearchParams({
      q: "sharedWithMe and trashed = false", fields: "nextPageToken,files(id,mimeType,driveId)", pageSize: "1000",
      supportsAllDrives: "true", includeItemsFromAllDrives: "true",
    });
    for (;;) {
      const page = await this.#getJson<{ files?: DriveFileMeta[]; nextPageToken?: string }>(`https://www.googleapis.com/drive/v3/files?${query}`);
      files.push(...(page.files ?? []));
      if (!page.nextPageToken) return files;
      query.set("pageToken", page.nextPageToken);
    }
  }

  async getStartPageToken(driveId?: string): Promise<string> {
    const query = new URLSearchParams({ supportsAllDrives: "true" });
    if (driveId) query.set("driveId", driveId);
    const res = await this.#getJson<{ startPageToken: string }>(
      `https://www.googleapis.com/drive/v3/changes/startPageToken?${query}`,
    );
    return res.startPageToken;
  }

  async watchChanges(pageToken: string, channel: { address: string; id: string; token: string; expiration: string }, signal: AbortSignal) {
    const params = new URLSearchParams({ pageToken, spaces: "drive", supportsAllDrives: "true", includeItemsFromAllDrives: "true" });
    const response = await this.#request(`https://www.googleapis.com/drive/v3/changes/watch?${params}`, {
      method: "POST", body: { ...channel, type: "web_hook" }, signal,
    });
    return await response.json() as { id: string; resourceId: string; expiration: string };
  }

  async listChanges(pageToken: string, driveId?: string): Promise<DriveChangesPage> {
    const params = new URLSearchParams({
      pageToken,
      spaces: "drive",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
      includeRemoved: "true",
      pageSize: "200",
      fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(sharedWithMeTime,driveId,${DRIVE_META_FIELDS}))`,
    });
    if (driveId) params.set("driveId", driveId);
    return this.#getJson<DriveChangesPage>(`https://www.googleapis.com/drive/v3/changes?${params.toString()}`);
  }

  async getDocument(docId: string): Promise<Record<string, unknown>> {
    return this.#getJson<Record<string, unknown>>(
      `https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}?includeTabsContent=true`,
    );
  }

  async exportDocMarkdown(fileId: string): Promise<string> {
    const params = new URLSearchParams({ mimeType: "text/markdown" });
    const res = await this.#request(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?${params.toString()}`);
    return res.text();
  }

  async exportPresentationPptx(fileId: string): Promise<Uint8Array> {
    const params = new URLSearchParams({ mimeType: PPTX_MIME });
    const res = await this.#request(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?${params.toString()}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async exportPresentationPdf(fileId: string, exportUrl?: string): Promise<Uint8Array> {
    const directUrl = safeGoogleExportUrl(exportUrl) ??
      `https://docs.google.com/feeds/download/presentations/Export?id=${encodeURIComponent(fileId)}&exportFormat=pdf`;
    try {
      const res = await this.#request(directUrl);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (isPdfHeader(bytes)) return bytes;
    } catch {
      // Fall back to Drive API export if the direct web export link fails.
    }
    const params = new URLSearchParams({ mimeType: PDF_MIME });
    const res = await this.#request(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?${params.toString()}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async getSpreadsheetMeta(sheetId: string): Promise<SpreadsheetMeta> {
    const params = new URLSearchParams({
      fields: "spreadsheetId,properties(title),sheets(properties(sheetId,title,gridProperties))",
    });
    return this.#getJson<SpreadsheetMeta>(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?${params.toString()}`);
  }

  async batchGetSheetValues(
    sheetId: string,
    ranges: string[],
    valueRenderOption: "FORMATTED_VALUE" | "FORMULA" = "FORMATTED_VALUE",
  ): Promise<ValueRange[]> {
    if (ranges.length === 0) return [];
    const params = new URLSearchParams({ valueRenderOption });
    for (const r of ranges) params.append("ranges", r);
    const res = await this.#getJson<{ valueRanges?: ValueRange[] }>(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchGet?${params.toString()}`,
    );
    return res.valueRanges ?? [];
  }

  async downloadFileBytes(fileId: string): Promise<Uint8Array> {
    const params = new URLSearchParams({ alt: "media", supportsAllDrives: "true" });
    const res = await this.#request(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?${params.toString()}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** The signed-in account's email, which a comment @-mention carries as "+email". */
  async accountEmail(): Promise<string> {
    const res = await this.#getJson<{ user?: { emailAddress?: string } }>("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)");
    return res.user?.emailAddress ?? "";
  }

  async listComments(fileId: string, startModifiedTime?: string): Promise<DriveComment[]> {
    const out: DriveComment[] = [];
    let pageToken: string | undefined;
    while (true) {
      const params = new URLSearchParams({
        pageSize: "100",
        fields: `nextPageToken,comments(${COMMENT_FIELDS},quotedFileContent(value),resolved,replies(${COMMENT_FIELDS},action))`,
      });
      if (pageToken) params.set("pageToken", pageToken);
      if (startModifiedTime) params.set("startModifiedTime", startModifiedTime);
      const res = await this.#getJson<{ comments?: DriveComment[]; nextPageToken?: string }>(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/comments?${params.toString()}`,
      );
      out.push(...(res.comments ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }
}

/** The Google account the doc sync reads Drive with: the first one in its config, else the default token. */
function driveAccount(rootHome: string): string | null {
  try {
    const cfg = JSON.parse(readFileSync(join(resolveDocStoreRoot(rootHome), "config.json"), "utf8")) as { accounts?: Record<string, unknown> };
    const first = Object.keys(cfg.accounts ?? {})[0];
    return first && first !== "default" ? first : null;
  } catch {
    return null;
  }
}

/** Reads Google Drive, or null when it isn't signed in. */
export function googleBackendFor(rootHome: string): RealGoogleBackend | null {
  const account = driveAccount(rootHome);
  return existsSync(googleTokenPath(rootHome, account)) ? new RealGoogleBackend(rootHome, account) : null;
}
