// Settlement engines of the depth-gain stations (docs/oracle.md §20.14.2): `snotel-hourly-depth@1`,
// `jma-amedas-point@1`, `swob-ml-depth@1`, `nwac-snow-depth@1` (§20.18), `slf-imis-depth@1` (§20.19), `geosphere-tawes-depth@1` (§20.20), `suedtirol-hs@1` (§20.21), `meteofrance-obs@1` (§20.22), `lwd-smet-hs@1` (§20.23), `lwd-bayern-hs@1` (§20.24), `arpav-hs@1` (§20.25), `bc-asws-sd@1` (§20.26), `swob-bc-tran-depth@1` (§20.27), `avalanche-canada-hs@1` (§20.30). Pure: no clock, files or network. A round (the files of one slot)
// is read with the network reader and the station-id checks (depth-readers.ts) and grouped into ONE snapshot by
// depth-snapshots.ts, exactly as the admin `depth-anchors` tool and the display recorder do (O49). The result has
// `days: []` always, so no HN pin can come from a depth body; the anchors are resolved later (pins.ts) with
// `resolveAnchor` on the snapshot rebuilt from `depth`.
//
// Units: SNOTEL whole inches -> whole mm, rounded down once (exact integer arithmetic); JMA and SWOB centimetres
// -> whole mm, rounded down once (depth-readers.ts). A body that is not the expected report, names another
// station, or is unreadable fails the whole round (never a reading of 0). Valid-range filtering (-50..0 mm reads
// as 0, below that or above max_hs_mm is invalid) is NOT done here: `anchorValue` does it (§20.3 item 1).
//
// Capture = the latest `fetched_at_ms` of the round (the 404 of an unpublished SWOB hour included), floored to the
// second; rows dated after it are dropped by buildSnapshots (R4).
import type {
  DepthRound,
  EngineDef,
  ParseErrorKind,
  ParseResult,
  Parser,
  RawResponse,
} from "../../adapter.ts";
import type { DepthParse } from "../../depth-readers.ts";
import {
  avalancheCanadaDepth,
  bcAswsDepth,
  decodeBody,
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
  lwdSmetFile,
  meteofranceObsRoundParses,
  meteofranceObsSlotUrls,
  meteofranceObsUrlDate,
  meteofranceObsUrlHour,
  nwacRoundUrl,
  suedtirolRoundUrl,
  swobHourId,
  swobRoundUrls,
  tawesRoundUrl,
} from "../../depth-snapshots.ts";
import type { SnapshotFile } from "../../depth-snapshots.ts";
import { parserId } from "../../parser-id.ts";
import type { Engine, SourceEntry } from "../../sources.ts";

const SNOTEL = "snotel-hourly-depth@1" as const;
const JMA = "jma-amedas-point@1" as const;
const SWOB = "swob-ml-depth@1" as const;
const NWAC = "nwac-snow-depth@1" as const;
const SLF = "slf-imis-depth@1" as const;
const SUED = "suedtirol-hs@1" as const;
const TAWES = "geosphere-tawes-depth@1" as const;
const LWD_BAYERN = "lwd-bayern-hs@1" as const;
const ARPAV = "arpav-hs@1" as const;
const LWD_SMET = "lwd-smet-hs@1" as const;
const BCASWS = "bc-asws-sd@1" as const; // §20.26
const SWOBT = "swob-bc-tran-depth@1" as const; // §20.27
const AVCAN = "avalanche-canada-hs@1" as const; // §20.30
const isSwobEngine = (e: string): boolean => e === SWOB || e === SWOBT;
const MFO = "meteofrance-obs@1" as const;
const FIELD: Record<string, string> = {
  [SNOTEL]: "SNWD",
  [JMA]: "snow",
  [SWOB]: "avg_snw_dpth_pst5mts",
  [NWAC]: "snow_depth",
  [SLF]: "HS",
  [SUED]: "HS",
  [TAWES]: "SCHNEE",
  [LWD_BAYERN]: "HS",
  [ARPAV]: "Altezza neve",
  [LWD_SMET]: "HS",
  [BCASWS]: "SD",
  [SWOBT]: "snw_dpth",
  [AVCAN]: "snowHeight",
  [MFO]: "sss",
};

const H = 3_600_000;
const JMA_BLOCK_MS = 3 * H;
const JST_OFFSET_MS = 9 * H;
/** JMA blocks per round: the slot's JST 3-hour block and the two before it (R5). */
const JMA_ROUND_BLOCKS = 3;

type Failure = { ok: false; error: ParseErrorKind; detail: string };
const fail = (error: ParseErrorKind, detail: string): Failure => ({ ok: false, error, detail });

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Integer division of non-negative numbers, without Math (engines are static-checked). */
const idiv = (a: number, b: number): number => (a - (a % b)) / b;

/** `YYYYMMDD` of a non-negative day count since 1970-01-01 (H. Hinnant's civil_from_days, integer only). */
function civilYmd(days: number): string {
  const z = days + 719468;
  const era = idiv(z, 146097);
  const doe = z - era * 146097;
  const yoe = idiv(doe - idiv(doe, 1460) + idiv(doe, 36524) - idiv(doe, 146096), 365);
  const doy = doe - (365 * yoe + idiv(yoe, 4) - idiv(yoe, 100));
  const mp = idiv(5 * doy + 2, 153);
  const d = doy - idiv(153 * mp + 2, 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, "0")}${pad2(m)}${pad2(d)}`;
}

/** `YYYYMMDD_HH` (JST, HH = 0, 3, ... 21) of the 3-hour block starting at `startMs`. */
function jmaBlockId(startMs: number): string {
  // integer arithmetic only (engines use no clock or Math, static check): times are positive epoch ms
  const local = startMs + JST_OFFSET_MS;
  const dayMs = 24 * H;
  const inDay = local % dayMs;
  return `${civilYmd((local - inDay) / dayMs)}_${pad2(idiv(inDay, H))}`;
}

/**
 * The URLs of one JMA round for an endpoint with the token `YYYYMMDD_HH`: the slot's JST 3-hour block and the two
 * before it, oldest first; null when the endpoint lacks the token.
 */
export function jmaRoundUrls(endpoint: string, slotMs: number): string[] | null {
  if (!endpoint.includes("YYYYMMDD_HH")) return null;
  const local = slotMs + JST_OFFSET_MS;
  const cur = local - (local % JMA_BLOCK_MS) - JST_OFFSET_MS;
  const out: string[] = [];
  for (let back = JMA_ROUND_BLOCKS - 1; back >= 0; back--)
    out.push(endpoint.split("YYYYMMDD_HH").join(jmaBlockId(cur - back * JMA_BLOCK_MS)));
  return out;
}

/** `YYYYMMDD_HH` of a JMA point-file URL, or null. */
function jmaUrlBlock(url: string): string | null {
  return /\/(\d{8}_\d{2})\.json(?:$|\?)/.exec(url)?.[1] ?? null;
}

function contentTypes(engine: string): string[] {
  if (engine === LWD_SMET) return ["application/x-gzip", "application/gzip"]; // §20.23: the gzip file as served
  if (engine === AVCAN) return ["application/json"]; // §20.30: application/json only
  return engine === SNOTEL || engine === TAWES || engine === BCASWS
    ? ["text/csv", "text/plain"]
    : isSwobEngine(engine)
      ? ["application/xml", "text/xml", "text/plain"]
      : ["application/json", "text/plain"]; // JMA, NWAC, SLF IMIS, South Tyrol, ARPAV, Lawinenwarndienst Bayern and Meteo-France
}

function parseRound(engine: string, src: SourceEntry, responses: RawResponse[]): ParseResult {
  if (responses.length === 0) return fail("format", "no response");
  const stationId = src.station?.station_id;
  if (stationId === undefined) return fail("schema", "entry has no station block");
  if (src.encoding !== "utf8") return fail("schema", `entry encoding is ${src.encoding}`);
  if (engine === SNOTEL && src.units !== "in")
    return fail("units", `entry units are ${src.units}, the report is in inches`);
  if (engine === NWAC && src.units !== "in")
    return fail("units", `entry units are ${src.units}, the series is in inches`);
  if (engine === MFO && src.units !== "m")
    return fail("units", `entry units are ${src.units}, the series is in metres`);
  if (engine !== SNOTEL && engine !== NWAC && engine !== MFO && src.units !== "cm")
    return fail("units", `entry units are ${src.units}, the file is in cm`);

  let captured = 0;
  for (const raw of responses) if (raw.fetched_at_ms > captured) captured = raw.fetched_at_ms;
  captured -= captured % 1000;
  const stamp = captureStampOf(captured);

  const files: SnapshotFile[] = [];
  const seen = new Set<string>();
  const last = responses.length - 1;
  for (const [i, raw] of responses.entries()) {
    // §20.11: the newest SWOB hour may not be published yet; its 404 is archived and left out
    if (isSwobEngine(engine) && i === last && raw.status === 404 && responses.length > 1) continue;
    if (raw.status !== 200) return fail("http", `HTTP status ${raw.status}`);
    const ct = (raw.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!contentTypes(engine).includes(ct))
      return fail("schema", `content-type is ${JSON.stringify(ct)}`);
    if (raw.body.length === 0) return fail("empty", "empty body");
    let text = "";
    // §20.26: the shared SD.csv is decoded and scanned once per body (lazily, by the reader's cache); §20.23: the
    // gzip file is read as bytes
    if (engine !== BCASWS && engine !== LWD_SMET) {
      try {
        text = decodeBody(raw.body);
      } catch {
        return fail("schema", "body is not UTF-8");
      }
    }
    let name: string;
    let p: DepthParse;
    try {
      if (engine === SNOTEL) {
        name = "snotel.csv";
        p = snotelHourlyCsv(text, src.station?.data_tz ?? "", { stationId });
      } else if (engine === NWAC) {
        // one station per request, one body per round (§20.18); the series key and stid are checked
        const id = src.station?.nwac_id;
        if (id === undefined) return fail("schema", "entry has no nwac_id");
        name = "nwac.json";
        if (seen.has(name)) return fail("format", "the NWAC body appears twice in one round");
        p = nwacDepth(text, { nwacId: id.toString() });
      } else if (engine === SLF) {
        // §20.19: the endpoint answers with exactly the URL asked for; a redirect to another path of the host
        // (e.g. /daily-snow, modelled values) is refused
        if (raw.final_url !== src.endpoint)
          return fail("format", "the response is not from the entry endpoint (final_url differs)");
        // one station per request, one body per round (§20.19); every row's station_code is checked
        name = "slf-imis.json";
        if (seen.has(name)) return fail("format", "the SLF IMIS body appears twice in one round");
        p = slfImisDepth(text, { code: stationId });
      } else if (engine === LWD_SMET) {
        // §20.23: one station per request, one gzip file per round; the service (grid, nodata) comes from the URL, and a
        // redirect to another file is refused
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        const service = lwdSmetServiceOfUrl(raw.url);
        if (service === null)
          return fail("format", "the response URL is not an lwd-smet weekly file");
        if (raw.url !== src.endpoint)
          return fail("format", "the response is not from the entry endpoint");
        name = lwdSmetFile(stationId);
        if (seen.has(name)) return fail("format", "the lwd-smet body appears twice in one round");
        p = lwdSmetDepthGz(raw.body, { stationId, service });
      } else if (engine === SUED) {
        // one station per request, one body per round (§20.21); the station_code and the window come from the URL
        // the body has no station field: the request URL (station_code) is the only binding, so a redirect is refused
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        name = `suedtirol-${stationId}.json`;
        if (seen.has(name))
          return fail("format", "the South Tyrol body appears twice in one round");
        p = suedtirolDepth(text, { stationId, url: raw.url });
      } else if (engine === TAWES) {
        // one station per request, one body per round (§20.20); every row's station is checked
        name = "tawes.csv";
        if (seen.has(name)) return fail("format", "the TAWES body appears twice in one round");
        p = tawesDepth(text, { stationId });
      } else if (engine === LWD_BAYERN) {
        // §20.24: one station per request, one body per round; the URL (the entry endpoint) and every row's ID name the
        // station, so a redirect or another URL is refused; the capture time guards the fixed UTC+01:00 clock
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        if (raw.url !== src.endpoint)
          return fail("schema", "the request URL is not the entry endpoint");
        name = `lwd-bayern-${stationId}.json`;
        if (seen.has(name))
          return fail("format", "the Lawinenwarndienst Bayern body appears twice in one round");
        p = lwdBayernDepth(text, { stationId, url: raw.url, fetchedAtMs: raw.fetched_at_ms });
      } else if (engine === ARPAV) {
        // §20.25: one station per request, one body per round; the body names only ARPAV's own station number, so the
        // request URL (the codseqst) is the binding and a redirect is refused; the fetch time bounds the clock rule
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        name = `arpav-${stationId}.json`;
        if (seen.has(name)) return fail("format", "the ARPAV body appears twice in one round");
        const codice = src.station?.arpav_codice;
        if (codice === undefined) return fail("schema", "entry has no arpav_codice");
        p = arpavDepth(text, { stationId, codice, url: raw.url, fetchedAtMs: raw.fetched_at_ms });
      } else if (engine === AVCAN) {
        // §20.30: one station per request, one body per round; the URL (window and station id) and every row's stationId
        // name the station, so a redirect is refused; the reader checks the URL form and the window
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        name = `avalanche-canada-${stationId}.json`;
        if (seen.has(name))
          return fail("format", "the Avalanche Canada body appears twice in one round");
        p = avalancheCanadaDepth(text, { stationId, url: raw.url });
      } else if (engine === BCASWS) {
        // §20.26: ONE body per round holds every station; this entry reads its own column. A redirect is refused.
        if (raw.final_url !== raw.url)
          return fail("schema", "the response URL is not the request URL");
        name = `bc-asws-${stationId}.csv`;
        if (seen.has(name)) return fail("format", "the ASWS body appears twice in one round");
        p = bcAswsDepth(() => decodeBody(raw.body), {
          stationId,
          capturedMs: captured,
          sha256: raw.body_sha256,
        });
      } else if (engine === SWOBT) {
        const hour = swobHourId(raw.url);
        if (hour === null) return fail("format", "a response URL is not a SWOB-ML hourly file");
        name = `${hour}.xml`;
        if (seen.has(name)) return fail("format", `hour ${hour} appears twice in one round`);
        p = swobBcTranDepth(text, { stationId, hour });
      } else if (engine === MFO) {
        // §20.22: one call per hour of the anchor window, each read against the `date` of its own URL; a refused body
        // fails the round (the checker service filters per hour before it builds a round, so one bad hour never
        // voids the others). The API is asked with no redirect: the answer is from the URL asked for.
        if (raw.final_url !== raw.url)
          return fail("format", "the response is not from the URL asked for (final_url differs)");
        const date = meteofranceObsUrlDate(raw.url);
        if (date === null) return fail("format", "a response URL is not a DPObs hourly request");
        name = `mfobs_${date.replace(/[-:]/g, "").slice(0, 11)}.json`;
        if (seen.has(name)) return fail("format", `hour ${date} appears twice in one round`);
        p = meteofranceObsDepth(text, { stationId, date });
      } else if (engine === SWOB) {
        const hour = swobHourId(raw.url);
        if (hour === null) return fail("format", "a response URL is not a SWOB-ML hourly file");
        name = `${hour}.xml`;
        if (seen.has(name)) return fail("format", `hour ${hour} appears twice in one round`);
        p = swobDepth(text, { stationId, mscId: src.station?.msc_id, hour });
      } else {
        const block = jmaUrlBlock(raw.url);
        if (block === null) return fail("format", "a response URL is not a JMA point file");
        name = `${block}.json`;
        if (seen.has(name)) return fail("format", `block ${block} appears twice in one round`);
        p = jmaAmedasPoint(text, { stationId });
      }
    } catch (e) {
      return fail("schema", e instanceof Error ? e.message : String(e));
    }
    seen.add(name);
    files.push({ name, stamp, captured, parse: p });
  }
  if (engine === MFO) {
    // §20.22 ruling 10: only a complete (five hours) or a final (13:00 local on) round can reach the anchor
    const items = files.flatMap((f, k) => {
      const hourMs = meteofranceObsUrlHour(responses[k]?.url ?? "");
      return hourMs === null ? [] : [{ hourMs, parse: f.parse }];
    });
    const parses = meteofranceObsRoundParses(items, captured, src.day.tz, src.day.ends_at);
    files.forEach((f, k) => {
      f.parse = parses[k] ?? f.parse;
    });
  }
  const sn = buildSnapshots(files).snapshots[0];
  if (sn === undefined) return fail("empty", "no snapshot");
  const depth: DepthRound = {
    capture_ms: captured,
    stamp,
    files: sn.files,
    rows: [...sn.rows.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => [t, v.mm]),
    times: [...sn.times].sort((a, b) => a - b),
    ...(sn.keyless !== undefined && sn.keyless.size > 0
      ? { keyless: [...sn.keyless].sort((a, b) => a - b) }
      : {}),
    dropped: sn.dropped,
  };
  return { ok: true, days: [], depth };
}

function def(engine: Engine): EngineDef {
  return {
    engine,
    create(extract: Record<string, unknown>): Parser {
      const keys = Object.keys(extract);
      if (keys.length !== 1 || keys[0] !== "field" || extract["field"] !== FIELD[engine])
        throw new Error(
          `${engine}: bad extract: must be exactly { field: "${FIELD[engine] ?? ""}" }`,
        );
      return {
        id: parserId(engine, extract),
        requests(src, _from, _to, slotMs) {
          if (slotMs === undefined || !Number.isSafeInteger(slotMs))
            throw new Error(`${engine}: requests needs the slot (slotMs)`);
          if (
            engine === SNOTEL ||
            engine === SLF ||
            engine === LWD_BAYERN ||
            engine === ARPAV ||
            engine === LWD_SMET ||
            engine === BCASWS
          )
            return [{ url: src.endpoint }];
          if (engine === SUED) {
            const url = suedtirolRoundUrl(src.endpoint, slotMs);
            if (url === null)
              throw new Error(`${engine}: endpoint ${src.endpoint} lacks FROM_DATE / TO_DATE`);
            return [{ url }];
          }
          if (engine === MFO) {
            const urls = meteofranceObsSlotUrls(src.endpoint, src.day.tz, src.day.ends_at, slotMs);
            if (urls === null)
              throw new Error(`${engine}: no anchor hours for endpoint ${src.endpoint}`);
            return urls.map((url) => ({ url }));
          }
          if (engine === NWAC) {
            const url = nwacRoundUrl(src.endpoint, slotMs);
            if (url === null)
              throw new Error(`${engine}: endpoint ${src.endpoint} lacks FROM_ISO / TO_ISO`);
            return [{ url }];
          }
          if (engine === AVCAN) {
            const url = avalancheCanadaRoundUrl(src.endpoint, slotMs);
            if (url === null)
              throw new Error(`${engine}: endpoint ${src.endpoint} lacks FROM_ISO / TO_ISO`);
            return [{ url }];
          }
          if (engine === TAWES) {
            const url = tawesRoundUrl(src.endpoint, slotMs);
            if (url === null)
              throw new Error(`${engine}: endpoint ${src.endpoint} lacks FROM_ISO / TO_ISO`);
            return [{ url }];
          }
          const urls =
            engine === JMA
              ? jmaRoundUrls(src.endpoint, slotMs)
              : swobRoundUrls(src.endpoint, slotMs);
          if (urls === null)
            throw new Error(`${engine}: endpoint ${src.endpoint} lacks its date tokens`);
          return urls.map((url) => ({ url }));
        },
        parse: (src, responses) => parseRound(engine, src, responses),
      };
    },
  };
}

export const engines: [string, EngineDef][] = (
  [
    SNOTEL,
    JMA,
    SWOB,
    NWAC,
    SLF,
    SUED,
    TAWES,
    LWD_BAYERN,
    ARPAV,
    LWD_SMET,
    BCASWS,
    SWOBT,
    AVCAN,
    MFO,
  ] as const
).map((e): [string, EngineDef] => [e, def(e)]);
