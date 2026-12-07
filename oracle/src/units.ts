// Unit conversion to whole millimetres (docs/oracle.md §3.7, O5). Pure, exact bigint arithmetic, one
// round down at the end; no floating point touches a value.
//   mm: floor(d / 10^k)         cm: floor(d * 10 / 10^k)
//   m:  floor(d * 1000 / 10^k)  in: floor(d * 254 / (10 * 10^k))   (1 in = 25.4 mm exactly)
// where the decimal is d / 10^k (digits / 10^scale).
export type Unit = "mm" | "cm" | "m" | "in";

export interface Decimal {
  digits: bigint;
  scale: number;
} // value = digits / 10^scale

export type UnitResult<T> =
  { ok: true; value: T } | { ok: false; error: "format" | "range"; detail: string };

const ASCII_WS = new Set(["\t", "\n", "\r", " "]);

function trimAscii(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && ASCII_WS.has(s.charAt(a))) a++;
  while (b > a && ASCII_WS.has(s.charAt(b - 1))) b--;
  return s.slice(a, b);
}

function isDigits(s: string, min: number, max: number): boolean {
  if (s.length < min || s.length > max) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** `^\d{1,6}(\.\d{1,3})?$` after trimming ASCII whitespace; a leading "-" on a valid number is range. */
export function parseDecimal(text: string, opts?: { decimalComma?: boolean }): UnitResult<Decimal> {
  const sep = opts?.decimalComma === true ? "," : ".";
  let t = trimAscii(text);
  let negative = false;
  if (t.startsWith("-")) {
    negative = true;
    t = t.slice(1);
  }
  const at = t.indexOf(sep);
  const intPart = at < 0 ? t : t.slice(0, at);
  const frac = at < 0 ? "" : t.slice(at + 1);
  const valid = isDigits(intPart, 1, 6) && (at < 0 || isDigits(frac, 1, 3));
  if (!valid)
    return { ok: false, error: "format", detail: `not a decimal number: ${JSON.stringify(text)}` };
  if (negative)
    return { ok: false, error: "range", detail: `negative value ${JSON.stringify(text)}` };
  return { ok: true, value: { digits: BigInt(intPart + frac), scale: frac.length } };
}

const FACTOR: Record<Unit, readonly [bigint, bigint]> = {
  mm: [1n, 1n],
  cm: [10n, 1n],
  m: [1000n, 1n],
  in: [254n, 10n],
};

/** Whole millimetres, rounded down once; exact. */
export function toMm(d: Decimal, unit: Unit): number {
  const [num, den] = FACTOR[unit];
  const mm = (d.digits * num) / (den * 10n ** BigInt(d.scale)); // non-negative: truncation is floor
  return Number(mm);
}

export function textToMm(
  text: string,
  unit: Unit,
  opts?: { decimalComma?: boolean; maxDailyMm?: number },
): UnitResult<number> {
  const d = parseDecimal(text, opts?.decimalComma === true ? { decimalComma: true } : undefined);
  if (!d.ok) return d;
  const mm = toMm(d.value, unit);
  const max = opts?.maxDailyMm;
  if (max !== undefined && mm > max)
    return { ok: false, error: "range", detail: `${mm} mm exceeds max_daily_mm ${max}` };
  return { ok: true, value: mm };
}
