// Display helpers for the screens (dollars and cents only, never token words).
import { formatUsd } from "../lib/money.ts";
import { toCent } from "../lib/pnl.ts";

export { formatUsd };

/**
 * "+$12.00" / "−$5.00" / "$0.00" for profit lines: the nearest cent (toCent, halves away from zero), the same rule as
 * the profile's bet lines, so the board and the profile show the same cent (bug hunt 2026-12-07: +$40.47 vs +$40.48).
 */
export function usdSigned(micro: bigint): string {
  const c = toCent(micro);
  return c > 0n ? `+${formatUsd(c, "floor")}` : formatUsd(c, "floor");
}

/** "1 bet", "2 bets". */
export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Price impact, one decimal: 240 -> "2.4%". */
export function pct1(bps: number): string {
  return `${Math.floor(bps / 100)}.${Math.floor((bps % 100) / 10)}%`;
}

/** Tenths of a cent for an average price: "47.6¢". */
export function avgCents(amountMicro: bigint, sharesUnits: bigint): string {
  if (sharesUnits <= 0n) return "0¢";
  const tenths = (amountMicro * 1000n) / sharesUnits; // micro per unit -> tenths of a cent
  return `${tenths / 10n}.${tenths % 10n}¢`;
}

export function slipText(bps: number): string {
  return `${Math.floor(bps / 100)}${bps % 100 === 0 ? "" : `.${Math.floor((bps % 100) / 10)}`}%`;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
}

export function shortAddr(a: string): string {
  return a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

/** Exact decimal text of a 6-decimal amount, trailing zeros trimmed: 41300000 -> "41.3". */
export function unitsToDecimal(u: bigint): string {
  const w = u / 1_000_000n;
  const f = (u % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return f ? `${w}.${f}` : `${w}`;
}
