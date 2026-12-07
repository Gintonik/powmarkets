"use client";
// The top bar (2026-12-01): logo, text tabs with an underline, and on the right either "Sign in" +
// "Get $100" or ONE balance chip that opens the profile card (P&L, balance, units, POW Map, sign out last).
// POW rebrand (2026-12-02): the outlined POW wordmark.
// The cm | in switch lives in the profile card only. Presentational: Layout passes the state in.
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { UnitsHint } from "../lib/units.ts";
import { IconExt } from "./Icons.tsx";
import { Wordmark } from "./Wordmark.tsx";
import { MAP_URL, ProfileCard } from "./ProfileCard.tsx";

export { MAP_URL };

export const NAV_TABS = [
  { href: "/", key: "markets", label: "Markets" },
  { href: "/bets/", key: "bets", label: "My bets" },
  { href: "/season/", key: "season", label: "Leaderboard" },
] as const;

/** The dot on "My bets" while something is ready to collect (top bar and phone tabs). */
export function BetsDot() {
  return (
    <>
      <span className="nav-dot" aria-hidden="true" />
      <span className="sr-only"> (winnings to collect)</span>
    </>
  );
}

export interface TopBarProps {
  on: string;
  signedIn: boolean;
  loading: boolean;
  address: string | null;
  picture: string | null;
  balanceText: string;
  faucetLeftText: string | null;
  faucetBusy: boolean;
  initials: string;
  name: string;
  units: UnitsHint;
  onUnits: (u: UnitsHint) => void;
  onSignIn: () => void;
  onClaim: () => void;
  onAccount: () => void;
  onSignOut: () => void;
  onSwitchWallet: () => void;
  /** How you are signed in (the card's last items). */
  account: { kind: "wallet" | "privy"; label: string | null };
  /** The viewer's own profile page, when signed in. */
  profileHref: string | null;
  /** Shows a short message (phones: the refill time on a tap, since there is no hover). */
  onHint: (msg: string) => void;
  /** A dot on "My bets": something is ready to collect. */
  betsDot?: boolean;
}

export function TopBar(p: TopBarProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: Event) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  return (
    <header className="top">
      <div className="wrap">
        <Link className="logo" href="/" aria-label="POW Markets home">
          <Wordmark />
        </Link>
        <nav className="nav" aria-label="Main">
          {NAV_TABS.map((t) => (
            <Link key={t.key} href={t.href} className={p.on === t.key ? "on" : ""} aria-current={p.on === t.key ? "page" : undefined}>
              {t.label}
              {t.key === "bets" && p.betsDot && <BetsDot />}
            </Link>
          ))}
          <a href={MAP_URL} target="_blank" rel="noopener noreferrer" className="nav-ext">
            POW Map <IconExt />
          </a>
          <Link href="/docs/" className={p.on === "docs" ? "on" : ""} aria-current={p.on === "docs" ? "page" : undefined}>
            Docs
          </Link>
        </nav>
        <div className={`acct${p.signedIn ? " signed-in" : ""}`} ref={root}>
          {!p.signedIn || !p.address ? (
            <>
              <button className="btn btn-quiet hide-sm" onClick={p.onSignIn} disabled={p.loading}>
                Sign in
              </button>
              <button className="btn btn-cta" onClick={p.onSignIn} disabled={p.loading}>
                {p.loading ? "Loading…" : "Get $100"}
              </button>
            </>
          ) : (
            <>
              <button
                className="bal-chip"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen((o) => !o)}
                title={p.faucetLeftText !== null ? `Free refill in ${p.faucetLeftText}` : "Your profile"}
              >
                <span className="bal">{p.balanceText}</span>
                {p.picture ? (
                  <img className="avatar" src={p.picture} alt="" />
                ) : (
                  <span className="avatar" aria-hidden="true">
                    {p.initials}
                  </span>
                )}
              </button>
              {open && (
                <ProfileCard
                  name={p.name}
                  address={p.address}
                  picture={p.picture}
                  balanceText={p.balanceText}
                  faucetLeftText={p.faucetLeftText}
                  faucetBusy={p.faucetBusy}
                  profileHref={p.profileHref}
                  units={p.units}
                  account={p.account}
                  a={{
                    onUnits: p.onUnits,
                    onClaim: p.onClaim,
                    onEdit: p.onAccount,
                    onSignOut: p.onSignOut,
                    onSwitchWallet: p.onSwitchWallet,
                    onHint: p.onHint,
                    onClose: () => setOpen(false),
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
    </header>
  );
}
