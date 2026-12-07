"use client";
// Advanced · Add liquidity (docs/webapp.md §5.6, §13 rulings 9 and 11: plain names, a short risk
// line, and the shares handed back shown next to the pool share so a deposit never looks like a loss). A tick before
// the first deposit, dollars only, all guards on every deposit and withdrawal, and a market read no older than 10 s
// that the plan is rebuilt from before anything is signed.
import Link from "next/link";
import { useEffect, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import type { MarketDetail } from "../lib/api-types.ts";
import { quoteRemoveLiquidity } from "../lib/amm.ts";
import { addPreview, lpFeeText, parseBack, sharesBack, worthAt } from "../lib/liquidity.ts";
import { formatShares, formatUsd, parseUsd } from "../lib/money.ts";
import type { Action } from "../lib/status.ts";
import { addLiquidityPlan, poolWithdrawal, postMergeBalances, preMergeAmount } from "../lib/trade.ts";
import { buildAddLiquidityIxs, buildRemoveLiquidityIxs, prependMerge } from "../lib/tx.ts";
import { useApp } from "../client/app.tsx";
import { runTx } from "../client/chain.ts";
import { explainError } from "../client/errors.ts";
import { slipText } from "../client/fmt.ts";
import { poolOf, priceOf, type Holdings } from "../client/market.ts";
import { assertSignable, readFreshMarket } from "../client/presign.ts";
import { addLocalTrade } from "../client/storage.ts";

export { lpFeeText };

const ackKey = (w: string, id: string) => `pow.lp_ack.${w}.${id}`;
const inKey = (w: string, id: string) => `pow.lp_in.${w}.${id}`;
const backKey = (w: string, id: string) => `pow.lp_back.${w}.${id}`;
function lsGet(k: string): string | null {
  try {
    return window.localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k: string, v: string) {
  try {
    window.localStorage.setItem(k, v);
  } catch {
    // ignore
  }
}

export function BackPool({
  m,
  h,
  actions,
  onChanged,
}: {
  m: MarketDetail;
  h: Holdings;
  actions: Set<Action>;
  onChanged: () => void;
}) {
  const app = useApp();
  const [usd, setUsd] = useState("10");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [putIn, setPutIn] = useState(0n);
  const [gotBack, setGotBack] = useState({ yes: 0n, no: 0n });
  const addr = app.address;
  const slip = app.slippageBps;
  const pool = poolOf(m);
  const ref = { address: new PublicKey(m.address), market_id: BigInt(m.market_id) };

  useEffect(() => {
    if (!addr) return;
    setAck(lsGet(ackKey(addr, m.market_id)) === "1");
    try {
      setPutIn(BigInt(lsGet(inKey(addr, m.market_id)) ?? "0"));
    } catch {
      setPutIn(0n);
    }
    setGotBack(parseBack(lsGet(backKey(addr, m.market_id))));
  }, [addr, m.market_id]);

  const a = parseUsd(usd);
  const add = a !== null && a > 0n ? addLiquidityPlan(pool, a, slip) : null;
  const canAdd = actions.has("add_liquidity");
  const canRemove = actions.has("remove_liquidity");
  const myOut = h.lp > 0n ? quoteRemoveLiquidity(h.lp, pool.y, pool.n, pool.total_shares) : null;
  const py = BigInt(priceOf(m));
  const valueNow = myOut ? worthAt(myOut.yes_out, myOut.no_out, py) : 0n;
  // The shares handed back on deposits that are still in the wallet (never more than it holds).
  const heldBack = sharesBack(gotBack.yes < h.yes ? gotBack.yes : h.yes, gotBack.no < h.no ? gotBack.no : h.no, py);
  const total = valueNow + (heldBack?.worth ?? 0n);
  const pnl = total - putIn;
  const poolSize = worthAt(pool.y, pool.n, py);
  const signedIn = app.session.mode === "signed_in";
  const preview = add ? addPreview(pool, add.quote, py) : null;

  const deposit = async () => {
    if (!add || a === null || !addr) return;
    setBusy(true);
    setErr(null);
    try {
      // A market read no older than 10 s; the plan is rebuilt from it.
      const fresh = await readFreshMarket(m.market_id);
      assertSignable("add_liquidity", fresh);
      const plan = addLiquidityPlan(poolOf(fresh), a, slip);
      if (!plan) throw new Error("This amount is too small (or too large) for this pool.");
      const pre = preMergeAmount(h.yes, h.no, fresh.phase);
      const landed = await runTx(app.session, app.api, (c) =>
        prependMerge(c, ref, pre, buildAddLiquidityIxs(c, ref, a, plan.min_shares, plan.max_yes_in, plan.max_no_in)),
      );
      lsSet(ackKey(addr, m.market_id), "1");
      lsSet(inKey(addr, m.market_id), (putIn + a).toString());
      const back = { yes: gotBack.yes + plan.quote.yes_returned, no: gotBack.no + plan.quote.no_returned };
      lsSet(backKey(addr, m.market_id), `${back.yes},${back.no}`);
      setGotBack(back);
      addLocalTrade(addr, { ...landed, market_id: m.market_id, paid: a.toString(), received: pre.toString() });
      const sb = sharesBack(plan.quote.yes_returned, plan.quote.no_returned, py);
      app.toast(sb ? `Liquidity added. ${formatShares(sb.shares)} ${sb.side} shares came back to you (see My bets).` : "Liquidity added.");
      app.reloadBalances();
      onChanged();
    } catch (e) {
      setErr(e instanceof Error && e.message.startsWith("This amount") ? e.message : explainError(e).text);
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (!addr) return;
    setBusy(true);
    setErr(null);
    try {
      const fresh = await readFreshMarket(m.market_id);
      assertSignable("remove_liquidity", fresh);
      const pre = preMergeAmount(h.yes, h.no, fresh.phase);
      const after = postMergeBalances(h.yes, h.no, fresh.phase);
      const w = poolWithdrawal(poolOf(fresh), h.lp, after.yes, after.no, slip);
      if (!w) throw new Error("This amount is too small (or too large) for this pool.");
      const landed = await runTx(app.session, app.api, (c) =>
        prependMerge(
          c,
          ref,
          pre,
          buildRemoveLiquidityIxs(c, ref, h.lp, w.plan.min_yes_out, w.plan.min_no_out, w.merge),
        ),
      );
      lsSet(inKey(addr, m.market_id), "0");
      lsSet(backKey(addr, m.market_id), "0,0");
      setGotBack({ yes: 0n, no: 0n });
      // received = the dollars the merges paid out (the rest comes back as shares, not dollars)
      addLocalTrade(addr, { ...landed, market_id: m.market_id, paid: "0", received: (pre + w.received_usdc).toString() });
      app.toast("Liquidity removed.");
      app.reloadBalances();
      onChanged();
    } catch (e) {
      setErr(e instanceof Error && e.message.startsWith("This amount") ? e.message : explainError(e).text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="rules lp">
      <summary>Advanced · Add liquidity</summary>
      <div className="rules-body">
        <p className="lp-risk">
          Earn {lpFeeText(m.fee_bps, m.protocol_fee_share_bps)} of every trade. Your share can be worth less at the end if the market swings one way.{" "}
          <Link href="/docs/liquidity/">How it works</Link>
        </p>
        <p className="muted">
          Pool now: <b className="mono">{formatUsd(poolSize, "floor")}</b>
        </p>
        {h.lp > 0n && (
          <div className="pos">
            <div className="sum">
              <div className="row">
                <span>Your pool share</span>
                <span>{formatUsd(valueNow, "floor")}</span>
              </div>
              {heldBack && (
                <div className="row">
                  <span>
                    + {heldBack.side} shares, in <Link href="/bets/">My bets</Link>
                  </span>
                  <span>{formatUsd(heldBack.worth, "floor")}</span>
                </div>
              )}
              <div className="row lp-total">
                <span>Total now</span>
                <span>{formatUsd(total, "floor")}</span>
              </div>
              {putIn > 0n && (
                <div className="row">
                  <span>You put in {formatUsd(putIn, "ceil")}</span>
                  <span style={{ color: pnl >= 0n ? "var(--yes)" : "var(--no)" }}>
                    {pnl >= 0n ? "up" : "down"} {formatUsd(pnl >= 0n ? pnl : -pnl, pnl >= 0n ? "floor" : "ceil")}
                  </span>
                </div>
              )}
            </div>
            {canRemove && (
              <button className="btn btn-line" disabled={busy} onClick={() => void withdraw()}>
                {busy ? "Waiting for your wallet…" : `Remove liquidity (about ${formatUsd(valueNow, "floor")})`}
              </button>
            )}
          </div>
        )}
        {canAdd ? (
          <>
            <div className="amt">
              <span>$</span>
              <input
                inputMode="decimal"
                size={6}
                value={usd}
                placeholder="amount"
                onChange={(e) => setUsd(e.target.value.replace(/[^0-9.]/g, ""))}
                aria-label="Amount to add"
              />
            </div>
            {add && preview && (
              <div className="sum">
                <div className="lp-h">You&apos;ll get</div>
                <div className="row">
                  <span>Pool share</span>
                  <span>≈ {formatUsd(preview.shareWorth, "floor")}</span>
                </div>
                {preview.back && (
                  <div className="row">
                    <span>
                      {formatShares(preview.back.shares)} {preview.back.side} shares back
                    </span>
                    <span>≈ {formatUsd(preview.back.worth, "floor")}</span>
                  </div>
                )}
                <div className="row lp-total">
                  <span>Total</span>
                  <span>≈ {formatUsd(preview.total, "floor")}</span>
                </div>
                {preview.back && (
                  <p className="fine">
                    The pool isn&apos;t at 50/50, so part comes back as {preview.back.side} shares, in{" "}
                    <Link href="/bets/">My bets</Link>.
                  </p>
                )}
              </div>
            )}
            {a !== null && a > 0n && !add && <p className="note">This amount is too small (or too large) for this pool.</p>}
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>I understand my share can be worth less.</span>
            </label>
            {!signedIn ? (
              <button className="btn btn-line" onClick={app.openSignIn}>
                Sign in to add liquidity
              </button>
            ) : (
              <button
                className="btn btn-line"
                disabled={busy || !add || !ack || (app.usdc !== null && a !== null && a > app.usdc)}
                onClick={() => void deposit()}
              >
                {busy ? "Waiting for your wallet…" : "Add liquidity"}
              </button>
            )}
            <p className="fine">
              If the price moves more than {slipText(slip)} before this goes through, it&apos;s cancelled and nothing
              changes.
            </p>
          </>
        ) : (
          <p className="muted">This pool isn&apos;t taking liquidity right now.</p>
        )}
        {err && <p role="alert">{err}</p>}
      </div>
    </details>
  );
}
