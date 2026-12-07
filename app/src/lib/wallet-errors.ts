// Wallet-adapter errors in plain words (never a stack trace). Matched by class name, so it also works when the
// error comes from another copy of @solana/wallet-adapter-base.

export type WalletAction = "connect" | "sign" | "message";

const REJECTED = /reject|denied|declin|cancel|closed|dismiss/i;

/** True for anything the wallet adapter throws (they all extend WalletError and carry a Wallet*Error name). */
export function isWalletError(e: unknown): e is Error {
  return e instanceof Error && /^Wallet[A-Za-z]*Error$/.test(e.name);
}

export const SIGN_CANCELLED_TEXT = "You cancelled the signature. Nothing was sent.";
export const CONNECT_CANCELLED_TEXT = "Connection cancelled";

/**
 * Plain text for a wallet error. `walletName` is used by "Install {wallet} first". `action` says what the user
 * was doing when the error carries no class we know (a plain Error that says "User rejected the request").
 */
export function walletErrorText(e: unknown, walletName?: string | null, action: WalletAction = "sign"): string {
  const name = e instanceof Error ? e.name : "";
  const msg = e instanceof Error ? e.message : "";
  const innerErr = e instanceof Error ? (e as { error?: unknown }).error : undefined;
  const inner = innerErr instanceof Error ? innerErr.message : "";
  const rejected = REJECTED.test(msg) || REJECTED.test(inner);
  switch (name) {
    case "WalletNotReadyError":
      return `Install ${walletName && walletName !== "" ? walletName : "your wallet"} first`;
    case "WalletConnectionError":
      return CONNECT_CANCELLED_TEXT;
    case "WalletSignTransactionError":
      return SIGN_CANCELLED_TEXT;
    case "WalletSignMessageError":
      return rejected ? SIGN_CANCELLED_TEXT : "Your wallet couldn't sign that message.";
    case "WalletDisconnectedError":
    case "WalletDisconnectionError":
      return "Your wallet disconnected. Connect it again and retry.";
    case "WalletChainError":
      return "Your wallet isn't on Solana Devnet. Switch it to Devnet in the wallet's settings, then try again.";
    case "WalletTimeoutError":
      return "Your wallet took too long to answer. Try again.";
    case "WalletNotConnectedError":
      return "Connect your wallet first.";
    case "WalletWindowBlockedError":
      return "Your browser blocked the wallet pop-up. Allow pop-ups for this site and try again.";
    case "WalletWindowClosedError":
      return CONNECT_CANCELLED_TEXT;
    case "WalletAccountError":
    case "WalletConfigError":
    case "WalletPublicKeyError":
    case "WalletKeypairError":
      return "This wallet can't do that. Try another wallet.";
    case "WalletLoadError":
      return "Your wallet didn't load. Reload the page and try again.";
    default:
      break;
  }
  if (rejected) return action === "connect" ? CONNECT_CANCELLED_TEXT : SIGN_CANCELLED_TEXT;
  return "Something went wrong with your wallet. Nothing was sent.";
}
