"use client";
// Home page top: the featured open market, the "new here" steps, and the empty state.
import Link from "next/link";
import type { MarketSummary } from "../lib/api-types.ts";
import { formatCents, priceCents, volumeShort } from "../lib/money.ts";
import { snowLabel, snowShort } from "../lib/units.ts";
import { useApp } from "../client/app.tsx";
import { useForecast } from "../client/data.ts";
import { modelTotalsOf, provisionalOf, soFarMmOf } from "../client/snowview.ts";
import { namesOf, priceOf } from "../client/market.ts";
import { openedAtPct } from "../lib/opened.ts";
import { useMoney } from "../client/money.ts";
import { showOnboarding } from "../lib/onboarding.ts";
import { dayLabel, fmtLeft, lastDayLabel } from "../client/time.ts";
import { ForecastMini } from "./ForecastMini.tsx";
import { GoalBar } from "./GoalBar.tsx";
import { StateChip } from "./StateChip.tsx";
import { stateOf } from "../client/state.ts";
import { IconLogo } from "./Icons.tsx";
import { Info } from "./Info.tsx";
import { YesNoPills } from "./Pills.tsx";
import { ResortMark } from "./ResortMark.tsx";
import { questionFit } from "./MarketCards.tsx";

export function FeaturedMarket({ m, now }: { m: MarketSummary; now: number | null }) {
  const n = namesOf(m);
  const fc = useForecast(m.market_id);
  const py = priceOf(m);
  const left = now === null ? null : m.window_end - now;
  const windowOpen = now !== null && now >= m.window_start;
  const s = m.snow_so_far;
  const so =
    !windowOpen
      ? `Window opens ${dayLabel(m.window_start, n.tz, { weekday: undefined })}`
      : s.window_total_mm !== null && (s.status === "reported" || s.status === "feed_stale")
        ? snowShort(s.window_total_mm, n.hint) + (s.status === "feed_stale" ? " (may be out of date)" : "")
        : n.depth && (s.status === "feed_unavailable" || s.status === "waiting_first_report")
          ? "No reading yet"
          : s.status === "feed_unavailable"
            ? "No report from the resort yet"
            : "Waiting for reports";
  return (
    <section className="feat" aria-label="Featured market">
      <div className="feat-l">
        <div className="feat-kicker">
          <StateChip s={stateOf(m, now ?? Math.floor(Date.now() / 1000))} />
          {m.phase !== "paused" && left !== null && left > 0 && <span className="feat-left">closes in {fmtLeft(left)}</span>}
          {s.is_live && <span className="tag tag-live">It&apos;s dumping</span>}
        </div>
        <div className="feat-head">
          <ResortMark m={m} size="lg" />
          <div>
            <div className="feat-resort">
              {n.name}
              {n.place && <span className="muted"> · {n.place}</span>}
            </div>
            <h2 className="feat-q" style={questionFit(m, n.hint, n.tz, !!n.stationNote)}>
              <Link className="stretch" href={`/m/?id=${m.market_id}`}>
                <span className="q-amt">{snowLabel(m.threshold_mm, n.hint)}</span> <span className="nw">by {lastDayLabel(m, n.tz)}?</span>
              </Link>
              {n.stationNote && (
                <>
                  {" "}
                  <Info label="Where it is measured">{n.stationNote}</Info>
                </>
              )}
            </h2>
          </div>
        </div>
        <div className="feat-pct">
          <span className="num">{priceCents(py, m.phase === "open")}%</span>
          <span className="lbl">
            chance of YES{" "}
            <Info>
              A YES share costs {formatCents(py, true)} and pays $1 if {n.name} gets {snowLabel(m.threshold_mm, n.hint)} or more. The
              price is what people think the chance is.
            </Info>
          </span>
        </div>
        <YesNoPills m={m} big />
        {/* no price row, price chart, start time, models line or timing here; the
            market page has them */}
        <GoalBar
          size="hero"
          brief
          thresholdMm={m.threshold_mm}
          soFarMm={soFarMmOf(m)}
          soFarWord="fallen"
          provisional={provisionalOf(m)}
          startsAtS={!windowOpen ? m.window_start : null}
          models={modelTotalsOf(m, fc)}
          hint={n.hint}
          tz={n.tz}
          nowS={now ?? m.window_start}
        />
        <div className="feat-meta">
          {[
            m.volume_usdc === null ? null : openedAtPct(m) != null ? `Opened at ${openedAtPct(m)}%` : `${volumeShort(m.volume_usdc)} traded`,
            n.region,
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      </div>
      <div className="feat-r">
        <div className="feat-r-h">
          <span>Forecast for the window</span>
          <Info>Snow forecast from many weather-model runs. The band covers 8 in 10 runs; each thin line is one weather model. The market&apos;s line and opening odds come from the weather models, corrected by each station&apos;s past storms.</Info>
        </div>
        <ForecastMini m={m} fc={fc} hint={n.hint} tz={n.tz} />
      </div>
    </section>
  );
}

export function NoMarkets() {
  return (
    <section className="feat feat-empty" aria-label="No open markets">
      <div className="feat-empty-ic">
        <IconLogo />
      </div>
      <div>
        <h2 className="feat-q">No open markets right now</h2>
        <p className="muted">New markets open when a storm lines up. Check back soon.</p>
      </div>
    </section>
  );
}

/** "New here?" for a visitor: the quick start and the docs. Hidden once they have bet. */
export function Onboarding() {
  const app = useApp();
  const { stats, byMarket } = useMoney(app.address, app.balances.at);
  const mode = app.session.mode;
  if (mode === "loading") return null;
  const show = showOnboarding({
    signedIn: mode === "signed_in",
    faucetClaimed: app.faucetClaimed,
    usdc: app.usdc,
    positions: stats.data === null ? null : byMarket.size,
  });
  if (!show) return null;
  return (
    <section className="onb" aria-label="How to start">
      <div className="onb-t">
        <b>New here?</b> Bet on snow.{" "}
        <span className="onb-links">
          <Link href="/docs/overview/#quick-start">Quick start</Link> · <Link href="/docs/">Documentation</Link>
        </span>
      </div>
    </section>
  );
}
