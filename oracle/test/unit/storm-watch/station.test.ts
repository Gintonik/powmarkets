// docs/components/storm-watch.md, "Station basis" (Decisions 31-39): tests for the station helper
// oracle/tools/storm-watch/station.ts, written from the spec before the helper exists.
//
// Names chosen here where the spec leaves them open (the developer matches them):
//   oracle/tools/storm-watch/station.ts
//     export async function runStation(io: StationIo): Promise<number>
//       io = { argv: string[]; stdout(line: string): void; stderr(line: string): void;
//              fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> }      (a subset of ToolIo)
//       argv = ["--sources", <path>, "--table", <factors.json>, "--now", <unix s>]
//       Returns the exit code: 0 with the JSON object of Decision 32 on stdout (all stdout lines joined with "\n"
//       must parse as that one object), 1 when loadSources or the table is refused (message on stderr, nothing
//       on stdout), 2 for a bad command line. Network failures never make it non-zero.
//     CLI under `if (import.meta.main)` with the real process io (like resorts.ts / toolMain).
//   oracle/tools/opening-odds/price.ts: `fetchOne` and `USER_AGENT` exported (Decision 32).
//
// Fixtures: test/fixtures/pricing/sources.yaml (410 Alyeska SNOTEL 1103 UTC-9, 411 Sounkyo JMA Asia/Tokyo UTC+9,
// 413 SNOTEL 9999 in no table, 420 retired, 421 HN_SUM resort report, 422 JMA on Asia/Kolkata UTC+05:30, 423 JMA,
// 430 Snowbird SNOTEL 766 America/Denver) plus a copy of oracle/sources.yaml entry 435 (Mt. Hood Timberline,
// SNOTEL 651, America/Los_Angeles UTC-8). nwac entries from test/fixtures/pricing/sources-nwac.yaml renumbered
// 512-514 (nwac:5 Baker, nwac:27 Crystal, nwac:14 Stevens). The factor table is a frozen copy of
// tools/opening-odds/data (history.json + factors.json, 2026-12-05) in test/fixtures/storm-watch/table/, so the
// Mt Hood vector (log_f -0.117758 for a 3-day mild window) does not move when the live table is refitted.
// Open-Meteo is never contacted: io.fetch is a fake that builds bodies from the request URL.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { FIXTURES, ORACLE_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  DET_MODELS,
  H as HOUR_MS,
  TEST_PROXIES,
  TEST_PROXIES_BYTES,
  alyeska,
  fakeNet,
  jsonText,
  priceArgv,
  pricingFile,
  r1,
  r2,
  refFactor,
  runCli,
  writeSourcesText,
  type Band,
  type DetModel,
  type Env,
  type Factors,
  type Src,
} from "../../helpers/pricing.ts";

// ---------------------------------------------------------------- the contract

interface StationIo {
  argv: string[];
  stdout(line: string): void;
  stderr(line: string): void;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Decision 40 (g): the clock of the 150 s budget, in ms (default Date.now). The helper reads
   * it at its start and before each batch; tests inject a fake one advanced by fetch and sleep.
   */
  nowMs?: () => number;
}
interface StationModule {
  runStation: (io: StationIo) => Promise<number>;
}
const tool = (): Promise<StationModule> => import("../../../tools/storm-watch/station.ts");

type ModelName = "ECMWF" | "GFS" | "ICON" | "GEM";
const MODEL_NAMES: readonly ModelName[] = ["ECMWF", "GFS", "ICON", "GEM"];
const NAME_OF: Record<DetModel, ModelName> = {
  ecmwf_ifs025: "ECMWF",
  gfs_seamless: "GFS",
  icon_seamless: "ICON",
  gem_seamless: "GEM",
};

interface OutWindow {
  start: number;
  end: number;
  days: number;
  F_cm: number;
  expected_cm: number;
  models_cm: Record<ModelName, number>;
  adj_models_cm: Record<ModelName, number>;
  T_c: number | null;
  band: Band | null;
  f: number;
  region: string;
  region_note?: string;
}
interface OutSource {
  station: string;
  key: string;
  elevation_m: number;
  windows: OutWindow[];
}
interface HelperOut {
  format: string;
  now: number;
  sources: Record<string, OutSource>;
  unavailable: Record<string, string>;
}

// ---------------------------------------------------------------- environment

type Obj = Record<string, unknown>;
type Doc = { version: number; sources: Obj[] };

const readDoc = (p: string): Doc => parseYaml(readFileSync(p, "utf8")) as Doc;
const BASE = readDoc(join(FIXTURES, "pricing", "sources.yaml"));
const NWAC = readDoc(join(FIXTURES, "pricing", "sources-nwac.yaml"));
const REAL = readDoc(join(ORACLE_ROOT, "sources.yaml"));
const TABLE_FIX = join(FIXTURES, "storm-watch", "table");
const FACTORS = JSON.parse(readFileSync(join(TABLE_FIX, "factors.json"), "utf8")) as Factors;

const byId = (doc: Doc, id: number): Obj => {
  const e = doc.sources.find((x) => x["id"] === id);
  assert.ok(e, `no entry ${id.toString()}`);
  return structuredClone(e);
};
/** oracle/sources.yaml 435 (Mt. Hood Timberline, SNOTEL 651 at 1640 m, day America/Los_Angeles 08:00), made manual. */
function mtHood(): Obj {
  const e = byId(REAL, 435);
  // an auto entry needs a parser_hash in the lock (the test lock has none): settled by hand here
  e["settlement"] = "manual";
  delete e["hand_fallback"];
  delete e["parser"];
  delete e["publish_lag_min"];
  return e;
}
/** sources-nwac.yaml 412-414 renumbered 512-514 (ids and keys must not clash with sources.yaml 413). */
function nwacEntries(): Obj[] {
  return [412, 413, 414].map((id) => {
    const e = byId(NWAC, id);
    e["id"] = id + 100;
    e["key"] = `${String(e["key"])}-sw`;
    return e;
  });
}

interface Built {
  dir: string;
  sources: string;
  table: string;
  doc: Doc;
  proxiesBytes: Buffer;
}
function build(
  o: { nwac?: boolean; only?: number[]; extra?: Obj[]; proxies?: Buffer | null } = {},
): Built {
  const dir = makeTmpDir("storm-watch-station");
  const doc = structuredClone(BASE);
  doc.sources.push(mtHood());
  if (o.nwac === true) doc.sources.push(...nwacEntries());
  if (o.extra !== undefined) doc.sources.push(...o.extra);
  if (o.only !== undefined)
    doc.sources = doc.sources.filter((e) => o.only?.includes(e["id"] as number));
  const sources = writeSourcesText(join(dir, "cfg"), stringifyYaml(doc));
  mkdirSync(join(dir, "tbl"));
  copyFileSync(join(TABLE_FIX, "history.json"), join(dir, "tbl", "history.json"));
  copyFileSync(join(TABLE_FIX, "factors.json"), join(dir, "tbl", "factors.json"));
  const proxiesBytes = o.proxies === undefined ? TEST_PROXIES_BYTES : o.proxies;
  if (proxiesBytes !== null) writeFileSync(join(dir, "tbl", "station-proxies.json"), proxiesBytes);
  return {
    dir,
    sources,
    table: join(dir, "tbl", "factors.json"),
    doc,
    proxiesBytes: proxiesBytes ?? TEST_PROXIES_BYTES,
  };
}

/** Decision 31: enabled, kind station, metric DEPTH_GAIN, with a station block. */
const qualifying = (doc: Doc): Obj[] =>
  doc.sources.filter(
    (e) =>
      e["status"] === "enabled" &&
      e["kind"] === "station" &&
      e["metric"] === "DEPTH_GAIN" &&
      typeof e["station"] === "object" &&
      e["station"] !== null,
  );
const st = (e: Obj): Obj => e["station"] as Obj;
const keyOf = (e: Obj): string => `${String(st(e)["network"])}:${String(st(e)["station_id"])}`;
const idsOf = (es: Obj[]): string[] => es.map((e) => String(e["id"])).sort();

// ---------------------------------------------------------------- fake Open-Meteo

interface Loc {
  lat: number;
  lon: number;
  elev: number;
}
type V = number | null;
type Wx = (loc: Loc, model: DetModel, tMs: number) => { snow: V; precip: V; temp: V };

/** Snow in whole tenths of a cm (so model totals are whole mm), precipitation sometimes 0, temperatures mixed. */
const defaultWx: Wx = (loc, model, t) => {
  const h = Math.floor(t / HOUR_MS);
  const k = DET_MODELS.indexOf(model);
  const s = (h * h + k * 3 + Math.round(Math.abs(loc.lat))) % 7;
  return {
    snow: s / 10,
    precip: k === 3 && h % 2 === 0 ? 0 : 0.5,
    temp: -4 + k + (Math.floor(h / 24) % 5) * 0.75,
  };
};

interface Req {
  url: URL;
  init: RequestInit | undefined;
  locs: Loc[];
  t: number;
}
interface Net {
  fetch: typeof globalThis.fetch;
  sleep: (ms: number) => Promise<void>;
  reqs: Req[];
  /** fetch and sleep calls in order */
  events: ({ kind: "fetch"; t: number } | { kind: "sleep"; ms: number })[];
}
const isoMin = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function omBody(u: URL, loc: Loc, wx: Wx, elevOff: number): Obj {
  const start = Date.parse(`${u.searchParams.get("start_date") ?? ""}T00:00:00Z`);
  const end = Date.parse(`${u.searchParams.get("end_date") ?? ""}T23:00:00Z`);
  const hours: number[] = [];
  for (let t = start; t <= end; t += HOUR_MS) hours.push(t);
  const hourly: Record<string, unknown[]> = { time: hours.map(isoMin) };
  const units: Record<string, string> = { time: "iso8601" };
  for (const m of DET_MODELS) {
    const vals = hours.map((t) => wx(loc, m, t));
    hourly[`snowfall_${m}`] = vals.map((v) => v.snow);
    hourly[`precipitation_${m}`] = vals.map((v) => v.precip);
    hourly[`temperature_2m_${m}`] = vals.map((v) => v.temp);
    units[`snowfall_${m}`] = "cm";
    units[`precipitation_${m}`] = "mm";
    units[`temperature_2m_${m}`] = "°C";
  }
  return {
    latitude: loc.lat,
    longitude: loc.lon,
    generationtime_ms: 0.5,
    utc_offset_seconds: 0,
    timezone: "GMT",
    timezone_abbreviation: "GMT",
    elevation: loc.elev + elevOff,
    hourly_units: units,
    hourly,
  };
}

const json = (v: unknown, status = 200): Response =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

function omServer(
  o: {
    wx?: Wx;
    elevOff?: (loc: Loc) => number;
    /** override the response of request number i (0-based); undefined = the normal one */
    respond?: (
      u: URL,
      locs: Loc[],
      i: number,
      normal: () => unknown,
    ) => Response | Error | undefined;
    noLocationId?: boolean;
  } = {},
): Net {
  const reqs: Req[] = [];
  const events: Net["events"] = [];
  const t0 = performance.now();
  const f = (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const u = new URL(url);
    const list = (k: string): number[] => (u.searchParams.get(k) ?? "").split(",").map(Number);
    const lats = list("latitude");
    const lons = list("longitude");
    const elevs = list("elevation");
    const locs = lats.map((lat, i) => ({ lat, lon: lons[i] ?? NaN, elev: elevs[i] ?? NaN }));
    const t = performance.now() - t0;
    reqs.push({ url: u, init, locs, t });
    events.push({ kind: "fetch", t });
    const i = reqs.length - 1;
    const normal = (): unknown => {
      const bodies = locs.map((loc, k) => {
        const b = omBody(u, loc, o.wx ?? defaultWx, o.elevOff?.(loc) ?? 0);
        if (locs.length > 1 && o.noLocationId !== true) b["location_id"] = k;
        return b;
      });
      return bodies.length === 1 ? bodies[0] : bodies;
    };
    const r = o.respond?.(u, locs, i, normal);
    if (r instanceof Error) return Promise.reject(r);
    if (r !== undefined) return Promise.resolve(r);
    return Promise.resolve(json(normal()));
  };
  return {
    fetch: f,
    sleep: (ms: number) => {
      events.push({ kind: "sleep", ms });
      return Promise.resolve();
    },
    reqs,
    events,
  };
}

// ---------------------------------------------------------------- running the helper

const NOW = Date.UTC(2026, 11, 5, 8, 10) / 1000; // 2026-12-05T08:10Z
const HORIZON = 168 * 3600;

interface Run {
  code: number;
  out: string[];
  err: string[];
}
async function runHelper(argv: string[], net: Net | null, clock?: () => number): Promise<Run> {
  const mod = await tool();
  const out: string[] = [];
  const err: string[] = [];
  const io: StationIo = {
    argv,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    fetch: net?.fetch ?? (() => Promise.reject(new Error("test: no network expected"))),
    sleep: net?.sleep ?? (() => Promise.resolve()),
    ...(clock === undefined ? {} : { nowMs: clock }),
  };
  const code = await mod.runStation(io);
  return { code, out, err };
}
const argvOf = (b: Built, now = NOW): string[] => [
  "--sources",
  b.sources,
  "--table",
  b.table,
  "--now",
  String(now),
];
function parsed(r: Run): HelperOut {
  assert.equal(r.code, 0, `exit ${r.code.toString()}; stderr:\n${r.err.join("\n")}`);
  const text = r.out.join("\n");
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    assert.fail(`stdout is not one JSON object:\n${text.slice(0, 500)}`);
  }
  return v as HelperOut;
}
async function runOk(b: Built, net: Net, now = NOW): Promise<HelperOut> {
  return parsed(await runHelper(argvOf(b, now), net));
}

// ---------------------------------------------------------------- the reference (independent of the helper)

/** UTC offsets in December (no DST anywhere in these zones then). */
const OFFSET_H: Record<string, number> = {
  "America/Los_Angeles": -8,
  "America/Denver": -7,
  "America/Anchorage": -9,
  "Asia/Tokyo": 9,
  "Asia/Kolkata": 5.5,
  UTC: 0,
};
/** Day boundaries (unix s) of an entry's measuring day for local dates 2026-12-01..2026-12-25. */
function boundaries(e: Obj): number[] {
  const day = e["day"] as { tz: string; ends_at: string };
  const off = OFFSET_H[day.tz];
  assert.ok(off !== undefined, `test: no December offset for ${day.tz}`);
  const [hh, mm] = day.ends_at.split(":").map(Number);
  const out: number[] = [];
  for (let d = 1; d <= 25; d++)
    out.push(Date.UTC(2026, 11, d, hh ?? 0, mm ?? 0) / 1000 - off * 3600);
  return out;
}
/** Decision 32: [b_i, b_i+n] for n = 2, 3, 4, b_i > now, b_i+n <= now + 168 h, on whole UTC hours. */
function refSpans(e: Obj, now: number): { start: number; end: number; days: number }[] {
  const b = boundaries(e).filter((x) => x > now && x <= now + HORIZON);
  const out: { start: number; end: number; days: number }[] = [];
  for (const n of [2, 3, 4])
    for (let i = 0; i + n < b.length; i++) {
      const start = b[i] ?? 0;
      const end = b[i + n] ?? 0;
      if (start % 3600 !== 0 || end % 3600 !== 0) continue;
      out.push({ start, end, days: n });
    }
  return out;
}

const adjMm = (logF: number, mm: number): number =>
  Math.round(Math.max(0, Math.exp(logF) * (mm + 10) - 10));
const bandOf = (t: number | null): Band | null =>
  t === null ? null : t < -1.5 ? "cold" : t < 0.5 ? "mild" : "warm";

interface RefWindow {
  start: number;
  end: number;
  days: number;
  F_mm: number;
  expected_cm: number;
  models_cm: Record<ModelName, number>;
  adj_models_cm: Record<ModelName, number>;
  T_c: number | null;
  band: Band | null;
  f: number;
  log_f: number;
  region: string;
}
/** Region rule of Decision 32: the table's; else an nwac proxy's table region; else none. */
function regionFor(key: string, proxiesBytes: Buffer): string | undefined {
  if (FACTORS.stations[key] !== undefined) return undefined; // refFactor takes the table's
  const proxies = JSON.parse(proxiesBytes.toString("utf8")) as Record<string, { proxy: string }>;
  const p = key.startsWith("nwac:") ? proxies[key]?.proxy : undefined;
  const pr = p === undefined ? undefined : FACTORS.stations[p]?.region;
  return pr ?? "none";
}
function refWindow(
  e: Obj,
  span: { start: number; end: number; days: number },
  now: number,
  wx: Wx,
  proxiesBytes: Buffer,
): RefWindow | null {
  const loc: Loc = {
    lat: st(e)["lat"] as number,
    lon: st(e)["lon"] as number,
    elev: st(e)["elevation_m"] as number,
  };
  const hours: number[] = [];
  for (let t = span.start * 1000 + HOUR_MS; t <= span.end * 1000; t += HOUR_MS) hours.push(t);
  const det: { model: DetModel; snow_mm: number; t_wet: number | null }[] = [];
  for (const m of DET_MODELS) {
    let sn = 0;
    let pt = 0;
    let pw = 0;
    for (const t of hours) {
      const v = wx(loc, m, t);
      if (v.snow === null || v.precip === null || v.temp === null) return null; // incomplete: skipped
      // implausible (price's A7 bounds): skipped too (Decision 40 b)
      if (
        v.snow < 0 ||
        v.snow > 30 ||
        v.precip < 0 ||
        v.precip > 100 ||
        v.temp < -60 ||
        v.temp > 50
      )
        return null;
      sn += v.snow;
      if (v.precip > 0) {
        pt += v.precip * v.temp;
        pw += v.precip;
      }
    }
    det.push({ model: m, snow_mm: r1(10 * sn), t_wet: pw > 0 ? r2(pt / pw) : null });
  }
  const F = r1(det.reduce((a, d) => a + d.snow_mm, 0) / 4);
  const tw = det.map((d) => d.t_wet).filter((t): t is number => t !== null);
  const T = tw.length === 0 ? null : r2(tw.reduce((a, b) => a + b, 0) / tw.length);
  const band = bandOf(T);
  const lead = r2((span.start - now) / 3600);
  const key = keyOf(e);
  const region = regionFor(key, proxiesBytes);
  const fr = refFactor(FACTORS, {
    key,
    nDays: span.days,
    band,
    leadH: lead,
    proxiesBytes,
    ...(region === undefined ? {} : { region }),
  });
  if (typeof fr === "string") assert.fail(`reference factor refused: ${fr}`);
  const logF = fr.factor.log_f;
  const models = {} as Record<ModelName, number>;
  const adj = {} as Record<ModelName, number>;
  for (const d of det) {
    models[NAME_OF[d.model]] = Math.round(d.snow_mm) / 10;
    adj[NAME_OF[d.model]] = adjMm(logF, d.snow_mm) / 10;
  }
  return {
    ...span,
    F_mm: F,
    expected_cm: adjMm(logF, F) / 10,
    models_cm: models,
    adj_models_cm: adj,
    T_c: T,
    band,
    f: fr.factor.f,
    log_f: logF,
    region: fr.factor.region,
  };
}
function refWindows(e: Obj, now: number, wx: Wx, proxiesBytes: Buffer): RefWindow[] {
  return refSpans(e, now)
    .map((s) => refWindow(e, s, now, wx, proxiesBytes))
    .filter((w): w is RefWindow => w !== null);
}

const bySpan = <T extends { start: number; end: number }>(ws: readonly T[]): T[] =>
  [...ws].sort((a, b) => a.start - b.start || a.end - b.end);
const spans = (ws: readonly { start: number; end: number; days: number }[]): string[] =>
  bySpan(ws).map(
    (w) => `${isoMin(w.start * 1000)}..${isoMin(w.end * 1000)} (${w.days.toString()})`,
  );
const oneDecimal = (x: number): boolean =>
  Number.isFinite(x) && Math.abs(Math.round(x * 10) - x * 10) < 1e-9;

function assertWindowMatches(got: OutWindow, want: RefWindow, label: string): void {
  const at = `${label} ${isoMin(want.start * 1000)}..${isoMin(want.end * 1000)}`;
  assert.equal(got.days, want.days, at);
  assert.equal(got.expected_cm, want.expected_cm, `${at}: expected_cm`);
  assert.deepEqual(got.models_cm, want.models_cm, `${at}: models_cm`);
  assert.deepEqual(got.adj_models_cm, want.adj_models_cm, `${at}: adj_models_cm`);
  assert.ok(oneDecimal(got.F_cm), `${at}: F_cm ${String(got.F_cm)} has one decimal`);
  assert.ok(
    Math.abs(got.F_cm - want.F_mm / 10) <= 0.05 + 1e-9,
    `${at}: F_cm ${String(got.F_cm)} vs F ${String(want.F_mm)} mm`,
  );
  assert.equal(got.T_c, want.T_c, `${at}: T_c`);
  assert.equal(got.band, want.band, `${at}: band`);
  assert.equal(got.f, want.f, `${at}: f`);
  assert.equal(got.region, want.region, `${at}: region`);
  assert.equal(got.region_note, undefined, `${at}: no region_note`);
}
function assertSourceMatches(
  out: HelperOut,
  e: Obj,
  now: number,
  wx: Wx,
  proxiesBytes: Buffer,
): void {
  const id = String(e["id"]);
  const s = out.sources[id];
  assert.ok(s, `source ${id} is in sources (unavailable: ${JSON.stringify(out.unavailable)})`);
  const want = refWindows(e, now, wx, proxiesBytes);
  assert.deepEqual(spans(s.windows), spans(want), `source ${id}: the windows`);
  const got = bySpan(s.windows);
  bySpan(want).forEach((w, i) => {
    const g = got[i];
    assert.ok(g);
    assertWindowMatches(g, w, `source ${id}`);
  });
}

// ====================================================================== tests

describe("storm-watch station helper: exports", () => {
  it("station.ts exports runStation", async () => {
    const mod = await tool();
    assert.equal(typeof mod.runStation, "function");
  });
  it("price.ts exports fetchOne and USER_AGENT (Decision 32: shared, not copied)", async () => {
    const price = (await import("../../../tools/opening-odds/price.ts")) as Record<string, unknown>;
    assert.equal(typeof price["fetchOne"], "function");
    assert.equal(price["USER_AGENT"], "pow-markets-opening-odds/1 (non-commercial)");
  });
});

describe("storm-watch station helper: output shape", () => {
  it("format, now, every qualifying entry exactly once; HN_SUM and retired entries left out", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    assert.equal(out.format, "pow.storm-watch-station/1");
    assert.equal(out.now, NOW);
    assert.deepEqual(Object.keys(out).sort(), ["format", "now", "sources", "unavailable"]);
    const want = idsOf(qualifying(b.doc));
    assert.deepEqual(want, ["410", "411", "413", "422", "423", "430", "435"]);
    assert.deepEqual(Object.keys(out.sources).sort(), want);
    assert.deepEqual(out.unavailable, {});
  });

  it("station name, key network:station_id and elevation_m per entry", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    for (const e of qualifying(b.doc)) {
      const s = out.sources[String(e["id"])];
      assert.ok(s);
      assert.equal(s.station, st(e)["name"]);
      assert.equal(s.key, keyOf(e));
      assert.equal(s.elevation_m, st(e)["elevation_m"]);
    }
    assert.equal(out.sources["435"]?.key, "nrcs-snotel:651:OR:SNTL");
    assert.equal(out.sources["435"].station, "Mt Hood Test Site SNOTEL 651");
  });

  it("every window has exactly the fields of Decision 32, model names in the fixed set, cm with one decimal", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    let n = 0;
    for (const s of Object.values(out.sources))
      for (const w of s.windows) {
        n += 1;
        const keys = Object.keys(w)
          .filter((k) => k !== "region_note")
          .sort();
        assert.deepEqual(keys, [
          "F_cm",
          "T_c",
          "adj_models_cm",
          "band",
          "days",
          "end",
          "expected_cm",
          "f",
          "models_cm",
          "region",
          "start",
        ]);
        assert.deepEqual(Object.keys(w.models_cm).sort(), [...MODEL_NAMES].sort());
        assert.deepEqual(Object.keys(w.adj_models_cm).sort(), [...MODEL_NAMES].sort());
        for (const v of [
          w.F_cm,
          w.expected_cm,
          ...Object.values(w.models_cm),
          ...Object.values(w.adj_models_cm),
        ]) {
          assert.ok(oneDecimal(v), `cm value ${String(v)} has at most one decimal`);
          assert.ok(v >= 0);
        }
        assert.ok(Number.isInteger(w.start) && Number.isInteger(w.end));
        assert.ok(w.f > 0 && Math.abs(w.f * 10_000 - Math.round(w.f * 10_000)) < 1e-6, "f is r4");
      }
    assert.ok(n > 30, `windows were produced (${n.toString()})`);
  });

  it("numbers of every window equal the price.ts rules (F, T, band, lead, factor, adjusted totals)", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    for (const e of qualifying(b.doc)) assertSourceMatches(out, e, NOW, defaultWx, b.proxiesBytes);
  });
});

describe("storm-watch station helper: requests", () => {
  it("one request for 4 locations: the detUrl query with comma lists, GET, no redirects, the opening-odds UA", async () => {
    const b = build();
    const net = omServer();
    await runOk(b, net);
    assert.equal(net.reqs.length, 1, net.reqs.map((r) => r.url.href).join("\n"));
    const r = net.reqs[0];
    assert.ok(r);
    assert.equal(r.url.protocol, "https:");
    assert.equal(r.url.host, "api.open-meteo.com");
    assert.equal(r.url.pathname, "/v1/forecast");
    const q = r.url.searchParams;
    assert.deepEqual([...new Set(q.keys())].sort(), [
      "elevation",
      "end_date",
      "hourly",
      "latitude",
      "longitude",
      "models",
      "start_date",
      "timezone",
    ]);
    assert.equal(q.get("hourly"), "snowfall,precipitation,temperature_2m");
    assert.equal(q.get("models"), DET_MODELS.join(","));
    assert.equal(q.get("timezone"), "GMT");
    assert.equal(q.get("start_date"), ymd(NOW * 1000)); // 2026-12-05
    assert.equal(q.get("end_date"), ymd((NOW + HORIZON) * 1000)); // 2026-12-12
    // one location per distinct (lat, lon, elevation_m): 410+413 share one, 411+422+423 share one, 430, 435
    const got = r.locs
      .map((l) => `${l.lat.toString()},${l.lon.toString()},${l.elev.toString()}`)
      .sort();
    const want = [
      ...new Set(
        qualifying(b.doc).map((e) =>
          [st(e)["lat"], st(e)["lon"], st(e)["elevation_m"]].map(String).join(","),
        ),
      ),
    ].sort();
    assert.equal(want.length, 4);
    assert.deepEqual(got, want);
    const init = r.init ?? {};
    assert.equal((init.method ?? "GET").toUpperCase(), "GET");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal, "a timeout signal");
    const ua = new Headers(init.headers).get("user-agent");
    assert.equal(ua, "pow-markets-opening-odds/1 (non-commercial)");
  });

  it("26 locations: 2 requests (25 + 1), at least 1 s apart; the single-location reply is an object", async () => {
    const base = byId(BASE, 430);
    const extra: Obj[] = [];
    for (let i = 0; i < 26; i++) {
      const e = structuredClone(base);
      e["id"] = 600 + i;
      e["key"] = `storm-watch-26-${i.toString()}`;
      const s = st(e);
      s["station_id"] = `${(7000 + i).toString()}:UT:SNTL`;
      s["lat"] = 40.56 + i / 10_000_000; // within the 0.05 km distance_km tolerance of 2.35
      e["resort"] = `Test Hill ${i.toString()}`;
      extra.push(e);
    }
    const b = build({ only: extra.map((e) => e["id"] as number), extra });
    const net = omServer();
    const out = await runOk(b, net);
    assert.equal(net.reqs.length, 2);
    assert.deepEqual(
      net.reqs.map((r) => r.locs.length).sort((x, y) => x - y),
      [1, 25],
    );
    const all = net.reqs.flatMap((r) => r.locs.map((l) => l.lat)).sort((x, y) => x - y);
    assert.deepEqual(
      all,
      extra.map((e) => st(e)["lat"] as number).sort((x, y) => x - y),
    );
    // at least 1 s between the two requests: real time between them plus the (fake) sleeps in between
    const iFirst = net.events.findIndex((x) => x.kind === "fetch");
    const iSecond = net.events.findIndex((x, i) => i > iFirst && x.kind === "fetch");
    const first = net.events[iFirst];
    const second = net.events[iSecond];
    assert.ok(first?.kind === "fetch" && second?.kind === "fetch");
    const slept = net.events
      .slice(iFirst, iSecond)
      .reduce((a, x) => a + (x.kind === "sleep" ? x.ms : 0), 0);
    assert.ok(
      second.t - first.t + slept >= 1000,
      `gap ${(second.t - first.t + slept).toString()} ms`,
    );
    assert.deepEqual(Object.keys(out.sources).sort(), idsOf(extra));
    assert.deepEqual(out.unavailable, {});
    for (const e of extra) assertSourceMatches(out, e, NOW, defaultWx, b.proxiesBytes);
  });

  it("one location: the object reply is used", async () => {
    const b = build({ only: [430, 421] });
    const net = omServer();
    const out = await runOk(b, net);
    assert.equal(net.reqs.length, 1);
    assert.equal(net.reqs[0]?.locs.length, 1);
    assert.deepEqual(Object.keys(out.sources), ["430"]);
    assertSourceMatches(out, byId(BASE, 430), NOW, defaultWx, b.proxiesBytes);
  });

  it("one location answered with an array: the batch is unavailable", async () => {
    const b = build({ only: [430] });
    const out = await runOk(b, omServer({ respond: (_u, _l, _i, normal) => json([normal()]) }));
    assert.deepEqual(out.sources, {});
    assert.deepEqual(Object.keys(out.unavailable), ["430"]);
  });

  it("several locations answered with an object: every entry of the batch is unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({ respond: (_u, _l, _i, normal) => json((normal() as unknown[])[0]) }),
    );
    assert.deepEqual(out.sources, {});
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(qualifying(b.doc)));
  });

  it("an array of the wrong length: every entry of the batch is unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({ respond: (_u, _l, _i, normal) => json((normal() as unknown[]).slice(0, 3)) }),
    );
    assert.deepEqual(out.sources, {});
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(qualifying(b.doc)));
  });

  it("a location_id that is not its index: every entry of the batch is unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({
        respond: (_u, _l, _i, normal) => {
          const arr = normal() as Obj[];
          const a = arr[0];
          const c = arr[1];
          assert.ok(a && c);
          [arr[0], arr[1]] = [c, a]; // swapped, each keeping its own location_id
          return json(arr);
        },
      }),
    );
    assert.deepEqual(out.sources, {});
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(qualifying(b.doc)));
  });

  it("array elements without location_id are matched by index", async () => {
    const b = build();
    const out = await runOk(b, omServer({ noLocationId: true }));
    assert.deepEqual(out.unavailable, {});
    for (const e of qualifying(b.doc)) assertSourceMatches(out, e, NOW, defaultWx, b.proxiesBytes);
  });

  it("status 400 with an Open-Meteo error: unavailable with its reason; exit 0", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({
        respond: () => json({ error: true, reason: "Parameter latitude out of range" }, 400),
      }),
    );
    assert.deepEqual(out.sources, {});
    const ids = idsOf(qualifying(b.doc));
    assert.deepEqual(Object.keys(out.unavailable).sort(), ids);
    for (const id of ids)
      assert.match(out.unavailable[id] ?? "", /Parameter latitude out of range/);
  });

  it("status 200 with an Open-Meteo error body: unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({
        respond: () => json({ error: true, reason: "Daily API request limit exceeded" }),
      }),
    );
    assert.deepEqual(out.sources, {});
    assert.equal(Object.keys(out.unavailable).length, 7);
  });

  it("reasons: control characters removed, at most 200 characters", async () => {
    const b = build();
    const long = `bad\nthing\u0007 ${"x".repeat(400)}`;
    const out = await runOk(
      b,
      omServer({ respond: () => json({ error: true, reason: long }, 500) }),
    );
    for (const r of Object.values(out.unavailable)) {
      assert.ok(Array.from(r).length <= 200, `${Array.from(r).length.toString()} characters`);
      assert.doesNotMatch(r, /\p{Cc}/u);
    }
    assert.equal(Object.keys(out.unavailable).length, 7);
  });

  it("a network error: every entry unavailable, exit 0", async () => {
    const b = build();
    const out = await runOk(b, omServer({ respond: () => new TypeError("fetch failed") }));
    assert.deepEqual(out.sources, {});
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(qualifying(b.doc)));
    for (const r of Object.values(out.unavailable)) assert.ok(r.length > 0);
  });

  it("a body that is not JSON: unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({ respond: () => new Response("<html>oops</html>", { status: 200 }) }),
    );
    assert.deepEqual(out.sources, {});
    assert.equal(Object.keys(out.unavailable).length, 7);
  });

  it("only the failed batch is unavailable (26 locations, the second request fails)", async () => {
    const base = byId(BASE, 430);
    const extra: Obj[] = [];
    for (let i = 0; i < 26; i++) {
      const e = structuredClone(base);
      e["id"] = 600 + i;
      e["key"] = `storm-watch-26f-${i.toString()}`;
      st(e)["station_id"] = `${(7000 + i).toString()}:UT:SNTL`;
      st(e)["lat"] = 40.56 + i / 10_000_000; // within the 0.05 km distance_km tolerance of 2.35
      e["resort"] = `Test Hill ${i.toString()}`;
      extra.push(e);
    }
    const b = build({ only: extra.map((e) => e["id"] as number), extra });
    const net = omServer({ respond: (_u, _l, i) => (i === 1 ? json({}, 503) : undefined) });
    const out = await runOk(b, net);
    const failedLats = new Set(net.reqs[1]?.locs.map((l) => l.lat));
    const failed = extra.filter((e) => failedLats.has(st(e)["lat"] as number));
    assert.equal(failed.length, net.reqs[1]?.locs.length);
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(failed));
    assert.equal(Object.keys(out.sources).length, 26 - failed.length);
  });
});

/** n copies of 430 at distinct points (each its own location), ids 600.. */
function manyEntries(n: number, tag: string): Obj[] {
  const base = byId(BASE, 430);
  const out: Obj[] = [];
  for (let i = 0; i < n; i++) {
    const e = structuredClone(base);
    e["id"] = 600 + i;
    e["key"] = `storm-watch-${tag}-${i.toString()}`;
    st(e)["station_id"] = `${(7000 + i).toString()}:UT:SNTL`;
    st(e)["lat"] = 40.56 + i / 10_000_000; // within the 0.05 km distance_km tolerance of 2.35
    e["resort"] = `Test Hill ${i.toString()}`;
    out.push(e);
  }
  return out;
}

describe("storm-watch station helper: the 150 s budget (Decision 40 g)", () => {
  /** A fake clock (io.nowMs) that each request moves on by `perRequestMs` and each sleep by its ms. */
  function slowNet(perRequestMs: number): { net: Net; clock: () => number } {
    let now = 1_800_000_000_000;
    const net = omServer({
      respond: () => {
        now += perRequestMs;
        return undefined;
      },
    });
    const sleep = net.sleep;
    net.sleep = (ms: number) => {
      now += ms;
      return sleep(ms);
    };
    return { net, clock: () => now };
  }

  it("51 locations, 100 s per request: batch 3 is not started after 150 s and is unavailable", async () => {
    const extra = manyEntries(51, "budget");
    const b = build({ only: extra.map((e) => e["id"] as number), extra });
    const { net, clock } = slowNet(100_000);
    const out = parsed(await runHelper(argvOf(b), net, clock));
    // batch 1 at 0 s, batch 2 at about 101 s (< 150 s), batch 3 would start at about 202 s
    assert.equal(net.reqs.length, 2);
    const asked = new Set(net.reqs.flatMap((r) => r.locs.map((l) => l.lat)));
    const late = extra.filter((e) => !asked.has(st(e)["lat"] as number));
    assert.equal(late.length, 1);
    assert.deepEqual(Object.keys(out.unavailable).sort(), idsOf(late));
    for (const e of late) assert.match(out.unavailable[String(e["id"])] ?? "", /time budget/);
    // the finished batches count
    assert.equal(Object.keys(out.sources).length, 50);
    for (const e of extra.filter((x) => !late.includes(x)))
      assertSourceMatches(out, e, NOW, defaultWx, b.proxiesBytes);
  });

  it("control: 10 s per request, every batch runs", async () => {
    const extra = manyEntries(51, "budget-ok");
    const b = build({ only: extra.map((e) => e["id"] as number), extra });
    const { net, clock } = slowNet(10_000);
    const out = parsed(await runHelper(argvOf(b), net, clock));
    assert.equal(net.reqs.length, 3);
    assert.deepEqual(out.unavailable, {});
    assert.equal(Object.keys(out.sources).length, 51);
  });
});

describe("storm-watch station helper: windows", () => {
  it("UTC-8 entry (Mt Hood, day 08:00 America/Los_Angeles): boundaries at 16:00Z, n = 2, 3, 4", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    const s = out.sources["435"];
    assert.ok(s);
    const B = (d: number): number => Date.UTC(2026, 11, d, 16) / 1000;
    // now 2026-12-05T08:10Z: boundaries Dec 5..11 16:00Z (Dec 12 16:00Z is after now + 168 h = Dec 12 08:10Z)
    const want: { start: number; end: number; days: number }[] = [];
    for (const n of [2, 3, 4])
      for (let d = 5; d + n <= 11; d++) want.push({ start: B(d), end: B(d + n), days: n });
    assert.equal(want.length, 12);
    assert.deepEqual(spans(s.windows), spans(want));
  });

  it("UTC+9 entry (Sounkyo, day 08:00 Asia/Tokyo): boundaries at 23:00Z the day before", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    const s = out.sources["411"];
    assert.ok(s);
    const B = (d: number): number => Date.UTC(2026, 11, d, 23) / 1000;
    const want: { start: number; end: number; days: number }[] = [];
    for (const n of [2, 3, 4])
      for (let d = 5; d + n <= 11; d++) want.push({ start: B(d), end: B(d + n), days: n });
    assert.deepEqual(spans(s.windows), spans(want));
  });

  it("a day boundary off whole UTC hours (Asia/Kolkata 08:00 = 02:30Z): no window, still in sources", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    assert.deepEqual(out.sources["422"]?.windows, []);
    assert.equal(out.unavailable["422"], undefined);
  });

  it("a window starting at now is excluded; one ending at exactly now + 168 h is included", async () => {
    const b = build();
    const now = Date.UTC(2026, 11, 5, 16) / 1000; // a Mt Hood boundary
    const out = await runOk(b, omServer(), now);
    assert.equal(out.now, now);
    const s = out.sources["435"];
    assert.ok(s);
    const B = (d: number): number => Date.UTC(2026, 11, d, 16) / 1000;
    const starts = s.windows.map((w) => w.start);
    assert.ok(!starts.includes(now), "start = now excluded");
    assert.ok(
      s.windows.some((w) => w.end === now + HORIZON),
      "end = now + 168 h included",
    );
    const want: { start: number; end: number; days: number }[] = [];
    for (const n of [2, 3, 4])
      for (let d = 6; d + n <= 12; d++) want.push({ start: B(d), end: B(d + n), days: n });
    assert.deepEqual(spans(s.windows), spans(want));
    assertSourceMatches(out, mtHood(), now, defaultWx, b.proxiesBytes);
  });

  it("a now off the hour: lead in hours with 2 decimals, same-day uplift under 12 h", async () => {
    const b = build();
    const now = Date.UTC(2026, 11, 5, 4, 7, 13) / 1000; // Mt Hood's first window starts 11.88 h later
    const out = await runOk(b, omServer(), now);
    for (const e of qualifying(b.doc)) assertSourceMatches(out, e, now, defaultWx, b.proxiesBytes);
    const first = bySpan(out.sources["435"]?.windows ?? [])[0];
    assert.ok(first);
    assert.equal(first.start, Date.UTC(2026, 11, 5, 16) / 1000);
  });

  it("a null in one model skips exactly the windows that contain that hour (no 3-of-4)", async () => {
    const b = build();
    const hole = Date.UTC(2026, 11, 8, 0); // 2026-12-08T00:00Z: the hour (23:00, 00:00]
    const snowbird = byId(BASE, 430);
    const wx: Wx = (loc, m, t) => {
      const v = defaultWx(loc, m, t);
      return loc.elev === st(snowbird)["elevation_m"] && m === "gem_seamless" && t === hole
        ? { ...v, snow: null }
        : v;
    };
    const out = await runOk(b, omServer({ wx }));
    const s = out.sources["430"];
    assert.ok(s);
    const all = refSpans(snowbird, NOW);
    const kept = all.filter((w) => !(w.start * 1000 < hole && hole <= w.end * 1000));
    assert.ok(kept.length > 0 && kept.length < all.length, "the hole hits some windows only");
    assert.deepEqual(spans(s.windows), spans(kept));
    assertSourceMatches(out, snowbird, NOW, wx, b.proxiesBytes);
    // the other entries are untouched
    assertSourceMatches(out, mtHood(), NOW, wx, b.proxiesBytes);
  });

  it("a null outside every window keeps all windows", async () => {
    const b = build();
    const early = Date.UTC(2026, 11, 5, 1); // before now
    const wx: Wx = (loc, m, t) =>
      t === early ? { snow: null, precip: null, temp: null } : defaultWx(loc, m, t);
    const out = await runOk(b, omServer({ wx }));
    for (const e of qualifying(b.doc)) assertSourceMatches(out, e, NOW, wx, b.proxiesBytes);
  });

  it("elevation off by 2 m: that location's entries are unavailable, the others are not", async () => {
    const b = build();
    const out = await runOk(b, omServer({ elevOff: (l) => (l.elev === 540 ? 2 : 0) }));
    // 411, 422, 423 share the Sounkyo point (540 m)
    assert.deepEqual(Object.keys(out.unavailable).sort(), ["411", "422", "423"]);
    for (const id of ["411", "422", "423"]) assert.match(out.unavailable[id] ?? "", /elevation/);
    assert.deepEqual(Object.keys(out.sources).sort(), ["410", "413", "430", "435"]);
  });

  it("elevation off by 1 m is accepted (price's 1 m rule)", async () => {
    const b = build();
    const out = await runOk(b, omServer({ elevOff: (l) => (l.elev === 540 ? 1 : 0) }));
    assert.deepEqual(out.unavailable, {});
  });

  it("an implausible hour (−0.03 mm precipitation) skips only the windows containing it (Decision 40 b)", async () => {
    // found live: ECMWF -0.03 mm at Mt Hood made the whole location (9 entries) unavailable
    const b = build();
    const bad = Date.UTC(2026, 11, 9, 3);
    const wx: Wx = (loc, m, t) => {
      const v = defaultWx(loc, m, t);
      return loc.elev === 1640 && m === "ecmwf_ifs025" && t === bad ? { ...v, precip: -0.03 } : v;
    };
    const out = await runOk(b, omServer({ wx }));
    assert.deepEqual(out.unavailable, {});
    const hood = mtHood();
    const all = refSpans(hood, NOW);
    const kept = all.filter((w) => !(w.start * 1000 < bad && bad <= w.end * 1000));
    assert.ok(kept.length > 0 && kept.length < all.length, "the bad hour hits some windows only");
    assert.deepEqual(spans(out.sources["435"]?.windows ?? []), spans(kept));
    assertSourceMatches(out, hood, NOW, wx, b.proxiesBytes);
    for (const e of qualifying(b.doc)) assertSourceMatches(out, e, NOW, wx, b.proxiesBytes);
  });

  it("an implausible snow value (31 cm in an hour) skips only the windows containing it", async () => {
    const b = build();
    const bad = Date.UTC(2026, 11, 9, 3);
    const wx: Wx = (loc, m, t) => {
      const v = defaultWx(loc, m, t);
      return loc.elev === 2938 && m === "gfs_seamless" && t === bad ? { ...v, snow: 31 } : v;
    };
    const out = await runOk(b, omServer({ wx }));
    assert.deepEqual(out.unavailable, {});
    const snowbird = byId(BASE, 430);
    const kept = refSpans(snowbird, NOW).filter(
      (w) => !(w.start * 1000 < bad && bad <= w.end * 1000),
    );
    assert.deepEqual(spans(out.sources["430"]?.windows ?? []), spans(kept));
    assertSourceMatches(out, snowbird, NOW, wx, b.proxiesBytes);
  });

  it("a malformed element (no hourly_units) makes only that location unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({
        respond: (_u, locs, _i, normal) => {
          const arr = normal() as Obj[];
          const k = locs.findIndex((l) => l.elev === 2938);
          const el = arr[k];
          assert.ok(el);
          delete el["hourly_units"];
          return json(arr);
        },
      }),
    );
    assert.deepEqual(Object.keys(out.unavailable), ["430"]);
    assert.match(out.unavailable["430"] ?? "", /malformed/);
    assert.deepEqual(Object.keys(out.sources).sort(), ["410", "411", "413", "422", "423", "435"]);
  });

  it("an Open-Meteo error element makes only that location unavailable", async () => {
    const b = build();
    const out = await runOk(
      b,
      omServer({
        respond: (_u, locs, _i, normal) => {
          const arr = normal() as unknown[];
          const k = locs.findIndex((l) => l.elev === 2938);
          arr[k] = { error: true, reason: "No data is available for this location" };
          return json(arr);
        },
      }),
    );
    assert.deepEqual(Object.keys(out.unavailable), ["430"]);
    assert.match(out.unavailable["430"] ?? "", /No data is available/);
  });
});

describe("storm-watch station helper: the Mt Hood numbers (Decision 39)", () => {
  // Live case: F 169.4 mm, log_f -0.117758 (651, 3-day window, mild, lead >= 12 h) -> expected 14.9 cm,
  // adjusted ECMWF 13.3, GFS 32.7, ICON 13.3, GEM 0.4. Model totals 151.0 + 369.6 + 151.0 + 6.0 = 677.6 mm.
  const ws = Date.UTC(2026, 11, 6, 16) / 1000; // 2026-12-06 08:00 PST
  const we = Date.UTC(2026, 11, 9, 16) / 1000; // 2026-12-09 08:00 PST
  const h1 = Date.UTC(2026, 11, 7, 0);
  const h2 = Date.UTC(2026, 11, 7, 1);
  const snowAt = (m: DetModel, t: number): number => {
    if (t !== h1 && t !== h2) return 0;
    if (m === "gfs_seamless") return 18.48;
    if (t === h2) return 0;
    return m === "gem_seamless" ? 0.6 : 15.1;
  };
  const hoodWx: Wx = (_loc, m, t) => ({ snow: snowAt(m, t), precip: 1, temp: -0.5 });

  it("the helper's window equals the vector", async () => {
    const b = build({ only: [435] });
    const out = await runOk(b, omServer({ wx: hoodWx }));
    const w = out.sources["435"]?.windows.find((x) => x.start === ws && x.end === we);
    assert.ok(w, JSON.stringify(out));
    assert.equal(w.days, 3);
    assert.equal(w.F_cm, 16.9);
    assert.deepEqual(w.models_cm, { ECMWF: 15.1, GFS: 37, ICON: 15.1, GEM: 0.6 });
    assert.equal(w.T_c, -0.5);
    assert.equal(w.band, "mild");
    assert.equal(w.region, "PNW");
    assert.equal(w.f, 0.8889);
    assert.equal(w.expected_cm, 14.9);
    assert.deepEqual(w.adj_models_cm, { ECMWF: 13.3, GFS: 32.7, ICON: 13.3, GEM: 0.4 });
    // the judged mean (Decision 33) of the adjusted totals: (133 + 327 + 133 + 4) / 4 = 149.25 mm
    const mean = Object.values(w.adj_models_cm).reduce((a, v) => a + Math.round(v * 10), 0) / 4;
    assert.equal(Math.round(mean) / 10, 14.9);
    // expected = exp(log_f)·(F + 10) − 10 on the unrounded F
    assert.equal(Math.round(Math.exp(-0.117758) * (169.4 + 10) - 10) / 10, 14.9);
  });

  it("equals price.ts for the same body (F, T, band, factor, adjusted totals)", async () => {
    const b = build({ only: [435] });
    const out = await runOk(b, omServer({ wx: hoodWx }));
    const w = out.sources["435"]?.windows.find((x) => x.start === ws && x.end === we);
    assert.ok(w);

    const hoodSrc: Src = {
      id: 435,
      name: "Mt Hood Test Site SNOTEL 651",
      network: "nrcs-snotel",
      stationId: "651:OR:SNTL",
      lat: 45.32097,
      lon: -121.7158,
      elev: 1640,
      tz: "America/Los_Angeles",
      units: "in",
      maxHs: 6000,
      dataOffsetH: 8,
      floorMm: 10,
    };
    const winHour = (i: number): number => ws * 1000 + (i + 1) * HOUR_MS;
    const series = (m: DetModel) => ({
      snow: (i: number) => snowAt(m, winHour(i)),
      precip: () => 1,
      temp: () => -0.5,
    });
    const sc = alyeska({
      source: hoodSrc,
      wsLocal: "2026-12-06 08:00",
      weLocal: "2026-12-09 08:00",
      nowMs: NOW * 1000,
      det: {
        ecmwf_ifs025: series("ecmwf_ifs025"),
        gfs_seamless: series("gfs_seamless"),
        icon_seamless: series("icon_seamless"),
        gem_seamless: series("gem_seamless"),
      },
    });
    const records = join(b.dir, "records");
    mkdirSync(records);
    const env: Env = {
      dir: b.dir,
      records,
      sources: b.sources,
      table: b.table,
      tableBytes: readFileSync(b.table),
      history: join(b.dir, "tbl", "history.json"),
      historyBytes: readFileSync(join(b.dir, "tbl", "history.json")),
      proxies: join(b.dir, "tbl", "station-proxies.json"),
      proxiesBytes: b.proxiesBytes,
      ledger: join(b.dir, "state", "nwac-requests.json"),
    };
    const r = await runCli(priceArgv(env, sc, ["--line-cm", "15"]), {
      net: fakeNet(sc),
      nowMs: sc.nowMs,
      ledger: env.ledger,
    });
    assert.ok(r.code === 0 || r.code === 3, `price exit ${r.code.toString()}:\n${r.all}`);
    const p = pricingFile(env).json;
    assert.equal(p.forecast.F_mm, 169.4);
    assert.equal(p.factor.log_f, -0.117758);
    assert.equal(w.f, p.factor.f);
    assert.equal(w.region, p.factor.region);
    assert.equal(w.T_c, p.forecast.T_c);
    assert.equal(w.band, p.forecast.band);
    assert.equal(w.F_cm, Math.round(p.forecast.F_mm) / 10);
    assert.equal(w.expected_cm, adjMm(p.factor.log_f, p.forecast.F_mm) / 10);
    for (const d of p.forecast.deterministic) {
      const name = NAME_OF[d.model as DetModel];
      assert.equal(w.models_cm[name], Math.round(d.snow_mm) / 10, name);
      assert.equal(w.adj_models_cm[name], adjMm(p.factor.log_f, d.snow_mm) / 10, name);
    }
  });
});

describe("storm-watch station helper: region and proxies", () => {
  it("a station in no table (413, SNOTEL 9999): region none, pooled factor, no region_note", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    const s = out.sources["413"];
    assert.ok(s && s.windows.length > 0);
    for (const w of s.windows) {
      assert.equal(w.region, "none");
      assert.equal(w.region_note, undefined);
    }
    assertSourceMatches(out, byId(BASE, 413), NOW, defaultWx, b.proxiesBytes);
  });

  it("a table station keeps its table region (430 Rockies-UT, 410 AK-coastal, 411 Hokkaido)", async () => {
    const b = build();
    const out = await runOk(b, omServer());
    const regions = (id: string): string[] => [
      ...new Set(out.sources[id]?.windows.map((w) => w.region)),
    ];
    assert.deepEqual(regions("430"), ["Rockies-UT"]);
    assert.deepEqual(regions("410"), ["AK-coastal"]);
    assert.deepEqual(regions("411"), ["Hokkaido"]);
  });

  it("nwac with a proxy takes the proxy's table region; nwac without one is none", async () => {
    const b = build({ nwac: true });
    const out = await runOk(b, omServer());
    assert.deepEqual(out.unavailable, {});
    const regions = (id: string): string[] => [
      ...new Set(out.sources[id]?.windows.map((w) => w.region)),
    ];
    assert.deepEqual(regions("512"), ["PNW"]); // nwac:5 -> Wells Creek 909 (PNW)
    assert.deepEqual(regions("514"), ["PNW"]); // nwac:14 -> Stevens Pass 791 (PNW)
    assert.deepEqual(regions("513"), ["none"]); // nwac:27, no proxy
    for (const e of nwacEntries()) assertSourceMatches(out, e, NOW, defaultWx, b.proxiesBytes);
    assert.equal(out.sources["512"]?.key, "nwac:5");
  });

  it("proxies file missing: only the nwac entries are unavailable (reason = the refusal)", async () => {
    const b = build({ nwac: true, proxies: null });
    const out = await runOk(b, omServer());
    assert.deepEqual(Object.keys(out.unavailable).sort(), ["512", "513", "514"]);
    for (const id of ["512", "513", "514"]) assert.match(out.unavailable[id] ?? "", /prox/i);
    assert.deepEqual(Object.keys(out.sources).sort(), idsOf(qualifying(build().doc)));
  });

  it("proxies file malformed: only the nwac entries are unavailable", async () => {
    const b = build({ nwac: true, proxies: Buffer.from("{not json") });
    const out = await runOk(b, omServer());
    assert.deepEqual(Object.keys(out.unavailable).sort(), ["512", "513", "514"]);
  });

  it("no nwac entry: the proxies file is not read (missing is fine)", async () => {
    const b = build({ proxies: null });
    const out = await runOk(b, omServer());
    assert.deepEqual(out.unavailable, {});
  });

  it("a proxy that is not a table station: region none without proxy, with a region_note", async () => {
    const proxies = {
      ...TEST_PROXIES,
      "nwac:27": { proxy: "nrcs-snotel:1:WA:SNTL", why: "test: a proxy missing from the table" },
    };
    const bytes = Buffer.from(jsonText(proxies));
    const b = build({ nwac: true, proxies: bytes });
    const out = await runOk(b, omServer());
    const s = out.sources["513"];
    assert.ok(s && s.windows.length > 0, JSON.stringify(out.unavailable));
    for (const w of s.windows) {
      assert.equal(w.region, "none");
      assert.equal(typeof w.region_note, "string");
      assert.match(w.region_note ?? "", /nrcs-snotel:1:WA:SNTL/);
    }
    // the numbers are the pooled ones without a proxy
    const plain = Buffer.from(jsonText(TEST_PROXIES)); // nwac:27 has no proxy there
    const want = refWindows(nwacEntries()[1] ?? {}, NOW, defaultWx, plain);
    const got = bySpan(s.windows);
    bySpan(want).forEach((w, i) => {
      const g = got[i];
      assert.ok(g);
      assert.equal(g.f, w.f);
      assert.equal(g.expected_cm, w.expected_cm);
    });
    // the other nwac entries are unaffected
    assert.equal(out.sources["512"]?.windows[0]?.region, "PNW");
    assert.equal(out.sources["512"].windows[0].region_note, undefined);
  });
});

describe("storm-watch station helper: command line and refusals", () => {
  it("exit 2 for a bad command line, nothing on stdout, no request", async () => {
    const b = build();
    const bad: string[][] = [
      [],
      ["--sources", b.sources, "--table", b.table],
      ["--sources", b.sources, "--table", b.table, "--now", "soon"],
      ["--sources", b.sources, "--table", b.table, "--now", "1796544600.5"],
      ["--sources", b.sources, "--table", b.table, "--now", String(NOW), "--extra", "x"],
      ["--sources", b.sources, "--sources", b.sources, "--table", b.table, "--now", String(NOW)],
      ["--sources", b.sources, "--table", b.table, "--now"],
    ];
    for (const argv of bad) {
      const net = omServer();
      const r = await runHelper(argv, net);
      assert.equal(r.code, 2, `argv ${JSON.stringify(argv)}: exit ${r.code.toString()}`);
      assert.deepEqual(r.out, [], JSON.stringify(argv));
      assert.equal(net.reqs.length, 0, JSON.stringify(argv));
      assert.ok(r.err.length > 0);
    }
  });

  it("exit 1 when loadSources refuses (sources changed after the lock); nothing on stdout, no request", async () => {
    const b = build();
    writeFileSync(
      b.sources,
      readFileSync(b.sources, "utf8").replace("Mt Hood Test Site SNOTEL 651", "Mt Hood Moved"),
    );
    const net = omServer();
    const r = await runHelper(argvOf(b), net);
    assert.equal(r.code, 1, r.err.join("\n"));
    assert.deepEqual(r.out, []);
    assert.ok(r.err.join("\n").length > 0);
    assert.equal(net.reqs.length, 0);
  });

  it("exit 1 when the lock is missing", async () => {
    const b = build();
    rmSync(join(b.dir, "cfg", "sources.lock.json"));
    const r = await runHelper(argvOf(b), omServer());
    assert.equal(r.code, 1);
    assert.deepEqual(r.out, []);
  });

  it("exit 1 when the table is not fit(history) beside it", async () => {
    const b = build();
    writeFileSync(b.table, readFileSync(b.table, "utf8") + " ");
    const net = omServer();
    const r = await runHelper(argvOf(b), net);
    assert.equal(r.code, 1, r.err.join("\n"));
    assert.deepEqual(r.out, []);
    assert.match(r.err.join("\n"), /fit|table/);
    assert.equal(net.reqs.length, 0);
  });

  it("exit 1 when the history beside the table is missing", async () => {
    const b = build();
    rmSync(join(b.dir, "tbl", "history.json"));
    const r = await runHelper(argvOf(b), omServer());
    assert.equal(r.code, 1);
    assert.deepEqual(r.out, []);
  });

  it("no qualifying entry: no request, empty sources and unavailable", async () => {
    const b = build({ only: [421] });
    const net = omServer();
    const out = await runOk(b, net);
    assert.deepEqual(out.sources, {});
    assert.deepEqual(out.unavailable, {});
    assert.equal(net.reqs.length, 0);
  });
});
