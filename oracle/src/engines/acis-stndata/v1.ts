// `acis-stndata@1` (docs/oracle.md §11.2): NOAA RCC-ACIS StnData, element `snow` (daily snowfall, inches)
// with add code `t` (time of observation, local standard time). `T` (trace) is 0, `M` is missing
// (not measured), `S` and `<n>A` (an accumulation over several days) are flagged for every day involved.
// The day ends at the observation hour (label end), in LOCAL STANDARD TIME, so the entry's day.tz must be a
// fixed-offset zone (Etc/GMT+N) and ends_at the observation hour: a value counts only when `obs` is that
// hour (24 is 0). An hour of 0 (ACIS gives 0 when the hour is not recorded, e.g. GHCN-D history) or any
// other hour is flagged. `parseBacktest` (recorded history only, never registered, never used by the
// signers) also accepts obs 0.
// inches to whole mm: x25.4, rounded down once (units.ts, exact bigint; 1 in = 25.4 mm exactly).
// Fail closed (§3.6, O4): any deviation fails the WHOLE response and yields no values.
import type { EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import {
  DaySeq,
  boundedDate,
  digitsToInt,
  entryProblem,
  fail,
  manualProblem,
  requestWindow,
  responseProblem,
  sameExtract,
  strictMm,
} from "../common.ts";

export const ENGINE = "acis-stndata@1" as const;

const EXTRACT = { field: "snow" };
const ENDPOINT = /^https:\/\/data\.rcc-acis\.org\/StnData(\?[^#]*)?$/;
const ENDS_AT = /^([01][0-9]|2[0-3]):00$/;
const FIXED_TZ = /^Etc\/GMT\+([1-9]|1[0-2])$/;
const ACCUMULATED = /^([0-9]+(\.[0-9]*)?|\.[0-9]+|[TMS])A$/;
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;

type Item = [string, string, number];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The `[date, [value, obs]]` items of the `data` array, or a failure. */
function items(data: unknown[]): Item[] | ParseResult {
  const out: Item[] = [];
  for (let i = 0; i < data.length; i++) {
    const it = data[i];
    const at = `data[${i}]`;
    if (!Array.isArray(it) || it.length !== 2)
      return fail("format", `${at}: not [date, [value, obs]]`);
    const date: unknown = it[0];
    const pair: unknown = it[1];
    if (typeof date !== "string") return fail("format", `${at}: date is not a string`);
    if (!Array.isArray(pair) || pair.length !== 2) return fail("format", `${at}: not [value, obs]`);
    const value: unknown = pair[0];
    const obs: unknown = pair[1];
    if (typeof value !== "string") return fail("format", `${at}: value is not a string`);
    if (typeof obs !== "number" || !Number.isInteger(obs) || obs < 0 || obs > 24)
      return fail("format", `${at}: obs is not an integer 0-24`);
    out.push([date, value, obs]);
  }
  return out;
}

/** `acceptObs0`: the backtest version also takes values whose observation hour is 0 (not recorded). */
function parseWith(src: SourceEntry, responses: RawResponse[], acceptObs0: boolean): ParseResult {
  if (responses.length !== 1)
    return fail("format", `expected exactly 1 response, got ${responses.length}`);
  const raw = responses[0];
  if (raw === undefined) return fail("format", "no response");
  const bad = entryProblem(src, {
    unit: "in",
    network: "noaa-acis",
    endpoint: (u) => ENDPOINT.test(u),
    encoding: "utf8",
    markers: { zero: [], trace: ["T"], missing: ["M"], not_final: [] },
    day: (d) => d.label === "end" && ENDS_AT.test(d.ends_at) && FIXED_TZ.test(d.tz),
  });
  if (bad !== null) return bad;
  const station = src.station?.station_id ?? "";
  const endsAt = ENDS_AT.exec(src.day.ends_at);
  const hour = digitsToInt(endsAt?.[1] ?? "0");

  const http = responseProblem(raw, "application/json");
  if (http !== null) return http;

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw.body);
  } catch {
    return fail("schema", "body is not UTF-8");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fail("format", "body is not valid JSON (truncated?)");
  }
  if (!isObject(json)) return fail("schema", "top level is not an object");
  const keys = Object.keys(json).sort();
  if (keys.length !== 2 || keys[0] !== "data" || keys[1] !== "meta")
    return fail("schema", "top-level keys are not exactly meta and data");
  const meta = json["meta"];
  const sids = isObject(meta) ? meta["sids"] : undefined;
  if (!Array.isArray(sids) || !sids.every((s) => typeof s === "string"))
    return fail("schema", "meta.sids is not an array of strings");
  if (!sids.some((s) => s.split(" ", 1)[0] === station))
    return fail("schema", `meta.sids does not name station ${station}`);
  const data = json["data"];
  if (!Array.isArray(data)) return fail("format", "data is not an array");
  if (data.length === 0) return fail("empty", "data is empty");

  const list = items(data);
  if (!Array.isArray(list)) return list;
  const seq = new DaySeq();
  for (let i = 0; i < list.length; i++) {
    const [dateText, value, obs] = list[i] as Item;
    const at = `data[${i}]`;
    const d = DATE.exec(dateText);
    const date =
      d === null
        ? null
        : boundedDate(digitsToInt(d[1] ?? ""), digitsToInt(d[2] ?? ""), digitsToInt(d[3] ?? ""));
    if (date === null) return fail("date", `${at}: bad date`);

    let cell:
      { mm: number; final: boolean } | { missing: true; reason: "not_measured" | "flagged" };
    if (value === "M") cell = { missing: true, reason: "not_measured" };
    else if (value === "S" || ACCUMULATED.test(value)) {
      // an accumulation (S, <n>A, TA, ...) covers several days: missing for each, never range-checked
      cell = { missing: true, reason: "flagged" };
    } else {
      const v = strictMm(value === "T" ? "0" : value, "in", src.max_daily_mm);
      if (!v.ok) return fail(v.error, `${at}: snow: ${v.detail}`);
      // obs 0 means "hour not recorded", never midnight: a midnight station reports 24
      const atHour =
        (hour !== 0 && obs === hour) || (hour === 0 && obs === 24) || (acceptObs0 && obs === 0);
      cell = atHour ? { mm: v.value, final: true } : { missing: true, reason: "flagged" };
    }
    const err = seq.push(date, cell);
    if (err !== null) return fail("date", `${at}: ${err}`);
  }
  return { ok: true, days: seq.days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    if (!sameExtract(extract, EXTRACT))
      throw new Error(`${ENGINE}: extract must be exactly { field: "snow" }`);
    return {
      id: parserId(ENGINE, extract),
      requests(src, from, to) {
        requestWindow(from, to);
        if (!ENDPOINT.test(src.endpoint))
          throw new Error(`${ENGINE}: endpoint is not a data.rcc-acis.org StnData URL`);
        const params = {
          sid: src.station?.station_id ?? "",
          sdate: from,
          edate: to,
          elems: [{ name: "snow", add: "t" }],
          meta: ["name", "sids"],
        };
        return [
          {
            url: `https://data.rcc-acis.org/StnData?params=${encodeURIComponent(JSON.stringify(params))}`,
          },
        ];
      },
      parse: (src, responses) => parseWith(src, responses, false),
    };
  },
};

/** The module helper; a manual entry has no reader (O23). */
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult {
  return manualProblem(entry) ?? engine.create(EXTRACT).parse(entry, [raw]);
}

/**
 * BACKTEST ONLY (§12.1): like `parse`, but a value whose observation hour is 0 ("not recorded", as in
 * the GHCN-D history) counts. This is NOT an engine: it is not in ENGINES and no signer, scheduler or
 * pin uses it; it exists so the recorded history can be replayed in tests.
 */
export function parseBacktest(raw: RawResponse, entry: SourceEntry): ParseResult {
  return manualProblem(entry) ?? parseWith(entry, [raw], true);
}
