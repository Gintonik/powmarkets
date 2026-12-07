"use client";
// Buy / Sell panel and the "Check your bet" / "Check your sale" screens (docs/webapp.md §5.2, §5.2a, W6, W18).
// Every trade shows price before and after, price impact, fee and the guaranteed minimum, and always sends a
// slippage guard (min_out for a buy, max_in for a sale).
import { maxBuy } from "../lib/maxbet.ts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { PublicKey } from "@solana/web3.js";
import type { MarketDetail } from "../lib/api-types.ts";
import { priceYesBps, quoteSellSplit } from "../lib/amm.ts";
import { buyImpactBps, impactLevel, sellImpactBps, IMPACT_WARN_BPS, type ImpactLevel } from "../lib/impact.ts";
import { AMBIGUOUS_DECIMAL, amountChars, formatCents, formatShares, formatUsd, parseShares, parseUsd, readDecimalText } from "../lib/money.ts";
import type { Action } from "../lib/status.ts";
import {
  buyPlan,
  mergeAfterBuy,
  parseSlippagePercent,
  postMergeBalances,
  preMergeAmount,
  sellAllPlan,
  sellPlan,
  type Side,
} from "../lib/trade.ts";
import { buildBuyIxs, buildSellIxs, prependMerge } from "../lib/tx.ts";
import { snowLabel } from "../lib/units.ts";
import { useApp } from "../client/app.tsx";
import { runTx } from "../client/chain.ts";
import { explainError, isSlippage } from "../client/errors.ts";
import { avgCents, pct1, slipText, unitsToDecimal } from "../client/fmt.ts";
import { expectTrade, namesOf, poolOf, priceOf, type Holdings } from "../client/market.ts";
import { placedSummary } from "../lib/expected.ts";
import { lastDayLabel } from "../client/time.ts";
import { assertSignable, readFreshMarket } from "../client/presign.ts";
import { addLocalTrade } from "../client/storage.ts";
import { Modal } from "./Modal.tsx";
import { Info } from "./Info.tsx";

type BuyPlan = NonNullable<ReturnType<typeof buyPlan>>;
type SellPlan = NonNullable<ReturnType<typeof sellPlan>>;

type Review =
  | { kind: "buy"; side: Side; a: bigint; plan: BuyPlan; notice: string | null }
  | { kind: "sell"; side: Side; s: bigint; all: boolean; plan: SellPlan; notice: string | null };

const sidePrice = (yesBps: number, side: Side) => (side === "yes" ? yesBps : 10_000 - yesBps);

/** YES price (bps) before and after a trade in the given reserves, as the side's own price. */
function movesBuy(m: MarketDetail, side: Side, plan: BuyPlan): [number, number] {
  const before = priceOf(m);
  const bought = plan.quote.new_reserve_bought;
  const other = plan.quote.new_reserve_other;
  const after = (side === "yes" ? priceYesBps(bought, other) : priceYesBps(other, bought)) ?? before;
  return [sidePrice(before, side), sidePrice(after, side)];
}
function movesSell(m: MarketDetail, side: Side, plan: SellPlan): [number, number] {
  const before = priceOf(m);
  const sold = plan.quote.new_reserve_sold;
  const other = plan.quote.new_reserve_other;
  const after = (side === "yes" ? priceYesBps(sold, other) : priceYesBps(other, sold)) ?? before;
  return [sidePrice(before, side), sidePrice(after, side)];
}

const reservesOf = (m: MarketDetail, side: Side): [bigint, bigint] => {
  const p = poolOf(m);
  return side === "yes" ? [p.y, p.n] : [p.n, p.y];
};

export function TradePanel({
  m,
  h,
  actions,
  initialSide,
  initialMode,
  pick,
  onChanged,
}: {
  m: MarketDetail;
  h: Holdings;
  actions: Set<Action>;
  initialSide: Side;
  initialMode: "buy" | "sell";
  /** A Yes / No pill on the page was tapped: switch to buying that side (n changes on every tap). */
  pick?: { side: Side; n: number } | null;
  onChanged: () => void;
}) {
  const app = useApp();
  const n = namesOf(m);
  const canBuy = actions.has("buy");
  const canSell = actions.has("sell");
  const [mode, setMode] = useState<"buy" | "sell">(initialMode);
  const [side, setSide] = useState<Side>(initialSide);
  const [usd, setUsd] = useState("20");
  const [shares, setShares] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  useEffect(() => {
    if (!pick) return;
    setMode("buy");
    setSide(pick.side);
    // only a new tap counts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick?.n]);
  const slip = app.slippageBps;
  const signedIn = app.session.mode === "signed_in";

  // Holding both sides: the next transaction merges the pairs first, so quotes use what is left after that.
  const eff = postMergeBalances(h.yes, h.no, m.phase);
  const held = side === "yes" ? eff.yes : eff.no;
  const holdsAny = eff.yes > 0n || eff.no > 0n;
  const py = priceOf(m);
  const pool = useMemo(() => poolOf(m), [m]);

  // Sell: the side defaults to what the user holds.
  useEffect(() => {
    if (mode === "sell" && held === 0n && (eff.yes > 0n || eff.no > 0n)) setSide(eff.yes > 0n ? "yes" : "no");
  }, [mode, held, eff.yes, eff.no]);

  // "2,5" is $2.50 (a European keypad has only a comma); "1,000" is refused, never guessed
  const usdText = readDecimalText(usd);
  const a = usdText === null ? null : parseUsd(usdText);
  const bPlan = mode === "buy" && a !== null && a >= 1_000_000n ? buyPlan(pool, side, a, slip) : null;
  const sharesText = readDecimalText(shares);
  const s = sharesText === null ? null : parseShares(sharesText);
  const allMode = s !== null && s === held && held > 0n;
  const sPlan =
    mode === "sell" && s !== null && s > 0n && s <= held
      ? allMode
        ? sellAllPlan(pool, side, held)
        : sellPlan(pool, side, s, held, slip)
      : null;

  const sideBtn = (sd: Side, label: string, price: number, disabled?: boolean) => (
    <button className={`side ${sd} ${side === sd ? "on" : ""}`} onClick={() => setSide(sd)} disabled={disabled}>
      <span>{label}</span>
      <span className="pr">{formatCents(price, true)}</span>
    </button>
  );

  let sum: ReactNode = null;
  if (mode === "buy") {
    const word = side === "yes" ? "YES" : "NO";
    const cond =
      side === "yes"
        ? `${n.name} gets ${snowLabel(m.threshold_mm, n.hint)}`
        : `${n.name} gets less than ${snowLabel(m.threshold_mm, n.hint)}`;
    if (!canBuy) {
      sum = (
        <>
          <div className="note">
            Betting is closed on this market.
          </div>
          <button className="btn btn-block btn-ghost" disabled>
            Buy {word}
          </button>
        </>
      );
    } else if (a === null || a < 1_000_000n) {
      sum = (
        <>
          <div className="note" role={usdText === null ? "alert" : undefined}>
            {usdText === null
              ? AMBIGUOUS_DECIMAL
              : a === null && usd !== ""
                ? "Enter an amount in dollars, like 20 or 2.50."
                : "Enter at least $1."}
          </div>
          <button className="btn btn-block btn-ghost" disabled>
            Buy {word}
          </button>
        </>
      );
    } else if (!bPlan) {
      sum = (
        <>
          <div className="note">This amount is too small (or too large) for this pool.</div>
          <button className="btn btn-block btn-ghost" disabled>
            Buy {word}
          </button>
        </>
      );
    } else {
      const [bought, other] = reservesOf(m, side);
      const impact = buyImpactBps(bPlan.quote, a, bought, other);
      const level = impactLevel("buy", impact);
      const [pb, pa] = movesBuy(m, side, bPlan);
      const short = signedIn && app.usdc !== null && a > app.usdc;
      sum = (
        <>
          <div className="win" title={`Pays if ${cond}`}>
            Win <b>{formatUsd(bPlan.quote.out, "floor")}</b> if {word}
          </div>
          <div className="move" role={level === "warn" ? "alert" : undefined}>
            Price {formatCents(pb, true)} → {formatCents(pa, true)}
            {level === "warn" && ` · moves the price a lot (${pct1(impact)}); a smaller bet gets a better price`}
          </div>
          {level === "block" &&
            (() => {
              const mx = maxBuy(pool, side, bought, other);
              return (
                <div className="note" role="alert">
                  Too big for this pool (moves the price {pct1(impact)}).
                  {mx !== null && (
                    <>
                      {" "}
                      Max {formatUsd(mx, "floor")} at this pool size.{" "}
                      <button type="button" className="max-link" onClick={() => setUsd(formatUsd(mx, "floor").replace(/[$,]/g, ""))}>
                        Use {formatUsd(mx, "floor")}
                      </button>
                    </>
                  )}
                </div>
              );
            })()}
          {!signedIn ? (
            <button className="btn btn-block btn-cta" onClick={app.openSignIn}>
              Sign in
            </button>
          ) : short ? (
            <>
              <button className="btn btn-block btn-ghost" disabled>
                Insufficient balance
              </button>
              {app.faucetLeft === null && (
                <button type="button" className="refill-link" disabled={app.faucetBusy} onClick={() => void app.claimFaucet()}>
                  Refill
                </button>
              )}
            </>
          ) : (
            <button
              className={`btn btn-block ${side === "yes" ? "btn-yes" : "btn-no"}`}
              disabled={level === "block"}
              onClick={() => setReview({ kind: "buy", side, a, plan: bPlan, notice: null })}
            >
              Buy {word} for {formatUsd(a, "ceil")}
            </button>
          )}
          <details className="adv">
            <summary>Details</summary>
            <div className="adv-body">
              <div className="row">
                <span>You get</span>
                <span>
                  about {formatShares(bPlan.quote.out)} {word} shares
                </span>
              </div>
              <div className="row">
                <span>Average price</span>
                <span>{avgCents(a, bPlan.quote.out)} a share</span>
              </div>
              <div className="row">
                <span>
                  Price impact <Info>How far your bet pushes the price. A bigger bet moves it more.</Info>
                </span>
                <span>{pct1(impact)}</span>
              </div>
              <div className="row">
                <span>
                  Fee ({pct1(m.fee_bps)}) <Info>Included in the price you see. It goes to the pool and the app.</Info>
                </span>
                <span>{formatUsd(bPlan.quote.fee, "ceil")}</span>
              </div>
              <div className="row">
                <span>
                  Minimum you get{" "}
                  <Info>
                    Each share pays $1 if you&apos;re right and $0 if not. If the price moves more than {slipText(slip)} before
                    your bet goes through, it&apos;s cancelled and nothing changes.
                  </Info>
                </span>
                <span>{formatShares(bPlan.min_out)} shares</span>
              </div>
            </div>
          </details>
        </>
      );
    }
  } else if (!canSell) {
    sum = (
      <>
        <div className="note">Selling is closed on this market right now.</div>
        <button className="btn btn-block btn-ghost" disabled>
          Sell
        </button>
      </>
    );
  } else if (s === null || s <= 0n) {
    sum = (
      <>
        <div className="note" role={sharesText === null ? "alert" : undefined}>
          {sharesText === null ? AMBIGUOUS_DECIMAL : `How many shares do you want to sell? You have ${formatShares(held)}.`}
        </div>
        <button className="btn btn-block btn-ghost" disabled>
          Sell
        </button>
      </>
    );
  } else if (s > held) {
    sum = (
      <>
        <div className="note">
          You only have {formatShares(held)} {side.toUpperCase()} shares.
        </div>
        <button className="btn btn-block btn-ghost" disabled>
          Sell
        </button>
      </>
    );
  } else if (!sPlan) {
    sum = (
      <>
        <div className="note">This amount is too small (or too large) for this pool.</div>
        <button className="btn btn-block btn-ghost" disabled>
          Sell
        </button>
      </>
    );
  } else {
    const [sold, other] = reservesOf(m, side);
    const impact = sellImpactBps(sPlan.quote, sold, other);
    const level = impactLevel("sell", impact);
    const [pb, pa] = movesSell(m, side, sPlan);
    sum = (
      <>
        <div className="win">
          Get <b>{formatUsd(sPlan.amount_out, "floor")}</b> for {formatShares(s)} {side.toUpperCase()} shares
        </div>
        <div className="move" role={level !== "ok" ? "alert" : undefined}>
          Price {formatCents(pb, true)} → {formatCents(pa, true)}
          {level !== "ok" && ` · moves the price a lot (${pct1(impact)}); selling less gets a better price`}
        </div>
        <button
          className="btn btn-block btn-snow"
          onClick={() => setReview({ kind: "sell", side, s, all: allMode, plan: sPlan, notice: null })}
        >
          Sell for {formatUsd(sPlan.amount_out, "floor")}
        </button>
        <details className="adv">
          <summary>Details</summary>
          <div className="adv-body">
            <div className="row">
              <span>
                Price impact <Info>How far your sale pushes the price down.</Info>
              </span>
              <span>{pct1(impact)}</span>
            </div>
            <div className="row">
              <span>Fee ({pct1(m.fee_bps)})</span>
              <span>{formatUsd(sPlan.quote.fee, "ceil")}</span>
            </div>
            <div className="row">
              <span>
                Guaranteed at least{" "}
                <Info>
                  If the price moves more than {slipText(slip)} before the sale goes through, it&apos;s cancelled and you keep
                  your shares.
                </Info>
              </span>
              <span>{formatUsd(sPlan.amount_out, "floor")}</span>
            </div>
            <div className="row">
              <span>Most shares it can take</span>
              <span>{formatShares(sPlan.max_in)}</span>
            </div>
          </div>
        </details>
      </>
    );
  }

  return (
    <section className="trade" id="trade" aria-label="Place a bet">
      <div className="seg">
        <button className={mode === "buy" ? "on" : ""} onClick={() => setMode("buy")}>
          Buy
        </button>
        <button className={mode === "sell" ? "on" : ""} onClick={() => setMode("sell")}>
          Sell
        </button>
      </div>
      {mode === "buy" ? (
        <>
          <div className="sides">
            {sideBtn("yes", `YES · ${snowLabel(m.threshold_mm, n.hint)} or more`, py)}
            {sideBtn("no", `NO · less than ${snowLabel(m.threshold_mm, n.hint)}`, 10_000 - py)}
          </div>
          <div className="amt">
            <span>$</span>
            <input
              id="usd"
              size={6}
              inputMode="decimal"
              autoComplete="off"
              value={usd}
              onChange={(e) => setUsd(amountChars(e.target.value))}
              placeholder="amount"
              aria-label="Amount in dollars"
            />
          </div>
          <div className="quick">
            {[5, 20, 50, 100].map((v) => (
              <button key={v} onClick={() => setUsd(String(v))}>
                ${v}
              </button>
            ))}
            {signedIn && app.usdc !== null && app.usdc >= 1_000_000n && (
              <button onClick={() => setUsd(unitsToDecimal((app.usdc as bigint) / 10_000n * 10_000n))}>All</button>
            )}
          </div>
        </>
      ) : !holdsAny ? (
        <div className="empty" style={{ padding: 18 }}>
          <b>Nothing to sell here.</b>
          {h.yes > 0n || h.no > 0n
            ? "Your YES and NO shares cancel out into dollars the next time you trade."
            : "You don't have a bet on this market yet."}
        </div>
      ) : (
        <>
          <div className="sides">
            {sideBtn("yes", `YES · ${formatShares(eff.yes)} shares`, py, eff.yes === 0n)}
            {sideBtn("no", `NO · ${formatShares(eff.no)} shares`, 10_000 - py, eff.no === 0n)}
          </div>
          <div className="amt">
            <input
              id="shares"
              size={6}
              inputMode="decimal"
              autoComplete="off"
              value={shares}
              onChange={(e) => setShares(amountChars(e.target.value))}
              aria-label="Shares to sell"
            />
            <label htmlFor="shares">shares to sell</label>
          </div>
          <div className="quick">
            {(
              [
                ["25%", 25n],
                ["50%", 50n],
                ["All", 100n],
              ] as const
            ).map(([l, pct]) => (
              <button key={l} onClick={() => setShares(unitsToDecimal(pct === 100n ? held : ((held * pct) / 100n / 100_000n) * 100_000n))}>
                {l}
              </button>
            ))}
          </div>
        </>
      )}
      {mode === "buy" || holdsAny ? <div className="sum">{sum}</div> : null}
      <SlippageSetting />
      {review && (
        <ReviewModal
          m={m}
          h={h}
          review={review}
          setReview={setReview}
          onClose={() => setReview(null)}
          onDone={() => {
            setReview(null);
            setShares("");
            onChanged();
          }}
        />
      )}
    </section>
  );
}

/** Advanced: price protection, 0.1% to 5%, default 1%. */
function SlippageSetting() {
  const app = useApp();
  const [text, setText] = useState(slipText(app.slippageBps).replace("%", ""));
  const parsed = parseSlippagePercent(readDecimalText(text) ?? "");
  return (
    <details className="adv">
      <summary>
        Price protection ({slipText(app.slippageBps)}){" "}
        <Info>If the price moves more than this before your bet goes through, it&apos;s cancelled and nothing changes. Pick 0.1% to 5%.</Info>
      </summary>
      <div className="adv-body">
        <div className="amt">
          <input
            inputMode="decimal"
            size={4}
            value={text}
            onChange={(e) => {
              const v = amountChars(e.target.value);
              setText(v);
              const bps = parseSlippagePercent(readDecimalText(v) ?? "");
              if (bps !== null) app.setSlippageBps(bps);
            }}
            aria-label="Price protection in percent"
          />
          <label>% most the price may move</label>
        </div>
        {parsed === null && <p className="fine">Use a number from 0.1 to 5 with at most one decimal.</p>}
      </div>
    </details>
  );
}

function ReviewModal({
  m,
  h,
  review,
  setReview,
  onClose,
  onDone,
}: {
  m: MarketDetail;
  h: Holdings;
  review: Review;
  setReview: (r: Review) => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const app = useApp();
  const n = namesOf(m);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ text: string; name: string | null; detail?: string } | null>(null);
  const [ack, setAck] = useState(false);
  const [placed, setPlaced] = useState<{ title: string; lines: string[]; notice: string | null } | null>(null);
  const slip = app.slippageBps;
  const word = review.side === "yes" ? "YES" : "NO";
  const ref = { address: new PublicKey(m.address), market_id: BigInt(m.market_id) };
  const eff = postMergeBalances(h.yes, h.no, m.phase);
  const bal = review.side === "yes" ? eff.yes : eff.no;

  const isBuy = review.kind === "buy";
  const [bought, other] = reservesOf(m, review.side);
  const impact = review.kind === "buy" ? buyImpactBps(review.plan.quote, review.a, bought, other) : sellImpactBps(review.plan.quote, bought, other);
  const level: ImpactLevel = impactLevel(isBuy ? "buy" : "sell", impact);
  const [pb, pa] = review.kind === "buy" ? movesBuy(m, review.side, review.plan) : movesSell(m, review.side, review.plan);

  const send = async () => {
    setBusy(true);
    setErr(null);
    try {
      // A market read no older than a moment: re-quote before anything is signed.
      const fresh = await readFreshMarket(m.market_id);
      assertSignable(review.kind === "buy" ? "buy" : "sell", fresh);
      if (fresh.phase !== "open") throw Object.assign(new Error("closed"), { closed: true });
      // Rule 3: both sides held -> merge the pairs first; quotes below use the balances after it.
      const pre = preMergeAmount(h.yes, h.no, fresh.phase);
      const fpool = poolOf(fresh);
      if (review.kind === "buy") {
        const p2 = buyPlan(fpool, review.side, review.a, slip);
        if (!p2 || p2.quote.out < review.plan.min_out) {
          if (p2) setReview({ ...review, plan: p2, notice: "The price moved. Check the new numbers, then place the bet again." });
          else setErr({ text: "This amount is too small (or too large) for this pool.", name: null });
          return;
        }
        const [fb, fo] = reservesOf(fresh, review.side);
        if (impactLevel("buy", buyImpactBps(p2.quote, review.a, fb, fo)) === "block") {
          setErr({ text: "Too big for this pool right now. Try a smaller amount.", name: null });
          return;
        }
        const minOut = p2.min_out > review.plan.min_out ? p2.min_out : review.plan.min_out;
        const sideBal = review.side === "yes" ? eff.yes : eff.no;
        const otherBal = review.side === "yes" ? eff.no : eff.yes;
        const merge = otherBal > 0n ? mergeAfterBuy(review.side, sideBal, otherBal, minOut) : 0n;
        const landed = await runTx(app.session, app.api, (c) =>
          prependMerge(c, ref, pre, buildBuyIxs(c, ref, review.side, review.a, minOut, merge)),
        );
        if (app.address)
          addLocalTrade(app.address, { ...landed, market_id: m.market_id, paid: review.a.toString(), received: (pre + merge).toString() });
        // Show it at once: the position card and My bets use these shares until the balance read catches up.
        const left = sideBal + minOut > merge ? sideBal + minOut - merge : 0n;
        expectTrade(m, review.side, left, "min");
        if (otherBal > 0n) expectTrade(m, review.side === "yes" ? "no" : "yes", otherBal > merge ? otherBal - merge : 0n, "max");
        const shown = placedSummary({
          word,
          shares: `${formatShares(p2.quote.out)} shares`,
          payout: formatUsd(p2.quote.out, "floor"),
        });
        setPlaced({ ...shown, notice: landed.notice ?? null });
      } else {
        const q = quoteSellSplit(review.plan.amount_out, ...reservesOf(fresh, review.side), BigInt(fresh.fee_bps), BigInt(fresh.protocol_fee_share_bps));
        if (!q || q.tokens_in > review.plan.max_in) {
          const p2 = review.all ? sellAllPlan(fpool, review.side, bal) : sellPlan(fpool, review.side, review.s, bal, slip);
          if (p2) setReview({ ...review, plan: p2, notice: `The price moved. You'd now get ${formatUsd(p2.amount_out, "floor")}.` });
          else setErr({ text: "This amount is too small (or too large) for this pool.", name: null });
          return;
        }
        const landed = await runTx(app.session, app.api, (c) =>
          prependMerge(c, ref, pre, buildSellIxs(c, ref, review.side, review.plan.amount_out, review.plan.max_in)),
        );
        if (app.address)
          addLocalTrade(app.address, { ...landed, market_id: m.market_id, paid: "0", received: (review.plan.amount_out + pre).toString() });
        expectTrade(m, review.side, bal > review.s ? bal - review.s : 0n, "max");
        // A merge before the sale burned equal YES and NO: the other side is what is left after it.
        expectTrade(m, review.side === "yes" ? "no" : "yes", review.side === "yes" ? eff.no : eff.yes, "max");
        setPlaced({ title: "Sold", lines: [`${formatUsd(review.plan.amount_out, "floor")} added to your balance`], notice: landed.notice ?? null });
      }
      app.reloadBalances();
    } catch (e) {
      if (e instanceof Error && (e as Error & { closed?: boolean }).closed) {
        setErr({ text: "This market just closed.", name: "InvalidState" });
      } else if (review.kind === "sell" && isSlippage(e)) {
        try {
          const fresh = await readFreshMarket(m.market_id);
          const fpool = poolOf(fresh);
          const p2 = review.all ? sellAllPlan(fpool, review.side, bal) : sellPlan(fpool, review.side, review.s, bal, slip);
          if (p2) {
            setReview({ ...review, plan: p2, notice: `The price moved. You'd now get ${formatUsd(p2.amount_out, "floor")}.` });
            return;
          }
        } catch {
          // fall through to the plain message
        }
        setErr(explainError(e));
      } else {
        setErr(explainError(e));
      }
      app.reloadBalances();
    } finally {
      setBusy(false);
    }
  };

  const needAck = review.kind === "sell" && level === "confirm";
  if (placed)
    return (
      <Modal onClose={onDone} label={placed.title}>
        <h2>{placed.title}</h2>
        {placed.lines.map((l) => (
          <p key={l} className="win">
            {l}
          </p>
        ))}
        {placed.notice && <p className="fine">{placed.notice}</p>}
        <button className="btn btn-block btn-snow" onClick={onDone}>
          Done
        </button>
      </Modal>
    );
  return (
    <Modal onClose={onClose} label={isBuy ? "Check your bet" : "Check your sale"}>
      <h2>{isBuy ? "Check your bet" : "Check your sale"}</h2>
      {review.notice && (
        <p role="alert" style={{ color: "var(--snow)" }}>
          {review.notice}
        </p>
      )}
      <div className="sum">
        {review.kind === "buy" ? (
          <>
            <div className="win">
              {word}, {n.name} {review.side === "yes" ? "gets" : "gets less than"} {snowLabel(m.threshold_mm, n.hint)} by{" "}
              {lastDayLabel(m, n.tz)}
            </div>
            <div className="row">
              <span>You pay</span>
              <span>{formatUsd(review.a, "ceil")}</span>
            </div>
            <div className="row">
              <span>Pays if {word}</span>
              <span>{formatUsd(review.plan.quote.out, "floor")}</span>
            </div>
            <div className="row">
              <span>Price moves</span>
              <span>
                {formatCents(pb, true)} → {formatCents(pa, true)}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="win">
              Sell {formatShares(review.s)} {word} shares in {n.name}
            </div>
            <div className="row">
              <span>You get</span>
              <span>{formatUsd(review.plan.amount_out, "floor")}</span>
            </div>
            <div className="row">
              <span>Price moves</span>
              <span>
                {formatCents(pb, true)} → {formatCents(pa, true)}
              </span>
            </div>
          </>
        )}
      </div>
      {impact > IMPACT_WARN_BPS && (
        <p role="alert">
          {isBuy
            ? `This bet moves the price a lot (${pct1(impact)}). You'd get a better price with a smaller bet.`
            : `This sale moves the price a lot (${pct1(impact)}). You'd get a better price selling a smaller amount.`}
        </p>
      )}
      {needAck && (
        <label className="field" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I understand this sale moves the price {pct1(impact)} and I want to sell anyway.</span>
        </label>
      )}
      <details className="adv">
        <summary>Details</summary>
        <div className="adv-body">
          {review.kind === "buy" ? (
            <>
              <div className="row">
                <span>You get</span>
                <span>about {formatShares(review.plan.quote.out)} shares</span>
              </div>
              <div className="row">
                <span>Fee (included)</span>
                <span>{formatUsd(review.plan.quote.fee, "ceil")}</span>
              </div>
              <div className="row">
                <span>Minimum you get</span>
                <span>{formatShares(review.plan.min_out)} shares</span>
              </div>
            </>
          ) : (
            <>
              <div className="row">
                <span>Fee (included)</span>
                <span>{formatUsd(review.plan.quote.fee, "ceil")}</span>
              </div>
              <div className="row">
                <span>Guaranteed at least</span>
                <span>{formatUsd(review.plan.amount_out, "floor")}</span>
              </div>
              <div className="row">
                <span>Most shares it can take</span>
                <span>{formatShares(review.plan.max_in)}</span>
              </div>
            </>
          )}
          <div className="row">
            <span>Price impact</span>
            <span>{pct1(impact)}</span>
          </div>
          <p className="fine">
            If the price moves more than {slipText(slip)} before this goes through, it&apos;s cancelled and nothing changes.
          </p>
        </div>
      </details>
      {err && (
        <p role="alert">
          {err.text}
          {err.name && <small className="muted"> ({err.name})</small>}
        </p>
      )}
      {err?.detail && (
        <details className="err-detail">
          <summary>Details</summary>
          <code>{err.detail}</code>
        </details>
      )}
      <button
        className={`btn btn-block ${isBuy ? (review.side === "yes" ? "btn-yes" : "btn-no") : "btn-snow"}`}
        disabled={busy || (needAck && !ack) || (isBuy && level === "block")}
        onClick={() => void send()}
      >
        {busy ? "Waiting for your wallet…" : isBuy ? "Place bet" : "Sell"}
      </button>
      <button className="btn btn-block btn-line" onClick={onClose} disabled={busy}>
        Cancel
      </button>
    </Modal>
  );
}
