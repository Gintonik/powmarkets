// The inbox web server (docs/oracle.md §13, §14.4): node:http on loopback, pages under
// /in/<secret>/..., everything else 404. No URL, token, token hash, nonce key or nonce is logged.
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { Buffer } from "node:buffer";
import { submit, type IntakeDeps, type SubmitResult } from "./intake.ts";
import type { Logger } from "./log.ts";
import { consumeNonce, issueNonce } from "./nonce.ts";
import type { Notifier } from "./notify.ts";
import { POWSCOUT_KEYS } from "./powscout.ts";
import { allowIp, allowSender, clientKey, DEFAULT_LIMITS } from "./ratelimit.ts";
import type { Region } from "./regions.ts";
import type { InboxStore } from "./store.ts";

export interface InboxLimits {
  perSenderPerDay?: number; // default 80
  perIpPerHour?: number; // default 60
  maxBodyBytes?: number; // default 65536; the 32 KiB report limit is the parser's
}

export interface InboxServerOptions {
  secret: string;
  tokens: ReadonlyMap<string, string>; // sender -> lowercase sha256 hex of its token
  nonceKey: Uint8Array;
  origin: string;
  store: InboxStore;
  regions: readonly Region[];
  notifier: Notifier;
  now?: () => number;
  logger?: Logger;
  limits?: InboxLimits;
}

export interface InboxServer {
  readonly server: http.Server;
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const PAGES: ReadonlySet<string> = new Set(["report", "pick", "crosscheck"]);
const DEFAULT_MAX_BODY = 64 * 1024;

const CSP =
  "default-src 'none'; script-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function layout(title: string, body: string): string {
  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex">' +
    `<title>${escapeHtml(title)}</title></head><body>\n${body}\n</body></html>\n`
  );
}

function formPage(nonce: string, fieldsView: boolean): string {
  const head =
    "<h1>PowScout inbox</h1>\n" +
    '<form method="post">\n' +
    '<p><label>Token <input type="password" name="token" autocomplete="off" required></label></p>\n' +
    `<input type="hidden" name="nonce" value="${escapeHtml(nonce)}">\n`;
  let main: string;
  if (fieldsView) {
    const rows = POWSCOUT_KEYS.map((k) => {
      const label = `<label>${k} `;
      if (k === "type") {
        return (
          `<p>${label}<select name="type"><option value=""></option>` +
          '<option value="PICK">PICK</option><option value="MARKET_READING">MARKET_READING</option>' +
          '<option value="AFTER_STORM">AFTER_STORM</option></select></label></p>'
        );
      }
      if (k === "notes" || k === "other_sources") {
        return `<p>${label}<textarea name="${k}" rows="3" cols="80" maxlength="1000"></textarea></label></p>`;
      }
      return `<p>${label}<input type="text" name="${k}" maxlength="300" size="60"></label></p>`;
    });
    main =
      "<p>One block per submission. Empty fields are left out.</p>\n" +
      rows.join("\n") +
      '\n<p><a href="?view=text">Paste a whole report instead</a></p>';
  } else {
    main =
      '<p><label>Paste the PowScout report as-is<br><textarea name="report" rows="24" cols="100" required></textarea></label></p>\n' +
      '<p><a href="?view=fields">Individual fields instead</a></p>';
  }
  return layout(
    "PowScout inbox",
    `${head}${main}\n<p><button type="submit">Send</button></p>\n</form>`,
  );
}

function resultLines(r: SubmitResult): string[] {
  return r.errors.map((e) => `line ${String(e.line)}, ${e.key ?? "-"}: ${e.message}`);
}

function resultPage(r: SubmitResult): string {
  if (r.status === "accepted") {
    const warns = (r.warnings ?? [])
      .map((w) => `<li>${escapeHtml(`warning: ${w.message}`)}</li>`)
      .join("\n");
    return layout(
      "Received",
      `<p>received, id ${String(r.id)}, ${String(r.blocks)} blocks</p>` +
        (warns === "" ? "" : `\n<ul>\n${warns}\n</ul>`),
    );
  }
  const items = resultLines(r)
    .map((l) => `<li>${escapeHtml(l)}</li>`)
    .join("\n");
  return layout(
    "Rejected",
    `<p>rejected, id ${String(r.id)}, ${String(r.errors.length)} errors</p>\n<ul>\n${items}\n</ul>`,
  );
}

type Body = { kind: "too_large" } | { kind: "aborted" } | { kind: "ok"; bytes: Buffer };

function readBody(req: http.IncomingMessage, max: number): Promise<Body> {
  return new Promise((resolve) => {
    const declared = req.headers["content-length"];
    let size = 0;
    let over = false;
    const chunks: Buffer[] = [];
    if (declared !== undefined && Number(declared) > max) {
      over = true;
      resolve({ kind: "too_large" });
    }
    req.on("data", (c: Buffer) => {
      if (over) return; // keep draining, keep nothing
      size += c.length;
      if (size > max) {
        over = true;
        chunks.length = 0;
        resolve({ kind: "too_large" });
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!over) resolve({ kind: "ok", bytes: Buffer.concat(chunks) });
    });
    // a stream that errors or closes before its end is an aborted request, not a big one
    req.on("error", () => {
      if (!over) resolve({ kind: "aborted" });
    });
    req.on("close", () => {
      if (!over && !req.complete) resolve({ kind: "aborted" });
    });
  });
}

function trimSpaces(s: string): string {
  return s.replace(/^ +| +$/g, "");
}

export function createInboxServer(opts: InboxServerOptions): InboxServer {
  const now = opts.now ?? Date.now;
  const origin = opts.origin.replace(/\/+$/, "");
  const limits = {
    perSenderPerDay: opts.limits?.perSenderPerDay ?? DEFAULT_LIMITS.perSenderPerDay,
    perIpPerHour: opts.limits?.perIpPerHour ?? DEFAULT_LIMITS.perIpPerHour,
    maxBodyBytes: opts.limits?.maxBodyBytes ?? DEFAULT_MAX_BODY,
  };
  const secretHash = sha256(opts.secret);
  const senders: { name: string; hash: Buffer }[] = [];
  for (const [name, hex] of opts.tokens) senders.push({ name, hash: Buffer.from(hex, "hex") });
  const deps: IntakeDeps = {
    store: opts.store,
    regions: opts.regions,
    notifier: opts.notifier,
    now,
    ...(opts.logger === undefined ? {} : { logger: opts.logger }),
  };

  const send = (
    res: http.ServerResponse,
    status: number,
    type: string,
    body: string,
    extra: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      "Content-Type": type,
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Robots-Tag": "noindex",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": CSP,
      ...extra,
    });
    res.end(body);
  };
  const text = (
    res: http.ServerResponse,
    status: number,
    body: string,
    extra: Record<string, string> = {},
  ): void => {
    send(res, status, "text/plain; charset=utf-8", body, extra);
  };
  const refuse = (res: http.ServerResponse, status: number, reason: string, body: string): void => {
    opts.logger?.info("request refused", { status, reason });
    text(res, status, body);
  };

  /** The socket address; behind the local reverse proxy, the rightmost X-Forwarded-For entry. */
  const clientIp = (req: http.IncomingMessage): string => {
    const addr = req.socket.remoteAddress ?? "unknown";
    if (addr === "127.0.0.1") {
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string") {
        const last = trimSpaces(xff.split(",").pop() ?? "");
        if (last !== "") return clientKey(last);
      }
    }
    return clientKey(addr);
  };

  /** The page name for a path of the form /in/<secret>/<page>, else undefined. */
  const route = (url: string): { page: string; fields: boolean } | undefined => {
    const q = url.indexOf("?");
    const path = q < 0 ? url : url.slice(0, q);
    const parts = path.split("/");
    if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "in") return undefined;
    const given = sha256(parts[2] ?? "");
    const page = parts[3] ?? "";
    if (!timingSafeEqual(given, secretHash) || !PAGES.has(page)) return undefined;
    const view = q < 0 ? null : new URLSearchParams(url.slice(q + 1)).get("view");
    return { page, fields: view === "fields" };
  };

  const findSender = (token: string): string | undefined => {
    const h = sha256(token);
    let found: string | undefined;
    for (const s of senders) {
      if (s.hash.length === h.length && timingSafeEqual(h, s.hash) && found === undefined) {
        found = s.name;
      }
    }
    return found;
  };

  const originOk = (req: http.IncomingMessage): boolean => {
    const o = req.headers.origin;
    if (o !== undefined && o !== origin) return false;
    const r = req.headers.referer;
    if (r !== undefined && r !== origin && !r.startsWith(`${origin}/`)) return false;
    return true;
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const t = now();
    if (!allowIp(opts.store, clientIp(req), t, limits.perIpPerHour)) {
      refuse(res, 429, "ip_limit", "Too many requests\n");
      return;
    }
    const where = route(req.url ?? "");
    if (where === undefined) {
      text(res, 404, "Not found\n");
      return;
    }
    if (req.method === "GET") {
      send(
        res,
        200,
        "text/html; charset=utf-8",
        formPage(issueNonce(opts.nonceKey, t), where.fields),
      );
      return;
    }
    if (req.method !== "POST") {
      refuse(res, 405, "method", "Method not allowed\n");
      return;
    }
    if (!originOk(req)) {
      refuse(res, 403, "origin", "Forbidden\n");
      return;
    }
    const media = ((req.headers["content-type"] ?? "").split(";")[0] ?? "").trim().toLowerCase();
    const isJson = media === "application/json";
    if (!isJson && media !== "application/x-www-form-urlencoded") {
      refuse(res, 415, "content_type", "Unsupported media type\n");
      return;
    }
    const body = await readBody(req, limits.maxBodyBytes);
    if (body.kind === "too_large") {
      refuse(res, 413, "too_large", "Payload too large\n");
      return;
    }
    if (body.kind === "aborted") {
      if (res.writable) refuse(res, 400, "aborted", "Bad request\n");
      return;
    }
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
    } catch {
      refuse(res, 400, "bad_encoding", "Bad request\n");
      return;
    }

    let token: string | undefined;
    let nonce: string | undefined;
    let report: string | undefined;
    let fieldsBody: string | undefined;
    if (isJson) {
      let obj: unknown;
      try {
        obj = JSON.parse(decoded);
      } catch {
        refuse(res, 400, "bad_json", "Bad request\n");
        return;
      }
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
        refuse(res, 400, "bad_json", "Bad request\n");
        return;
      }
      const o = obj as Record<string, unknown>;
      for (const k of ["token", "report"]) {
        if (o[k] !== undefined && typeof o[k] !== "string") {
          refuse(res, 400, "bad_json", "Bad request\n");
          return;
        }
      }
      token = o["token"] as string | undefined;
      report = (o["report"] as string | undefined) ?? "";
    } else {
      const p = new URLSearchParams(decoded);
      token = p.get("token") ?? undefined;
      nonce = p.get("nonce") ?? undefined;
      const r = p.get("report");
      if (r !== null && POWSCOUT_KEYS.some((k) => p.has(k))) {
        refuse(res, 400, "report_and_fields", "Bad request\n");
        return;
      }
      if (r !== null) {
        report = r;
      } else {
        // the individual-fields view: serialised to Appendix A text, one value per line
        const lines: string[] = [];
        for (const k of POWSCOUT_KEYS) {
          const all = p.getAll(k);
          if (all.length > 1 || (all[0] !== undefined && /[\r\n]/.test(all[0]))) {
            refuse(res, 400, "bad_field", "Bad request\n");
            return;
          }
          // only ASCII spaces are trimmed: a TAB, NBSP or separator stays and is rejected
          const v = trimSpaces(all[0] ?? "");
          if (v !== "") lines.push(`${k}: ${v}`);
        }
        fieldsBody = ["POWSCOUT REPORT v2", ...lines, "END"].join("\n");
      }
    }

    if (!isJson) {
      if (nonce === undefined || !consumeNonce(opts.nonceKey, opts.store, nonce, t)) {
        refuse(res, 403, "nonce", "Forbidden\n");
        return;
      }
    }
    const sender = token === undefined ? undefined : findSender(token);
    if (sender === undefined) {
      refuse(res, 403, "token", "Forbidden\n");
      return;
    }
    if (!allowSender(opts.store, sender, t, limits.perSenderPerDay)) {
      refuse(res, 429, "sender_limit", "Too many requests\n");
      return;
    }

    const result = await submit(deps, {
      sender,
      source: isJson ? "json" : "form",
      form: where.page,
      body: fieldsBody ?? report ?? "",
    });
    const status = result.status === "accepted" ? 200 : 422;
    if (isJson) {
      const payload =
        result.status === "accepted"
          ? {
              status: "accepted",
              id: result.id,
              blocks: result.blocks,
              ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
            }
          : {
              status: "rejected",
              id: result.id,
              errors: result.errors.map((e) => ({ line: e.line, key: e.key, message: e.message })),
            };
      send(res, status, "application/json", JSON.stringify(payload));
    } else {
      send(res, status, "text/html; charset=utf-8", resultPage(result));
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      opts.logger?.error("request failed", { error: e instanceof Error ? e.name : "unknown" });
      if (!res.headersSent) text(res, 500, "Internal error\n");
      else res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    listen(port, host = "127.0.0.1") {
      return new Promise<number>((resolve, reject) => {
        const onError = (e: Error): void => {
          reject(e);
        };
        server.once("error", onError);
        server.listen(port, host, () => {
          server.off("error", onError);
          const a = server.address();
          resolve(typeof a === "object" && a !== null ? a.port : port);
        });
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}
