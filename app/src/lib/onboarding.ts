// The "New here?" prompt: signed-out visitors may see it. Signed in, it never shows again once the
// faucet record shows a claim for this wallet, the balance is above 0, or the wallet has any position. Only data the page
// already has; no extra network calls. Pure.

export interface OnboardingInput {
  signedIn: boolean;
  /** This wallet has a faucet claim on record. */
  faucetClaimed: boolean;
  /** powUSD balance in base units; null while loading. */
  usdc: bigint | null;
  /** Markets with any position or bet history; null while loading. */
  positions: number | null;
}

export function showOnboarding(i: OnboardingInput): boolean {
  if (!i.signedIn) return true;
  if (i.faucetClaimed) return false;
  if (i.usdc === null || i.positions === null) return false; // wait: never flash it at someone who has played
  return i.usdc === 0n && i.positions === 0;
}
