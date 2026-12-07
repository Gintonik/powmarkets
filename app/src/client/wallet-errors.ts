// Where the wallet adapter's onError goes: one listener (the app shell) that shows the plain words as a toast.
// A connect failure while the page is only restoring the last wallet (autoConnect) stays silent: the user did
// not ask for anything, so there is nothing to tell them.
import { walletErrorText } from "../lib/wallet-errors.ts";

type Listener = (text: string) => void;
let listener: Listener | null = null;
let userAskedUntil = 0;

export function setWalletErrorListener(l: Listener | null): void {
  listener = l;
}

/** Call when the user clicks Sign in: connect errors in the next minute are theirs to see. */
export function markUserConnect(): void {
  userAskedUntil = Date.now() + 60_000;
}

export function reportWalletError(e: unknown, walletName: string | null): void {
  const name = e instanceof Error ? e.name : "";
  const connectSide = name === "WalletConnectionError" || name === "WalletNotReadyError" || name === "WalletWindowClosedError";
  // Signing failures are thrown to the screen that asked and shown there; do not say them twice.
  if (name === "WalletSignTransactionError" || name === "WalletSignMessageError") return;
  if (connectSide && Date.now() > userAskedUntil) return;
  listener?.(walletErrorText(e, walletName, connectSide ? "connect" : "sign"));
}
