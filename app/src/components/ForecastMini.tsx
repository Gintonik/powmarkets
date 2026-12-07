"use client";
// Small forecast chart for the featured market: total new snow over the window, 8 in 10 runs as a band, each weather
// model's own running total as a thin line, and the market's line. It fills the column's height so the hero's two
// columns end level. Display only (forecasts never touch quotes or guards, W10).
import { useEffect, useState } from "react";
import type { ForecastResponse, MarketSummary } from "../lib/api-types.ts";
import { snowShort, type UnitsHint } from "../lib/units.ts";
import { ensembleBands } from "../client/snowview.ts";
import { dateLabel, dayLabel, lastDayS } from "../client/time.ts";

/** Weekday of the k-th measuring day: from the server's first day date when known, else the clock. */
function dayName(m: MarketSummary, k: number, t: number, tz: string): string {
  const wk = { month: undefined, day: undefined } as const;
  const d = m.first_day ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(m.first_day) : null;
  if (d) {
    const shifted = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]) + k, 12)).toISOString().slice(0, 10);
    const s = dateLabel(shifted, wk);
    if (s) return s;
  }
  return dayLabel(Math.min(t, lastDayS(m)), tz, wk);
}

/** The box's size in px (420 x minH until it is measured). A callback ref: the box mounts only once the forecast is in. */
function useBox(minH: number) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 420, h: minH });
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => {
      if (!e) return;
      const w = Math.round(e.contentRect.width);
      const h = Math.max(minH, Math.round(e.contentRect.height));
      if (w > 0) setBox((b) => (b.w === w && b.h === h ? b : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, minH]);
  return [setEl, box] as const;
}

export function ForecastMini({
  m,
  fc,
  hint,
  tz,
}: {
  m: MarketSummary;
  fc: ForecastResponse | null;
  hint: UnitsHint | null;
  tz: string;
}) {
  const [ref, box] = useBox(190);
  const b = ensembleBands(fc);
  if (!b) return <div className="fmini-empty">Forecast unavailable right now.</div>;
  const lines = (fc?.models ?? []).filter(
    (x) => x.cumulative_cm.length === b.steps.length && x.cumulative_cm.every((v) => Number.isFinite(v) && v >= 0),
  );
  const W = box.w;
  const H = box.h;
  const pl = 46;
  const pr = 10;
  const pt = 16;
  const pb = 26;
  const needCm = m.threshold_mm / 10;
  const top = Math.max(needCm, ...b.p90, ...lines.flatMap((x) => x.cumulative_cm), 1) * 1.2;
  const span = Math.max(1, m.window_end - m.window_start);
  const X = (t: number) => pl + (W - pl - pr) * Math.min(1, Math.max(0, (t - m.window_start) / span));
  const Y = (cm: number) => pt + (H - pt - pb) * (1 - cm / top);
  const pts = (vals: number[]) => vals.map((v, i) => `${X(b.steps[i] as number).toFixed(1)},${Y(v).toFixed(1)}`);
  const band = [...pts(b.p90), ...pts(b.p10).reverse()].join(" ");
  // Gridlines on round numbers in the unit people read: inches for US resorts, else cm.
  const perUnit = hint === "us" ? 2.54 : 1;
  const topU = top / perUnit;
  const stepU = topU > 60 ? 20 : topU > 24 ? 10 : topU > 10 ? 5 : 2;
  const ticks: number[] = [];
  for (let u = 0; u * perUnit <= top; u += stepU) ticks.push(u);
  const unit = hint === "us" ? "in" : "cm";
  const days = Math.max(1, Math.round(span / 86_400));
  const dayTicks = Array.from({ length: Math.min(days, 7) }, (_, k) => m.window_start + ((k + 0.5) * span) / days);
  return (
    <div className="fmini-box" ref={ref}>
      <svg className="fmini" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Snow forecast for the window">
        {ticks.map((u) => (
          <g key={u}>
            <line className="g" x1={pl} x2={W - pr} y1={Y(u * perUnit)} y2={Y(u * perUnit)} />
            <text x={pl - 6} y={Y(u * perUnit) + 4} textAnchor="end">
              {u} {unit}
            </text>
          </g>
        ))}
        <polygon className="band" points={band} />
        {lines.map((x) => (
          <polyline key={x.model} className="mline" points={pts(x.cumulative_cm).join(" ")}>
            <title>{x.model}</title>
          </polyline>
        ))}
        <line className="need" x1={pl} x2={W - pr} y1={Y(needCm)} y2={Y(needCm)} />
        <text className="need-t" x={W - pr - 2} y={Y(needCm) - 7} textAnchor="end">
          {snowShort(m.threshold_mm, hint)} needed
        </text>
        {dayTicks.map((t, k) => (
          <text key={t} x={X(t)} y={H - 7} textAnchor="middle">
            {dayName(m, k, t, tz)}
          </text>
        ))}
      </svg>
    </div>
  );
}
