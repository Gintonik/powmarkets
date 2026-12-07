// `geosphere-klima@1` (docs/oracle.md §11.2): GeoSphere Austria klima-v2-1d CSV, column shneu_manu (new
// snow, cm, 24 h sum read at 06 UTC and labelled by its END date). `-1` / `-1.0` is the documented "kein
// Schnee" (0), blank is missing, never 0. cm to whole mm: x10, rounded down once (units.ts, exact bigint).
// Fail closed: any deviation fails the WHOLE response and yields no values (§3.6, O4).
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
  requestWindow,
  responseProblem,
  sameExtract,
  strictMm,
} from "../common.ts";

export const ENGINE = "geosphere-klima@1" as const;
export const HEADERS = [
  "time,station,shneu_manu,shneu_manu_flag,substation",
  "time,station,shneu_manu,substation",
] as const;
export const FLAG_CODES = ["0", "10", "11", "12", "20", "21", "22"] as const; // GeoSphere code list q21

const EXTRACT = { field: "shneu_manu" };
const HOST = "dataset.api.hub.geosphere.at";
const PATH = "/v1/station/historical/klima-v2-1d";
const ENDPOINT =
  /^https:\/\/dataset\.api\.hub\.geosphere\.at\/v1\/station\/historical\/klima-v2-1d(\?[^#]*)?$/;
const TIME = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T00:00\+00:00$/;
const STATION = /^[0-9]{1,8}$/;

const endpointOk = (url: string): boolean => ENDPOINT.test(url);

function parseOne(src: SourceEntry, responses: RawResponse[]): ParseResult {
  if (responses.length !== 1)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const raw = responses[0];
  if (raw === undefined) return fail("format", "no response");
  const bad = entryProblem(src, {
    unit: "cm",
    network: "geosphere",
    endpoint: endpointOk,
    encoding: "utf8",
    markers: { zero: ["-1", "-1.0"], trace: [], missing: [""], not_final: [] },
    day: (d) => d.tz === "UTC" && d.ends_at === "06:00" && d.label === "end",
  });
  if (bad !== null) return bad;
  const station = src.station?.station_id ?? "";
  if (!STATION.test(station)) return fail("schema", "station_id is not a GeoSphere station number");

  const http = responseProblem(raw, "text/csv");
  if (http !== null) return http;

  const b = raw.body;
  const bom = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  const csv = csvLines(latin1(b, bom ? 3 : 0), HEADERS);
  if (isFailure(csv)) return csv;
  const cellCount = csv.header === 0 ? 5 : 4;
  const flagAt = csv.header === 0 ? 3 : -1;

  const seq = new DaySeq();
  for (let i = 0; i < csv.lines.length; i++) {
    const at = `line ${i + 2}`;
    const cells = (csv.lines[i] ?? "").split(",");
    if (cells.length !== cellCount)
      return fail("format", `${at}: ${cells.length} cells, expected ${cellCount}`);
    if (cells[1] !== station) return fail("schema", `${at}: station is not ${station}`);
    const t = TIME.exec(cells[0] ?? "");
    const date =
      t === null
        ? null
        : boundedDate(digitsToInt(t[1] ?? ""), digitsToInt(t[2] ?? ""), digitsToInt(t[3] ?? ""));
    if (date === null) return fail("date", `${at}: bad time`);

    const cell = cells[2] ?? "";
    let value: { mm: number; final: boolean } | { missing: true; reason: "blank" };
    if (cell === "") value = { missing: true, reason: "blank" };
    else if (cell === "-1" || cell === "-1.0") value = { mm: 0, final: true };
    else {
      const v = strictMm(cell, "cm", src.max_daily_mm);
      if (!v.ok) return fail(v.error, `${at}: shneu_manu: ${v.detail}`);
      value = { mm: v.value, final: true };
    }
    if (flagAt >= 0) {
      const flag = cells[flagAt] ?? "";
      if (flag !== "" && !(FLAG_CODES as readonly string[]).includes(flag))
        return fail("format", `${at}: unknown quality flag ${JSON.stringify(flag)}`);
    }
    const err = seq.push(date, value);
    if (err !== null) return fail("date", `${at}: ${err}`);
  }
  return { ok: true, days: seq.days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    if (!sameExtract(extract, EXTRACT))
      throw new Error(`${ENGINE}: extract must be exactly { field: "shneu_manu" }`);
    return {
      id: parserId(ENGINE, extract),
      requests(src, from, to) {
        requestWindow(from, to);
        if (!endpointOk(src.endpoint))
          throw new Error(`${ENGINE}: endpoint is not a ${HOST}${PATH} URL`);
        const station = src.station?.station_id ?? "";
        if (!STATION.test(station)) throw new Error(`${ENGINE}: bad station_id`);
        return [
          {
            url: `https://${HOST}${PATH}?parameters=shneu_manu,shneu_manu_flag&station_ids=${station}&start=${from}&end=${to}&output_format=csv`,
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
