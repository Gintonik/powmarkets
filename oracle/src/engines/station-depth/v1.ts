// Station depth engines for the display recorder and station-setup (docs/oracle.md §21.1, §21.12a item 12):
// `snotel-hourly-depth@1` (NRCS Report Generator hourly CSV, element SNWD, inches) and `jma-amedas-point@1`
// (JMA AMeDAS point JSON, snow depth cm) and `depth-eccc-swob@1` (MSC SWOB-ML hourly XML, cm, §20.11). They are NOT in ENGINES (the settlement registry): adapter.ts reaches
// them only through `stationParserFor`. The reading logic is depth-readers.ts (the one the settlement path will
// use, so a promoted station settles from exactly what was displayed). Pure: no clock, files or network.
//
// Units: SNOTEL inches -> whole mm, rounded down once (depth-readers, exact); JMA cm -> whole mm, rounded down
// once. A body that is not the expected report, names another station, or holds no valid reading gives no value
// (never 0).
import type {
  DayValue,
  EngineDef,
  ParseErrorKind,
  ParseResult,
  Parser,
  RawResponse,
} from "../../adapter.ts";
import { civilFromDays, wallSeconds } from "../../days.ts";
import type { DepthParse } from "../../depth-readers.ts";
import {
  avalancheCanadaDepth,
  jmaAmedasPoint,
  lwdBayernDepth,
  lwdSmetDepthGz,
  lwdSmetServiceOfUrl,
  meteofranceObsDepth,
  nwacDepth,
  slfImisDepth,
  snotelHourlyCsv,
  suedtirolDepth,
  swobBcTranDepth,
  swobDepth,
  tawesDepth,
  arpavDepth,
} from "../../depth-readers.ts";
import {
  avalancheCanadaRoundUrl,
  buildSnapshots,
  captureStampOf,
  snapshotThrough,
  swobHourId,
} from "../../depth-snapshots.ts";
import type { SnapshotFile } from "../../depth-snapshots.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";

export const SNOTEL_ENGINE = "depth-nrcs-snotel@1" as const;
export const JMA_ENGINE = "depth-jma-amedas@1" as const;
export const SWOB_ENGINE = "depth-eccc-swob@1" as const;
export const NWAC_ENGINE = "depth-nwac@1" as const;
export const SLF_IMIS_ENGINE = "depth-slf-imis@1" as const;
export const SUEDTIROL_ENGINE = "depth-suedtirol-meteo@1" as const;
export const TAWES_ENGINE = "depth-geosphere-tawes@1" as const;
export const LWD_BAYERN_ENGINE = "depth-lwd-bayern@1" as const;
export const ARPAV_ENGINE = "depth-arpav@1" as const;
export const LWD_SMET_ENGINE = "depth-lwd-smet@1" as const;
export const SWOB_BC_TRAN_ENGINE = "depth-swob-bc-tran@1" as const; // §20.27
export const AVALANCHE_CANADA_ENGINE = "depth-avalanche-canada@1" as const; // §20.30
export const METEOFRANCE_OBS_ENGINE = "depth-meteofrance-obs@1" as const;
const FIELD: Record<string, string> = {
  [SNOTEL_ENGINE]: "SNWD",
  [JMA_ENGINE]: "snow",
  [SWOB_ENGINE]: "avg_snw_dpth_pst5mts",
  [NWAC_ENGINE]: "snow_depth",
  [SLF_IMIS_ENGINE]: "HS",
  [SUEDTIROL_ENGINE]: "HS",
  [TAWES_ENGINE]: "SCHNEE",
  [LWD_BAYERN_ENGINE]: "HS",
  [ARPAV_ENGINE]: "Altezza neve",
  [LWD_SMET_ENGINE]: "HS",
  [SWOB_BC_TRAN_ENGINE]: "snw_dpth",
  [AVALANCHE_CANADA_ENGINE]: "snowHeight",
  [METEOFRANCE_OBS_ENGINE]: "sss",
};

type Failure = { ok: false; error: ParseErrorKind; detail: string };
const fail = (error: ParseErrorKind, detail: string): Failure => ({ ok: false, error, detail });

/**
 * Every valid reading of the responses of ONE round (ascending), or a ParseResult failure. The files go through
 * depth-snapshots exactly as in settlement: the capture is the fetch time, a row dated after it is dropped, the
 * first file wins a conflict; and the §20.3 validity rule applies (-50..0 mm reads as 0, below -50 mm or above
 * the maximum depth is invalid and absent). A negative depth never leaves this function.
 */
export function depthSeries(
  engine: string,
  src: SourceEntry,
  responses: readonly RawResponse[],
): DepthParse | Failure {
  if (responses.length === 0) return fail("format", "no response");
  const stationId = src.station?.station_id;
  if (stationId === undefined) return fail("schema", "entry has no station block");
  if (src.encoding !== "utf8") return fail("schema", `entry encoding is ${src.encoding}`);
  let captured = 0;
  for (const raw of responses) if (raw.fetched_at_ms > captured) captured = raw.fetched_at_ms;
  captured -= captured % 1000;
  const stamp = captureStampOf(captured);
  const files: SnapshotFile[] = [];
  const hoursSeen = new Set<string>();
  for (const [i, raw] of responses.entries()) {
    if (raw.status !== 200) return fail("http", `HTTP status ${raw.status}`);
    const ct = (raw.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const okTypes =
      engine === LWD_SMET_ENGINE
        ? ["application/x-gzip", "application/gzip"]
        : engine === AVALANCHE_CANADA_ENGINE
          ? ["application/json"] // §20.30: application/json only
          : engine === SNOTEL_ENGINE || engine === TAWES_ENGINE
            ? ["text/csv", "text/plain"]
            : engine === SWOB_ENGINE || engine === SWOB_BC_TRAN_ENGINE
              ? ["application/xml", "text/xml", "text/plain"]
              : ["application/json", "text/plain"]; // JMA, NWAC, SLF IMIS, South Tyrol, Lawinenwarndienst Bayern, ARPAV and Meteo-France
    if (!okTypes.includes(ct)) return fail("schema", `content-type is ${JSON.stringify(ct)}`);
    if (raw.body.length === 0) return fail("empty", "empty body");
    let text = "";
    if (engine !== LWD_SMET_ENGINE) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw.body);
      } catch {
        return fail("schema", "body is not UTF-8");
      }
    }
    let p: DepthParse;
    try {
      if (engine === SNOTEL_ENGINE) {
        if (src.units !== "in")
          return fail("units", `entry units are ${src.units}, the report is in inches`);
        p = snotelHourlyCsv(text, src.station?.data_tz ?? "", { stationId });
      } else if (engine === NWAC_ENGINE) {
        if (src.units !== "in")
          return fail("units", `entry units are ${src.units}, the series is in inches`);
        p = nwacDepth(text, { nwacId: stationId });
      } else if (engine === SLF_IMIS_ENGINE) {
        if (raw.final_url !== src.endpoint)
          return fail("format", "the response is not from the entry endpoint (final_url differs)");
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the series is in cm`);
        p = slfImisDepth(text, { code: stationId });
      } else if (engine === LWD_SMET_ENGINE) {
        if (src.units !== "cm")
          return fail(
            "units",
            `entry units are ${src.units}, the series is in cm (metres converted)`,
          );
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        const service = lwdSmetServiceOfUrl(raw.url);
        if (service === null)
          return fail("format", "the response URL is not an lwd-smet weekly file");
        if (raw.url !== src.endpoint)
          return fail("format", "the response is not from the entry endpoint");
        p = lwdSmetDepthGz(raw.body, { stationId, service });
      } else if (engine === SUEDTIROL_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the series is in cm`);
        // the body has no station field: the request URL (station_code) is the only binding, so a redirect is refused
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        p = suedtirolDepth(text, { stationId, url: raw.url });
      } else if (engine === TAWES_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the file is in cm`);
        p = tawesDepth(text, { stationId });
      } else if (engine === LWD_BAYERN_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the series is in cm`);
        // the request URL (the station's endpoint) and the rows' ID name the station: a redirect is refused
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        p = lwdBayernDepth(text, { stationId, url: raw.url, fetchedAtMs: raw.fetched_at_ms });
      } else if (engine === ARPAV_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the series is in cm`);
        // the request URL (codseqst) is the binding to the station, so a redirect is refused (§20.25)
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        // a station-setup bookmark has no arpav_codice yet (display only): then the rows only have to agree
        p = arpavDepth(text, {
          stationId,
          codice: src.station?.arpav_codice ?? null,
          url: raw.url,
          fetchedAtMs: raw.fetched_at_ms,
        });
      } else if (engine === AVALANCHE_CANADA_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the series is in cm`);
        // the request URL (station id and window) is the binding to the station, so a redirect is refused (§20.30)
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        p = avalancheCanadaDepth(text, { stationId, url: raw.url });
      } else if (engine === SWOB_BC_TRAN_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the file is in cm`);
        const hour = swobHourId(raw.url);
        if (hour === null) return fail("format", "a response URL is not a SWOB-ML hourly file");
        if (hoursSeen.has(hour)) return fail("format", `hour ${hour} appears twice in one round`);
        hoursSeen.add(hour);
        p = swobBcTranDepth(text, { stationId, hour });
      } else if (engine === METEOFRANCE_OBS_ENGINE) {
        // §20.22: the recorder's call has no `date` (the newest record); the answer is from the URL asked for
        if (raw.final_url !== raw.url)
          return fail("format", "the response is not from the URL asked for (final_url differs)");
        if (src.units !== "m")
          return fail("units", `entry units are ${src.units}, the series is in metres`);
        p = meteofranceObsDepth(text, { stationId, date: null });
      } else if (engine === SWOB_ENGINE) {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the file is in cm`);
        const hour = swobHourId(raw.url);
        if (hour === null) return fail("format", "a response URL is not a SWOB-ML hourly file");
        if (hoursSeen.has(hour)) return fail("format", `hour ${hour} appears twice in one round`);
        hoursSeen.add(hour);
        p = swobDepth(text, { stationId, mscId: src.station?.msc_id, hour });
      } else {
        if (src.units !== "cm")
          return fail("units", `entry units are ${src.units}, the file is in cm`);
        p = jmaAmedasPoint(text, { stationId });
      }
    } catch (e) {
      return fail("schema", e instanceof Error ? e.message : String(e));
    }
    files.push({ name: `file-${String(i).padStart(3, "0")}`, stamp, captured, parse: p });
  }
  const sn = buildSnapshots(files).snapshots[0];
  if (sn === undefined) return fail("empty", "no snapshot");
  const maxHs = src.max_hs_mm ?? src.max_daily_mm;
  const readings: DepthParse["readings"] = [];
  for (const at_ms of [...sn.rows.keys()].sort((x, y) => x - y)) {
    let mm = sn.rows.get(at_ms)?.mm ?? Number.NaN;
    if (mm < 0 && mm >= -50) mm = 0;
    if (Number.isFinite(mm) && mm >= 0 && mm <= maxHs) readings.push({ at_ms, mm });
  }
  return {
    readings,
    through_ms: snapshotThrough(sn),
    stamps: [...sn.times].sort((x, y) => x - y),
    ...(sn.keyless !== undefined && sn.keyless.size > 0
      ? { keyless: [...sn.keyless].sort((x, y) => x - y) }
      : {}),
  };
}

const pad = (n: number): string => (n < 10 ? `0${String(n)}` : String(n));
/** `YYYY-MM-DDTHH:MM:SSZ` of an instant (whole seconds), by integer arithmetic only. */
function isoZ(ms: number): string {
  const s = (ms - (((ms % 1000) + 1000) % 1000)) / 1000;
  const day = (s - (((s % 86400) + 86400) % 86400)) / 86400;
  const sod = s - day * 86400;
  const h = (sod - (sod % 3600)) / 3600;
  const m = ((sod % 3600) - (sod % 60)) / 60;
  return `${civilFromDays(day)}T${pad(h)}:${pad(m)}:${pad(sod % 60)}Z`;
}

function parseWith(engine: string, src: SourceEntry, responses: RawResponse[]): ParseResult {
  const s = depthSeries(engine, src, responses);
  if ("ok" in s) return s;
  const newest = s.readings[s.readings.length - 1];
  if (newest === undefined) return fail("empty", "no valid reading in the body");
  const stamp = isoZ(newest.at_ms);
  const day: DayValue = { day: stamp.slice(0, 10), mm: newest.mm, final: true, stamp };
  return { ok: true, days: [day], stamp };
}

function def(engine: string): EngineDef {
  return {
    engine: engine as EngineDef["engine"],
    create(extract: Record<string, unknown>): Parser {
      const keys = Object.keys(extract);
      if (keys.length !== 1 || keys[0] !== "field" || extract["field"] !== FIELD[engine])
        throw new Error(
          `${engine}: bad extract: must be exactly { field: "${FIELD[engine] ?? ""}" }`,
        );
      return {
        id: parserId(engine, extract),
        requests: (src, _from, _to, slotMs) => {
          if (engine !== AVALANCHE_CANADA_ENGINE) return [{ url: src.endpoint }];
          // §20.30: the endpoint is a template; its window comes from the slot, as for the settlement engine
          if (slotMs === undefined || !Number.isSafeInteger(slotMs))
            throw new Error(`${engine}: requests needs the slot (slotMs)`);
          const url = avalancheCanadaRoundUrl(src.endpoint, slotMs);
          if (url === null)
            throw new Error(`${engine}: endpoint ${src.endpoint} lacks FROM_ISO / TO_ISO`);
          return [{ url }];
        },
        parse: (src, responses) => parseWith(engine, src, responses),
      };
    },
  };
}

export const STATION_DEPTH_ENGINES: ReadonlyMap<string, EngineDef> = new Map([
  [SNOTEL_ENGINE, def(SNOTEL_ENGINE)],
  [JMA_ENGINE, def(JMA_ENGINE)],
  [SWOB_ENGINE, def(SWOB_ENGINE)],
  [NWAC_ENGINE, def(NWAC_ENGINE)],
  [SLF_IMIS_ENGINE, def(SLF_IMIS_ENGINE)],
  [SUEDTIROL_ENGINE, def(SUEDTIROL_ENGINE)],
  [TAWES_ENGINE, def(TAWES_ENGINE)],
  [LWD_BAYERN_ENGINE, def(LWD_BAYERN_ENGINE)],
  [ARPAV_ENGINE, def(ARPAV_ENGINE)],
  [LWD_SMET_ENGINE, def(LWD_SMET_ENGINE)],
  [SWOB_BC_TRAN_ENGINE, def(SWOB_BC_TRAN_ENGINE)],
  [AVALANCHE_CANADA_ENGINE, def(AVALANCHE_CANADA_ENGINE)],
  [METEOFRANCE_OBS_ENGINE, def(METEOFRANCE_OBS_ENGINE)],
]);

/**
 * The zone's UTC offset in seconds when it is the same in mid-January and mid-July 2026 (no daylight saving), else
 * null (also null for a zone Intl does not know). Used for fixed network zones.
 */
export function fixedOffsetSeconds(tz: string): number | null {
  try {
    const jan = offsetAtMs(tz, 1768478400000); // 2026-01-15T12:00:00Z
    return jan === offsetAtMs(tz, 1784116800000) ? jan : null; // 2026-07-15T12:00:00Z
  } catch {
    return null;
  }
}

/** The zone's UTC offset in seconds at the instant `ms` (daylight saving included). */
export function offsetAtMs(tz: string, ms: number): number {
  const t = (ms - (((ms % 1000) + 1000) % 1000)) / 1000;
  return wallSeconds(tz, t) - t;
}
