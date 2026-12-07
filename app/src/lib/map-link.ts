// "See it on the POW Map" on every market page: the map opens at the RESORT's point (the API's
// resort_point; never the station, which stays hidden until Finalized) with the market's card open. The map reads
// ?market=<id> (opens the card) and #view=zoom/lat/lon (MapLibre's hash). A called-off market is not drawn on the map,
// so its link only centres the view.
export const MAP_LINK_ZOOM = 10;

export function mapLinkFor(
  base: string,
  m: { market_id: string; phase: string; resort_point?: { lat: number; lon: number } | null },
): string | null {
  const p = m.resort_point;
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return null;
  const q = m.phase === "called_off" ? "" : `?market=${encodeURIComponent(m.market_id)}`;
  return `${base}/${q}#view=${MAP_LINK_ZOOM}/${p.lat.toFixed(4)}/${p.lon.toFixed(4)}`;
}

/**
 * The market's map thumbnail: a WebP of the POW Map at the resort, rendered on the server by scripts/map-thumbs.py
 * into the map's /data/thumbs/ (hourly). `?h=` changes every hour so a fresh render is picked up. Null without a
 * resort point, like the link; the page hides the image if the file is missing.
 */
export function mapThumbFor(
  base: string,
  m: { market_id: string; resort_point?: { lat: number; lon: number } | null },
  nowS: number,
): string | null {
  if (!m.resort_point || !/^\d+$/.test(m.market_id)) return null;
  return `${base}/data/thumbs/${m.market_id}.webp?h=${Math.floor(nowS / 3600)}`;
}
