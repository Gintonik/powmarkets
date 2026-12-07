// Shared inputs for the milestone S tests (docs/oracle.md §19). Everything here is written from the spec, never
// from the code under test: the SPEC §5.1 report layout (175 bytes), the §4.3 POWOBS series text, the §19.2 IPC
// v2 MAC strings, throwaway ed25519 keys (node:crypto, never anything under keys/), a one-line unix-socket
// client, and a leak scanner for temp dirs and captured logs.
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

export const TAG = "POW_MARKETS_RPT1";
export const REPORT_LEN = 175;

export const sha256hex = (b: string | Uint8Array): string =>
  createHash("sha256")
    .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
    .digest("hex");

/** Loads a module that milestone S adds, lazily, so a missing module fails only the tests that use it. */
export async function load<T>(url: URL): Promise<T> {
  const href: string = url.href;
  return (await import(href)) as T;
}

// ------------------------------------------------------------------------------------------------ keys

export interface TestKey {
  seed: Buffer; // 32 bytes
  pub: Buffer; // 32 bytes
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** The solana-keygen file text: a JSON array of 64 integers (seed ‖ pub). */
  fileText: string;
  pubHex: string;
}

export function makeKey(): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  const seed = Buffer.from(jwk.d as string, "base64url");
  const pub = Buffer.from(jwk.x as string, "base64url");
  return {
    seed,
    pub,
    privateKey,
    publicKey,
    fileText: JSON.stringify([...seed, ...pub]),
    pubHex: pub.toString("hex"),
  };
}

export const signBytes = (k: TestKey, msg: Uint8Array): Buffer => sign(null, msg, k.privateKey);
export const verifyBytes = (k: TestKey, msg: Uint8Array, sig: Uint8Array): boolean =>
  sig.length === 64 && verify(null, msg, k.publicKey, sig);

/** Every textual form a secret could leak in (seed and full 64-byte secret, hex/base64/array). */
export function secretForms(k: TestKey): string[] {
  const full = Buffer.concat([k.seed, k.pub]);
  return [
    k.seed.toString("hex"),
    k.seed.toString("base64"),
    k.seed.toString("base64url"),
    full.toString("hex"),
    full.toString("base64"),
    k.fileText,
    JSON.stringify([...k.seed]).slice(1, -1),
  ];
}

/** A 32-byte IPC token and its credential-file text (64 lowercase hex + LF, §19.1). */
export function makeToken(): { bytes: Buffer; hex: string; fileText: string } {
  const bytes = randomBytes(32);
  const hex = bytes.toString("hex");
  return { bytes, hex, fileText: `${hex}\n` };
}

// ------------------------------------------------------------------------------------------------ report

export interface ReportSpec {
  programId: Buffer; // 32
  market: Buffer; // 32
  marketId: bigint;
  sourceId: number;
  rulesHash: Buffer; // 32
  outcome: number; // 0 YES, 1 NO (2 = VOID, never signed)
  valueMm: number;
  observedUntil: bigint;
  rawDataHash: Buffer; // 32
  nonce: bigint;
}

/** SPEC §5.1 (programs/pow_markets/src/instructions/propose_resolution.rs offsets), written out by hand. */
export function reportBytes(r: ReportSpec): Buffer {
  const b = Buffer.alloc(REPORT_LEN);
  b.write(TAG, 0, "ascii");
  r.programId.copy(b, 16);
  r.market.copy(b, 48);
  b.writeBigUInt64LE(r.marketId, 80);
  b.writeUInt16LE(r.sourceId, 88);
  r.rulesHash.copy(b, 90);
  b.writeUInt8(r.outcome, 122);
  b.writeUInt32LE(r.valueMm, 123);
  b.writeBigInt64LE(r.observedUntil, 127);
  r.rawDataHash.copy(b, 135);
  b.writeBigUInt64LE(r.nonce, 167);
  return b;
}

/** A fixed, readable 32-byte value: `fill` repeated, or 00 01 … 1f. */
export const bytes32 = (fill?: number): Buffer =>
  fill === undefined
    ? Buffer.from(Array.from({ length: 32 }, (_, i) => i))
    : Buffer.alloc(32, fill);

export const RULES_HASH = bytes32();
export const RULES_HEX = RULES_HASH.toString("hex");

// ------------------------------------------------------------------------------------------------ POWOBS

export type Day = [day: string, mm: number, sourceId?: number];

/** §4.3 / SPEC §6.3: POWOBS/1 (`day,mm`) or POWOBS/2 (`day,mm,source_id`), LF, final LF. */
export function powobs(format: 1 | 2, sourceId: number, rulesHex: string, days: Day[]): string {
  const lines = days.map(([d, mm, s]) =>
    format === 2 ? `${d},${String(mm)},${String(s ?? sourceId)}` : `${d},${String(mm)}`,
  );
  return `POWOBS/${String(format)}\nsource_id=${String(sourceId)}\nrules_hash=${rulesHex}\n${lines
    .map((l) => l + "\n")
    .join("")}`;
}

// ------------------------------------------------------------------------------------------------ IPC v2 MACs

export const hmacHex = (key: Uint8Array, s: string): string =>
  createHmac("sha256", key).update(Buffer.from(s, "utf8")).digest("hex");

/** §19.2: HMAC-SHA256(token, "POW_ORACLE_IPC_REQ/2" ‖ LF ‖ op ‖ LF ‖ signer ‖ LF ‖ id ‖ LF ‖ ts ‖ LF ‖ arg). */
export const reqMac = (
  token: Uint8Array,
  op: string,
  signer: string,
  id: string,
  ts: number,
  arg: string,
): string => hmacHex(token, `POW_ORACLE_IPC_REQ/2\n${op}\n${signer}\n${id}\n${String(ts)}\n${arg}`);

/**
 * Response MAC (§19.2 as amended by §19.7a item 7: every response field except `mac`, including `check` and
 * `retry_after_s`). ASSUMED byte encoding, which §19.7a leaves open ("the same canonical encoding as requests"):
 * HMAC-SHA256(token, "POW_ORACLE_IPC_RESP/2" ‖ LF ‖ <compact JSON of the response without `mac`, keys in the
 * order sent>). Every test computes it only through this function, so a different encoding is a one-line change.
 */
export function respMacOf(token: Uint8Array, response: Record<string, unknown>): string {
  const rest = Object.fromEntries(Object.entries(response).filter(([k]) => k !== "mac"));
  return hmacHex(token, `POW_ORACLE_IPC_RESP/2\n${JSON.stringify(rest)}`);
}

let idCounter = 0;
/** 32 lowercase hex, unique per call. */
export const freshId = (): string =>
  createHash("sha256")
    .update(`id-${String(process.pid)}-${String(++idCounter)}-${String(Math.random())}`)
    .digest("hex")
    .slice(0, 32);

export interface ReqOpts {
  v?: unknown;
  op?: string;
  signer?: string;
  id?: string;
  ts?: number;
  body?: unknown;
  mac?: string;
  macToken?: Uint8Array; // compute the MAC with another token
}
/** A well-formed v2 request line (with LF) for `op`, unless overridden. */
export function request(
  token: Uint8Array,
  letter: string,
  op: string,
  arg: string,
  o: ReqOpts = {},
): string {
  const id = o.id ?? freshId();
  const ts = o.ts ?? Date.now();
  const opName = o.op ?? op;
  const body =
    o.body ?? (op === "observe" ? { market: arg } : op === "sign" ? { report: arg } : {});
  const mac = o.mac ?? reqMac(o.macToken ?? token, opName, o.signer ?? letter, id, ts, arg);
  return (
    JSON.stringify({ v: o.v ?? 2, op: opName, signer: o.signer ?? letter, id, ts, body, mac }) +
    "\n"
  );
}

// ------------------------------------------------------------------------------------------------ sockets

export interface Talk {
  text: string;
  timedOut: boolean;
  closedAfterMs: number;
  error: string | null;
}

/**
 * Connects to a unix socket, writes `data` (unless null), and resolves with everything read until the peer
 * closes (or `timeoutMs`, then `timedOut`). `closedAfterMs` is the time from connect to the peer's close.
 */
export function talk(path: string, data: string | Buffer | null, timeoutMs = 8_000): Promise<Talk> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const chunks: Buffer[] = [];
    let done = false;
    const s = createConnection(path);
    const finish = (timedOut: boolean, error: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      s.destroy();
      resolve({
        text: Buffer.concat(chunks).toString("utf8"),
        timedOut,
        closedAfterMs: Date.now() - t0,
        error,
      });
    };
    const timer = setTimeout(() => {
      finish(true, null);
    }, timeoutMs);
    s.on("connect", () => {
      if (data !== null) s.write(data);
    });
    s.on("data", (c: Buffer) => chunks.push(c));
    s.on("end", () => {
      finish(false, null);
    });
    s.on("close", () => {
      finish(false, null);
    });
    s.on("error", (e: NodeJS.ErrnoException) => {
      finish(false, e.code ?? e.message);
    });
  });
}

/** The first line of a reply, parsed. Fails loudly when there is none. */
export function firstLine(text: string): Record<string, unknown> {
  const nl = text.indexOf("\n");
  const line = nl < 0 ? text : text.slice(0, nl);
  if (line === "") throw new Error(`no reply line (got ${JSON.stringify(text)})`);
  return JSON.parse(line) as Record<string, unknown>;
}

// ------------------------------------------------------------------------------------------------ files

/** Writes a solana-keygen key file with `mode` (credentials-dir style). */
export function writeKeyFile(dir: string, name: string, k: TestKey, mode = 0o400): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, name);
  writeFileSync(p, k.fileText, { mode: 0o600 });
  chmodSync(p, mode);
  return p;
}

/** Every regular file under `dir` (recursively). */
export function allFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Every occurrence of any of `needles` (text or raw bytes) in the files under `dirs` and in `extra` texts. */
export function findLeaks(
  dirs: string[],
  needles: (string | Buffer)[],
  extra: string[] = [],
): string[] {
  const hits: string[] = [];
  const check = (where: string, hay: Buffer): void => {
    for (const n of needles) {
      const nb = typeof n === "string" ? Buffer.from(n, "utf8") : n;
      if (nb.length > 0 && hay.includes(nb))
        hits.push(
          `${where}: ${typeof n === "string" ? n.slice(0, 24) : `<${String(nb.length)} bytes>`}`,
        );
    }
  };
  for (const d of dirs) for (const f of allFiles(d)) check(f, readFileSync(f));
  extra.forEach((t, i) => {
    check(`text#${String(i)}`, Buffer.from(t, "utf8"));
  });
  return hits;
}
