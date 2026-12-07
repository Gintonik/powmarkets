// Same-origin calls to pow-web (/api/*), the RPC proxy (/api/rpc), the faucet and the relay. The browser never
// talks to a Solana node or a provider directly (docs/webapp.md §2.1, W2).
import type { ApiConfig, ApiError } from "../lib/api-types.ts";

export class ApiFail extends Error {
  status: number;
  body: Partial<ApiError> | null;
  constructor(status: number, body: Partial<ApiError> | null, message?: string) {
    super(message ?? body?.message ?? `Request failed (${status})`);
    this.name = "ApiFail";
    this.status = status;
    this.body = body;
  }
}

/** A JSON-RPC error answer; `rpc` is the error object, so friendlyError can read the program error from it. */
export class RpcError extends Error {
  rpc: { code: number; message: string; data?: unknown };
  constructor(rpc: { code: number; message: string; data?: unknown }) {
    super(rpc.message);
    this.name = "RpcError";
    this.rpc = rpc;
  }
}

async function request(path: string, init: RequestInit, timeoutMs = 15_000): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(path, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function parse<T>(res: Response): Promise<T> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  if (!res.ok) throw new ApiFail(res.status, (body as Partial<ApiError> | null) ?? null);
  return body as T;
}

export async function apiGet<T>(path: string): Promise<T> {
  return parse<T>(await request(path, { headers: { accept: "application/json" } }));
}

/** A raw upload (profile picture): the bytes as the body, the type as Content-Type, extra headers. */
export async function apiUpload<T>(path: string, bytes: Uint8Array, type: string, headers: Record<string, string>): Promise<T> {
  return parse<T>(
    await request(path, { method: "POST", headers: { "content-type": type, accept: "application/json", ...headers }, body: new Blob([bytes as BlobPart], { type }) }, 60_000),
  );
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  return parse<T>(
    await request(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

let rpcId = 0;
/** pow-web's instant "busy" (too many calls in flight from this IP): refused before reaching the network, safe to retry. */
export const RPC_BUSY = -32005;
export const RPC_RATE_LIMITED = -32029;

export async function rpc<T>(method: string, params?: unknown[], retried = false): Promise<T> {
  rpcId = (rpcId % 1_000_000) + 1;
  const res = await request("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, ...(params ? { params } : {}) }),
  });
  let body: { result?: T; error?: { code: number; message: string; data?: unknown } } | null = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  if (body?.error) {
    // One retry for "busy" after a short pause (other tabs polling); never for a send.
    if (body.error.code === RPC_BUSY && !retried && method !== "sendTransaction") {
      await new Promise((r) => setTimeout(r, 400));
      return rpc<T>(method, params, true);
    }
    throw new RpcError(body.error);
  }
  if (!res.ok || !body || body.result === undefined) throw new ApiFail(res.status, null, "The test network did not answer.");
  return body.result;
}

export const getApiConfig = (): Promise<ApiConfig> => apiGet<ApiConfig>("/api/config");
