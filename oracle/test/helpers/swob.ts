// MSC SWOB-ML test inputs (docs/oracle.md §20.11). The real files in test/fixtures/depth/swob-cwis are the
// hourly SWOB-ML files of CWIS "CHARLEVOIX (MRC)" for 2026-12-02 03:00Z … 10:00Z, fetched once on 2026-12-02 at
// about 10:23Z from https://dd.weather.gc.ca/today/observations/swob-ml/20261202/CWIS/ with the oracle UA
// (dd.weather.gc.ca answers 404 for robots.txt). Observed in every file:
//   identification: <element name="date_tm" uom="datetime" value="2026-12-02THH:00:00.000Z"/>,
//     tc_id "WIS" (3 letters, no leading C), msc_id "7041312", clim_id "7041312", wmo_synop_id "71319",
//     stn_nam "CHARLEVOIX (MRC)", stn_elev 722.453 m; no stn_id element;
//   value: <element name="avg_snw_dpth_pst5mts" uom="cm" value="15"><qualifier name="qa_summary"
//     uom="unitless" value="100"/></element>  (15 cm in all eight hours; qa_summary 100 = the MSC "good" value).
// `swobXml` re-stamps the real 08:00Z file (date_tm, samplingTime, resultTime, the id hrefs) and sets the depth
// element, so synthetic files keep the real shape.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES } from "./paths.ts";

export const SWOB_DIR = join(FIXTURES, "depth", "swob-cwis");
export const SWOB_HOST = "dd.weather.gc.ca";
/** The `expect` argument of swobDepth for CWIS (ASSUMED shape, as snotelHourlyCsv/jmaAmedasPoint take {stationId}). */
export const CWIS = { stationId: "CWIS", mscId: "7041312" } as const;

const HOUR = 3_600_000;
const pad = (n: number): string => String(n).padStart(2, "0");

/** The real file name of hour `h` (UTC) of 2026-12-02. */
export const realName = (h: number): string => `2026-12-02-${pad(h)}00-CWIS-AUTO-swob.xml`;
/** The real file of hour `h` (3..10, UTC) of 2026-12-02. */
export const realSwob = (h: number): string => readFileSync(join(SWOB_DIR, realName(h)), "utf8");

const DEPTH_EL =
  `<element name="avg_snw_dpth_pst5mts" uom="cm" value="15">` +
  `<qualifier name="qa_summary" uom="unitless" value="100"/></element>`;
const MSC_EL = `<element name="msc_id" uom="unitless" value="7041312"/>`;
const TC_EL = `<element name="tc_id" uom="unitless" value="WIS"/>`;

export interface SwobOpts {
  /** the depth `value` attribute (default "15") */
  value?: string;
  /** the depth `uom` attribute (default "cm"); null drops the attribute */
  uom?: string | null;
  /** the depth element's qa_summary value (default "100"); null drops the qualifier */
  qa?: string | null;
  /** replaces the whole depth element ("" removes it) */
  depthElement?: string;
  /** msc_id value (default 7041312); null removes the element */
  mscId?: string | null;
  /** tc_id value (default WIS); null removes the element */
  tcId?: string | null;
}

/** A real-shaped SWOB-ML file for the UTC hour starting at `atMs` (date_tm = atMs). */
export function swobXml(atMs: number, o: SwobOpts = {}): string {
  let x = realSwob(8);
  const iso = new Date(atMs).toISOString(); // YYYY-MM-DDTHH:MM:SS.000Z
  const result = new Date(atMs + 81_801).toISOString();
  const compact = iso.slice(0, 16).replace(/[-:T]/g, ""); // YYYYMMDDHHMM
  x = x.replaceAll("2026-12-02T08:00:00.000Z", iso);
  x = x.replaceAll("2026-12-02T08:01:21.801Z", result);
  x = x.replaceAll("/202612020800/", `/${compact}/`);
  if (!x.includes(DEPTH_EL) || !x.includes(MSC_EL) || !x.includes(TC_EL))
    throw new Error("swob template changed");
  let el: string;
  if (o.depthElement !== undefined) el = o.depthElement;
  else {
    const uom = o.uom === undefined ? ` uom="cm"` : o.uom === null ? "" : ` uom="${o.uom}"`;
    const qa =
      o.qa === null ? "" : `<qualifier name="qa_summary" uom="unitless" value="${o.qa ?? "100"}"/>`;
    el = `<element name="avg_snw_dpth_pst5mts"${uom} value="${o.value ?? "15"}">${qa}</element>`;
  }
  x = x.replace(DEPTH_EL, el);
  if (o.mscId !== undefined)
    x = x.replace(
      MSC_EL,
      o.mscId === null ? "" : `<element name="msc_id" uom="unitless" value="${o.mscId}"/>`,
    );
  if (o.tcId !== undefined)
    x = x.replace(
      TC_EL,
      o.tcId === null ? "" : `<element name="tc_id" uom="unitless" value="${o.tcId}"/>`,
    );
  return x;
}

/** The spec URL of one station-hour (§20.11): …/swob-ml/<YYYYMMDD>/<ICAO>/<YYYY-MM-DD>-<HH>00-<ICAO>-AUTO-swob.xml. */
export function swobUrl(hourMs: number, icao = "CWIS"): string {
  const d = new Date(hourMs);
  const y = String(d.getUTCFullYear());
  const mo = pad(d.getUTCMonth() + 1);
  const da = pad(d.getUTCDate());
  return `https://${SWOB_HOST}/today/observations/swob-ml/${y}${mo}${da}/${icao}/${y}-${mo}-${da}-${pad(d.getUTCHours())}00-${icao}-AUTO-swob.xml`;
}

/** The start (ms) of the UTC hour a SWOB URL names, or null. */
export function hourOfUrl(url: string): number | null {
  const m = /\/(\d{4})-(\d{2})-(\d{2})-(\d{2})00-[A-Z0-9]{4}-AUTO-swob\.xml$/.exec(url);
  if (m === null) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]));
}

/** The six URLs of a round at `nowMs`: the current UTC hour back to −5 h (§20.11). */
export function roundUrls(nowMs: number, icao = "CWIS"): string[] {
  const h0 = Math.floor(nowMs / HOUR) * HOUR;
  return [0, 1, 2, 3, 4, 5].map((k) => swobUrl(h0 - k * HOUR, icao));
}
