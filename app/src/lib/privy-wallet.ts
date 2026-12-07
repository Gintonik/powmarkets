// Which Privy wallet the app signs with (audit, 2026-12-07): only the user's EMBEDDED Solana wallet, never simply the
// first wallet Privy lists. Privy's connected-wallet objects carry no "embedded" flag, so the user's linked accounts
// decide: a wallet counts when its address is a linked Solana wallet of client type "privy".

export interface LinkedAccountLike {
  type: string;
  address?: unknown;
  chainType?: unknown;
  walletClientType?: unknown;
}

/** The addresses of the user's embedded (Privy) Solana wallets. */
export function embeddedSolanaAddresses(linked: readonly LinkedAccountLike[] | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const a of linked ?? []) {
    if (a.type === "wallet" && a.chainType === "solana" && a.walletClientType === "privy" && typeof a.address === "string")
      out.add(a.address);
  }
  return out;
}

/** The listed wallet that is the user's embedded wallet, else null (an external wallet is never picked). */
export function embeddedWalletOf<W extends { address: string }>(
  wallets: readonly W[],
  linked: readonly LinkedAccountLike[] | null | undefined,
): W | null {
  const mine = embeddedSolanaAddresses(linked);
  return wallets.find((w) => mine.has(w.address)) ?? null;
}
