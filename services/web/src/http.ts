// Small HTTP helpers for pow-web: JSON replies, capped body reads, sliding-window rate limits.
import type http from "node:http";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterS?: number;
  constructor(status: number, code: string, message: string, retryAfterS?: number) {
    super(message);
    this.status = status;
    this.code = code;
    if (retryAfterS !== undefined) this.retryAfterS = retryAfterS;
  }
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  cacheControl = "no-store",
): void {
  const text = JSON.stringify(body, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cacheControl,
    "content-length": String(Buffer.byteLength(text)),
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

/** Reads at most `max` bytes; `tooLarge` when the body is longer (the rest is discarded). */
/** Like readBody, as bytes (uploads). Anything over `max` is drained and dropped. */
export function readBodyBytes(
  req: http.IncomingMessage,
  max: number,
): Promise<{ bytes: Buffer; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (d: Buffer) => {
      if (tooLarge) return;
      size += d.length;
      if (size > max) {
        // stop reading at once (security review H1): no draining an oversized upload
        tooLarge = true;
        chunks.length = 0;
        resolve({ bytes: Buffer.alloc(0), tooLarge });
        req.pause();
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      resolve({ bytes: tooLarge ? Buffer.alloc(0) : Buffer.concat(chunks), tooLarge });
    });
    req.on("aborted", () => {
      resolve({ bytes: Buffer.alloc(0), tooLarge: true });
    });
    req.on("error", reject);
  });
}

export function readBody(
  req: http.IncomingMessage,
  max: number,
): Promise<{ text: string; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      resolve({ text: tooLarge ? "" : Buffer.concat(chunks).toString("utf8"), tooLarge });
    });
    req.on("error", reject);
  });
}

export function isJsonContentType(req: http.IncomingMessage): boolean {
  return (
    (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() === "application/json"
  );
}

/** In-memory sliding windows per key. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private calls = 0;
  readonly max: number;
  readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  private recent(key: string, nowMs: number): number[] {
    const r = (this.hits.get(key) ?? []).filter((t) => t > nowMs - this.windowMs);
    this.hits.set(key, r);
    return r;
  }
  allows(key: string, nowMs: number): boolean {
    if (++this.calls % 1000 === 0)
      for (const [k, v] of this.hits)
        if (v.every((t) => t <= nowMs - this.windowMs)) this.hits.delete(k);
    return this.recent(key, nowMs).length < this.max;
  }
  record(key: string, nowMs: number): void {
    this.recent(key, nowMs).push(nowMs);
  }
  /** allows + record in one step. */
  take(key: string, nowMs: number): boolean {
    if (!this.allows(key, nowMs)) return false;
    this.record(key, nowMs);
    return true;
  }
}
