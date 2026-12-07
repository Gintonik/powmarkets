// docs/pricing.md §11.14 A21 tests: network `nwac` (NWAC telemetry, docs/oracle.md §20.18) in the opening-odds tool.
// Written from the spec before the implementation. NO request ever reaches nwac.us: every body below is served by
// the fake fetch of test/helpers/pricing.ts (synthetic bodies in the real shape, or the saved real sample
// test/fixtures/depth/nwac/graph-nwac-5.json).
//
// Fixtures:
//   test/fixtures/pricing/sources-nwac.yaml: 412 Baker (nwac:5), 413 Crystal (nwac:27), 414 Stevens (nwac:14), copies
//     of oracle/sources.yaml with `consent` (settlement switched to manual: the helper's lock has no parser_hash);
//     415: a retired nwac entry WITHOUT consent (the only form the loader admits without consent).
//   station-proxies.json: TEST FIXTURE DATA (helpers TEST_PROXIES, written by makeEnv; same mapping as A21.3: nwac:5 -> Wells Creek 909,
//     nwac:14 -> Stevens Pass 791, no entry for Crystal nwac:27), written by each test beside the test table. One
//     test also reads the real oracle/tools/opening-odds/data/station-proxies.json (A21.3 names it).
//
// ASSUMPTIONS (where A21 leaves the shape open; the developer implements exactly this):
//   1. Clock: there is no `--now` flag (§11.2); every run's clock is io.wallNowMs (runCli's nowMs). The hour and
//      60-minute rules use that clock. December, so America/Los_Angeles is PST (UTC-8): 11:00 PST = 19:00Z.
//   2. Ledger (A21.2, review 2026-12-04): one per host, its path injected as ToolIo `nwacLedgerPath` (the full file
//      path; runCli passes Env.ledger = <tmp>/state/pow-pricing/nwac-requests.json, never the real XDG dir; the tool
//      creates the directory). Keyed `nwac:<nwac_id>`, whole-second UTC strings, oldest first. A request is allowed
//      iff the station has no entry t with now - t < 60 min and the local hour of now is not 11 or 13. A request
//      that is not sent is not recorded; a failed one is. Entries older than 48 h are dropped when the ledger is
//      rewritten; other stations' recent entries are kept. Checked at run start and again at send time under the
//      lock file `<ledger path>.lock` (O_EXCL; older than 10 min = stale, removed; released in finally, so no lock
//      file is left). The recorded time is the clock at send time. A malformed ledger, or one with an entry more
//      than 5 min after now, refuses the run (exit 2, a `refused:` line containing `ledger`) before any request and
//      is never overwritten. --dry-run reads and records the same ledger and writes nothing else.
//   3. Block `rate_limited`, always the LAST block, text exactly:
//        `nwac request limit: next request for this station allowed at <YYYY-MM-DD HH:MM> <tz> (<YYYY-MM-DDTHH:MM:SSZ>)`
//      Next allowed = newest entry + 60 min, moved to 12:00 / 14:00 local out of 11:xx / 13:xx. A rate-limited run
//      still fetches the forecasts and writes its pricing file (exit 3, DO NOT OPEN), with no nwac.us response.
//      attach and create-check re-derive such a file as DO NOT OPEN (attach: exit 0 with its warning; create-check:
//      ok: false `the pricing says DO NOT OPEN`), and refuse (`pricing file does not re-derive: ...`) a block that
//      is not last, a second one, one on a non-nwac file, text not of that form or whose local and UTC times
//      disagree, or a next time <= run_at. create-check runs these re-derivation checks BEFORE the decision check,
//      so a tampered file reports `does not re-derive`, not `DO NOT OPEN`.
//   4. Consent: for an `nwac` source the consent check runs when the source is resolved, BEFORE the `retired`
//      check (a retired entry is the only consent-less nwac entry the loader admits, so this is the only way the
//      A21 message is reachable): `refused: nwac source <id> has no recorded consent`, before any request.
//   5. Proxies file: `station-proxies.json` in the same directory as the table in use (`--table`'s directory; the
//      default is data/), shape `{ "nwac:<id>": { "proxy": "<table station key>", "why": "<text>" } }`. Only nwac
//      pricing files read it: their `factor` ends with `station_proxy` (key or null) and `proxies_sha256`, and
//      their attach block's `factor` ends with `station_proxy`. SNOTEL/JMA files and blocks have the A20 shape and
//      never read the file. A key that is not `nwac:`, or a proxy that is not a table station of the region used,
//      refuses the run (`refused:` line containing `prox`) before any nwac request.
//   6. Proxy factor: `log_f` etc. are refFactor() of the proxy key with `--region` (the proxy's station-within-band
//      blend on the region-band value), `region_from: "flag"`; `how`, `station_n`, `station_band_log` are the
//      proxy's (A21.3: a proxy without a row for the window length or band falls back to the region, `how:
//      "region"`, and `station_proxy` still names it). A station with its own rows in the table uses them,
//      `station_proxy: null`, region from the table.
//   7. Re-derivation failures in attach print `pricing file does not re-derive: <field>` (field not tested);
//      create-check returns ok: false (reason not tested).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { anchorValue as settleAnchor } from "../../../src/depth.ts";
import { nwacDepth } from "../../../src/depth-readers.ts";
import { nwacEndpointFor } from "../../../src/sources.ts";
import { FIXTURES } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { hourly, inchesToMm, nwacBody, type Tok } from "../../helpers/nwac.ts";
import {
  ENS_MODELS,
  H,
  HOSTS,
  SRC,
  NAME_RE,
  NWAC_SRC,
  STEVENS_PASS,
  TEST_PROXIES,
  WELLS_CREEK,
  PRICING_FIXTURES,
  TOOL_DIR,
  UA,
  alyeska,
  assertRefused,
  defaultDet,
  defaultEns,
  detSeries,
  eligibleAnchors,
  fakeNet,
  filesUnder,
  history,
  isAscii,
  isoSec,
  jsonText,
  lineFromFile,
  localText,
  makeEnv,
  marketRecord,
  priceArgv,
  pricingName,
  realFit,
  realHistory,
  refAnchor,
  refFactor,
  refFairLines,
  refFit,
  refLineGrid,
  row,
  runCli,
  runPrice,
  sha256hex,
  sortRows,
  wsMs,
  weMs,
  writeSourcesText,
  type Anchor,
  type Band,
  type DetModel,
  type DetSeries,
  type EnsModel,
  type EnsSeries,
  type Env,
  type Factors,
  type FactorOut,
  type History,
  type Net,
  type PricingFile,
  type Reading,
  type RunResult,
  type Scenario,
  type Src,
} from "../../helpers/pricing.ts";

type Obj = Record<string, unknown>;
/** No real request from this file: global fetch throws and is counted (docs/oracle.md §20.18 test rule). */
const globalFetchCalls = installOfflineFetch();

// ---------------------------------------------------------------- sources, proxies, scenarios

const SOURCES_FILE = "sources-nwac.yaml";
const NWAC_HOST = "nwac.us";
const LA = "America/Los_Angeles";
/** The entries of test/fixtures/pricing/sources-nwac.yaml (= oracle/sources.yaml 412-414; 415 without consent). */
const BAKER = NWAC_SRC[412]!;
const CRYSTAL = NWAC_SRC[413]!;
const STEVENS = NWAC_SRC[414]!;
const NO_CONSENT = NWAC_SRC[415]!;
const keyOf = (s: Src): string => `nwac:${s.stationId}`;
/** Test fixture data for station-proxies.json (helpers TEST_PROXIES; makeEnv writes it beside the table). */
const PROXIES = TEST_PROXIES;

/** 2026-12-04 14:30 PST: not an 11:xx or 13:xx hour, 41.5 h before the window. */
const N0 = Date.UTC(2026, 11, 4, 22, 30);
const MIN = 60_000;
const WS_LOCAL = "2026-12-06 08:00";
const WE_LOCAL = "2026-12-08 08:00";
const REGION = ["--region", "PNW"];

/** The default ensembles at twice the snowfall (exact binary fractions): an open market at every station. */
function wetEns(): Record<EnsModel, EnsSeries> {
  const d = defaultEns();
  const out = {} as Record<EnsModel, EnsSeries>;
  for (const m of ENS_MODELS) {
    const s = d[m];
    out[m] = { members: s.members, snow: (j, i) => 2 * (s.snow(j, i) ?? 0) };
  }
  return out;
}
/** The default deterministic snow at -3 C everywhere: band cold. */
function coldDet(): Record<DetModel, DetSeries> {
  return wetDet(-3);
}
/**
 * §11.14 A22/A25: the opening follows the deterministic models (A25: their mean), so the NWAC fixtures scale them:
 * the default deterministic snowfall x 1.5 (exact binary fractions) at `t` °C. Under A25 Baker's fair line is
 * 6 in (139 mm, mean P 53.01%) and every station opens.
 */
function wetDet(t = -0.5): Record<DetModel, DetSeries> {
  const out = {} as Record<DetModel, DetSeries>;
  for (const [m, s] of Object.entries(defaultDet()) as [DetModel, DetSeries][])
    out[m] = detSeries(1.5 * (s.snow(0) ?? 0), 1, t);
  return out;
}

type Inches = (t: number) => number | null | undefined;
/** A one-station NWAC body for the window of a request URL, hourly values from `inches`. */
function synthBody(src: Src, u: URL, inches: Inches, id = Number(src.stationId)): string | null {
  const from = Date.parse(u.searchParams.get("from") ?? "");
  const to = Date.parse(u.searchParams.get("to") ?? "");
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return nwacBody({ id, points: hourly(from, to, inches) });
}
interface PnwOpts {
  nowMs?: number;
  /** inches per hour of the served synthetic body (default 20 in = 508 mm) */
  inches?: Inches;
  /** a whole response for the nwac request instead */
  body?: (u: URL) => Response;
  /** sees each nwac.us request before it is answered */
  onNwac?: (u: URL) => void;
  det?: Record<DetModel, DetSeries>;
  weLocal?: string;
}
/** A 2-day PNW window 2026-12-06 08:00 -> 2026-12-08 08:00 PST at an NWAC source. */
function pnw(src: Src, o: PnwOpts = {}): Scenario {
  return alyeska({
    source: src,
    wsLocal: WS_LOCAL,
    weLocal: o.weLocal ?? WE_LOCAL,
    nowMs: o.nowMs ?? N0,
    ens: wetEns(),
    det: o.det ?? wetDet(),
    respond: (_name, u) => {
      if (u.hostname !== NWAC_HOST) return undefined;
      o.onNwac?.(u);
      if (o.body !== undefined) return o.body(u);
      const b = synthBody(src, u, o.inches ?? (() => 20));
      return b === null ? new Response("bad window", { status: 400 }) : new Response(b);
    },
  });
}

type NEnv = Env;
/** makeEnv with sources-nwac.yaml (makeEnv writes the fixture station-proxies.json beside the table). */
function envNwac(h: History = realHistory()): NEnv {
  const e = makeEnv(h, SOURCES_FILE);
  assert.equal(
    e.proxies,
    join(dirname(e.table), "station-proxies.json"),
    "helper: proxies beside the table",
  );
  assert.deepEqual(
    readFileSync(e.proxies),
    Buffer.from(jsonText(PROXIES)),
    "helper: fixture proxies",
  );
  return e;
}

const price = (e: Env, sc: Scenario, extra: string[] = REGION): Promise<RunResult> =>
  runPrice(e, sc, extra);
const nwacReqs = (r: RunResult) => r.net.reqs.filter((q) => new URL(q.url).hostname === NWAC_HOST);

interface Got {
  name: string;
  path: string;
  text: string;
  json: PricingFile;
}
/** The pricing file of the run of `sc` (its name is built from the window and the run clock). */
function pricingOf(e: Env, sc: Scenario): Got {
  const name = pricingName(sc.source.id, wsMs(sc), weMs(sc), sc.nowMs);
  const path = join(e.records, "pricing", name);
  if (!existsSync(path)) {
    const there = existsSync(join(e.records, "pricing"))
      ? readdirSync(join(e.records, "pricing")).join(", ")
      : "(no pricing directory)";
    assert.fail(`no pricing file ${name}; records/pricing holds: ${there}`);
  }
  const text = readFileSync(path, "utf8");
  return { name, path, text, json: JSON.parse(text) as PricingFile };
}

// ---------------------------------------------------------------- ledger

/** The per-host ledger of this env (A21.2; injected as ToolIo nwacLedgerPath). */
const ledgerPath = (e: Env): string => e.ledger;
const lockPath = (e: Env): string => `${e.ledger}.lock`;
function readLedger(e: Env): Record<string, string[]> {
  if (!existsSync(ledgerPath(e))) assert.fail(`no ledger ${ledgerPath(e)}`);
  return JSON.parse(readFileSync(ledgerPath(e), "utf8")) as Record<string, string[]>;
}
function seedLedgerText(e: Env, text: string): void {
  mkdirSync(dirname(ledgerPath(e)), { recursive: true });
  writeFileSync(ledgerPath(e), text);
}
function seedLedger(e: Env, v: Record<string, number[]>): void {
  const o: Record<string, string[]> = {};
  for (const [k, ts] of Object.entries(v)) o[k] = ts.map(isoSec);
  seedLedgerText(e, jsonText(o));
}
const rlText = (src: Src, nextMs: number): string =>
  `nwac request limit: next request for this station allowed at ${localText(nextMs, src.tz)} ${src.tz} (${isoSec(nextMs)})`;

/** A run that the cap stopped: exit 3, no nwac request, DO NOT OPEN with the rate_limited block. */
function assertLimited(e: Env, sc: Scenario, r: RunResult, nextMs: number): void {
  assert.equal(nwacReqs(r).length, 0, `no request to nwac.us\n${r.all}`);
  assert.equal(r.code, 3, r.all);
  const p = pricingOf(e, sc).json;
  const b = p.blocks.find((x) => x.code === "rate_limited");
  if (b === undefined)
    assert.fail(`no rate_limited block: ${JSON.stringify(p.blocks.map((x) => x.code))}`);
  assert.equal(b.text, rlText(sc.source, nextMs));
  assert.ok(isAscii(b.text) && b.text.length <= 200, b.text);
  assert.equal(p.decision, "do_not_open");
  assert.ok(
    !p.responses.some((x) => new URL(x.url).hostname === NWAC_HOST),
    "no nwac response listed",
  );
}
/** A run that fetched the station once (and is not rate limited). */
function assertFetched(r: RunResult): void {
  assert.equal(nwacReqs(r).length, 1, `one request to nwac.us\n${r.all}`);
  assert.ok(r.code === 0 || r.code === 3, r.all);
  assert.ok(!r.all.includes("rate_limited"), `not rate limited\n${r.all}`);
}

// ---------------------------------------------------------------- the reference (URL, anchors, factor)

const enc = (ms: number): string => new Date(ms).toISOString().replaceAll(":", "%3A");
/** FROM_ISO = the earliest eligible anchor - 120 min, TO_ISO = the run time floored to the hour (A21.2). */
function expectedWindow(src: Src, nowMs: number): { from: number; to: number } {
  const anchors = eligibleAnchors(src, nowMs);
  return { from: anchors.at(-1)! - 2 * H, to: Math.floor(nowMs / H) * H };
}
function expectedUrl(src: Src, nowMs: number): string {
  const w = expectedWindow(src, nowMs);
  return (
    `https://nwac.us/weather/graph-data?stations=nwac%3A${src.stationId}&vars=snow_depth` +
    `&from=${enc(w.from)}&to=${enc(w.to)}&units=default`
  );
}
const anchorRow = (
  src: Src,
  a: number,
  v: { mm: number; n: number } | { why: string; n: number },
): Anchor => {
  const local = localText(a, src.tz);
  const at = String(a / 1000);
  return "mm" in v
    ? { local, at, mm: v.mm, n_valid: v.n, why: null }
    : { local, at, mm: null, n_valid: v.n, why: v.why };
};
/** Independent: points -> mm (floor(in x 254 / 10)) -> the §20.3 anchor of every eligible morning, newest first. */
function refAnchors(src: Src, nowMs: number, pts: readonly (readonly [number, Tok])[]): Anchor[] {
  const rs: Reading[] = [];
  for (const [at, v] of pts) {
    if (v === null) continue;
    if (typeof v !== "number") throw new Error("helper: raw tokens are not read here");
    rs.push({ at, mm: inchesToMm(v) });
  }
  return eligibleAnchors(src, nowMs).map((a) => {
    const v = refAnchor(rs, a, src.maxHs);
    return anchorRow(src, a, "mm" in v ? { mm: v.mm, n: v.n_valid } : { why: v.why, n: v.n_valid });
  });
}
/** The settlement code itself: the oracle's nwacDepth + depth.ts anchorValue. */
function settlementAnchors(src: Src, nowMs: number, text: string): Anchor[] {
  const p = nwacDepth(text, { nwacId: src.stationId });
  return eligibleAnchors(src, nowMs).map((a) => {
    const v = settleAnchor(p.readings, a, src.maxHs);
    return anchorRow(
      src,
      a,
      "mm" in v ? { mm: v.mm, n: v.used.length } : { why: v.none, n: v.used.length },
    );
  });
}
const pointsOf = (text: string): [number, Tok][] =>
  (JSON.parse(text) as { series: { points: [number, Tok][] }[] }).series[0]!.points;

type FactorWant = FactorOut["factor"];
/** The expected factor and residuals of a 2-day pricing (assumption 6). */
function wantFactor(
  table: Factors,
  o: {
    src: Src;
    band: Band;
    proxy: string | null;
    region?: string;
    proxiesSha: string;
    leadH: number;
  },
): { factor: FactorWant; residuals: FactorOut["residuals"] } {
  const key = o.proxy ?? keyOf(o.src);
  const fo = refFactor(table, {
    key,
    nDays: 2,
    band: o.band,
    leadH: o.leadH,
    ...(o.region === undefined ? {} : { region: o.region }),
  });
  if (typeof fo === "string") throw new Error(`reference refused: ${fo}`);
  const want = {
    factor: {
      ...fo.factor,
      ...(o.proxy === null ? {} : { region_from: "flag" as const }),
      station_proxy: o.proxy,
      proxies_sha256: o.proxiesSha,
    },
    residuals: fo.residuals,
  };
  // helper self-check: the helpers' refFactor, given the station key and the proxies, agrees
  const native = refFactor(table, {
    key: keyOf(o.src),
    nDays: 2,
    band: o.band,
    leadH: o.leadH,
    ...(o.region === undefined ? {} : { region: o.region }),
    proxiesBytes: Buffer.from(jsonText(PROXIES)),
  });
  assert.deepEqual(native, want, "helper: refFactor's proxy rule = the proxy key's factor");
  return want;
}
const INCH_GRID = refLineGrid("in");
/** The fair line of a file on the inch grid, from its own stored numbers. */
const refFairInch = (p: PricingFile) =>
  refFairLines(
    INCH_GRID.lines.map((g) => g.line_mm),
    (L) => [lineFromFile(p, L).mean], // §11.14 A25.3: the four-model mean P
  );

// ---------------------------------------------------------------- create-check and attach

interface Want {
  sourceId: number;
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  openingPBps: number;
  nowMs: number;
}
interface Inp {
  pricingPath: string;
  recordsDir: string;
  sourcesPath?: string;
  tablePaths?: string[];
}
type CheckResult =
  | { ok: true; block: Record<string, unknown>; pricingSha256: string }
  | { ok: false; reason: string };
/**
 * create-check, counting global fetch calls during it: the whole file runs with the oracle's offline stub
 * (installOfflineFetch, every call throws and is counted), and create-check must not fetch.
 */
async function check(inp: Inp, want: Want): Promise<{ res: CheckResult; fetched: number }> {
  const mod = (await import("../../../tools/opening-odds/create-check.ts")) as {
    checkPricingForCreate: (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>;
  };
  const before = globalFetchCalls();
  const res = await mod.checkPricingForCreate(inp, want);
  return { res, fetched: globalFetchCalls() - before };
}

interface Priced {
  e: NEnv;
  sc: Scenario;
  got: Got;
}
async function priced(sc: Scenario, e: NEnv = envNwac(), extra: string[] = REGION) {
  const r = await price(e, sc, extra);
  assert.equal(r.code, 0, `price exit ${r.code} (want 0, OPEN)\n${r.all}`);
  return { e, sc, got: pricingOf(e, sc) } satisfies Priced;
}
const inpOf = (g: Priced): Inp => ({
  pricingPath: g.got.path,
  recordsDir: g.e.records,
  sourcesPath: g.e.sources,
  tablePaths: [g.e.table],
});
const wantOf = (g: Priced, thresholdMm: number, openingPBps = 5000): Want => ({
  sourceId: g.sc.source.id,
  windowStart: wsMs(g.sc) / 1000,
  windowEnd: weMs(g.sc) / 1000,
  thresholdMm,
  openingPBps,
  nowMs: Date.parse(g.got.json.run_at) + H,
});
function record7(g: Priced, thresholdMm: number): { path: string; text: string } {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const path = join(g.e.records, "markets", "7.json");
  const runAt = Date.parse(g.got.json.run_at);
  const text = jsonText(
    marketRecord({
      id: 7,
      sourceId: g.sc.source.id,
      wsLocal: WS_LOCAL,
      weLocal: WE_LOCAL,
      ws: wsMs(g.sc),
      we: weMs(g.sc),
      thresholdMm,
      openingBps: 5000,
      writtenAt: new Date(runAt + 10 * MIN).toISOString(),
    }),
  );
  writeFileSync(path, text);
  return { path, text };
}
/** attach market 7 with a recording fake network (it must make no request). */
async function attach(g: Priced): Promise<RunResult> {
  const r = await runCli(
    [
      "attach",
      "--market",
      "7",
      "--pricing",
      g.got.path,
      "--records",
      g.e.records,
      "--table",
      g.e.table,
      "--sources",
      g.e.sources,
    ],
    {
      net: fakeNet(g.sc),
      nowMs: Date.parse(g.got.json.run_at) + 30 * MIN,
    },
  );
  assert.equal(
    r.net.reqs.length,
    0,
    `attach made a request: ${r.net.reqs.map((q) => q.url).join(" ")}`,
  );
  return r;
}
/** Rewrites the pricing file in canonical form after an edit (so only the edit is at fault). */
function editFile(g: Priced, edit: (p: Obj) => void): void {
  const j = JSON.parse(g.got.text) as Obj;
  edit(j);
  writeFileSync(g.got.path, jsonText(j));
}
const factorOf = (p: Obj): Obj => p["factor"] as Obj;

/** Baker's fair line under the Wells Creek proxy (A25: 6 in): computed with the reference in the tests below. */
const BAKER_FAIR = 139;

// ================================================================ A21.1 key and region

describe("A21.1: station key nwac:<nwac_id>, region from --region", () => {
  it("Baker (412): station.key nwac:5, network nwac, the entry's station fields, tz, floor_mm 10; region PNW from the flag", async () => {
    const e = envNwac();
    const sc = pnw(BAKER);
    const r = await price(e, sc);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station, {
      key: "nwac:5",
      name: "Mt. Baker - Heather Meadows",
      network: "nwac",
      lat: 48.86302,
      lon: -121.67785,
      elevation_m: 1283,
    });
    assert.equal(p.source_id, 412);
    assert.equal(p.tz, LA);
    assert.equal(p.floor_mm, 10, "A18: the entry's depth_floor_mm");
    assert.equal(p.factor.region, "PNW");
    assert.equal(p.factor.region_from, "flag");
  });
  it("Stevens (414) is nwac:14 and Crystal (413) nwac:27", async () => {
    for (const src of [STEVENS, CRYSTAL]) {
      const e = envNwac();
      const sc = pnw(src);
      const r = await price(e, sc);
      assert.ok(r.code === 0 || r.code === 3, r.all);
      assert.equal(pricingOf(e, sc).json.station.key, keyOf(src));
    }
  });
  it("no NWAC station is in the table: without --region refused before any request (no ledger, nothing written)", async () => {
    const e = envNwac();
    const sc = pnw(BAKER);
    const r = await price(e, sc, []);
    assertRefused(r, "--region is required for a station not in the table");
    assert.equal(r.net.reqs.length, 0, "refused before any request");
    assert.deepEqual(filesUnder(e.records), []);
  });
  it("the history and table accept an nwac key: fit of a history with nwac:5 rows (STATION_KEY_RE gains nwac)", async () => {
    const e = envNwac();
    const h = history([
      ...[1, 2, 3].map((d) =>
        row({ key: "nwac:5", region: "PNW", start: `2024-01-0${d}`, band: "mild", obs_mm: 190 }),
      ),
      ...[1, 2, 3].map((d) =>
        row({ key: WELLS_CREEK, region: "PNW", start: `2024-01-0${d}`, band: "mild" }),
      ),
    ]);
    const hist = join(e.dir, "h-nwac.json");
    writeFileSync(hist, jsonText(h));
    const out = join(e.dir, "f-nwac.json");
    const r = await runCli(["fit", "--history", hist, "--out", out]);
    assert.equal(r.code, 0, r.all);
    const t = JSON.parse(readFileSync(out, "utf8")) as Factors;
    assert.deepEqual(t, refFit(h));
    assert.deepEqual(t.stations["nwac:5"], { region: "PNW" });
  });
});

// ================================================================ A21.2 the one request and the body

describe("A21.2: one request per run with the exact URL and window", () => {
  it("Baker at 14:30 PST: exactly one nwac.us request, URL = nwacEndpointFor(5) with FROM_ISO = oldest anchor - 120 min, TO_ISO = run hour", async () => {
    const e = envNwac();
    const sc = pnw(BAKER);
    const r = await price(e, sc);
    const reqs = nwacReqs(r);
    assert.equal(reqs.length, 1, r.all);
    const url = expectedUrl(BAKER, N0);
    // hand values: anchors 2026-11-21 .. 2026-12-04 at 16:00Z; from 2026-11-21T14:00Z, to 2026-12-04T22:00Z
    assert.equal(
      url,
      "https://nwac.us/weather/graph-data?stations=nwac%3A5&vars=snow_depth" +
        "&from=2026-11-21T14%3A00%3A00.000Z&to=2026-12-04T22%3A00%3A00.000Z&units=default",
    );
    const w = expectedWindow(BAKER, N0);
    assert.equal(
      url,
      nwacEndpointFor(5).replace("FROM_ISO", enc(w.from)).replace("TO_ISO", enc(w.to)),
    );
    assert.equal(reqs[0]!.url, url);
    // §11.6 applies: the honest User-Agent, no redirects
    assert.equal(new Headers(reqs[0]!.init?.headers).get("user-agent"), UA);
    assert.equal(reqs[0]!.init?.redirect, "error");
    // the other requests are the five forecasts (no second station request, no other host)
    assert.equal(r.net.reqs.length, 6, r.net.reqs.map((q) => q.url).join("\n"));
  });
  it("the window follows the clock: Stevens at 2026-12-05 09:10 PST -> from 2026-11-22T14:00Z (oldest eligible morning), to 2026-12-05T17:00Z", async () => {
    const now = Date.UTC(2026, 11, 5, 17, 10);
    const e = envNwac();
    const sc = pnw(STEVENS, { nowMs: now });
    const r = await price(e, sc);
    const reqs = nwacReqs(r);
    assert.equal(reqs.length, 1, r.all);
    assert.equal(
      reqs[0]!.url,
      "https://nwac.us/weather/graph-data?stations=nwac%3A14&vars=snow_depth" +
        "&from=2026-11-22T14%3A00%3A00.000Z&to=2026-12-05T17%3A00%3A00.000Z&units=default",
    );
    assert.equal(reqs[0]!.url, expectedUrl(STEVENS, now));
  });
  it("the body is kept content-addressed and listed in responses (url, status, bytes, sha256)", async () => {
    const e = envNwac();
    let served = "";
    const sc = pnw(BAKER, {
      body: (u) => {
        served = synthBody(BAKER, u, () => 20)!;
        return new Response(served);
      },
    });
    const r = await price(e, sc);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const p = pricingOf(e, sc).json;
    const resp = p.responses.filter((x) => new URL(x.url).hostname === NWAC_HOST);
    assert.equal(resp.length, 1);
    const bytes = Buffer.from(served, "utf8");
    assert.equal(resp[0]!.url, expectedUrl(BAKER, N0));
    assert.deepEqual(
      [resp[0]!.status, resp[0]!.bytes, resp[0]!.sha256],
      [200, bytes.length, sha256hex(bytes)],
    );
    assert.equal(p.responses.at(-1), resp[0], "the station response comes last (fetch order)");
    const raw = join(e.records, "pricing", "raw", sha256hex(bytes));
    assert.deepEqual(readFileSync(raw), bytes);
  });
});

describe("A21.2: the body is parsed with nwacDepth and anchored with the settlement rule", () => {
  it("the real Baker sample (graph-nwac-5.json) at 2026-12-03 12:30 PST: anchors = the settlement code's, newest first, at 08:00 PST (16:00Z)", async () => {
    const now = Date.UTC(2026, 11, 3, 20, 30);
    const real = readFileSync(join(FIXTURES, "depth", "nwac", "graph-nwac-5.json"), "utf8");
    const e = envNwac();
    const sc = pnw(BAKER, { nowMs: now, body: () => new Response(real) });
    const r = await price(e, sc);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const sc0 = pricingOf(e, sc).json.station_check;
    const want = refAnchors(BAKER, now, pointsOf(real));
    assert.deepEqual(
      want,
      settlementAnchors(BAKER, now, real),
      "helper: reference = settlement code",
    );
    assert.deepEqual(sc0.anchors, want);
    assert.equal(sc0.anchors.length, 14);
    for (const a of sc0.anchors) {
      assert.ok(a.local.endsWith(" 08:00"), a.local);
      assert.equal(new Date(Number(a.at) * 1000).getUTCHours(), 16, a.local);
    }
    // the sample starts 2026-11-23 00:00Z: the three oldest mornings have no readings
    assert.deepEqual(
      sc0.anchors.slice(-3).map((a) => [a.local, a.why]),
      [
        ["2026-11-22 08:00", "few"],
        ["2026-11-21 08:00", "few"],
        ["2026-11-20 08:00", "few"],
      ],
    );
    assert.equal(sc0.latest_mm, want[0]!.mm);
    assert.equal(sc0.max_hs_mm, 6000);
    assert.equal(sc0.held_back_to, null);
  });
  it("synthetic edges: null hour, a value over max_hs_mm, a missing hour, -1 in -> 0, 2 in -> 50 mm", async () => {
    const A1 = Date.UTC(2026, 11, 4, 16);
    const A2 = A1 - 24 * H;
    const A3 = A2 - 24 * H;
    const special = new Map<number, number | null | undefined>([
      [A1 - 2 * H, null],
      [A1 - H, 300], // 7620 mm > max_hs_mm 6000: invalid
      [A1, 20],
      [A1 + H, 20],
      [A1 + 2 * H, 20],
      [A2 - 2 * H, undefined],
      [A2 - H, 20],
      [A2, 20],
      [A2 + H, undefined],
      [A2 + 2 * H, undefined],
      [A3 - 2 * H, -1],
      [A3 - H, 0],
      [A3, 2],
      [A3 + H, 2],
      [A3 + 2 * H, 30],
    ]);
    const inches: Inches = (t) => (special.has(t) ? special.get(t) : 20);
    let served = "";
    const e = envNwac();
    const sc = pnw(BAKER, {
      body: (u) => {
        served = synthBody(BAKER, u, inches)!;
        return new Response(served);
      },
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, `station_gap in the last 3 mornings: DO NOT OPEN\n${r.all}`);
    const anchors = pricingOf(e, sc).json.station_check.anchors;
    const want = refAnchors(BAKER, N0, pointsOf(served));
    assert.deepEqual(
      want,
      settlementAnchors(BAKER, N0, served),
      "helper: reference = settlement code",
    );
    assert.deepEqual(anchors, want);
    assert.deepEqual(
      anchors.slice(0, 3).map((a) => [a.mm, a.n_valid, a.why]),
      [
        [508, 3, null],
        [null, 2, "few"],
        [50, 5, null],
      ],
    );
  });
  for (const [what, body] of [
    ["a body for another station (nwac:27)", (u: URL) => synthBody(BAKER, u, () => 20, 27)!],
    [
      "a float token (20.5)",
      (u: URL) => {
        const from = Date.parse(u.searchParams.get("from") ?? "");
        const to = Date.parse(u.searchParams.get("to") ?? "");
        const pts: [number, Tok][] = hourly(from, to, () => 20).map(([t, v], i) =>
          i === 5 ? [t, { raw: "20.5" }] : [t, v],
        );
        return nwacBody({ id: 5, points: pts });
      },
    ],
  ] as const) {
    it(`${what}: nwacDepth rejects the whole body -> every anchor no_data, DO NOT OPEN, file written`, async () => {
      const e = envNwac();
      const sc = pnw(BAKER, { body: (u) => new Response(body(u)) });
      const r = await price(e, sc);
      assert.equal(r.code, 3, r.all);
      assert.equal(nwacReqs(r).length, 1, "no retry");
      const p = pricingOf(e, sc).json;
      assert.ok(p.station_check.anchors.length > 0);
      for (const a of p.station_check.anchors)
        assert.deepEqual([a.mm, a.why], [null, "no_data"], a.local);
      assert.equal(p.decision, "do_not_open");
    });
  }
});

// ================================================================ A21.2 consent

describe("A21.2: consent", () => {
  it("a (retired) nwac entry without consent is refused with the A21 message, before any request", async () => {
    const e = envNwac();
    const sc = pnw(NO_CONSENT);
    const r = await price(e, sc);
    assertRefused(r, "nwac source 415 has no recorded consent");
    assert.equal(r.net.reqs.length, 0, "no request at all");
    assert.deepEqual(filesUnder(e.records), [], "no ledger, nothing written");
  });
  it("an enabled nwac entry without consent: the sources file is refused (loader), before any request", async () => {
    const e = envNwac();
    const text = readFileSync(join(PRICING_FIXTURES, SOURCES_FILE), "utf8");
    const at = text.indexOf("  - id: 412\n");
    const c0 = text.indexOf("    consent:\n", at);
    const c1 = text.indexOf("      }\n", c0) + "      }\n".length;
    assert.ok(at >= 0 && c0 > at && c1 > c0, "helper: entry 412 has a consent block");
    const sources = writeSourcesText(
      join(e.dir, "cfg-noconsent"),
      text.slice(0, c0) + text.slice(c1),
    );
    const sc = pnw(BAKER);
    const r = await runCli(priceArgv({ ...e, sources }, sc, REGION), {
      net: fakeNet(sc),
      nowMs: sc.nowMs,
    });
    assertRefused(r, "consent");
    assert.equal(r.net.reqs.length, 0);
    assert.deepEqual(filesUnder(e.records), []);
  });
});

// ================================================================ A21.2 the request ledger

describe("A21.2: the persistent per-host request ledger (ToolIo nwacLedgerPath), keyed nwac:<id>", () => {
  it("the first run fetches; the ledger holds the request BEFORE it is sent; no temp files are left", async () => {
    const e = envNwac();
    let seen: Record<string, string[]> | null = null;
    const sc = pnw(BAKER, { onNwac: () => (seen = readLedger(e)) });
    const r = await price(e, sc);
    assertFetched(r);
    assert.deepEqual(seen, { "nwac:5": [isoSec(N0)] }, "written before the request");
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    for (const f of filesUnder(join(e.records, "pricing")))
      assert.ok(
        NAME_RE.test(f) || /^raw\/[0-9a-f]{64}$/.test(f),
        `unexpected file in records/pricing: ${f}`,
      );
    // the ledger is per host, not in the records; the lock is released
    assert.deepEqual(filesUnder(dirname(ledgerPath(e))), ["nwac-requests.json"]);
  });
  it("a second run 30 min and 59 min 59 s later: rate_limited, no request, ledger unchanged; next allowed = first + 60 min", async () => {
    const e = envNwac();
    assertFetched(await price(e, pnw(BAKER)));
    for (const dt of [30 * MIN, 60 * MIN - 1000]) {
      const sc = pnw(BAKER, { nowMs: N0 + dt });
      assertLimited(e, sc, await price(e, sc), N0 + 60 * MIN);
      assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    }
  });
  it("a run 61 min later fetches and is appended", async () => {
    const e = envNwac();
    assertFetched(await price(e, pnw(BAKER)));
    const sc = pnw(BAKER, { nowMs: N0 + 61 * MIN });
    assertFetched(await price(e, sc));
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0), isoSec(N0 + 61 * MIN)] });
  });
  it("the cap is per station: Stevens 5 min after Baker fetches", async () => {
    const e = envNwac();
    assertFetched(await price(e, pnw(BAKER)));
    const sc = pnw(STEVENS, { nowMs: N0 + 5 * MIN });
    assertFetched(await price(e, sc));
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)], "nwac:14": [isoSec(N0 + 5 * MIN)] });
  });
  it("persistent: an entry 30 min old written by an earlier process limits this run", async () => {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [N0 - 30 * MIN] });
    const sc = pnw(BAKER);
    assertLimited(e, sc, await price(e, sc), N0 + 30 * MIN);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0 - 30 * MIN)] });
  });
  it("a failed request counts (no retry loop): a 500 -> one request, no_data, recorded; a rerun 10 min later is limited", async () => {
    const e = envNwac();
    const sc = pnw(BAKER, { body: () => new Response("upstream error", { status: 500 }) });
    const r = await price(e, sc);
    assert.equal(nwacReqs(r).length, 1, `exactly one attempt\n${r.all}`);
    assert.equal(r.code, 3, r.all);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    const again = pnw(BAKER, { nowMs: N0 + 10 * MIN });
    assertLimited(e, again, await price(e, again), N0 + 60 * MIN);
  });
  it("pruned to 48 h: an entry 49 h old is dropped, 47 h kept, another station's recent entry kept", async () => {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [N0 - 49 * H, N0 - 47 * H], "nwac:14": [N0 - H] });
    const sc = pnw(BAKER);
    assertFetched(await price(e, sc));
    assert.deepEqual(readLedger(e), {
      "nwac:5": [isoSec(N0 - 47 * H), isoSec(N0)],
      "nwac:14": [isoSec(N0 - H)],
    });
  });
  it("--dry-run obeys and records the cap: it fetches and records (no pricing file); a second dry run 10 min later is limited", async () => {
    const e = envNwac();
    const r = await price(e, pnw(BAKER), [...REGION, "--dry-run"]);
    assert.equal(nwacReqs(r).length, 1, r.all);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    assert.deepEqual(
      filesUnder(join(e.records, "pricing")),
      [],
      "a dry run writes no pricing file",
    );
    const sc = pnw(BAKER, { nowMs: N0 + 10 * MIN });
    const r2 = await price(e, sc, [...REGION, "--dry-run"]);
    assert.equal(nwacReqs(r2).length, 0, r2.all);
    assert.equal(r2.code, 3, r2.all);
    assert.ok(r2.all.includes("rate_limited"), r2.all);
    assert.ok(r2.all.includes(rlText(BAKER, N0 + 60 * MIN)), r2.all);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    assert.deepEqual(
      filesUnder(join(e.records, "pricing")),
      [],
      "a dry run writes no pricing file",
    );
  });
});

describe("A21.2: no request in the checkers' local 11:xx and 13:xx hours (PST = UTC-8)", () => {
  const T = (h: number, m = 0, s = 0) => Date.UTC(2026, 11, 4, h, m, s);
  // [local, now, next allowed or null = fetches]
  const cases: [string, number, number | null][] = [
    ["10:59:59", T(18, 59, 59), null],
    ["11:00:00", T(19), T(20)],
    ["11:59:59", T(19, 59, 59), T(20)],
    ["12:00:00", T(20), null],
    ["12:59:59", T(20, 59, 59), null],
    ["13:00:00", T(21), T(22)],
    ["13:30:00", T(21, 30), T(22)],
    ["13:59:59", T(21, 59, 59), T(22)],
    ["14:00:00", T(22), null],
  ];
  for (const [local, now, next] of cases)
    it(`a first run at ${local} PST ${next === null ? "fetches" : "is rate_limited until the next hour"}`, async () => {
      const e = envNwac();
      const sc = pnw(BAKER, { nowMs: now });
      const r = await price(e, sc);
      if (next === null) {
        assertFetched(r);
        assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(now)] });
      } else {
        assertLimited(e, sc, r, next);
        assert.ok(
          !existsSync(ledgerPath(e)) || readLedger(e)["nwac:5"] === undefined,
          "not recorded",
        );
      }
    });
  it("both rules: last request 12:30 PST, run at 13:20 -> next 14:00 (60 min ends inside 13:xx)", async () => {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [T(20, 30)] });
    const sc = pnw(BAKER, { nowMs: T(21, 20) });
    assertLimited(e, sc, await price(e, sc), T(22));
  });
  it("both rules: last request 10:30 PST, run at 11:10 -> next 12:00 (not 11:30)", async () => {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [T(18, 30)] });
    const sc = pnw(BAKER, { nowMs: T(19, 10) });
    assertLimited(e, sc, await price(e, sc), T(20));
  });
});

// ================================================================ A21.3 station proxies

describe("A21.3: the real data/station-proxies.json", () => {
  it("Baker nwac:5 -> Wells Creek 909, Stevens nwac:14 -> Stevens Pass 791, no proxy for Crystal nwac:27; each a PNW history station with a why", () => {
    const path = join(TOOL_DIR, "data", "station-proxies.json");
    assert.ok(existsSync(path), `missing ${path}`);
    const real = JSON.parse(readFileSync(path, "utf8")) as Record<string, Obj>;
    assert.equal(real["nwac:5"]?.["proxy"], WELLS_CREEK);
    assert.equal(real["nwac:14"]?.["proxy"], STEVENS_PASS);
    assert.equal(Object.hasOwn(real, "nwac:27"), false, "Crystal has no proxy");
    const table = realFit();
    for (const [k, v] of Object.entries(real)) {
      assert.deepEqual(Object.keys(v), ["proxy", "why"], k);
      const why = v["why"];
      assert.ok(typeof why === "string" && why.length > 0, `${k}: why`);
      assert.match(why, /\d\s*km/, `${k}: why gives the distance`);
      assert.match(why, /\d\s*m\b/, `${k}: why gives the elevation`);
      const proxy = v["proxy"] as string;
      assert.equal(
        table.stations[proxy]?.region,
        "PNW",
        `${k}: proxy ${proxy} is a PNW history station`,
      );
    }
  });
});

describe("A21.3: the proxy's station factor in the same band; region factor without a proxy", () => {
  const sha = sha256hex(Buffer.from(jsonText(PROXIES)));
  it("Baker (mild): station_proxy nrcs-snotel:909:WA:SNTL; factor = 909's mild band blended with PNW-mild; fair line 6 in on the inch grid", async () => {
    const e = envNwac();
    const sc = pnw(BAKER);
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.equal(p.forecast.band, "mild");
    const want = wantFactor(realFit(), {
      src: BAKER,
      band: "mild",
      proxy: WELLS_CREEK,
      region: "PNW",
      proxiesSha: sha,
      leadH: 41.5,
    });
    assert.deepEqual(p.factor, want.factor);
    assert.deepEqual(p.residuals, want.residuals);
    // the same band: 909's mild n (10 in table "2"), not its 29 rows over all bands
    assert.equal(p.factor.how, "station+region");
    assert.equal(p.factor.station_n, realFit().tables["2"]!.stations[WELLS_CREEK]!.bands.mild!.n);
    assert.equal(p.factor.station_n, 10);
    // A20 inch grid (units in): the fair line from the file's own numbers
    assert.equal(p.fair.grid, "inch");
    assert.equal(p.fair.line_mm, refFairInch(p).fair_mm);
    assert.equal(p.fair.line_mm, BAKER_FAIR);
    assert.equal(p.fair.label, "6 in (13.9 cm)");
  });
  it("Baker (cold): the proxy's cold band (909 cold n 10), not mild", async () => {
    const e = envNwac();
    const sc = pnw(BAKER, { det: coldDet() });
    const r = await price(e, sc);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const p = pricingOf(e, sc).json;
    assert.equal(p.forecast.band, "cold");
    const want = wantFactor(realFit(), {
      src: BAKER,
      band: "cold",
      proxy: WELLS_CREEK,
      region: "PNW",
      proxiesSha: sha,
      leadH: 41.5,
    });
    assert.deepEqual(p.factor, want.factor);
    assert.equal(
      p.factor.station_band_log,
      realFit().tables["2"]!.stations[WELLS_CREEK]!.bands.cold!.median_log,
    );
  });
  it("Stevens (mild): station_proxy nrcs-snotel:791:WA:SNTL", async () => {
    const e = envNwac();
    const sc = pnw(STEVENS);
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(
      p.factor,
      wantFactor(realFit(), {
        src: STEVENS,
        band: "mild",
        proxy: STEVENS_PASS,
        region: "PNW",
        proxiesSha: sha,
        leadH: 41.5,
      }).factor,
    );
    assert.equal(p.fair.grid, "inch");
    assert.equal(p.fair.line_mm, refFairInch(p).fair_mm);
  });
  it("Crystal (no proxy): the PNW region factor, how region, station_n 0, station_proxy null", async () => {
    const e = envNwac();
    const sc = pnw(CRYSTAL);
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    const want = wantFactor(realFit(), {
      src: CRYSTAL,
      band: "mild",
      proxy: null,
      region: "PNW",
      proxiesSha: sha,
      leadH: 41.5,
    });
    assert.deepEqual(p.factor, want.factor);
    assert.equal(p.factor.how, "region");
    assert.equal(p.factor.station_n, 0);
    assert.equal((p.factor as unknown as Obj)["station_proxy"], null);
  });
  it("a station with its own rows ignores its proxy: nwac:5 with 3 mild 2-day rows -> station+region on its own rows, region from the table, station_proxy null", async () => {
    const real = realHistory();
    const own = [1, 2, 3].map((d) =>
      row({
        key: "nwac:5",
        region: "PNW",
        start: `2024-01-0${d}`,
        n_days: 2,
        band: "mild",
        fc_mean_mm: 90,
        obs_mm: 190,
      }),
    );
    const h: History = { ...real, rows: sortRows([...real.rows, ...own]) };
    const table = refFit(h);
    const e = envNwac(h);
    const sc = pnw(BAKER);
    const r = await price(e, sc, []);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const p = pricingOf(e, sc).json;
    const want = wantFactor(table, {
      src: BAKER,
      band: "mild",
      proxy: null,
      proxiesSha: sha,
      leadH: 41.5,
    });
    assert.deepEqual(p.factor, want.factor);
    assert.equal(p.factor.region_from, "table");
    assert.equal(p.factor.station_n, 3);
    assert.equal((p.factor as unknown as Obj)["station_proxy"], null);
  });
});

// ================================================================ A21.4 create-check and attach, offline

describe("A21.4: create-check and attach accept an NWAC pricing offline (no fetch)", () => {
  it("create-check: Baker's fair line at 5000 passes without any request; the block carries station_proxy", async () => {
    const g = await priced(pnw(BAKER));
    assert.equal(refFairInch(g.got.json).fair_mm, BAKER_FAIR);
    const { res, fetched } = await check(inpOf(g), wantOf(g, BAKER_FAIR));
    assert.equal(fetched, 0, "create-check made no request");
    if (!res.ok) assert.fail(`ok: false (${res.reason})`);
    assert.equal(res.block["station_key"], "nwac:5");
    assert.equal(res.block["opening_rule"], "fair_50");
    assert.equal(res.block["floor_mm"], 10);
    assert.equal(factorOf(res.block)["station_proxy"], WELLS_CREEK);
  });
  it("attach: Baker attaches with no request; block station_key nwac:5, factor.station_proxy, the file's factor", async () => {
    const g = await priced(pnw(BAKER));
    const rec = record7(g, BAKER_FAIR);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    const f = g.got.json.factor;
    assert.equal(block["pricing_sha256"], sha256hex(g.got.text));
    assert.equal(block["station_key"], "nwac:5");
    assert.equal(block["region"], "PNW");
    assert.equal(block["floor_mm"], 10);
    assert.equal(block["opening_rule"], "fair_50");
    assert.deepEqual(
      block["responses_sha256"],
      g.got.json.responses.map((x) => x.sha256),
    );
    assert.deepEqual(factorOf(block), {
      how: f.how,
      station_n: f.station_n,
      region: f.region,
      same_day: f.same_day,
      log_f: f.log_f,
      f: f.f,
      station_proxy: WELLS_CREEK,
    });
  });
  it("attach: Crystal (no proxy) attaches with factor.station_proxy null", async () => {
    const g = await priced(pnw(CRYSTAL));
    const fair = refFairInch(g.got.json).fair_mm;
    const rec = record7(g, fair);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    assert.equal(factorOf(block)["station_proxy"], null);
  });
});

describe("A21.3/A21.4: an edited proxies file or station_proxy refuses re-derivation", () => {
  const RD = "pricing file does not re-derive: ";
  const cases: [string, Src, (g: Priced) => void][] = [
    [
      "the proxies file beside the table edited after pricing (a why text)",
      BAKER,
      (g) => {
        const v = structuredClone(PROXIES);
        v["nwac:5"]!.why = `${v["nwac:5"]!.why} (edited)`;
        writeFileSync(g.e.proxies, jsonText(v));
      },
    ],
    [
      "the proxies file beside the table now maps Crystal",
      CRYSTAL,
      (g) => {
        writeFileSync(g.e.proxies, jsonText({ ...PROXIES, "nwac:27": PROXIES["nwac:5"]! }));
      },
    ],
    [
      "factor.station_proxy edited to null",
      BAKER,
      (g) => {
        editFile(g, (p) => (factorOf(p)["station_proxy"] = null));
      },
    ],
    [
      "factor.station_proxy edited to another station",
      BAKER,
      (g) => {
        editFile(g, (p) => (factorOf(p)["station_proxy"] = STEVENS_PASS));
      },
    ],
    [
      "factor.station_proxy added to Crystal",
      CRYSTAL,
      (g) => {
        editFile(g, (p) => (factorOf(p)["station_proxy"] = WELLS_CREEK));
      },
    ],
    [
      "factor.proxies_sha256 edited",
      BAKER,
      (g) => {
        editFile(g, (p) => (factorOf(p)["proxies_sha256"] = "0".repeat(64)));
      },
    ],
  ];
  for (const [what, src, edit] of cases) {
    it(`attach refuses: ${what}; record untouched`, async () => {
      const g = await priced(pnw(src));
      const fair = refFairInch(g.got.json).fair_mm;
      const rec = record7(g, fair);
      edit(g);
      assertRefused(await attach(g), RD);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    });
    it(`create-check refuses: ${what}`, async () => {
      const g = await priced(pnw(src));
      const fair = refFairInch(g.got.json).fair_mm;
      const before = await check(inpOf(g), wantOf(g, fair));
      assert.ok(
        before.res.ok,
        `control: the untouched file passes (${before.res.ok ? "" : before.res.reason})`,
      );
      edit(g);
      const { res, fetched } = await check(inpOf(g), wantOf(g, fair));
      assert.equal(fetched, 0, "create-check made no request");
      assert.equal(res.ok, false, what);
    });
  }
});

// ================================================================ review 2026-12-04: per-host ledger, lock, send time

/** fakeNet whose deterministic request first calls `onDet` and then waits for `gate` (other requests pass). */
function gatedNet(sc: Scenario, onDet: () => void, gate: Promise<void>): Net {
  const n = fakeNet(sc);
  const inner = n.fetch;
  const f = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    if (new URL(url).hostname === HOSTS.det) {
      onDet();
      await gate;
    }
    return inner(input as string, init);
  };
  return { ...n, fetch: f };
}
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
/** The one pricing file under <records>/pricing (for runs whose clock moves). */
function onlyPricing(e: Env): PricingFile {
  const dir = join(e.records, "pricing");
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => NAME_RE.test(n)) : [];
  assert.equal(names.length, 1, `want one pricing file, got ${JSON.stringify(names)}`);
  return JSON.parse(readFileSync(join(dir, names[0]!), "utf8")) as PricingFile;
}
const rateBlock = (p: PricingFile) => p.blocks.find((b) => b.code === "rate_limited");

describe("A21.2 (review): the ledger is per host, not per --records folder", () => {
  it("--records A at 14:30, then --dry-run --records B at 14:35 on the same host: rate_limited, no request", async () => {
    const e = envNwac();
    assertFetched(await price(e, pnw(BAKER)));
    const b = join(e.dir, "records-b");
    mkdirSync(b);
    const sc = pnw(BAKER, { nowMs: N0 + 5 * MIN });
    const r = await price({ ...e, records: b }, sc, [...REGION, "--dry-run"]);
    assert.equal(nwacReqs(r).length, 0, r.all);
    assert.equal(r.code, 3, r.all);
    assert.ok(r.all.includes(rlText(BAKER, N0 + 60 * MIN)), r.all);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
    assert.deepEqual(filesUnder(b), []);
  });
});

describe("A21.2 (review): the send-time re-check under the lock", () => {
  it("two interleaved Baker runs, the first's forecast resolving after the second passed the run-start gate: exactly one nwac request", async () => {
    const e = envNwac();
    const scA = pnw(BAKER);
    const scB = pnw(BAKER, { nowMs: N0 + MIN });
    const bArrived = deferred();
    const aDone = deferred();
    const netA = gatedNet(scA, () => undefined, bArrived.promise);
    const netB = gatedNet(
      scB,
      () => {
        bArrived.resolve();
      },
      aDone.promise,
    );
    const pA = runCli(priceArgv(e, scA, REGION), { net: netA, nowMs: scA.nowMs, ledger: e.ledger });
    const pB = runCli(priceArgv(e, scB, REGION), { net: netB, nowMs: scB.nowMs, ledger: e.ledger });
    const rA = await pA;
    aDone.resolve();
    const rB = await pB;
    assert.equal(nwacReqs(rA).length + nwacReqs(rB).length, 1, `${rA.all}\n---\n${rB.all}`);
    assertFetched(rA);
    assertLimited(e, scB, rB, N0 + 60 * MIN);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
  });
  it("Baker and Crystal concurrently: both fetch and the ledger ends up with both", async () => {
    const e = envNwac();
    const scA = pnw(BAKER);
    const scB = pnw(CRYSTAL);
    const both = deferred();
    let arrived = 0;
    const arrive = () => {
      arrived += 1;
      if (arrived === 2) both.resolve();
    };
    const [rA, rB] = await Promise.all([
      runCli(priceArgv(e, scA, REGION), {
        net: gatedNet(scA, arrive, both.promise),
        nowMs: N0,
        ledger: e.ledger,
      }),
      runCli(priceArgv(e, scB, REGION), {
        net: gatedNet(scB, arrive, both.promise),
        nowMs: N0,
        ledger: e.ledger,
      }),
    ]);
    assertFetched(rA);
    assertFetched(rB);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)], "nwac:27": [isoSec(N0)] });
    assert.equal(existsSync(lockPath(e)), false, "the lock is released");
  });
  it("a stale lock (older than 10 min) is removed and the run fetches", async () => {
    const e = envNwac();
    mkdirSync(dirname(lockPath(e)), { recursive: true });
    writeFileSync(lockPath(e), "stale\n");
    const old = new Date(Math.min(Date.now(), N0) - 11 * MIN);
    utimesSync(lockPath(e), old, old);
    const r = await price(e, pnw(BAKER));
    assertFetched(r);
    assert.equal(existsSync(lockPath(e)), false, "the stale lock is gone");
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] });
  });
  it("the clock moves from 10:59:50 to 11:00:10 PST during the forecast fetches: rate_limited at send time, no request", async () => {
    const e = envNwac();
    let t = Date.UTC(2026, 11, 4, 18, 59, 50);
    const sc = pnw(BAKER, { nowMs: t });
    const net = gatedNet(
      sc,
      () => {
        t = Date.UTC(2026, 11, 4, 19, 0, 10);
      },
      Promise.resolve(),
    );
    const r = await runCli(priceArgv(e, sc, REGION), { net, clock: () => t, ledger: e.ledger });
    assert.equal(nwacReqs(r).length, 0, r.all);
    assert.equal(r.code, 3, r.all);
    const b = rateBlock(onlyPricing(e));
    assert.equal(b?.text, rlText(BAKER, Date.UTC(2026, 11, 4, 20)));
    assert.ok(!existsSync(ledgerPath(e)) || readLedger(e)["nwac:5"] === undefined, "not recorded");
  });
  it("the recorded time is the send time (the clock moved 90 s during the forecasts)", async () => {
    const e = envNwac();
    let t = N0;
    const sc = pnw(BAKER);
    const net = gatedNet(
      sc,
      () => {
        t = N0 + 90_000;
      },
      Promise.resolve(),
    );
    const r = await runCli(priceArgv(e, sc, REGION), { net, clock: () => t, ledger: e.ledger });
    assertFetched(r);
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0 + 90_000)] });
  });
  it("a ledger entry more than 5 min in the future: refused before any request, ledger untouched; 4 min ahead is only rate_limited", async () => {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [N0 + 6 * MIN] });
    const before = readFileSync(ledgerPath(e));
    const r = await price(e, pnw(BAKER));
    assertRefused(r, "ledger");
    assert.equal(r.net.reqs.length, 0);
    assert.deepEqual(readFileSync(ledgerPath(e)), before);
    assert.deepEqual(filesUnder(e.records), []);
    const e2 = envNwac();
    seedLedger(e2, { "nwac:5": [N0 + 4 * MIN] });
    const sc = pnw(BAKER);
    assertLimited(e2, sc, await price(e2, sc), N0 + 64 * MIN);
  });
  const corrupt: [string, string][] = [
    ["not JSON", "{"],
    ["a top-level array", "[]\n"],
    ["a source-id key (the old shape)", `{"412":["${isoSec(N0 - 2 * H)}"]}\n`],
    ["a key with a leading zero", `{"nwac:05":["${isoSec(N0 - 2 * H)}"]}\n`],
    ["a timestamp without the Z form", `{"nwac:5":["2026-12-04 20:30:00"]}\n`],
    ["a timestamp with milliseconds", `{"nwac:5":["2026-12-04T20:30:00.000Z"]}\n`],
    ["a value that is not a list", `{"nwac:5":"${isoSec(N0 - 2 * H)}"}\n`],
  ];
  for (const [what, text] of corrupt)
    it(`a corrupt ledger (${what}): refused, zero requests, the ledger untouched`, async () => {
      const e = envNwac();
      seedLedgerText(e, text);
      const r = await price(e, pnw(BAKER));
      assertRefused(r, "ledger");
      assert.equal(r.net.reqs.length, 0);
      assert.equal(readFileSync(ledgerPath(e), "utf8"), text);
      assert.deepEqual(filesUnder(e.records), []);
    });
});

// ================================================================ review 2026-12-04: proxies

describe("A21.3 (review): proxy rules", () => {
  it("a proxies file with a key that is not an nwac station is refused before any nwac request", async () => {
    const e = envNwac();
    writeFileSync(
      e.proxies,
      jsonText({
        ...PROXIES,
        "nrcs-snotel:1103:AK:SNTL": { proxy: WELLS_CREEK, why: "x 1 km, 2 m" },
      }),
    );
    const r = await price(e, pnw(BAKER));
    assertRefused(r, "prox");
    assert.equal(nwacReqs(r).length, 0);
    assert.deepEqual(filesUnder(e.records), []);
  });
  it("a proxy in another region than --region (Baker with --region Sierra; 909 is PNW) is refused before any nwac request", async () => {
    const e = envNwac();
    const r = await price(e, pnw(BAKER), ["--region", "Sierra"]);
    assertRefused(r, "prox");
    assert.equal(nwacReqs(r).length, 0);
    assert.deepEqual(filesUnder(e.records), []);
  });
  it("a proxy without a row for the band falls back to the region: Stevens 3-day warm (791 has no 3-day warm rows) -> how region, station_proxy still 791", async () => {
    const e = envNwac();
    const warm = {} as Record<DetModel, DetSeries>;
    for (const [m, s] of Object.entries(defaultDet()) as [DetModel, DetSeries][])
      warm[m] = detSeries(s.snow(0) ?? 0, 1, 2);
    const sc = pnw(STEVENS, { det: warm, weLocal: "2026-12-09 08:00" });
    const r = await price(e, sc);
    assert.equal(r.code, 3, `warm: DO NOT OPEN\n${r.all}`);
    const p = pricingOf(e, sc).json;
    assert.equal(p.forecast.band, "warm");
    assert.equal(realFit().tables["3"]!.stations[STEVENS_PASS]!.bands.warm, undefined, "fixture");
    const want = refFactor(realFit(), {
      key: "nwac:14",
      nDays: 3,
      band: "warm",
      region: "PNW",
      leadH: 41.5,
      proxiesBytes: e.proxiesBytes,
    });
    if (typeof want === "string") assert.fail(want);
    assert.deepEqual(p.factor, want.factor);
    assert.equal(p.factor.how, "region");
    assert.equal(p.factor.station_n, 0);
    assert.equal(p.factor.station_proxy, STEVENS_PASS);
  });
});

describe("A21.3 (review): SNOTEL/JMA files keep the A20 shape and never read the proxies file", () => {
  it("Alyeska: no station_proxy / proxies_sha256; create-check and attach pass with the proxies file edited, then removed", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc);
    assert.equal(r.code, 0, r.all);
    const got = pricingOf(e, sc);
    assert.deepEqual(Object.keys(got.json.factor), [
      "region",
      "region_from",
      "how",
      "station_n",
      "station_band_log",
      "region_band_log",
      "same_day",
      "log_f",
      "f",
    ]);
    const g: Priced = { e, sc, got };
    const fair = got.json.fair.line_mm;
    writeFileSync(e.proxies, '{"nwac:5": "edited"}\n');
    const a = await check(inpOf(g), wantOf(g, fair));
    if (!a.res.ok) assert.fail(`create-check with an edited proxies file: ${a.res.reason}`);
    assert.equal(Object.hasOwn(factorOf(a.res.block), "station_proxy"), false);
    rmSync(e.proxies);
    const b = await check(inpOf(g), wantOf(g, fair));
    if (!b.res.ok) assert.fail(`create-check without a proxies file: ${b.res.reason}`);
    const rec = record7(g, fair);
    const at = await attach(g);
    assert.equal(at.code, 0, at.all);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    assert.equal(Object.hasOwn(factorOf(block), "station_proxy"), false);
  });
});

// ================================================================ review 2026-12-04: rate_limited files re-derive

describe("A21.2 (review): a rate_limited pricing re-derives as DO NOT OPEN; tampering refuses", () => {
  const warmDet = (): Record<DetModel, DetSeries> => {
    const d = {} as Record<DetModel, DetSeries>;
    for (const [m, s] of Object.entries(defaultDet()) as [DetModel, DetSeries][])
      d[m] = detSeries(s.snow(0) ?? 0, 1, 2);
    return d;
  };
  /** Baker, warm, an entry 30 min old: blocks [warm, ..., rate_limited]. */
  async function limitedFile(): Promise<Priced> {
    const e = envNwac();
    seedLedger(e, { "nwac:5": [N0 - 30 * MIN] });
    const sc = pnw(BAKER, { det: warmDet() });
    const r = await price(e, sc);
    assertLimited(e, sc, r, N0 + 30 * MIN);
    const got = pricingOf(e, sc);
    assert.equal(got.json.blocks.at(-1)?.code, "rate_limited", "rate_limited is the last block");
    assert.ok(got.json.blocks.length >= 2, "fixture: warm and rate_limited");
    return { e, sc, got };
  }
  const blocksOf = (p: Obj) => p["blocks"] as { code: string; text: string }[];
  it("genuine: attach accepts it (DO NOT OPEN warning, the blocks copied); create-check says DO NOT OPEN", async () => {
    const g = await limitedFile();
    const fair = refFairInch(g.got.json).fair_mm;
    const rec = record7(g, fair);
    const r = await attach(g);
    assert.equal(r.code, 0, r.all);
    assert.match(r.all, /DO NOT OPEN/);
    const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
    assert.equal(block["decision"], "do_not_open");
    assert.deepEqual(block["blocks"], g.got.json.blocks);
    const { res } = await check(inpOf(g), wantOf(g, fair));
    if (res.ok) assert.fail("create-check: ok: true for a DO NOT OPEN pricing");
    assert.ok(res.reason.includes("DO NOT OPEN"), res.reason);
  });
  const textAt = (ms: number): string => rlText(BAKER, ms);
  const edits: [string, (p: Obj) => void][] = [
    [
      "the block moved before another block",
      (p) => {
        const bs = blocksOf(p);
        bs.unshift(bs.pop()!);
      },
    ],
    [
      "two rate_limited blocks",
      (p) => {
        const bs = blocksOf(p);
        bs.push({ ...bs.at(-1)! });
      },
    ],
    [
      "edited text (local time and UTC disagree)",
      (p) => {
        const bs = blocksOf(p);
        const next = N0 + 30 * MIN;
        bs.at(-1)!.text = textAt(next).replace(localText(next, LA), localText(next + H, LA));
      },
    ],
    [
      "edited text (another form)",
      (p) => {
        blocksOf(p).at(-1)!.text = `${textAt(N0 + 30 * MIN)} (retry later)`;
      },
    ],
    [
      "next <= run_at",
      (p) => {
        blocksOf(p).at(-1)!.text = textAt(Date.parse(p["run_at"] as string));
      },
    ],
  ];
  for (const [what, edit] of edits) {
    it(`attach refuses: ${what}; record untouched`, async () => {
      const g = await limitedFile();
      const rec = record7(g, refFairInch(g.got.json).fair_mm);
      editFile(g, edit);
      assertRefused(await attach(g), "pricing file does not re-derive: ");
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    });
    it(`create-check refuses: ${what} (does not re-derive, not DO NOT OPEN)`, async () => {
      const g = await limitedFile();
      editFile(g, edit);
      const { res } = await check(inpOf(g), wantOf(g, refFairInch(g.got.json).fair_mm));
      if (res.ok) assert.fail("ok: true");
      assert.ok(res.reason.includes("does not re-derive"), res.reason);
    });
  }
  it("a rate_limited block on a SNOTEL file (Alyeska, decision do_not_open) is refused by attach and create-check", async () => {
    const e = makeEnv();
    const sc = alyeska();
    assert.equal((await runPrice(e, sc)).code, 0);
    const got = pricingOf(e, sc);
    const g: Priced = { e, sc, got };
    const runAt = Date.parse(got.json.run_at);
    const ak = SRC[410]!;
    editFile(g, (p) => {
      blocksOf(p).push({ code: "rate_limited", text: rlText(ak, runAt + H) });
      p["decision"] = "do_not_open";
    });
    const fair = got.json.fair.line_mm;
    const rec = record7(g, fair);
    assertRefused(await attach(g), "pricing file does not re-derive: ");
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    const { res } = await check(inpOf(g), wantOf(g, fair));
    if (res.ok) assert.fail("ok: true");
    assert.ok(res.reason.includes("does not re-derive"), res.reason);
  });
});

// ================================================================ review 2026-12-04 (round 2): the lock and the ledger path
//
// Assumed tool exports (oracle/tools/opening-odds/nwac-ledger.ts, as landed):
//   defaultLedgerPath(): string   (reads process.env XDG_STATE_HOME, HOME, USERPROFILE; throws Refused)
//   sendWithLedger(ledgerPath, key, tz, clock, sleep, send) -> {sent: true, value} | {sent: false, nextSec}
// The lock is `<ledger>.lock`; its content (pid and token) is the tool's; a test writes any other content to stand
// for another run's lock. File ages are real time (mtime against Date.now()).

interface LedgerModule {
  defaultLedgerPath: () => string;
  sendWithLedger: <T>(
    ledgerPath: string,
    key: string,
    tz: string,
    clock: () => number,
    sleep: (ms: number) => Promise<void>,
    send: () => Promise<T>,
  ) => Promise<{ sent: true; value: T } | { sent: false; nextSec: number }>;
}
async function ledgerModule(): Promise<LedgerModule> {
  const m = (await import("../../../tools/opening-odds/nwac-ledger.ts")) as Record<string, unknown>;
  for (const n of ["defaultLedgerPath", "sendWithLedger"])
    if (typeof m[n] !== "function") assert.fail(`nwac-ledger.ts does not export ${n}()`);
  return m as unknown as LedgerModule;
}
const OTHER_LOCK = "4242 another-run-token\n";
const noSleep = (): Promise<void> => Promise.resolve();

describe("A21.2 (review 2): the lock", () => {
  it("a fresh lock held by another run: the run waits through bounded retries (injected sleep), refuses `locked`, no request; the other lock is left", async () => {
    const e = envNwac();
    mkdirSync(dirname(lockPath(e)), { recursive: true });
    writeFileSync(lockPath(e), OTHER_LOCK);
    const r = await price(e, pnw(BAKER));
    assertRefused(r, "locked");
    assert.equal(nwacReqs(r).length, 0, r.all);
    assert.ok(r.net.slept.length >= 1, "it waited with the injected sleep");
    assert.ok(r.net.slept.length <= 1000, `bounded retries (${r.net.slept.length.toString()})`);
    assert.equal(
      readFileSync(lockPath(e), "utf8"),
      OTHER_LOCK,
      "another run's lock is not removed",
    );
    assert.ok(!existsSync(ledgerPath(e)) || readLedger(e)["nwac:5"] === undefined, "not recorded");
  });
  it("the lock is removed when send throws (sendWithLedger), and after a run whose nwac request fails at the network", async () => {
    const m = await ledgerModule();
    const e = envNwac();
    await assert.rejects(
      m.sendWithLedger(
        e.ledger,
        "nwac:5",
        LA,
        () => N0,
        noSleep,
        () => Promise.reject(new Error("test: network down")),
      ),
      /network down/,
    );
    assert.equal(existsSync(lockPath(e)), false, "lock removed after a throwing send");
    assert.deepEqual(readLedger(e), { "nwac:5": [isoSec(N0)] }, "a failed request is recorded");
    const e2 = envNwac();
    const r = await price(e2, pnw(BAKER, { body: () => Response.error() }));
    assert.equal(nwacReqs(r).length, 1, r.all);
    assert.equal(existsSync(lockPath(e2)), false, "lock removed after the run");
  });
  it("the lock is removed when the ledger is refused under the lock (sendWithLedger, and a run whose ledger is corrupted during the forecasts)", async () => {
    const m = await ledgerModule();
    const e = envNwac();
    seedLedgerText(e, "[]\n");
    let sent = false;
    await assert.rejects(
      m.sendWithLedger(
        e.ledger,
        "nwac:5",
        LA,
        () => N0,
        noSleep,
        () => {
          sent = true;
          return Promise.resolve(1);
        },
      ),
      /ledger/,
    );
    assert.equal(sent, false);
    assert.equal(existsSync(lockPath(e)), false, "lock removed");
    assert.equal(readFileSync(ledgerPath(e), "utf8"), "[]\n", "ledger untouched");
    const e2 = envNwac();
    const sc = pnw(BAKER);
    const net = gatedNet(
      sc,
      () => {
        seedLedgerText(e2, "{");
      },
      Promise.resolve(),
    );
    const r = await runCli(priceArgv(e2, sc, REGION), { net, nowMs: N0, ledger: e2.ledger });
    assertRefused(r, "ledger");
    assert.equal(nwacReqs(r).length, 0);
    assert.equal(existsSync(lockPath(e2)), false, "lock removed after the run");
    assert.equal(readFileSync(ledgerPath(e2), "utf8"), "{", "ledger untouched");
  });
  it("finally does not remove a lock that holds another token (taken over while we were sending)", async () => {
    const m = await ledgerModule();
    const e = envNwac();
    const res = await m.sendWithLedger(
      e.ledger,
      "nwac:5",
      LA,
      () => N0,
      noSleep,
      () => {
        // another run judged our lock stale and took it over by rename
        writeFileSync(`${lockPath(e)}.tmp-other`, OTHER_LOCK);
        renameSync(`${lockPath(e)}.tmp-other`, lockPath(e));
        return Promise.resolve("sent");
      },
    );
    assert.deepEqual(res, { sent: true, value: "sent" });
    assert.equal(existsSync(lockPath(e)), true, "the other run's lock is kept");
    assert.equal(readFileSync(lockPath(e), "utf8"), OTHER_LOCK);
  });
  it("a stale lock and two runs that both reach the takeover: exactly one nwac request", async () => {
    const e = envNwac();
    mkdirSync(dirname(lockPath(e)), { recursive: true });
    writeFileSync(lockPath(e), OTHER_LOCK);
    const old = new Date(Date.now() - 11 * MIN);
    utimesSync(lockPath(e), old, old);
    const scA = pnw(BAKER);
    const scB = pnw(BAKER, { nowMs: N0 + MIN });
    const both = deferred();
    let arrived = 0;
    const arrive = () => {
      arrived += 1;
      if (arrived === 2) both.resolve();
    };
    const [rA, rB] = await Promise.all([
      runCli(priceArgv(e, scA, REGION), {
        net: gatedNet(scA, arrive, both.promise),
        nowMs: scA.nowMs,
        ledger: e.ledger,
      }),
      runCli(priceArgv(e, scB, REGION), {
        net: gatedNet(scB, arrive, both.promise),
        nowMs: scB.nowMs,
        ledger: e.ledger,
      }),
    ]);
    assert.equal(nwacReqs(rA).length + nwacReqs(rB).length, 1, `${rA.all}\n---\n${rB.all}`);
    assert.equal(readLedger(e)["nwac:5"]?.length, 1, JSON.stringify(readLedger(e)));
    assert.equal(existsSync(lockPath(e)), false, "no lock left");
  });
});

describe("A21.2 (review 2): defaultLedgerPath", () => {
  const KEYS = ["XDG_STATE_HOME", "HOME", "USERPROFILE"] as const;
  async function withEnv(
    env: Partial<Record<(typeof KEYS)[number], string>>,
    f: (m: LedgerModule) => void,
  ): Promise<void> {
    const m = await ledgerModule();
    const saved = KEYS.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of KEYS) Reflect.deleteProperty(process.env, k);
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      f(m);
    } finally {
      for (const [k, v] of saved)
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
    }
  }
  const HOME_LEDGER = join("/home/tester", ".local", "state", "pow-pricing", "nwac-requests.json");
  it("an absolute XDG_STATE_HOME is used", async () => {
    await withEnv({ XDG_STATE_HOME: "/srv/state", HOME: "/home/tester" }, (m) => {
      assert.equal(m.defaultLedgerPath(), join("/srv/state", "pow-pricing", "nwac-requests.json"));
    });
  });
  it("a relative XDG_STATE_HOME (rel) is ignored: HOME is used", async () => {
    await withEnv({ XDG_STATE_HOME: "rel", HOME: "/home/tester" }, (m) => {
      assert.equal(m.defaultLedgerPath(), HOME_LEDGER);
    });
  });
  it('an empty XDG_STATE_HOME ("") is ignored: HOME is used', async () => {
    await withEnv({ XDG_STATE_HOME: "", HOME: "/home/tester" }, (m) => {
      assert.equal(m.defaultLedgerPath(), HOME_LEDGER);
    });
  });
  it("no usable XDG_STATE_HOME and no HOME / USERPROFILE: refused", async () => {
    for (const env of [{}, { XDG_STATE_HOME: "rel" }, { XDG_STATE_HOME: "" }])
      await withEnv(env, (m) => {
        assert.throws(() => m.defaultLedgerPath(), /state directory|ledger/, JSON.stringify(env));
      });
  });
});
