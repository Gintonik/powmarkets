import { Flake } from "../components/Wordmark.tsx";
import { TAGLINE } from "../lib/brand.ts";
import Head from "next/head";
import { useMemo, useState } from "react";
import type { MarketSummary } from "../lib/api-types.ts";
import { regionEmptyState, regionFilterModel, type Region } from "../lib/regions.ts";
import { useDisplayNow, useMarkets, useRegions } from "../client/data.ts";
import { namesOf } from "../client/market.ts";
import { pickFeatured } from "../lib/featured.ts";
import { sortMeasuringFirst } from "../lib/market-order.ts";
import { FeaturedMarket, NoMarkets, Onboarding } from "../components/Featured.tsx";
import { MarketCard, MiniCard } from "../components/MarketCards.tsx";
import { StormHero } from "../components/StormHero.tsx";
import { liveLine } from "../lib/hero.ts";

const inRegion = (m: MarketSummary, r: Region | null): boolean => {
  if (!r) return true;
  const mr = namesOf(m).region?.toLowerCase();
  return mr === r.name.toLowerCase() || mr === r.code.toLowerCase();
};

export default function MarketsPage() {
  const markets = useMarkets();
  const regionsPoll = useRegions();
  const [sel, setSel] = useState<string | null>(null);
  const [offOpen, setOffOpen] = useState(false);
  const now = useDisplayNow(markets.data?.chain_now ?? null, markets.at);

  const regions: Region[] = regionsPoll.data ?? [];
  const model = regionFilterModel(regions, sel);
  const selected = sel === null ? null : (regions.find((r) => r.code === sel) ?? null);

  const all = markets.data?.markets ?? [];
  // measuring first, then starting soonest (lib/market-order.ts), the featured card the same way
  const open = useMemo(
    () => sortMeasuringFirst(all.filter((m) => m.phase === "open" || m.phase === "paused"), now),
    [all, now],
  );
  const done = useMemo(() => all.filter((m) => m.phase !== "open" && m.phase !== "paused" && m.phase !== "opening"), [all]);
  const featured = useMemo(() => pickFeatured(open, now), [open, now]);
  const shownOpen = model.settledOnly ? [] : open.filter((m) => inRegion(m, selected));
  // The featured market is already at the top; the grid shows the rest.
  const gridOpen = shownOpen.filter((m) => m.market_id !== featured?.market_id);
  const shownDone = done.filter((m) => inRegion(m, selected));
  const count = (r: Region | null) => open.filter((m) => inRegion(m, r)).length;
  // With no open market at all the top card already says so; the region message is for a filtered view.
  const empty = model.settledOnly || (open.length === 0 && selected === null) ? null : regionEmptyState(selected, shownOpen.length);
  const showOff = offOpen || model.offSeasonOpen;
  const loaded = !markets.loading && !(markets.error && !markets.data);

  return (
    <>
      <Head>
        <title>{`POW Markets · ${TAGLINE}`}</title>
      </Head>
      <StormHero
        title={
          <h1 className="home-h">
            {TAGLINE}
            <Flake className="home-flake" />
          </h1>
        }
        live={loaded ? liveLine(open.map((m) => ({ phase: m.phase, region: namesOf(m).region }))) : undefined}
      />

      <div id="live-markets" className="home-live">
        {markets.error && !markets.data ? (
          <div className="empty">
            <b>Can&apos;t load the markets right now.</b>
            <button className="btn btn-ghost" onClick={markets.reload}>
              Try again
            </button>
          </div>
        ) : markets.loading ? (
          <div className="feat feat-loading" aria-busy="true">
            <b>Loading markets…</b>
          </div>
        ) : featured ? (
          <FeaturedMarket m={featured} now={now} />
        ) : (
          <NoMarkets />
        )}
      </div>
      {loaded && <Onboarding />}

      {loaded && all.length > 0 && (
        <>
          <div className="sec-h">
            <h2>All markets</h2>
          </div>
          <div className="chips" role="group" aria-label="Region">
            {model.chips.map((c) => (
              <button key={c.code} className={`chip ${c.selected ? "on" : ""}`} onClick={() => setSel(c.code === "all" ? null : c.code)}>
                {c.name}
                <b>{count(c.code === "all" ? null : (regions.find((r) => r.code === c.code) ?? null))}</b>
              </button>
            ))}
            {model.offSeason.length > 0 && (
              <button className={`chip ${model.offSeasonOpen ? "on" : ""}`} aria-expanded={showOff} onClick={() => setOffOpen((v) => !v)}>
                Off-season {showOff ? "▴" : "▾"}
              </button>
            )}
          </div>
          {showOff && (
            <div className="chips" role="group" aria-label="Off-season regions">
              {model.offSeason.map((c) => (
                <button key={c.code} className={`chip ${c.selected ? "on" : ""}`} onClick={() => setSel(c.code)} title={c.season_label}>
                  {c.name}
                  <b>{c.season_label}</b>
                </button>
              ))}
            </div>
          )}
          {markets.data?.stale && <p className="fine">Prices may be a minute behind right now.</p>}
          {gridOpen.length > 0 ? (
            <div className="grid">
              {gridOpen.map((m) => (
                <MarketCard key={m.market_id} m={m} now={now} />
              ))}
            </div>
          ) : empty ? (
            <div className="empty">
              <b>{empty}</b>
            </div>
          ) : (
            shownOpen.length > 0 && (
              <div className="empty soon-more">
                <b>More markets open as storms line up.</b>
                {selected === null && open.length === 1
                  ? "The one above is the only open market right now."
                  : "The market above is the only one here right now."}
              </div>
            )
          )}
          {shownDone.length > 0 && (
            <>
              <div className="sec-h">
                <h2>Settling</h2>
                <span>Waiting for a result, settled, or called off</span>
              </div>
              <div className="mini">
                {shownDone.map((m) => (
                  <MiniCard key={m.market_id} m={m} now={now} />
                ))}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
