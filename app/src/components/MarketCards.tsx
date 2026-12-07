"use client";
import Link from "next/link";
import type { CSSProperties } from "react";
import type { UnitsHint } from "../lib/units.ts";
import type { MarketSummary } from "../lib/api-types.ts";
import { priceCents, volumeShort } from "../lib/money.ts";
import { snowLabel } from "../lib/units.ts";
import { dayLabel, fmtLeft, lastDayLabel } from "../client/time.ts";
import { namesOf, priceOf } from "../client/market.ts";
import { openedAtPct } from "../lib/opened.ts";
import { useForecast } from "../client/data.ts";
import { forecastTimingOf, modelTotalsOf, provisionalOf, soFarMmOf } from "../client/snowview.ts";
import { GoalBar } from "./GoalBar.tsx";
import { StateChip } from "./StateChip.tsx";
import { stateOf } from "../client/state.ts";
import { YesNoPills } from "./Pills.tsx";
import { IconClock } from "./Icons.tsx";
import { Info } from "./Info.tsx";
import { ResortMark } from "./ResortMark.tsx";

/** Phone: the question sits on one line, sized to fit (CSS reads its length and whether an (i) follows). */
export const questionFit = (m: MarketSummary, hint: UnitsHint | null, tz: string, info: boolean) =>
  ({ ["--qn"]: `${snowLabel(m.threshold_mm, hint)} by ${lastDayLabel(m, tz)}?`.length, ["--qi"]: info ? "22px" : "0px" }) as CSSProperties;

/** "Alta · Utah, USA" style header line for a market. */
export function regionLine(m: MarketSummary): string {
  const n = namesOf(m);
  return [n.region, n.place].filter(Boolean).join(" · ") || "Resort";
}

export function MarketCard({ m, now }: { m: MarketSummary; now: number | null }) {
  const n = namesOf(m);
  const py = priceOf(m);
  const left = now === null ? null : m.window_end - now;
  const paused = m.phase === "paused";
  return (
    // Five slots, always in this order and always rendered, so cards side by side share their rows (pow.css "card
    // rows"): state (with "It's dumping" and the rules warning at its end), head, Yes/No, snow (countdown or so-far,
    // the line and the bar only; "Models disagree" is on the market page), footer. Optional content goes at
    // the end of its slot, never in a new row in between.
    <article className="card">
      <div className="card-state">
        <StateChip s={stateOf(m, now ?? Math.floor(Date.now() / 1000))} />
        {m.snow_so_far.is_live && <span className="tag tag-live">It&apos;s dumping</span>}
      </div>
      <div className="card-head">
        <ResortMark m={m} />
        <div className="card-t" style={questionFit(m, n.hint, n.tz, !!n.stationNote)}>
          <Link className="stretch" href={`/m/?id=${m.market_id}`}>
            <h3>{n.name}</h3>
            <span className="q">
              <span className="q-amt">{snowLabel(m.threshold_mm, n.hint)}</span> <span className="nw">by {lastDayLabel(m, n.tz)}?</span>
            </span>
          </Link>
          <span className="q">
            {n.stationNote && (
              <>
                {" "}
                <Info label="Where it is measured">{n.stationNote}</Info>
              </>
            )}
          </span>
        </div>
        <div className="card-pct">
          <span className="num">{priceCents(py, m.phase === "open")}%</span>
          <span className="lbl">chance</span>
        </div>
      </div>
      <YesNoPills m={m} />
      <CardSnow m={m} />
      <div className="card-foot">
        {m.volume_usdc !== null && <span>{openedAtPct(m) != null ? `Opened at ${openedAtPct(m)}%` : `${volumeShort(m.volume_usdc)} traded`}</span>}
        {paused ? (
          <span className="left soon">Betting is paused</span>
        ) : (
          <span className={`left ${left !== null && left < 86_400 ? "soon" : ""}`}>
            <IconClock /> {left === null ? "…" : fmtLeft(left)}
          </span>
        )}
        <span className="sp" />
        <span>{n.region ?? "Resort"}</span>
      </div>
    </article>
  );
}

export function MiniCard({ m, now }: { m: MarketSummary; now: number | null }) {
  const n = namesOf(m);
  const src = !n.rulesOk ? "an unconfirmed source" : n.sourceName ? n.sourceName.split(" · ")[0] : "its station";
  let line: string;
  if (m.phase === "result_in" && m.report && now !== null)
    line = `Final in ${fmtLeft(m.report.dispute_deadline - now)} unless someone challenges it`;
  else if (m.phase === "challenged" && m.dispute)
    line = `Challenged · ruling by ${dayLabel(m.dispute.ruling_deadline, n.tz)}`;
  else if (m.phase === "called_off") line = "Called off: resolves 50/50 · each share pays 50¢";
  else if (m.phase === "waiting") line = `Waiting for a result from ${src}`;
  else line = `Settled ${dayLabel(m.window_end, n.tz)} from ${src}`;
  return (
    <Link className="mcard" href={`/m/?id=${m.market_id}`}>
      <div className="t">
        <span className="n">{n.name}</span>
        <StateChip s={stateOf(m, now ?? Math.floor(Date.now() / 1000))} />
      </div>
      <div className="s">
        {snowLabel(m.threshold_mm, n.hint)} <span className="nw">by {lastDayLabel(m, n.tz)}?</span> ·{" "}
        {n.region ?? "Resort"}
      </div>
      <div className="s">{line}</div>
    </Link>
  );
}

/** The card's goal bar: fallen (or "Starts …") against the line, and the models' totals. */
function CardSnow({ m }: { m: MarketSummary }) {
  const fc = useForecast(m.market_id);
  const n = namesOf(m);
  const nowS = Math.floor(Date.now() / 1000);
  return (
    <GoalBar
      size="card"
      brief
      thresholdMm={m.threshold_mm}
      soFarMm={soFarMmOf(m)}
      soFarWord="fallen"
      provisional={provisionalOf(m)}
      startsAtS={nowS < m.window_start ? m.window_start : null}
      models={modelTotalsOf(m, fc)}
      hint={n.hint}
      tz={n.tz}
      nowS={nowS}
    />
  );
}
