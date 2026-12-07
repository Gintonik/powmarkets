// Wallet decisions that need no browser: whether Privy is mounted at all, which official sites we point to for
// wallets that are not installed, and what a wallet without signMessage (Ledger) is told about nicknames.

/** The wallets we name, each with its official site (shown as "Get Phantom" style links). */
export const NAMED_WALLETS: readonly { name: string; url: string }[] = [
  { name: "Phantom", url: "https://phantom.app/" },
  { name: "Solflare", url: "https://solflare.com/" },
  { name: "Backpack", url: "https://backpack.app/" },
  { name: "Jupiter", url: "https://jup.ag/" },
];

/**
 * The Privy App ID to mount Privy with, or null when Privy must not mount at all (missing, empty or the
 * placeholder that ships in config/web-devnet.json). Wallets work either way; Privy only adds email and Google.
 */
export function privyMount(appId: string | null | undefined): string | null {
  const id = typeof appId === "string" ? appId.trim() : "";
  if (id === "" || /PLACEHOLDER/i.test(id)) return null;
  return id;
}

export const NO_SIGN_MESSAGE_TEXT =
  "Your wallet can't sign messages, so nicknames need Phantom, Solflare, Backpack or Jupiter for now. You can still play.";

/** Nicknames are a signed message. A wallet without signMessage (Ledger often) skips nicknames, nothing else. */
export function nicknamePath(canSignMessages: boolean): "sign" | "unsupported" {
  return canSignMessages ? "sign" : "unsupported";
}
