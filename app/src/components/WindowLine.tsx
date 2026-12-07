// The market window as text. Wide: "Depth gain · Wed, Dec 2 08:00 – Sat, Dec 5 08:00 · Alaska time" on one line.
// Phone (nothing wraps): two set lines, "Depth gain · Alaska time" over the dates.
import { windowParts } from "../client/time.ts";

export function WindowLine({
  m,
  tz,
  depth,
  zone,
}: {
  m: { window_start: number; window_end: number; first_day?: string | null; last_day?: string | null };
  tz: string;
  depth: boolean;
  zone: string | null;
}) {
  const w = windowParts(m, tz, depth);
  return (
    <>
      <span className="win-wide">
        {w.kind} · {w.dates}
        {zone && ` · ${zone}`}
      </span>
      <span className="win-narrow">
        <span>
          {w.kind}
          {zone && ` · ${zone}`}
        </span>
        <span>{w.dates}</span>
      </span>
    </>
  );
}
