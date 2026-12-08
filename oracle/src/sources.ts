// oracle/sources.yaml loader (docs/oracle.md §3.1 D21, §3.4, §3.5, §3.9, §4.7) and the frozen-field
// lock (oracle/sources.lock.json). Every refusal throws `config: <where>: <why>`.
// No network. The D21 distance check is a validation only (floats never reach a settlement value).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAlias, parseDocument, visit } from "yaml";
import { canonical } from "./parser-id.ts";
import { resolveLocal, type MeasuringDay } from "./days.ts";
import {
  LWD_SMET_ID,
  LWD_SMET_SERVICES as READER_SERVICES,
  type LwdSmetService,
} from "./depth-readers.ts";
import { d21Resort, depthResort } from "./rules.ts";
import { NEVER_FETCH_HOSTS, hostProblem, normalizeHost, textProblem, urlProblem } from "./text.ts";
import { isAreaCityZone } from "./tz.ts";

export type Engine =
  | "html-fields@1"
  | "json-path@1"
  | "csv-columns@1"
  | "text-regex@1"
  | "meteoswiss-nime@1"
  | "geosphere-klima@1"
  | "acis-snow@1"
  | "jma-etrn@1"
  | "meteofrance-quot@1"
  | "acis-stndata@1"
  | "eccc-climate-daily@1"
  // depth stations (§20, §20.14: manual and automatic DEPTH_GAIN entries)
  | "snotel-hourly-depth@1"
  | "jma-amedas-point@1"
  | "swob-ml-depth@1"
  | "nwac-snow-depth@1"
  | "slf-imis-depth@1"
  | "suedtirol-hs@1"
  | "geosphere-tawes-depth@1"
  | "lwd-bayern-hs@1"
  | "arpav-hs@1"
  | "lwd-smet-hs@1"
  | "bc-asws-sd@1"
  | "swob-bc-tran-depth@1"
  | "avalanche-canada-hs@1"
  | "meteofrance-obs@1";

export type Network =
  | "meteoswiss"
  | "geosphere"
  | "meteofrance"
  | "jma"
  | "noaa-acis"
  | "eccc"
  | "nrcs-snotel"
  | "jma-amedas"
  | "eccc-swob"
  | "nwac"
  | "slf-imis"
  | "suedtirol-meteo"
  | "geosphere-tawes"
  | "lwd-bayern"
  | "arpav"
  | "lwd-smet"
  | "bc-asws"
  | "swob-bc-tran"
  | "avalanche-canada"
  | "meteofrance-obs";

/** Networks that only a DEPTH_GAIN entry may name. */
export const DEPTH_ONLY_NETWORKS: readonly Network[] = Object.freeze([
  "nrcs-snotel",
  "jma-amedas",
  "eccc-swob",
  "nwac",
  "slf-imis",
  "suedtirol-meteo",
  "geosphere-tawes",
  "lwd-bayern",
  "arpav",
  "lwd-smet",
  "bc-asws",
  "swob-bc-tran",
  "avalanche-canada",
  "meteofrance-obs",
]);

/**
 * §20.18, §20.23, §20.24, §20.25, §20.30: the networks whose publisher allows automated use only with its consent. An entry of
 * one carries `consent: {date, ref}` (the loader refuses it otherwise unless retired), the fetcher refuses the host
 * without it (fetch.ts CONSENT_HOSTS, the hosts of these networks), and the checkers fetch at two daily slots under a
 * persistent request cap (schedule.ts isSlotCapped). This is the one list.
 */
export const CONSENT_NETWORKS: readonly Network[] = Object.freeze([
  "nwac",
  "lwd-bayern",
  "arpav",
  "lwd-smet",
  "avalanche-canada",
]);
/** True for a network of CONSENT_NETWORKS (§20.18, §20.23, §20.24, §20.25, §20.30). */
export const needsConsent = (network: Network | undefined): boolean =>
  network !== undefined && CONSENT_NETWORKS.includes(network);
/** The host a network is pinned to (§20.4); an `lwd-smet` entry pins one of two (`NETWORKS["lwd-smet"].hosts`). */
export const pinnedHost = (network: Network): string => NETWORKS[network].host;
/** Per consent network: the wording and spec section of the "consent required" refusal. */
export const CONSENT_WORDING: Readonly<Record<string, { what: string; sec: string }>> = {
  nwac: { what: "written consent", sec: "§20.18" },
  "lwd-smet": { what: "consent", sec: "§20.23" },
  "lwd-bayern": { what: "consent", sec: "§20.24" },
  arpav: { what: "consent", sec: "§20.25" },
  "avalanche-canada": { what: "consent", sec: "§20.30" },
};

/** The NWAC graph-data endpoint template of an entry (§20.18): FROM_ISO and TO_ISO are filled per round. */
export const nwacEndpointFor = (nwacId: number): string =>
  `https://nwac.us/weather/graph-data?stations=nwac%3A${nwacId.toString()}&vars=snow_depth&from=FROM_ISO&to=TO_ISO&units=default`;

/** The SLF IMIS measurements endpoint of a station (§20.19): the last 3 days, 30-minute rows; nothing else on the host. */
export const slfImisEndpointFor = (code: string): string =>
  `https://measurement-api.slf.ch/public/api/imis/station/${code}/measurements?period_in_days=3`;

/**
 * The Meteo-France DPObs v2 hourly endpoint of a station (§20.22), as the entry's template: `DATE_ISO` is filled per
 * request (`YYYY-MM-DDTHH:00:00Z`, UTC). Parameters in this order; nothing else on the host; never an `apikey`.
 */
export const meteofranceObsEndpointFor = (id: string): string =>
  `https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=${id}&format=json&date=DATE_ISO`;

/** §20.22: the 8-digit Meteo-France station id as text (leading zeros kept). */
export const METEOFRANCE_OBS_ID = /^[0-9]{8}$/;
/** §20.22 attribution: the exact publisher text and the name prefix of a meteofrance-obs entry (NFC). */
export const METEOFRANCE_OBS_PUBLISHER = "M\u00e9t\u00e9o-France";
export const METEOFRANCE_OBS_NAME_PREFIX = "M\u00e9t\u00e9o-France ";

/** §20.19: the IMIS station code, e.g. WFJ2, GOR2. */
export const SLF_IMIS_CODE = /^[A-Z]{3,4}[0-9]$/;
/** §20.19 attribution: the exact publisher text of an slf-imis entry. */
export const SLF_IMIS_PUBLISHER = "WSL Institute for Snow and Avalanche Research SLF";
/** The South Tyrol timeseries endpoint template of an entry (§20.21): FROM_DATE and TO_DATE (YYYYMMDD) are filled per round. */
export const suedtirolEndpointFor = (scode: string): string =>
  `https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=${scode}&sensor_code=HS&date_from=FROM_DATE&date_to=TO_DATE`;

/** The GeoSphere TAWES 10-minute CSV endpoint template of a station (§20.20): FROM_ISO and TO_ISO are filled per round. */
export const tawesEndpointFor = (stationId: string | number): string =>
  `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=${String(stationId)}&start=FROM_ISO&end=TO_ISO&output_format=csv`;

/**
 * §20.20: at most this many enabled or recording entries of the networks `geosphere-tawes` and `geosphere` together.
 * The host allows 240 requests per hour per address for the whole server: 4 requests per entry per hour (3 checkers
 * and the recorder) = 120, and the recorder's station budget for the host is 60 (display-stations.ts): at most 180.
 */
export const GEOSPHERE_MAX_ENTRIES = 30;
/** §20.30: at most this many non-retired avalanche-canada entries (the consent covers 5-10 stations, a few requests per hour). */
export const AVALANCHE_CANADA_MAX_ENTRIES = 10;
/** The Lawinenwarndienst Bayern station endpoint of an entry (§20.24): one fixed URL per station, no window, no query. */
export const lwdBayernEndpointFor = (id: string): string =>
  `https://api-la-dok.bayern.de/public/weatherWeb/${id}`;
/** §20.24: the service's station id, 1..999 without leading zeros (today 1..20). */
export const LWD_BAYERN_ID = /^[1-9][0-9]{0,2}$/;
/** §20.24 attribution: the exact publisher text of an lwd-bayern entry. */
export const LWD_BAYERN_PUBLISHER = "Lawinenwarndienst Bayern";
/** The ARPAV meteogram-table endpoint of a station (§20.25): all sensors, about 60 h; nothing else on the host. */
export const arpavEndpointFor = (codseqst: string): string =>
  `https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=${codseqst}`;
/** §20.25: ARPAV's sequence code of a station (`codseqst`), e.g. 300001972. */
export const ARPAV_CODSEQST = /^3[0-9]{8}$/;
/** §20.25 attribution: the exact publisher text of an arpav entry (en dash). */
export const ARPAV_PUBLISHER = "ARPAV – Centro Valanghe di Arabba";
/**
 * The Avalanche Canada measurements endpoint template of a station (§20.30): FROM_ISO and TO_ISO (`YYYY-MM-DDTHH:00:00Z`)
 * are filled per round (`avalancheCanadaRoundUrl`); nothing else on the host.
 */
export const avalancheCanadaEndpointFor = (id: string): string =>
  `https://weather.prod.avalanche.ca/stations/${id}/measurements?fromDate=FROM_ISO&toDate=TO_ISO`;
/** §20.30: the service's station id as decimal text, 1..9999 without leading zeros (today 1..159). */
export const AVALANCHE_CANADA_ID = /^[1-9][0-9]{0,3}$/;
/** §20.30 attribution: the exact publisher text of an avalanche-canada entry. */
export const AVALANCHE_CANADA_PUBLISHER = "Avalanche Canada";
/** §20.30: the time zones of the service's station list (the entry's `tz` is one of them). */
export const AVALANCHE_CANADA_TZ: readonly string[] = Object.freeze([
  "America/Vancouver",
  "America/Edmonton",
  "America/Dawson_Creek",
  "America/Creston",
  "America/Whitehorse",
  "America/Montreal",
]);
/**
 * §20.23: the four services read by `lwd-smet`; the entry's endpoint says which one. The host and the endpoint prefix
 * are the reader's own table (depth-readers.ts, one copy); the loader adds the attribution rules.
 */
export type { LwdSmetService };
export { LWD_SMET_ID };
export const LWD_SMET_SERVICES: Readonly<
  Record<
    LwdSmetService,
    { host: string; prefix: string; namePrefix: string; publisher: string; urlPrefix: string }
  >
> = Object.freeze({
  tirol: {
    host: READER_SERVICES.tirol.host,
    prefix: READER_SERVICES.tirol.prefix,
    namePrefix: "LWD Tirol ",
    publisher: "Land Tirol - LWD Tirol",
    urlPrefix: "https://lawine.tirol.gv.at/",
  },
  vor: {
    host: READER_SERVICES.vor.host,
    prefix: READER_SERVICES.vor.prefix,
    namePrefix: "LWD Vorarlberg ",
    publisher: "LWD Vorarlberg / lawinen.at",
    urlPrefix: "https://lawinen.at/",
  },
  sbg: {
    host: READER_SERVICES.sbg.host,
    prefix: READER_SERVICES.sbg.prefix,
    namePrefix: "LWD Salzburg ",
    publisher: "LWD Salzburg / lawinen.at",
    urlPrefix: "https://lawinen.at/",
  },
  ooe: {
    host: READER_SERVICES.ooe.host,
    prefix: READER_SERVICES.ooe.prefix,
    namePrefix: "LWD Oberösterreich ",
    publisher: "LWD Oberösterreich / lawinen.at",
    urlPrefix: "https://lawinen.at/",
  },
});
/** The hosts an `lwd-smet` entry may pin (one of them). */
export const LWD_SMET_HOSTS: readonly string[] = Object.freeze([
  READER_SERVICES.tirol.host,
  READER_SERVICES.vor.host,
]);
/** The weekly SMET file of a station at one service (§20.23): the exact endpoint, no query. */
export const lwdSmetEndpointFor = (service: LwdSmetService, id: string): string =>
  `${LWD_SMET_SERVICES[service].prefix}${id}.smet.gz`;
/** The service an exact lwd-smet endpoint belongs to (and its station id), or null. */
export function lwdSmetServiceOfEndpoint(
  url: string,
): { service: LwdSmetService; id: string } | null {
  for (const service of Object.keys(LWD_SMET_SERVICES) as LwdSmetService[]) {
    const c = LWD_SMET_SERVICES[service];
    if (!url.startsWith(c.prefix) || !url.endsWith(".smet.gz")) continue;
    const id = url.slice(c.prefix.length, url.length - ".smet.gz".length);
    if (LWD_SMET_ID.test(id)) return { service, id };
  }
  return null;
}
/** §20.26: the one BC ASWS endpoint (every station is a column of this file). */
export const BC_ASWS_ENDPOINT = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/SD.csv";
/** §20.26: the BC ASWS station id, e.g. 3A20P, 1E03AP. */
export const BC_ASWS_STATION = /^[0-9][A-Z][0-9]{2}A?[A-Z]$/;
export const BC_ASWS_PUBLISHER = "BC River Forecast Centre, Province of British Columbia";
export const BC_ASWS_URL_PREFIX = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/";
/** §20.27: the SWOB-ML partner endpoint of a BC Ministry of Transportation station (tokens replaced per hour). */
export const swobBcTranEndpointFor = (id: string): string =>
  `https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/YYYYMMDD/${id}/YYYY-MM-DD-HH00-bc-tran-${id}-AUTO-swob.xml`;
export const SWOB_BC_TRAN_STATION = /^[0-9]{5}$/;
export const SWOB_BC_TRAN_PUBLISHER =
  "Environment and Climate Change Canada / BC Ministry of Transportation";
/** The two SWOB-ML hourly-file depth networks (§20.11, §20.27): same round shape and hour-completeness rule. */
export const isSwobNetwork = (n: string | undefined): boolean =>
  n === "eccc-swob" || n === "swob-bc-tran";

export interface SourceEntry {
  id: number;
  key: string;
  status: "recording" | "enabled" | "retired";
  kind: "resort_report" | "station";
  resort: string;
  region: string;
  name: string;
  publisher: string;
  url: string;
  listing?: { url: string; quote: string; snapshot_sha256: string };
  metric: "HN_SUM" | "DEPTH_GAIN";
  /** DEPTH_GAIN only: the largest plausible snow depth in mm (a reading above it is invalid). */
  max_hs_mm?: number;
  tz: string;
  day: MeasuringDay;
  report?: {
    field?: string;
    stamp?: string;
    tz?: string;
    stamp_window?: [string, string];
    stamp_kind?: "full" | "date-only";
  };
  units: "mm" | "cm" | "m" | "in";
  decimal_comma: boolean;
  encoding: string;
  markers: { zero: string[]; trace: string[]; missing: string[]; not_final: string[] };
  max_daily_mm: number;
  allowed_hosts: string[];
  endpoint: string;
  settlement: "manual" | "auto"; // D38, frozen
  parser?: { engine: Engine; extract: Record<string, unknown> }; // present iff settlement is auto
  fixtures?: string;
  notes?: string;
  fetch_at?: string[];
  publish_lag_min?: number;
  named_by_resort?: boolean;
  history?: boolean;
  backup_id?: number | null;
  resort_lat?: number;
  resort_lon?: number;
  resort_base_m?: number;
  resort_top_m?: number;
  /**
   * §20.15 (devnet only; the loader does not know the cluster): an auto DEPTH_GAIN source whose markets
   * settle-manual may also propose with --fallback. Frozen, in the lock hash only when present.
   */
  hand_fallback?: true;
  /** §20.17: DEPTH_GAIN only: the per-day noise floor in mm (10 or 20); absent = 20. Frozen, in the lock when present. */
  depth_floor_mm?: 10 | 20;
  /**
   * §20.18, §20.24, §20.30: the owner's recorded consent for a source whose publisher allows automated use only with it
   * (networks nwac, lwd-bayern, arpav, lwd-smet, avalanche-canada). Frozen, in the lock when present; an enabled or recording entry of those networks
   * needs it, and the fetcher refuses the host for a source without it.
   */
  consent?: { date: string; ref: string };
  /** §20.12: owner waiver of the placement rule (distance and elevation band); frozen, in lockHash. */
  placement_waiver?: {
    by: "owner";
    date: string;
    reason: string;
    rules: ("distance" | "elevation")[];
  };
  station?: {
    name: string;
    network: Network;
    station_id: string;
    lat: number;
    lon: number;
    elevation_m: number;
    distance_km: number;
    /** nrcs-snotel DEPTH_GAIN only (required there): the NRCS data time as `Etc/GMT±n` (§21.12a item 13). */
    data_tz?: string;
    /** eccc-swob DEPTH_GAIN only (required there): the MSC station number, checked against the file (§20.11). */
    msc_id?: string;
    /** nwac DEPTH_GAIN only (required there): the integer station id NWAC calls `stid`, 1-9999 (§20.18). */
    nwac_id?: number;
    /** arpav only (required there): the station number `codice` every row of the body carries (§20.25), 1-999999. */
    arpav_codice?: number;
  };
}

type Obj = Record<string, unknown>;

const ENGINES: readonly Engine[] = [
  "html-fields@1",
  "json-path@1",
  "csv-columns@1",
  "text-regex@1",
  "meteoswiss-nime@1",
  "geosphere-klima@1",
  "acis-snow@1",
  "jma-etrn@1",
  "meteofrance-quot@1",
  "acis-stndata@1",
  "eccc-climate-daily@1",
  "snotel-hourly-depth@1",
  "jma-amedas-point@1",
  "swob-ml-depth@1",
  "nwac-snow-depth@1",
  "slf-imis-depth@1",
  "suedtirol-hs@1",
  "geosphere-tawes-depth@1",
  "lwd-bayern-hs@1",
  "arpav-hs@1",
  "lwd-smet-hs@1",
  "bc-asws-sd@1",
  "swob-bc-tran-depth@1",
  "avalanche-canada-hs@1",
  "meteofrance-obs@1",
];

/** D21 networks, each pinned to one host and one field (§3.1 rule 1). */
export const NETWORKS: Record<
  Network,
  { host: string; engine: Engine; field: string; hosts?: readonly string[] }
> = {
  meteoswiss: { host: "data.geo.admin.ch", engine: "meteoswiss-nime@1", field: "hns000d0" },
  geosphere: {
    host: "dataset.api.hub.geosphere.at",
    engine: "geosphere-klima@1",
    field: "shneu_manu",
  },
  meteofrance: {
    host: "meteofrance.s3.sbg.io.cloud.ovh.net",
    engine: "meteofrance-quot@1",
    field: "HNEIGEF",
  },
  jma: { host: "www.data.jma.go.jp", engine: "jma-etrn@1", field: "降雪の深さの合計" },
  "noaa-acis": { host: "data.rcc-acis.org", engine: "acis-stndata@1", field: "snow" },
  eccc: { host: "api.weather.gc.ca", engine: "eccc-climate-daily@1", field: "TOTAL_SNOW" },
  "nrcs-snotel": {
    host: "wcc.sc.egov.usda.gov",
    engine: "snotel-hourly-depth@1",
    field: "SNWD",
  },
  "jma-amedas": { host: "www.jma.go.jp", engine: "jma-amedas-point@1", field: "snow" },
  "eccc-swob": {
    host: "dd.weather.gc.ca",
    engine: "swob-ml-depth@1",
    field: "avg_snw_dpth_pst5mts",
  },
  nwac: { host: "nwac.us", engine: "nwac-snow-depth@1", field: "snow_depth" },
  "slf-imis": { host: "measurement-api.slf.ch", engine: "slf-imis-depth@1", field: "HS" },
  "suedtirol-meteo": {
    host: "geoservices.buergernetz.bz.it",
    engine: "suedtirol-hs@1",
    field: "HS",
  },
  "geosphere-tawes": {
    host: "dataset.api.hub.geosphere.at",
    engine: "geosphere-tawes-depth@1",
    field: "SCHNEE",
  },
  "lwd-bayern": { host: "api-la-dok.bayern.de", engine: "lwd-bayern-hs@1", field: "HS" },
  arpav: { host: "api.arpa.veneto.it", engine: "arpav-hs@1", field: "Altezza neve" },
  // two hosts, an entry pins exactly one (§20.23)
  "lwd-smet": {
    host: "wiski.tirol.gv.at",
    engine: "lwd-smet-hs@1",
    field: "HS",
    hosts: LWD_SMET_HOSTS,
  },
  "bc-asws": { host: "www.env.gov.bc.ca", engine: "bc-asws-sd@1", field: "SD" },
  "swob-bc-tran": {
    host: "dd.weather.gc.ca",
    engine: "swob-bc-tran-depth@1",
    field: "snw_dpth",
  },
  "avalanche-canada": {
    host: "weather.prod.avalanche.ca",
    engine: "avalanche-canada-hs@1",
    field: "snowHeight",
  },
  "meteofrance-obs": {
    host: "public-api.meteofrance.fr",
    engine: "meteofrance-obs@1",
    field: "sss",
  },
};

const FORBIDDEN_HOSTS: readonly string[] = [
  "snow-forecast.com",
  "snowly.eu",
  "synopticdata.com",
  "mesowest.utah.edu",
  // forecast services
  "open-meteo.com",
  "openweathermap.org",
  "weatherapi.com",
  "visualcrossing.com",
  "tomorrow.io",
  "meteoblue.com",
  "windy.com",
  "accuweather.com",
  "darksky.net",
];

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const HH_MM_Z = /^([01]\d|2[0-3]):[0-5]\dZ$/;
const EARTH_RADIUS_KM = 6371.0088;
/** §20.12 (supersedes D47 and the 5 km D21 rule): the largest resort-to-station distance without an owner waiver. */
const MAX_STATION_KM = 25.0;
/** §20.12: a depth station may sit up to this far below resort_base_m (base village). */
const BASE_VILLAGE_MARGIN_M = 300;
/** §20.12: hard ceilings that even an owner waiver cannot pass. */
const WAIVER_MAX_KM = 100;
const WAIVER_ELEV_M = 1000;
const DISTANCE_TOLERANCE_KM = 0.05;

const ENTRY_KEYS = [
  "id",
  "key",
  "status",
  "kind",
  "resort",
  "region",
  "name",
  "publisher",
  "url",
  "listing",
  "metric",
  "tz",
  "day",
  "report",
  "units",
  "decimal_comma",
  "encoding",
  "markers",
  "max_daily_mm",
  "max_hs_mm",
  "allowed_hosts",
  "endpoint",
  "settlement",
  "parser",
  "fixtures",
  "notes",
  "fetch_at",
  "publish_lag_min",
  "named_by_resort",
  "history",
  "backup_id",
  "resort_lat",
  "resort_lon",
  "resort_base_m",
  "resort_top_m",
  "station",
  "placement_waiver",
  "hand_fallback",
  "depth_floor_mm",
  "consent",
];
const REQUIRED_KEYS = [
  "id",
  "key",
  "status",
  "kind",
  "resort",
  "region",
  "name",
  "publisher",
  "url",
  "metric",
  "tz",
  "day",
  "units",
  "markers",
  "allowed_hosts",
  "endpoint",
  "settlement",
];
const STATION_KEYS = ["name", "network", "station_id", "lat", "lon", "elevation_m", "distance_km"];
const STATION_KEYS_OPT = [...STATION_KEYS, "data_tz", "msc_id", "nwac_id", "arpav_codice"];
const MARKER_KEYS = ["zero", "trace", "missing", "not_final"];

function fail(where: string, why: string): never {
  throw new Error(`config: ${where}: ${why}`);
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function obj(
  where: string,
  v: unknown,
  allowed: readonly string[],
  required: readonly string[],
): Obj {
  if (!isObj(v)) return fail(where, "must be a mapping");
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(where, `unknown key ${k}`);
  for (const k of required) if (!Object.hasOwn(v, k)) fail(where, `missing key ${k}`);
  return v;
}

function int(where: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
    return fail(where, `must be an integer in ${min}..${max}`);
  return v;
}

function finite(where: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    return fail(where, `must be a number in ${min}..${max}`);
  return v;
}

function bool(where: string, v: unknown, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") return fail(where, "must be a boolean");
  return v;
}

/** Any string: non-empty, no control or format characters. */
function str(where: string, v: unknown, maxLen = 1000): string {
  if (typeof v !== "string" || v.length === 0) return fail(where, "must be a non-empty string");
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(v))
    return fail(where, "contains a control or format character");
  if (Array.from(v).length > maxLen) return fail(where, `longer than ${maxLen} characters`);
  return v;
}

/** §20.12: a region is a free label, 1-64 characters, no control characters, trimmed. */
function regionLabel(where: string, v: unknown): string {
  const t = str(where, v, 64);
  if (t !== t.trim()) return fail(where, "must not have leading or trailing spaces");
  return t;
}

/** §20.12: `{by: owner, date: YYYY-MM-DD (real), reason: 1-200 printable characters}` and nothing else. */
function parseWaiver(where: string, v: unknown): NonNullable<SourceEntry["placement_waiver"]> {
  const o = obj(where, v, ["by", "date", "reason", "rules"], ["by", "date", "reason", "rules"]);
  if (o["by"] !== "owner") fail(`${where}.by`, "must be owner");
  const date = o["date"];
  const m = typeof date === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
  if (typeof date !== "string" || m === null) return fail(`${where}.date`, "must be YYYY-MM-DD");
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date)
    return fail(`${where}.date`, "is not a real date");
  if (date > new Date().toISOString().slice(0, 10))
    return fail(`${where}.date`, "is after today (UTC)");
  const reason = str(`${where}.reason`, o["reason"], 200);
  const r = o["rules"];
  const ok =
    Array.isArray(r) &&
    (r.length === 1 || r.length === 2) &&
    new Set(r).size === r.length &&
    r.every((x) => x === "distance" || x === "elevation");
  if (!ok)
    return fail(`${where}.rules`, "must be [distance], [elevation] or [distance, elevation]");
  const rules = (["distance", "elevation"] as const).filter((x) => r.includes(x));
  return { by: "owner", date, reason, rules };
}

/** Text that reaches a rules text: NFC, no invisible characters, no edge spaces. */
function ruleStr(where: string, v: unknown, maxLen: number): string {
  const s = str(where, v, maxLen);
  const p = textProblem(s);
  if (p !== null) return fail(where, p);
  return s;
}

function strList(where: string, v: unknown, allowEmptyItems: boolean): string[] {
  if (!Array.isArray(v)) return fail(where, "must be a list of strings");
  return v.map((x: unknown, i) => {
    if (typeof x !== "string" || (!allowEmptyItems && x.length === 0))
      return fail(`${where}[${i}]`, "must be a string");
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(x))
      return fail(`${where}[${i}]`, "contains a control or format character");
    return x;
  });
}

function oneOf<T extends string>(where: string, v: unknown, allowed: readonly T[]): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v))
    return fail(where, `must be one of ${allowed.join(", ")}`);
  return v as T;
}

/** An https:// URL under the host rules (§3.9 Hosts); returns the URL and its normalised host. */
function httpsUrl(where: string, v: unknown, maxLen: number): { url: string; host: string } {
  const s = ruleStr(where, v, maxLen);
  if (!s.startsWith("https://") || /\s/u.test(s)) return fail(where, "must be an https:// URL");
  const r = urlProblem(s, FORBIDDEN_HOSTS);
  if ("problem" in r) return fail(where, r.problem);
  return { url: s, host: r.host };
}

function tzName(where: string, v: unknown): string {
  const s = ruleStr(where, v, 100);
  if (!isAreaCityZone(s))
    return fail(where, "must be an IANA Area/City zone (not UTC, GMT, Etc/*)");
  return s;
}

function zoneKnown(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const dstChecked = new Set<string>();
const dstDays = new Map<string, number[]>();

/** The UTC offset (seconds) at local noon of `day`, or null when noon itself is not unique. */
function noonOffset(tz: string, day: number): number | null {
  const t = resolveLocal(tz, day, 43200);
  return t === null ? null : day * 86400 + 43200 - t;
}

/**
 * The local days (from startDay on, 10 years) on which the zone's offset may change, found by sampling the
 * noon offset every 7 days and scanning every day of a week where it differs. A gap or fold of any
 * ends_at can only be on such a day (or the day after); this keeps the loader fast.
 */
function transitionDays(tz: string, startDay: number): number[] {
  const key = `${tz}|${startDay}`;
  const cached = dstDays.get(key);
  if (cached !== undefined) return cached;
  const last = startDay + 3662;
  const out = new Set<number>();
  let prev = noonOffset(tz, startDay);
  for (let day = startDay; day < last + 7; day += 7) {
    const next = noonOffset(tz, day + 7);
    // two samples that differ (or a noon that is not unique): every day between them is scanned
    if (prev === null || next === null || prev !== next)
      for (let d = day; d <= day + 8; d++) out.add(d);
    prev = next;
  }
  const days = [...out].sort((x, y) => x - y);
  dstDays.set(key, days);
  return days;
}

/** ends_at must exist exactly once on every local date from now to 10 years later. */
function checkDstSafe(where: string, tz: string, endsAt: string): void {
  const startDay = Math.floor(Date.now() / 86_400_000) - 1;
  const cacheKey = `${tz}|${endsAt}|${startDay}`;
  if (dstChecked.has(cacheKey)) return;
  const secOfDay = Number(endsAt.slice(0, 2)) * 3600 + Number(endsAt.slice(3, 5)) * 60;
  for (const day of transitionDays(tz, startDay))
    if (day <= startDay + 3662 && resolveLocal(tz, day, secOfDay) === null)
      fail(where, `ends_at ${endsAt} is in a DST gap or fold of ${tz} (local day ${day})`);
  dstChecked.add(cacheKey);
}

function greatCircleKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

function parseDay(where: string, v: unknown): MeasuringDay {
  const d = obj(where, v, ["tz", "ends_at", "label"], ["tz", "ends_at", "label"]);
  const tz = str(`${where}.tz`, d["tz"], 100);
  if (!zoneKnown(tz)) fail(`${where}.tz`, `unknown time zone ${tz}`);
  const endsAt = d["ends_at"];
  if (typeof endsAt !== "string" || !HH_MM.test(endsAt))
    return fail(`${where}.ends_at`, "must be HH:MM (00:00-23:59)");
  const label = oneOf(`${where}.label`, d["label"], ["end", "start"] as const);
  checkDstSafe(`${where}.ends_at`, tz, endsAt);
  return { tz, ends_at: endsAt, label };
}

function parseStation(where: string, v: unknown): NonNullable<SourceEntry["station"]> {
  const s = obj(where, v, STATION_KEYS_OPT, STATION_KEYS);
  const network = oneOf(`${where}.network`, s["network"], Object.keys(NETWORKS) as Network[]);
  if (s["data_tz"] !== undefined) {
    if (network === "nwac")
      fail(`${where}.data_tz`, "not allowed for network nwac (the times are UTC ms)");
    if (network === "slf-imis")
      fail(`${where}.data_tz`, "not allowed for network slf-imis (the times are UTC, §20.19)");
    if (network === "suedtirol-meteo")
      fail(
        `${where}.data_tz`,
        "not allowed for network suedtirol-meteo (every time carries its own CET/CEST label)",
      );
    if (network === "geosphere-tawes")
      fail(`${where}.data_tz`, "not allowed for network geosphere-tawes (the times are UTC)");
    if (network === "lwd-bayern")
      fail(
        `${where}.data_tz`,
        "not allowed for network lwd-bayern (the reader reads TS as UTC+01:00 all year, §20.24)",
      );
    if (network === "arpav")
      fail(
        `${where}.data_tz`,
        "not allowed for network arpav (the clock is read as UTC+01:00 in winter, §20.25)",
      );
    if (network === "lwd-smet")
      fail(`${where}.data_tz`, "not allowed for network lwd-smet (the times are UTC, §20.23)");
    if (network === "avalanche-canada")
      fail(
        `${where}.data_tz`,
        "not allowed for network avalanche-canada (the times are UTC, §20.30)",
      );
    if (network === "meteofrance-obs")
      fail(
        `${where}.data_tz`,
        "not allowed for network meteofrance-obs (the times are UTC, §20.22)",
      );
    if (network !== "nrcs-snotel" && network !== "eccc-swob")
      fail(`${where}.data_tz`, "only allowed for networks nrcs-snotel and eccc-swob");
    const z = str(`${where}.data_tz`, s["data_tz"], 20);
    if (network === "eccc-swob" && z !== "Etc/GMT+0")
      fail(`${where}.data_tz`, "must be Etc/GMT+0 for network eccc-swob (the file times are UTC)");
    if (!/^Etc\/GMT(?:\+(?:0|[1-9]|1[0-2])|-(?:0|[1-9]|1[0-4]))$/.test(z))
      fail(`${where}.data_tz`, "must be Etc/GMT+n (n 0..12) or Etc/GMT-n (n 0..14)");
  }
  if (
    network === "eccc-swob" &&
    !/^[A-Z]{4}$/.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be exactly 4 upper-case letters for network eccc-swob (e.g. CWIS)",
    );
  if (
    network === "meteofrance-obs" &&
    !METEOFRANCE_OBS_ID.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      'must be the 8-digit Meteo-France station id as text (e.g. "74056405") for network meteofrance-obs',
    );
  if (s["msc_id"] !== undefined) {
    if (network !== "eccc-swob") fail(`${where}.msc_id`, "only allowed for network eccc-swob");
    if (!/^[0-9A-Z]{7}$/.test(str(`${where}.msc_id`, s["msc_id"], 7)))
      fail(
        `${where}.msc_id`,
        "must be 7 digits or upper-case letters (e.g. 7041312, 702S006), in quotes",
      );
  }
  if (
    network === "bc-asws" &&
    !BC_ASWS_STATION.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be the ASWS station id (e.g. 3A20P, 1E03AP) for network bc-asws",
    );
  if (
    network === "swob-bc-tran" &&
    !SWOB_BC_TRAN_STATION.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(`${where}.station_id`, "must be exactly 5 digits for network swob-bc-tran (e.g. 31321)");
  if (
    network === "suedtirol-meteo" &&
    !/^[0-9]{5}[A-Z]{2}$/.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be the province station code, 5 digits and 2 upper-case letters, for network suedtirol-meteo (e.g. 61690SF)",
    );
  if (
    network === "lwd-bayern" &&
    !LWD_BAYERN_ID.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be the service's station id, 1-999 without leading zeros, in quotes, for network lwd-bayern (e.g. 2)",
    );
  if (
    network === "arpav" &&
    !ARPAV_CODSEQST.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be ARPAV's station sequence code codseqst, 9 digits starting with 3, for network arpav (e.g. 300001972)",
    );
  if (
    network === "avalanche-canada" &&
    !AVALANCHE_CANADA_ID.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      'must be the service\'s station id, 1-9999 without leading zeros, in quotes, for network avalanche-canada (e.g. "20")',
    );
  if (s["arpav_codice"] !== undefined && network !== "arpav")
    fail(`${where}.arpav_codice`, "only allowed for network arpav");
  if (network === "arpav") {
    const n = s["arpav_codice"];
    if (n === undefined)
      fail(`${where}.arpav_codice`, "missing key arpav_codice (required for network arpav)");
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 999999)
      fail(
        `${where}.arpav_codice`,
        "must be an integer 1..999999 (the body's station number codice)",
      );
  }
  if (
    network === "lwd-smet" &&
    !LWD_SMET_ID.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      "must be the LWD station number, 4-5 upper-case letters and a digit, for network lwd-smet (e.g. SAUL2)",
    );
  if (s["nwac_id"] !== undefined) {
    if (network !== "nwac") fail(`${where}.nwac_id`, "only allowed for network nwac");
    const n = s["nwac_id"];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 9999)
      fail(`${where}.nwac_id`, "must be an integer 1..9999 (no leading zeros)");
  }
  if (network === "nwac") {
    if (s["nwac_id"] === undefined)
      fail(`${where}.nwac_id`, "missing key nwac_id (required for network nwac)");
    if (s["station_id"] !== (s["nwac_id"] as number).toString())
      fail(`${where}.station_id`, 'must be the nwac_id as text (e.g. "27") for network nwac');
  }
  if (
    network === "geosphere-tawes" &&
    !/^[1-9][0-9]{3,6}$/.test(typeof s["station_id"] === "string" ? s["station_id"] : "")
  )
    fail(
      `${where}.station_id`,
      'must be the TAWES station id as decimal text, 4-7 digits (e.g. "11311"), for network geosphere-tawes',
    );
  return {
    name: ruleStr(`${where}.name`, s["name"], 100),
    network: oneOf(`${where}.network`, s["network"], Object.keys(NETWORKS) as Network[]),
    station_id: str(`${where}.station_id`, s["station_id"], 100),
    lat: finite(`${where}.lat`, s["lat"], -90, 90),
    lon: finite(`${where}.lon`, s["lon"], -180, 180),
    elevation_m: int(`${where}.elevation_m`, s["elevation_m"], -500, 9000),
    distance_km: finite(`${where}.distance_km`, s["distance_km"], 0, 20040),
    ...(s["data_tz"] === undefined ? {} : { data_tz: s["data_tz"] as string }),
    ...(s["msc_id"] === undefined ? {} : { msc_id: s["msc_id"] as string }),
    ...(s["nwac_id"] === undefined ? {} : { nwac_id: s["nwac_id"] as number }),
    ...(s["arpav_codice"] === undefined ? {} : { arpav_codice: s["arpav_codice"] as number }),
  };
}

function parseEntry(raw: unknown, index: number): SourceEntry {
  const at = `sources[${index}]`;
  if (!isObj(raw)) return fail(at, "must be a mapping");
  if (!Object.hasOwn(raw, "id")) fail(at, "missing key id");
  const id = int(`${at}.id`, raw["id"], 0, 65535);
  const w = `source ${id}`;
  const e = obj(w, raw, ENTRY_KEYS, REQUIRED_KEYS);

  const status = oneOf(`${w}.status`, e["status"], ["recording", "enabled", "retired"] as const);
  const kind = oneOf(`${w}.kind`, e["kind"], ["resort_report", "station"] as const);
  const key = str(`${w}.key`, e["key"], 100);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) fail(`${w}.key`, "must be a lowercase slug");
  const tz = tzName(`${w}.tz`, e["tz"]);
  const metric = oneOf(`${w}.metric`, e["metric"], ["HN_SUM", "DEPTH_GAIN"] as const);
  const depthGain = metric === "DEPTH_GAIN";
  const namedByResort = bool(`${w}.named_by_resort`, e["named_by_resort"], true);
  const history = bool(`${w}.history`, e["history"], false);

  const markersRaw = obj(`${w}.markers`, e["markers"], MARKER_KEYS, MARKER_KEYS);
  const allowedHosts = strList(`${w}.allowed_hosts`, e["allowed_hosts"], false);
  if (allowedHosts.length === 0) fail(`${w}.allowed_hosts`, "must not be empty");
  const hostSet = new Set<string>();
  for (const h of allowedHosts) {
    if (!/^[A-Za-z0-9.-]+$/.test(h)) fail(`${w}.allowed_hosts`, `${h} is not a bare host name`);
    let parsed: string;
    try {
      parsed = normalizeHost(new URL(`https://${h}`).hostname);
    } catch {
      return fail(`${w}.allowed_hosts`, `${h} is not a valid host name`);
    }
    const p = hostProblem(parsed, FORBIDDEN_HOSTS);
    if (p !== null) fail(`${w}.allowed_hosts`, p);
    if (NEVER_FETCH_HOSTS.includes(parsed))
      fail(`${w}.allowed_hosts`, `${parsed} is never fetched (§20.30)`);
    hostSet.add(parsed);
  }
  const endpoint = httpsUrl(`${w}.endpoint`, e["endpoint"], 1000);
  if (!hostSet.has(endpoint.host))
    fail(`${w}.endpoint`, `host ${endpoint.host} is not in allowed_hosts`);

  const settlement = oneOf(`${w}.settlement`, e["settlement"], ["manual", "auto"] as const);
  if (depthGain) {
    // docs/oracle.md §20.10 (manual) and §20.14.1 (auto): the same rules, plus the auto-only ones below
    if (kind !== "station") fail(`${w}.kind`, "a DEPTH_GAIN entry needs kind: station");
    if (e["backup_id"] !== undefined && e["backup_id"] !== null)
      fail(`${w}.backup_id`, "not allowed for a DEPTH_GAIN entry (rules v4 has no backup)");
    if (settlement === "auto") {
      // §20.14.1 (R2, R3): the depth schedule replaces fetch_at; the lag is measured from the anchor
      if (e["fetch_at"] !== undefined)
        fail(
          `${w}.fetch_at`,
          "not allowed for an auto DEPTH_GAIN entry (the anchor schedule replaces it)",
        );
      if (e["report"] !== undefined)
        fail(`${w}.report`, "not allowed for an auto DEPTH_GAIN entry");
      const lag = e["publish_lag_min"];
      if (lag === undefined)
        fail(
          `${w}.publish_lag_min`,
          "missing key publish_lag_min (required for an auto DEPTH_GAIN entry)",
        );
      if (typeof lag !== "number" || !Number.isInteger(lag) || lag < 120 || lag > 2160)
        fail(`${w}.publish_lag_min`, "must be an integer 120..2160 for an auto DEPTH_GAIN entry");
    }
    if (e["max_hs_mm"] === undefined) fail(`${w}.max_hs_mm`, "missing key max_hs_mm");
    if (e["max_daily_mm"] === undefined) fail(`${w}.max_daily_mm`, "missing key max_daily_mm");
    if (e["max_daily_mm"] !== 1000)
      fail(`${w}.max_daily_mm`, "must be 1000 for a DEPTH_GAIN entry");
    if (e["named_by_resort"] !== false)
      fail(`${w}.named_by_resort`, "a DEPTH_GAIN entry needs named_by_resort: false");
  } else if (e["max_hs_mm"] !== undefined) {
    fail(`${w}.max_hs_mm`, "only allowed for a DEPTH_GAIN entry");
  }
  if (e["hand_fallback"] !== undefined) {
    // §20.15: a hybrid source is an auto depth-gain source (network checked with the auto depth rules below)
    if (e["hand_fallback"] !== true) fail(`${w}.hand_fallback`, "must be true when present");
    if (settlement !== "auto" || !depthGain)
      fail(`${w}.hand_fallback`, "only allowed with settlement: auto on a DEPTH_GAIN entry");
  }
  let parser: SourceEntry["parser"];
  let extract: Obj = {};
  if (settlement === "manual") {
    if (e["parser"] !== undefined) fail(`${w}.parser`, "not allowed with settlement: manual");
  } else {
    if (e["parser"] === undefined) fail(`${w}.parser`, "missing key parser (required for auto)");
    const p = obj(`${w}.parser`, e["parser"], ["engine", "extract"], ["engine", "extract"]);
    const x = p["extract"];
    if (!isObj(x)) return fail(`${w}.parser.extract`, "must be a mapping");
    extract = x;
    parser = { engine: oneOf(`${w}.parser.engine`, p["engine"], ENGINES), extract: x };
  }

  const out: SourceEntry = {
    id,
    key,
    status,
    kind,
    resort: ruleStr(`${w}.resort`, e["resort"], 120),
    region: regionLabel(`${w}.region`, e["region"]),
    name: ruleStr(`${w}.name`, e["name"], 200),
    publisher: str(`${w}.publisher`, e["publisher"], 200),
    url: httpsUrl(`${w}.url`, e["url"], 300).url,
    metric,
    tz,
    day: parseDay(`${w}.day`, e["day"]),
    units: oneOf(
      `${w}.units`,
      e["units"],
      depthGain ? (["in", "cm", "m"] as const) : (["mm", "cm", "m", "in"] as const),
    ),
    decimal_comma: bool(`${w}.decimal_comma`, e["decimal_comma"], false),
    encoding: e["encoding"] === undefined ? "utf8" : str(`${w}.encoding`, e["encoding"], 50),
    markers: {
      zero: strList(`${w}.markers.zero`, markersRaw["zero"], true),
      trace: strList(`${w}.markers.trace`, markersRaw["trace"], true),
      missing: strList(`${w}.markers.missing`, markersRaw["missing"], true),
      not_final: strList(`${w}.markers.not_final`, markersRaw["not_final"], true),
    },
    max_daily_mm:
      e["max_daily_mm"] === undefined ? 2000 : int(`${w}.max_daily_mm`, e["max_daily_mm"], 0, 2000),
    allowed_hosts: allowedHosts,
    endpoint: endpoint.url,
    settlement,
  };
  if (parser !== undefined) out.parser = parser;
  if (e["hand_fallback"] === true) out.hand_fallback = true;
  if (e["depth_floor_mm"] !== undefined) {
    if (!depthGain) fail(`${w}.depth_floor_mm`, "only allowed for a DEPTH_GAIN entry");
    if (e["depth_floor_mm"] !== 10 && e["depth_floor_mm"] !== 20)
      fail(`${w}.depth_floor_mm`, "must be 10 or 20");
    out.depth_floor_mm = e["depth_floor_mm"];
  }
  if (depthGain) {
    if (out.day.tz !== tz) fail(`${w}.day.tz`, "must equal tz for a DEPTH_GAIN entry");
    if (out.day.label !== "end") fail(`${w}.day.label`, "must be end for a DEPTH_GAIN entry");
    out.max_hs_mm = int(`${w}.max_hs_mm`, e["max_hs_mm"], 1, 20000);
  }

  if (e["named_by_resort"] !== undefined) out.named_by_resort = namedByResort;
  if (e["history"] !== undefined) out.history = history;
  if (e["fixtures"] !== undefined) out.fixtures = str(`${w}.fixtures`, e["fixtures"], 300);
  if (e["notes"] !== undefined) out.notes = str(`${w}.notes`, e["notes"], 2000);
  if (e["publish_lag_min"] !== undefined)
    out.publish_lag_min = int(`${w}.publish_lag_min`, e["publish_lag_min"], 0, 2160);
  if (e["resort_lat"] !== undefined)
    out.resort_lat = finite(`${w}.resort_lat`, e["resort_lat"], -90, 90);
  if (e["resort_lon"] !== undefined)
    out.resort_lon = finite(`${w}.resort_lon`, e["resort_lon"], -180, 180);
  if (e["resort_base_m"] !== undefined)
    out.resort_base_m = int(`${w}.resort_base_m`, e["resort_base_m"], -500, 9000);
  if (e["resort_top_m"] !== undefined)
    out.resort_top_m = int(`${w}.resort_top_m`, e["resort_top_m"], -500, 9000);
  if (
    out.resort_base_m !== undefined &&
    out.resort_top_m !== undefined &&
    out.resort_base_m > out.resort_top_m
  )
    fail(`${w}.resort_base_m`, "is above resort_top_m");
  if (e["backup_id"] !== undefined)
    out.backup_id =
      e["backup_id"] === null ? null : int(`${w}.backup_id`, e["backup_id"], 0, 65535);

  if (e["report"] !== undefined) {
    const r = obj(
      `${w}.report`,
      e["report"],
      ["field", "stamp", "tz", "stamp_window", "stamp_kind"],
      [],
    );
    const report: NonNullable<SourceEntry["report"]> = {
      stamp_kind:
        r["stamp_kind"] === undefined
          ? "full"
          : oneOf(`${w}.report.stamp_kind`, r["stamp_kind"], ["full", "date-only"] as const),
    };
    for (const k of ["field", "stamp"] as const) {
      if (r[k] === undefined) continue;
      if (settlement === "manual")
        fail(`${w}.report.${k}`, "names a parser.extract key; not allowed with settlement: manual");
      const name = str(`${w}.report.${k}`, r[k], 100);
      if (!Object.hasOwn(extract, name))
        fail(`${w}.report.${k}`, `${name} is not a key of parser.extract`);
      report[k] = name;
    }
    if (r["tz"] !== undefined) report.tz = tzName(`${w}.report.tz`, r["tz"]);
    if (r["stamp_window"] !== undefined) {
      const sw = strList(`${w}.report.stamp_window`, r["stamp_window"], false);
      const [from, to] = sw;
      if (
        sw.length !== 2 ||
        from === undefined ||
        to === undefined ||
        !HH_MM.test(from) ||
        !HH_MM.test(to)
      )
        fail(`${w}.report.stamp_window`, "must be exactly two HH:MM times");
      report.stamp_window = [from, to];
      if (settlement === "auto") {
        // a report can only pin a day that has ended: the window may start at most 60 min before the
        // day's end and must close within 8 h after it (local wall times, §3.4)
        const minutes = (t: string): number =>
          (t.charCodeAt(0) - 48) * 600 +
          (t.charCodeAt(1) - 48) * 60 +
          (t.charCodeAt(3) - 48) * 10 +
          (t.charCodeAt(4) - 48);
        const [wFrom, wTo] = report.stamp_window;
        const end = minutes(out.day.ends_at);
        if (minutes(wFrom) < end - 60)
          fail(
            `${w}.report.stamp_window`,
            `starts more than 60 min before day.ends_at ${out.day.ends_at}`,
          );
        if (minutes(wTo) > end + 480)
          fail(
            `${w}.report.stamp_window`,
            `ends more than 8 h after day.ends_at ${out.day.ends_at}`,
          );
      }
    }
    out.report = report;
  }

  if (namedByResort) {
    if (e["consent"] !== undefined)
      fail(
        `${w}.consent`,
        "only allowed with named_by_resort: false (networks nwac, lwd-bayern, arpav, lwd-smet, avalanche-canada)",
      );
    if (e["station"] !== undefined)
      fail(`${w}.station`, "only allowed with named_by_resort: false");
    if (e["placement_waiver"] !== undefined)
      fail(`${w}.placement_waiver`, "only allowed with named_by_resort: false");
    if (e["listing"] === undefined)
      fail(`${w}.listing`, "missing key listing (required unless named_by_resort is false)");
    const l = obj(
      `${w}.listing`,
      e["listing"],
      ["url", "quote", "snapshot_sha256"],
      ["url", "quote", "snapshot_sha256"],
    );
    const sha = l["snapshot_sha256"];
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha))
      fail(`${w}.listing.snapshot_sha256`, "must be 64 lowercase hex");
    out.listing = {
      url: httpsUrl(`${w}.listing.url`, l["url"], 1000).url,
      quote: str(`${w}.listing.quote`, l["quote"], 1000),
      snapshot_sha256: sha,
    };
  } else {
    if (e["listing"] !== undefined)
      fail(`${w}.listing`, "must be absent when named_by_resort is false");
    for (const k of ["station", "resort_lat", "resort_lon", "resort_base_m", "resort_top_m"])
      if (e[k] === undefined) fail(`${w}.${k}`, `missing key ${k} (required for a D21 entry)`);
    const st = parseStation(`${w}.station`, e["station"]);
    out.station = st;
    if (e["consent"] !== undefined) {
      if (!needsConsent(st.network))
        fail(
          `${w}.consent`,
          "only allowed for networks nwac, lwd-bayern, arpav, lwd-smet and avalanche-canada",
        );
      const c = obj(`${w}.consent`, e["consent"], ["date", "ref"], ["date", "ref"]);
      const date = c["date"];
      const dm = typeof date === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
      const dt =
        dm === null ? null : new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])));
      if (
        dm === null ||
        dt === null ||
        dt.getUTCFullYear() !== Number(dm[1]) ||
        dt.getUTCMonth() !== Number(dm[2]) - 1 ||
        dt.getUTCDate() !== Number(dm[3])
      )
        fail(`${w}.consent.date`, "must be a real date YYYY-MM-DD");
      out.consent = {
        date: date as string,
        ref: ruleStr(`${w}.consent.ref`, c["ref"], 200),
      };
    }
    // §20.18, §20.24, §20.25, §20.30: one consent check for every consent network (retired entries no longer fetch)
    if (needsConsent(st.network) && status !== "retired" && out.consent === undefined) {
      const wording = CONSENT_WORDING[st.network];
      if (wording === undefined)
        throw new Error(`no consent wording for consent network ${st.network}`);
      const { what, sec } = wording;
      fail(
        w,
        `refused: ${st.network} needs the owner's recorded ${what} (consent: {date, ref}) before it is enabled or recorded (${sec})`,
      );
    }
    if (st.network === "nwac") {
      // §20.18 attribution: every place that names the source credits NWAC
      if (!out.name.startsWith("NWAC "))
        fail(`${w}.name`, 'must start with "NWAC " for network nwac (attribution, §20.18)');
      if (!/^https:\/\/nwac\.us\/weather\/stations\/[A-Za-z0-9_-]+$/.test(out.url))
        fail(
          `${w}.url`,
          "must be https://nwac.us/weather/stations/<slug> for network nwac (attribution, §20.18)",
        );
      if (out.day.ends_at > "09:00")
        fail(
          `${w}.day.ends_at`,
          "must be 09:00 or earlier for network nwac (the 13:00 slot must reach anchor + 120 min, §20.18)",
        );
      if (out.units !== "in")
        fail(`${w}.units`, "must be in for network nwac (the series is in inches)");
    }
    if (st.network === "lwd-bayern") {
      // §20.24 attribution and limits
      if (!out.name.startsWith("Lawinenwarndienst Bayern "))
        fail(
          `${w}.name`,
          'must start with "Lawinenwarndienst Bayern " for network lwd-bayern (attribution, §20.24)',
        );
      if (out.publisher !== LWD_BAYERN_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${LWD_BAYERN_PUBLISHER}" for network lwd-bayern (attribution, §20.24)`,
        );
      if (!out.url.startsWith("https://lawinenwarndienst.bayern.de/"))
        fail(
          `${w}.url`,
          "must start with https://lawinenwarndienst.bayern.de/ for network lwd-bayern (attribution, §20.24)",
        );
      if (out.day.ends_at > "09:00")
        fail(
          `${w}.day.ends_at`,
          "must be 09:00 or earlier for network lwd-bayern (the 13:00 slot must reach anchor + 120 min, §20.24)",
        );
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network lwd-bayern (the series is in centimetres)");
      if (out.tz !== "Europe/Berlin")
        fail(`${w}.tz`, "must be Europe/Berlin for network lwd-bayern (§20.24)");
    }
    if (st.network === "arpav") {
      // §20.25 attribution (CC BY 4.0 with the owner's consent) and limits
      if (!out.name.startsWith("ARPAV "))
        fail(`${w}.name`, 'must start with "ARPAV " for network arpav (attribution, §20.25)');
      if (out.publisher !== ARPAV_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${ARPAV_PUBLISHER}" for network arpav (attribution, §20.25)`,
        );
      if (!out.url.startsWith("https://www.arpa.veneto.it/"))
        fail(
          `${w}.url`,
          "must start with https://www.arpa.veneto.it/ for network arpav (attribution, §20.25)",
        );
      if (out.day.ends_at > "09:00")
        fail(
          `${w}.day.ends_at`,
          "must be 09:00 or earlier for network arpav (the 13:00 slot must reach anchor + 120 min, §20.25)",
        );
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network arpav (the series is in centimetres)");
      if (out.tz !== "Europe/Rome")
        fail(`${w}.tz`, "must be Europe/Rome for network arpav (§20.25)");
    }
    if (st.network === "avalanche-canada") {
      // §20.30 attribution and limits
      if (!out.name.startsWith("Avalanche Canada "))
        fail(
          `${w}.name`,
          'must start with "Avalanche Canada " for network avalanche-canada (attribution, §20.30)',
        );
      if (out.publisher !== AVALANCHE_CANADA_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${AVALANCHE_CANADA_PUBLISHER}" for network avalanche-canada (attribution, §20.30)`,
        );
      if (!out.url.startsWith("https://avalanche.ca/"))
        fail(
          `${w}.url`,
          "must start with https://avalanche.ca/ for network avalanche-canada (attribution, §20.30)",
        );
      if (out.day.ends_at > "08:00" || out.day.ends_at < "03:00")
        fail(
          `${w}.day.ends_at`,
          "must be between 03:00 and 08:00 for network avalanche-canada (the 13:00 retry's 36 h window must still hold the previous day's whole anchor window, §20.30)",
        );
      if (out.units !== "cm")
        fail(
          `${w}.units`,
          "must be cm for network avalanche-canada (snowHeight is in centimetres)",
        );
      if (!AVALANCHE_CANADA_TZ.includes(out.tz))
        fail(
          `${w}.tz`,
          `must be one of ${AVALANCHE_CANADA_TZ.join(", ")} for network avalanche-canada (§20.30)`,
        );
    }
    if (st.network === "suedtirol-meteo") {
      // §20.21 attribution (CC0 data, credited anyway) and limits
      if (!out.name.startsWith("Südtirol Meteo "))
        fail(`${w}.name`, 'must start with "Südtirol Meteo " for network suedtirol-meteo (§20.21)');
      if (out.publisher !== "Provincia autonoma di Bolzano - Ufficio Idrografico")
        fail(
          `${w}.publisher`,
          'must be exactly "Provincia autonoma di Bolzano - Ufficio Idrografico" for network suedtirol-meteo (§20.21)',
        );
      if (!out.url.startsWith("https://meteo.provincia.bz.it/"))
        fail(
          `${w}.url`,
          "must start with https://meteo.provincia.bz.it/ for network suedtirol-meteo (§20.21)",
        );
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network suedtirol-meteo (the series is in centimetres)");
      if (out.tz !== "Europe/Rome")
        fail(`${w}.tz`, "must be Europe/Rome for network suedtirol-meteo (§20.21)");
    }
    if (st.network === "geosphere-tawes") {
      // §20.20 attribution (CC BY 4.0): every place that names the source credits GeoSphere Austria
      if (!out.name.startsWith("GeoSphere TAWES "))
        fail(
          `${w}.name`,
          'must start with "GeoSphere TAWES " for network geosphere-tawes (§20.20)',
        );
      if (out.publisher !== "GeoSphere Austria")
        fail(`${w}.publisher`, 'must be exactly "GeoSphere Austria" for network geosphere-tawes');
      if (!out.url.startsWith("https://data.hub.geosphere.at/"))
        fail(
          `${w}.url`,
          "must start with https://data.hub.geosphere.at/ for network geosphere-tawes (§20.20)",
        );
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network geosphere-tawes (the series is in cm)");
    }
    if (e["placement_waiver"] !== undefined)
      out.placement_waiver = parseWaiver(`${w}.placement_waiver`, e["placement_waiver"]);
    if (depthGain && st.network === "nrcs-snotel" && st.data_tz === undefined)
      fail(
        `${w}.station.data_tz`,
        "missing key data_tz (required for an nrcs-snotel DEPTH_GAIN entry)",
      );
    if (depthGain && st.network === "eccc-swob") {
      if (st.data_tz === undefined)
        fail(
          `${w}.station.data_tz`,
          "missing key data_tz (required for an eccc-swob DEPTH_GAIN entry)",
        );
      if (st.msc_id === undefined)
        fail(
          `${w}.station.msc_id`,
          "missing key msc_id (required for an eccc-swob DEPTH_GAIN entry)",
        );
    }
    // D21 rules (docs/oracle.md §3.1 rules 1-3 and 5)
    if (kind !== "station") fail(`${w}.kind`, "a D21 entry needs kind: station");
    if (!history) fail(`${w}.history`, "a D21 station needs history: true");
    if (!depthGain && DEPTH_ONLY_NETWORKS.includes(st.network))
      fail(`${w}.station.network`, `network ${st.network} is only for DEPTH_GAIN entries`);
    const pin = NETWORKS[st.network];
    if (!(pin.hosts ?? [pin.host]).includes(endpoint.host))
      fail(
        `${w}.endpoint`,
        `network ${st.network} is pinned to host ${(pin.hosts ?? [pin.host]).join(" or ")}`,
      );
    if (depthGain && settlement === "auto") {
      // §20.14.1: only the three depth networks; the endpoint is the exact form the recorder fetches (R12)
      if (!DEPTH_ONLY_NETWORKS.includes(st.network))
        fail(
          `${w}.station.network`,
          `network ${st.network} has no depth engine (auto DEPTH_GAIN: ${DEPTH_ONLY_NETWORKS.join(", ")})`,
        );
      if (st.network === "nrcs-snotel" && !/^\d{1,6}:[A-Z]{2}:SNTL$/.test(st.station_id))
        fail(
          `${w}.station.station_id`,
          "must be <number>:<STATE>:SNTL for an auto nrcs-snotel entry",
        );
      if (st.network === "jma-amedas" && !/^\d{4,6}$/.test(st.station_id))
        fail(`${w}.station.station_id`, "must be 4-6 digits for an auto jma-amedas entry");
      if (
        allowedHosts.length !== 1 ||
        allowedHosts[0] !== (pin.hosts === undefined ? pin.host : endpoint.host)
      )
        fail(
          `${w}.allowed_hosts`,
          `must be exactly [${pin.hosts === undefined ? pin.host : endpoint.host}] for an auto DEPTH_GAIN entry`,
        );
      if (st.network === "nrcs-snotel") {
        const want = `https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/${st.station_id}%7Cid=%22%22%7Cname/-48,0/SNWD::value`;
        if (endpoint.url !== want)
          fail(`${w}.endpoint`, `an nrcs-snotel depth endpoint must be exactly ${want}`);
      } else if (st.network === "jma-amedas") {
        const want = `https://www.jma.go.jp/bosai/amedas/data/point/${st.station_id}/YYYYMMDD_HH.json`;
        if (endpoint.url !== want)
          fail(`${w}.endpoint`, `a jma-amedas endpoint must be exactly ${want}`);
      }
    }
    if (st.network === "eccc-swob") {
      const want = `https://dd.weather.gc.ca/today/observations/swob-ml/YYYYMMDD/${st.station_id}/YYYY-MM-DD-HH00-${st.station_id}-AUTO-swob.xml`;
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `an eccc-swob endpoint must be exactly ${want}`);
    }
    if (st.network === "bc-asws") {
      // §20.26: the one shared endpoint, host, attribution (OGL-BC 2.0), lag
      if (endpoint.url !== BC_ASWS_ENDPOINT)
        fail(`${w}.endpoint`, `a bc-asws endpoint must be exactly ${BC_ASWS_ENDPOINT}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "www.env.gov.bc.ca")
        fail(`${w}.allowed_hosts`, "must be exactly [www.env.gov.bc.ca] for network bc-asws");
      if (!out.name.startsWith("BC ASWS "))
        fail(`${w}.name`, 'must start with "BC ASWS " for network bc-asws (attribution, §20.26)');
      if (out.publisher !== BC_ASWS_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${BC_ASWS_PUBLISHER}" for network bc-asws (attribution, §20.26)`,
        );
      if (!out.url.startsWith(BC_ASWS_URL_PREFIX))
        fail(`${w}.url`, `must start with ${BC_ASWS_URL_PREFIX} for network bc-asws (§20.26)`);
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network bc-asws (the series is in centimetres)");
      if (status !== "retired" && settlement === "auto" && (out.publish_lag_min ?? 0) < 180)
        fail(
          `${w}.publish_lag_min`,
          "must be at least 180 for network bc-asws (readings arrive 1-2 h late, §20.26)",
        );
    }
    if (st.network === "swob-bc-tran") {
      // §20.27: the partner path, host, attribution
      const want = swobBcTranEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `a swob-bc-tran endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "dd.weather.gc.ca")
        fail(`${w}.allowed_hosts`, "must be exactly [dd.weather.gc.ca] for network swob-bc-tran");
      if (!out.name.startsWith("BC MoTI "))
        fail(
          `${w}.name`,
          'must start with "BC MoTI " for network swob-bc-tran (attribution, §20.27)',
        );
      if (out.publisher !== SWOB_BC_TRAN_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${SWOB_BC_TRAN_PUBLISHER}" for network swob-bc-tran (attribution, §20.27)`,
        );
      if (!out.url.startsWith("https://dd.weather.gc.ca/"))
        fail(`${w}.url`, "must start with https://dd.weather.gc.ca/ for network swob-bc-tran");
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network swob-bc-tran (snw_dpth is in centimetres)");
    }
    if (st.network === "slf-imis") {
      // §20.19: station code, endpoint, host and attribution (SLF terms: a visible reference to the source)
      if (!SLF_IMIS_CODE.test(st.station_id))
        fail(
          `${w}.station.station_id`,
          "must be an IMIS station code like WFJ2 (3-4 upper-case letters and a digit) for network slf-imis",
        );
      const want = slfImisEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `an slf-imis endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "measurement-api.slf.ch")
        fail(`${w}.allowed_hosts`, "must be exactly [measurement-api.slf.ch] for network slf-imis");
      if (!out.name.startsWith("SLF IMIS "))
        fail(`${w}.name`, 'must start with "SLF IMIS " for network slf-imis (attribution, §20.19)');
      if (out.publisher !== SLF_IMIS_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${SLF_IMIS_PUBLISHER}" for network slf-imis (attribution, §20.19)`,
        );
      if (!out.url.startsWith("https://www.slf.ch/"))
        fail(
          `${w}.url`,
          "must start with https://www.slf.ch/ for network slf-imis (attribution, §20.19)",
        );
      if (out.units !== "cm")
        fail(`${w}.units`, "must be cm for network slf-imis (HS is in centimetres)");
    }
    if (out.units === "m" && depthGain && st.network !== "meteofrance-obs")
      fail(`${w}.units`, "m is allowed only for network meteofrance-obs (§20.22)");
    if (st.network === "meteofrance-obs") {
      // §20.22: endpoint, host, tz, day and attribution (Meteo-France terms: credit "Source : Météo-France")
      const want = meteofranceObsEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `a meteofrance-obs endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "public-api.meteofrance.fr")
        fail(
          `${w}.allowed_hosts`,
          "must be exactly [public-api.meteofrance.fr] for network meteofrance-obs",
        );
      if (tz !== "Europe/Paris")
        fail(`${w}.tz`, "must be Europe/Paris for network meteofrance-obs (§20.22)");
      if (
        !/^(0\d|1\d|2[0-3]):00$/.test(out.day.ends_at) ||
        out.day.ends_at > "08:00" ||
        out.day.ends_at < "05:00"
      )
        fail(
          `${w}.day.ends_at`,
          "must be a whole hour from 05:00 to 08:00 for network meteofrance-obs (the 11:00 slot must reach anchor + 120 min: the hour 11:00 local is not published yet at 11:00, and the window must start after local midnight, §20.22)",
        );
      if (!out.name.startsWith(METEOFRANCE_OBS_NAME_PREFIX))
        fail(
          `${w}.name`,
          'must start with "Météo-France " for network meteofrance-obs (attribution, §20.22)',
        );
      if (out.publisher !== METEOFRANCE_OBS_PUBLISHER)
        fail(
          `${w}.publisher`,
          `must be exactly "${METEOFRANCE_OBS_PUBLISHER}" for network meteofrance-obs (attribution, §20.22)`,
        );
      if (!out.url.startsWith("https://meteo.data.gouv.fr/"))
        fail(
          `${w}.url`,
          "must start with https://meteo.data.gouv.fr/ for network meteofrance-obs (attribution, §20.22)",
        );
      if (out.units !== "m")
        fail(`${w}.units`, "must be m for network meteofrance-obs (sss is in metres)");
    }
    if (st.network === "nwac") {
      const want = nwacEndpointFor(st.nwac_id ?? 0);
      if (endpoint.url !== want) fail(`${w}.endpoint`, `an nwac endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "nwac.us")
        fail(`${w}.allowed_hosts`, "must be exactly [nwac.us] for network nwac");
    }
    if (st.network === "lwd-bayern") {
      const want = lwdBayernEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `an lwd-bayern endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "api-la-dok.bayern.de")
        fail(`${w}.allowed_hosts`, "must be exactly [api-la-dok.bayern.de] for network lwd-bayern");
    }
    if (st.network === "arpav") {
      const want = arpavEndpointFor(st.station_id);
      if (endpoint.url !== want) fail(`${w}.endpoint`, `an arpav endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "api.arpa.veneto.it")
        fail(`${w}.allowed_hosts`, "must be exactly [api.arpa.veneto.it] for network arpav");
    }
    if (st.network === "avalanche-canada") {
      const want = avalancheCanadaEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `an avalanche-canada endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "weather.prod.avalanche.ca")
        fail(
          `${w}.allowed_hosts`,
          "must be exactly [weather.prod.avalanche.ca] for network avalanche-canada",
        );
    }
    if (st.network === "lwd-smet") {
      // §20.23: one of the four exact endpoints of this station; the service gives the attribution rules
      const which = lwdSmetServiceOfEndpoint(endpoint.url);
      if (which === null || which.id !== st.station_id)
        fail(
          `${w}.endpoint`,
          `an lwd-smet endpoint must be exactly one of the four ${lwdSmetEndpointFor("tirol", st.station_id)} forms (tirol, vor, sbg, ooe) for the station_id`,
        );
      const c = LWD_SMET_SERVICES[which.service];
      // pricing files copy station.name and accept printable ASCII only (docs/pricing.md A11.3): umlauts as ue, oe, ae
      if (
        Array.from({ length: st.name.length }, (_, i) => st.name.charCodeAt(i)).some(
          (c) => c < 32 || c > 126,
        )
      )
        fail(
          `${w}.station.name`,
          "must be printable ASCII for network lwd-smet (write Zuers, Ulmerhuette: pricing files copy it, §20.23)",
        );
      if (allowedHosts.length !== 1 || allowedHosts[0] !== c.host)
        fail(
          `${w}.allowed_hosts`,
          `must be exactly [${c.host}] for an lwd-smet ${which.service} entry`,
        );
      if (!out.name.startsWith(c.namePrefix))
        fail(
          `${w}.name`,
          `must start with "${c.namePrefix}" for lwd-smet ${which.service} (attribution, §20.23)`,
        );
      if (out.publisher !== c.publisher)
        fail(
          `${w}.publisher`,
          `must be exactly "${c.publisher}" for lwd-smet ${which.service} (attribution, §20.23)`,
        );
      if (!out.url.startsWith(c.urlPrefix))
        fail(
          `${w}.url`,
          `must start with ${c.urlPrefix} for lwd-smet ${which.service} (attribution, §20.23)`,
        );
      if (out.units !== "cm")
        fail(
          `${w}.units`,
          "must be cm for network lwd-smet (the file's metres are converted by the reader)",
        );
      if (out.day.ends_at > "09:00")
        fail(
          `${w}.day.ends_at`,
          "must be 09:00 or earlier for network lwd-smet (the 13:00 slot must reach anchor + 120 min, §20.23)",
        );
    }
    if (st.network === "suedtirol-meteo") {
      const want = suedtirolEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `a suedtirol-meteo endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "geoservices.buergernetz.bz.it")
        fail(
          `${w}.allowed_hosts`,
          "must be exactly [geoservices.buergernetz.bz.it] for network suedtirol-meteo",
        );
    }
    if (st.network === "geosphere-tawes") {
      const want = tawesEndpointFor(st.station_id);
      if (endpoint.url !== want)
        fail(`${w}.endpoint`, `a geosphere-tawes endpoint must be exactly ${want}`);
      if (allowedHosts.length !== 1 || allowedHosts[0] !== "dataset.api.hub.geosphere.at")
        fail(
          `${w}.allowed_hosts`,
          "must be exactly [dataset.api.hub.geosphere.at] for network geosphere-tawes",
        );
    }
    if (out.parser !== undefined) {
      if (out.parser.engine !== pin.engine)
        fail(`${w}.parser.engine`, `network ${st.network} needs the engine ${pin.engine}`);
      const allowedExtract =
        st.network === "meteofrance" ? ["field", "flag", "flag_ok"] : ["field"];
      for (const k of Object.keys(extract))
        if (!allowedExtract.includes(k))
          fail(`${w}.parser.extract`, `key ${k} is not allowed for network ${st.network}`);
      if (extract["field"] !== pin.field)
        fail(
          `${w}.parser.extract.field`,
          `network ${st.network} allows only the field ${pin.field}`,
        );
      if (st.network === "meteofrance") {
        const ok = extract["flag"] === "QHNEIGEF";
        const fo = extract["flag_ok"];
        if (!ok || !Array.isArray(fo) || fo.length !== 2 || fo[0] !== 0 || fo[1] !== 1)
          fail(`${w}.parser.extract`, "meteofrance needs flag: QHNEIGEF and flag_ok: [0, 1]");
      }
    }
    const rLat = out.resort_lat ?? 0;
    const rLon = out.resort_lon ?? 0;
    const km = greatCircleKm(rLat, rLon, st.lat, st.lon);
    const wr = out.placement_waiver?.rules ?? [];
    const waivedDistance = wr.includes("distance");
    const waivedElevation = wr.includes("elevation");
    if (km > (waivedDistance ? WAIVER_MAX_KM : MAX_STATION_KM))
      fail(
        `${w}.station.distance_km`,
        waivedDistance
          ? `the station is ${km.toFixed(3)} km from the resort (hard ceiling ${WAIVER_MAX_KM.toFixed(0)} km even with a waiver)`
          : `the station is ${km.toFixed(3)} km from the resort (max ${MAX_STATION_KM.toFixed(1)} without a placement_waiver for distance)`,
      );
    if (Math.abs(st.distance_km - km) > DISTANCE_TOLERANCE_KM)
      fail(
        `${w}.station.distance_km`,
        `declared ${st.distance_km} km but the computed distance is ${km.toFixed(3)} km`,
      );
    if (rLat === st.lat && rLon === st.lon && st.distance_km > 0)
      fail(
        `${w}.station.distance_km`,
        "resort and station coordinates are equal but the distance is > 0",
      );
    const base = out.resort_base_m ?? 0;
    const top = out.resort_top_m ?? 0;
    if (depthGain) {
      // §20.12: resort_base_m - 300 .. resort_top_m + 300, else an owner placement_waiver
      const lo = waivedElevation ? base - WAIVER_ELEV_M : base - BASE_VILLAGE_MARGIN_M;
      const hi = waivedElevation ? top + WAIVER_ELEV_M : top + 300;
      if (st.elevation_m < lo || st.elevation_m > hi)
        fail(
          `${w}.station.elevation_m`,
          waivedElevation
            ? "outside resort_base_m - 1000 .. resort_top_m + 1000 (hard ceiling)"
            : "outside resort_base_m - 300 .. resort_top_m + 300 (needs a placement_waiver for elevation)",
        );
    } else {
      // 2026-12-03: the HN station band is the same as depth: base - 300 .. top + 300
      const lo = waivedElevation ? base - WAIVER_ELEV_M : base - 300;
      const hi = waivedElevation ? top + WAIVER_ELEV_M : top + 300;
      if (st.elevation_m < lo || st.elevation_m > hi)
        fail(
          `${w}.station.elevation_m`,
          waivedElevation
            ? "outside resort_base_m - 1000 .. resort_top_m + 1000 (hard ceiling)"
            : "outside resort_base_m - 300 .. resort_top_m + 300 (needs a placement_waiver for elevation)",
        );
    }
    try {
      if (depthGain) depthResort(out.resort, st.name, st.elevation_m);
      else d21Resort(out.resort, st.name);
    } catch (err) {
      fail(`${w}.resort`, (err as Error).message);
    }
  }

  if (e["fetch_at"] !== undefined) {
    const f = strList(`${w}.fetch_at`, e["fetch_at"], false);
    if (f.length < 1 || f.length > 2 || new Set(f).size !== f.length)
      fail(`${w}.fetch_at`, "must have 1-2 distinct entries");
    for (const x of f) if (!HH_MM_Z.test(x)) fail(`${w}.fetch_at`, `${x} is not HH:MMZ`);
    out.fetch_at = f;
  }
  return out;
}

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** sha256 hex of a raw YAML entry's frozen fields (not the parser: see parserHash), defaults applied. */
export function lockHash(entry: unknown): string {
  if (!isObj(entry)) throw new Error("config: lockHash needs a mapping");
  const report = isObj(entry["report"])
    ? { ...entry["report"], stamp_kind: entry["report"]["stamp_kind"] ?? "full" }
    : null;
  const nul = (k: string): unknown => entry[k] ?? null;
  const frozen = {
    id: entry["id"],
    kind: entry["kind"],
    name: entry["name"],
    url: entry["url"],
    publisher: entry["publisher"],
    listing: nul("listing"),
    metric: entry["metric"],
    tz: entry["tz"],
    day: entry["day"],
    report,
    units: entry["units"],
    decimal_comma: entry["decimal_comma"] ?? false,
    encoding: entry["encoding"] ?? "utf8",
    markers: entry["markers"],
    named_by_resort: entry["named_by_resort"] ?? true,
    station: nul("station"),
    history: entry["history"] ?? false,
    publish_lag_min: nul("publish_lag_min"),
    resort: entry["resort"],
    region: entry["region"],
    resort_lat: nul("resort_lat"),
    resort_lon: nul("resort_lon"),
    resort_base_m: nul("resort_base_m"),
    resort_top_m: nul("resort_top_m"),
    endpoint: entry["endpoint"],
    settlement: entry["settlement"],
    max_daily_mm: entry["max_daily_mm"] ?? 2000,
    backup_id: nul("backup_id"),
    // only present for a DEPTH_GAIN entry: the hash of every other entry stays as it was
    ...(entry["max_hs_mm"] === undefined ? {} : { max_hs_mm: entry["max_hs_mm"] }),
    // §20.17: only present with a floor: the hash of every other entry stays as it was
    ...(entry["depth_floor_mm"] === undefined ? {} : { depth_floor_mm: entry["depth_floor_mm"] }),
    // §20.15: only present on a hybrid source: the hash of every other entry stays as it was
    ...(entry["hand_fallback"] === undefined ? {} : { hand_fallback: entry["hand_fallback"] }),
    // §20.12: only present with a waiver: the hash of every other entry stays as it was
    ...(entry["placement_waiver"] === undefined
      ? {}
      : { placement_waiver: entry["placement_waiver"] }),
    // §20.18: only present with a consent: the hash of every other entry stays as it was
    ...(entry["consent"] === undefined ? {} : { consent: entry["consent"] }),
  };
  return sha256(canonical(frozen));
}

export interface LockEntry {
  sha256: string;
  parser_hash: string | null;
}

function readLock(lockPath: string, needed: boolean): Map<number, LockEntry> {
  let text: string;
  try {
    text = readFileSync(lockPath, "utf8");
  } catch (err) {
    if (!needed && (err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    return fail("lock", `cannot read ${lockPath}`);
  }
  return parseLockText(text);
}

/** Parse the text of a sources.lock.json (strict: exactly {sha256, parser_hash} per entry). */
export function parseLockText(text: string): Map<number, LockEntry> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail("lock", "not valid JSON");
  }
  const l = obj("lock", json, ["version", "entries"], ["version", "entries"]);
  if (l["version"] !== 1) fail("lock", "version must be 1");
  if (!isObj(l["entries"])) fail("lock", "entries must be a mapping");
  const out = new Map<number, LockEntry>();
  for (const [k, v] of Object.entries(l["entries"])) {
    if (!/^(0|[1-9][0-9]*)$/.test(k)) fail("lock", `bad id ${k}`);
    const x = obj(`lock.entries.${k}`, v, ["sha256", "parser_hash"], ["sha256", "parser_hash"]);
    const hex = (f: string, val: unknown): string => {
      if (typeof val !== "string" || !/^[0-9a-f]{64}$/.test(val))
        return fail(`lock.entries.${k}.${f}`, "must be 64 lowercase hex");
      return val;
    };
    out.set(Number(k), {
      sha256: hex("sha256", x["sha256"]),
      parser_hash: x["parser_hash"] === null ? null : hex("parser_hash", x["parser_hash"]),
    });
  }
  return out;
}

/** Parse the YAML text: plain scalars, sequences and mappings only; any warning is an error. */
export function parseYamlPlain(yamlText: string): unknown {
  const doc = parseDocument(yamlText);
  const err = doc.errors[0];
  if (err !== undefined) return fail("sources.yaml", `YAML error: ${err.message}`);
  const warn = doc.warnings[0];
  if (warn !== undefined) return fail("sources.yaml", `YAML warning: ${warn.message}`);
  if (doc.directives.yaml.explicit) return fail("sources.yaml", "YAML directive is not allowed");
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) return fail("sources.yaml", "YAML alias is not allowed");
      const tag = (node as { tag?: string }).tag;
      if (tag !== undefined && tag !== "")
        return fail("sources.yaml", `YAML tag ${tag} is not allowed`);
      return undefined;
    },
  });
  return doc.toJS();
}

/** The sha256 of the canonical JSON of a raw `parser` block, or null for a manual entry. */
export function parserHash(rawEntry: unknown): string | null {
  const parser = isObj(rawEntry) ? rawEntry["parser"] : undefined;
  return parser === undefined ? null : sha256(canonical(parser));
}

/** Validate sources.yaml text with every loader rule except the lock file. */
export function parseSourcesText(yamlText: string): {
  entries: Map<number, SourceEntry>;
  raws: Map<number, unknown>;
} {
  const top = obj(
    "sources.yaml",
    parseYamlPlain(yamlText),
    ["version", "sources"],
    ["version", "sources"],
  );
  if (top["version"] !== 1) fail("sources.yaml", "version must be 1");
  if (!Array.isArray(top["sources"])) fail("sources.yaml", "sources must be a list");
  const rawList: unknown[] = top["sources"];

  const entries = new Map<number, SourceEntry>();
  const raws = new Map<number, unknown>();
  const keys = new Set<string>();
  rawList.forEach((raw, i) => {
    const e = parseEntry(raw, i);
    if (entries.has(e.id)) fail(`source ${e.id}`, "duplicate id");
    if (keys.has(e.key)) fail(`source ${e.id}`, `duplicate key ${e.key}`);
    keys.add(e.key);
    entries.set(e.id, e);
    raws.set(e.id, raw);
  });

  // §20.20: one host, one rate limit (240 requests per hour for the whole server): both GeoSphere networks count
  let geosphere = 0;
  for (const e of entries.values())
    if (
      (e.station?.network === "geosphere-tawes" || e.station?.network === "geosphere") &&
      e.status !== "retired"
    )
      geosphere++;
  if (geosphere > GEOSPHERE_MAX_ENTRIES)
    fail(
      "sources.yaml",
      `${geosphere.toString()} enabled or recording geosphere and geosphere-tawes entries; at most ${GEOSPHERE_MAX_ENTRIES.toString()} together (§20.20)`,
    );
  let avcan = 0;
  for (const e of entries.values())
    if (e.station?.network === "avalanche-canada" && e.status !== "retired") avcan++;
  if (avcan > AVALANCHE_CANADA_MAX_ENTRIES)
    fail(
      "sources.yaml",
      `${avcan.toString()} enabled or recording avalanche-canada entries; at most ${AVALANCHE_CANADA_MAX_ENTRIES.toString()} (the consent covers 5-10 stations, §20.30)`,
    );
  // §20.18, §20.23-§20.25, §20.30: the publisher's consent is "a few requests per hour" per station. The display recorder fetches
  // every enabled or recording DEPTH_GAIN source, auto and manual alike, and the checkers fetch the auto ones, so a manual
  // entry and its auto twin on one station would double the requests. So lwd-bayern, arpav, lwd-smet and avalanche-canada have ONE
  // non-retired entry per station whatever the settlement kind (lwd-smet: per service, the same id under two services
  // is two stations). nwac keeps its older rule of one per station and settlement kind (its auto twins, §20.18).
  const live = new Map<string, number>();
  for (const e of entries.values()) {
    const s = e.station;
    if (
      s === undefined ||
      e.status === "retired" ||
      (!needsConsent(s.network) && s.network !== "meteofrance-obs")
    )
      continue;
    const service =
      s.network === "lwd-smet" ? (lwdSmetServiceOfEndpoint(e.endpoint)?.service ?? "?") : null;
    // meteofrance-obs (§20.22): like nwac, a manual entry and its auto twin may share a station, nothing else (every
    // entry of a station costs its own calls: the per-source request cap counts per entry)
    const perKind = s.network === "nwac" || s.network === "meteofrance-obs";
    const k = [s.network, service, s.station_id, perKind ? e.settlement : null]
      .filter((x) => x !== null)
      .join(":");
    const other = live.get(k);
    if (other !== undefined)
      fail(
        `source ${e.id}`,
        perKind
          ? `station ${s.network}:${s.station_id} is already used by source ${other} (settlement ${e.settlement}): one non-retired source per station and settlement kind for ${s.network} (§20.18, §20.22)`
          : `station ${s.network}:${s.station_id}${service === null ? "" : ` (${service})`} is already used by source ${other}: one non-retired source per station, whatever the settlement kind, for a consent network (§20.23, §20.24, §20.25, §20.30)`,
      );
    live.set(k, e.id);
  }

  // backup_id (D22, §4.7, backup status rules)
  for (const e of entries.values()) {
    if (e.backup_id === undefined || e.backup_id === null) continue;
    const w = `source ${e.id}.backup_id`;
    if (e.status === "recording") fail(w, "a backup needs an enabled or retired primary");
    const b = entries.get(e.backup_id);
    if (b === undefined) fail(w, `entry ${e.backup_id} does not exist`);
    if (b.id === e.id) fail(w, "must differ from id");
    if (b.backup_id !== undefined && b.backup_id !== null)
      fail(w, "the backup has a backup_id of its own");
    if (b.metric !== e.metric) fail(w, "the backup has another metric");
    if (b.settlement !== e.settlement)
      fail(w, "the backup needs the same settlement as its primary");
    if (b.resort !== e.resort) fail(w, "the backup is for another resort");
    if (e.status === "enabled" && b.status !== "enabled")
      fail(w, "the backup must be enabled while its primary is enabled");
    if (b.status === "recording") fail(w, "the backup must be enabled or retired");
    if (e.history !== true || b.history !== true) fail(w, "both entries need history: true");
    if (b.day.tz !== e.day.tz || b.day.ends_at !== e.day.ends_at || b.day.label !== e.day.label)
      fail(w, "both entries need the same measuring day");
  }

  // fetch_at: required for station files with history, forbidden otherwise (D24)
  for (const e of entries.values()) {
    // an auto DEPTH_GAIN entry is on the anchor schedule instead (§20.14.1 R3, checked in parseEntry)
    const wants =
      e.kind === "station" &&
      e.history === true &&
      e.settlement === "auto" &&
      e.metric !== "DEPTH_GAIN";
    if (wants && e.fetch_at === undefined)
      fail(`source ${e.id}.fetch_at`, "missing key fetch_at (required for a station with history)");
    if (!wants && e.fetch_at !== undefined)
      fail(`source ${e.id}.fetch_at`, "only allowed for an auto station with history");
  }

  return { entries, raws };
}

export function loadSources(sourcesPath: string, lockPath: string): Map<number, SourceEntry> {
  const { entries, raws } = parseSourcesText(readFileSync(sourcesPath, "utf8"));
  // lock file (§3.9 frozen fields)
  const locked = [...entries.values()].filter((e) => e.status !== "recording");
  const lock = readLock(lockPath, locked.length > 0);
  for (const id of lock.keys()) {
    const e = entries.get(id);
    if (e === undefined) fail("lock", `locked source ${id} is missing from sources.yaml`);
    if (e.status === "recording") fail("lock", `source ${id} is recording but locked`);
  }
  for (const e of locked) {
    const l = lock.get(e.id);
    if (l === undefined) fail(`source ${e.id}`, "enabled or retired but not in the lock file");
    if (lockHash(raws.get(e.id)) !== l.sha256)
      fail(`source ${e.id}`, "a frozen field changed (sha256 differs from the lock)");
    const ph = parserHash(raws.get(e.id));
    if (ph === null && l.parser_hash !== null)
      fail(`source ${e.id}`, "a manual entry needs parser_hash null in the lock (parser_hash)");
    if (ph !== null && l.parser_hash === null)
      fail(`source ${e.id}`, "an auto entry needs a parser_hash in the lock (parser_hash)");
    if (ph !== l.parser_hash)
      fail(`source ${e.id}`, "the frozen parser block changed (parser_hash differs from the lock)");
  }
  return entries;
}
