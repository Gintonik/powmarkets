"use client";
// The exact settlement rule, from the market account and the hash-verified rules text (docs/webapp.md §3.3, W9).
import { RULES_PRIVATE } from "../lib/settle-words.ts";
import type { MarketDetail } from "../lib/api-types.ts";
import { formatUsd } from "../lib/money.ts";
import { snowLabel } from "../lib/units.ts";
import { dateLabel, dayLabel, timeLabel } from "../client/time.ts";
import { namesOf } from "../client/market.ts";
import { IconExt } from "./Icons.tsx";
import { Info } from "./Info.tsx";
import { config } from "../generated/config.ts";

/** The market account on the Solana explorer, on this app's cluster. */
function explorerUrl(address: string): string {
  const c = config.cluster === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(config.cluster)}`;
  return `https://explorer.solana.com/address/${encodeURIComponent(address)}${c}`;
}

export function RulesPanel({ m }: { m: MarketDetail }) {
  const n = namesOf(m);
  const ok = n.rulesOk;
  const text = ok ? m.rules_text : null;
  const days = m.window_days ?? [];
  return (
    <details className="rules" id="rules">
      <summary>Rules</summary>
      <div className="rules-body">
        {ok && (
          <div className="rules-check" data-state="ok">
            <span className="tag tag-yes">Rules checked</span>
          </div>
        )}
        <p>
          <b>Question:</b> will {m.resort} get {snowLabel(m.threshold_mm, n.hint)} or more of fresh snow between{" "}
          {dayLabel(m.window_start, n.tz)} {timeLabel(m.window_start, n.tz)} and {dayLabel(m.window_end, n.tz)}{" "}
          {timeLabel(m.window_end, n.tz)}?
        </p>
        {ok && n.sourceUrl && (
          <p>
            <b>Where the number comes from:</b>{" "}
            <a href={n.sourceUrl} target="_blank" rel="noopener noreferrer">
              {n.sourceName} <IconExt />
            </a>
            . Nothing else counts: not forecasts, not apps, not other stations.
          </p>
        )}
        {ok && n.depth && (
          <p>
            <b>How it&apos;s measured:</b> depth gain at {n.station ? `station ${n.station}` : "an automatic snow station near the resort"}: each day&apos;s rise in snow depth
            (morning to morning), added up. A fall in depth never takes snow away; settling, melt and wind can make it differ
            from the snow that fell.
          </p>
        )}
        {ok && days.length > 0 && (
          <p>
            <b>Days that count:</b> {days.map((d) => dateLabel(d.date) ?? dayLabel(d.start, n.tz, { year: undefined })).join(", ")}
          </p>
        )}
        <p>
          <b>Challenge window:</b> after a result comes in, anyone has {Math.round(m.dispute_window / 3600)} {Math.round(m.dispute_window / 3600) === 1 ? "hour" : "hours"} to
          challenge it. A challenge costs a {formatUsd(BigInt(m.dispute_bond), "ceil")} deposit.
        </p>
        {ok && text !== null ? (
          <>
            <p>
              <b>The rules, word for word:</b>
            </p>
            <pre className="rules-text">{text}</pre>
          </>
        ) : ok ? (
          <p className="muted">{RULES_PRIVATE}</p>
        ) : (
          <p className="muted">The written rules are hidden while we can&apos;t confirm them.</p>
        )}
        <p className="locked">
          <span aria-hidden="true">🔒</span>{" "}
          <a href={explorerUrl(m.address)} target="_blank" rel="noopener noreferrer">
            Locked on Solana <IconExt />
          </a>{" "}
          when the market opened{ok ? " ✓" : ""}{" "}
          <Info label="About the lock">
            The program stores a fingerprint of these rules.{" "}
            {ok && text !== null
              ? "The rules shown here match it, so they can't be changed after opening."
              : ok
                ? "The market's rules match it; they are published here when the market settles."
                : "We can't confirm that the rules shown match it."}{" "}
            <details className="fp">
              <summary>Show fingerprint</summary>
              <code>{m.rules_hash}</code>
            </details>
          </Info>
        </p>
      </div>
    </details>
  );
}
