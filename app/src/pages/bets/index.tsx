import Head from "next/head";
import Link from "next/link";
import { useEffect, useMemo, type ReactNode } from "react";
import type { MarketSummary } from "../../lib/api-types.ts";
import { formatShares, formatUsd } from "../../lib/money.ts";
import { snowLabel } from "../../lib/units.ts";
import { useApp } from "../../client/app.tsx";
import { claimInfo } from "../../client/claims.ts";
import { useAllMarkets, useDisplayNow } from "../../client/data.ts";
import { useWalletLoader } from "../../client/LazyWallets.tsx";
import { StateChip } from "../../components/StateChip.tsx";
import { stateOf } from "../../client/state.ts";
import { usdSigned } from "../../client/fmt.ts";
import { holdingsOf, namesOf, worthMicro, type Holdings } from "../../client/market.ts";
import { useMoney } from "../../client/money.ts";
import { fmtLeft, lastDayLabel } from "../../client/time.ts";
import { ClaimAllButton, ClaimButton } from "../../components/Claim.tsx";

function betLine(m: MarketSummary, h: Holdings): ReactNode {
  const n = namesOf(m);
  const when = lastDayLabel(m, n.tz, { month: undefined, day: undefined });
  const thr = snowLabel(m.threshold_mm, n.hint);
  if (h.yes === 0n && h.no === 0n && h.lp > 0n) return <span>Backing the pool in {n.name}</span>;
  return (
    <>
      {h.yes > 0n && (
        <span>
          <b style={{ color: "var(--yes)" }}>YES</b>, {n.name} gets {thr} by {when}
        </span>
      )}
      {h.yes > 0n && h.no > 0n && " · "}
      {h.no > 0n && (
        <span>
          <b style={{ color: "var(--no)" }}>NO</b>, {n.name} gets less than {thr} by {when}
        </span>
      )}
    </>
  );
}

export default function BetsPage() {
  const app = useApp();
  const markets = useAllMarkets();
  // My bets is intent: load the wallet stack (LazyWallets) so a signed-in visitor sees their bets
  const loader = useWalletLoader();
  useEffect(() => loader.request(), [loader.request]);
  const now = useDisplayNow(markets.data?.chain_now ?? null, markets.at);
  const { stats, byMarket } = useMoney(app.address, app.balances.at);
  const signedIn = app.session.mode === "signed_in";

  const rows = useMemo(() => {
    const out: { m: MarketSummary; h: Holdings }[] = [];
    for (const m of markets.data?.markets ?? []) {
      const h = holdingsOf(m, app.balances.data);
      const mm = byMarket.get(m.market_id);
      if (h.yes > 0n || h.no > 0n || h.lp > 0n || (mm && (mm.paid > 0n || mm.received > 0n)))
        out.push({ m, h });
    }
    return out;
  }, [markets.data, app.balances.data, byMarket]);

  if (!signedIn)
    return (
      <>
        <Head>
          <title>My bets · POW Markets</title>
        </Head>
        <div className="lb-head">
          <h1>My bets</h1>
        </div>
        <div className="empty">
          <b>Sign in to see your bets.</b>
          Connect Phantom, Solflare, Backpack, Jupiter or Ledger{app.session.hasPrivy ? ", or use your email" : ""}.
          <div style={{ marginTop: 14 }}>
            <button className="btn btn-snow" onClick={app.openSignIn}>
              Sign in
            </button>
          </div>
        </div>
      </>
    );

  const isOpen = (m: MarketSummary) => m.phase === "open" || m.phase === "paused";
  const isWait = (m: MarketSummary) =>
    m.phase === "waiting" || m.phase === "result_in" || m.phase === "challenged";
  const isDone = (m: MarketSummary) =>
    m.phase === "settled_yes" || m.phase === "settled_no" || m.phase === "called_off";
  const open = rows.filter((r) => isOpen(r.m) && (r.h.yes > 0n || r.h.no > 0n || r.h.lp > 0n));
  const wait = rows.filter((r) => isWait(r.m));
  const done = rows.filter((r) => isDone(r.m));
  const claimable = done.filter((r) => (claimInfo(r.m, r.h)?.payout ?? 0n) > 0n);
  const claimTotal = claimable.reduce((t, r) => t + (claimInfo(r.m, r.h)?.payout ?? 0n), 0n);
  const openWorth = open.reduce((t, r) => t + worthMicro(r.m, r.h), 0n);
  const profit = stats.data ? BigInt(stats.data.season.profit_usdc) : null;
  const reload = () => {
    markets.reload();
    app.reloadBalances();
    stats.reload();
  };

  return (
    <>
      <Head>
        <title>My bets · POW Markets</title>
      </Head>
      <div className="lb-head">
        <h1>My bets</h1>
        <span className="muted">{app.nickname ?? ""}</span>
      </div>
      <div className="tiles">
        <div className="tile">
          <div className="k">Balance</div>
          <div className="v">{app.usdc === null ? "$…" : formatUsd(app.usdc, "floor")}</div>
        </div>
        <div className="tile">
          <div className="k">Open bets worth</div>
          <div className="v">{formatUsd(openWorth, "floor")}</div>
        </div>
        <div className="tile">
          <div className="k">Ready to claim</div>
          <div className={`v ${claimTotal > 0n ? "pos-v" : ""}`}>
            {formatUsd(claimTotal, "floor")}
          </div>
        </div>
        <div className="tile">
          <div className="k">Season profit</div>
          <div
            className="v"
            style={{ color: profit === null || profit >= 0n ? "var(--yes)" : "var(--no)" }}
          >
            {profit === null ? "–" : usdSigned(profit)}
          </div>
        </div>
      </div>
      {claimTotal > 0n && (
        <div className="claimbar">
          <div>
            Ready to claim: <b>{formatUsd(claimTotal, "floor")}</b> from {claimable.length} market
            {claimable.length > 1 ? "s" : ""}
          </div>
          <ClaimAllButton items={claimable} onDone={reload} />
        </div>
      )}

      <div className="sec-h">
        <h2>Open</h2>
        <span>{open.length}</span>
      </div>
      <div className="bets">
        {open.length === 0 ? (
          <div className="empty">
            <b>No bets yet. Bluebird in here.</b>
            <Link href="/">See the storms rolling in</Link>
          </div>
        ) : (
          open.map(({ m, h }) => {
            const n = namesOf(m);
            const mm = byMarket.get(m.market_id);
            const left = now === null ? null : m.window_end - now;
            return (
              <div className="bet" key={m.market_id}>
                <div>
                  <div className="l">{betLine(m, h)}</div>
                  <div className="meta">
                    {h.yes + h.no > 0n ? `${formatShares(h.yes + h.no)} shares · ` : ""}
                    {mm && mm.paid > 0n && (
                      <>
                        paid <span className="mono">{formatUsd(mm.paid, "ceil")}</span> ·{" "}
                      </>
                    )}
                    worth <span className="mono">{formatUsd(worthMicro(m, h), "floor")}</span> now
                    {h.yes > 0n && (
                      <>
                        {" "}
                        · pays <span className="mono">{formatUsd(h.yes, "floor")}</span> if YES
                      </>
                    )}
                    {h.no > 0n && (
                      <>
                        {" "}
                        · pays <span className="mono">{formatUsd(h.no, "floor")}</span> if NO
                      </>
                    )}
                    {left !== null && (
                      <>
                        {" "}
                        · closes in <span className="mono">{fmtLeft(left)}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="acts">
                  <Link
                    className="btn btn-ghost"
                    href={`/m/?id=${m.market_id}${h.yes + h.no > 0n ? `&mode=sell&side=${h.yes > 0n ? "yes" : "no"}` : ""}`}
                  >
                    {h.yes + h.no > 0n ? "Sell" : "Manage"}
                  </Link>
                  <Link className="btn btn-line" href={`/m/?id=${m.market_id}`}>
                    View
                  </Link>
                </div>
              </div>
            );
          })
        )}
      </div>

      {wait.length > 0 && (
        <>
          <div className="sec-h">
            <h2>Waiting for a result</h2>
            <span>{wait.length}</span>
          </div>
          <div className="bets">
            {wait.map(({ m, h }) => {
              const n = namesOf(m);
              const mm = byMarket.get(m.market_id);
              const left = m.report && now !== null ? m.report.dispute_deadline - now : null;
              return (
                <div className="bet" key={m.market_id}>
                  <div>
                    <div className="l">{betLine(m, h)}</div>
                    <div className="meta">
                      <StateChip s={stateOf(m, now ?? Math.floor(Date.now() / 1000))} />
                      {m.report && ` ${snowLabel(m.report.value_mm, n.hint)} of ${snowLabel(m.threshold_mm, n.hint)}`}
                      {mm && mm.paid > 0n && (
                        <>
                          {" "}
                          · you paid <span className="mono">{formatUsd(mm.paid, "ceil")}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="acts">
                    <Link className="btn btn-line" href={`/m/?id=${m.market_id}`}>
                      View
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <div className="sec-h">
        <h2>Settled</h2>
        <span>{done.length}</span>
      </div>
      <div className="bets">
        {done.map(({ m, h }) => {
          const n = namesOf(m);
          const mm = byMarket.get(m.market_id);
          const info = claimInfo(m, h);
          const line =
            m.phase === "called_off"
              ? "Called off: resolves 50/50 · each YES and NO share pays 50¢"
              : m.phase === "settled_yes"
                ? `Settled YES${m.report ? ` · ${snowLabel(m.report.value_mm, n.hint)}` : ""}`
                : `Settled NO${m.report ? ` · ${snowLabel(m.report.value_mm, n.hint)} of ${snowLabel(m.threshold_mm, n.hint)}` : ""}`;
          const net = mm ? (mm.profit ?? mm.received - mm.paid) : null;
          return (
            <div className="bet" key={m.market_id}>
              <div>
                <div className="l">
                  {h.yes > 0n || h.no > 0n
                    ? betLine(m, h)
                    : `${n.name} · ${snowLabel(m.threshold_mm, n.hint)}`}
                </div>
                <div className="meta">
                  {line}
                  {mm && (
                    <>
                      {" "}
                      · paid <span className="mono">{formatUsd(mm.paid, "ceil")}</span> · paid out{" "}
                      <span className="mono">{formatUsd(mm.received, "floor")}</span>
                    </>
                  )}
                </div>
              </div>
              <div className="acts">
                {info && info.payout > 0n ? (
                  <ClaimButton m={m} h={h} onDone={reload} />
                ) : net !== null ? (
                  net > 0n && formatUsd(net, "floor") !== "$0.00" ? (
                    <span className="tag tag-yes">Won {formatUsd(net, "floor")}</span>
                  ) : net < 0n ? (
                    <span className="tag tag-no">Lost {formatUsd(-net, "ceil")}</span>
                  ) : (
                    <span className="tag tag-void">Even</span>
                  )
                ) : null}
                <Link className="btn btn-line" href={`/m/?id=${m.market_id}`}>
                  View
                </Link>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
