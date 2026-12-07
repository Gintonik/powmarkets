// Small things kept in this browser only (localStorage): the slippage setting, the last faucet claim per
// wallet, and this wallet's just-landed trades until the indexer catches up (docs/webapp.md §4.7).
import { DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, MIN_SLIPPAGE_BPS } from "../lib/trade.ts";

function get(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function set(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // private mode: the setting just does not stick
  }
}

export function loadSlippageBps(): number {
  const n = Number(get("pow.slippage_bps"));
  return Number.isInteger(n) && n >= MIN_SLIPPAGE_BPS && n <= MAX_SLIPPAGE_BPS ? n : DEFAULT_SLIPPAGE_BPS;
}
export function saveSlippageBps(bps: number): void {
  set("pow.slippage_bps", String(bps));
}

/** The "Collect" banner, closed for this visit (this tab's session): which markets it was showing, per wallet. */
export function loadCollectClosed(wallet: string): string | null {
  try {
    return window.sessionStorage.getItem(`pow.collect_closed.${wallet}`);
  } catch {
    return null;
  }
}
export function saveCollectClosed(wallet: string, key: string): void {
  try {
    window.sessionStorage.setItem(`pow.collect_closed.${wallet}`, key);
  } catch {
    // private mode: it stays closed until the page reloads
  }
}

/** The "pick a nickname" box is offered once per wallet in this browser, not on every visit. */
export function nickAsked(wallet: string): boolean {
  return get(`pow.nick_asked.${wallet}`) === "1";
}
export function markNickAsked(wallet: string): void {
  set(`pow.nick_asked.${wallet}`, "1");
}

export function loadFaucetAt(wallet: string): number {
  const n = Number(get(`pow.faucet_at.${wallet}`));
  return Number.isFinite(n) ? n : 0;
}
export function saveFaucetAt(wallet: string, unixS: number): void {
  set(`pow.faucet_at.${wallet}`, String(unixS));
}

export interface LocalTrade {
  signature: string;
  slot: number;
  market_id: string;
  paid: string; // micro-USDC
  received: string;
}
export function loadLocalTrades(wallet: string): LocalTrade[] {
  try {
    const v = JSON.parse(get(`pow.trades.${wallet}`) ?? "[]");
    return Array.isArray(v) ? (v as LocalTrade[]) : [];
  } catch {
    return [];
  }
}
export function saveLocalTrades(wallet: string, trades: LocalTrade[]): void {
  set(`pow.trades.${wallet}`, JSON.stringify(trades.slice(-100)));
}

/** Remember a just-landed trade of this wallet; it is dropped once the indexer has caught up. */
export function addLocalTrade(wallet: string, t: LocalTrade): void {
  const all = loadLocalTrades(wallet).filter((x) => x.signature !== t.signature);
  all.push(t);
  saveLocalTrades(wallet, all);
}
