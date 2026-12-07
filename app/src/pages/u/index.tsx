import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useState, type ReactNode } from "react";
import { PublicKey } from "@solana/web3.js";
import type { MarketSummary } from "../../lib/api-types.ts";
import { formatShares, formatUsd } from "../../lib/money.ts";
import { snowLabel } from "../../lib/units.ts";
import { useApp } from "../../client/app.tsx";
import { useAllMarkets, useBalances, useWalletStats } from "../../client/data.ts";
import { shortAddr, usdSigned } from "../../client/fmt.ts";
import { namesOf, rawHoldingsOf, worthWithLp } from "../../client/market.ts";
import { playable } from "../../lib/playable.ts";
import { lastDayLabel } from "../../client/time.ts";
import { openLine, openTitle, pastLine, position, summarize, type PosInput } from "../../lib/pnl.ts";
import { Info } from "../../components/Info.tsx";
import { ResortMark } from "../../components/ResortMark.tsx";

// Public profile (2026-12-01): nickname first (never the full address in page text), the short address
// with a copy button, join date, open positions at today's price, past bets with their outcome, and P&L.
// P&L (2026-12-02): sells count. Open positions show "Net in → now" (net in = put in − taken out) with
// their P&L; past bets (settled, or sold off in full) "Put in → Got back". Tiles: Total P&L (every bet, open
// ones at today's price), In open bets (their value now) and the season's P&L, computed the same way
// (lib/pnl.ts, shared with the profile card). The leaderboard counts finished bets only. Settled or not
// follows the server's `settled` only, so a market is never counted twice.
const isWallet = (s: string): boolean => {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    return new PublicKey(s).toBase58() === s;
  } catch {
    return false;
  }
};

const dateOf = (s: number) =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(
    new Date(s * 1000),
  );

function Signed({ v }: { v: bigint | null }) {
  if (v === null) return <span className="muted">–</span>;
  return <span className={v >= 0n ? "pnl-up" : "pnl-dn"}>{usdSigned(v)}</span>;
}

function outcomeTag(m: MarketSummary | undefined) {
  if (m?.phase === "settled_yes") return <span className="tag tag-yes">YES</span>;
  if (m?.phase === "settled_no") return <span className="tag tag-no">NO</span>;
  if (m?.phase === "called_off") return <span className="tag tag-void">Called off · 50/50</span>;
  return <span className="tag tag-wait">Settled</span>;
}

export default function ProfilePage() {
  const router = useRouter();
  const raw = router.query.w;
  const w = router.isReady && typeof raw === "string" && isWallet(raw) ? raw : null;
  const app = useApp();
  const mine = w !== null && w === app.address;
  const stats = useWalletStats(w);
  // Someone else's balances: polled gently; one's own come from the header's poll.
  const other = useBalances(mine ? null : w, 60_000);
  const balances = mine ? app.balances.data : other.data;
  const markets = useAllMarkets();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [w]);

  const err = stats.error as { status?: number } | null | undefined;
  if ((router.isReady && w === null) || (err && (err.status === 404 || err.status === 400)))
    return (
      <div className="empty">
        <b>No such profile.</b>
        <Link href="/season/">See the leaderboard</Link>
      </div>
    );
  if (!w || !stats.data || !markets.data)
    return (
      <div className="empty">
        {stats.error || markets.error ? <b>Can&apos;t load this profile right now.</b> : <b>Loading…</b>}
      </div>
    );

  const d = stats.data;
  const byId = new Map(markets.data.markets.map((m) => [m.market_id, m]));
  const name = d.nickname ?? "anon";
  const holds = (h: { yes: bigint; no: bigint; lp: bigint } | null) => h !== null && (h.yes > 0n || h.no > 0n || h.lp > 0n);
  const rows = d.markets.map((x) => {
    const m = byId.get(x.market_id);
    const h = m && balances ? rawHoldingsOf(m, balances) : null;
    const input: PosInput = {
      paid: BigInt(x.paid_usdc),
      received: BigInt(x.received_usdc),
      settled: x.settled,
      profit: x.profit_usdc === null ? null : BigInt(x.profit_usdc),
      // an unknown market holds nothing we can show (treated as sold off)
      holds: balances === null ? null : holds(h),
      worth: balances === null ? null : m && h ? worthWithLp(m, h) : 0n,
      seasonId: x.season_id ?? null,
    };
    return { x, m, h, input, p: position(input) };
  });
  const inputs = rows.map((r) => r.input);
  const sum = summarize(inputs, d.season.id ?? null);
  // open: still held (or balances still loading); past: sold off in full, then settled
  const open = rows.filter((r) => r.m && !r.x.settled && (r.p.kind === "open" || r.p.kind === null));
  const past = [...rows.filter((r) => r.p.kind === "sold"), ...rows.filter((r) => r.p.kind === "settled")];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(w);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      app.toast("Couldn't copy the address.");
    }
  };

  const line = (m: MarketSummary) => {
    const n = namesOf(m);
    return (
      <>
        <b>{n.name}</b> · {snowLabel(m.threshold_mm, n.hint)} <span className="nw">by {lastDayLabel(m, n.tz)}</span>
      </>
    );
  };

  return (
    <>
      <Head>
        <title>{`${name} · POW Markets`}</title>
      </Head>
      <section className="prof-head">
        {d.picture ? (
          <img className="prof-av" src={d.picture} alt="" />
        ) : (
          <div className="prof-av" aria-hidden="true">
            {name.slice(0, 1).toUpperCase()}
          </div>
        )}
        <div>
          <h1>
            {name}
            {mine && <span className="muted"> (you)</span>}
          </h1>
          <div className="prof-sub">
            <span className="mono">{shortAddr(w)}</span>
            <button type="button" className="copy" onClick={() => void copy()} aria-label="Copy the wallet address">
              {copied ? "Copied" : "Copy"}
            </button>
            <span>· {d.joined_at ? `Joined ${dateOf(d.joined_at)}` : "No bets yet"}</span>
          </div>
        </div>
      </section>

      <div className="tiles">
        <div className="tile">
          <div className="k">
            Total P&amp;L{" "}
            <Info>
              Every bet: what came back from sells, payouts and the pool, plus what open bets are worth at today&apos;s
              price, minus what was put in.
            </Info>
          </div>
          <div className="v">
            <Signed v={sum.total} />
          </div>
        </div>
        <div className="tile">
          <div className="k">
            In open bets <Info>What the open bets are worth at today&apos;s price.</Info>
          </div>
          <div className="v">{sum.inOpen === null ? <span className="muted">–</span> : formatUsd(sum.inOpen, "floor")}</div>
        </div>
        <div className="tile">
          <div className="k">
            {d.season.label ? `${d.season.label} P&L` : "Season P&L"}{" "}
            <Info>Total P&amp;L for this season&apos;s markets. The leaderboard counts finished bets only: settled markets and fully sold positions.</Info>
          </div>
          <div className="v">
            <Signed v={sum.season} />
          </div>
        </div>
      </div>

      <div className="sec-h">
        <h2>Open positions</h2>
      </div>
      {open.length === 0 ? (
        <div className="empty">
          <b>No open bets.</b>
        </div>
      ) : (
        <div className="bets">
          {open.map((r) =>
            r.m ? (
              <RowLink key={r.m.market_id} m={r.m} id={r.m.market_id}>
                <div className="l">
                  <div className="prof-m">
                    <ResortMark m={r.m} />
                    <div>
                      {line(r.m)}
                      <div className="meta">
                        {r.h && r.h.yes > 0n && <span className="tag tag-yes">{formatShares(r.h.yes)} YES</span>}{" "}
                        {r.h && r.h.no > 0n && <span className="tag tag-no">{formatShares(r.h.no)} NO</span>}{" "}
                        {r.h && r.h.lp > 0n && <span className="tag tag-wait">Backs the pool</span>} ·{" "}
                        {r.p.kind === "open" ? (
                          <span className="pnl-line" title={openTitle(r.p)}>
                            {openLine(r.p)}
                          </span>
                        ) : (
                          <>Put in {formatUsd(r.p.paid, "floor")}</>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="acts">
                  <Signed v={r.p.pnl} />
                </div>
              </RowLink>
            ) : null,
          )}
        </div>
      )}

      <div className="sec-h">
        <h2>Past bets</h2>
      </div>
      {past.length === 0 ? (
        <div className="empty">
          <b>No finished bets yet.</b>
        </div>
      ) : (
        <div className="bets">
          {past.map((r) => {
            return (
              <RowLink key={r.x.market_id} m={r.m} id={r.x.market_id}>
                <div className="l">
                  <div className="prof-m">
                    {r.m && <ResortMark m={r.m} />}
                    <div>
                      {r.m ? line(r.m) : <b>Market {r.x.market_id}</b>}
                      <div className="meta">
                        {r.p.kind === "sold" ? <span className="tag tag-wait">Sold</span> : outcomeTag(r.m)} · {pastLine(r.p)}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="acts">
                  <Signed v={r.p.pnl} />
                </div>
              </RowLink>
            );
          })}
        </div>
      )}
    </>
  );
}

/** A profile row links to its market, except a market whose rules don't check: that one is off the site; its holder reaches it from My bets. */
function RowLink({ m, id, children }: { m: MarketSummary | null | undefined; id: string; children: ReactNode }) {
  if (m && !playable(m)) return <div className="bet prof-row">{children}</div>;
  return (
    <Link className="bet prof-row" href={`/m/?id=${id}`}>
      {children}
    </Link>
  );
}
