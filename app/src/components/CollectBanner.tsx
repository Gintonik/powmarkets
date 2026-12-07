"use client";
// "You won 90.48 powUSD on Alta. [Collect] ×" under the top bar while anything is ready to collect.
// Layout decides when it shows; this draws it and collects everything in one go (claimAll, as My bets does).
import { useState } from "react";
import type { MarketSummary } from "../lib/api-types.ts";
import { collectLine, collectToast, type CollectItem } from "../lib/collect.ts";
import { useApp } from "../client/app.tsx";
import { explainError } from "../client/errors.ts";
import type { Holdings } from "../client/market.ts";
import { claimAll } from "./Claim.tsx";

export interface ReadyToCollect {
  m: MarketSummary;
  h: Holdings;
  item: CollectItem;
}

export function CollectBanner({
  ready,
  onClose,
  onCollected,
}: {
  ready: readonly ReadyToCollect[];
  /** Closed for this visit. */
  onClose: () => void;
  /** Something went through: hide until the balances show what is left. */
  onCollected: () => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const line = collectLine(ready.map((r) => r.item));
  if (!line) return null;
  const go = async () => {
    setBusy(true);
    try {
      const r = await claimAll(app, ready);
      app.toast(collectToast(r));
      if (r.some((x) => x.landed)) onCollected();
    } catch (e) {
      app.toast(explainError(e).text);
    } finally {
      app.reloadBalances();
      setBusy(false);
    }
  };
  return (
    <div className="collect" role="region" aria-label="Winnings to collect">
      <div className="wrap collect-in">
        <p className="collect-t">{line}</p>
        <button className="btn btn-snow collect-go" disabled={busy} onClick={() => void go()}>
          {busy ? "Collecting…" : "Collect"}
        </button>
        <button type="button" className="collect-x" aria-label="Close" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  );
}
