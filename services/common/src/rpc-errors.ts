import { SendTransactionError } from "@solana/web3.js";

/**
 * True when an RPC error is a real preflight/simulation failure (a transaction or program error),
 * as opposed to an RPC problem that web3.js also wraps in a SendTransactionError.
 */
export function isPreflightFailure(err: unknown): boolean {
  if (!(err instanceof SendTransactionError)) return false;
  if (/Transaction simulation failed/i.test(err.message)) return true;
  let logs: string[] | undefined;
  try {
    logs = err.logs;
  } catch {
    logs = undefined;
  }
  return Array.isArray(logs) && logs.length > 0;
}
