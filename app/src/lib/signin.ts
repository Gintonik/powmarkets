// The sign-in card's wallet list and devnet tips (wallets with their real icons, Phantom and
// Solflare first, a devnet tip only once a wallet is picked or detected). No browser here: the session hands in the
// wallet adapter's list (installed wallets carry their own icon through Wallet Standard).
import { NAMED_WALLETS } from "./wallets.ts";

export interface SignInWallet {
  name: string;
  /** The wallet's own icon (a data: URL from the adapter / Wallet Standard). */
  icon: string | null;
  /** Installed in this browser (Wallet Standard readyState "Installed"). */
  detected: boolean;
}

export interface SignInRow {
  name: string;
  icon: string | null;
  detected: boolean;
  /** Not available here: the row opens the wallet's official site instead of connecting. */
  installUrl: string | null;
}

/** Phantom and Solflare first (the most used Solana wallets), then Backpack, Jupiter and Ledger. */
export const WALLET_ORDER = ["Phantom", "Solflare", "Backpack", "Jupiter", "Ledger"] as const;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * One row per wallet, in WALLET_ORDER, then any other wallet installed here. A wallet the adapter knows uses its own
 * icon; one it does not know (not installed) uses its official logo and links to its site. Ledger connects over USB
 * from any browser that the adapter supports, so it is a row even when nothing is "detected".
 */
export function signInRows(wallets: readonly SignInWallet[], logos: Readonly<Record<string, string>>): SignInRow[] {
  const rows: SignInRow[] = WALLET_ORDER.map((name) => {
    const w = wallets.find((x) => same(x.name, name));
    const site = NAMED_WALLETS.find((x) => x.name === name)?.url ?? null;
    if (w) return { name, icon: w.icon ?? logos[name] ?? null, detected: w.detected, installUrl: w.detected || name === "Ledger" ? null : site };
    return { name, icon: logos[name] ?? null, detected: false, installUrl: site };
  });
  for (const w of wallets)
    if (w.detected && !WALLET_ORDER.some((n) => same(n, w.name))) rows.push({ name: w.name, icon: w.icon, detected: true, installUrl: null });
  return rows;
}

/**
 * The one-line devnet tip for a wallet, as each wallet's own help pages describe it (checked 2026-12-05):
 * Phantom help.phantom.com "Testnet Mode"; Solflare help "Network" setting; Backpack support "Developer Mode" and the
 * network menu; Jupiter Wallet's settings have no network option; a Ledger has no network setting of its own.
 */
export function devnetTip(name: string): string | null {
  if (same(name, "Phantom")) return "Switch Phantom to devnet: Settings › Developer Settings › Testnet Mode › Solana Devnet.";
  if (same(name, "Solflare")) return "Switch Solflare to devnet: Settings › Network › Devnet.";
  if (same(name, "Backpack")) return "Switch Backpack to devnet: Settings › Preferences › Developer Mode, then pick Solana Devnet in the network menu.";
  if (same(name, "Jupiter")) return "Jupiter Wallet has no devnet switch, so it may show a warning when you sign.";
  if (same(name, "Ledger")) return "Unlock your Ledger and open its Solana app.";
  return null;
}
