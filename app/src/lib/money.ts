// Money parsing and display (docs/webapp.md §5.1). No floats anywhere: amounts are bigint micro-USDC.

const GRAMMAR = /^[0-9]{1,7}(?:\.[0-9]{1,6})?$/;
const MAX_MICRO = 1_000_000_000_000n; // $1,000,000

function parseDecimal(s: string): bigint | null {
  if (typeof s !== "string" || !GRAMMAR.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  return BigInt(whole as string) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
}

/** "^\d{1,7}(\.\d{1,6})?$", at most 1,000,000 dollars, to micro-USDC. */
export function parseUsd(s: string): bigint | null {
  const v = parseDecimal(s);
  return v === null || v > MAX_MICRO ? null : v;
}

/**
 * What a player typed in an amount box, in the dot form parseUsd / parseShares read (bug hunt 2026-12-07: "2,5" became
 * 25). One comma is the decimal mark ("2,5" -> "2.5"): a European phone keypad has only a comma. A comma together with
 * a dot, two commas, or a comma before exactly three digits ("1,000") could be a thousands mark: null, and the box says
 * AMBIGUOUS_DECIMAL instead of guessing.
 */
export function readDecimalText(s: string): string | null {
  const commas = s.split(",").length - 1;
  if (commas === 0) return s;
  if (commas > 1 || s.includes(".") || /,[0-9]{3}$/.test(s)) return null;
  return s.replace(",", ".");
}

export const AMBIGUOUS_DECIMAL = "Use one comma or dot, only for cents: 2.50 or 2,50.";

/** What an amount box keeps of a keystroke: digits, dots and commas (readDecimalText decides what they mean). */
export function amountChars(s: string): string {
  return s.replace(/[^0-9.,]/g, "");
}

/** Same grammar and cap, shares to 6-decimal base units. */
export function parseShares(s: string): bigint | null {
  return parseUsd(s);
}

function group(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "$1,234.57"; floor for what the user gets, ceil for what they pay and for fees; negative "−$5.00". */
export function formatUsd(micro: bigint, mode: "floor" | "ceil"): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  let cents = abs / 10_000n;
  if (mode === "ceil" && abs % 10_000n !== 0n) cents += 1n;
  const s = `$${group(cents / 100n)}.${(cents % 100n).toString().padStart(2, "0")}`;
  return neg ? `−${s}` : s;
}

/** Floor to 0.1: "41.3". */
export function formatShares(units: bigint): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const tenths = abs / 100_000n;
  const s = `${group(tenths / 10n)}.${(tenths % 10n).toString()}`;
  return neg ? `−${s}` : s;
}

/**
 * A price in whole cents, the one rule for every price and every "% chance" on the site (bug hunt 2026-12-07: "55%
 * chance" next to "Yes 54¢"): the nearest cent, a half cent to the even cent, so YES and NO always add up to 100¢
 * (54.5¢ -> 54¢ and 45.5¢ -> 46¢); clamped to 1..99 while open (99 and 1 still add up).
 */
export function priceCents(priceBps: number, open: boolean): number {
  const q = Math.floor(priceBps / 100);
  const r = priceBps - q * 100;
  let c = r > 50 || (r === 50 && q % 2 === 1) ? q + 1 : q;
  if (open) c = Math.min(99, Math.max(1, c));
  return c;
}

/** "42¢" (priceCents). */
export function formatCents(priceBps: number, open: boolean): string {
  return `${priceCents(priceBps, open)}¢`;
}

/** "$70", "$1.2k", "$3.4m": money traded, short, for card footers. */
export function volumeShort(microUsdc: string): string {
  let micro: bigint;
  try {
    micro = BigInt(microUsdc);
  } catch {
    return "$0";
  }
  if (micro < 0n) return "$0";
  const dollars = Number(micro / 1_000_000n);
  const tenths = (v: number) => Math.round(v * 10) / 10;
  const fmt = (v: number, unit: string) => `$${v.toFixed(1).replace(/\.0$/, "")}${unit}`;
  if (tenths(dollars / 1_000) >= 1_000) return fmt(tenths(dollars / 1_000_000), "m");
  if (dollars >= 1_000) return fmt(tenths(dollars / 1_000), "k");
  return `$${dollars}`;
}
