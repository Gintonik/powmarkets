// HTTP client helpers for faucet tests (plain fetch to 127.0.0.1).
import { request } from "node:http";

export interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
  text: string;
}

/** Raw HTTP request (lets tests send any method, body and headers, including X-Forwarded-For). */
export function http(
  port: number,
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            parsed = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed, text });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function claim(
  port: number,
  wallet: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return http(port, "POST", "/faucet", JSON.stringify({ wallet }), {
    "content-type": "application/json",
    ...headers,
  });
}

export function claimFrom(port: number, wallet: unknown, ip: string): Promise<Reply> {
  return claim(port, wallet, { "x-forwarded-for": ip });
}

export function health(port: number): Promise<Reply> {
  return http(port, "GET", "/health");
}

/** A manually driven clock (ms) for the 24 h edges; starts at a fixed instant. */
export class TestClock {
  ms: number;
  constructor(startMs = 1_800_000_000_000) {
    this.ms = startMs;
  }
  now = (): number => this.ms;
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
}
