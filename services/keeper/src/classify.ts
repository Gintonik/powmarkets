import {
  SendTransactionError,
  SolanaJSONRPCError,
  TransactionExpiredBlockheightExceededError,
  TransactionExpiredTimeoutError,
} from "@solana/web3.js";
import type { PowCoder } from "../../common/src/idl.ts";
import { isPreflightFailure } from "../../common/src/rpc-errors.ts";
import type { KEEPER_INSTRUCTIONS } from "./tx.ts";

export type FailureKind = "benign" | "transient" | "error";
type Action = (typeof KEEPER_INSTRUCTIONS)[number];

/** docs/services.md §2.6. */
export const BENIGN_ERRORS: Record<Action, readonly string[]> = {
  finalize: ["InvalidState", "DisputeWindowOpen"],
  void_market: ["InvalidState", "TooEarly"],
  void_stale_dispute: ["InvalidState", "RulingTimeoutNotReached"],
  propose_resolution: ["InvalidState", "StaleReport", "ReportTooLate", "InvalidReport"],
};

function messageOf(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return "";
}

function customCode(err: unknown): number | null {
  if (typeof err === "object" && err !== null && !(err instanceof Error)) {
    const ie = (err as { InstructionError?: unknown }).InstructionError;
    if (Array.isArray(ie)) {
      const c = (ie[1] as { Custom?: unknown } | string | undefined) ?? undefined;
      if (typeof c === "object" && typeof c.Custom === "number") return c.Custom;
    }
    return null;
  }
  const msg = messageOf(err);
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(msg);
  if (hex?.[1]) return parseInt(hex[1], 16);
  const json = /"Custom"\s*:\s*(\d+)/.exec(msg);
  if (json?.[1]) return Number(json[1]);
  return null;
}

const PERMANENT_CODES = new Set([-32003, -32006, -32602, -32013]);
const PERMANENT_MESSAGE =
  /signature verification failure|precompile verification failure|too large|signature length mismatch|version is unsupported/i;

/** Send-time rejections that no retry can fix (E5). */
function isPermanentRejection(err: unknown): boolean {
  if (err instanceof SolanaJSONRPCError)
    return (
      (typeof err.code === "number" && PERMANENT_CODES.has(err.code)) ||
      PERMANENT_MESSAGE.test(err.message)
    );
  if (err instanceof SendTransactionError) return PERMANENT_MESSAGE.test(err.message);
  return false;
}

const NETWORK_CODES = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR/;
const NETWORK_NAMES = new Set(["TimeoutError", "AbortError"]);

/** RPC / network trouble (D2): never a program error, never an alert. */
function isNetworkTrouble(err: unknown, depth = 0): boolean {
  if (depth > 3 || err === null || err === undefined) return false;
  if (err instanceof SolanaJSONRPCError) return true;
  if (err instanceof SendTransactionError) return !isPreflightFailure(err);
  if (typeof err === "object") {
    const o = err as { name?: unknown; code?: unknown; cause?: unknown; message?: unknown };
    if (typeof o.name === "string" && NETWORK_NAMES.has(o.name)) return true;
    if (typeof o.code === "string" && NETWORK_CODES.test(o.code)) return true;
    if (err instanceof Error) {
      if (/fetch failed|socket hang up|network error/i.test(err.message)) return true;
      if (NETWORK_CODES.test(err.message)) return true;
      if (/(^|\s)(429|5\d\d)\s+[A-Za-z][A-Za-z ]*:/.test(err.message)) return true;
    }
    return isNetworkTrouble(o.cause, depth + 1);
  }
  return false;
}

export function classifyFailure(
  action: Action,
  err: unknown,
  coder: PowCoder,
): { kind: FailureKind; name: string | null } {
  if (
    err instanceof TransactionExpiredBlockheightExceededError ||
    err instanceof TransactionExpiredTimeoutError
  )
    return { kind: "transient", name: null };
  const msg = messageOf(err);
  if (err === "BlockhashNotFound" || /blockhash not found|BlockhashNotFound/i.test(msg))
    return { kind: "transient", name: null };
  if (/block height exceeded|was not confirmed in/i.test(msg))
    return { kind: "transient", name: null };

  const code = customCode(err);
  const isProgramPath =
    code !== null ||
    isPreflightFailure(err) ||
    (typeof err === "object" &&
      err !== null &&
      !(err instanceof Error) &&
      "InstructionError" in err) ||
    /failed \(\{"err":/.test(msg);
  if (!isProgramPath && !isPermanentRejection(err) && isNetworkTrouble(err))
    return { kind: "transient", name: null };

  const name = code === null ? null : coder.errorName(code);
  if (name !== null && BENIGN_ERRORS[action].includes(name)) return { kind: "benign", name };
  return { kind: "error", name };
}
