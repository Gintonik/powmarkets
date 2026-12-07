// The goal bar: "4 cm fallen" against "15 cm needed", one thick bar filling white from 0 to
// the line (capped; "reached ✓" once there), and the weather models' totals as one quiet line underneath. Neutral: no
// single-number pick. Used on the home hero, the market cards and the market page's top card.
import type { UnitsHint } from "../lib/units.ts";
import { snowLabel, snowUnit } from "../lib/units.ts";
import { goalFill, goalReached, type ModelTotal } from "../lib/goal.ts";
import { dayChips, inWords } from "../lib/snowbar.ts";
import { clock24, dateLabel, dayLabel, fmtLeft, zoneName } from "../client/time.ts";
import Link from "next/link";
import { Info } from "./Info.tsx";

export type GoalSize = "hero" | "page" | "card";

export interface GoalBarProps {
  size: GoalSize;
  thresholdMm: number;
  /** Counted so far in the window (or the reported result once in); null before anything counts. */
  soFarMm: number | null;
  /** "fallen" while the window runs, "reported" once a result is in. */
  /** "so far" on a depth market's page (the right side says "depth gain needed"). */
  soFarWord: "fallen" | "reported" | "so far";
  /** Depth markets: today's gain still counts until the morning reading locks it ("fallen so far" + an (i)). */
  provisional?: boolean;
  /** The word after the line: "needed" by default; "depth gain needed" on a depth market's page. */
  needWord?: string;
  /** The market page: a small "How it's measured" link to the docs. */
  methodHref?: string;
  /** Set while the window has not started: "Starts in 2d 18h", an empty outlined track (pow.css), and "Starts Tue 08:00
   *  Pacific time" under it. No snow number at all before the window (an empty bar read as "0 cm
   *  fallen"). */
  startsAtS: number | null;
  /** "More snow: from Tue evening, heaviest Wed" under the models' totals (client/snowview.ts); null hides it. */
  timing?: string | null;
  /** A flag about the forecast ("Models disagree"), at the end of the bar's block, under the timing line. */
  flag?: string | null;
  /** Each model's total for the window, smallest first; empty when there is no forecast to show. */
  models: readonly ModelTotal[];
  hint: UnitsHint | null;
  tz: string;
  nowS: number;
  /** Home cards and the featured card: the countdown or so-far, the line and the bar
   *  only; the start time, the models' totals, the timing and the flag stay on the market page. */
  brief?: boolean;
  /** The market page only: next reading, snow on the ground, one chip per counted day. */
  details?: {
    windowDays: readonly { date: string; start: number; end: number }[] | null;
    days?: readonly { day: string; mm: number }[];
    nextReadingS: number | null;
    usualUpdate: string | null;
    depthNowMm: number | null;
  };
}

/** "4.7" from "4.7 in": the forecasts line names the unit once, at the end. */
const numOnly = (label: string) => label.replace(/\u00A0(cm|in)$/, "");
const PROVISIONAL = "Counts until the day's morning reading locks it";

export function GoalBar(p: GoalBarProps) {
  const { thresholdMm, hint } = p;
  const started = p.startsAtS === null;
  const known = p.soFarMm !== null;
  const so = p.soFarMm ?? 0;
  const fill = started ? goalFill(p.soFarMm, thresholdMm) : 0;
  const reached = started && goalReached(p.soFarMm, thresholdMm);
  const d = p.details;
  // Characters on the forecasts line (monospace), so its size fits the width on one line.
  const fcLen =
    p.models.map((x) => `${x.model} ${numOnly(snowLabel(Math.round(x.cm * 10), hint))}`).join(" · ").length + 1 + snowUnit(hint).length;
  const chips = d ? dayChips(d.windowDays, d.days) : [];
  const soon = d?.nextReadingS != null ? inWords(d.nextReadingS, p.nowS) : null;
  return (
    <div className={`goal goal-${p.size}${reached ? " goal-done" : ""}`}>
      <div className="goal-head">
        {p.startsAtS !== null ? (
          <span className="goal-so goal-starts">
            {p.startsAtS > p.nowS ? (
              <>
                Starts in <b className="mono">{fmtLeft(p.startsAtS - p.nowS)}</b>
              </>
            ) : (
              "Starts now"
            )}
          </span>
        ) : !known ? (
          <span className="goal-so goal-measuring">Measuring…</span>
        ) : (
          <span className="goal-so">
            <span className="nw">
              <b className="mono">{snowLabel(so, hint)}</b> {p.soFarWord}
              {p.provisional && p.soFarWord === "fallen" && " so far"}
            </span>
            {p.provisional && (
              <>
                {" "}
                <span className="goal-prov-i">
                  <Info label="About this number">{PROVISIONAL}.</Info>
                </span>
              </>
            )}
          </span>
        )}
        <span className="goal-need nw">
          <b className="mono">{snowLabel(thresholdMm, hint)}</b> {reached ? "reached ✓" : (p.needWord ?? "needed")}
        </span>
      </div>
      <div
        className={`goal-track${started ? "" : " goal-track-wait"}`}
        role="img"
        aria-label={`${!started ? "Not started" : known ? `${snowLabel(so, hint)} ${p.soFarWord}${p.provisional ? " so far" : ""}` : "Measuring"} of ${snowLabel(thresholdMm, hint)} needed`}
      >
        {fill > 0 && <div className="goal-fill" style={{ width: `${(fill * 100).toFixed(2)}%` }} />}
      </div>
      {p.startsAtS !== null && !p.brief && (
        <div className="goal-when">
          Starts {dayLabel(p.startsAtS, p.tz, { month: undefined, day: undefined })} {clock24(p.startsAtS, p.tz)}
          <span className="goal-tz"> {zoneName(p.tz, p.startsAtS)}</span>
        </div>
      )}
      {p.models.length > 0 && !p.brief && (
        <div className="goal-fc" style={{ ["--n" as string]: fcLen, ["--nl" as string]: fcLen + 10 }}>
          <span className="goal-fc-k">Forecasts </span>
          {p.models.map((x, i) => (
            <span key={x.model} className="goal-fc-i">
              {i > 0 && " · "}
              {`${x.model}\u00A0${numOnly(snowLabel(Math.round(x.cm * 10), hint))}`}
            </span>
          ))}
          {` ${snowUnit(hint)}`}
        </div>
      )}
      {p.timing && !p.brief && <div className="goal-timing">{p.timing}</div>}
      {p.flag && !p.brief && (
        <div className="goal-flag">
          <span className="tag tag-warn">{p.flag}</span>
        </div>
      )}
      {d && started && (p.methodHref || d.nextReadingS !== null || d.usualUpdate || d.depthNowMm !== null || chips.length > 0) && (
        <div className="goal-meta">
          {p.methodHref && (
            <Link className="goal-method" href={p.methodHref}>
              How it&apos;s measured
            </Link>
          )}
          {d.nextReadingS !== null && (
            <span>
              Next reading {dayLabel(d.nextReadingS, p.tz, { month: undefined, day: undefined })} {clock24(d.nextReadingS, p.tz)}
              <span className="goal-tz"> {zoneName(p.tz, d.nextReadingS)}</span>
              {soon && <> ({soon})</>}
            </span>
          )}
          {d.nextReadingS === null && d.usualUpdate && (
            <span>
              Reports usually come in around {d.usualUpdate}
              <span className="goal-tz"> {zoneName(p.tz, p.nowS)}</span>
            </span>
          )}
          {d.depthNowMm !== null && (
            <span>
              On the ground now: <b className="mono">{snowLabel(d.depthNowMm, hint)}</b>
            </span>
          )}
          {chips.length > 0 && (
            <span className="goal-chips">
              {chips.map((c) => (
                <span key={c.date} className="goal-chip">
                  {dateLabel(c.date, { month: undefined, day: undefined })} <b className="mono">+{snowLabel(c.mm, hint)}</b>
                </span>
              ))}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
