"use client";
import { useState, type ReactElement } from "react";
import type { MarketSummary } from "../lib/api-types.ts";
import { namesOf } from "../client/market.ts";
import { COUNTRY_NAME, countryOfTz, logoSrc, type Country } from "../lib/resort-mark.ts";

/** Small flags (30x20), drawn here: no image files, no emoji (Windows shows emoji flags as letters). */
const FLAGS: Readonly<Record<Country, ReactElement>> = {
  US: (
    <>
      <rect width="30" height="20" fill="#fff" />
      {[0, 2, 4, 6, 8, 10, 12].map((i) => (
        <rect key={i} y={(i * 20) / 13} width="30" height={20 / 13} fill="#B22234" />
      ))}
      <rect width="12" height={(7 * 20) / 13} fill="#3C3B6E" />
    </>
  ),
  CA: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect width="7.5" height="20" fill="#D52B1E" />
      <rect x="22.5" width="7.5" height="20" fill="#D52B1E" />
      <path
        d="M15 4.2l1.1 2.2 1.3-.6-.4 3.3 1.8-1.7.4 1.2 1.9-.3-.7 2.1.8.5-3.4 2.6.3 1.2-3-.4V18h-.4v-3.7l-3 .4.3-1.2-3.4-2.6.8-.5-.7-2.1 1.9.3.4-1.2 1.8 1.7-.4-3.3 1.3.6z"
        fill="#D52B1E"
      />
    </>
  ),
  CH: (
    <>
      <rect width="30" height="20" fill="#DA291C" />
      <rect x="13" y="4" width="4" height="12" fill="#fff" />
      <rect x="9" y="8" width="12" height="4" fill="#fff" />
    </>
  ),
  AT: (
    <>
      <rect width="30" height="20" fill="#C8102E" />
      <rect y="6.67" width="30" height="6.67" fill="#fff" />
    </>
  ),
  FR: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect width="10" height="20" fill="#002654" />
      <rect x="20" width="10" height="20" fill="#CE1126" />
    </>
  ),
  JP: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <circle cx="15" cy="10" r="6" fill="#BC002D" />
    </>
  ),
  // simplified at 30x20: the bands only (no coats of arms)
  ES: (
    <>
      <rect width="30" height="20" fill="#AA151B" />
      <rect y="5" width="30" height="10" fill="#F1BF00" />
    </>
  ),
  AD: (
    <>
      <rect width="30" height="20" fill="#FEDF00" />
      <rect width="10" height="20" fill="#10069F" />
      <rect x="20" width="10" height="20" fill="#D50032" />
    </>
  ),
  PL: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect y="10" width="30" height="10" fill="#DC143C" />
    </>
  ),
  SK: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect y="6.67" width="30" height="6.67" fill="#0B4EA2" />
      <rect y="13.33" width="30" height="6.67" fill="#EE1C25" />
    </>
  ),
  RO: (
    <>
      <rect width="30" height="20" fill="#FCD116" />
      <rect width="10" height="20" fill="#002B7F" />
      <rect x="20" width="10" height="20" fill="#CE1126" />
    </>
  ),
  UA: (
    <>
      <rect width="30" height="20" fill="#0057B7" />
      <rect y="10" width="30" height="10" fill="#FFD700" />
    </>
  ),
  // Alps and northern/central Europe (2026-12-04); coats of arms left out, as for Andorra and Slovakia
  IT: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect width="10" height="20" fill="#009246" />
      <rect x="20" width="10" height="20" fill="#CE2B37" />
    </>
  ),
  LI: (
    <>
      <rect width="30" height="20" fill="#CE1126" />
      <rect width="30" height="10" fill="#002B7F" />
      <path d="M5 3.2h4.4v1.9H5z" fill="#FFD83D" />
    </>
  ),
  DE: (
    <>
      <rect width="30" height="20" fill="#FFCE00" />
      <rect width="30" height="6.67" fill="#000" />
      <rect y="6.67" width="30" height="6.67" fill="#DD0000" />
    </>
  ),
  SI: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect y="6.67" width="30" height="6.67" fill="#005DA4" />
      <rect y="13.33" width="30" height="6.67" fill="#ED1C24" />
    </>
  ),
  NO: (
    <>
      <rect width="30" height="20" fill="#BA0C2F" />
      <rect x="8" width="5" height="20" fill="#fff" />
      <rect y="7.5" width="30" height="5" fill="#fff" />
      <rect x="9.25" width="2.5" height="20" fill="#00205B" />
      <rect y="8.75" width="30" height="2.5" fill="#00205B" />
    </>
  ),
  FI: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect x="8.2" width="5.5" height="20" fill="#002F6C" />
      <rect y="7.25" width="30" height="5.5" fill="#002F6C" />
    </>
  ),
  CZ: (
    <>
      <rect width="30" height="20" fill="#fff" />
      <rect y="10" width="30" height="10" fill="#D7141A" />
      <path d="M0 0L15 10 0 20z" fill="#11457E" />
    </>
  ),
};

function Mountain(): ReactElement {
  return (
    <svg className="rmark-mtn" viewBox="0 0 32 24" aria-hidden="true">
      <path d="M1 22L11.5 6l5 7.2L20.5 8 31 22z" fill="currentColor" opacity=".8" />
      <path d="M11.5 6l3.1 4.7-1.6-.9-1.5 1.4-1.3-1.5-1.8.8z" fill="#fff" />
      <path d="M20.5 8l2.6 3.5-1.3-.6-1.3 1-1.1-1.2-.9.4z" fill="#fff" />
    </svg>
  );
}

/** The market's own logo on a light tile, or a mountain with the country flag. Decorative: the resort name is
 *  always written next to it, so it is hidden from screen readers; the flag's country is in the tooltip. */
export function ResortMark({ m, size = "sm" }: { m: MarketSummary; size?: "sm" | "lg" }) {
  const src = logoSrc(m);
  const [failed, setFailed] = useState<string | null>(null);
  if (src && failed !== src)
    return (
      <span className={`rmark rmark-${size} rmark-logo`} aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element -- static export, our own file */}
        <img src={src} alt="" loading={size === "lg" ? "eager" : "lazy"} decoding="async" draggable={false} onError={() => setFailed(src)} />
      </span>
    );
  const n = namesOf(m);
  const country = n.rulesOk ? countryOfTz(n.tz) : null;
  return (
    <span
      className={`rmark rmark-${size} rmark-fallback`}
      aria-hidden="true"
      title={country ? COUNTRY_NAME[country] : undefined}
    >
      <Mountain />
      {country && (
        <svg className="rmark-flag" viewBox="0 0 30 20" aria-hidden="true">
          {FLAGS[country]}
        </svg>
      )}
    </span>
  );
}
