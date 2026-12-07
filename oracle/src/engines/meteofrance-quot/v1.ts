// `meteofrance-quot@1` (docs/oracle.md §4.1, §11.2): Météo-France BASE/QUOT daily climatological file
// `Q_<dept>_latest-<Y-1>-<Y>_autres-parametres.csv.gz`, column HNEIGEF (fresh snow, cm) with its quality
// code QHNEIGEF. The day is 06 UTC D to 06 UTC D+1, labelled by its start (AAAAMMJJ). Only quality 0 and 1
// are final; 2, 9 and blank are not final (they never pin, O3); a blank HNEIGEF is missing, never 0.
// cm to whole mm: x10, rounded down once (units.ts, exact bigint). The gunzip is deterministic and
// capped (MAX_INFLATED_BYTES). Fail closed: any deviation fails the WHOLE response (§3.6, O4).
import { crc32, inflateRawSync } from "node:zlib";
import type { EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import {
  DaySeq,
  boundedDate,
  csvLines,
  digitsToInt,
  entryProblem,
  fail,
  isFailure,
  latin1,
  manualProblem,
  next,
  requestWindow,
  responseProblem,
  sameExtract,
  strictMm,
} from "../common.ts";

export const ENGINE = "meteofrance-quot@1" as const;
export const HEADER =
  "NUM_POSTE;NOM_USUEL;LAT;LON;ALTI;AAAAMMJJ;DHUMEC;QDHUMEC;PMERM;QPMERM;PMERMIN;QPMERMIN;INST;QINST;GLOT;QGLOT;DIFT;QDIFT;DIRT;QDIRT;INFRART;QINFRART;UV;QUV;UV_INDICEX;QUV_INDICEX;SIGMA;QSIGMA;UN;QUN;HUN;QHUN;UX;QUX;HUX;QHUX;UM;QUM;DHUMI40;QDHUMI40;DHUMI80;QDHUMI80;TSVM;QTSVM;ETPMON;QETPMON;ETPGRILLE;QETPGRILLE;ECOULEMENTM;QECOULEMENTM;HNEIGEF;QHNEIGEF;NEIGETOTX;QNEIGETOTX;NEIGETOT06;QNEIGETOT06;NEIG;QNEIG;BROU;QBROU;ORAG;QORAG;GRESIL;QGRESIL;GRELE;QGRELE;ROSEE;QROSEE;VERGLAS;QVERGLAS;SOLNEIGE;QSOLNEIGE;GELEE;QGELEE;FUMEE;QFUMEE;BRUME;QBRUME;ECLAIR;QECLAIR;NB300;QNB300;BA300;QBA300;TMERMIN;QTMERMIN;TMERMAX;QTMERMAX";
export const MAX_INFLATED_BYTES = 33554432 as const; // 32 MiB after gunzip

const EXTRACT = { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] };
const COLUMNS = 88;
const COL_DATE = 5;
const COL_HNEIGEF = 50;
const COL_QHNEIGEF = 51;
const BASE = "https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/";
const ENDPOINT =
  /^https:\/\/meteofrance\.s3\.sbg\.io\.cloud\.ovh\.net\/data\/synchro_ftp\/BASE\/QUOT\/Q_([0-9]{2}|2A|2B|97[0-9])_latest-([0-9]{4})-([0-9]{4})_autres-parametres\.csv\.gz$/;
const STATION = /^[0-9]{8}$/;
const AAAAMMJJ = /^([0-9]{4})([0-9]{2})([0-9]{2})$/;

/** The department and the first year of a latest-<Y-1>-<Y> endpoint, or null. */
function endpointParts(url: string): { dept: string; y2: number } | null {
  const m = ENDPOINT.exec(url);
  if (m === null) return null;
  const y1 = digitsToInt(m[2] ?? "");
  const y2 = digitsToInt(m[3] ?? "");
  return y2 === y1 + 1 ? { dept: m[1] ?? "", y2 } : null;
}

/** Length of the gzip header (RFC 1952, flags FEXTRA, FNAME, FCOMMENT, FHCRC), or -1 when malformed. */
function gzipHeaderLength(b: Uint8Array): number {
  if (b.length < 10 || b[2] !== 8) return -1;
  const flags = b[3] ?? 0;
  let at = 10;
  if ((flags & 4) !== 0) {
    if (b.length < at + 2) return -1;
    at += 2 + (b[at] ?? 0) + (b[at + 1] ?? 0) * 256;
  }
  for (const bit of [8, 16])
    if ((flags & bit) !== 0) {
      while (at < b.length && b[at] !== 0) at++;
      at++; // the terminating zero
    }
  if ((flags & 2) !== 0) at += 2;
  return at <= b.length ? at : -1;
}

type Inflated = { data: Uint8Array } | { problem: ParseResult };

/**
 * Exactly one gzip member: header, deflate stream (inflated at most MAX_INFLATED_BYTES), then a CRC32 and
 * ISIZE trailer that must match the inflated bytes (else format). Any byte after the trailer (a second
 * member, zeros, garbage) is refused (schema): gunzipSync would silently accept or concatenate them.
 */
function inflateOneMember(body: Uint8Array): Inflated {
  const start = gzipHeaderLength(body);
  if (start < 0) return { problem: fail("format", "malformed gzip header") };
  let data: Buffer;
  let used: number;
  try {
    const r = inflateRawSync(body.subarray(start), {
      maxOutputLength: MAX_INFLATED_BYTES,
      info: true,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    data = r.buffer;
    used = r.engine.bytesWritten;
  } catch {
    return {
      problem: fail(
        "format",
        "corrupt or truncated gzip stream, or more than the inflated-size cap",
      ),
    };
  }
  const trailer = start + used;
  if (body.length < trailer + 8) return { problem: fail("format", "gzip trailer is missing") };
  const dv = new DataView(body.buffer, body.byteOffset + trailer, 8);
  if (dv.getUint32(0, true) !== crc32(data) || dv.getUint32(4, true) !== data.length % 4294967296)
    return { problem: fail("format", "gzip CRC32 or ISIZE does not match the inflated bytes") };
  if (body.length !== trailer + 8)
    return { problem: fail("schema", "bytes after the first gzip member") };
  return { data };
}

function parseOne(src: SourceEntry, responses: RawResponse[]): ParseResult {
  if (responses.length !== 1)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const raw = responses[0];
  if (raw === undefined) return fail("format", "no response");
  const bad = entryProblem(src, {
    unit: "cm",
    network: "meteofrance",
    endpoint: (u) => endpointParts(u) !== null,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    day: (d) => d.tz === "UTC" && d.ends_at === "06:00" && d.label === "start",
  });
  if (bad !== null) return bad;
  const station = src.station?.station_id ?? "";
  if (!STATION.test(station)) return fail("schema", "station_id is not an 8-digit NUM_POSTE");

  const http = responseProblem(raw, "application/gzip");
  if (http !== null) return http;
  const b = raw.body;
  if (b.length < 2 || b[0] !== 0x1f || b[1] !== 0x8b)
    return fail("schema", "body does not start with the gzip magic");
  const one = inflateOneMember(b);
  if ("problem" in one) return one.problem;
  const inflated = one.data;
  if (inflated.length === 0) return fail("empty", "empty after gunzip");

  const csv = csvLines(latin1(inflated, 0), [HEADER]);
  if (isFailure(csv)) return csv;

  const seq = new DaySeq();
  let found = false;
  for (let i = 0; i < csv.lines.length; i++) {
    const at = `line ${i + 2}`;
    const cells = (csv.lines[i] ?? "").split(";");
    if (cells.length !== COLUMNS)
      return fail("format", `${at}: ${cells.length} cells, expected 88`);
    if (cells[0] !== station) continue;
    found = true;

    const d = AAAAMMJJ.exec(cells[COL_DATE] ?? "");
    const date =
      d === null
        ? null
        : boundedDate(digitsToInt(d[1] ?? ""), digitsToInt(d[2] ?? ""), digitsToInt(d[3] ?? ""));
    if (date === null) return fail("date", `${at}: bad AAAAMMJJ`);

    const cell = cells[COL_HNEIGEF] ?? "";
    let value: { mm: number; final: boolean } | { missing: true; reason: "blank" };
    if (cell === "") value = { missing: true, reason: "blank" };
    else {
      const v = strictMm(cell, "cm", src.max_daily_mm);
      if (!v.ok) return fail(v.error, `${at}: HNEIGEF: ${v.detail}`);
      const q = cells[COL_QHNEIGEF] ?? "";
      if (q !== "" && q !== "0" && q !== "1" && q !== "2" && q !== "9")
        return fail("format", `${at}: unknown quality code ${JSON.stringify(q)}`);
      value = { mm: v.value, final: q === "0" || q === "1" };
    }
    const err = seq.push(date, value);
    if (err !== null) return fail("date", `${at}: ${err}`);
  }
  if (!found) return fail("schema", `no row for station ${station}`);
  return { ok: true, days: seq.days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    if (!sameExtract(extract, EXTRACT))
      throw new Error(
        `${ENGINE}: extract must be exactly { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] }`,
      );
    return {
      id: parserId(ENGINE, extract),
      requests(src, from, to) {
        const [, b] = requestWindow(from, to);
        // D+2 publication: the file is chosen by the year of to + 2 days
        const year = next(next(b)).y;
        const parts = endpointParts(src.endpoint);
        if (parts === null) throw new Error(`${ENGINE}: endpoint is not a latest-<Y-1>-<Y> file`);
        return [
          {
            url: `${BASE}Q_${parts.dept}_latest-${year - 1}-${year}_autres-parametres.csv.gz`,
          },
        ];
      },
      parse: parseOne,
    };
  },
};

/** The module helper; a manual entry has no reader (O23). */
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult {
  return manualProblem(entry) ?? engine.create(EXTRACT).parse(entry, [raw]);
}
