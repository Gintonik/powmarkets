// The POW wordmark (brand kit, 2026-12-02): "POW" in Rubik Black, outlined (src/lib/wordmark.ts, generated
// by scripts/brand/gen.py), with the snowflake as its full stop on the baseline. The flake alone is the
// stand-alone logo. Text takes currentColor; the flake is Glacier unless told otherwise.
import type { ReactElement } from "react";
import { WORDMARK } from "../lib/wordmark.ts";

/** The kit's flake, exactly: three round-capped strokes in a 40 x 40 box. */
export const FLAKE_LINES = [
  [20, 4, 20, 36],
  [6.1, 12, 33.9, 28],
  [6.1, 28, 33.9, 12],
] as const;

export function FlakeStrokes({ color }: { color: string }): ReactElement {
  return (
    <g stroke={color} strokeWidth="7" strokeLinecap="round">
      {FLAKE_LINES.map(([x1, y1, x2, y2], i) => (
        <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} />
      ))}
    </g>
  );
}

export function Flake({ size, color = "var(--pow-accent)", className }: { size?: number; color?: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 40 40" width={size} height={size} aria-hidden="true">
      <FlakeStrokes color={color} />
    </svg>
  );
}

export function Wordmark({ height = 22, flake = "var(--pow-accent)", className = "wordmark" }: { height?: number; flake?: string; className?: string }) {
  const f = WORDMARK.flake;
  return (
    <svg className={className} viewBox={WORDMARK.viewBox} height={height} width={Math.round(height * WORDMARK.aspect)} aria-hidden="true">
      <path d={WORDMARK.d} fill="currentColor" />
      <g transform={`translate(${f.x} ${f.y}) scale(${f.size / 40})`}>
        <FlakeStrokes color={flake} />
      </g>
    </svg>
  );
}
