"use client";
import { Fragment } from "react";
// Forecast spaghetti, day-by-day table and YES price chart (mockup `forecastChart`, `dayParts`, `priceChart`).
// Forecast data only ever feeds these pictures (W10).
import type { ForecastResponse, MarketDetail } from "../lib/api-types.ts";
import { formatCents } from "../lib/money.ts";
import { monotonePath } from "../lib/monotone.ts";
import { elevLabel, snowLabel, snowNum } from "../lib/units.ts";
import { clock24, dayLabel, zoneName } from "../client/time.ts";
import { earlyResultUntil } from "../lib/snowbar.ts";
import { namesOf, priceOf } from "../client/market.ts";

const COLORS: Record<string, string> = {
  ECMWF: "var(--m-ecmwf)",
  GFS: "var(--m-gfs)",
  ICON: "var(--m-icon)",
  GEM: "var(--m-gem)",
};

/** x position 0..1 of each sample: steps are unix seconds, or hour offsets from the window start. */
function xs(steps: number[] | undefined, n: number, start: number, end: number): number[] {
  const span = Math.max(1, end - start);
  if (steps && steps.length === n && n > 1) {
    return steps.map((s) => Math.min(1, Math.max(0, ((s > 1e8 ? s : start + s * 3600) - start) / span)));
  }
  return Array.from({ length: n }, (_, i) => (n > 1 ? i / (n - 1) : 0));
}

/** The measured line: the No red while the measured total is under the line ("not there yet"),
 *  the Yes green once it reaches it. The whole line switches (line, glow, fill, label, the row under the chart). */
export const MEASURED_SHORT = "#FF6B7A"; // = night.css --no
export const MEASURED_REACHED = "#3fb886"; // = lib/market-state.ts TONE_COLOR.green (Settled YES)

export function ForecastChart({ m, fc, nowS }: { m: MarketDetail; fc: ForecastResponse; nowS: number | null }) {
  const n = namesOf(m);
  const W = 600;
  const Ht = 250;
  const L = 38;
  const R = 92;
  const T = 14;
  const B = 30;
  const models = (fc.models ?? []).filter((x) => x.total_cm !== null && x.cumulative_cm.length > 1);
  const ens = fc.ensemble?.cumulative_cm ?? [];
  const thrCm = m.threshold_mm / 10;
  // The measured snow at the settlement station so far: pow-web's line by the settlement rule, so
  // its end is the "so far" number and its marks are the day chips. None before the window; whole after close.
  const meas = m.snow_so_far.measured && m.snow_so_far.measured.line.length > 1 ? m.snow_so_far.measured : null;
  const peak = Math.max(
    thrCm,
    ...(meas ? meas.line.map(([, mm]) => mm / 10) : []),
    ...models.map((x) => Math.max(...x.cumulative_cm)),
    ...ens.map((e) => Math.max(...e)),
    fc.ensemble?.p90_cm ?? 0,
  );
  const top = Math.max(10, Math.ceil((peak * 1.12) / 10) * 10);
  const x = (t: number) => L + t * (W - L - R);
  const y = (v: number) => T + (1 - v / top) * (Ht - T - B);
  const path = (series: number[]) => {
    const px = xs(fc.steps, series.length, m.window_start, m.window_end);
    return series.map((v, i) => `${i ? "L" : "M"}${x(px[i] as number).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  };
  const days = Math.max(1, Math.round((m.window_end - m.window_start) / 86_400));
  // "closes Thu 08:00" under the axis at the window end, like the day names (not inside the plot).
  // It names the last day, so a day's own label goes when the two would touch (11 px mono: ~6.6 px a character); with
  // the resort's zone ("Austrian time", bug hunt 2026-12-07) it can reach past the last day, so every day is checked.
  const closesText = `closes ${dayLabel(m.window_end, n.tz, { month: undefined, day: undefined })} ${clock24(m.window_end, n.tz)} ${zoneName(n.tz, m.window_end)}`;
  const dayText = (d: number) => dayLabel(m.window_start + (d + 1) * 86_400, n.tz, { month: undefined, day: undefined });
  const closesW = closesText.length * 6.6;
  const dayW = (W - L - R) / days;
  const dayHidden = (d: number) => x(1) - closesW < x((d + 0.5) / days) + (dayText(d).length * 6.6) / 2 + 8 && dayW > 0;
  // Gridlines on round numbers in the viewer's unit (cm or in).
  const perUnit = n.hint === "us" ? 2.54 : 1;
  const topU = top / perUnit;
  const stepU = topU > 120 ? 40 : topU > 60 ? 20 : topU > 24 ? 10 : 5;
  const yTicks: number[] = [];
  for (let u = 0; u * perUnit <= top; u += stepU) yTicks.push(u * perUnit);
  const tNow = nowS === null ? null : (nowS - m.window_start) / Math.max(1, m.window_end - m.window_start);
  const tOf = (s: number) => Math.min(1, Math.max(0, (s - m.window_start) / Math.max(1, m.window_end - m.window_start)));
  // Smooth but never past a reading:
  // a monotone curve, a soft glow and a faint fill down to 0, and the models a little dimmer while it shows.
  const measD = meas ? monotonePath(meas.line.map(([t, mm]) => [x(tOf(t)), y(mm / 10)] as const)) : "";
  const measEnd = meas ? (meas.line[meas.line.length - 1] as [number, number]) : null;
  const reached = measEnd !== null && measEnd[1] >= m.threshold_mm;
  const MEASURED = reached ? MEASURED_REACHED : MEASURED_SHORT;
  const atRight = measEnd !== null && tOf(measEnd[0]) >= 0.999;
  // a number without the unit (the axis has it)
  const numOf = (mm: number) => snowLabel(mm, n.hint).replace(/\u00A0(cm|in)$/, "");
  const halo = { stroke: "var(--night)", strokeWidth: 3.5, paintOrder: "stroke" as const, strokeLinejoin: "round" as const };
  const reportedCm = m.snow_so_far.window_total_mm !== null ? m.snow_so_far.window_total_mm / 10 : null;
  // Keep the right-hand labels apart.
  const ends = [
    ...models.map((mod) => ({ k: mod.model, v: mod.total_cm as number, y: y(mod.total_cm as number), measured: false })),
    ...(measEnd && atRight ? [{ k: "live", v: measEnd[1] / 10, y: y(measEnd[1] / 10), measured: true }] : []),
  ].sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) {
    const prev = ends[i - 1] as { y: number };
    const cur = ends[i] as { y: number };
    if (cur.y - prev.y < 13) cur.y = prev.y + 13;
  }
  for (let i = ends.length - 1; i >= 0; i--) {
    const cur = ends[i] as { y: number };
    const below = ends[i + 1] as { y: number } | undefined;
    cur.y = Math.min(cur.y, Ht - B, below ? below.y - 13 : Infinity);
  }
  return (
    <>
    <svg className="chart" viewBox={`0 0 ${W} ${Ht}`} role="img" aria-label="Forecast: cumulative new snow by model">
      {yTicks.map((v) => (
        <g key={v}>
          <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeWidth="1" />
          <text x={L - 8} y={y(v) + 4} textAnchor="end">
            {Math.round(v / perUnit)}
          </text>
        </g>
      ))}
      {Array.from({ length: days + 1 }, (_, d) => (
        <g key={d}>
          <line x1={x(d / days)} x2={x(d / days)} y1={T} y2={Ht - B} stroke="var(--line)" strokeWidth="1" strokeDasharray={d === days ? "0" : "2 4"} />
          {d < days && !dayHidden(d) && (
            <text x={x((d + 0.5) / days)} y={Ht - 10} textAnchor="middle">
              {dayText(d)}
            </text>
          )}
        </g>
      ))}
      {ens.map((e, i) => (
        <path key={i} d={path(e)} fill="none" stroke="var(--fog)" strokeWidth="1" opacity={meas ? ".12" : ".22"} />
      ))}
      {models.map((mod) => (
        <path key={mod.model} d={path(mod.cumulative_cm)} fill="none" stroke={COLORS[mod.model] ?? "var(--fog)"} strokeWidth="2.2" opacity={meas ? ".6" : undefined} />
      ))}
      {tNow !== null && tNow > 0 && tNow < 1 && (
        <g>
          <line x1={x(tNow)} x2={x(tNow)} y1={T} y2={Ht - B} stroke="var(--lift)" strokeWidth="1.5" />
          <text x={x(tNow) + 4} y={T + 10} style={{ fill: "var(--lift)" }}>
            now
          </text>
          {!meas && reportedCm !== null && reportedCm > 0 && (
            <circle cx={x(tNow)} cy={y(reportedCm)} r="5" fill="var(--snow)" stroke="var(--night)" strokeWidth="2" />
          )}
        </g>
      )}
      {meas && measEnd && (
        <g className="measured">
          <title>Measured at the settlement station so far</title>
          <defs>
            <filter id="meas-glow" x="-10%" y="-40%" width="120%" height="180%">
              {/* barely there: just lifts the line off the background */}
              <feGaussianBlur stdDeviation="1.5" />
            </filter>
          </defs>
          {/* no fill under the line (the red/green hue "makes it feel weird") */}
          <path d={measD} fill="none" stroke={MEASURED} strokeWidth="5" opacity=".12" filter="url(#meas-glow)" strokeLinecap="round" />
          <path d={measD} fill="none" stroke={MEASURED} strokeWidth="2.4" strokeLinejoin="round" strokeLinecap="round" />
          {!atRight &&
            // right of the end when there is room, else above it (clear of the right-hand totals)
            (x(tOf(measEnd[0])) + 78 < W - R ? (
              <text x={x(tOf(measEnd[0])) + 8} y={y(measEnd[1] / 10) + 4} className="lab" style={{ fill: MEASURED, ...halo }}>
                live
              </text>
            ) : (
              <text x={x(tOf(measEnd[0])) - 6} y={y(measEnd[1] / 10) - 10} textAnchor="end" className="lab" style={{ fill: MEASURED, ...halo }}>
                live
              </text>
            ))}
        </g>
      )}
      <line x1={L} x2={W - R} y1={y(thrCm)} y2={y(thrCm)} stroke="var(--snow)" strokeWidth="2" strokeDasharray="7 5" />
      <text x={L + 6} y={y(thrCm) - 6} className="lab" style={{ fill: "var(--snow)" }}>
        {snowLabel(m.threshold_mm, n.hint)} line
      </text>
      <text x={x(1)} y={Ht - 10} textAnchor="end">
        {closesText}
      </text>
      {ends.map((e) => (
        <text key={e.k} x={W - R + 8} y={e.y + 4} className="lab" style={{ fill: e.measured ? MEASURED : (COLORS[e.k] ?? "var(--fog)") }}>
          {e.k} {e.measured ? numOf(Math.round(e.v * 10)) : n.hint === "us" ? snowNum(e.v, "us") : Math.round(e.v)}
        </text>
      ))}
    </svg>
    {meas && measEnd && (
      // under the chart only the total so far (no dots, no per-day numbers)
      <div className="meas-row" style={{ color: MEASURED }}>
        {/* each "·" belongs to the item before it, so a wrapped line never starts with one (phone, 2026-12-05) */}
        {[
          <>
            <span className="meas-key" style={{ background: MEASURED }} aria-hidden="true" />
            Live <b className="mono">{snowLabel(measEnd[1], n.hint)}</b>
          </>,
          ...(reached ? ["line reached"] : []),
          // a result counted at the line: the live total goes on, the result doesn't (bug hunt 2026-12-07)
          ...(m.report && earlyResultUntil(m) !== null ? [`result counted at ${snowLabel(m.report.value_mm, n.hint)}`] : []),
        ].map((item, i, all) => (
          <Fragment key={i}>
            {i > 0 && " "}
            <span className="nw">
              {item}
              {i < all.length - 1 && " ·"}
            </span>
          </Fragment>
        ))}
      </div>
    )}
    </>
  );
}

export function DayByDay({ m, fc }: { m: MarketDetail; fc: ForecastResponse }) {
  const hint = namesOf(m).hint;
  const parts = fc.day_parts ?? [];
  if (parts.length === 0) return <p className="note">No day-by-day forecast for the days that are left.</p>;
  const cell = (v: number) => (
    <td style={{ background: `rgba(127,211,247,${Math.min(0.55, 0.06 + v / 30)})` }}>{snowNum(v, hint)}</td>
  );
  const day = (d: string) =>
    new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(
      new Date(`${d}T12:00:00Z`),
    );
  void m;
  return (
    <div className="scroll-x">
      <table className="dp">
        <thead>
          <tr>
            <th />
            {parts.map((p) => (
              <th key={p.date}>{day(p.date)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Morning</th>
            {parts.map((p) => cell(p.morning_cm))}
          </tr>
          <tr>
            <th>Afternoon</th>
            {parts.map((p) => cell(p.afternoon_cm))}
          </tr>
          <tr>
            <th>Night</th>
            {parts.map((p) => cell(p.night_cm))}
          </tr>
          <tr>
            <th>Rain/snow line</th>
            {parts.map((p) => (
              <td key={p.date} className="fl">
                {p.freezing_level_m === null ? "–" : elevLabel(p.freezing_level_m, hint)}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function PriceChart({ m, nowS }: { m: MarketDetail; nowS: number | null }) {
  const W = 600;
  const Ht = 170;
  const L = 34;
  const R = 50;
  const T = 10;
  const B = 24;
  const pts: [number, number][] = [...(m.price_history ?? [])];
  const last = pts[pts.length - 1];
  const open = m.phase === "open" || m.phase === "paused";
  if (open && nowS !== null && (!last || last[0] < nowS)) pts.push([nowS, priceOf(m)]);
  if (pts.length === 0) pts.push([m.window_start, m.opening_p_bps], [m.window_end, priceOf(m)]);
  if (pts.length === 1) pts.push([(pts[0] as [number, number])[0] + 1, (pts[0] as [number, number])[1]]);
  const t0 = (pts[0] as [number, number])[0];
  const t1 = (pts[pts.length - 1] as [number, number])[0];
  const x = (t: number) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (bps: number) => T + (1 - bps / 10_000) * (Ht - T - B);
  const d = pts.map(([t, p], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(p).toFixed(1)}`).join("");
  const lastPt = pts[pts.length - 1] as [number, number];
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${Ht}`} role="img" aria-label="YES price over time">
      <defs>
        <linearGradient id="pg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--ice)" stopOpacity=".28" />
          <stop offset="1" stopColor="var(--ice)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0, 2500, 5000, 7500, 10000].map((p) => (
        <g key={p}>
          <line x1={L} x2={W - R} y1={y(p)} y2={y(p)} stroke="var(--line)" />
          <text x={L - 6} y={y(p) + 4} textAnchor="end">
            {p / 100}¢
          </text>
        </g>
      ))}
      <path d={`${d} L${x(t1)} ${y(0)} L${x(t0)} ${y(0)}Z`} fill="url(#pg)" />
      <path d={d} fill="none" stroke="var(--ice)" strokeWidth="2.2" strokeLinejoin="round" />
      <circle cx={x(lastPt[0])} cy={y(lastPt[1])} r="4.5" fill="var(--ice)" stroke="var(--night)" strokeWidth="2" />
      <text x={x(lastPt[0]) + 8} y={y(lastPt[1]) + 4} className="lab" style={{ fill: "var(--ice)" }}>
        {formatCents(lastPt[1], open)}
      </text>
      <text x={L} y={Ht - 6}>
        opened
      </text>
      <text x={W - R} y={Ht - 6} textAnchor="end">
        {open ? "now" : "closed"}
      </text>
    </svg>
  );
}
