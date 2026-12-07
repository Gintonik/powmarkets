// Create-market selection limits (docs/oracle.md §18.4, SPEC §6.5).
import { readFileSync } from "node:fs";
import { isMap, isScalar, parseDocument } from "yaml";
import type { SourceEntry } from "../sources.ts";

export const MAX_OPEN_MARKETS = 12;
export const MAX_OPEN_PER_AREA = 2;
export const AREA_RADIUS_KM = 150;
export const MAX_OPEN_PER_STORM = 2;
export const MIN_SPACING_KM = 15;
const EARTH_RADIUS_KM = 6371;

export interface Point {
  lat: number;
  lon: number;
}

/** Great-circle distance in km (haversine, R = 6371 km). */
export function haversineKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The resort point: the source entry's resort_lat/resort_lon, else the display lat/lon, else null (refuse). */
export function resortPoint(
  sourceEntry: Pick<SourceEntry, "resort_lat" | "resort_lon"> | undefined,
  displayEntry: Point | undefined,
): Point | null {
  if (sourceEntry?.resort_lat !== undefined && sourceEntry.resort_lon !== undefined)
    return { lat: sourceEntry.resort_lat, lon: sourceEntry.resort_lon };
  if (displayEntry !== undefined) return { lat: displayEntry.lat, lon: displayEntry.lon };
  return null;
}

/**
 * Minimal strict reader of display.yaml: only `lat`/`lon` per source id (O18: only display.ts itself may
 * import display.ts). Refuses a malformed file, a non-canonical or duplicate id, an id not in `known`, and a
 * lat/lon that is missing, not finite or out of range. Other keys are ignored (display.ts validates them).
 */
export function loadDisplayPoints(path: string, known: ReadonlySet<number>): Map<number, Point> {
  const doc = parseDocument(readFileSync(path, "utf8"));
  const firstError = doc.errors[0];
  if (firstError !== undefined) throw new Error(`display: ${path}: ${firstError.message}`);
  const top = doc.contents;
  if (!isMap(top)) throw new Error("display: top level must be a mapping");
  let sources: unknown;
  for (const pair of top.items) {
    const k = isScalar(pair.key) ? pair.key.value : undefined;
    if (k === "sources" && sources === undefined) sources = pair.value;
  }
  if (!isMap(sources)) throw new Error("display: sources must be a mapping");
  const out = new Map<number, Point>();
  for (const pair of sources.items) {
    if (!isScalar(pair.key)) throw new Error("display: source key must be a scalar");
    const raw =
      typeof pair.key.value === "string"
        ? pair.key.value
        : String(pair.key.source ?? pair.key.value);
    if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))
      throw new Error(`display: source key ${JSON.stringify(raw)} is not a canonical decimal`);
    const id = Number(raw);
    if (out.has(id)) throw new Error(`display: duplicate source ${id.toString()}`);
    if (!known.has(id)) throw new Error(`display: source ${id.toString()} is not a known source`);
    if (!isMap(pair.value)) throw new Error(`source ${id.toString()}: entry must be a mapping`);
    const e = pair.value.toJS(doc) as Record<string, unknown>;
    const lat = e["lat"];
    const lon = e["lon"];
    if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90)
      throw new Error(`source ${id.toString()}: lat must be a number in -90..90`);
    if (typeof lon !== "number" || !Number.isFinite(lon) || lon < -180 || lon > 180)
      throw new Error(`source ${id.toString()}: lon must be a number in -180..180`);
    out.set(id, { lat, lon });
  }
  return out;
}

export interface OpenMarketInfo {
  id: bigint;
  resort: string;
  sourceId: number;
  stationId: string | null;
  point: Point;
  /** true when an admin record of this market carries the new market's storm_id */
  sameStorm: boolean;
  /**
   * §18.4: true when the market is open for trading (status Trading and chain now < window_end).
   * Only such markets count toward the area, storm and overall limits; spacing and same source/station consider
   * every market in the list (not yet Finalized). Absent = true (fail closed).
   */
  trading?: boolean;
}

export interface NewMarketInfo {
  stormId: string;
  sourceId: number;
  stationId: string | null;
  point: Point;
}

export interface LimitFailure {
  /** the token stored in `owner_exception.overrode` */
  check: "area" | "storm" | "overall" | "spacing" | "same_source" | "same_station";
  message: string;
}

export interface LimitResult {
  failures: LimitFailure[];
  openCount: number;
  withinArea: { id: bigint; km: number }[];
  stormCount: number;
  nearest: { id: bigint; resort: string; km: number } | null;
}

const km1 = (x: number): string => x.toFixed(1);

/** Runs every check and lists every failure (no early exit). `all` = every market not yet Finalized. */
export function checkLimits(fresh: NewMarketInfo, all: OpenMarketInfo[]): LimitResult {
  const dist = all
    .map((m) => ({ m, km: haversineKm(fresh.point, m.point) }))
    .sort((a, b) => a.km - b.km || (a.m.id < b.m.id ? -1 : 1));
  // the count limits see only markets open for trading; spacing and same source/station see `all`
  const open = all.filter((m) => m.trading !== false);
  const withinArea = dist
    .filter((d) => d.km <= AREA_RADIUS_KM && d.m.trading !== false)
    .map((d) => ({ id: d.m.id, km: d.km }));
  const stormCount = open.filter((m) => m.sameStorm).length;
  const failures: LimitFailure[] = [];
  if (withinArea.length >= MAX_OPEN_PER_AREA)
    failures.push({
      check: "area",
      message: `refused: area: ${withinArea.length.toString()} open markets within ${AREA_RADIUS_KM.toString()} km: ${withinArea
        .map((w) => `${w.id.toString()} (${km1(w.km)} km)`)
        .join(", ")}`,
    });
  if (stormCount >= MAX_OPEN_PER_STORM)
    failures.push({
      check: "storm",
      message: `refused: storm: ${stormCount.toString()} open markets already carry storm ${fresh.stormId}: ${open
        .filter((m) => m.sameStorm)
        .map((m) => m.id.toString())
        .join(", ")} (maximum ${MAX_OPEN_PER_STORM.toString()})`,
    });
  if (open.length >= MAX_OPEN_MARKETS)
    failures.push({
      check: "overall",
      message: `refused: overall: ${open.length.toString()} markets are open (ids ${open.map((m) => m.id.toString()).join(", ")}; maximum ${MAX_OPEN_MARKETS.toString()})`,
    });
  for (const d of dist)
    if (d.km < MIN_SPACING_KM)
      failures.push({
        check: "spacing",
        message: `refused: spacing: market ${d.m.id.toString()} (${d.m.resort}) is ${km1(d.km)} km away (minimum ${MIN_SPACING_KM.toString()} km)`,
      });
  for (const m of all)
    if (m.sourceId === fresh.sourceId)
      failures.push({
        check: "same_source",
        message: `refused: same source: market ${m.id.toString()} (${m.resort}) settles on source ${m.sourceId.toString()}`,
      });
  for (const m of all)
    if (fresh.stationId !== null && m.stationId === fresh.stationId)
      failures.push({
        check: "same_station",
        message: `refused: same station: market ${m.id.toString()} (${m.resort}) settles on station ${fresh.stationId}`,
      });
  const first = dist[0];
  return {
    failures,
    openCount: open.length,
    withinArea,
    stormCount,
    nearest: first === undefined ? null : { id: first.m.id, resort: first.m.resort, km: first.km },
  };
}
