// The home card's YES-price sparkline (fill the dead space under the featured market). Pure: the
// path from market open to now, the current dot and the change today (or since open when younger than a day).

import { priceCents } from "./money.ts";

export interface SparkModel {
  /** SVG path in a 0..100 x 0..100 box (y down), and the same closed for the area. */
  line: string;
  area: string;
  dot: { x: number; y: number };
  startBps: number;
  nowBps: number;
  /** Whole cents; null when there is nothing to compare. */
  change: { cents: number; since: "today" | "since open" } | null;
}

const DAY = 86_400;

/** history: [unix, price_yes_bps] ascending, from the market's price history; the current price is appended. */
export function sparkModel(history: readonly (readonly [number, number])[], nowS: number, priceBps: number): SparkModel | null {
  const pts = history.filter(([t, p]) => Number.isFinite(t) && Number.isFinite(p) && t <= nowS).map(([t, p]) => [t, p] as [number, number]);
  if (pts.length === 0) return null;
  pts.push([nowS, priceBps]);
  const t0 = pts[0]![0];
  const span = Math.max(nowS - t0, 1);
  const ps = pts.map(([, p]) => p);
  // vertical range: the prices seen, padded by 5¢, at least 10¢ tall, inside 0..100¢
  let lo = Math.max(0, Math.min(...ps) - 500);
  let hi = Math.min(10_000, Math.max(...ps) + 500);
  if (hi - lo < 1_000) {
    const mid = (hi + lo) / 2;
    lo = Math.max(0, mid - 500);
    hi = Math.min(10_000, lo + 1_000);
  }
  const x = (t: number) => ((t - t0) / span) * 100;
  const y = (p: number) => 100 - ((p - lo) / (hi - lo)) * 100;
  const r = (v: number) => Math.round(v * 100) / 100;
  // a step line: the price holds until the next trade
  let line = `M${r(x(pts[0]![0]))} ${r(y(pts[0]![1]))}`;
  for (let i = 1; i < pts.length; i++) line += `H${r(x(pts[i]![0]))}V${r(y(pts[i]![1]))}`;
  const area = `${line}V100H${r(x(t0))}Z`;
  const cut = nowS - DAY;
  const before = pts.filter(([t]) => t <= cut);
  const ref = before.length > 0 ? { p: before[before.length - 1]![1], since: "today" as const } : { p: pts[0]![1], since: "since open" as const };
  const cents = priceCents(priceBps, true) - priceCents(ref.p, true);
  return {
    line,
    area,
    dot: { x: 100, y: r(y(priceBps)) },
    startBps: pts[0]![1],
    nowBps: priceBps,
    change: pts.length > 1 ? { cents, since: ref.since } : null,
  };
}
