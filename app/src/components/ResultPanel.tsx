"use client";
// Result states: waiting, result in, challenged, settled YES / NO, called off (mockup `resultPanel`), the
// challenge dialog (docs/webapp.md §5.7) and the "Your bet" card.
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import type { MarketDetail } from "../lib/api-types.ts";
import { formatShares, formatUsd } from "../lib/money.ts";
import type { Action } from "../lib/status.ts";
import { calledOffText } from "../lib/snow.ts";
import { snowLabel } from "../lib/units.ts";
import { earlyResultUntil } from "../lib/snowbar.ts";
import { buildDisputeIxs } from "../lib/tx.ts";
import { useApp } from "../client/app.tsx";
import { runTx } from "../client/chain.ts";
import { explainError } from "../client/errors.ts";
import { claimInfo } from "../client/claims.ts";
import { namesOf, priceOf, type Holdings } from "../client/market.ts";
import { dateLabel, dayLabel, fmtLeft, lastDayLabel, timeLabel } from "../client/time.ts";
import { assertSignable, readFreshMarket } from "../client/presign.ts";
import { ClaimButton } from "./Claim.tsx";
import { Modal } from "./Modal.tsx";

const RENT_LAMPORTS = 2_500_000n; // dispute deposit account rent (~0.0021 SOL) plus a fee

export function PositionCard({
  m,
  h,
  paid,
}: {
  m: MarketDetail;
  h: Holdings;
  paid: bigint | null;
}) {
  const n = namesOf(m);
  if (h.yes <= 0n && h.no <= 0n) return null;
  const when = lastDayLabel(m, n.tz, { month: undefined, day: undefined });
  const thr = snowLabel(m.threshold_mm, n.hint);
  const py = BigInt(priceOf(m));
  // One line per side held.
  const sides = [
    {
      word: "YES",
      amt: h.yes,
      color: "var(--yes)",
      text: `${n.name} gets ${thr} by ${when}`,
      worth: (h.yes * py) / 10_000n,
    },
    {
      word: "NO",
      amt: h.no,
      color: "var(--no)",
      text: `${n.name} gets less than ${thr} by ${when}`,
      worth: (h.no * (10_000n - py)) / 10_000n,
    },
  ].filter((x) => x.amt > 0n);
  return (
    <section className="panel pos">
      <div className="h">
        <h2>Your bet</h2>
      </div>
      {sides.map((x) => (
        <div key={x.word}>
          <div>
            <b style={{ color: x.color }}>{x.word}</b>, {x.text}
          </div>
          <div className="muted" style={{ fontSize: 13.5 }}>
            {formatShares(x.amt)} shares · worth{" "}
            <span className="mono" style={{ color: "var(--snow)" }}>
              {formatUsd(x.worth, "floor")}
            </span>{" "}
            now · pays{" "}
            <b className="mono" style={{ color: "var(--snow)" }}>
              {formatUsd(x.amt, "floor")}
            </b>{" "}
            if {x.word}
          </div>
        </div>
      ))}
      {paid !== null && paid > 0n && (
        <div className="muted" style={{ fontSize: 13.5 }}>
          You paid{" "}
          <span className="mono" style={{ color: "var(--snow)" }}>
            {formatUsd(paid, "ceil")}
          </span>{" "}
          in total.
        </div>
      )}
    </section>
  );
}

export function ChallengeModal({
  m,
  onClose,
  onDone,
}: {
  m: MarketDetail;
  onClose: () => void;
  onDone: () => void;
}) {
  const app = useApp();
  const bond = BigInt(m.dispute_bond);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const noSol = app.sol !== null && app.sol < RENT_LAMPORTS;
  const noUsd = app.usdc !== null && app.usdc < bond;
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      assertSignable("challenge", await readFreshMarket(m.market_id));
      await runTx(app.session, app.api, (c) =>
        buildDisputeIxs(c, { address: new PublicKey(m.address), market_id: BigInt(m.market_id) }),
      );
      app.toast("Challenge sent. Say why in the group chat.");
      app.reloadBalances();
      onDone();
    } catch (e) {
      setErr(explainError(e).text);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} label="Challenge this result">
      <h2>Challenge this result</h2>
      <p>
        If you think the checkers read the data wrong, you can challenge it. It costs a{" "}
        {formatUsd(bond, "ceil")} deposit. The challenge is reviewed against the market&apos;s source data and ruled. If
        you&apos;re right, your {formatUsd(bond, "ceil")} deposit is returned.
      </p>
      <p className="fine">
        If there is no ruling within 7 days, the market is called off (it resolves 50/50, each share pays 50¢)
        and your {formatUsd(bond, "ceil")} deposit is returned.
      </p>
      {noUsd && (
        <p role="alert">You need {formatUsd(bond, "ceil")} in your balance to challenge.</p>
      )}
      {noSol && !noUsd && (
        <p role="alert">You need a little SOL for this.</p>
      )}
      {err && <p role="alert">{err}</p>}
      {app.session.mode !== "signed_in" ? (
        <button className="btn btn-block btn-snow" onClick={app.openSignIn}>
          Sign in to challenge
        </button>
      ) : (
        <button
          className="btn btn-block btn-snow"
          disabled={busy || noUsd || noSol}
          onClick={() => void go()}
        >
          {busy ? "Waiting for your wallet…" : `Challenge for ${formatUsd(bond, "ceil")}`}
        </button>
      )}
      <button className="btn btn-block btn-line" onClick={onClose} disabled={busy}>
        Not now
      </button>
    </Modal>
  );
}

/** The last counted day, named as the goal bar's day chips name it (the window day's date), else the clock's day. */
function earlyDay(m: MarketDetail, until: number, tz: string): string {
  const w = (m.window_days ?? []).find((d) => d.end === until);
  return (w && dateLabel(w.date, { month: undefined, day: undefined })) ?? dayLabel(until - 1, tz, { month: undefined, day: undefined });
}

export function ResultPanel({
  m,
  h,
  actions,
  now,
  paid,
  onChanged,
}: {
  m: MarketDetail;
  h: Holdings;
  actions: Set<Action>;
  now: number | null;
  paid: bigint | null;
  onChanged: () => void;
}) {
  const n = namesOf(m);
  const [challenge, setChallenge] = useState(false);
  const src = !n.rulesOk ? "the source" : n.sourceName ? n.sourceName.split(" · ")[0] : "the station";
  const thr = snowLabel(m.threshold_mm, n.hint);
  const val = m.report ? snowLabel(m.report.value_mm, n.hint) : null;
  // a result counted as soon as the line was reached: snow after that is extra and doesn't change it
  const early = earlyResultUntil(m);
  const earlyNote =
    early === null
      ? ""
      : ` It was counted when the line was reached, on ${earlyDay(m, early, n.tz)}; snow after that doesn't change the result.`;
  const claim = <ClaimButton m={m} h={h} onDone={onChanged} block />;
  const info = claimInfo(m, h);
  const mine = h.yes > 0n || h.no > 0n;
  const betLine = (
    <>
      {h.yes > 0n && <p className="muted">{`YES, ${n.name} gets ${thr}`}</p>}
      {h.no > 0n && <p className="muted">{`NO, ${n.name} gets less than ${thr}`}</p>}
    </>
  );

  switch (m.phase) {
    case "result_in": {
      const heading = m.report?.outcome === "Yes" ? "YES" : "NO";
      const left = m.report && now !== null ? m.report.dispute_deadline - now : null;
      return (
        <section className="result r-wait">
          <span className="tag tag-wait" style={{ width: "fit-content" }}>
            Result in
          </span>
          <div className="big">
            {val} of {thr}
          </div>
          <p>
            Checkers read {val} from {src}, so this is heading for{" "}
            <b style={{ color: heading === "YES" ? "var(--yes)" : "var(--no)" }}>{heading}</b>.{earlyNote}{" "}
            {left !== null && left > 0 ? (
              <>
                Challenge window closes in <span className="mono">{fmtLeft(left)}</span>. Pays out after that.
              </>
            ) : (
              <>The challenge window has closed; it will be final any moment.</>
            )}
          </p>
          {mine && betLine}
          {actions.has("challenge") && (
            <button className="btn btn-line" onClick={() => setChallenge(true)}>
              Think it&apos;s wrong? Challenge it
            </button>
          )}
          <p className="fine">
            Trading stopped when the result came in. Challenging costs a{" "}
            {formatUsd(BigInt(m.dispute_bond), "ceil")} deposit, which is returned if you&apos;re
            right.
          </p>
          {challenge && (
            <ChallengeModal
              m={m}
              onClose={() => setChallenge(false)}
              onDone={() => {
                setChallenge(false);
                onChanged();
              }}
            />
          )}
        </section>
      );
    }
    case "challenged":
      return (
        <section className="result r-wait">
          <span className="tag tag-wait" style={{ width: "fit-content" }}>
            Challenged
          </span>
          <div className="big">{val ? `${val} of ${thr}` : "Under review"}</div>
          <p>
            Someone challenged the result. It is reviewed against the market&apos;s source data and
            ruled
            {m.dispute
              ? ` by ${dayLabel(m.dispute.ruling_deadline, n.tz)} ${timeLabel(m.dispute.ruling_deadline, n.tz)}`
              : ""}
            . If there is no ruling by then, the market is called off.
          </p>
          {mine && betLine}
        </section>
      );
    case "settled_yes":
      return (
        <section className="result r-yes">
          <span className="tag tag-yes" style={{ width: "fit-content" }}>
            Settled YES
          </span>
          <div className="big y">{val ? `${val}. It dumped.` : "It dumped."}</div>
          {val && <p>{`Settled at ${val} from ${src}.${earlyNote}`}</p>}
          {info && (
            <>
              <p>
                <b>
                  {h.yes > 0n
                    ? `You won ${formatUsd(info.payout, "floor")}. `
                    : `You get ${formatUsd(info.payout, "floor")} back. `}
                </b>
                {h.yes > 0n ? "See you at first chair." : ""}
              </p>
              {claim}
            </>
          )}
        </section>
      );
    case "settled_no":
      return (
        <section className="result r-no">
          <span className="tag tag-no" style={{ width: "fit-content" }}>
            Settled NO
          </span>
          <div className="big n">{val ? `Only ${val} of ${thr}` : `Under ${thr}`}</div>
          {val && <p>{`Settled at ${val} from ${src}.`}</p>}
          {h.yes > 0n && (
            <p>
              <b>
                {paid !== null && paid > 0n
                  ? `You lost ${formatUsd(paid, "ceil")}.`
                  : "Your YES bet lost."}
              </b>{" "}
              The mountain doesn&apos;t care. Next storm&apos;s coming.
            </p>
          )}
          {info && (
            <>
              <p>
                <b>
                  {h.no > 0n
                    ? `You won ${formatUsd(info.payout, "floor")}.`
                    : `You get ${formatUsd(info.payout, "floor")} back.`}
                </b>
              </p>
              {claim}
            </>
          )}
        </section>
      );
    case "called_off":
      return (
        <section className="result r-void">
          <span className="tag tag-void" style={{ width: "fit-content" }}>
            Called off
          </span>
          <div className="big">No result</div>
          <p>{calledOffText({ report: m.report, dispute: m.dispute }, n.sourceName, null)}</p>
          {info && (
            <>
              <p>
                Your shares pay <b className="mono">{formatUsd(info.payout, "floor")}</b>
                {h.yes + h.no > 0n
                  ? ` for ${formatShares(h.yes + h.no)} shares`
                  : " from your pool share"}
                {paid !== null && paid > 0n ? ` (you paid ${formatUsd(paid, "ceil")})` : ""}.
              </p>
              <p className="fine">
                Depending on your entry price, this can be more or less than you paid.
              </p>
              {claim}
            </>
          )}
        </section>
      );
    case "waiting":
      return (
        <section className="result r-wait">
          <span className="tag tag-wait" style={{ width: "fit-content" }}>
            Waiting for a result
          </span>
          <div className="big">Betting has closed</div>
          <p>
            The window is over. The checkers read {src} and post the result soon. Trading is closed
            while we wait.
          </p>
          {mine && betLine}
        </section>
      );
    case "paused":
      return (
        <section className="result r-wait">
          <span className="tag tag-wait" style={{ width: "fit-content" }}>
            Paused
          </span>
          <div className="big">Betting is paused</div>
          <p>Betting is paused right now. Prices are frozen until it opens again.</p>
          {mine && betLine}
        </section>
      );
    case "opening":
      return (
        <section className="result r-wait">
          <span className="tag tag-wait" style={{ width: "fit-content" }}>
            Opening soon
          </span>
          <div className="big">Opening soon</div>
          <p>This market isn&apos;t open for bets yet.</p>
        </section>
      );
    default:
      return null;
  }
}
