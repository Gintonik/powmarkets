// docs/webapp.md §3.6 (W2, W3): the /api/rpc allow-list, parameter limits, program filter and
// redaction. Pure functions; the HTTP forwarding is in server.ts.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

export const RPC_METHODS: readonly string[] = [
  "getGenesisHash",
  "getSlot",
  "getBlockHeight",
  "getLatestBlockhash",
  "getSignatureStatuses",
  "getBalance",
  "getAccountInfo",
  "getMultipleAccounts",
  "getTokenAccountsByOwner",
  "getMinimumBalanceForRentExemption",
  "getFeeForMessage",
  "simulateTransaction",
  "sendTransaction",
];

export type RpcCheck =
  | { ok: true; method: string; isSend: boolean; isSimulate: boolean }
  | { ok: false; status: 400 | 413; code: number; message: string };

const MAX_TX_BYTES = 1232;
const MAX_IXS = 12;
const MAX_KEYS = 20;
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const TOKENKEG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const COMMITMENTS = ["processed", "confirmed", "finalized"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function bytes58(v: unknown, len: number): boolean {
  if (typeof v !== "string" || v.length === 0 || v.length > 100) return false;
  try {
    return bs58.decode(v).length === len;
  } catch {
    return false;
  }
}
const isPubkey = (v: unknown): boolean => bytes58(v, 32);
const isSig = (v: unknown): boolean => bytes58(v, 64);

function b64(v: unknown, maxBytes: number): Buffer | null {
  if (typeof v !== "string" || v.length === 0 || v.length > Math.ceil(maxBytes / 3) * 4 + 4)
    return null;
  if (v.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) return null;
  const b = Buffer.from(v, "base64");
  return b.length <= maxBytes ? b : null;
}

/** A config object with only `allowed` keys, each passing its check. */
function cfg(v: unknown, allowed: Record<string, (x: unknown) => boolean>): boolean {
  if (!isObj(v)) return false;
  return Object.keys(v).every(
    (k) => Object.hasOwn(allowed, k) && (allowed[k] as (x: unknown) => boolean)(v[k]),
  );
}
const commitment = (x: unknown): boolean => typeof x === "string" && COMMITMENTS.includes(x);
const uint =
  (max: number) =>
  (x: unknown): boolean =>
    typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max;
const minContextSlot = uint(Number.MAX_SAFE_INTEGER);
const BASIC = { commitment, minContextSlot };
const dataSlice = (x: unknown): boolean =>
  cfg(x, { offset: uint(Number.MAX_SAFE_INTEGER), length: uint(4096) }) &&
  Object.hasOwn(x as Obj, "length");
const ACCOUNT_CFG = {
  ...BASIC,
  encoding: (x: unknown) => x === "base64" || x === "jsonParsed",
  dataSlice,
};
const withEncoding = (v: unknown, allowed: Record<string, (x: unknown) => boolean>): boolean =>
  cfg(v, allowed) && Object.hasOwn(v as Obj, "encoding");

/** Every top-level program ∈ {program, ATA, Compute Budget}; no lookup tables; ≤ 12 instructions. */
export function txPassesProgramFilter(base64Tx: string, programId: PublicKey): boolean {
  const raw = b64(base64Tx, MAX_TX_BYTES);
  if (!raw) return false;
  try {
    const tx = VersionedTransaction.deserialize(raw);
    const msg = tx.message;
    if (msg.addressTableLookups.length > 0) return false;
    const ixs = msg.compiledInstructions;
    if (ixs.length === 0 || ixs.length > MAX_IXS) return false;
    const allowed = new Set([programId.toBase58(), ATA_PROGRAM, COMPUTE_BUDGET]);
    return ixs.every((ix) => {
      const k = msg.staticAccountKeys[ix.programIdIndex];
      return k !== undefined && allowed.has(k.toBase58());
    });
  } catch {
    return false;
  }
}

function paramsOk(method: string, p: unknown[], programId: PublicKey): boolean {
  const [a, b, c] = p;
  const n = p.length;
  switch (method) {
    case "getGenesisHash":
    case "getSlot":
    case "getBlockHeight":
      return n === 0 || (n === 1 && cfg(a, BASIC));
    case "getLatestBlockhash":
      return (
        n === 0 ||
        (n === 1 &&
          cfg(a, { commitment: (x) => x === "confirmed" || x === "finalized", minContextSlot }))
      );
    case "getSignatureStatuses":
      return (
        (n === 1 || n === 2) &&
        Array.isArray(a) &&
        a.length >= 1 &&
        a.length <= MAX_KEYS &&
        a.every(isSig) &&
        (n === 1 || cfg(b, { searchTransactionHistory: (x) => typeof x === "boolean" }))
      );
    case "getBalance":
      return (n === 1 || n === 2) && isPubkey(a) && (n === 1 || cfg(b, BASIC));
    case "getAccountInfo":
      return n === 2 && isPubkey(a) && withEncoding(b, ACCOUNT_CFG);
    case "getMultipleAccounts":
      return (
        n === 2 &&
        Array.isArray(a) &&
        a.length >= 1 &&
        a.length <= MAX_KEYS &&
        a.every(isPubkey) &&
        withEncoding(b, ACCOUNT_CFG)
      );
    case "getTokenAccountsByOwner":
      return (
        n === 3 &&
        isPubkey(a) &&
        (cfg(b, { mint: isPubkey }) || cfg(b, { programId: (x) => x === TOKENKEG })) &&
        Object.keys(b as Obj).length === 1 &&
        withEncoding(c, ACCOUNT_CFG)
      );
    case "getMinimumBalanceForRentExemption":
      return (n === 1 || n === 2) && uint(10_000)(a) && (n === 1 || cfg(b, BASIC));
    case "getFeeForMessage":
      return (n === 1 || n === 2) && b64(a, MAX_TX_BYTES) !== null && (n === 1 || cfg(b, BASIC));
    case "simulateTransaction":
      return (
        n === 2 &&
        withEncoding(b, {
          encoding: (x) => x === "base64",
          commitment,
          sigVerify: (x) => typeof x === "boolean",
          replaceRecentBlockhash: (x) => typeof x === "boolean",
          innerInstructions: (x) => typeof x === "boolean",
          minContextSlot,
        }) &&
        typeof a === "string" &&
        txPassesProgramFilter(a, programId)
      );
    case "sendTransaction":
      return (
        n === 2 &&
        withEncoding(b, {
          encoding: (x) => x === "base64",
          skipPreflight: (x) => x === false,
          preflightCommitment: commitment,
          maxRetries: uint(5),
          minContextSlot,
        }) &&
        typeof a === "string" &&
        txPassesProgramFilter(a, programId)
      );
    default:
      return false;
  }
}

/** §3.6 steps 1 and 3 (the size and content-type checks happen before parsing). */
export function checkRpcRequest(body: unknown, programId: PublicKey): RpcCheck {
  if (Array.isArray(body))
    return { ok: false, status: 400, code: -32600, message: "batch not allowed" };
  if (!isObj(body) || body.jsonrpc !== "2.0")
    return { ok: false, status: 400, code: -32600, message: "invalid request" };
  const id = body.id;
  const idOk =
    (typeof id === "number" && Number.isFinite(id)) || (typeof id === "string" && id.length <= 64);
  if (!idOk) return { ok: false, status: 400, code: -32600, message: "invalid request" };
  const method = body.method;
  const params = body.params ?? [];
  if (
    typeof method !== "string" ||
    !RPC_METHODS.includes(method) ||
    !Array.isArray(params) ||
    !paramsOk(method, params, programId)
  )
    return { ok: false, status: 400, code: -32601, message: "method not allowed" };
  return {
    ok: true,
    method,
    isSend: method === "sendTransaction",
    isSimulate: method === "simulateTransaction",
  };
}

/** Replaces the API key (query values, long path parts), the upstream host and "api-key". */
export function redactUpstream(text: string, rpcUrl: string): string {
  const secrets: string[] = [];
  try {
    const u = new URL(rpcUrl);
    secrets.push(u.href, u.host, u.hostname);
    for (const v of u.searchParams.values()) if (v.length >= 4) secrets.push(v);
    for (const part of u.pathname.split("/")) if (part.length >= 8) secrets.push(part);
    if (u.password) secrets.push(u.password);
    if (u.username) secrets.push(u.username);
  } catch {
    /* nothing to extract */
  }
  let out = text;
  for (const s of secrets.filter((x) => x !== "").sort((x, y) => y.length - x.length))
    out = out.split(s).join("[redacted]");
  return out.replace(/api-key/gi, "[redacted]");
}
