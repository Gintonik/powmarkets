// A raw HTTP client (full control of Origin, Referer, X-Forwarded-For, chunking and the local
// address) and a test inbox server on 127.0.0.1 with an injected clock, store and notifier.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  createInboxServer,
  type InboxServer,
  type InboxServerOptions,
} from "../../src/inbox/server.ts";
import { openInboxStore, type InboxStore } from "../../src/inbox/store.ts";
import { createLogger } from "../../src/inbox/log.ts";
import type { InboxAlert, Notifier } from "../../src/inbox/notify.ts";
import { NOW, ORIGIN, REGIONS } from "./powscout.ts";
import { makeTmpDir } from "./tmp.ts";

export interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface RequestOpts {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Send the body chunked, without Content-Length. */
  chunked?: boolean;
  localAddress?: string;
  /** A keep-alive agent (bulk tests); default: a new connection per request. */
  agent?: http.Agent;
}

export function request(o: RequestOpts): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    let done = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: o.port,
        method: o.method ?? "GET",
        path: o.path,
        headers: { ...o.headers },
        agent: o.agent ?? false,
        ...(o.localAddress === undefined ? {} : { localAddress: o.localAddress }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          done = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (e) => {
          if (!done) reject(e);
        });
      },
    );
    req.on("error", (e) => {
      if (!done) reject(e);
    });
    if (o.body !== undefined) {
      const buf = Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body, "utf8");
      if (o.chunked) {
        for (let i = 0; i < buf.length; i += 4096) req.write(buf.subarray(i, i + 4096));
      } else {
        req.setHeader("Content-Length", String(buf.length));
        req.write(buf);
      }
    }
    req.end();
  });
}

export class RecordingNotifier implements Notifier {
  sent: InboxAlert[] = [];
  notify(alert: InboxAlert): Promise<void> {
    this.sent.push(alert);
    return Promise.resolve();
  }
  of(kind: InboxAlert["kind"]): InboxAlert[] {
    return this.sent.filter((a) => a.kind === kind);
  }
}

export const sha256hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export interface TestServer {
  srv: InboxServer;
  port: number;
  secret: string;
  token: string;
  /** A second sender's token ("relay2"). */
  token2: string;
  nonceKey: Buffer;
  store: InboxStore;
  dbPath: string;
  dir: string;
  clock: { t: number };
  notifier: RecordingNotifier;
  logLines: string[];
  /** `/in/<secret>/<page>` */
  path(page?: string): string;
  close(): Promise<void>;
}

export interface StartOpts {
  /** Reuse a store file (restart tests). */
  dbPath?: string;
  secret?: string;
  token?: string;
  nonceKey?: Buffer;
  clock?: { t: number };
  limits?: InboxServerOptions["limits"];
  /** The region list the server parses with (default REGIONS). */
  regions?: InboxServerOptions["regions"];
}

export async function startTestServer(o: StartOpts = {}): Promise<TestServer> {
  const dir = makeTmpDir("inbox-srv");
  const dbPath = o.dbPath ?? join(dir, "inbox.sqlite");
  const store = openInboxStore(dbPath);
  const clock = o.clock ?? { t: NOW };
  const notifier = new RecordingNotifier();
  const logLines: string[] = [];
  const logger = createLogger({ level: "debug", write: (l) => logLines.push(l) });
  const secret = o.secret ?? randomBytes(32).toString("base64url");
  const token = o.token ?? randomBytes(32).toString("base64url");
  const token2 = randomBytes(32).toString("base64url");
  const nonceKey = o.nonceKey ?? randomBytes(32);
  const srv = createInboxServer({
    secret,
    tokens: new Map([
      ["powscout", sha256hex(token)],
      ["relay2", sha256hex(token2)],
    ]),
    nonceKey,
    origin: ORIGIN,
    store,
    regions: o.regions ?? REGIONS,
    notifier,
    now: () => clock.t,
    logger,
    ...(o.limits === undefined ? {} : { limits: o.limits }),
  });
  const port = await srv.listen(0, "127.0.0.1");
  return {
    srv,
    port,
    secret,
    token,
    token2,
    nonceKey,
    store,
    dbPath,
    dir,
    clock,
    notifier,
    logLines,
    path: (page = "report") => `/in/${secret}/${page}`,
    close: async () => {
      await srv.close();
      store.close();
    },
  };
}

/** The one-time nonce embedded in a form page. */
export function nonceFrom(html: string): string {
  const input = /<input\b[^>]*\bname="nonce"[^>]*>/.exec(html);
  if (!input) throw new Error("no nonce input in the page");
  const value = /\bvalue="([^"]+)"/.exec(input[0]);
  if (!value) throw new Error("nonce input has no value");
  return value[1]!;
}

export async function getNonce(
  ts: TestServer,
  page = "report",
  headers: Record<string, string> = {},
): Promise<string> {
  const r = await request({ port: ts.port, path: ts.path(page), headers });
  if (r.status !== 200) throw new Error(`GET form page: ${r.status}`);
  return nonceFrom(r.body);
}

export function postForm(
  ts: TestServer,
  fields: Record<string, string>,
  opts: { page?: string; headers?: Record<string, string>; contentType?: string } = {},
): Promise<HttpResult> {
  return request({
    port: ts.port,
    method: "POST",
    path: ts.path(opts.page),
    headers: {
      "Content-Type": opts.contentType ?? "application/x-www-form-urlencoded",
      ...opts.headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

export function postJson(
  ts: TestServer,
  obj: unknown,
  opts: { page?: string; headers?: Record<string, string>; contentType?: string } = {},
): Promise<HttpResult> {
  return request({
    port: ts.port,
    method: "POST",
    path: ts.path(opts.page),
    headers: { "Content-Type": opts.contentType ?? "application/json", ...opts.headers },
    body: JSON.stringify(obj),
  });
}

/** GET a form page, then POST the report text with the token and the page's nonce. */
export async function submitForm(
  ts: TestServer,
  reportText: string,
  opts: { page?: string; token?: string; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const nonce = await getNonce(ts, opts.page ?? "report");
  return postForm(
    ts,
    { token: opts.token ?? ts.token, nonce, report: reportText },
    {
      ...(opts.page === undefined ? {} : { page: opts.page }),
      ...(opts.headers ? { headers: opts.headers } : {}),
    },
  );
}

/** The §13 response headers (Referrer-Policy same-origin since review fix R1). */
export function assertSecurityHeaders(r: HttpResult): void {
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["referrer-policy"], "same-origin");
  assert.equal(r.headers["x-robots-tag"], "noindex");
  assert.equal(String(r.headers["x-frame-options"]).toUpperCase(), "DENY");
  const csp = r.headers["content-security-policy"];
  assert.equal(typeof csp, "string", "a Content-Security-Policy header is sent");
  const c = csp as string;
  assert.match(c, /default-src 'none'/);
  assert.match(c, /frame-ancestors 'none'/);
  assert.match(c, /form-action 'self'/);
  assert.ok(!c.includes("unsafe-eval"), c);
  const script = /script-src([^;]*)/.exec(c);
  if (script) assert.equal(script[1]!.trim(), "'none'", c);
}

export function acceptedId(r: HttpResult): { id: number; blocks: number } {
  const m = /received, id (\d+), (\d+) blocks/.exec(r.body);
  assert.ok(m, `expected "received, id N, K blocks" in: ${r.body.slice(0, 500)}`);
  return { id: Number(m[1]), blocks: Number(m[2]) };
}

/** A JSON body {token, report} of exactly `size` bytes, padded with JSON whitespace. */
export function jsonPaddedTo(token: string, reportText: string, size: number): string {
  const core = JSON.stringify({ token, report: reportText });
  const body = core.slice(0, -1) + " ".repeat(size - Buffer.byteLength(core)) + "}";
  assert.equal(Buffer.byteLength(body), size);
  return body;
}

/**
 * Send raw bytes on a fresh TCP connection, half-close our side, and return the status code of
 * whatever response arrives (0 if the server closes without answering).
 */
export function rawHalfClosed(port: number, bytes: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(bytes);
      s.end();
    });
    let buf = "";
    s.setEncoding("latin1");
    s.on("data", (d: string) => (buf += d));
    s.on("error", reject);
    s.on("close", () => {
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
      resolve(m ? Number(m[1]) : 0);
    });
  });
}

/** Throws on the first `failures` calls, then records. */
export class FlakyNotifier implements Notifier {
  sent: InboxAlert[] = [];
  calls = 0;
  failures: number;
  constructor(failures: number) {
    this.failures = failures;
  }
  notify(alert: InboxAlert): Promise<void> {
    this.calls++;
    if (this.failures > 0) {
      this.failures--;
      return Promise.reject(new Error("notifier down"));
    }
    this.sent.push(alert);
    return Promise.resolve();
  }
}
