// Turns anything that can go wrong while sending into one plain sentence (docs/webapp.md §5.8, §13 ruling 1).
import { friendlyError } from "../lib/errors.ts";
import { sendErrorText, UNCONFIRMED_TEXT } from "../lib/send.ts";
import { WalletChangedError } from "../lib/sign.ts";
import { GuardError } from "../lib/tx.ts";
import { ApiFail, RPC_BUSY, RPC_RATE_LIMITED, RpcError } from "./api.ts";
import { NeedSol, RelayRefused, TxFailed, UncertainSend, coder } from "./chain.ts";
import { PreSignRefused } from "./presign.ts";
import { isWalletError, walletErrorText } from "../lib/wallet-errors.ts";
import { errorDetail } from "../lib/error-detail.ts";

const REJECTED = /reject|denied|declin|cancel|closed|dismiss/i;
export const BUSY_TEXT = "The network is busy. Try again in a few seconds.";

function rawOf(e: unknown): unknown {
  if (e instanceof TxFailed) return e.err;
  if (e instanceof RpcError) return e.rpc;
  return e;
}

/** Plain words for a failed action, plus a short detail of the underlying error (also logged to the console). */
export function explainError(e: unknown): { text: string; name: string | null; detail: string } {
  if (typeof console !== "undefined") console.error("[pow] action failed:", e);
  return { ...explain(e), detail: errorDetail(e) };
}

function explain(e: unknown): { text: string; name: string | null } {
  if ((e instanceof RpcError && (e.rpc.code === RPC_BUSY || e.rpc.code === RPC_RATE_LIMITED)) || (e instanceof ApiFail && e.status === 429))
    return { text: BUSY_TEXT, name: null };
  // Our own WalletChangedError is named like an adapter error (Wallet...Error): check it first.
  if (e instanceof WalletChangedError) return { text: e.message, name: null };
  if (isWalletError(e)) return { text: walletErrorText(e, null, "sign"), name: null };
  if (e instanceof UncertainSend) return { text: UNCONFIRMED_TEXT, name: null };
  if (e instanceof RelayRefused) return { text: e.message, name: e.programError };
  if (e instanceof GuardError) return { text: "Amount too small", name: null };
  if (e instanceof WalletChangedError || e instanceof PreSignRefused || e instanceof NeedSol)
    return { text: e.message, name: null };
  if (e instanceof ApiFail && e.body?.message && e.status !== 502 && e.status !== 503)
    return { text: e.body.message, name: e.body.error ?? null };
  if (e instanceof Error && !(e instanceof TxFailed) && !(e instanceof RpcError) && REJECTED.test(e.message))
    return { text: "Cancelled. Nothing was sent.", name: null };
  // Only a decoded on-chain error (TxFailed) is a signed send; everything else here never reached the chain.
  return sendErrorText(rawOf(e), e instanceof TxFailed, coder);
}

/** True when a send failed only because the price moved past the guard. */
export function isSlippage(e: unknown): boolean {
  return friendlyError(rawOf(e), coder).name === "SlippageExceeded";
}
