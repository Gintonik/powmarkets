"use client";
// Big Yes / No buttons with the price. Elsewhere they open the market with that side picked and jump to the bet
// sheet; on the market page itself (onPick) they pick the side in the sheet that is already there.
import Link from "next/link";
import type { MarketSummary } from "../lib/api-types.ts";
import { formatCents } from "../lib/money.ts";
import { priceOf } from "../client/market.ts";

export function YesNoPills({
  m,
  big = false,
  onPick,
}: {
  m: MarketSummary;
  big?: boolean;
  onPick?: (side: "yes" | "no") => void;
}) {
  const py = priceOf(m);
  const open = m.phase === "open";
  const cls = `pill${big ? " pill-lg" : ""}${open ? "" : " off"}`;
  const label = (side: "yes" | "no") =>
    side === "yes" ? (
      <>
        Yes <b>{formatCents(py, true)}</b>
      </>
    ) : (
      <>
        No <b>{formatCents(10_000 - py, true)}</b>
      </>
    );
  if (onPick)
    return (
      <div className="pills">
        {(["yes", "no"] as const).map((side) => (
          <button key={side} type="button" className={`${cls} ${side}`} disabled={!open} onClick={() => onPick(side)}>
            {label(side)}
          </button>
        ))}
      </div>
    );
  const href = (side: "yes" | "no") => `/m/?id=${m.market_id}&side=${side}#trade`;
  return (
    <div className="pills">
      {(["yes", "no"] as const).map((side) => (
        <Link key={side} className={`${cls} ${side}`} href={href(side)} aria-disabled={!open}>
          {label(side)}
        </Link>
      ))}
    </div>
  );
}
