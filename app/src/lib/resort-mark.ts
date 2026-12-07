// Market logos and the fallback mark (docs/webapp.md §1.7). Display only.
// A market shows its own logo only when a file was saved for it in public/markets (gen-logos lists them at
// build time). Every other market shows a mountain with its country's flag.
import type { MarketSummary } from "./api-types.ts";
import { MARKET_LOGOS } from "../generated/market-logos.ts";

const LOGO_RE = /^markets\/(0|[1-9][0-9]{0,19})\.(?:svg|png|webp)$/;

/** "/markets/7.svg" when market 7 has a logo file, else null. Only that market's own file is ever used. */
export function logoSrc(
  m: Pick<MarketSummary, "market_id">,
  logos: Readonly<Record<string, string>> = MARKET_LOGOS,
): string | null {
  if (!Object.hasOwn(logos, m.market_id)) return null;
  const path = logos[m.market_id];
  const hit = typeof path === "string" ? LOGO_RE.exec(path) : null;
  return hit?.[1] === m.market_id ? `/${path}` : null;
}

export type Country =
  | "US" | "CA" | "CH" | "AT" | "FR" | "JP" | "ES" | "AD" | "PL" | "SK" | "RO" | "UA"
  | "IT" | "LI" | "DE" | "SI" | "NO" | "FI" | "CZ";

/** Country from the source's time zone (from confirmed rules). Unknown zones get no flag, never a guess. */
const BY_TZ: Readonly<Record<string, Country>> = {
  "America/Anchorage": "US",
  "America/Boise": "US",
  "America/Denver": "US",
  "America/Los_Angeles": "US",
  "America/Edmonton": "CA",
  "America/Vancouver": "CA",
  "Europe/Zurich": "CH",
  "Europe/Vienna": "AT",
  "Europe/Paris": "FR",
  // Alps and northern/central Europe readers (2026-12-04)
  "Europe/Rome": "IT",
  "Europe/Vaduz": "LI",
  "Europe/Berlin": "DE",
  "Europe/Ljubljana": "SI",
  "Europe/Oslo": "NO",
  "Europe/Helsinki": "FI",
  "Europe/Prague": "CZ",
  "Asia/Tokyo": "JP",
  // new regions (2026-12-02): Eastern North America, California, Pyrenees, Carpathians
  "America/New_York": "US",
  "America/Detroit": "US",
  "America/Toronto": "CA",
  "America/Montreal": "CA",
  "America/Halifax": "CA",
  "America/Moncton": "CA",
  "America/St_Johns": "CA",
  "Europe/Madrid": "ES",
  "Europe/Andorra": "AD",
  "Europe/Warsaw": "PL",
  "Europe/Bratislava": "SK",
  "Europe/Bucharest": "RO",
  "Europe/Kyiv": "UA",
  "Europe/Kiev": "UA",
};

export const COUNTRY_NAME: Readonly<Record<Country, string>> = {
  US: "United States",
  CA: "Canada",
  CH: "Switzerland",
  AT: "Austria",
  FR: "France",
  JP: "Japan",
  ES: "Spain",
  AD: "Andorra",
  PL: "Poland",
  SK: "Slovakia",
  RO: "Romania",
  UA: "Ukraine",
  IT: "Italy",
  LI: "Liechtenstein",
  DE: "Germany",
  SI: "Slovenia",
  NO: "Norway",
  FI: "Finland",
  CZ: "Czechia",
};

export function countryOfTz(tz: string): Country | null {
  return Object.hasOwn(BY_TZ, tz) ? (BY_TZ[tz] ?? null) : null;
}
