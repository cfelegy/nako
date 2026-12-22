export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export class HttpStatusError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfterSeconds: number | null;

  constructor(message: string, options: { status: number; body?: string; retryAfterSeconds?: number | null }) {
    super(message);
    this.name = "HttpStatusError";
    this.status = options.status;
    this.body = options.body ?? "";
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }
}
