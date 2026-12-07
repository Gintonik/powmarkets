// A smooth line through points that never overshoots them: monotone cubic interpolation (Fritsch–Carlson, the same
// as d3's curveMonotoneX). Between two points the curve stays within their two values, so a flat stretch stays flat
// and a total that only rises never appears to dip. Points are screen coordinates, x strictly increasing.
// The POW Map has the same function (pow-map src/monotone.ts): keep both equal.

type Pt = readonly [number, number];

const sign = (v: number) => (v < 0 ? -1 : 1);

/** The tangent at the middle point of three (d3 slope3). */
function slope3(p0: Pt, p1: Pt, p2: Pt): number {
  const h0 = p1[0] - p0[0];
  const h1 = p2[0] - p1[0];
  const s0 = h0 ? (p1[1] - p0[1]) / h0 : 0;
  const s1 = h1 ? (p2[1] - p1[1]) / h1 : 0;
  const p = (s0 * h1 + s1 * h0) / (h0 + h1 || 1);
  return (sign(s0) + sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p)) || 0;
}

/** The tangent at an end point from its neighbour's (d3 slope2). */
function slope2(p0: Pt, p1: Pt, t: number): number {
  const h = p1[0] - p0[0];
  return h ? ((3 * (p1[1] - p0[1])) / h - t) / 2 : t;
}

/** An SVG path ("M… C…") through the points. */
export function monotonePath(pts: readonly Pt[]): string {
  const f = (v: number) => v.toFixed(1);
  const n = pts.length;
  if (n === 0) return "";
  const first = pts[0] as Pt;
  if (n === 1) return `M${f(first[0])} ${f(first[1])}`;
  if (n === 2) return `M${f(first[0])} ${f(first[1])}L${f((pts[1] as Pt)[0])} ${f((pts[1] as Pt)[1])}`;
  const t: number[] = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) t[i] = slope3(pts[i - 1] as Pt, pts[i] as Pt, pts[i + 1] as Pt);
  t[0] = slope2(pts[0] as Pt, pts[1] as Pt, t[1] as number);
  t[n - 1] = slope2(pts[n - 1] as Pt, pts[n - 2] as Pt, t[n - 2] as number);
  // an end tangent must not overshoot either (same sign as its segment, at most 3x its slope)
  for (const [i, j] of [[0, 1], [n - 1, n - 2]] as const) {
    const a = pts[Math.min(i, j)] as Pt;
    const b = pts[Math.max(i, j)] as Pt;
    const s = b[0] - a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
    const v = t[i] as number;
    t[i] = s === 0 || sign(v) !== sign(s) ? 0 : sign(s) * Math.min(Math.abs(v), 3 * Math.abs(s));
  }
  let d = `M${f(first[0])} ${f(first[1])}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = pts[i] as Pt;
    const [x1, y1] = pts[i + 1] as Pt;
    const dx = (x1 - x0) / 3;
    d += `C${f(x0 + dx)} ${f(y0 + (t[i] as number) * dx)} ${f(x1 - dx)} ${f(y1 - (t[i + 1] as number) * dx)} ${f(x1)} ${f(y1)}`;
  }
  return d;
}
