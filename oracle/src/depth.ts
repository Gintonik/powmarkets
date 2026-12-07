// Depth-gain settlement arithmetic (docs/oracle.md §20.3, rules v4). Pure: no clock, files or network.
// All values are integers (whole millimetres, milliseconds); no floating point anywhere.

/** One reading of a depth station: its timestamp (ms since the epoch, from the payload) and whole mm. */
export interface DepthReading {
  at_ms: number;
  mm: number;
}

export type AnchorResult =
  { mm: number; used: DepthReading[] } | { none: "few" | "spread"; used: DepthReading[] };

/** The half window around a day boundary: 120 minutes each way, both ends included (§20.3 item 2). */
export const ANCHOR_WINDOW_MS = 120 * 60_000;
/** A day's rise above this is broken data (§20.3 item 4): no value for that day. */
export const MAX_DAILY_RISE_MM = 1000;
/** A day's rise below this counts as zero (D46). */
export const RISE_FLOOR_MM = 20;

/**
 * The depth at the anchor `anchorMs` from the readings of one snapshot (§20.3 items 1 and 2).
 * A reading counts if `-50 <= mm <= 0` (read as 0) or `0 < mm <= maxHsMm`; anything else is invalid and
 * absent. The readings used are those within +-120 minutes of the anchor. With `n` of them, sorted, the
 * value is the lower median `v[floor((n - 1) / 2)]` when `n >= 3` and at least `ceil(n / 2)` readings are
 * within 100 mm of it; otherwise `{none: "few"}` (n < 3) or `{none: "spread"}`. The caller checks that the
 * snapshot reaches `anchor + 120 min` (`through_ms`).
 */
export function anchorValue(
  readings: readonly DepthReading[],
  anchorMs: number,
  maxHsMm: number,
): AnchorResult {
  const used: DepthReading[] = [];
  for (const r of readings) {
    if (!Number.isSafeInteger(r.at_ms) || !Number.isSafeInteger(r.mm)) continue;
    if (r.at_ms < anchorMs - ANCHOR_WINDOW_MS || r.at_ms > anchorMs + ANCHOR_WINDOW_MS) continue;
    let mm = r.mm;
    if (mm < 0 && mm >= -50) mm = 0;
    if (mm < 0 || mm > maxHsMm) continue;
    used.push({ at_ms: r.at_ms, mm });
  }
  used.sort((a, b) => a.at_ms - b.at_ms || a.mm - b.mm);
  const n = used.length;
  if (n < 3) return { none: "few", used };
  const sorted = used.map((r) => r.mm).sort((a, b) => a - b);
  const m = sorted[Math.floor((n - 1) / 2)] ?? 0;
  const near = sorted.filter((v) => Math.abs(v - m) <= 100).length;
  if (near < Math.ceil(n / 2)) return { none: "spread", used };
  return { mm: m, used };
}

/**
 * A day's value from its two anchors (§20.3 item 4): `max(0, end - start)`; under 20 mm it counts as 0;
 * more than 1000 mm is broken data (`null`). Never negative. `floorMm` is the entry's floor (§20.17: 10 or 20; default 20).
 */
export function dayRise(
  startMm: number,
  endMm: number,
  floorMm: number = RISE_FLOOR_MM,
): number | null {
  const g = Math.max(0, endMm - startMm);
  if (g > MAX_DAILY_RISE_MM) return null;
  return g >= floorMm ? g : 0;
}
