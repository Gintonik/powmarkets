// Pure numbers of the opening-odds tool (docs/pricing.md §11.4.1, §11.4.5, §11.4.6).
// Probabilities are exact rationals (integers); rounding to basis points happens once, in BigInt.

export const r1 = (x: number): number => Math.round(x * 10) / 10;
export const r2 = (x: number): number => Math.round(x * 100) / 100;
export const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
export const r6 = (x: number): number => Math.round(x * 1_000_000) / 1_000_000;

/** ln((o + 10)/(f + 10)); o and f in mm, the 10 mm offset keeps zero gains finite. */
export const lr = (o: number, f: number): number => Math.log((o + 10) / (f + 10));

/** Python statistics.median: middle value, or the mean of the two middle values. */
export function median(xs: readonly number[]): number {
  if (xs.length === 0) throw new Error("median of nothing");
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const mid = s[n >> 1] ?? Number.NaN;
  if (n % 2 === 1) return mid;
  return ((s[(n >> 1) - 1] ?? Number.NaN) + mid) / 2;
}

/** floor((20000·num + den) / (2·den)) in BigInt: num/den in basis points, half rounds up. */
export function roundHalfUpBps(num: bigint, den: bigint): number {
  return Number((20_000n * num + den) / (2n * den));
}

export interface Parts {
  hits: number;
  pairs: number;
}

/** #{(i, j) : Math.exp(logF + e_j) * (v_i + 10) - 10 >= lineMm}, evaluated exactly so. */
export function hitsAt(
  logF: number,
  residuals: readonly number[],
  totals: readonly number[],
  lineMm: number,
): number {
  let hits = 0;
  for (const v of totals)
    for (const e of residuals) if (Math.exp(logF + e) * (v + 10) - 10 >= lineMm) hits += 1;
  return hits;
}

/**
 * The same count for many lines: the adjusted values are computed once with the same expression,
 * sorted, and counted by binary search (so every count equals hitsAt).
 */
export function hitsCounter(
  logF: number,
  residuals: readonly number[],
  totals: readonly number[],
): { pairs: number; hits: (lineMm: number) => number } {
  const adj: number[] = [];
  for (const v of totals) for (const e of residuals) adj.push(Math.exp(logF + e) * (v + 10) - 10);
  adj.sort((a, b) => a - b);
  return {
    pairs: adj.length,
    hits(lineMm: number): number {
      let lo = 0;
      let hi = adj.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((adj[mid] ?? Number.NaN) >= lineMm) hi = mid;
        else lo = mid + 1;
      }
      return adj.length - lo;
    },
  };
}

interface Rat {
  num: bigint;
  den: bigint;
}

/** (1/k)·Σ hits_m/pairs_m as one rational: num = Σ hits_m·D/pairs_m, den = k·D, D = Π pairs_m. */
function pooledRat(parts: readonly Parts[]): Rat {
  const D = parts.reduce((a, p) => a * BigInt(p.pairs), 1n);
  const num = parts.reduce((a, p) => a + BigInt(p.hits) * (D / BigInt(p.pairs)), 0n);
  return { num, den: BigInt(parts.length) * D };
}

/** Equal-weight pooled probability in basis points, rounded once. */
export function pooledBps(parts: readonly Parts[]): number {
  const p = pooledRat(parts);
  return roundHalfUpBps(p.num, p.den);
}

/** opening_bps = min(7000, max(3000, raw)). */
export const clampBps = (raw: number): number => Math.min(7000, Math.max(3000, raw));

/** |P − 1/2| as a rational. */
function dist50(p: Rat): Rat {
  const d = 2n * p.num - p.den;
  return { num: d < 0n ? -d : d, den: 2n * p.den };
}

export const GRID_MM: readonly number[] = Array.from({ length: 300 }, (_, i) => 10 * (i + 1));

/**
 * §11.4.6: over the grid 10..3000 mm, the line whose pooled P is nearest 1/2 (ties: the lower line)
 * and every line with 1/4 <= P <= 7/20.
 */
export function scanLines(at: (lineMm: number) => readonly Parts[]): {
  nearest_50_mm: number;
  band_25_35_mm: number[];
} {
  let best: { line: number; d: Rat } | null = null;
  const band: number[] = [];
  for (const line of GRID_MM) {
    const p = pooledRat(at(line));
    const d = dist50(p);
    if (best === null || d.num * best.d.den < best.d.num * d.den) best = { line, d };
    if (4n * p.num >= p.den && 20n * p.num <= 7n * p.den) band.push(line);
  }
  if (best === null) throw new Error("internal: empty line grid");
  return { nearest_50_mm: best.line, band_25_35_mm: band };
}

/** The point line: 10·floor((exp(logF)·(F + 10) − 10)/10 + 0.5), at least 10 mm. */
export function pointLineMm(logF: number, fMm: number): number {
  return Math.max(10, 10 * Math.floor((Math.exp(logF) * (fMm + 10) - 10) / 10 + 0.5));
}

/** Exact decimal text × num/den, floored once toward −∞ (text: -?digits[.digits]). */
export function floorScaled(text: string, num: bigint, den: bigint): number {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (m === null) throw new Error(`not a decimal: ${text}`);
  const frac = m[3] ?? "";
  const scale = 10n ** BigInt(frac.length);
  const milli = BigInt(`${m[2] ?? "0"}${frac}`) * (m[1] === "-" ? -1n : 1n);
  const p = milli * num;
  const d = den * scale;
  let q = p / d;
  if (p % d !== 0n && p < 0n) q -= 1n;
  return Number(q);
}

/** The value, or an internal error when it is missing (no silent fallbacks). */
export function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`internal: missing ${what}`);
  return v;
}

export interface GridLine {
  line_mm: number;
  label: string;
}

/**
 * A20.1: the station step grid by the source units. `in`: "N inches or more" at floor((2N - 1)*127/10) mm,
 * N = 1..118 (integer form of floor((N - 0.5) * 25.4), never a whole number), label "N in (X.X cm)";
 * any other unit: 50*k mm, k = 1..60, label "K cm".
 */
export function lineGrid(units: "in" | "cm"): { grid: "inch" | "5cm"; lines: GridLine[] } {
  if (units === "in")
    return {
      grid: "inch",
      lines: Array.from({ length: 118 }, (_, i) => {
        const mm = Math.floor(((2 * (i + 1) - 1) * 127) / 10);
        return { line_mm: mm, label: `${(i + 1).toString()} in (${(mm / 10).toFixed(1)} cm)` };
      }),
    };
  return {
    grid: "5cm",
    lines: Array.from({ length: 60 }, (_, i) => ({
      line_mm: 50 * (i + 1),
      label: `${(5 * (i + 1)).toString()} cm`,
    })),
  };
}

/**
 * A20.2: the grid line whose exact pooled P is nearest 1/2 (ties: the lowest line) and the next 4 grid
 * lines above it (fewer near the top, none at the last line).
 */
export function fairLines(
  gridMm: readonly number[],
  at: (lineMm: number) => readonly Parts[],
): { fair_mm: number; fair_up_mm: number[] } {
  let best: { i: number; d: Rat } | null = null;
  gridMm.forEach((line, i) => {
    const d = dist50(pooledRat(at(line)));
    if (best === null || d.num * best.d.den < best.d.num * d.den) best = { i, d };
  });
  const b = best as { i: number; d: Rat } | null;
  if (b === null) throw new Error("internal: empty line grid");
  return {
    fair_mm: must(gridMm[b.i], "fair line"),
    fair_up_mm: gridMm.slice(b.i + 1, b.i + 5),
  };
}

/** A20.3: the fair-line blocks: exact P under 2/5 or over 3/5, and a fair line under 100 mm. */
export function fairBlocks(
  fairMm: number,
  ens: readonly Parts[],
  label?: string,
): { code: string; text: string }[] {
  const p = pooledRat(ens);
  const out: { code: string; text: string }[] = [];
  if (5n * p.num < 2n * p.den || 5n * p.num > 3n * p.den)
    out.push({
      code: "fair_line_off",
      text: `nearest line ${label ?? `${fairMm.toString()} mm`}: model ${(roundHalfUpBps(p.num, p.den) / 100).toFixed(2)}%, outside 40-60% (no fair 50/50 line)`,
    });
  if (fairMm < 100)
    out.push({
      code: "fair_line_under_10cm",
      text: `fair line ${fairMm.toString()} mm is under 10 cm`,
    });
  return out;
}
