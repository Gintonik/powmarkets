// docs/webapp.md §3.3: off-chain market metadata, through the oracle's own loaders (imported).
import { dirname, join } from "node:path";
import type { MarketAccount } from "../../common/src/types.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { oracleDays, oracleDisplay, oracleSources, type MeasuringDay } from "./oracle.ts";
import { loadRegions, type Region } from "./regions.ts";
import { rulesCheck } from "./rules.ts";

/** The sources.yaml fields pow-web reads (entries come from the oracle's loader). */
export interface SourceInfo {
  id: number;
  status: "recording" | "enabled" | "retired";
  kind: string;
  name: string;
  publisher: string;
  url: string;
  tz: string;
  /** validated by the oracle loader as a MeasuringDay */
  day: { tz: string; ends_at: string; label: string };
  /** rules v3: the backup source named in the rules text */
  backup_id?: number;
  /** "HN_SUM" (new snow) or "DEPTH_GAIN" (summed daily depth rises, oracle.md §20) */
  metric?: string;
  /** the measuring station (D21 stations and depth-gain sources) */
  station?: { name: string; network: string; elevation_m: number; lat: number; lon: number };
  /** the region name (sources.yaml carries it for every entry; display.yaml's wins when present) */
  region?: string;
  /** the resort's own point when the source is a station (D21, depth gain) */
  resort_lat?: number;
  resort_lon?: number;
}

/** The display.yaml fields pow-web reads (entries come from the oracle's loadDisplay). */
export interface DisplayInfo {
  name: string;
  url: string;
  field_label: string | null;
  place: string | null;
  region: string | null;
  lat: number | null;
  lon: number | null;
  elevation_m: number | null;
  units_hint: "us" | "metric" | null;
  /** Optional plain-text station line ("Measured at ... (daily readings at 08:00 local)"), display only. */
  station_note?: string;
}

export interface Metadata {
  sources: Map<number, SourceInfo>;
  display: Map<number, DisplayInfo>;
  regions: Region[];
}

export function loadMetadata(p: {
  sourcesPath: string;
  lockPath: string;
  displayPath: string;
  regionsPath: string;
}): Metadata {
  try {
    const sources = oracleSources().loadSources(p.sourcesPath, p.lockPath) as Map<
      number,
      SourceInfo
    >;
    const regions = loadRegions(p.regionsPath);
    const display = oracleDisplay().loadDisplay(p.displayPath, {
      sources: new Set(sources.keys()),
    }) as Map<number, DisplayInfo>;
    return { sources, display, regions };
  } catch (e) {
    if (e instanceof RefusalError) throw e;
    throw new RefusalError(
      "config",
      `market metadata refused: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export function lockPathFor(sourcesPath: string): string {
  return join(dirname(sourcesPath), "sources.lock.json");
}

export interface SourceBlock {
  name: string;
  url: string;
  publisher: string;
  kind: string;
  tz: string;
  short_name: string | null;
  field_label: string | null;
  place: string | null;
  region: string | null;
  units_hint: "us" | "metric" | null;
  /** "HN_SUM" or "DEPTH_GAIN" */
  metric: string;
  /** The station the number comes from, when the source is a station. */
  station: { name: string; network: string; elevation_m: number; lat: number; lon: number } | null;
  /** Display only: the station line, shown as an (i) on cards and in "Settles from". */
  station_note: string | null;
}

/** Rules values from sources.yaml, presentation from display.yaml; null unless the rules check is ok. */
export function sourceBlock(m: MarketAccount, md: Metadata): SourceBlock | null {
  return rulesCheck(m, md).status === "ok" ? sourceBlockOf(m, md) : null;
}

/** sourceBlock for a market whose rules check is already known to be ok. */
export function sourceBlockOf(m: MarketAccount, md: Metadata): SourceBlock | null {
  const s = md.sources.get(m.source_id);
  if (!s) return null;
  const d = md.display.get(m.source_id);
  return {
    name: s.name,
    url: s.url, // a display url is never used as the link
    publisher: s.publisher,
    kind: s.kind,
    tz: s.tz,
    short_name: d?.name ?? null,
    field_label: d?.field_label ?? null,
    place: d?.place ?? null,
    region: d?.region ?? (typeof s.region === "string" && s.region !== "" ? s.region : null),
    units_hint: d?.units_hint ?? null,
    metric: s.metric === "DEPTH_GAIN" ? "DEPTH_GAIN" : "HN_SUM",
    station: s.station
      ? {
          name: s.station.name,
          network: s.station.network,
          elevation_m: s.station.elevation_m,
          lat: s.station.lat,
          lon: s.station.lon,
        }
      : null,
    station_note:
      typeof d?.station_note === "string" && d.station_note !== "" ? d.station_note : null,
  };
}

/**
 * Where the market's pin goes on a map: the resort's own point from sources.yaml (station and depth-gain
 * sources name it), else the display.yaml point the forecast uses. Null unless the rules check is ok.
 */
export function resortPointOf(m: MarketAccount, md: Metadata): { lat: number; lon: number } | null {
  const s = md.sources.get(m.source_id);
  if (!s) return null;
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (ok(s.resort_lat) && ok(s.resort_lon)) return { lat: s.resort_lat, lon: s.resort_lon };
  const d = md.display.get(m.source_id);
  if (d && ok(d.lat) && ok(d.lon)) return { lat: d.lat, lon: d.lon };
  return null;
}

/** Where the forecast is taken: the station for a depth-gain market (that is where the number is measured),
 *  else the display.yaml point, else the station when there is no display entry. */
export function forecastPointOf(
  m: MarketAccount,
  md: Metadata,
): { lat: number; lon: number; elevation_m: number | null } | null {
  const s = md.sources.get(m.source_id);
  const st = s?.station;
  const stPoint =
    st && Number.isFinite(st.lat) && Number.isFinite(st.lon)
      ? { lat: st.lat, lon: st.lon, elevation_m: st.elevation_m }
      : null;
  if (s?.metric === "DEPTH_GAIN" && stPoint) return stPoint;
  const d = md.display.get(m.source_id);
  if (d && d.lat !== null && d.lon !== null)
    return { lat: d.lat, lon: d.lon, elevation_m: d.elevation_m };
  return stPoint;
}

export type WindowDay = { date: string; start: number; end: number };

/** The source's measuring days inside the window (oracle days.ts); null unless rules ok. */
export function windowDays(m: MarketAccount, md: Metadata): WindowDay[] | null {
  return rulesCheck(m, md).status === "ok" ? windowDaysOf(m, md) : null;
}

/** windowDays for a market whose rules check is already known to be ok. */
export function windowDaysOf(m: MarketAccount, md: Metadata): WindowDay[] | null {
  const s = md.sources.get(m.source_id);
  if (!s) return null;
  const days = oracleDays().windowDays(s.day as MeasuringDay, m.window_start, m.window_end);
  return days === null
    ? null
    : days.map((d) => ({ date: d.date, start: Number(d.start), end: Number(d.end) }));
}
