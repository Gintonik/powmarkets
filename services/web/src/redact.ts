// Settlement station hidden while a market is open. Until the market is Finalized the API omits everything that names or locates the station: the source's
// name, url, publisher, field label, station and station note, the source id, the station's town (a station source's
// "place"), the station suffix of the on-chain resort name, the raw latest reading and the live depth, the PowScout
// figure, the rules text, and a map pin that would fall back to the station's own coordinates. Kept: the derived
// "so far" numbers, region, time zone, metric, whether it is a resort report or a station (never which one), units and
// the rules hash. Once Finalized (settled or called off) everything is public again. Pure.

/** Rules v4 put the station into the on-chain resort name: "Kurodake (Sounkyo, 540 m, snow-depth station)". */
export function publicResort(resort: string): string {
  const m = /^(.+?) \([^()]*, -?\d+ m, snow-depth station\)$/.exec(resort);
  return m ? (m[1] as string) : resort;
}

export interface PublicSource {
  kind: string;
  tz: string;
  /** Only for a resort's own report (it is the resort); a station's place is the station's town. */
  place: string | null;
  region: string | null;
  units_hint: unknown;
  metric?: string;
}

/** The source block an open market may show. */
export function publicSource(
  s: {
    kind: string;
    tz: string;
    place: string | null;
    region: string | null;
    units_hint: unknown;
    metric?: string;
  } | null,
): PublicSource | null {
  if (!s) return null;
  return {
    kind: s.kind,
    tz: s.tz,
    place: s.kind === "resort_report" ? s.place : null,
    region: s.region,
    units_hint: s.units_hint,
    ...(s.metric !== undefined ? { metric: s.metric } : {}),
  };
}

/** Snow so far for an open market: the derived totals stay; the source name and raw sensor readings go. */
export function publicSoFar<
  S extends {
    source_name: unknown;
    latest: unknown;
    powscout: unknown;
    depth_now_mm: unknown;
    depth_now_at: unknown;
  },
>(
  s: S,
): Omit<S, "source_name" | "latest" | "powscout" | "depth_now_mm" | "depth_now_at"> & {
  source_name: null;
  latest: null;
  powscout: null;
  depth_now_mm: null;
  depth_now_at: null;
} {
  return {
    ...s,
    source_name: null,
    latest: null,
    powscout: null,
    depth_now_mm: null,
    depth_now_at: null,
  };
}

export const isFinalized = (status: string): boolean => status === "Finalized";
