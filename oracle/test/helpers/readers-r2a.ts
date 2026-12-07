// Shared inputs for the R2a reader tests (docs/oracle.md §3.1 D21, §3.3, §3.7, §4.1, §11.2): automatic
// D21 source entries for the four national networks, and builders for synthetic responses in each
// provider's real layout (taken from the recorded fixtures under test/fixtures/sources/). The entries are
// automatic copies of the manual sources.yaml entries; the real sources.yaml is never read here.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import type { SourceEntry } from "../../src/sources.ts";
import { rawResponse } from "./readers.ts";

const dir = (name: string): string =>
  fileURLToPath(new URL(`../fixtures/sources/${name}/`, import.meta.url));
export const GS_FIXTURES = dir("geosphere");
export const MF_FIXTURES = dir("meteofrance");
export const JMA_FIXTURES = dir("jma");
export const ACIS_FIXTURES = dir("acis");

type Over = Partial<SourceEntry>;

// ------------------------------------------------------------------ GeoSphere (geosphere-klima@1)

export const GS_URL =
  "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag&station_ids=66&start=2026-11-01&end=2026-11-30&output_format=csv";

/** sources.yaml id 208 (Obergurgl 66), as an automatic entry. */
export function obergurglEntry(over: Over = {}): SourceEntry {
  return {
    id: 208,
    key: "geosphere-66",
    status: "enabled",
    settlement: "auto",
    kind: "station",
    resort: "Obergurgl-Hochgurgl",
    region: "Alps",
    name: "GeoSphere Austria manual station Obergurgl (66), daily new snow shneu_manu",
    publisher: "GeoSphere Austria",
    url: GS_URL,
    named_by_resort: false,
    resort_lat: 46.8712,
    resort_lon: 11.0282,
    resort_base_m: 1930,
    resort_top_m: 3080,
    station: {
      name: "GeoSphere Obergurgl 66",
      network: "geosphere",
      station_id: "66",
      lat: 46.86694,
      lon: 11.02444,
      elevation_m: 1941,
      distance_km: 0.55,
    },
    history: true,
    metric: "HN_SUM",
    tz: "Europe/Vienna",
    day: { tz: "UTC", ends_at: "06:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: ["-1", "-1.0"], trace: [], missing: [""], not_final: [] },
    max_daily_mm: 1500,
    allowed_hosts: ["dataset.api.hub.geosphere.at"],
    endpoint: GS_URL,
    fetch_at: ["07:30Z"],
    parser: { engine: "geosphere-klima@1", extract: { field: "shneu_manu" } },
    ...over,
  };
}

export const GS_HEADER = "time,station,shneu_manu,shneu_manu_flag,substation";
export const GS_HEADER_NOFLAG = "time,station,shneu_manu,substation";

/** One klima-v2-1d row as recorded: `YYYY-MM-DDT00:00+00:00,66,<v>,<flag>,17301`. */
export function gsRow(date: string, v: string, flag = "20", station = "66"): string {
  return `${date}T00:00+00:00,${station},${v},${flag},17301`;
}

/** header + rows, LF line ends (as GeoSphere serves it), final LF. */
export function gsCsv(rows: string[], opts: { eol?: string; header?: string } = {}): string {
  const eol = opts.eol ?? "\n";
  return [opts.header ?? GS_HEADER, ...rows].map((l) => l + eol).join("");
}

export const GS_HEADERS = { "content-type": "text/csv; charset=utf-8" };

export function gsResponse(
  body: string | Uint8Array,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  return rawResponse(body, { url: GS_URL, headers: GS_HEADERS, ...over });
}

// ------------------------------------------------------------------ Météo-France (meteofrance-quot@1)

const MF_BASE = "https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/";
export const MF_URL_73 = `${MF_BASE}Q_73_latest-2025-2026_autres-parametres.csv.gz`;
export const MF_URL_74 = `${MF_BASE}Q_74_latest-2025-2026_autres-parametres.csv.gz`;

function mfEntry(over: Over): SourceEntry {
  return {
    id: 213,
    key: "meteofrance-tignes",
    status: "enabled",
    settlement: "auto",
    kind: "station",
    resort: "Tignes",
    region: "Alps",
    name: "Meteo-France station Tignes (73296400), fresh snow HNEIGEF",
    publisher: "Meteo-France",
    url: MF_URL_73,
    named_by_resort: false,
    resort_lat: 45.4697,
    resort_lon: 6.9076,
    resort_base_m: 1550,
    resort_top_m: 3456,
    station: {
      name: "Meteo-France Tignes",
      network: "meteofrance",
      station_id: "73296400",
      lat: 45.468333,
      lon: 6.908333,
      elevation_m: 2080,
      distance_km: 0.16,
    },
    history: true,
    publish_lag_min: 1500,
    metric: "HN_SUM",
    tz: "Europe/Paris",
    day: { tz: "UTC", ends_at: "06:00", label: "start" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    max_daily_mm: 1500,
    allowed_hosts: ["meteofrance.s3.sbg.io.cloud.ovh.net"],
    endpoint: MF_URL_73,
    fetch_at: ["07:30Z"],
    parser: {
      engine: "meteofrance-quot@1",
      extract: { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] },
    },
    ...over,
  };
}

/** sources.yaml id 213 (Tignes 73296400), automatic. */
export const tignesEntry = (over: Over = {}): SourceEntry => mfEntry(over);

/** sources.yaml id 211 (Chamonix-Obs 74056400), automatic. */
export function chamonixEntry(over: Over = {}): SourceEntry {
  return mfEntry({
    id: 211,
    key: "meteofrance-chamonix-obs",
    resort: "Chamonix",
    name: "Meteo-France station Chamonix-Obs (74056400), fresh snow HNEIGEF",
    url: MF_URL_74,
    endpoint: MF_URL_74,
    resort_lat: 45.9231,
    resort_lon: 6.87,
    resort_base_m: 1035,
    resort_top_m: 3842,
    station: {
      name: "Meteo-France Chamonix-Obs",
      network: "meteofrance",
      station_id: "74056400",
      lat: 45.923333,
      lon: 6.867333,
      elevation_m: 1043,
      distance_km: 0.21,
    },
    ...over,
  });
}

/** sources.yaml id 212 (Val d'Isère Joseray 73304404), automatic; same department file as Tignes. */
export function valDisereEntry(over: Over = {}): SourceEntry {
  return mfEntry({
    id: 212,
    key: "meteofrance-val-d-isere-joseray",
    resort: "Val d'Isère",
    name: "Meteo-France station Val d'Isere Joseray (73304404), fresh snow HNEIGEF",
    resort_lat: 45.4496,
    resort_lon: 6.9787,
    resort_base_m: 1785,
    resort_top_m: 3456,
    station: {
      name: "Meteo-France Val d'Isere Joseray",
      network: "meteofrance",
      station_id: "73304404",
      lat: 45.445,
      lon: 6.978167,
      elevation_m: 1854,
      distance_km: 0.51,
    },
    ...over,
  });
}

/** The 88 column names of Q_*_autres-parametres.csv (as recorded on 2026-11-30). */
export const MF_HEADER =
  "NUM_POSTE;NOM_USUEL;LAT;LON;ALTI;AAAAMMJJ;DHUMEC;QDHUMEC;PMERM;QPMERM;PMERMIN;QPMERMIN;INST;QINST;GLOT;QGLOT;DIFT;QDIFT;DIRT;QDIRT;INFRART;QINFRART;UV;QUV;UV_INDICEX;QUV_INDICEX;SIGMA;QSIGMA;UN;QUN;HUN;QHUN;UX;QUX;HUX;QHUX;UM;QUM;DHUMI40;QDHUMI40;DHUMI80;QDHUMI80;TSVM;QTSVM;ETPMON;QETPMON;ETPGRILLE;QETPGRILLE;ECOULEMENTM;QECOULEMENTM;HNEIGEF;QHNEIGEF;NEIGETOTX;QNEIGETOTX;NEIGETOT06;QNEIGETOT06;NEIG;QNEIG;BROU;QBROU;ORAG;QORAG;GRESIL;QGRESIL;GRELE;QGRELE;ROSEE;QROSEE;VERGLAS;QVERGLAS;SOLNEIGE;QSOLNEIGE;GELEE;QGELEE;FUMEE;QFUMEE;BRUME;QBRUME;ECLAIR;QECLAIR;NB300;QNB300;BA300;QBA300;TMERMIN;QTMERMIN;TMERMAX;QTMERMAX";
export const MF_COL_HNEIGEF = 50;
export const MF_COL_QHNEIGEF = 51;

/** One station row with 88 cells; `yyyymmdd` is AAAAMMJJ. Other cells as in the recorded files. */
export function mfRow(
  yyyymmdd: string,
  hneigef: string,
  q = "1",
  station = "73296400",
  name = "Tignes",
): string {
  const c: string[] = new Array<string>(88).fill("");
  c[0] = station;
  c[1] = name;
  c[2] = "45.468333";
  c[3] = "6.908333";
  c[4] = "2080";
  c[5] = yyyymmdd;
  c[MF_COL_HNEIGEF] = hneigef;
  c[MF_COL_QHNEIGEF] = q;
  c[52] = "93";
  c[53] = "9";
  return c.join(";");
}

export function mfCsv(rows: string[], opts: { eol?: string; header?: string } = {}): string {
  const eol = opts.eol ?? "\n";
  return [opts.header ?? MF_HEADER, ...rows].map((l) => l + eol).join("");
}

/** gzip of the CSV bytes (Latin-1, byte-wise), as Météo-France serves the file. */
export function gz(text: string | Uint8Array): Uint8Array {
  const bytes = typeof text === "string" ? Buffer.from(text, "latin1") : text;
  return new Uint8Array(gzipSync(bytes));
}

export const MF_HEADERS = { "content-type": "application/gzip" };

export function mfResponse(
  body: Uint8Array,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  return rawResponse(body, { url: MF_URL_73, headers: MF_HEADERS, ...over });
}

// ------------------------------------------------------------------ JMA (jma-etrn@1)

const JMA_BASE = "https://www.data.jma.go.jp/stats/etrn/view/";
export const JMA_URL_NOZAWA = `${JMA_BASE}daily_a1.php?prec_no=48&block_no=0393&year=2026&month=11&day=&view=`;
export const JMA_URL_YUZAWA = `${JMA_BASE}daily_a1.php?prec_no=54&block_no=0544&year=2026&month=11&day=&view=`;
export const JMA_URL_NAGANO = `${JMA_BASE}daily_s1.php?prec_no=48&block_no=47610&year=2026&month=1&day=&view=`;

function jmaEntry(over: Over): SourceEntry {
  return {
    id: 304,
    key: "jma-nozawa-onsen",
    status: "enabled",
    settlement: "auto",
    kind: "station",
    resort: "Nozawa Onsen",
    region: "Japan",
    name: "JMA Nozawa Onsen AMeDAS daily snowfall depth total (降雪の深さの合計)",
    publisher: "Japan Meteorological Agency",
    url: JMA_URL_NOZAWA,
    named_by_resort: false,
    resort_lat: 36.9172,
    resort_lon: 138.464,
    resort_base_m: 565,
    resort_top_m: 1650,
    station: {
      name: "JMA Nozawa Onsen",
      network: "jma",
      station_id: "48031",
      lat: 36.911667,
      lon: 138.441667,
      elevation_m: 576,
      distance_km: 2.08,
    },
    history: true,
    publish_lag_min: 360,
    metric: "HN_SUM",
    tz: "Asia/Tokyo",
    day: { tz: "Asia/Tokyo", ends_at: "00:00", label: "start" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: ["--"], trace: [], missing: ["///"], not_final: ["]"] },
    max_daily_mm: 1500,
    allowed_hosts: ["www.data.jma.go.jp"],
    endpoint: JMA_URL_NOZAWA,
    fetch_at: ["00:30Z", "06:30Z"],
    parser: { engine: "jma-etrn@1", extract: { field: "降雪の深さの合計" } },
    ...over,
  };
}

/** sources.yaml id 304 (Nozawa Onsen, prec 48, block 0393), automatic. */
export const nozawaEntry = (over: Over = {}): SourceEntry => jmaEntry(over);

/** sources.yaml id 305 (Yuzawa, prec 54, block 0544), automatic. */
export function yuzawaEntry(over: Over = {}): SourceEntry {
  return jmaEntry({
    id: 305,
    key: "jma-yuzawa",
    resort: "Gala Yuzawa",
    name: "JMA Yuzawa AMeDAS daily snowfall depth total (降雪の深さの合計)",
    url: JMA_URL_YUZAWA,
    endpoint: JMA_URL_YUZAWA,
    resort_lat: 36.9503,
    resort_lon: 138.7996,
    resort_base_m: 340,
    resort_top_m: 1181,
    station: {
      name: "JMA Yuzawa",
      network: "jma",
      station_id: "54841",
      lat: 36.941667,
      lon: 138.81,
      elevation_m: 340,
      distance_km: 1.33,
    },
    ...over,
  });
}

/** A test-only s1 (staffed observatory) entry: Nagano (prec 48, block 47610). Not in sources.yaml. */
export function naganoS1Entry(over: Over = {}): SourceEntry {
  return jmaEntry({
    id: 399,
    key: "jma-nagano-s1-test",
    resort: "Nagano (test)",
    name: "JMA Nagano daily snowfall total (test entry)",
    url: JMA_URL_NAGANO,
    endpoint: JMA_URL_NAGANO,
    station: {
      name: "JMA Nagano",
      network: "jma",
      station_id: "47610",
      lat: 36.661667,
      lon: 138.193333,
      elevation_m: 418,
      distance_km: 0,
    },
    ...over,
  });
}

const templates = new Map<string, string>();
const jmaTemplate = (file: string): string => {
  let t = templates.get(file);
  if (t === undefined) {
    t = readFileSync(join(JMA_FIXTURES, file), "utf8");
    templates.set(file, t);
  }
  return t;
};
const A1_TEMPLATE = (): string => jmaTemplate("daily_a1_48_0393_2026_11.html");
const S1_TEMPLATE = (): string => jmaTemplate("daily_s1_48_47610_2026_01.html");
export const JMA_ROW_START = '<tr class="mtx" style="text-align:right;">';

/** The exact table head of a recorded page: from `<table id=…tablefix1` to the first data row. */
export function tableHeadOf(html: string): string {
  const start = html.search(/<table id=["']tablefix1["']/);
  const end = html.indexOf(JMA_ROW_START, start);
  if (start < 0 || end < 0) throw new Error("not an etrn daily page");
  return html.slice(start, end);
}

export const daysInMonth = (y: number, m: number): number =>
  new Date(Date.UTC(y, m, 0)).getUTCDate();

export interface JmaPageOpts {
  layout?: "a1" | "s1";
  prec?: string;
  block?: string;
  /** The station name in the title (default: the template's). */
  name?: string;
  /** Day cells: "link" (as for days with data) or "plain" (as for days not yet observed). */
  dayCell?: "link" | "plain";
}

/** One data row in the recorded layout; `snow` is the raw snowfall-total cell text. */
export function jmaRow(
  y: number,
  m: number,
  d: number,
  snow: string,
  opts: JmaPageOpts = {},
): string {
  const layout = opts.layout ?? "a1";
  const prec = opts.prec ?? "48";
  const block = opts.block ?? (layout === "a1" ? "0393" : "47610");
  const mm = String(m).padStart(2, "0");
  const dayCell =
    opts.dayCell === "plain"
      ? `<td style="white-space:nowrap">${d}</td>`
      : `<td style="white-space:nowrap"><div class="a_print"><a href="hourly_${layout}.php?prec_no=${prec}&block_no=${block}&year=${y}&month=${mm}&day=${d}&view=p1">${d}</a></div></td>`;
  if (layout === "a1")
    return `${JMA_ROW_START}${dayCell}${"<td class=data_0_0>0.0</td>".repeat(15)}<td class=data_0_0>${snow}</td><td class=data_0_0>0</td></tr>`;
  return `${JMA_ROW_START}${dayCell}${'<td class="data_0_0">0.0</td>'.repeat(16)}<td class="data_0_0">${snow}</td><td class="data_0_0">--</td><td class="data_0_0" style="text-align:left">晴</td><td class="data_0_0" style="text-align:left">晴</td></tr>`;
}

/**
 * A daily page for year `y`, month `m` in the recorded layout: the template page with the title set to
 * `y`/`m` and the data rows replaced. `cells[i]` is day i+1's snowfall cell; missing entries are "0".
 */
export function jmaPage(y: number, m: number, cells: string[], opts: JmaPageOpts = {}): string {
  const layout = opts.layout ?? "a1";
  let html = layout === "a1" ? A1_TEMPLATE() : S1_TEMPLATE();
  const tPrec = "48";
  const tBlock = layout === "a1" ? "0393" : "47610";
  const prec = opts.prec ?? tPrec;
  const block = opts.block ?? tBlock;
  html = html.replaceAll(
    `prec_no=${tPrec}&block_no=${tBlock}`,
    `prec_no=${prec}&block_no=${block}`,
  );
  html = html.replace(
    /(<h3[^>]*>)([^<]*?)\u3000\d{4}年\d{1,2}月（日ごとの値）\u3000主な要素(<\/h3>)/,
    (_all, open: string, name: string, close: string) =>
      `${open}${opts.name ?? name}\u3000${y}年${m}月（日ごとの値）\u3000主な要素${close}`,
  );
  const head = tableHeadOf(html);
  const headAt = html.indexOf(head);
  const rowsStart = headAt + head.length;
  const rowsEnd = html.indexOf("</table>", rowsStart);
  const n = daysInMonth(y, m);
  const rows: string[] = [];
  for (let d = 1; d <= n; d++)
    rows.push(jmaRow(y, m, d, cells[d - 1] ?? "0", { ...opts, layout, prec, block }) + "\n");
  return html.slice(0, rowsStart) + rows.join("") + html.slice(rowsEnd);
}

export const JMA_HEADERS = { "content-type": "text/html; charset=UTF-8" };

/**
 * The request URL for one month, exactly as recorded in the fixtures (R2a review: `month` without a
 * leading zero, `day=&view=`).
 */
export function jmaUrl(
  y: number,
  m: number,
  opts: { layout?: "a1" | "s1"; prec?: string; block?: string } = {},
): string {
  const layout = opts.layout ?? "a1";
  const prec = opts.prec ?? "48";
  const block = opts.block ?? (layout === "a1" ? "0393" : "47610");
  return `${JMA_BASE}daily_${layout}.php?prec_no=${prec}&block_no=${block}&year=${y}&month=${m}&day=&view=`;
}

/**
 * The URL a signer would have requested for this page (R2a review: the title month must equal the requested
 * month): derived from the page's own title, first station anchor and layout; JMA_URL_NOZAWA when the page
 * has no such title.
 */
export function jmaUrlOf(html: string): string {
  const t = /<h3[^>]*>[^<]*?\u3000(\d{4})年(\d{1,2})月（日ごとの値）/.exec(html);
  const a = /prec_no=(\d+)&(?:amp;)?block_no=(\d+)/.exec(html);
  if (t === null || a === null) return JMA_URL_NOZAWA;
  const layout = html.includes("<table id='tablefix1'") ? "s1" : "a1";
  return jmaUrl(Number(t[1]), Number(t[2]), { layout, prec: a[1]!, block: a[2]! });
}

export function jmaResponse(
  html: string | Uint8Array,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  const body = typeof html === "string" ? new Uint8Array(Buffer.from(html, "utf8")) : html;
  const text = typeof html === "string" ? html : Buffer.from(html).toString("utf8");
  return rawResponse(body, { url: jmaUrlOf(text), headers: JMA_HEADERS, ...over });
}

// ------------------------------------------------------------------ NOAA ACIS (acis-stndata@1)

export const ACIS_URL_BRIGHTON =
  "https://data.rcc-acis.org/StnData?sid=427846&elems=snow&sdate=2026-11-01&edate=2026-11-30&output=json";
export const ACIS_URL_ALYESKA =
  "https://data.rcc-acis.org/StnData?sid=500243&elems=snow&sdate=2026-11-01&edate=2026-11-30&output=json";

/**
 * sources.yaml id 102 (Brighton 427846), automatic; observation hour 10 as recorded (yaml says 08:00), in
 * local standard time, so the measuring day is in the fixed zone Etc/GMT+7 (MST) (R2a review).
 */
export function brightonEntry(over: Over = {}): SourceEntry {
  return {
    id: 102,
    key: "noaa-brighton",
    status: "enabled",
    settlement: "auto",
    kind: "station",
    resort: "Brighton",
    region: "Rockies",
    name: "NOAA COOP Silver Lake Brighton (427846) via ACIS, daily snowfall",
    publisher: "NOAA National Weather Service Cooperative Observer Program (via ACIS)",
    url: ACIS_URL_BRIGHTON,
    named_by_resort: false,
    resort_lat: 40.598,
    resort_lon: -111.5837,
    resort_base_m: 2669,
    resort_top_m: 3200,
    station: {
      name: "NOAA COOP Silver Lake Brighton 427846",
      network: "noaa-acis",
      station_id: "427846",
      lat: 40.6012,
      lon: -111.58393,
      elevation_m: 2664,
      distance_km: 0.36,
    },
    history: true,
    publish_lag_min: 600,
    metric: "HN_SUM",
    tz: "America/Denver",
    day: { tz: "Etc/GMT+7", ends_at: "10:00", label: "end" },
    units: "in",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: ["T"], missing: ["M"], not_final: [] },
    max_daily_mm: 1500,
    allowed_hosts: ["data.rcc-acis.org"],
    endpoint: ACIS_URL_BRIGHTON,
    fetch_at: ["18:30Z"],
    parser: { engine: "acis-stndata@1", extract: { field: "snow" } },
    ...over,
  };
}

/** sources.yaml id 116 (Alyeska 500243), automatic; observation hour 6 (AKST, Etc/GMT+9) as recorded. */
export function alyeskaEntry(over: Over = {}): SourceEntry {
  return brightonEntry({
    id: 116,
    key: "noaa-alyeska",
    resort: "Alyeska",
    region: "Alaska",
    name: "NOAA COOP Alyeska (500243) via ACIS, daily snowfall",
    url: ACIS_URL_ALYESKA,
    endpoint: ACIS_URL_ALYESKA,
    resort_lat: 60.9703,
    resort_lon: -149.0987,
    resort_base_m: 76,
    resort_top_m: 838,
    station: {
      name: "NOAA COOP Alyeska 500243",
      network: "noaa-acis",
      station_id: "500243",
      lat: 60.9583,
      lon: -149.11079,
      elevation_m: 83,
      distance_km: 1.49,
    },
    tz: "America/Anchorage",
    day: { tz: "Etc/GMT+9", ends_at: "06:00", label: "end" },
    max_daily_mm: 2000,
    ...over,
  });
}

export const BRIGHTON_SIDS = ["427846 2", "USC00427846 6", "PKCU1 7"];
export const ALYESKA_SIDS = ["500243 2", "USC00500243 6", "AYBA2 7", "ACRA2 7"];

/** A StnData reply in the recorded layout: `[date, [value, obs]]` items, one per line. */
export function acisJson(
  items: [string, string, number][],
  opts: { sids?: string[]; name?: string } = {},
): string {
  const sids = (opts.sids ?? BRIGHTON_SIDS).map((s) => JSON.stringify(s)).join(", ");
  const name = JSON.stringify(opts.name ?? "SILVER LAKE BRIGHTON");
  const data = items
    .map(([d, v, t]) => `[${JSON.stringify(d)},[${JSON.stringify(v)},${t}]]`)
    .join(",\n");
  return `{"meta":{"sids": [${sids}], "name": ${name}},\n"data":[${data}]}\n`;
}

export const ACIS_HEADERS = { "content-type": "application/json" };

export function acisResponse(
  body: string | Uint8Array,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  const bytes = typeof body === "string" ? new Uint8Array(Buffer.from(body, "utf8")) : body;
  return rawResponse(bytes, { url: ACIS_URL_BRIGHTON, headers: ACIS_HEADERS, ...over });
}

// ------------------------------------------------------------------ dates

const DAY_MS = 86_400_000;
/** `YYYY-MM-DD` + n days (UTC arithmetic; test-side only). */
export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}
