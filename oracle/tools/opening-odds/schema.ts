// Strict validators of everything the tool reads back (docs/pricing.md §11.3): the history, the factor
// table, a pricing file, the settle-manual record keys. Each failure is a `Refused` with a message
// that names what is wrong. Pure.
import { RESERVED_REGIONS, Refused } from "./args.ts";
import { NETWORK_PLANS } from "./networks.ts";
import { DET_MODELS, ENS_MODELS } from "./openmeteo.ts";

/** Anything with a `test(string)`: a RegExp, or a rule such as REGION_RE. */
export interface Matcher {
  test(v: string): boolean;
}
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Own-property lookup: never reaches Object.prototype (A5). */
export function own<T>(o: Record<string, T>, k: string): T | undefined {
  return Object.hasOwn(o, k) ? o[k] : undefined;
}

export type Band = "cold" | "mild" | "warm";
export const BANDS: readonly Band[] = ["cold", "mild", "warm"];

export interface HistoryRow {
  origin: string;
  key: string;
  region: string;
  start: string;
  n_days: number;
  band: Band;
  fc_mean_mm: number;
  obs_mm: number;
  partial: boolean;
  floor_mm?: 10;
  note?: string;
}
export interface History {
  format: "pow.pricing-history/1";
  version: number;
  fitted_on: string;
  rows: HistoryRow[];
}
export interface TableN {
  n: number;
  pooled_log: number;
  band: Partial<Record<Band, { n: number; adj_log: number }>>;
  regions: Record<string, { n: number; median_log: number; shrunk_log: number }>;
  stations: Record<
    string,
    { n: number; bands: Partial<Record<Band, { n: number; median_log: number }>> }
  >;
  residuals: Record<string, number[]>;
}
export interface Factors {
  format: "pow.pricing-factors/1";
  version: number;
  fitted_on: string;
  history_sha256: string;
  stations: Record<string, { region: string }>;
  tables: Record<string, TableN>;
}

/** Small assertion helpers that throw `Refused("<prefix>: <what>")`. */
export interface Checker {
  fail(what: string): never;
  obj(v: unknown, keys: readonly string[], where: string, optional?: readonly string[]): Obj;
  arr(v: unknown, where: string): unknown[];
  str(v: unknown, where: string): string;
  re(v: unknown, re: Matcher, where: string): string;
  num(v: unknown, where: string): number;
  int(v: unknown, where: string, min: number, max: number): number;
  bool(v: unknown, where: string): boolean;
  lit<T extends string>(v: unknown, allowed: readonly T[], where: string): T;
}
export function checker(prefix: string): Checker {
  const fail = (what: string): never => {
    throw new Refused(`${prefix}: ${what}`);
  };
  return {
    fail,
    obj(v, keys, where, optional = []) {
      if (!isObj(v)) return fail(`${where} is not an object`);
      for (const k of Object.keys(v))
        if (!keys.includes(k) && !optional.includes(k))
          return fail(`${where} has unknown key ${k}`);
      for (const k of keys) if (!(k in v)) return fail(`${where} lacks ${k}`);
      return v;
    },
    arr(v, where) {
      return Array.isArray(v) ? (v as unknown[]) : fail(`${where} is not an array`);
    },
    str(v, where) {
      return typeof v === "string" ? v : fail(`${where} is not a string`);
    },
    re(v, re, where) {
      return typeof v === "string" && re.test(v) ? v : fail(`${where} is not in the expected form`);
    },
    num(v, where) {
      return typeof v === "number" && Number.isFinite(v) ? v : fail(`${where} is not a number`);
    },
    int(v, where, min, max) {
      return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
        ? v
        : fail(`${where} is not an integer in ${min.toString()}..${max.toString()}`);
    },
    bool(v, where) {
      return typeof v === "boolean" ? v : fail(`${where} is not true or false`);
    },
    lit<T extends string>(v: unknown, allowed: readonly T[], where: string): T {
      const hit = allowed.find((a) => a === v);
      return hit ?? fail(`${where} is not one of ${allowed.join(", ")}`);
    },
  };
}

export const HEX64 = /^[0-9a-f]{64}$/;
export const DEC = /^(0|[1-9]\d*)$/;
const REGION_SHAPE = /^[A-Za-z0-9-]{1,32}$/;
/** A region name: 1..32 letters, digits or hyphens, and not one of the reserved names. */
export const REGION_RE: Matcher = {
  test: (v: string): boolean => REGION_SHAPE.test(v) && !RESERVED_REGIONS.includes(v),
};
/** A27.2: `<network>:<station_id>` for every network of the table, the id by the network's own key pattern. */
export const STATION_KEY_RE = new RegExp(
  `^(?:${Object.entries(NETWORK_PLANS)
    .map(([n, p]) => `${n}:(?:${p.keyRe.source.slice(1, -1)})`)
    .join("|")})$`,
);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function isRealDate(text: string): boolean {
  const m = DATE_RE.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The §11.3.3 row order: (n_days, key, start, origin). */
export const cmpRows = (a: HistoryRow, b: HistoryRow): number =>
  a.n_days - b.n_days ||
  cmpStr(a.key, b.key) ||
  cmpStr(a.start, b.start) ||
  cmpStr(a.origin, b.origin);

const ROW_KEYS = [
  "origin",
  "key",
  "region",
  "start",
  "n_days",
  "band",
  "fc_mean_mm",
  "obs_mm",
  "partial",
] as const;

/** history.json (§11.3.3): strict, normalised to the written key order. */
export function validateHistory(v: unknown): History {
  const c = checker("the history is malformed");
  const top = c.obj(v, ["format", "version", "fitted_on", "rows"], "the history");
  if (top["format"] !== "pow.pricing-history/1") c.fail("format is not pow.pricing-history/1");
  const version = c.int(top["version"], "version", 1, 1_000_000);
  const fittedOn = c.str(top["fitted_on"], "fitted_on");
  if (!isRealDate(fittedOn)) c.fail("fitted_on is not a date");
  const rows: HistoryRow[] = [];
  for (const [i, raw] of c.arr(top["rows"], "rows").entries()) {
    const where = `row ${i.toString()}`;
    const o = c.obj(raw, ROW_KEYS, where, ["floor_mm", "note"]);
    const origin = c.re(o["origin"], /^(research|market:(0|[1-9]\d*))$/, `${where} origin`);
    const key = c.re(o["key"], STATION_KEY_RE, `${where} key`);
    const region = c.re(o["region"], REGION_RE, `${where} region`);
    const start = c.str(o["start"], `${where} start`);
    if (!isRealDate(start)) c.fail(`${where} start is not a date`);
    const nDays = c.int(o["n_days"], `${where} n_days`, 1, 4);
    const band = c.lit(o["band"], BANDS, `${where} band`);
    const fc = c.num(o["fc_mean_mm"], `${where} fc_mean_mm`);
    if (fc < 0 || fc > 20_000 || Math.round(fc * 10) / 10 !== fc)
      c.fail(`${where} fc_mean_mm is not 0..20000 with one decimal`);
    const obs = c.int(o["obs_mm"], `${where} obs_mm`, 0, 4000);
    const partial = c.bool(o["partial"], `${where} partial`);
    const row: HistoryRow = {
      origin,
      key,
      region,
      start,
      n_days: nDays,
      band,
      fc_mean_mm: fc,
      obs_mm: obs,
      partial,
    };
    if ("floor_mm" in o) {
      if (o["floor_mm"] !== 10) c.fail(`${where} floor_mm is not 10`);
      row.floor_mm = 10;
    }
    if ("note" in o) {
      const note = c.str(o["note"], `${where} note`);
      const noteLen = Array.from(note).length;
      if (noteLen < 1 || noteLen > 200 || CONTROL_RE.test(note))
        c.fail(`${where} note is not 1..200 plain characters`);
      row.note = note;
    }
    rows.push(row);
  }
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (a === undefined || b === undefined) continue;
    const d = cmpRows(a, b);
    if (d === 0)
      c.fail(`duplicate row (${b.origin}, ${b.key}, ${b.start}, ${b.n_days.toString()})`);
    if (d > 0) c.fail("rows are not sorted by (n_days, key, start, origin)");
  }
  const regionOf = new Map<string, string>();
  for (const r of rows) {
    const prev = regionOf.get(r.key);
    if (prev !== undefined && prev !== r.region)
      throw new Refused(`station ${r.key} has two regions`);
    regionOf.set(r.key, r.region);
  }
  return { format: "pow.pricing-history/1", version, fitted_on: fittedOn, rows };
}

function ascending(c: Checker, xs: number[], where: string): number[] {
  for (let i = 1; i < xs.length; i++)
    if ((xs[i - 1] ?? 0) > (xs[i] ?? 0)) c.fail(`${where} is not ascending`);
  return xs;
}

/** factors.json (§11.3.4): strict. */
export function validateTable(v: unknown): Factors {
  const c = checker("the table is malformed");
  const top = c.obj(
    v,
    ["format", "version", "fitted_on", "history_sha256", "stations", "tables"],
    "the table",
  );
  if (top["format"] !== "pow.pricing-factors/1") c.fail("format is not pow.pricing-factors/1");
  const version = c.int(top["version"], "version", 1, 1_000_000);
  const fittedOn = c.str(top["fitted_on"], "fitted_on");
  if (!isRealDate(fittedOn)) c.fail("fitted_on is not a date");
  const sha = c.re(top["history_sha256"], HEX64, "history_sha256");
  const stations: Factors["stations"] = {};
  const st = top["stations"];
  if (!isObj(st)) c.fail("stations is not an object");
  for (const [k, x] of Object.entries(st as Obj)) {
    if (!STATION_KEY_RE.test(k)) c.fail(`station key ${k} is not valid`);
    const o = c.obj(x, ["region"], `stations.${k}`);
    stations[k] = { region: c.re(o["region"], REGION_RE, `stations.${k}.region`) };
  }
  const tables: Factors["tables"] = {};
  const tv = top["tables"];
  if (!isObj(tv)) c.fail("tables is not an object");
  for (const [nk, tx] of Object.entries(tv as Obj)) {
    if (!/^[1234]$/.test(nk)) c.fail(`tables.${nk}: the key is not 1, 2, 3 or 4`);
    const w = `tables.${nk}`;
    const t = c.obj(tx, ["n", "pooled_log", "band", "regions", "stations", "residuals"], w);
    const band: TableN["band"] = {};
    const bo = t["band"];
    if (!isObj(bo)) c.fail(`${w}.band is not an object`);
    for (const [b, bx] of Object.entries(bo as Obj)) {
      const bb = c.lit(b, BANDS, `${w}.band key`);
      const o = c.obj(bx, ["n", "adj_log"], `${w}.band.${b}`);
      band[bb] = {
        n: c.int(o["n"], `${w}.band.${b}.n`, 1, 1_000_000),
        adj_log: c.num(o["adj_log"], `${w}.band.${b}.adj_log`),
      };
    }
    const regions: TableN["regions"] = {};
    const ro = t["regions"];
    if (!isObj(ro)) c.fail(`${w}.regions is not an object`);
    for (const [r, rx] of Object.entries(ro as Obj)) {
      if (!REGION_RE.test(r) || r === "none") c.fail(`${w}.regions key ${r} is not valid`);
      const o = c.obj(rx, ["n", "median_log", "shrunk_log"], `${w}.regions.${r}`);
      regions[r] = {
        n: c.int(o["n"], `${w}.regions.${r}.n`, 1, 1_000_000),
        median_log: c.num(o["median_log"], `${w}.regions.${r}.median_log`),
        shrunk_log: c.num(o["shrunk_log"], `${w}.regions.${r}.shrunk_log`),
      };
    }
    const sts: TableN["stations"] = {};
    const so = t["stations"];
    if (!isObj(so)) c.fail(`${w}.stations is not an object`);
    for (const [k, sx] of Object.entries(so as Obj)) {
      if (!STATION_KEY_RE.test(k)) c.fail(`${w}.stations key ${k} is not valid`);
      const o = c.obj(sx, ["n", "bands"], `${w}.stations.${k}`);
      const bands: TableN["stations"][string]["bands"] = {};
      const bo2 = o["bands"];
      if (!isObj(bo2)) c.fail(`${w}.stations.${k}.bands is not an object`);
      for (const [b, bx] of Object.entries(bo2 as Obj)) {
        const bb = c.lit(b, BANDS, `${w}.stations.${k}.bands key`);
        const bo3 = c.obj(bx, ["n", "median_log"], `${w}.stations.${k}.bands.${b}`);
        bands[bb] = {
          n: c.int(bo3["n"], `${w}.stations.${k}.bands.${b}.n`, 1, 1_000_000),
          median_log: c.num(bo3["median_log"], `${w}.stations.${k}.bands.${b}.median_log`),
        };
      }
      sts[k] = { n: c.int(o["n"], `${w}.stations.${k}.n`, 1, 1_000_000), bands };
    }
    const residuals: TableN["residuals"] = {};
    const re = t["residuals"];
    if (!isObj(re)) c.fail(`${w}.residuals is not an object`);
    for (const [r, xs] of Object.entries(re as Obj)) {
      if (r !== "pooled" && !REGION_RE.test(r)) c.fail(`${w}.residuals key ${r} is not valid`);
      const list = c.arr(xs, `${w}.residuals.${r}`).map((x) => c.num(x, `${w}.residuals.${r}[]`));
      if (list.length === 0) c.fail(`${w}.residuals.${r} is empty`);
      residuals[r] = ascending(c, list, `${w}.residuals.${r}`);
    }
    if (residuals["pooled"] === undefined) c.fail(`${w}.residuals lacks pooled`);
    tables[nk] = {
      n: c.int(t["n"], `${w}.n`, 1, 1_000_000),
      pooled_log: c.num(t["pooled_log"], `${w}.pooled_log`),
      band,
      regions,
      stations: sts,
      residuals,
    };
  }
  return {
    format: "pow.pricing-factors/1",
    version,
    fitted_on: fittedOn,
    history_sha256: sha,
    stations,
    tables,
  };
}

// ---------------------------------------------------------------- pricing file (§11.3.1)

export interface ModelParts {
  model: string;
  hits: number;
  pairs: number;
  bps: number;
}
export interface LineOut {
  ens: ModelParts[];
  det: ModelParts[];
  /** A25.1: the four-model mean's part (absent in a pre-A25 file) */
  mean?: ModelParts;
  p_ens_bps: number;
  p_det_bps: number;
  /** A25.1: = mean.bps (absent in a pre-A25 file) */
  p_mean_bps?: number;
  opening_raw_bps: number;
  opening_bps: number;
  clamped: boolean;
}
export interface PricingLine extends LineOut {
  line_mm: number;
  why: string[];
}
export interface AnchorRow {
  local: string;
  at: string;
  mm: number | null;
  n_valid: number;
  why: string | null;
}
export interface FactorOut {
  region: string;
  region_from: "table" | "flag";
  how: "station+region" | "region" | "pooled";
  station_n: number;
  station_band_log: number | null;
  region_band_log: number;
  same_day: boolean;
  log_f: number;
  f: number;
  /** A21.3: the history station whose factor stands in (null: the station's own rows, or the region) */
  station_proxy?: string | null;
  /** A21.3 (nwac files only): sha256 of station-proxies.json beside the table */
  proxies_sha256?: string;
}
export interface PricingFile {
  kind: "pow.opening-odds/1";
  run_at: string;
  source_id: number;
  floor_mm: 10 | 20;
  station: {
    key: string;
    name: string;
    network: string;
    lat: number;
    lon: number;
    elevation_m: number;
  };
  tz: string;
  window: { start_local: string; end_local: string; start: string; end: string; n_days: number };
  lead_h: number;
  table: { version: number; sha256: string; n_days_table: string; history_sha256: string };
  forecast: {
    deterministic: { model: string; snow_mm: number; precip_mm: number; t_wet_c: number | null }[];
    F_mm: number;
    T_c: number | null;
    band: Band | null;
    ensemble: { model: string; members_mm: number[]; dropped: number }[];
  };
  factor: FactorOut;
  residuals: { from: string; values: number[] };
  lines: PricingLine[];
  fair: { line_mm: number; label: string; grid: "inch" | "5cm"; p_raw_bps: number };
  /** A22.3: spread of the four deterministic models' window snowfall (information) */
  model_spread: {
    min: { model: string; cm: number };
    max: { model: string; cm: number };
    ratio: number;
  };
  requested_mm: number[];
  line_scan: {
    set: "ens" | "det" | "mean";
    model: string;
    nearest_50_mm: number;
    band_25_35_mm: number[];
  }[];
  station_check: {
    anchors: AnchorRow[];
    held_back_to: string | null;
    latest_mm: number | null;
    max_hs_mm: number;
  };
  blocks: { code: string; text: string }[];
  warnings: string[];
  decision: "open" | "do_not_open";
  responses: { name: string; url: string; status: number; bytes: number; sha256: string }[];
}

const nullable = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null ? null : f(v));
const RUN_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function onePart(
  c: Checker,
  x: unknown,
  model: string,
  objWhere: string,
  fieldWhere: string,
): ModelParts {
  const o = c.obj(x, ["model", "hits", "pairs", "bps"], objWhere);
  if (o["model"] !== model) c.fail(`${objWhere} is not ${model}`);
  return {
    model,
    hits: c.int(o["hits"], `${fieldWhere}.hits`, 0, Number.MAX_SAFE_INTEGER),
    pairs: c.int(o["pairs"], `${fieldWhere}.pairs`, 0, Number.MAX_SAFE_INTEGER),
    bps: c.int(o["bps"], `${fieldWhere}.bps`, 0, 10_000),
  };
}

function partsList(c: Checker, v: unknown, models: readonly string[], where: string): ModelParts[] {
  const list = c.arr(v, where);
  if (list.length !== models.length)
    c.fail(`${where} does not list ${models.length.toString()} models`);
  return list.map((x, i) => onePart(c, x, models[i] ?? "", `${where}[${i.toString()}]`, where));
}

/** A13: requested_mm = the --line-cm values x 10 (1..300 cm, at most 10, no duplicates); required. */
function requestedList(v: unknown): number[] {
  const bad = new Refused("pricing file does not re-derive: requested_mm");
  if (!Array.isArray(v) || v.length > 10) throw bad;
  const out: number[] = [];
  for (const x of v as unknown[]) {
    if (
      typeof x !== "number" ||
      !Number.isInteger(x) ||
      x < 10 ||
      x > 3000 ||
      x % 10 !== 0 ||
      out.includes(x)
    )
      throw bad;
    out.push(x);
  }
  return out;
}

/** A pricing file, strict: exact keys, types and fixed model lists (attach step 2). */
export function validatePricing(v: unknown): PricingFile {
  const c = checker("the pricing file is malformed");
  const top = c.obj(
    v,
    [
      "kind",
      "run_at",
      "source_id",
      "floor_mm",
      "station",
      "tz",
      "window",
      "lead_h",
      "table",
      "forecast",
      "factor",
      "residuals",
      "lines",
      "fair",
      "model_spread",
      "line_scan",
      "station_check",
      "blocks",
      "warnings",
      "decision",
      "responses",
    ],
    "the pricing file",
    ["requested_mm"],
  );
  const requestedMm = requestedList(top["requested_mm"]);
  if (top["kind"] !== "pow.opening-odds/1") c.fail("kind is not pow.opening-odds/1");
  const runAt = c.re(top["run_at"], RUN_AT_RE, "run_at");
  if (Number.isNaN(Date.parse(runAt))) c.fail("run_at is not a time");
  const sO = c.obj(
    top["station"],
    ["key", "name", "network", "lat", "lon", "elevation_m"],
    "station",
  );
  const wO = c.obj(top["window"], ["start_local", "end_local", "start", "end", "n_days"], "window");
  const tO = c.obj(top["table"], ["version", "sha256", "n_days_table", "history_sha256"], "table");
  const fO = c.obj(
    top["forecast"],
    ["deterministic", "F_mm", "T_c", "band", "ensemble"],
    "forecast",
  );
  const det = c.arr(fO["deterministic"], "forecast.deterministic");
  if (det.length !== DET_MODELS.length) c.fail("forecast.deterministic does not list 4 models");
  const ens = c.arr(fO["ensemble"], "forecast.ensemble");
  if (ens.length !== ENS_MODELS.length) c.fail("forecast.ensemble does not list 4 models");
  const faO = c.obj(
    top["factor"],
    [
      "region",
      "region_from",
      "how",
      "station_n",
      "station_band_log",
      "region_band_log",
      "same_day",
      "log_f",
      "f",
    ],
    "factor",
    ["station_proxy", "proxies_sha256"],
  );
  // A21.3: the proxy fields exist on nwac files only (and then both)
  const isNwac = typeof sO["key"] === "string" && sO["key"].startsWith("nwac:");
  for (const k of ["station_proxy", "proxies_sha256"])
    if (k in faO !== isNwac) c.fail(isNwac ? `factor lacks ${k}` : `factor has unknown key ${k}`);
  const rO = c.obj(top["residuals"], ["from", "values"], "residuals");
  const residualValues = c
    .arr(rO["values"], "residuals.values")
    .map((x) => c.num(x, "residuals.values[]"));
  if (residualValues.length === 0) c.fail("residuals.values is empty");
  const scO = c.obj(
    top["station_check"],
    ["anchors", "held_back_to", "latest_mm", "max_hs_mm"],
    "station_check",
  );
  const floorRaw = top["floor_mm"];
  if (floorRaw !== 10 && floorRaw !== 20) return c.fail("floor_mm is not 10 or 20");
  const floorMm = floorRaw;
  const kind = "pow.opening-odds/1" as const;
  const file: PricingFile = {
    kind,
    run_at: runAt,
    source_id: c.int(top["source_id"], "source_id", 0, 65_535),
    floor_mm: floorMm,
    station: {
      key: c.re(sO["key"], STATION_KEY_RE, "station.key"),
      name: c.str(sO["name"], "station.name"),
      network: c.str(sO["network"], "station.network"),
      lat: c.num(sO["lat"], "station.lat"),
      lon: c.num(sO["lon"], "station.lon"),
      elevation_m: c.num(sO["elevation_m"], "station.elevation_m"),
    },
    tz: c.str(top["tz"], "tz"),
    window: {
      start_local: c.str(wO["start_local"], "window.start_local"),
      end_local: c.str(wO["end_local"], "window.end_local"),
      start: c.re(wO["start"], DEC, "window.start"),
      end: c.re(wO["end"], DEC, "window.end"),
      n_days: c.int(wO["n_days"], "window.n_days", 1, 4),
    },
    lead_h: c.num(top["lead_h"], "lead_h"),
    table: {
      version: c.int(tO["version"], "table.version", 1, 1_000_000),
      sha256: c.re(tO["sha256"], HEX64, "table.sha256"),
      n_days_table: c.re(tO["n_days_table"], DEC, "table.n_days_table"),
      history_sha256: c.re(tO["history_sha256"], HEX64, "table.history_sha256"),
    },
    forecast: {
      deterministic: det.map((x, i) => {
        const o = c.obj(
          x,
          ["model", "snow_mm", "precip_mm", "t_wet_c"],
          "forecast.deterministic[]",
        );
        if (o["model"] !== DET_MODELS[i]) c.fail(`forecast.deterministic[${i.toString()}] model`);
        return {
          model: DET_MODELS[i] ?? "",
          snow_mm: c.num(o["snow_mm"], "snow_mm"),
          precip_mm: c.num(o["precip_mm"], "precip_mm"),
          t_wet_c: nullable(o["t_wet_c"], (y) => c.num(y, "t_wet_c")),
        };
      }),
      F_mm: c.num(fO["F_mm"], "forecast.F_mm"),
      T_c: nullable(fO["T_c"], (y) => c.num(y, "forecast.T_c")),
      band: nullable(fO["band"], (y) => c.lit(y, BANDS, "forecast.band")),
      ensemble: ens.map((x, i) => {
        const o = c.obj(x, ["model", "members_mm", "dropped"], "forecast.ensemble[]");
        if (o["model"] !== ENS_MODELS[i]) c.fail(`forecast.ensemble[${i.toString()}] model`);
        const members = c.arr(o["members_mm"], "members_mm").map((y) => c.num(y, "members_mm[]"));
        if (members.length === 0) c.fail("members_mm is empty");
        return {
          model: ENS_MODELS[i] ?? "",
          members_mm: members,
          dropped: c.int(o["dropped"], "dropped", 0, 100_000),
        };
      }),
    },
    factor: {
      region: c.re(faO["region"], REGION_RE, "factor.region"),
      region_from: c.lit(faO["region_from"], ["table", "flag"] as const, "factor.region_from"),
      how: c.lit(faO["how"], ["station+region", "region", "pooled"] as const, "factor.how"),
      station_n: c.int(faO["station_n"], "factor.station_n", 0, 1_000_000),
      station_band_log: nullable(faO["station_band_log"], (y) =>
        c.num(y, "factor.station_band_log"),
      ),
      region_band_log: c.num(faO["region_band_log"], "factor.region_band_log"),
      same_day: c.bool(faO["same_day"], "factor.same_day"),
      log_f: c.num(faO["log_f"], "factor.log_f"),
      f: c.num(faO["f"], "factor.f"),
      ...(isNwac
        ? {
            station_proxy: nullable(faO["station_proxy"], (y) =>
              c.re(y, STATION_KEY_RE, "factor.station_proxy"),
            ),
            proxies_sha256: c.re(faO["proxies_sha256"], HEX64, "factor.proxies_sha256"),
          }
        : {}),
    },
    residuals: { from: c.str(rO["from"], "residuals.from"), values: residualValues },
    lines: c.arr(top["lines"], "lines").map((x, i) => {
      const w = `lines[${i.toString()}]`;
      const o = c.obj(
        x,
        [
          "line_mm",
          "why",
          "ens",
          "det",
          "p_ens_bps",
          "p_det_bps",
          "opening_raw_bps",
          "opening_bps",
          "clamped",
        ],
        w,
        ["mean", "p_mean_bps"],
      );
      // A25.4: a line has both `mean` and `p_mean_bps` or neither (a pre-A25 file)
      if ("mean" in o !== "p_mean_bps" in o) c.fail(`${w} has only one of mean and p_mean_bps`);
      const hasMean = "mean" in o;
      return {
        line_mm: c.int(o["line_mm"], `${w}.line_mm`, 10, 1_000_000),
        why: c
          .arr(o["why"], `${w}.why`)
          .map((y) =>
            c.lit(
              y,
              ["nearest_50", "point", "requested", "fair", "fair_up"] as const,
              `${w}.why[]`,
            ),
          ),
        ens: partsList(c, o["ens"], ENS_MODELS, `${w}.ens`),
        det: partsList(c, o["det"], DET_MODELS, `${w}.det`),
        ...(hasMean ? { mean: onePart(c, o["mean"], "mean", `${w}.mean`, `${w}.mean`) } : {}),
        p_ens_bps: c.int(o["p_ens_bps"], `${w}.p_ens_bps`, 0, 10_000),
        p_det_bps: c.int(o["p_det_bps"], `${w}.p_det_bps`, 0, 10_000),
        ...(hasMean ? { p_mean_bps: c.int(o["p_mean_bps"], `${w}.p_mean_bps`, 0, 10_000) } : {}),
        opening_raw_bps: c.int(o["opening_raw_bps"], `${w}.opening_raw_bps`, 0, 10_000),
        opening_bps: c.int(o["opening_bps"], `${w}.opening_bps`, 0, 10_000),
        clamped: c.bool(o["clamped"], `${w}.clamped`),
      };
    }),
    fair: ((): PricingFile["fair"] => {
      const o = c.obj(top["fair"], ["line_mm", "label", "grid", "p_raw_bps"], "fair");
      return {
        line_mm: c.int(o["line_mm"], "fair.line_mm", 10, 1_000_000),
        label: c.str(o["label"], "fair.label"),
        grid: c.lit(o["grid"], ["inch", "5cm"] as const, "fair.grid"),
        p_raw_bps: c.int(o["p_raw_bps"], "fair.p_raw_bps", 0, 10_000),
      };
    })(),
    model_spread: ((): PricingFile["model_spread"] => {
      const o = c.obj(top["model_spread"], ["min", "max", "ratio"], "model_spread");
      const end = (v: unknown, w: string): { model: string; cm: number } => {
        const e = c.obj(v, ["model", "cm"], w);
        return {
          model: c.lit(e["model"], DET_MODELS, `${w}.model`),
          cm: c.num(e["cm"], `${w}.cm`),
        };
      };
      return {
        min: end(o["min"], "model_spread.min"),
        max: end(o["max"], "model_spread.max"),
        ratio: c.num(o["ratio"], "model_spread.ratio"),
      };
    })(),
    requested_mm: requestedMm,
    line_scan: c.arr(top["line_scan"], "line_scan").map((x, i) => {
      const w = `line_scan[${i.toString()}]`;
      const o = c.obj(x, ["set", "model", "nearest_50_mm", "band_25_35_mm"], w);
      return {
        set: c.lit(o["set"], ["ens", "det", "mean"] as const, `${w}.set`),
        model: c.str(o["model"], `${w}.model`),
        nearest_50_mm: c.int(o["nearest_50_mm"], `${w}.nearest_50_mm`, 10, 3000),
        band_25_35_mm: c
          .arr(o["band_25_35_mm"], `${w}.band_25_35_mm`)
          .map((y) => c.int(y, `${w}.band_25_35_mm[]`, 10, 3000)),
      };
    }),
    station_check: {
      anchors: c.arr(scO["anchors"], "station_check.anchors").map((x, i) => {
        const w = `station_check.anchors[${i.toString()}]`;
        const o = c.obj(x, ["local", "at", "mm", "n_valid", "why"], w);
        return {
          local: c.str(o["local"], `${w}.local`),
          at: c.re(o["at"], DEC, `${w}.at`),
          mm: nullable(o["mm"], (y) => c.int(y, `${w}.mm`, 0, 1_000_000)),
          n_valid: c.int(o["n_valid"], `${w}.n_valid`, 0, 100_000),
          why: nullable(o["why"], (y) => c.str(y, `${w}.why`)),
        };
      }),
      held_back_to: nullable(scO["held_back_to"], (y) => c.str(y, "station_check.held_back_to")),
      latest_mm: nullable(scO["latest_mm"], (y) =>
        c.int(y, "station_check.latest_mm", 0, 1_000_000),
      ),
      max_hs_mm: c.int(scO["max_hs_mm"], "station_check.max_hs_mm", 1, 1_000_000),
    },
    blocks: c.arr(top["blocks"], "blocks").map((x) => {
      const o = c.obj(x, ["code", "text"], "blocks[]");
      return { code: c.str(o["code"], "block code"), text: c.str(o["text"], "block text") };
    }),
    warnings: c.arr(top["warnings"], "warnings").map((x) => c.str(x, "warnings[]")),
    decision: c.lit(top["decision"], ["open", "do_not_open"] as const, "decision"),
    responses: c.arr(top["responses"], "responses").map((x) => {
      const o = c.obj(x, ["name", "url", "status", "bytes", "sha256"], "responses[]");
      return {
        name: c.str(o["name"], "response name"),
        url: c.str(o["url"], "response url"),
        status: c.int(o["status"], "response status", 100, 599),
        bytes: c.int(o["bytes"], "response bytes", 0, 100_000_000),
        sha256: c.re(o["sha256"], HEX64, "response sha256"),
      };
    }),
  };
  if (file.lines.length === 0) c.fail("lines is empty");
  // A25.6: a file mixing the two forms is refused
  if (new Set(file.lines.map((l) => l.mean !== undefined)).size > 1)
    c.fail("lines mix the A25 form (mean) and the earlier form");
  for (let i = 1; i < file.lines.length; i++)
    if ((file.lines[i - 1]?.line_mm ?? 0) >= (file.lines[i]?.line_mm ?? 0))
      c.fail("lines are not ascending and unique");
  return file;
}
