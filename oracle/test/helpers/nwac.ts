// NWAC test inputs (docs/oracle.md §20.18, "NWAC reader, consent-gated"). Written from the spec only.
//
// Real samples: the 2026-12-03 research run saved https://nwac.us/weather/graph-data for stations nwac:27
// ("Crystal - Green Valley", 6,230') and nwac:54 ("Crystal - Campbell Basin", 5,940') in ONE two-station body
// (graph-crystal.json; HTTP 200, application/json, served by Vercel at 2026-12-03 19:44:18Z). 260 hourly points
// each, 2026-11-23T00:00Z … 2026-12-03T19:00Z, integer inches, no null, no gap. The spec reads one station per
// request, so REAL_27_TEXT / REAL_54_TEXT below are that body split per station, byte-for-byte in the site's own
// compact JSON (same key order; top-level `aggregated`, `timezone`, `latest` (this station only), `range` kept).
// They are embedded here (not read from test/fixtures/depth/nwac/, which the dev is still creating).
//
// The site's own page builds the URL with URLSearchParams({stations, vars, from: d.toISOString(),
// to: d.toISOString(), units}), so EVERY ':' (also inside the ISO times) is %3A. nwacUrl below builds the spec
// string by hand (not with URLSearchParams), so the test is an independent check.
//
// ASSUMED INTERFACES (the spec names none; resolved by name here so a different export name is a one-line change):
//   src/depth-readers.ts   nwacDepth(text: string, expect: { nwacId: string }): DepthParse   (throws on refusal)
//   src/depth-readers.ts or src/depth-snapshots.ts   nwacUrl(nwacId: number, slotMs: number): string
//   a source entry's `endpoint`: the §20.18 URL with the station filled in and the tokens FROM_ISO / TO_ISO
//   (the spec gives no token names; these are the names the dev chose, matched after the fact, 2026-12-03)
//   the auto engine: see NWAC_PARSER below.
import { createHash } from "node:crypto";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";

export const REAL_27_TEXT: string =
  '{"series":[{"kind":"raw","key":"nwac:27","stid":"27","source":"nwac","stationName":"Crystal - Green Valley","variable":"snow_depth","label":"Crystal - Green Valley (6,230\')","unit":"in","decimals":0,"points":[[1795392000000,8],[1795395600000,9],[1795399200000,8],[1795402800000,8],[1795406400000,8],[1795410000000,8],[1795413600000,9],[1795417200000,9],[1795420800000,9],[1795424400000,9],[1795428000000,9],[1795431600000,8],[1795435200000,9],[1795438800000,9],[1795442400000,9],[1795446000000,9],[1795449600000,9],[1795453200000,9],[1795456800000,9],[1795460400000,9],[1795464000000,8],[1795467600000,8],[1795471200000,8],[1795474800000,9],[1795478400000,8],[1795482000000,9],[1795485600000,9],[1795489200000,9],[1795492800000,9],[1795496400000,9],[1795500000000,9],[1795503600000,9],[1795507200000,9],[1795510800000,9],[1795514400000,10],[1795518000000,11],[1795521600000,11],[1795525200000,11],[1795528800000,11],[1795532400000,11],[1795536000000,11],[1795539600000,11],[1795543200000,11],[1795546800000,11],[1795550400000,11],[1795554000000,11],[1795557600000,11],[1795561200000,11],[1795564800000,11],[1795568400000,11],[1795572000000,11],[1795575600000,11],[1795579200000,11],[1795582800000,11],[1795586400000,11],[1795590000000,10],[1795593600000,11],[1795597200000,11],[1795600800000,11],[1795604400000,11],[1795608000000,11],[1795611600000,11],[1795615200000,11],[1795618800000,11],[1795622400000,10],[1795626000000,11],[1795629600000,11],[1795633200000,11],[1795636800000,11],[1795640400000,11],[1795644000000,11],[1795647600000,10],[1795651200000,10],[1795654800000,10],[1795658400000,10],[1795662000000,10],[1795665600000,10],[1795669200000,10],[1795672800000,11],[1795676400000,11],[1795680000000,11],[1795683600000,11],[1795687200000,12],[1795690800000,13],[1795694400000,12],[1795698000000,13],[1795701600000,16],[1795705200000,18],[1795708800000,17],[1795712400000,17],[1795716000000,17],[1795719600000,17],[1795723200000,17],[1795726800000,17],[1795730400000,17],[1795734000000,17],[1795737600000,18],[1795741200000,20],[1795744800000,20],[1795748400000,20],[1795752000000,20],[1795755600000,20],[1795759200000,20],[1795762800000,20],[1795766400000,19],[1795770000000,20],[1795773600000,19],[1795777200000,19],[1795780800000,19],[1795784400000,19],[1795788000000,19],[1795791600000,19],[1795795200000,19],[1795798800000,19],[1795802400000,18],[1795806000000,18],[1795809600000,18],[1795813200000,18],[1795816800000,19],[1795820400000,20],[1795824000000,20],[1795827600000,21],[1795831200000,22],[1795834800000,22],[1795838400000,22],[1795842000000,22],[1795845600000,22],[1795849200000,22],[1795852800000,22],[1795856400000,22],[1795860000000,22],[1795863600000,22],[1795867200000,21],[1795870800000,22],[1795874400000,21],[1795878000000,21],[1795881600000,21],[1795885200000,21],[1795888800000,21],[1795892400000,21],[1795896000000,21],[1795899600000,21],[1795903200000,21],[1795906800000,21],[1795910400000,21],[1795914000000,21],[1795917600000,21],[1795921200000,21],[1795924800000,21],[1795928400000,21],[1795932000000,20],[1795935600000,20],[1795939200000,20],[1795942800000,20],[1795946400000,20],[1795950000000,21],[1795953600000,20],[1795957200000,19],[1795960800000,19],[1795964400000,19],[1795968000000,19],[1795971600000,18],[1795975200000,17],[1795978800000,17],[1795982400000,17],[1795986000000,17],[1795989600000,17],[1795993200000,16],[1795996800000,16],[1796000400000,16],[1796004000000,16],[1796007600000,16],[1796011200000,15],[1796014800000,16],[1796018400000,16],[1796022000000,16],[1796025600000,16],[1796029200000,16],[1796032800000,16],[1796036400000,16],[1796040000000,16],[1796043600000,16],[1796047200000,16],[1796050800000,16],[1796054400000,16],[1796058000000,18],[1796061600000,18],[1796065200000,19],[1796068800000,20],[1796072400000,21],[1796076000000,20],[1796079600000,20],[1796083200000,19],[1796086800000,21],[1796090400000,21],[1796094000000,21],[1796097600000,20],[1796101200000,20],[1796104800000,20],[1796108400000,20],[1796112000000,20],[1796115600000,20],[1796119200000,20],[1796122800000,20],[1796126400000,20],[1796130000000,21],[1796133600000,21],[1796137200000,21],[1796140800000,22],[1796144400000,22],[1796148000000,22],[1796151600000,21],[1796155200000,21],[1796158800000,22],[1796162400000,21],[1796166000000,22],[1796169600000,22],[1796173200000,22],[1796176800000,23],[1796180400000,22],[1796184000000,22],[1796187600000,22],[1796191200000,22],[1796194800000,22],[1796198400000,22],[1796202000000,22],[1796205600000,22],[1796209200000,22],[1796212800000,22],[1796216400000,22],[1796220000000,22],[1796223600000,22],[1796227200000,22],[1796230800000,22],[1796234400000,21],[1796238000000,21],[1796241600000,21],[1796245200000,21],[1796248800000,21],[1796252400000,21],[1796256000000,21],[1796259600000,21],[1796263200000,21],[1796266800000,22],[1796270400000,21],[1796274000000,21],[1796277600000,21],[1796281200000,21],[1796284800000,21],[1796288400000,21],[1796292000000,21],[1796295600000,21],[1796299200000,21],[1796302800000,21],[1796306400000,21],[1796310000000,22],[1796313600000,22],[1796317200000,22],[1796320800000,22],[1796324400000,21]]}],"aggregated":false,"timezone":"America/Los_Angeles","latest":{"nwac:27":{"timezoneLabel":"PST","latestObservation":1796324400000,"latestDisplay":"12/03 11:00"}},"range":{"min":1795392000000,"max":1796328000000}}';
export const REAL_54_TEXT: string =
  '{"series":[{"kind":"raw","key":"nwac:54","stid":"54","source":"nwac","stationName":"Crystal - Campbell Basin","variable":"snow_depth","label":"Crystal - Campbell Basin (5,940\')","unit":"in","decimals":0,"points":[[1795392000000,8],[1795395600000,8],[1795399200000,8],[1795402800000,8],[1795406400000,8],[1795410000000,8],[1795413600000,8],[1795417200000,9],[1795420800000,9],[1795424400000,9],[1795428000000,9],[1795431600000,9],[1795435200000,9],[1795438800000,9],[1795442400000,9],[1795446000000,9],[1795449600000,9],[1795453200000,9],[1795456800000,9],[1795460400000,8],[1795464000000,8],[1795467600000,8],[1795471200000,8],[1795474800000,8],[1795478400000,8],[1795482000000,8],[1795485600000,9],[1795489200000,8],[1795492800000,8],[1795496400000,9],[1795500000000,9],[1795503600000,9],[1795507200000,9],[1795510800000,9],[1795514400000,10],[1795518000000,11],[1795521600000,11],[1795525200000,12],[1795528800000,11],[1795532400000,12],[1795536000000,11],[1795539600000,12],[1795543200000,11],[1795546800000,11],[1795550400000,11],[1795554000000,11],[1795557600000,11],[1795561200000,11],[1795564800000,12],[1795568400000,12],[1795572000000,12],[1795575600000,12],[1795579200000,12],[1795582800000,12],[1795586400000,12],[1795590000000,12],[1795593600000,12],[1795597200000,12],[1795600800000,12],[1795604400000,12],[1795608000000,12],[1795611600000,12],[1795615200000,12],[1795618800000,12],[1795622400000,12],[1795626000000,13],[1795629600000,12],[1795633200000,12],[1795636800000,12],[1795640400000,12],[1795644000000,11],[1795647600000,11],[1795651200000,11],[1795654800000,11],[1795658400000,11],[1795662000000,11],[1795665600000,11],[1795669200000,11],[1795672800000,11],[1795676400000,11],[1795680000000,12],[1795683600000,13],[1795687200000,14],[1795690800000,15],[1795694400000,16],[1795698000000,17],[1795701600000,18],[1795705200000,19],[1795708800000,18],[1795712400000,18],[1795716000000,18],[1795719600000,18],[1795723200000,18],[1795726800000,18],[1795730400000,17],[1795734000000,18],[1795737600000,20],[1795741200000,20],[1795744800000,20],[1795748400000,21],[1795752000000,20],[1795755600000,20],[1795759200000,20],[1795762800000,20],[1795766400000,20],[1795770000000,20],[1795773600000,20],[1795777200000,20],[1795780800000,20],[1795784400000,20],[1795788000000,20],[1795791600000,19],[1795795200000,19],[1795798800000,19],[1795802400000,19],[1795806000000,19],[1795809600000,19],[1795813200000,19],[1795816800000,19],[1795820400000,20],[1795824000000,20],[1795827600000,21],[1795831200000,21],[1795834800000,22],[1795838400000,22],[1795842000000,22],[1795845600000,22],[1795849200000,22],[1795852800000,22],[1795856400000,22],[1795860000000,22],[1795863600000,22],[1795867200000,22],[1795870800000,22],[1795874400000,22],[1795878000000,21],[1795881600000,21],[1795885200000,21],[1795888800000,21],[1795892400000,21],[1795896000000,21],[1795899600000,21],[1795903200000,21],[1795906800000,21],[1795910400000,21],[1795914000000,21],[1795917600000,21],[1795921200000,21],[1795924800000,21],[1795928400000,20],[1795932000000,21],[1795935600000,20],[1795939200000,20],[1795942800000,20],[1795946400000,20],[1795950000000,21],[1795953600000,20],[1795957200000,20],[1795960800000,19],[1795964400000,19],[1795968000000,19],[1795971600000,19],[1795975200000,19],[1795978800000,18],[1795982400000,18],[1795986000000,18],[1795989600000,18],[1795993200000,18],[1795996800000,17],[1796000400000,17],[1796004000000,17],[1796007600000,16],[1796011200000,17],[1796014800000,16],[1796018400000,17],[1796022000000,17],[1796025600000,17],[1796029200000,17],[1796032800000,16],[1796036400000,17],[1796040000000,17],[1796043600000,17],[1796047200000,17],[1796050800000,18],[1796054400000,19],[1796058000000,20],[1796061600000,21],[1796065200000,21],[1796068800000,22],[1796072400000,22],[1796076000000,21],[1796079600000,21],[1796083200000,21],[1796086800000,22],[1796090400000,23],[1796094000000,23],[1796097600000,23],[1796101200000,23],[1796104800000,23],[1796108400000,23],[1796112000000,23],[1796115600000,23],[1796119200000,23],[1796122800000,23],[1796126400000,23],[1796130000000,23],[1796133600000,23],[1796137200000,23],[1796140800000,24],[1796144400000,24],[1796148000000,24],[1796151600000,24],[1796155200000,23],[1796158800000,24],[1796162400000,24],[1796166000000,25],[1796169600000,25],[1796173200000,25],[1796176800000,24],[1796180400000,25],[1796184000000,24],[1796187600000,25],[1796191200000,25],[1796194800000,24],[1796198400000,24],[1796202000000,24],[1796205600000,24],[1796209200000,24],[1796212800000,24],[1796216400000,24],[1796220000000,24],[1796223600000,24],[1796227200000,24],[1796230800000,24],[1796234400000,24],[1796238000000,24],[1796241600000,24],[1796245200000,24],[1796248800000,23],[1796252400000,24],[1796256000000,24],[1796259600000,23],[1796263200000,23],[1796266800000,23],[1796270400000,23],[1796274000000,23],[1796277600000,23],[1796281200000,23],[1796284800000,23],[1796288400000,23],[1796292000000,23],[1796295600000,23],[1796299200000,23],[1796302800000,23],[1796306400000,24],[1796310000000,24],[1796313600000,24],[1796317200000,24],[1796320800000,25],[1796324400000,24]]}],"aggregated":false,"timezone":"America/Los_Angeles","latest":{"nwac:54":{"timezoneLabel":"PST","latestObservation":1796324400000,"latestDisplay":"12/03 11:00"}},"range":{"min":1795392000000,"max":1796328000000}}';

export const HOUR = 3_600_000;
export const MIN = 60_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

/** The site's ISO form: YYYY-MM-DDTHH:MM:SS.000Z. */
export const isoZ = (ms: number): string => new Date(ms).toISOString();
/** URLSearchParams encoding of an ISO time (only ':' needs escaping in it). */
const enc = (ms: number): string => isoZ(ms).replaceAll(":", "%3A");

/** The §20.18 request for station `id` with window end `toMs` (from = to − 32 h), built by hand. */
export function nwacUrlTo(id: number, toMs: number): string {
  return (
    `https://nwac.us/weather/graph-data?stations=nwac%3A${String(id)}&vars=snow_depth` +
    `&from=${enc(toMs - 32 * HOUR)}&to=${enc(toMs)}&units=default`
  );
}
/** The §20.18 request of a round at slot `slotMs`: to = the slot floored to the hour. */
export const nwacUrlAt = (id: number, slotMs: number): string =>
  nwacUrlTo(id, Math.floor(slotMs / HOUR) * HOUR);

/** {id, from, to} of a URL in the exact §20.18 form, or null. */
export function parseNwacUrl(url: string): { id: number; from: number; to: number } | null {
  const m =
    /^https:\/\/nwac\.us\/weather\/graph-data\?stations=nwac%3A([1-9]\d{0,3})&vars=snow_depth&from=(\d{4}-\d\d-\d\dT\d\d%3A\d\d%3A\d\d\.000Z)&to=(\d{4}-\d\d-\d\dT\d\d%3A\d\d%3A\d\d\.000Z)&units=default$/.exec(
      url,
    );
  if (m === null) return null;
  const dec = (s: string) => Date.parse(s.replaceAll("%3A", ":"));
  return { id: Number(m[1]), from: dec(m[2]!), to: dec(m[3]!) };
}

/** The real sample's series entry (metadata + points) of station 27 or 54. */
export function realSeries(id: 27 | 54): Obj & { points: [number, number][] } {
  const t = id === 27 ? REAL_27_TEXT : REAL_54_TEXT;
  return (JSON.parse(t) as { series: (Obj & { points: [number, number][] })[] }).series[0]!;
}
/** The real points of station 27 or 54 as a map ms → inches. */
export function realPoints(id: 27 | 54): Map<number, number> {
  return new Map(realSeries(id).points);
}

/** A point value: an integer (inches), null, or a raw JSON token written as is (e.g. "21.5"). */
export type Tok = number | null | { raw: string };
export interface BodyOpts {
  /** the station (default 27); sets key nwac:<id>, stid "<id>", latest */
  id?: number;
  /** override series fields (key, stid, unit, kind, decimals, variable, …); `undefined` value removes the field */
  series?: Obj;
  /** the points: [ms or raw token, value]; default the real points of station 27 (or 54 when id = 54) */
  points?: [number | { raw: string }, Tok][];
  /** extra series entries appended after the first (raw objects) */
  extra?: Obj[];
}
const tok = (v: number | null | { raw: string }): string =>
  v === null ? "null" : typeof v === "number" ? String(v) : v.raw;

/**
 * A one-station body in the real shape and byte style (compact JSON, the real key order). With no options it is
 * byte-identical to REAL_27_TEXT (checked by the tests).
 */
export function nwacBody(o: BodyOpts = {}): string {
  const id = o.id ?? 27;
  const base = realSeries(id === 54 ? 54 : 27);
  const meta: Obj = {};
  for (const [k, v] of Object.entries(base)) if (k !== "points") meta[k] = v;
  if (id !== 27 && id !== 54) {
    meta["key"] = `nwac:${String(id)}`;
    meta["stid"] = String(id);
  }
  for (const [k, v] of Object.entries(o.series ?? {}))
    if (v === undefined) Reflect.deleteProperty(meta, k);
    else meta[k] = v;
  const pts = o.points ?? base.points;
  const ptsText = `[${pts.map(([t, v]) => `[${tok(t)},${tok(v)}]`).join(",")}]`;
  const metaText = JSON.stringify(meta);
  const seriesText = `${metaText.slice(0, -1)},"points":${ptsText}}`;
  const extra = (o.extra ?? []).map((x) => `,${JSON.stringify(x)}`).join("");
  const key = `nwac:${String(id)}`;
  const last = typeof pts.at(-1)?.[0] === "number" ? (pts.at(-1)![0] as number) : 1796324400000;
  const tail =
    `"aggregated":false,"timezone":"America/Los_Angeles",` +
    `"latest":${JSON.stringify({ [key]: { timezoneLabel: "PST", latestObservation: last, latestDisplay: "12/03 11:00" } })},` +
    `"range":{"min":1795392000000,"max":1796328000000}`;
  return `{"series":[${seriesText}${extra}],${tail}}`;
}

/** Whole-hour points [t, inches(t)] for from ≤ t ≤ to; `undefined` from `inches` leaves the hour out. */
export function hourly(
  from: number,
  to: number,
  inches: (t: number) => number | null | undefined,
): [number, Tok][] {
  const out: [number, Tok][] = [];
  for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) {
    const v = inches(t);
    if (v !== undefined) out.push([t, v]);
  }
  return out;
}

/** A body for the window of a §20.18 URL, values from `inches` (default: the real station 27/54 points). */
export function bodyForUrl(url: string, inches?: (t: number) => number | null | undefined): string {
  const u = parseNwacUrl(url);
  if (u === null) throw new Error(`not a §20.18 URL: ${url}`);
  const real = u.id === 54 ? realPoints(54) : realPoints(27);
  const f = inches ?? ((t: number) => real.get(t));
  return nwacBody({ id: u.id, points: hourly(u.from, u.to, f) });
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": "application/json" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

/** mm from whole inches per §20.18: floor(inches × 254 / 10) (computed independently, integers only). */
export function inchesToMm(inches: number): number {
  const tenths = inches * 254; // tenths of a mm
  return Math.floor(tenths / 10);
}

// ------------------------------------------------------------------------------------------------ entries

export const NWAC_ID = 60; // manual entry, station 27
export const NWAC_AUTO_ID = 560; // its automatic twin
export const CONSENT = {
  date: "2026-12-10",
  ref: "email from NWAC 2026-12-10, saved in owner mail",
};
/** ASSUMED endpoint form (the §20.18 URL with the station filled in; FROM_ISO / TO_ISO replaced per round). */
export const nwacEndpoint = (id = 27): string =>
  `https://nwac.us/weather/graph-data?stations=nwac%3A${String(id)}&vars=snow_depth&from=FROM_ISO&to=TO_ISO&units=default`;
// The auto (settlement) engine id is not in §20.18 (it names only the fast-station parser id depth-nwac@1); by
// §20.14.12 R1 settlement engines carry loader names and depth-*@1 stay display-only. nwac-snow-depth@1 is the
// dev's name, matched after the fact (interface only).
export const NWAC_PARSER = { engine: "nwac-snow-depth@1", extract: { field: "snow_depth" } };

/**
 * A manual nwac DEPTH_GAIN entry modelled on the SWOB fixture entry 46: Crystal Mountain (WA) on NWAC station 27
 * "Crystal - Green Valley" (6,230 ft = 1899 m). Resort point and station coordinates are illustrative
 * (0.72 km apart by the §3.9 haversine); base 1341 m, top 2134 m. No data_tz (not allowed for nwac); times are
 * UTC ms and `tz` gives the anchors (08:00 PST = 16:00Z in winter). With `consent` unless `consent: null`.
 * Name starts with "NWAC " and url is on nwac.us (§20.18 "Attribution"). No resort-control flag (§20.18
 * "Resort control": NWAC is independent, no flag needed).
 */
export function nwacEntry(o: { id?: number; consent?: Obj | null; status?: string } = {}): Obj {
  const e: Obj = {
    id: o.id ?? NWAC_ID,
    key: `nwac-example-crystal-${String(o.id ?? NWAC_ID)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: "Crystal Mountain",
    region: "Testland",
    name: "NWAC Crystal - Green Valley",
    publisher: "Northwest Avalanche Center (nwac.us)",
    url: "https://nwac.us/weather/stations/crystal-green-valley",
    named_by_resort: false,
    notes: "NWAC telemetry on ski-area land; not run by the resort (§20.18).",
    resort_lat: 46.9353,
    resort_lon: -121.4745,
    resort_base_m: 1341,
    resort_top_m: 2134,
    station: {
      name: "Crystal - Green Valley",
      network: "nwac",
      station_id: "27",
      nwac_id: 27,
      lat: 46.93,
      lon: -121.48,
      elevation_m: 1899,
      distance_km: 0.72,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "America/Los_Angeles",
    day: { tz: "America/Los_Angeles", ends_at: "08:00", label: "end" },
    units: "in",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 6000,
    allowed_hosts: ["nwac.us"],
    endpoint: nwacEndpoint(27),
  };
  if (o.consent !== null) e["consent"] = structuredClone(o.consent ?? CONSENT);
  return e;
}

/** The automatic twin (§20.14.1): new id, settlement auto, parser block, publish_lag_min. */
export function nwacAutoEntry(o: { id?: number; consent?: Obj | null } = {}): Obj {
  const e = nwacEntry({ id: o.id ?? NWAC_AUTO_ID, consent: o.consent });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(NWAC_PARSER);
  e["publish_lag_min"] = 180;
  return e;
}

/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given nwac entries (default: 60 and 560). */
export function nwacDoc(entries: Obj[] = [nwacEntry(), nwacAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}

// ------------------------------------------------------------------------------------------------ interfaces

type Fn = (...a: never[]) => unknown;
function pick(mods: Obj[], exact: string, re: RegExp, not?: RegExp): Fn {
  for (const m of mods) if (typeof m[exact] === "function") return m[exact] as Fn;
  for (const m of mods)
    for (const [k, v] of Object.entries(m))
      if (typeof v === "function" && re.test(k) && !(not?.test(k) ?? false)) return v as Fn;
  throw new Error(`no export ${exact} (or matching ${String(re)}) in the depth modules`);
}
export interface NwacParse {
  readings: { at_ms: number; mm: number }[];
  through_ms: number | null;
  stamps: number[];
}
/** The nwac reader: (text, nwacId) → DepthParse; throws on refusal. */
export async function nwacReader(): Promise<(text: string, id?: number) => NwacParse> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = pick([m], "nwacDepth", /nwac/i, /url|request/i) as unknown as (
    t: string,
    e: Obj,
  ) => NwacParse;
  return (text, id = 27) => f(text, { nwacId: String(id) });
}
/** The URL builder: (nwacId, slotMs) → URL. */
export async function nwacUrlBuilder(): Promise<(id: number, slotMs: number) => string> {
  const a = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const b = (await import("../../src/depth-snapshots.ts")) as unknown as Obj;
  const f = pick([a, b], "nwacUrl", /nwac.*url/i) as unknown as (i: number, s: number) => string;
  return (id, slotMs) => f(id, slotMs);
}
