// The numbers on /docs/data-sources/, COUNTED from
// oracle/sources.yaml at build time (scripts/gen-data-stats.mjs), never typed in: a number that is not true is not
// shown. Counted over enabled station sources credited by a shown entry of lib/data-sources.ts (Météo-France is off
// while parked, so it is not counted). A station that serves two resorts or two entries counts once.
import { countryOfTz } from "./resort-mark.ts";
import { DATA_SOURCES, sourceFor, type DataSource } from "./data-sources.ts";

export interface SourceEntry {
  status?: string;
  kind?: string;
  settlement?: string;
  region?: string;
  resort?: string;
  tz?: string;
  publisher?: string;
  station?: { network?: string; station_id?: string | number; elevation_m?: number } | null;
}

export interface NetworkStats {
  stations: number;
  elevationM: [number, number] | null;
}

export interface DataStats {
  /** Distinct stations that can settle a market (credited by a shown entry). */
  stations: number;
  /** Of those, read automatically by the checkers (settlement: auto). */
  autoStations: number;
  /** Distinct resorts they serve. */
  resorts: number;
  /** Shown entries with at least one station: the data providers we read today. */
  providers: number;
  /** Distinct countries of those resorts (from each source's time zone). */
  countries: number;
  countryCodes: string[];
  /** The source regions with stations, in a fixed order. */
  regions: string[];
  /** Lowest and highest station, metres. */
  elevationM: [number, number] | null;
  /** Per shown entry id. */
  byNetwork: Record<string, NetworkStats>;
}

const REGION_ORDER = ["Alps", "Rockies", "Pacific NW", "Alaska", "Japan"];

const range = (xs: number[]): [number, number] | null => (xs.length ? [Math.min(...xs), Math.max(...xs)] : null);

export function dataStats(sources: readonly SourceEntry[], all: readonly DataSource[] = DATA_SOURCES): DataStats {
  // enabled stations credited by a shown entry, with that entry
  const credited = sources
    .filter((s) => s.status === "enabled" && s.kind === "station" && s.station?.network)
    .map((s) => ({ s, src: sourceFor(s.station!.network!, s.publisher, all) }))
    .filter((x): x is { s: SourceEntry; src: DataSource } => x.src !== null);
  const key = (s: SourceEntry) => `${s.station!.network}:${s.station!.station_id}`;
  const distinct = new Map<string, { s: SourceEntry; src: DataSource }>();
  for (const x of credited) if (!distinct.has(key(x.s))) distinct.set(key(x.s), x);
  const autoKeys = new Set(credited.filter((x) => x.s.settlement === "auto").map((x) => key(x.s)));
  const elev = (xs: Iterable<{ s: SourceEntry }>) =>
    [...xs].map((x) => x.s.station!.elevation_m).filter((e): e is number => typeof e === "number");

  const byNetwork: Record<string, NetworkStats> = {};
  for (const x of distinct.values()) {
    const n = (byNetwork[x.src.id] ??= { stations: 0, elevationM: null });
    n.stations += 1;
  }
  for (const id of Object.keys(byNetwork))
    byNetwork[id]!.elevationM = range(elev([...distinct.values()].filter((x) => x.src.id === id)));

  const countryCodes = [
    ...new Set(credited.map((x) => (x.s.tz ? countryOfTz(x.s.tz) : null)).filter((c): c is NonNullable<typeof c> => !!c)),
  ].sort();
  const seen = new Set(credited.map((x) => x.s.region).filter((r): r is string => !!r));
  const regions = [...REGION_ORDER.filter((r) => seen.has(r)), ...[...seen].filter((r) => !REGION_ORDER.includes(r)).sort()];
  return {
    stations: distinct.size,
    autoStations: autoKeys.size,
    resorts: new Set(credited.map((x) => x.s.resort).filter(Boolean)).size,
    providers: Object.keys(byNetwork).length,
    countries: countryCodes.length,
    countryCodes,
    regions,
    elevationM: range(elev(distinct.values())),
    byNetwork,
  };
}
