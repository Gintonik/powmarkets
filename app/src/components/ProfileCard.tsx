"use client";
// The profile card popover (2026-12-01): a profile card with the sign-out option at the end.
// Anchored to the balance chip; closes on an outside click or Esc (no Close button).
// ProfileCardView is presentational (screenshots render it with sample data); ProfileCard loads the numbers and
// only exists while the card is open, so nothing polls while it is closed.
import Link from "next/link";
import { useState } from "react";
import type { UnitsHint } from "../lib/units.ts";
import { snowLabel } from "../lib/units.ts";
import { useApp } from "../client/app.tsx";
import { useAllMarkets, useWalletStats } from "../client/data.ts";
import { shortAddr, usdSigned } from "../client/fmt.ts";
import { rawHoldingsOf, worthWithLp } from "../client/market.ts";
import { formatUsd } from "../lib/money.ts";
import { summarize } from "../lib/pnl.ts";
import { IconExt } from "./Icons.tsx";

export const MAP_URL = "https://map.pow.markets";

export interface CardData {
  name: string;
  address: string;
  picture: string | null;
  balanceText: string;
  seasonLabel: string | null;
  seasonProfit: bigint | null;
  openValue: bigint | null;
  bets: number | null;
  right: number | null;
  powderCm: number | null;
  faucetLeftText: string | null;
  faucetBusy: boolean;
  profileHref: string | null;
  units: UnitsHint;
  /** Everyone gets Sign out (for a wallet it also forgets the wallet); wallet users also Switch wallet. label: "Phantom", "Google". */
  account: { kind: "wallet" | "privy"; label: string | null };
}

export interface CardActions {
  onUnits: (u: UnitsHint) => void;
  onClaim: () => void;
  onEdit: () => void;
  onSignOut: () => void;
  onSwitchWallet: () => void;
  onHint: (msg: string) => void;
  onClose: () => void;
}

const CopyIcon = () => (
  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V5a2 2 0 012-2h10" />
  </svg>
);

export function UnitsSwitch({ units, onUnits, className = "" }: { units: UnitsHint; onUnits: (u: UnitsHint) => void; className?: string }) {
  return (
    <div className={`units ${className}`} role="group" aria-label="Units">
      <button type="button" className={units === "metric" ? "on" : ""} aria-pressed={units === "metric"} onClick={() => onUnits("metric")}>
        cm
      </button>
      <button type="button" className={units === "us" ? "on" : ""} aria-pressed={units === "us"} onClick={() => onUnits("us")}>
        in
      </button>
    </div>
  );
}

export function ProfileCardView({ d, a }: { d: CardData; a: CardActions }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(d.address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      a.onHint("Couldn't copy the address.");
    }
  };
  const winRate = d.bets && d.right !== null ? `${Math.round((d.right / d.bets) * 100)}%` : "–";
  const pnl = d.seasonProfit;
  return (
    <div className="pcard" role="dialog" aria-label="Your profile">
      <div className="pcard-h">
        {d.picture ? (
          <img className="pcard-av" src={d.picture} alt="" />
        ) : (
          <span className="pcard-av" aria-hidden="true">
            {d.name.slice(0, 1).toUpperCase()}
          </span>
        )}
        <div className="pcard-id">
          <b>{d.name}</b>
          <button type="button" className="pcard-addr" onClick={() => void copy()} aria-label="Copy the wallet address">
            {shortAddr(d.address)} <CopyIcon /> {copied && <span>Copied</span>}
          </button>
        </div>
      </div>

      <div className="pcard-pnl">
        <div className="pcard-pnl-k">{d.seasonLabel ? `${d.seasonLabel} P&L` : "Season P&L"}</div>
        <div className={`pcard-pnl-v ${pnl === null ? "" : pnl >= 0n ? "pnl-up" : "pnl-dn"}`}>{pnl === null ? "–" : usdSigned(pnl)}</div>
        <div className="pcard-stats">
          <div>
            <span className="k">In open bets</span>
            <span className="v">{d.openValue === null ? "–" : formatUsd(d.openValue, "floor")}</span>
          </div>
          <div>
            <span className="k">Bets</span>
            <span className="v">{d.bets ?? "–"}</span>
          </div>
          <div>
            <span className="k">Win rate</span>
            <span className="v">{winRate}</span>
          </div>
          <div>
            <span className="k">Powder called</span>
            <span className="v">{d.powderCm === null ? "–" : snowLabel(Math.round(d.powderCm * 10), d.units)}</span>
          </div>
        </div>
      </div>

      <div className="pcard-bal">
        <div>
          <span className="k">Balance</span>
          <b>{d.balanceText}</b>
        </div>
      </div>

      <nav className="pcard-menu" aria-label="Profile">
        {d.profileHref && (
          <Link className="pcard-i" href={d.profileHref} onClick={a.onClose}>
            View full profile
          </Link>
        )}
        <button type="button" className="pcard-i" onClick={() => { a.onClose(); a.onEdit(); }}>
          Edit profile
        </button>
        <div className="pcard-i pcard-units">
          <span>Units</span>
          <UnitsSwitch units={d.units} onUnits={a.onUnits} />
        </div>
        <a className="pcard-i" href={MAP_URL} target="_blank" rel="noopener noreferrer">
          POW Map <IconExt />
        </a>
      </nav>

      <div className="pcard-acct">
        {d.account.kind === "wallet" && (
          <button type="button" className="pcard-i" onClick={() => { a.onClose(); a.onSwitchWallet(); }}>
            Switch wallet
          </button>
        )}
        <button type="button" className="pcard-out" onClick={() => { a.onClose(); a.onSignOut(); }}>
          <span>Sign out</span>
          <small>{[d.account.label, shortAddr(d.address)].filter(Boolean).join(" · ")}</small>
        </button>
      </div>
    </div>
  );
}

/**
 * The card with live numbers, the same as the profile page: the season's P&L counts sells and open bets at
 * today's price (lib/pnl.ts); bets, win rate and powder are the leaderboard's (finished bets).
 */
export function ProfileCard(p: Omit<CardData, "seasonLabel" | "seasonProfit" | "openValue" | "bets" | "right" | "powderCm"> & { a: CardActions }) {
  const app = useApp();
  const stats = useWalletStats(p.address);
  const markets = useAllMarkets();
  const s = stats.data?.season;
  const balances = app.balances.data;
  let live: ReturnType<typeof summarize> | null = null;
  if (stats.data && markets.data && balances) {
    const byId = new Map(markets.data.markets.map((m) => [m.market_id, m]));
    live = summarize(
      stats.data.markets.map((x) => {
        const m = byId.get(x.market_id);
        const h = m ? rawHoldingsOf(m, balances) : null;
        return {
          paid: BigInt(x.paid_usdc),
          received: BigInt(x.received_usdc),
          settled: x.settled,
          profit: x.profit_usdc === null ? null : BigInt(x.profit_usdc),
          holds: h !== null && (h.yes > 0n || h.no > 0n || h.lp > 0n),
          worth: m && h ? worthWithLp(m, h) : 0n,
          seasonId: x.season_id ?? null,
        };
      }),
      s?.id ?? null,
    );
  }
  return (
    <ProfileCardView
      d={{
        ...p,
        seasonLabel: s?.label ?? null,
        seasonProfit: live?.season ?? null,
        openValue: live?.inOpen ?? null,
        bets: s ? s.bets : null,
        right: s ? s.right : null,
        powderCm: s ? s.powder_cm : null,
      }}
      a={p.a}
    />
  );
}
