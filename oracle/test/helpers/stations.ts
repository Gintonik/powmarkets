// Shared inputs for the §21 fast-station-setup tests (docs/oracle.md §21; decisions D54–D59).
// Written from the spec only, before the code exists.
//
// ASSUMED INTERFACE (where §21 names no function, these names are the test-engineer's choice):
//   oracle/src/stations.ts (named in §21.4):
//     loadFormats(dir: string): Map<string, StationFormat>   keyed by "<name>@<rev>"; throws an Error whose
//                                                              message names the file and the reason
//     checkBookmark(bytes: Uint8Array, ctx: BookmarkCtx)
//        -> { ok: true; bookmark; sha256 } | { ok: false; reason: <a §21.4 sync-stations reason>; detail }
//     stationEntry(format, bookmark): SourceEntry              (named in §21.4)
//     urlProblem(text: string, hosts: readonly string[]): null | { rule: 1..7; detail: string }
//     (assumed) depthCrossCheck(readings: {at_ms, mm}[], stated: {at_ms, mm})
//        -> { ok: true; reading: {at_ms, mm} } | { ok: false; reason: "pick_unverifiable" | "pick_mismatch"; detail }
//     (assumed) setupText({ format: "<name>@<rev>", format_sha256, bookmark_sha256 }): string   (§21.8 item 4)
//     (assumed) expandUrls(template, { id, tz, now_ms }): string[]   §21.12a item 12: {id}, {id_lower}, {id_upper},
//        and {block3h} = the 3-hour block stamp YYYYMMDD_HH in `tz`; a template with {block3h} gives the current AND
//        the previous block (two URLs), without it one URL.
//   Depth formats reuse the settlement readers (§21.12a item 12). Their engine ids are not named by the spec; assumed
//   `depth-nrcs-snotel@1` (depth-readers.ts snotelHourlyCsv) and `depth-jma-amedas@1` (jmaAmedasPoint), registered
//   so a format can name them, with the D21-style extract `{field}` (SNWD / snow).
//   The `{block3h}` placeholder stays literal in a bookmark's data_url (the bookmark cannot hold one expansion):
//   assumed; see the ambiguities in the report.
//   BookmarkCtx (assumed): { file, formats, sourceIds, retired, regions, accepted, settleHashes } (see below).
//   A StationFormat exposes at least the YAML keys (name, rev, hosts, page_hosts, ...).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { FIXTURES } from "./paths.ts";
import { makeTmpDir } from "./tmp.ts";

export const sha256 = (b: Uint8Array | string): string =>
  createHash("sha256")
    .update(typeof b === "string" ? Buffer.from(b, "utf8") : b)
    .digest("hex");

export const LABEL_DISPLAY = "unverified station, display only";
export const LABEL_SETTLE = "settlement station, display copy";

/** The §21.4 `sync-stations` refusal reasons. */
export const REASONS = [
  "name",
  "json",
  "schema",
  "id",
  "format",
  "network",
  "station_id",
  "url",
  "host",
  "data_url",
  "tz",
  "region",
  "distance",
  "duplicate",
  "status",
  "robots",
  "cap",
] as const;
export type Reason = (typeof REASONS)[number];

// ---------------------------------------------------------------- haversine (§3.9: R = 6371.0088 km)

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const dLat = r(lat2 - lat1);
  const dLon = r(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(a));
}
export const round2 = (x: number): number => Math.round(x * 100) / 100;

// ---------------------------------------------------------------- formats (§21.1)

export type Obj = Record<string, unknown>;

export const SNOTEL_HOST = "wcc.sc.egov.usda.gov";
/** §21.12a item 12: the NRCS Report Generator hourly CSV of the last 48 h (as sources.yaml id 410). */
export const SNOTEL_DATA_URL =
  "https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/{id}%7Cid=%22%22%7Cname/-48,0/SNWD::value";
export const SNOTEL_PAGE_URL =
  "https://wcc.sc.egov.usda.gov/reportGenerator/view/customSingleStationReport/hourly/start_of_period/{id}%7Cid=%22%22%7Cname/-48,0/SNWD::value";
/** The AWDB REST data API (used only by a generic json-path test format, never by `snotel`). */
export const AWDB_DATA_URL =
  "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets={id}&elements=SNWD&duration=HOURLY&periodRef=END&returnFlags=false";

/** US SNOTEL through the NRCS Report Generator hourly CSV: snow depth SNWD, inches, local standard time. */
export function snotelFormat(over: Obj = {}): Obj {
  return {
    version: 1,
    name: "snotel",
    rev: 1,
    title: "US SNOTEL (NRCS), hourly snow depth",
    networks: ["NRCS SNOTEL", "SNOTEL"],
    measures: "depth",
    engine: "depth-nrcs-snotel@1",
    extract: { field: "SNWD" },
    station_id: { pattern: "^[0-9]{1,5}:[A-Z]{2}:SNTL$", max_len: 16 },
    hosts: [SNOTEL_HOST],
    data_url: SNOTEL_DATA_URL,
    page_url: SNOTEL_PAGE_URL,
    page_hosts: [SNOTEL_HOST, "www.nrcs.usda.gov"],
    metadata: null,
    units: "in",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    max_mm: 8000,
    time: { payload: "station_fixed" },
    anchor_tz: [
      "America/Denver",
      "America/Boise",
      "America/Los_Angeles",
      "America/Phoenix",
      "America/Anchorage",
    ],
    schedule: { every_min: 60 },
    settle_ok: false,
    ...over,
  };
}

export const SLF_HOST = "measurement-api.slf.ch";
/** SLF IMIS stations: half-hourly measured snow height HS (cm), timestamps with an offset. */
export function slfFormat(over: Obj = {}): Obj {
  return {
    version: 1,
    name: "slf-imis",
    rev: 1,
    title: "SLF IMIS automatic stations, measured snow height",
    networks: ["SLF IMIS", "IMIS"],
    measures: "depth",
    engine: "json-path@1",
    extract: {
      value: { path: "$[0].HS", type: "number" },
      stamp: { path: "$[0].measure_date", format: "YYYY-MM-DD[T]HH:mm:ssZZ" },
      anchors: { "$[0].station_code": "{id}" },
    },
    report: { field: "value", stamp: "stamp" },
    station_id: { pattern: "^[A-Z]{3}[0-9]$", max_len: 4 },
    hosts: [SLF_HOST],
    data_url: "https://measurement-api.slf.ch/public/api/imis/station/{id_upper}/measurements",
    page_url: null,
    page_hosts: ["www.slf.ch"],
    metadata: null,
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: ["null"], not_final: [] },
    max_mm: 8000,
    time: { payload: "offset" },
    anchor_tz: ["Europe/Zurich"],
    schedule: { every_min: 30 },
    settle_ok: false,
    ...over,
  };
}

/** MeteoSwiss manual stations (ogd-nime): dated daily new snow hns000d0, a network code engine. */
export function nimeFormat(over: Obj = {}): Obj {
  return {
    version: 1,
    name: "meteoswiss-nime",
    rev: 1,
    title: "MeteoSwiss manual stations, daily new snow",
    networks: ["MeteoSwiss", "MeteoSwiss NIME"],
    measures: "new_snow",
    engine: "meteoswiss-nime@1",
    extract: { field: "hns000d0" },
    station_id: { pattern: "^[A-Z0-9]{3,5}$", max_len: 5 },
    hosts: ["data.geo.admin.ch"],
    data_url:
      "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/{id_lower}/ogd-nime_{id_lower}_d_recent.csv",
    page_url: null,
    page_hosts: ["www.meteoswiss.admin.ch"],
    metadata: null,
    units: "cm",
    decimal_comma: false,
    encoding: "latin1",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    max_mm: 2000,
    time: { payload: "utc" },
    day: { tz: "UTC", ends_at: "06:00", label: "start" },
    anchor_tz: ["Europe/Zurich"],
    schedule: { fetch_at: ["08:30Z", "12:30Z"] },
    settle_ok: false,
    ...over,
  };
}

/**
 * §21.12a item 9: a metadata block `{url, engine, extract}`; the extract uses the engine's path syntax and yields
 * name, lat, lon and elevation_m (field shape `{path, type}` as the json-path value extract: assumed), the station
 * id compared through an anchor.
 */
export const SLF_META = {
  url: "https://measurement-api.slf.ch/public/api/imis/stations/{id_upper}",
  engine: "json-path@1",
  extract: {
    name: { path: "$.label", type: "string" },
    lat: { path: "$.lat", type: "number" },
    lon: { path: "$.lon", type: "number" },
    elevation_m: { path: "$.elevation", type: "number" },
    anchors: { "$.code": "{id}" },
  },
};
export const slfMetaFormat = (over: Obj = {}): Obj =>
  slfFormat({ metadata: structuredClone(SLF_META), ...over });

/** An SLF IMIS station-list entry for one station (the metadata answer). */
export function slfStationBody(
  o: { code?: string; label?: string; lat?: number; lon?: number; elevation?: number } = {},
): string {
  return JSON.stringify({
    code: o.code ?? "ZER2",
    label: o.label ?? "Gornergrat",
    lat: o.lat ?? 45.984,
    lon: o.lon ?? 7.785,
    elevation: o.elevation ?? 2700,
    type: "SNOW_FLAT",
    canton_code: "VS",
  });
}

export const JMA_HOST = "www.jma.go.jp";
export const JMA_DATA_URL = "https://www.jma.go.jp/bosai/amedas/data/point/{id}/{block3h}.json";
/** JMA AMeDAS through the bosai point JSON, 3-hour blocks in JST (§21.12a item 12, as sources.yaml id 411). */
export function jmaFormat(over: Obj = {}): Obj {
  return {
    version: 1,
    name: "jma-amedas",
    rev: 1,
    title: "JMA AMeDAS automatic stations, snow depth",
    networks: ["JMA AMeDAS", "AMeDAS"],
    measures: "depth",
    engine: "depth-jma-amedas@1",
    extract: { field: "snow" },
    station_id: { pattern: "^[0-9]{5}$", max_len: 6 },
    hosts: [JMA_HOST],
    data_url: JMA_DATA_URL,
    page_url: null,
    page_hosts: [JMA_HOST],
    metadata: null,
    units: "cm",
    max_mm: 8000,
    time: { payload: "network_fixed", network_tz: "Asia/Tokyo" },
    anchor_tz: ["Asia/Tokyo"],
    schedule: { every_min: 30 },
    settle_ok: false,
    ...over,
  };
}

/** JMA AMeDAS Sounkyo 12471 for Kurodake (coordinates as sources.yaml id 411). */
export function jmaBookmark(over: Obj = {}): Obj {
  const lat = 43.7533;
  const lon = 142.93;
  return {
    v: 1,
    bookmark_id: 900301,
    format: "jma-amedas@1",
    station_id: "12471",
    name: "Sounkyo",
    network: "JMA AMeDAS",
    data_url: JMA_DATA_URL.replace("{id}", "12471"),
    page_url: null,
    lat,
    lon,
    elevation_m: 540,
    resort: "Kurodake",
    region: "Japan",
    resort_lat: 43.7262,
    resort_lon: 142.9551,
    distance_km: round2(haversineKm(lat, lon, 43.7262, 142.9551)),
    data_tz: null,
    anchor_tz: "Asia/Tokyo",
    metadata: {
      method: "manual",
      url: "https://www.jma.go.jp/bosai/amedas/const/amedastable.json",
      checked_at: "2026-12-01T10:00:00Z",
    },
    status: "display",
    source_id: null,
    from_pick: null,
    created_at: "2026-12-01T10:05:00Z",
    ...over,
  };
}

export const formatYaml = (o: Obj): string => stringify(o, { lineWidth: 0 });

/** Writes `<name>.yaml` files (name from the object unless given) into a fresh dir; returns the dir. */
export function writeFormats(
  formats: (Obj | { file: string; text: string })[] = [snotelFormat(), slfFormat(), nimeFormat()],
): string {
  const dir = makeTmpDir("pow-formats");
  for (const f of formats) {
    if ("file" in f && typeof f.file === "string" && typeof f.text === "string")
      writeFileSync(join(dir, f.file), f.text);
    else writeFileSync(join(dir, `${String((f as Obj).name)}.yaml`), formatYaml(f));
  }
  return dir;
}

// ---------------------------------------------------------------- bookmarks (§21.2)

/** Snowbird, UT (resort point of the §21.2 example). */
export const SNOWBIRD = { resort: "Snowbird", region: "Rockies", lat: 40.581, lon: -111.657 };

/** A SNOTEL station near a resort; distance recomputed. */
export function snotelBookmark(over: Obj = {}): Obj {
  const station = (over.station_id as string | undefined) ?? "766:UT:SNTL";
  const lat = (over.lat as number | undefined) ?? 40.56908;
  const lon = (over.lon as number | undefined) ?? -111.65848;
  const rlat = (over.resort_lat as number | undefined) ?? SNOWBIRD.lat;
  const rlon = (over.resort_lon as number | undefined) ?? SNOWBIRD.lon;
  const id = (over.bookmark_id as number | undefined) ?? 900001;
  return {
    v: 1,
    bookmark_id: id,
    format: "snotel@1",
    station_id: station,
    name: "Snowbird SNOTEL",
    network: "NRCS SNOTEL",
    data_url: SNOTEL_DATA_URL.replace("{id}", station),
    page_url: SNOTEL_PAGE_URL.replace("{id}", station),
    lat,
    lon,
    elevation_m: 2804,
    resort: SNOWBIRD.resort,
    region: SNOWBIRD.region,
    resort_lat: rlat,
    resort_lon: rlon,
    distance_km: round2(haversineKm(lat, lon, rlat, rlon)),
    data_tz: "Etc/GMT+7",
    anchor_tz: "America/Denver",
    metadata: {
      method: "manual",
      url: SNOTEL_PAGE_URL.replace("{id}", station),
      checked_at: "2026-12-01T10:00:00Z",
    },
    status: "display",
    source_id: null,
    from_pick: {
      storm_id: "ROCKIES-20261203-snowbird",
      run_time_utc: "2026-12-01T04:00:00Z",
      n: 1,
    },
    created_at: "2026-12-01T10:05:00Z",
    ...over,
  };
}

/** The A.10 example station (Gornergrat-area IMIS ZER2) for Zermatt. */
export function slfBookmark(over: Obj = {}): Obj {
  const lat = 45.984;
  const lon = 7.785;
  return {
    v: 1,
    bookmark_id: 900101,
    format: "slf-imis@1",
    station_id: "ZER2",
    name: "Gornergrat",
    network: "SLF IMIS",
    data_url: "https://measurement-api.slf.ch/public/api/imis/station/ZER2/measurements",
    page_url: null,
    lat,
    lon,
    elevation_m: 2700,
    resort: "Zermatt",
    region: "Alps",
    resort_lat: 46.0212,
    resort_lon: 7.7493,
    distance_km: round2(haversineKm(lat, lon, 46.0212, 7.7493)),
    data_tz: null,
    anchor_tz: "Europe/Zurich",
    metadata: {
      method: "manual",
      url: "https://measurement-api.slf.ch/public/api/imis/stations",
      checked_at: "2026-12-01T10:00:00Z",
    },
    status: "display",
    source_id: null,
    from_pick: null,
    created_at: "2026-12-01T10:05:00Z",
    ...over,
  };
}

/** The file bytes: pretty JSON, LF, final newline, no BOM. */
export const bookmarkText = (o: Obj): string => JSON.stringify(o, null, 2) + "\n";
export const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "utf8"));

/**
 * Generates `n` valid SNOTEL bookmarks for distinct stations, 3 per resort (D57), ids from 900001.
 * Stations sit ~1–3 km from their resort.
 */
export function manyBookmarks(n: number, firstId = 900001): Obj[] {
  const out: Obj[] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / 3);
    const rlat = 39 + r * 0.1;
    const rlon = -111.5;
    const lat = rlat + 0.01 * ((i % 3) + 1);
    const lon = rlon + 0.005;
    out.push(
      snotelBookmark({
        bookmark_id: firstId + i,
        station_id: `${String(1000 + i)}:UT:SNTL`,
        name: `Station ${String(i + 1)}`,
        resort: `Testresort ${String(r + 1).padStart(3, "0")}`,
        resort_lat: rlat,
        resort_lon: rlon,
        lat,
        lon,
        from_pick: null,
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------- the checkBookmark context (assumed)

export interface Ctx {
  /** The file's name, e.g. "900001.json". */
  file: string;
  /** loadFormats(dir). */
  formats: unknown;
  /** Every id in sources.yaml. */
  sourceIds: ReadonlySet<number>;
  /** retired.json ids. */
  retired: ReadonlySet<number>;
  /** config/regions.yaml region names. */
  regions: ReadonlySet<string>;
  /** Bookmarks already accepted in this set (file-name order), for duplicates and caps. */
  accepted: readonly unknown[];
  /** Enabled sources.yaml id -> station_setup.bookmark_sha256 (§21.8 item 3). */
  settleHashes: ReadonlyMap<number, string>;
}

export const REGION_NAMES: ReadonlySet<string> = new Set([
  "Alps",
  "Balkans",
  "Caucasus",
  "Scandinavia",
  "Rockies",
  "Alaska",
  "Pacific NW",
  "Japan",
  "Andes",
  "New Zealand",
]);

// ---------------------------------------------------------------- synced generations (§21.5)

/** Writes gen-<stamp>-<n>/ with the files and a MANIFEST.json (overridable); returns the folder name. */
export function writeGeneration(
  stationsDir: string,
  name: string,
  files: Record<string, string>,
  opts: { manifest?: unknown; manifestText?: string; omit?: string[] } = {},
): string {
  const dir = join(stationsDir, name);
  mkdirSync(dir, { recursive: true });
  const listed = Object.keys(files).sort();
  for (const f of listed)
    if (!(opts.omit ?? []).includes(f)) writeFileSync(join(dir, f), files[f]!);
  const manifest = opts.manifest ?? {
    v: 1,
    generation: name,
    files: listed.map((f) => ({
      name: f,
      sha256: sha256(files[f]!),
      bytes: Buffer.byteLength(files[f]!, "utf8"),
    })),
  };
  writeFileSync(join(dir, "MANIFEST.json"), opts.manifestText ?? JSON.stringify(manifest));
  return name;
}

/** Points `current` at `target` atomically (new link beside it, rename over). */
export function pointCurrent(stationsDir: string, target: string): void {
  const tmp = join(stationsDir, `.current-${String(process.hrtime.bigint())}`);
  symlinkSync(target, tmp);
  renameSync(tmp, join(stationsDir, "current"));
}

/** A set of bookmark objects as a generation's file map. */
export const filesOf = (bms: Obj[]): Record<string, string> =>
  Object.fromEntries(bms.map((b) => [`${String(b.bookmark_id)}.json`, bookmarkText(b)]));

// ---------------------------------------------------------------- recorded-style bodies

/**
 * An AWDB REST v1 `/data` answer for one station and SNWD (shape of the NRCS AWDB REST API; values are
 * whole inches, dates in the station's local standard time without offset).
 */
export function snotelBody(
  triplet: string,
  values: { date: string; value: number | null }[],
): string {
  return JSON.stringify([
    {
      stationTriplet: triplet,
      data: [
        {
          stationElement: {
            elementCode: "SNWD",
            ordinal: 1,
            heightDepth: null,
            durationName: "HOURLY",
            dataPrecision: 0,
            storedUnitCode: "in",
            originalUnitCode: "in",
            beginDate: "1998-10-01 00:00",
            endDate: "2100-01-01 00:00",
            derivedData: false,
          },
          values,
        },
      ],
    },
  ]);
}

/** An SLF IMIS measurements answer, newest first (fields as the SLF measurement API names them). */
export function slfBody(code: string, rows: { measure_date: string; HS: number | null }[]): string {
  return JSON.stringify(
    rows.map((r) => ({
      station_code: code,
      measure_date: r.measure_date,
      hyear: 2027,
      TA_30MIN_MEAN: -6.1,
      RH_30MIN_MEAN: 78.4,
      VW_30MIN_MEAN: 3.2,
      VW_30MIN_MAX: 7.9,
      DW_30MIN_MEAN: 231,
      HS: r.HS,
      TSS_30MIN_MEAN: -9.4,
      RSWR_30MIN_MEAN: 0,
    })),
  );
}

/**
 * A Report Generator hourly SNWD CSV for SNOTEL site <num>: the comment block of the real recording
 * (test/fixtures/depth/snotel-1103) with its site line renamed, the one header line, then the rows.
 */
export function snotelCsv(
  num: string,
  name: string,
  rows: { date: string; inches: number | null }[],
): string {
  const real = readFileSync(join(FIXTURES, "depth/snotel-1103/20261201T124912Z.body"), "utf8");
  const comments = real
    .split("\n")
    .filter((l) => l.startsWith("#"))
    .map((l) => l.replace(/SNOTEL 1103: Mt\. Alyeska, AK/, `SNOTEL ${num}: ${name}`));
  return (
    [
      ...comments,
      "Date,Snow Depth (in)",
      ...rows.map((r) => `${r.date},${r.inches === null ? "" : String(r.inches)}`),
    ].join("\n") + "\n"
  );
}

/** The site number of a SNOTEL triplet, or the triplet of a SNOTEL/AWDB URL. */
export function tripletOf(url: string): string | null {
  const u = new URL(url);
  const q = u.searchParams.get("stationTriplets");
  if (q !== null) return q;
  const m = /start_of_period\/([^/%]+)%7C/.exec(u.pathname);
  return m ? m[1]! : null;
}

export const ROBOTS_ALLOW = "User-agent: *\nAllow: /\n";
export const ROBOTS_DISALLOW = "User-agent: *\nDisallow: /\n";

/** "YYYY-MM-DD HH:mm" of `ms` in a fixed offset (hours east of UTC; SNOTEL Utah = -7). */
export function localStamp(ms: number, offsetH: number): string {
  const d = new Date(ms + offsetH * 3_600_000);
  return d.toISOString().slice(0, 16).replace("T", " ");
}

export const isoZ = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export { makeTmpDir };
