// The checker's keeper-facing socket (docs/oracle.md §19.2 as amended by §19.7a items 6-8; O27, O28; D42).
// Protocol v2: one request line (at most 4096 bytes incl. LF) per connection, one response line. A request that
// fails any gate has no effect: no handler runs, so no DB write, chain read or key use. The token is the HMAC key
// and never crosses the socket; no reply contains the token, a path or the RPC URL.
//
// Order of checks (§19.7a item 6): version, size, framing, keys and types, op, signer letter, MAC, timestamp,
// replay, rate limit; only then the handler. A rate-limited request's id is not recorded.
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  encodeResponse,
  IPC_MAX_LINE,
  IPC_VERSION,
  macEqual,
  requestArg,
  requestMac,
} from "../../../services/common/src/ipc-envelope.ts";

export interface IpcHandlers {
  observe(market: string): Promise<Record<string, unknown>>;
  sign(reportHex: string): Promise<{ signature: string } | { refused: string }>;
  health(): Promise<Record<string, unknown>>;
}
export interface IpcServer {
  listen(t: { path: string } | { fd: number }): Promise<void>;
  close(): Promise<void>;
}

const MAX_CONNECTIONS = 4;
const REQUEST_TIMEOUT_MS = 5000;
const TS_WINDOW_MS = 30_000;
const REPLAY_WINDOW_MS = 120_000;
const SEEN_CAP = 10_000;
const UNAUTHORIZED_DELAY_MS = 1000;
const RATE_WINDOW_MS = 60_000;
const LIMITS: Record<string, number> = { observe: 240, sign: 20, health: 12 };
const KEYS = ["body", "id", "mac", "op", "signer", "ts", "v"];
const OPS = new Set(["observe", "sign", "health"]);

/** D42 seam: v1 trusts the kernel's group check at connect(); a later uid check goes here. */
export function peerCheck(socket: Socket): "ok" | "refused" {
  return socket.destroyed ? "refused" : "ok";
}

/** The keys of the top-level object of a JSON text, with repeats (JSON.parse would hide a duplicate). */
function topLevelKeys(text: string): string[] | null {
  const keys: string[] = [];
  let depth = 0;
  let i = 0;
  let expectKey = false;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let j = i + 1;
      let s = "";
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") {
          s += text.slice(j, j + 2);
          j += 2;
        } else {
          s += text[j] as string;
          j++;
        }
      }
      if (j >= text.length) return null;
      if (depth === 1 && expectKey) {
        try {
          keys.push(JSON.parse(`"${s}"`) as string);
        } catch {
          return null;
        }
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      if (depth === 1 && ch === "{") expectKey = true;
    } else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) expectKey = true;
    i++;
  }
  return keys;
}

interface Request {
  op: string;
  signer: string;
  id: string;
  ts: number;
  body: Record<string, unknown>;
  mac: string;
}

export function createIpcServer(o: {
  letter: "a" | "b" | "c";
  index: 0 | 1 | 2;
  token: Uint8Array;
  handlers: IpcHandlers;
  now?: () => number;
  alert?: (kind: string, subject: string) => void;
}): IpcServer {
  const now = o.now ?? Date.now;
  const token = Uint8Array.from(o.token);
  const seen = new Map<string, number>();
  const windows: Record<string, number[]> = { observe: [], sign: [], health: [] };
  const failures: number[] = [];
  const alerted = new Set<string>();
  const open = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  let server: Server | null = null;

  const noteFailure = (): void => {
    const t = now();
    failures.push(t);
    while (failures.length > 0 && (failures[0] ?? 0) <= t - RATE_WINDOW_MS) failures.shift();
    if (failures.length > 20) {
      const subject = `ipc_unauthorized:${o.letter}:${new Date(t).toISOString().slice(0, 10)}`;
      if (!alerted.has(subject)) {
        alerted.add(subject);
        o.alert?.("ipc_unauthorized", subject);
      }
    }
  };

  /** Everything except the handler call: returns a response line, or the parsed request to serve. */
  function gate(
    line: string,
    extraBytes: boolean,
  ): { reply: string; delayMs: number } | { req: Request } {
    const pre = (
      error: string,
      id = "",
      extra: Record<string, unknown> = {},
    ): { reply: string; delayMs: number } => ({
      reply: encodeResponse(token, { v: IPC_VERSION, id, ok: false, error, ...extra }, false),
      delayMs: error === "unauthorized" ? UNAUTHORIZED_DELAY_MS : 0,
    });
    // Framing first (§19.7b item 14): bytes after the LF are refused before anything is parsed.
    if (extraBytes) return pre("bad_request");
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return pre("bad_request");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return pre("bad_request");
    const r = parsed as Record<string, unknown>;
    // 1: version first (§19.7a item 6)
    if ("v" in r && r["v"] !== IPC_VERSION)
      return pre("unsupported_version", "", { supported: [2] });
    // 2: the exact keys, no duplicate, right types
    const names = topLevelKeys(line);
    if (names === null || names.length !== KEYS.length || [...names].sort().join() !== KEYS.join())
      return pre("bad_request");
    const { op, signer, id, ts, body, mac } = r;
    if (
      typeof op !== "string" ||
      typeof signer !== "string" ||
      !/^[abc]$/.test(signer) ||
      typeof id !== "string" ||
      !/^[0-9a-f]{32}$/.test(id) ||
      typeof ts !== "number" ||
      !Number.isSafeInteger(ts) ||
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      typeof mac !== "string" ||
      !/^[0-9a-f]{64}$/.test(mac)
    )
      return pre("bad_request");
    const b = body as Record<string, unknown>;
    if (OPS.has(op)) {
      const want = op === "observe" ? ["market"] : op === "sign" ? ["report"] : [];
      const have = Object.keys(b);
      if (have.length !== want.length || !want.every((k) => typeof b[k] === "string"))
        return pre("bad_request");
      if (have.some((k) => (b[k] as string).length > 1000)) return pre("bad_request");
    }
    // 3: op, then signer letter (neither has been authenticated yet: mac "")
    if (!OPS.has(op)) return pre("unknown_op", id);
    if (signer !== o.letter) {
      noteFailure();
      return pre("wrong_signer", id);
    }
    // 4: MAC (answered after a fixed delay by the caller)
    if (!macEqual(mac, requestMac(token, op, signer, id, ts, requestArg(op, b)))) {
      noteFailure();
      return pre("unauthorized", id);
    }
    const authed = (
      error: string,
      extra: Record<string, unknown> = {},
    ): { reply: string; delayMs: number } => ({
      reply: encodeResponse(token, { v: IPC_VERSION, id, ok: false, error, ...extra }),
      delayMs: 0,
    });
    // 5: timestamp, 6: replay
    const t = now();
    if (Math.abs(ts - t) > TS_WINDOW_MS) return authed("stale");
    for (const [k, at] of seen) if (at <= t - REPLAY_WINDOW_MS) seen.delete(k);
    if (seen.has(id)) {
      noteFailure();
      return authed("replay");
    }
    // 7: rate limit (the id is not recorded, so it can be retried)
    const w = windows[op] as number[];
    while (w.length > 0 && (w[0] ?? 0) <= t - RATE_WINDOW_MS) w.shift();
    if (w.length >= (LIMITS[op] as number)) {
      const retry = Math.max(1, Math.ceil(((w[0] ?? t) + RATE_WINDOW_MS - t) / 1000));
      return authed("rate_limited", { retry_after_s: retry });
    }
    if (seen.size >= SEEN_CAP) return authed("busy");
    seen.set(id, t);
    w.push(t);
    return { req: { op, signer, id, ts, body: b, mac } };
  }

  async function serve(req: Request): Promise<string> {
    const ok = (result: unknown): string =>
      encodeResponse(token, { v: IPC_VERSION, id: req.id, ok: true, result });
    const fail = (error: string, extra: Record<string, unknown> = {}): string =>
      encodeResponse(token, { v: IPC_VERSION, id: req.id, ok: false, error, ...extra });
    try {
      let line: string;
      if (req.op === "observe") line = ok(await o.handlers.observe(req.body["market"] as string));
      else if (req.op === "health") line = ok(await o.handlers.health());
      else {
        const r = await o.handlers.sign(req.body["report"] as string);
        line =
          "signature" in r ? ok({ signature: r.signature }) : fail("refused", { check: r.refused });
      }
      return Buffer.byteLength(line) > IPC_MAX_LINE ? fail("internal") : line;
    } catch {
      return fail("internal");
    }
  }

  function onConnection(c: Socket): void {
    if (open.size >= MAX_CONNECTIONS || peerCheck(c) !== "ok") {
      c.destroy(); // nothing is written, not even `busy`
      return;
    }
    open.add(c);
    let buf = Buffer.alloc(0);
    let handled = false;
    const idle = setTimeout(() => {
      if (!handled) c.destroy();
    }, REQUEST_TIMEOUT_MS);
    timers.add(idle);
    c.on("close", () => {
      open.delete(c);
      clearTimeout(idle);
      timers.delete(idle);
    });
    c.on("error", () => {
      c.destroy();
    });
    const answer = (line: string, delayMs = 0): void => {
      const write = (): void => {
        if (!c.destroyed) c.end(line);
      };
      if (delayMs === 0) write();
      else {
        const t = setTimeout(() => {
          timers.delete(t);
          write();
        }, delayMs);
        timers.add(t);
      }
    };
    c.on("data", (d: Buffer) => {
      if (handled) return;
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0 && buf.length <= IPC_MAX_LINE) return;
      handled = true;
      clearTimeout(idle);
      if (nl < 0 || nl + 1 > IPC_MAX_LINE) {
        answer(
          encodeResponse(token, { v: IPC_VERSION, id: "", ok: false, error: "too_large" }, false),
        );
        return;
      }
      const g = gate(buf.toString("utf8", 0, nl), nl + 1 < buf.length);
      if ("reply" in g) {
        answer(g.reply, g.delayMs);
        return;
      }
      void serve(g.req).then((line) => {
        answer(line);
      });
    });
  }

  return {
    listen(t) {
      return new Promise<void>((resolve, reject) => {
        const s = createServer(onConnection);
        server = s;
        s.once("error", reject);
        const done = (): void => {
          s.off("error", reject);
          if ("path" in t) chmodSync(t.path, 0o600);
          resolve();
        };
        if ("path" in t) {
          if (existsSync(t.path)) unlinkSync(t.path);
          s.listen({ path: t.path }, done);
        } else s.listen({ fd: t.fd }, done);
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        for (const c of open) c.destroy();
        if (server === null) resolve();
        else
          server.close(() => {
            resolve();
          });
      });
    },
  };
}
