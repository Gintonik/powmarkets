"use client";
import { useState } from "react";
import type { MarketSummary } from "../lib/api-types.ts";
import { claimAllSummary } from "../lib/claims.ts";
import { formatUsd } from "../lib/money.ts";
import { useApp, type AppCtx } from "../client/app.tsx";
import { runBatch, runTx } from "../client/chain.ts";
import { claimBuilder, claimInfo } from "../client/claims.ts";
import { explainError } from "../client/errors.ts";
import type { Holdings } from "../client/market.ts";
import { assertSignable, PreSignRefused, readFreshMarket } from "../client/presign.ts";
import { addLocalTrade } from "../client/storage.ts";

function claimToast(m: MarketSummary, h: Holdings, payout: bigint): string {
  const amt = formatUsd(payout, "floor");
  if (m.phase === "called_off")
    return `${amt} added to your balance. Called off: resolves 50/50, each YES and NO share pays 50¢.`;
  if (m.phase === "settled_yes" && h.yes > 0n)
    return `You won ${amt}. It dumped. See you at first chair.`;
  if (m.phase === "settled_no" && h.no > 0n) return `You won ${amt}. The snow stayed away.`;
  return `${amt} added to your balance.`;
}

export function ClaimButton({
  m,
  h,
  onDone,
  className = "btn btn-snow",
  block = false,
}: {
  m: MarketSummary;
  h: Holdings;
  onDone: () => void;
  className?: string;
  block?: boolean;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const info = claimInfo(m, h);
  if (!info || info.payout <= 0n) return null;
  const go = async () => {
    setBusy(true);
    try {
      assertSignable("claim", await readFreshMarket(m.market_id));
      const landed = await runTx(app.session, app.api, claimBuilder(m, h, info));
      if (app.address)
        addLocalTrade(app.address, {
          ...landed,
          market_id: m.market_id,
          paid: "0",
          received: info.payout.toString(),
        });
      app.toast(claimToast(m, h, info.payout));
      app.reloadBalances();
      onDone();
    } catch (e) {
      app.toast(explainError(e).text);
      app.reloadBalances();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      className={`${className} ${block ? "btn-block" : ""}`}
      disabled={busy}
      onClick={() => void go()}
    >
      {busy ? "Claiming…" : `Claim ${formatUsd(info.payout, "floor")}`}
    </button>
  );
}

function claimable(items: readonly { m: MarketSummary; h: Holdings }[]) {
  return items
    .map((x) => ({ ...x, info: claimInfo(x.m, x.h) }))
    .filter((x): x is typeof x & { info: NonNullable<typeof x.info> } => x.info !== null && x.info.payout > 0n);
}

let claiming = false;

/**
 * Claim every market given that pays, packed into as few transactions as fit and signed one by one (§13 ruling 10).
 * Shared by My bets' "Claim all" and the "Collect" banner. Throws when the first transaction fails, and when a claim
 * started elsewhere on the page is still running (audit, 2026-12-07: the banner's and My bets' buttons both exist).
 * An empty list returns [].
 */
export async function claimAll(
  app: AppCtx,
  items: readonly { m: MarketSummary; h: Holdings }[],
): Promise<{ market_id: string; payout: bigint; landed: boolean }[]> {
  if (claiming) throw new PreSignRefused("A claim is already on its way. Wait for it to finish.");
  claiming = true;
  try {
    return await claimAllOnce(app, items);
  } finally {
    claiming = false;
  }
}

async function claimAllOnce(
  app: AppCtx,
  items: readonly { m: MarketSummary; h: Holdings }[],
): Promise<{ market_id: string; payout: bigint; landed: boolean }[]> {
  const infos = claimable(items);
  for (const x of infos) assertSignable("claim", await readFreshMarket(x.m.market_id));
  const results = await runBatch(
    app.session,
    app.api,
    infos.map((x) => claimBuilder(x.m, x.h, x.info)),
  );
  for (const r of results) {
    const x = infos[r.index];
    if (r.landed && x && app.address && r.signature && r.slot !== undefined)
      addLocalTrade(app.address, {
        signature: r.signature,
        slot: r.slot,
        market_id: x.m.market_id,
        paid: "0",
        received: x.info.payout.toString(),
      });
  }
  return results.map((r) => ({
    market_id: infos[r.index]?.m.market_id ?? "",
    payout: infos[r.index]?.info.payout ?? 0n,
    landed: r.landed,
  }));
}

/** Claim every settled market at once (as few transactions as fit, signed one by one). */
export function ClaimAllButton({
  items,
  onDone,
}: {
  items: { m: MarketSummary; h: Holdings }[];
  onDone: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const infos = claimable(items);
  const total = infos.reduce((t, x) => t + x.info.payout, 0n);
  if (infos.length === 0) return null;
  const go = async () => {
    setBusy(true);
    try {
      const summary = claimAllSummary(await claimAll(app, infos));
      app.toast(summary.text);
      app.reloadBalances();
      onDone();
    } catch (e) {
      app.toast(explainError(e).text);
      app.reloadBalances();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className="btn btn-snow" disabled={busy} onClick={() => void go()}>
      {busy ? "Claiming…" : `Claim ${formatUsd(total, "floor")}`}
    </button>
  );
}
