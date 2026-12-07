// The key holder `pow-oracle-key@i` (docs/oracle.md §19.1a, D45, O36). One process, one key, no network: it
// imports only node:* and its own files. Start order: env key scan -> env -> key and state (lock.ts) -> listen.
// Wire: one JSON line each way (at most 8 KiB), one request per connection, 5 s; `hello` and `sign` only.
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { KeydRefusal } from "./errors.ts";
import { openLock, type Lock, type SignRequest } from "./lock.ts";

export interface KeydOptions {
  env: Record<string, string | undefined>;
  stateDir: string;
  hwmDir: string;
  listen: { path: string } | { fd: number };
  now?: () => number;
  log?: (line: string) => void;
  credentialsDirPattern?: RegExp;
  credentialsDirOwner?: number;
}
export interface KeydHandle {
  close(): Promise<void>;
}

const MAX_LINE = 8192;
const REQUEST_TIMEOUT_MS = 5000;
const EXEMPT = new Set(["KEYD_PUBKEY_HEX", "KEYD_PROGRAM_ID_HEX"]);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const HEX128 = /^[0-9a-fA-F]{128}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** §19.1 step 2: no environment value may look like a key (64 integers, 64-88 base58, 128 hex). */
export function assertNoKeyInEnv(env: Record<string, string | undefined>): void {
  for (const [name, v] of Object.entries(env)) {
    if (v === undefined || EXEMPT.has(name)) continue;
    let bad = BASE58.test(v) || HEX128.test(v);
    if (!bad && v.trimStart().startsWith("[")) {
      try {
        const a: unknown = JSON.parse(v);
        bad = Array.isArray(a) && a.length === 64 && a.every((n) => Number.isInteger(n));
      } catch {
        bad = false;
      }
    }
    // The value is never printed, only the variable's name.
    if (bad) throw new KeydRefusal("env_key", `environment variable ${name} looks like a key`);
  }
}

function envErr(msg: string): KeydRefusal {
  return new KeydRefusal("env", msg);
}

export async function startKeyd(o: KeydOptions): Promise<KeydHandle> {
  const now = o.now ?? Date.now;
  const logLine = o.log ?? ((l: string): void => void process.stdout.write(l + "\n"));
  const log = (obj: Record<string, unknown>): void => {
    logLine(JSON.stringify({ t: new Date(now()).toISOString(), ...obj }));
  };
  const env = o.env;

  assertNoKeyInEnv(env);

  const idx = env["KEYD_INDEX"];
  if (idx !== "0" && idx !== "1" && idx !== "2") throw envErr("KEYD_INDEX must be 0, 1 or 2");
  const index = Number(idx) as 0 | 1 | 2;
  const pubkeyHex = env["KEYD_PUBKEY_HEX"];
  const programIdHex = env["KEYD_PROGRAM_ID_HEX"];
  if (pubkeyHex === undefined || !HEX64.test(pubkeyHex))
    throw envErr("KEYD_PUBKEY_HEX must be 64 lowercase hex");
  if (programIdHex === undefined || !HEX64.test(programIdHex))
    throw envErr("KEYD_PROGRAM_ID_HEX must be 64 lowercase hex");
  const cluster = env["KEYD_CLUSTER"];
  if (cluster !== "devnet" && cluster !== "localnet")
    throw envErr("KEYD_CLUSTER must be devnet or localnet");

  const lock: Lock = openLock({
    index,
    pubkeyHex,
    programIdHex,
    cluster,
    credentialsDirectory: env["CREDENTIALS_DIRECTORY"],
    stateDir: o.stateDir,
    hwmDir: o.hwmDir,
    now,
    log,
    ...(o.credentialsDirPattern === undefined
      ? {}
      : { credentialsDirPattern: o.credentialsDirPattern }),
    ...(o.credentialsDirOwner === undefined ? {} : { credentialsDirOwner: o.credentialsDirOwner }),
  });

  const reply = (c: Socket, obj: unknown): void => {
    c.end(JSON.stringify(obj) + "\n");
  };
  const handle = (c: Socket, line: string): void => {
    let req: unknown;
    try {
      req = JSON.parse(line);
    } catch {
      reply(c, { refused: "bad_request" });
      return;
    }
    if (typeof req !== "object" || req === null || Array.isArray(req)) {
      reply(c, { refused: "bad_request" });
      return;
    }
    const r = req as Record<string, unknown>;
    if (r["op"] === "hello") {
      reply(c, { pubkey_hex: lock.pubkeyHex, state: "ok", reason: null });
      return;
    }
    if (r["op"] === "sign") {
      try {
        const out = lock.sign({
          report_hex: r["report_hex"],
          series_text: r["series_text"],
          window_start_s: r["window_start_s"],
          chain_s: r["chain_s"],
        } satisfies SignRequest);
        reply(c, out);
      } catch {
        // Never an error text: it could carry state. The checker sees `refused` and the alert comes from there.
        reply(c, { refused: "internal" });
      }
      return;
    }
    reply(c, { refused: "unknown_op" });
  };

  const open = new Set<Socket>();
  const server: Server = createServer((c) => {
    open.add(c);
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      if (!done) c.destroy();
    }, REQUEST_TIMEOUT_MS);
    c.on("close", () => {
      open.delete(c);
      done = true;
      clearTimeout(timer);
    });
    c.on("error", () => {
      c.destroy();
    });
    c.on("data", (d: Buffer) => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(0x0a);
      if (nl < 0 && buf.length > MAX_LINE) {
        done = true;
        reply(c, { refused: "too_large" });
        return;
      }
      if (nl < 0) return;
      done = true;
      if (nl + 1 > MAX_LINE || nl + 1 < buf.length) {
        reply(c, { refused: nl + 1 > MAX_LINE ? "too_large" : "bad_request" });
        return;
      }
      handle(c, buf.toString("utf8", 0, nl));
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ok = (): void => {
        server.off("error", reject);
        resolve();
      };
      if ("path" in o.listen) {
        if (existsSync(o.listen.path)) unlinkSync(o.listen.path);
        server.listen({ path: o.listen.path }, ok);
      } else server.listen({ fd: o.listen.fd }, ok);
    });
    if ("path" in o.listen) chmodSync(o.listen.path, 0o600);
  } catch (e) {
    lock.close();
    throw e;
  }
  log({ msg: "listening", index });

  return {
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        server.close(() => {
          lock.close();
          resolve();
        });
        for (const c of open) c.destroy();
      });
    },
  };
}

/** The unit's entry: env from systemd, state directories from $STATE_DIRECTORY, the socket on fd 3. */
async function runKeyd(): Promise<number> {
  const env = process.env;
  const stateDirs = (env["STATE_DIRECTORY"] ?? "").split(":");
  try {
    if (env["LISTEN_PID"] !== String(process.pid) || env["LISTEN_FDS"] !== "1")
      throw envErr("no socket was passed by systemd (LISTEN_PID, LISTEN_FDS)");
    const [stateDir, hwmDir] = stateDirs;
    if (stateDir === undefined || hwmDir === undefined || stateDir === "" || hwmDir === "")
      throw envErr("STATE_DIRECTORY must name the state and the high-water-mark directories");
    const h = await startKeyd({ env, stateDir, hwmDir, listen: { fd: 3 } });
    const stop = (): void => {
      void h.close().then(() => process.exit(0));
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return -1;
  } catch (e) {
    if (e instanceof KeydRefusal) {
      process.stdout.write(
        JSON.stringify({ msg: "keyd_refused", code: e.code, why: e.message }) + "\n",
      );
      return 2;
    }
    process.stdout.write(JSON.stringify({ msg: "keyd_failed" }) + "\n");
    return 1;
  }
}

if (import.meta.main) {
  void runKeyd().then((code) => {
    if (code >= 0) process.exit(code);
  });
}
