import Head from "next/head";
import { MAP_URL } from "../../components/ProfileCard.tsx";
import { mapLinkFor, mapThumbFor } from "../../lib/map-link.ts";
import { MapThumb } from "../../components/MapThumb.tsx";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useState, type CSSProperties } from "react";
import { countedDays, earlyResultUntil, nextReading } from "../../lib/snowbar.ts";
import { formatCents, priceCents, volumeShort } from "../../lib/money.ts";
import { openedAtPct } from "../../lib/opened.ts";
import { allowedActions } from "../../lib/status.ts";
import { snowSoFarText } from "../../lib/snow.ts";
import { snowLabel } from "../../lib/units.ts";
import type { Side } from "../../lib/trade.ts";
import { useApp } from "../../client/app.tsx";
import { useChainNow, useForecast, useMarket } from "../../client/data.ts";
import { holdingsOf, namesOf, priceOf } from "../../client/market.ts";
import { playable } from "../../lib/playable.ts";
import { useMoney } from "../../client/money.ts";
import { provisionalOf, soFarMmOf } from "../../client/snowview.ts";
import { fmtAgo, fmtLeft, lastDayLabel, timeLabel } from "../../client/time.ts";
import { BackPool } from "../../components/BackPool.tsx";
import { DayByDay, ForecastChart, PriceChart } from "../../components/Charts.tsx";
import { IconBack } from "../../components/Icons.tsx";
import { regionLine } from "../../components/MarketCards.tsx";
import { ResortMark } from "../../components/ResortMark.tsx";
import { YesNoPills } from "../../components/Pills.tsx";
import { PositionCard, ResultPanel } from "../../components/ResultPanel.tsx";
import { RulesPanel } from "../../components/RulesPanel.tsx";
import { Fold } from "../../components/Fold.tsx";
import { Info } from "../../components/Info.tsx";
import { GoalBar } from "../../components/GoalBar.tsx";
import { StateChip } from "../../components/StateChip.tsx";
import { stateOf } from "../../client/state.ts";
import { TradePanel } from "../../components/TradePanel.tsx";
import { METHOD_HREF } from "../../lib/settle-words.ts";

export default function MarketPage() {
  const router = useRouter();
  const raw = router.query.id;
  // the first client render matches the static HTML ("Loading…"): on /m/ with no id the router is ready at once, and
  // "not found" in that first render was React error #418 (bug hunt 2026-12-07)
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const ready = mounted && router.isReady;
  const id = ready && typeof raw === "string" && /^\d{1,20}$/.test(raw) ? raw : null;
  const sideQ = router.query.side === "no" ? "no" : "yes";
  const modeQ = router.query.mode === "sell" ? "sell" : "buy";
  const app = useApp();
  const poll = useMarket(id);
  const m = poll.data;
  // the forecast only for a market that exists (no 404 request for /m/?id=999)
  const fc = useForecast(m ? id : null);
  const now = useChainNow(m?.chain_now ?? null, poll.at);
  const { byMarket } = useMoney(app.address, app.balances.at);
  const [pick, setPick] = useState<{ side: Side; n: number } | null>(null);
  const pickSide = (side: Side) => {
    setPick((p) => ({ side, n: (p?.n ?? 0) + 1 }));
    document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const back = (
    <Link className="back" href="/">
      <IconBack /> Markets
    </Link>
  );

  if (ready && id === null)
    return (
      <>
        {back}
        <div className="empty">
          <b>We couldn&apos;t find that market.</b>
          <Link href="/">See the storms rolling in</Link>
        </div>
      </>
    );
  if (!m) {
    return (
      <>
        {back}
        {poll.error && (poll.error as { status?: number }).status === 404 ? (
          // a market that doesn't exist: "Try again" can never help
          <div className="empty">
            <b>We couldn&apos;t find that market.</b>
            <Link href="/">See the storms rolling in</Link>
          </div>
        ) : poll.error ? (
          <div className="empty">
            <b>Can&apos;t load this market right now.</b>
            <button className="btn btn-ghost" onClick={poll.reload}>
              Try again
            </button>
          </div>
        ) : (
          <div className="empty">
            <b>Loading…</b>
          </div>
        )}
      </>
    );
  }

  const n = namesOf(m);
  const h = holdingsOf(m, app.balances.data);
  // A market whose rules don't check is off the site: to everyone but its holders the page is
  // the same as a market that doesn't exist; holders keep it, to sell or claim, with betting closed.
  if (!playable(m) && !(h.yes > 0n || h.no > 0n || h.lp > 0n)) {
    const waiting = app.address !== null && app.balances.data === null;
    return (
      <>
        {back}
        <div className="empty">
          <b>{waiting ? "Loading…" : "We couldn't find that market."}</b>
          {!waiting && <Link href="/">See the storms rolling in</Link>}
        </div>
      </>
    );
  }
  const phase = m.phase;
  const open = phase === "open";
  const nowS = now ?? m.chain_now ?? null;
  // Chain time when known, else this device's clock; never 0 (a 0 clock showed "closed" next to a live challenge
  // button, and would have kept the button after the deadline: 2026-12-04). The program checks the deadline itself.
  const clockS = nowS ?? Math.floor(Date.now() / 1000);
  // a hidden market's page is unlisted: no map link or thumbnail (it is not on the map either)
  const mapHref = m.listed === false ? null : mapLinkFor(MAP_URL, m);
  const mapThumb = mapThumbFor(MAP_URL, m, clockS);
  const actions = allowedActions(phase, n.rulesOk, clockS, m.report?.dispute_deadline ?? null);
  const py = priceOf(m);
  // the goal bar shows the reported number (soFarMmOf: a result in, not called off)
  const reportOnBar = m.report !== null && phase !== "called_off" && soFarMmOf(m) === m.report.value_mm;
  const money = byMarket.get(m.market_id);
  // Display clock: chain time when known, else this device's clock (never 0, which reads as "before the window").
  const displayS = nowS ?? Math.floor(Date.now() / 1000);
  const snow = snowSoFarText(m.snow_so_far, {
    shortName: n.name,
    sourceName: n.sourceName,
    tz: n.tz,
    hint: n.hint,
    nowS: displayS,
    reportValueMm: m.report?.value_mm ?? null,
    phase,
    report: m.report,
    dispute: m.dispute,
    windowStart: m.window_start,
    depth: n.depth,
  });
  // Display only; gating above uses chain time (nowS).
  const left = m.window_end - (nowS ?? Math.floor(Date.now() / 1000));
  const latest = m.snow_so_far.latest;
  const windowOpen = displayS >= m.window_start;
  const showFeedStrip =
    windowOpen && latest !== null && (m.snow_so_far.status === "reported" || m.snow_so_far.status === "feed_stale");
  const fcOk = fc && (fc.status === "ok" || fc.status === "stale");
  const windowDays = m.window_days ?? null;
  // Phone: the question in two set lines ("Will Alyeska get" / "9.8 in by Wed, Dec 2?"), sized so neither wraps.
  const headFit = {
    ["--hn"]: Math.max(`Will ${n.name} get`.length, `${snowLabel(m.threshold_mm, n.hint)} by ${lastDayLabel(m, n.tz)}?`.length),
  } as CSSProperties;

  return (
    <>
      <Head>
        <title>{`${n.name} ${snowLabel(m.threshold_mm, n.hint)} · POW Markets`}</title>
        {m.listed === false && <meta name="robots" content="noindex" />}
      </Head>
      {back}
      <div className="mk">
        {/* the top box: top row (with Rules), the question, the bar, the odds and the buttons; the window times, the
            station, the forecasts and the map are further down or behind Rules */}
        <section className="mk-hero">
          <div className="card-top" style={{ justifyContent: "flex-start", gap: 10, flexWrap: "wrap" }}>
            <span className="region">{regionLine(m)}</span>
            <StateChip s={stateOf(m, clockS)} />
            {open && (
              <span className={`left ${left !== null && left < 86_400 ? "soon" : ""}`}>
                <span className="left-a">Closes in </span>
                <span>{left === null ? "…" : fmtLeft(left)}</span>
                <span className="left-b"> left</span>
              </span>
            )}
            {/* the volume, in every state; short, like the cards */}
            {m.volume_usdc !== null && (
              <span className="top-vol mono">
                · {openedAtPct(m) != null ? `Opened at ${openedAtPct(m)}%` : `${volumeShort(m.volume_usdc)} traded`}
              </span>
            )}
            {snow.live && <span className="tag tag-live">It&apos;s dumping</span>}
            <a
              className="top-rules"
              href="#rules"
              onClick={() => {
                const d = document.getElementById("rules");
                if (d instanceof HTMLDetailsElement) d.open = true;
              }}
            >
              Rules
            </a>
          </div>
          <div className="mk-title">
            <ResortMark m={m} size="lg" />
            <h1 style={headFit}>
              <span className="h1-a">Will {n.name} get</span>{" "}
              <span className="h1-b">
                <span className="q-amt">{snowLabel(m.threshold_mm, n.hint)}</span> <span className="nw">by {lastDayLabel(m, n.tz)}?</span>
              </span>
            </h1>
          </div>
          {showFeedStrip && latest && (
            <div className="resort-strip">
              <span>
                Last 24 h <b>{snowLabel(latest.value_mm, n.hint)}</b>
              </span>
              {m.snow_so_far.base_depth_mm !== null && (
                <span>
                  Base <b>{snowLabel(m.snow_so_far.base_depth_mm, n.hint)}</b>
                </span>
              )}
              {latest.stamp_as_printed && (
                <span>
                  Updated <b>{latest.stamp_as_printed}</b>
                </span>
              )}
            </div>
          )}
          {(m.snow_so_far.status === "feed_stale" || m.snow_so_far.status === "feed_unavailable" || phase === "called_off") && (
            <div className="snowline" data-status={m.snow_so_far.status}>
              <div>{snow.main}</div>
              {snow.secondary && <div className="muted">{snow.secondary}</div>}
            </div>
          )}
          {phase !== "called_off" && (
            <GoalBar
              size="page"
              brief
              methodHref={METHOD_HREF}
              thresholdMm={m.threshold_mm}
              soFarMm={soFarMmOf(m)}
              soFarWord={m.report ? "reported" : n.depth ? "so far" : "fallen"}
              provisional={provisionalOf(m)}
              startsAtS={!windowOpen && !m.report ? m.window_start : null}
              models={[]}
              hint={n.hint}
              tz={n.tz}
              nowS={displayS}
              details={{
                windowDays,
                days: countedDays(windowDays, m.snow_so_far.days, earlyResultUntil(m)),
                nextReadingS: open && n.depth ? nextReading(windowDays, displayS) : null,
                usualUpdate: open ? m.snow_so_far.usual_update_local : null,
                depthNowMm: m.snow_so_far.depth_now_mm ?? null,
              }}
            />
          )}
          {/* once the result is in, the goal bar above already says "15.2 cm reported": no second big copy; the result box keeps "15.2 cm of 25 cm" */}
          {(open || !reportOnBar) && (
          <div className="odds-row">
            {open ? (
              <>
                <div className="pct">
                  {priceCents(py, true)}%
                  <small>
                    chance of YES{" "}
                    <Info>
                      A YES share costs {formatCents(py, true)} and pays $1 if {n.name} gets {snowLabel(m.threshold_mm, n.hint)} or more.
                      The price is what people think the chance is.
                    </Info>
                  </small>
                </div>
                {n.rulesOk && <YesNoPills m={m} big onPick={pickSide} />}
              </>
            ) : (
              <div className="pct">
                {phase === "called_off" ? (
                  <>
                    ?<small>never fully reported</small>
                  </>
                ) : m.report ? (
                  <>
                    {snowLabel(m.report.value_mm, n.hint)}
                    <small>reported</small>
                  </>
                ) : (
                  <>
                    {priceCents(py, false)}%<small>chance of YES</small>
                  </>
                )}
              </div>
            )}
          </div>
          )}
        </section>

        <aside className="mk-side">
          {m.stale && <p className="fine">Prices may be a minute behind right now.</p>}
          {open ? (
            <TradePanel
              key={`${m.market_id}:${app.address ?? ""}`}
              m={m}
              h={h}
              actions={actions}
              initialSide={sideQ as Side}
              initialMode={modeQ}
              pick={pick}
              onChanged={() => {
                poll.reload();
                app.reloadBalances();
              }}
            />
          ) : (
            <ResultPanel
              m={m}
              h={h}
              actions={actions}
              now={clockS}
              paid={money?.paid ?? null}
              onChanged={() => {
                poll.reload();
                app.reloadBalances();
              }}
            />
          )}
          {(open || phase === "paused") && <PositionCard m={m} h={h} paid={money?.paid ?? null} />}
          {(open || h.lp > 0n) && !["settled_yes", "settled_no", "called_off", "opening"].includes(phase) && (
            <BackPool
              m={m}
              h={h}
              actions={actions}
              onChanged={() => {
                poll.reload();
                app.reloadBalances();
              }}
            />
          )}
        </aside>

        <div className="mk-rest">
          {mapHref && mapThumb && <MapThumb key={mapThumb} href={mapHref} src={mapThumb} resort={n.name} />}
          {fcOk && fc ? (
            <Fold
              lazy
              title={
                <>
                  Forecast{" "}
                  <Info>
                    Total new snow over the window. Bold lines are the four main models, faint lines are the ensemble runs. Line and opening odds come from the weather models, corrected by each station&apos;s past storms. Once counting starts, the live line is the snow measured at the settlement station so far: red until it reaches the line, then green.
                  </Info>
                  {/* one quiet line, never a box (the pill was too bold and too big on a phone) */}
                  {open && fc?.ensemble && (
                    <span className="fold-note">
                      {fc.ensemble.clear_count} of {fc.ensemble.totals_cm.length} forecasts reach {snowLabel(m.threshold_mm, n.hint)}
                    </span>
                  )}
                </>
              }
            >
              {fc.status === "stale" && fc.fetched_at !== null && nowS !== null && (
                <p className="fine">Forecast from {fmtAgo(nowS - fc.fetched_at)}.</p>
              )}
              <ForecastChart m={m} fc={fc} nowS={nowS} />
              <div className="models">
                {(fc.models ?? []).map((x) => (
                  <span key={x.model}>
                    <i style={{ background: `var(--m-${x.model.toLowerCase()})` }} />
                    {x.model} {x.total_cm === null ? "n/a" : snowLabel(Math.round(x.total_cm * 10), n.hint)}
                  </span>
                ))}
              </div>
            </Fold>
          ) : fc ? (
            <p className="fine">Forecast unavailable right now. This market still settles only from {n.sourceName || "its station"}.</p>
          ) : null}
          {fcOk && fc && (phase === "open" || phase === "paused" || phase === "waiting") && (
            <Fold
              lazy
              title={
                <>
                  Day by day <Info>Models&apos; middle forecast in {n.hint === "us" ? "inches" : "cm"}. Watch the rain/snow line: above the resort means rain.</Info>
                </>
              }
            >
              <DayByDay m={m} fc={fc} />
            </Fold>
          )}
          <Fold
            lazy
            title={
              <>
                YES price{" "}
                <Info>
                  What a YES share cost over time. {formatCents(py, open)} means people think there&apos;s about a{" "}
                  {priceCents(py, open)}% chance.
                </Info>
              </>
            }
          >
            <PriceChart m={m} nowS={nowS} />
          </Fold>
          <RulesPanel m={m} />
        </div>
      </div>
      {open && n.rulesOk && (
        <section className="sticky-bet" aria-label="Quick bet">
          <YesNoPills m={m} big onPick={pickSide} />
        </section>
      )}
    </>
  );
}
