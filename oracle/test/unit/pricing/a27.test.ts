// docs/pricing.md §11.14 A27 tests: every depth network the oracle reads (slf-imis, suedtirol-meteo, eccc-swob) in
// the opening-odds tool, through one network table and the generic round check. Written from the spec before the
// implementation. NO request ever reaches measurement-api.slf.ch, geoservices.buergernetz.bz.it or dd.weather.gc.ca:
// every station body is served by the fake fetch of test/helpers/pricing.ts from the oracle's saved bodies
// (test/fixtures/depth/slf-imis, suedtirol-meteo, swob-cwis) or real-shaped copies of them (helpers/swob.ts swobXml),
// and the global fetch is the offline stub (every call throws and is counted).
//
// ASSUMED API (the developer implements exactly this; everything else is reached through runCli and
// checkPricingForCreate, as in the earlier pricing tests):
//   oracle/src/sources.ts                     export const DEPTH_ONLY_NETWORKS: readonly Network[]  (only `export` added)
//   oracle/tools/opening-odds/networks.ts     (new)
//     export interface NetworkPlan {
//       host: string;                          // the station host, as the oracle pins it (docs/oracle.md §20.4)
//       keyRe: RegExp;                         // the <station_id> part of the station key `<network>:<station_id>`
//       units: readonly ("in" | "cm")[];       // the entry units `price` accepts for this network
//       check: "snotel" | "jma" | "nwac" | "round";   // A16/A21 code path, or the A27 generic round check
//     }
//     export const NETWORK_PLANS: Readonly<Record<string, NetworkPlan>>;
//     export function planGaps(depthNetworks: readonly string[]): string[];
//       one message per name of `depthNetworks` that has no plan, in list order, exactly:
//       `pricing has no plan for depth network <n>: add it to oracle/tools/opening-odds/networks.ts (docs/pricing.md A27)`
//   oracle/tools/opening-odds/schema.ts       STATION_KEY_RE (exists) gains the three key forms of A27.2.
//
// Fixtures:
//   sources: built here from the oracle's own test entries, run through the oracle loader by writeSourcesText:
//     70 slf-imis WFJ2 Weissfluhjoch (helpers/slf-imis.ts slfEntry; Europe/Zurich, 08:00 = 07:00Z, max_hs 5000),
//     75 suedtirol-meteo 61690SF Piz La Ila (helpers/suedtirol.ts suedtirolEntry, id 75; Europe/Rome, 08:00 = 07:00Z),
//     46 eccc-swob CWIS (test/fixtures/admin/depth-sources-swob.yaml; America/Toronto, 08:00 = 13:00Z),
//     47 the same CWIS station with day 00:00 America/Regina (= 06:00Z, no DST), so that the newest round of a run
//        at 2026-12-02 10:23Z is served by the six REAL hourly files 04..09Z of test/fixtures/depth/swob-cwis.
//   test/fixtures/pricing/a27-legacy/<pricing name>.json.body: three pricing files (SNOTEL 410, JMA 411, NWAC 412)
//     written by the tool as it was before A27 (A25 state), from the scenarios of LEGACY below and legacyHistory()
//     (see the README there). A27 item 1: their files and bodies must re-derive exactly as before.
//
// ASSUMPTIONS (where A27 leaves a detail open):
//   1. Order: the station requests come after the five forecasts (§11.6). The rounds are walked newest morning first
//      (the SWOB 404 rule "stops the walk as JMA's first 404 does"); within a round the URLs are requested in the
//      order the oracle's builder returns them; a URL already fetched in this run is not requested again.
//   2. Spacing: consecutive station requests are >= 1000 ms apart, waited through the injected ToolIo.sleep (as JMA
//      today), so the fake network's virtual clock shows the gap and no test waits in real time.
//   3. station_check.anchors holds only the checked mornings (at most 3), newest first, each `{local, at, mm,
//      n_valid, why}` as today; held_back_to is null, except after a SWOB 404 stop: the local date of the morning
//      whose round answered 404 (A27 review amendment 2).
//   4. (Now written into A27.2.) Fewer than 3 mornings held (the SWOB stop): code `no_data`, text starting
//      `the station site holds only <k> mornings` (as JMA today). A checked morning without depth is `station_gap`.
//   5. A failed request (fetch throws) is not listed in `responses`; every HTTP response (200, 404, 500) is listed
//      with its status and kept under raw/ (§11.4.7 "every response is still hashed and listed").
//   6. A 404 on the NEWEST round of a SWOB run on a file other than its last is not specified (not tested). A 404
//      on the LAST file of any SWOB round with the others 200 is left out (review amendment 1, as the oracle engine
//      does for every round). A 404 at SLF or South Tyrol is an ordinary failed request (A27.3 "SWOB only").
//  10. A27 review amendments (end of the file): the round URL host assert and the SLF period check are tested on
//      station.ts `roundCheck(get, sleep, c: RoundInput)` directly (exported by the implementation); a refusal is an
//      args.ts `Refused`. The spec does not fix the SLF period refusal text: only that it names
//      `period_in_days=3` is asserted.
//   7. Re-derivation failures: attach exits 2 with a `refused:` line and leaves the record untouched; create-check
//      returns ok: false; learn skips the market (`skipped market <id>: ...`) and learns nothing from it.
//   9. slf-imis (A27.3 as amended): the request is the entry endpoint with its final `period_in_days=3` replaced by
//      `period_in_days=7`. The oracle loader already pins an slf-imis endpoint to exactly `...period_in_days=3`, so an
//      entry ending otherwise is refused at load time (exit 2, a `refused:` line naming period_in_days, no request);
//      the tool's own refusal text is not specified and not tested. The real saved body is a 3-day body; its rows
//      are a subset of what the 7-day request returns, so it is served as is where the run time is 10:00Z or later.
//   8. The oracle loader itself refuses a slf-imis, suedtirol-meteo or eccc-swob entry whose allowed_hosts lacks
//      the pinned host (the endpoint is pinned and must be in allowed_hosts), so "host not in allowed_hosts
//      refused" is asserted as exit 2 with a `refused:` line naming allowed_hosts, before any request.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { anchorValue as settleAnchor, type DepthReading } from "../../../src/depth.ts";
import { slfImisDepth, suedtirolDepth, swobDepth } from "../../../src/depth-readers.ts";
import {
  suedtirolRoundUrl,
  suedtirolUrl,
  swobHourId,
  swobRoundUrls,
} from "../../../src/depth-snapshots.ts";
import {
  DEPTH_ONLY_NETWORKS,
  slfImisEndpointFor,
  suedtirolEndpointFor,
} from "../../../src/sources.ts";
import { checkPricingForCreate } from "../../../tools/opening-odds/create-check.ts";
import { Refused } from "../../../tools/opening-odds/args.ts";
import { NETWORK_PLANS, planGaps } from "../../../tools/opening-odds/networks.ts";
import { roundCheck, type RoundInput } from "../../../tools/opening-odds/station.ts";
import { STATION_KEY_RE } from "../../../tools/opening-odds/schema.ts";
import { FIXTURES } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { REAL_WFJ2_TEXT, fixtureText as slfFixture, slfEntry } from "../../helpers/slf-imis.ts";
import {
  DERIVED,
  FILE_61690SF,
  REAL_FETCHED_AT,
  bodyForUrl,
  fixtureText as stFixture,
  instantOf,
  mmOf,
  parseUrl,
  rowsOf,
  suedtirolEntry,
} from "../../helpers/suedtirol.ts";
import { hourOfUrl, realSwob, swobXml } from "../../helpers/swob.ts";
import { bodyForUrl as tawesBodyFor, parseTawesUrl, tawesEntry } from "../../helpers/tawes.ts";
import { TIROL_HOST, gzFixture, lwdEntry } from "../../helpers/lwd-smet.ts";
import {
  FILE_MP as ARPAV_FILE,
  HOST as ARPAV_HOST,
  arpavEntry,
  endpointOf as arpavEndpoint,
  fixtureText as arpavFixture,
} from "../../helpers/arpav.ts";
import {
  CHAIN_FLAGS,
  CHAIN_RULES,
  FakeChain,
  chainFields,
  chainRecord,
  putMarket,
  runWithChain,
} from "../../helpers/pricing-chain.ts";
import {
  H,
  NWAC_SRC,
  PRICING_FIXTURES,
  S1,
  STEVENS_PASS,
  TOOL_DIR,
  WELLS_CREEK,
  alyeska,
  assertRefused,
  decToMm,
  defaultDet,
  detBody,
  snotelCsv,
  detSeries,
  fakeNet,
  filesUnder,
  history,
  jsonText,
  localText,
  makeEnv,
  marketRecord,
  priceArgv,
  pricingName,
  r2,
  realFit,
  refAnchor,
  refFactor,
  refFit,
  reqName,
  row,
  runCli,
  runPrice,
  serve,
  sha256hex,
  sounkyo,
  wsMs,
  weMs,
  writeSourcesText,
  type Anchor,
  type DetModel,
  type DetSeries,
  type Env,
  type Factors,
  type History,
  type HistoryRow,
  type PricingFile,
  type Reading,
  type Net,
  type RunResult,
  type Scenario,
  type Src,
} from "../../helpers/pricing.ts";

type Obj = Record<string, unknown>;
/** No real request from this file: global fetch throws and is counted. */
const globalFetchCalls = installOfflineFetch();

const MIN = 60_000;

// ================================================================ sources

const SLF_HOST = "measurement-api.slf.ch";
const ST_HOST = "geoservices.buergernetz.bz.it";
const SWOB_HOST = "dd.weather.gc.ca";
const TW_HOST = "dataset.api.hub.geosphere.at";
const STATION_HOSTS: readonly string[] = [
  SLF_HOST,
  ST_HOST,
  SWOB_HOST,
  TW_HOST,
  TIROL_HOST,
  ARPAV_HOST,
];
const NEW_NETWORKS = ["slf-imis", "suedtirol-meteo", "eccc-swob", "geosphere-tawes"] as const;
const A27_MESSAGE = (n: string): string =>
  `pricing has no plan for depth network ${n}: add it to oracle/tools/opening-odds/networks.ts (docs/pricing.md A27)`;

/** The oracle's admin fixture SWOB entry 46 (CWIS, America/Toronto, days end 08:00). */
function swobEntry(): Obj {
  const doc = parseYaml(
    readFileSync(join(FIXTURES, "admin", "depth-sources-swob.yaml"), "utf8"),
  ) as { sources: Obj[] };
  const e = doc.sources.find((x) => x["id"] === 46);
  if (e === undefined) throw new Error("fixture: no SWOB entry 46");
  return structuredClone(e);
}
/** 47: the CWIS station with days ending 00:00 America/Regina (06:00Z all year). */
function swobReginaEntry(): Obj {
  const e = swobEntry();
  e["id"] = 47;
  e["key"] = "swob-example-cwis-regina";
  e["tz"] = "America/Regina";
  e["day"] = { tz: "America/Regina", ends_at: "00:00", label: "end" };
  return e;
}
const stEntry = (): Obj => suedtirolEntry({ id: 75, scode: "61690SF" });
const twEntry = (): Obj => tawesEntry({ id: 76 });
/** 77: LWD Tirol SAUL2 (docs/oracle.md §20.23; recorded consent), gzip weekly file; covered in the "every network" test. */
const lwdE = (): Obj => lwdEntry("tirol", { id: 77 });
/** 78: ARPAV Monte Piana (docs/oracle.md §20.25; recorded consent), one table body; priced end to end below. */
const arpE = (): Obj => arpavEntry({ id: 78 });
const entries = (): Obj[] => [
  slfEntry(),
  stEntry(),
  swobEntry(),
  swobReginaEntry(),
  twEntry(),
  lwdE(),
  arpE(),
];

/** The reference view of an entry (the helpers' Src; its `network` union predates A27). */
function srcOf(e: Obj): Src {
  const st = e["station"] as Obj;
  return {
    id: e["id"] as number,
    name: st["name"] as string,
    network: st["network"] as Src["network"],
    stationId: st["station_id"] as string,
    lat: st["lat"] as number,
    lon: st["lon"] as number,
    elev: st["elevation_m"] as number,
    tz: e["tz"] as string,
    units: e["units"] as "cm",
    maxHs: e["max_hs_mm"] as number,
  };
}
const SLF = srcOf(slfEntry());
const LWD = srcOf(lwdE());
const ARP = srcOf(arpE());
const ST = srcOf(stEntry());
const SWOB = srcOf(swobEntry());
const SWOB_R = srcOf(swobReginaEntry());
const TW = srcOf(twEntry());
const keyOf = (s: Src): string => `${s.network}:${s.stationId}`;
/** A27.3 (amended): the entry endpoint with its final period_in_days=3 replaced by period_in_days=7. */
const SLF_URL = (slfEntry()["endpoint"] as string).replace(/period_in_days=3$/, "period_in_days=7");

/**
 * A 7-day IMIS body built from the real 3-day WFJ2 body (2026-12-01T12:00Z .. 2026-12-04T11:30Z, 144 rows): the
 * real rows shifted back by 72 h and the first 48 real rows shifted back by 96 h are put in front, so the body
 * runs 2026-11-27T12:00Z .. 2026-12-04T11:30Z every 30 min (336 rows, ascending, the real row text with only
 * `measure_date` changed). Not a real response: a real 7-day response was not saved.
 */
function slf7Day(): string {
  const real = REAL_WFJ2_TEXT.trim();
  assert.ok(real.startsWith("[{") && real.endsWith("}]"), "fixture: a compact JSON array");
  const rows = real.slice(1, -1).split(/(?<=\}),(?=\{)/);
  assert.equal(rows.length, 144, "fixture: 144 rows");
  const shift = (row: string, h: number): string =>
    row.replace(/"measure_date":"([^"]+)"/, (_m, d: string) => {
      const t = new Date(Date.parse(d) - h * H).toISOString().slice(0, 19);
      return `"measure_date":"${t}Z"`;
    });
  const out = [
    ...rows.slice(0, 48).map((r) => shift(r, 96)),
    ...rows.map((r) => shift(r, 72)),
    ...rows,
  ];
  return `[${out.join(",")}]`;
}
const ST_ENDPOINT = stEntry()["endpoint"] as string;
const SWOB_ENDPOINT = swobEntry()["endpoint"] as string;

/** A temp env (records, the real table) whose sources are the four A27 entries, optionally edited. */
function envA27(edit?: (es: Obj[]) => void): Env {
  const e = makeEnv();
  const es = entries();
  edit?.(es);
  const p = writeSourcesText(dirname(e.sources), stringifyYaml({ version: 1, sources: es }));
  assert.equal(p, e.sources, "helper: the sources path of the env");
  return e;
}

// ================================================================ scenarios

/** The default deterministic snowfall x 1.5 (exact binary fractions), T as default (mild): F 225 mm. */
function det15(): Record<DetModel, DetSeries> {
  const out = {} as Record<DetModel, DetSeries>;
  for (const [m, s] of Object.entries(defaultDet()) as [DetModel, DetSeries][])
    out[m] = detSeries(1.5 * (s.snow(0) ?? 0), 1, s.temp(0) ?? 0);
  return out;
}
type Answer = (u: URL) => Response | Error;
interface ScOpts {
  nowMs: number;
  wsLocal: string;
  weLocal: string;
  station: Answer;
}
/** A 2-day window at an A27 source; station requests go to `station`, forecasts to the helpers' bodies. */
function scenario(src: Src, o: ScOpts): Scenario {
  return alyeska({
    source: src,
    wsLocal: o.wsLocal,
    weLocal: o.weLocal,
    nowMs: o.nowMs,
    det: det15(),
    respond: (_name, u) => (STATION_HOSTS.includes(u.hostname) ? o.station(u) : undefined),
  });
}
const json = (text: string, status = 200): Response =>
  new Response(text, { status, headers: { "content-type": "application/json" } });
const xml = (text: string): Response =>
  new Response(text, { status: 200, headers: { "content-type": "application/xml" } });
const unexpected = (u: URL): Error => new Error(`test: unexpected station request ${u.href}`);

// ---- slf-imis: the real WFJ2 body, saved about 11:45Z on 2026-12-04
const N_SLF = Date.UTC(2026, 11, 4, 11, 45);
const A_SLF = [Date.UTC(2026, 11, 4, 7), Date.UTC(2026, 11, 3, 7), Date.UTC(2026, 11, 2, 7)];
const slfAnswer =
  (text = REAL_WFJ2_TEXT): Answer =>
  (u) =>
    u.href === SLF_URL ? json(text) : unexpected(u);
const slfSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(SLF, {
    nowMs: N_SLF,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: slfAnswer(),
    ...o,
  });

// ---- suedtirol-meteo: the real 61690SF body (fetched 2026-12-04 ~11:40Z), each round served its window of rows
const N_ST = REAL_FETCHED_AT;
const A_ST = A_SLF;
const stBody = (url: string): string => bodyForUrl(url, N_ST, FILE_61690SF);
const stAnswer: Answer = (u) => (parseUrl(u.href) === null ? unexpected(u) : json(stBody(u.href)));
const stSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(ST, {
    nowMs: N_ST,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: stAnswer,
    ...o,
  });

// ---- geosphere-tawes 8989044: the real Hahnenkamm body (to 2026-12-04T11:00Z), each round served its window of rows
const N_TW = Date.UTC(2026, 11, 4, 11, 45);
const twAnswer: Answer = (u) =>
  parseTawesUrl(u.href) === null
    ? unexpected(u)
    : new Response(tawesBodyFor(u.href, Date.UTC(2026, 11, 4, 11)), {
        status: 200,
        headers: { "content-type": "text/csv" },
      });
const twSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(TW, {
    nowMs: N_TW,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: twAnswer,
    ...o,
  });

// ---- lwd-smet 76: the real SAUL2 weekly gzip file (saved 2026-12-04 19:29Z); one URL serves all three anchors
const N_LWD = Date.UTC(2026, 11, 5, 4, 0);
const lwdAnswer: Answer = (u) =>
  u.href === (lwdE()["endpoint"] as string)
    ? new Response(gzFixture("SAUL2"), {
        status: 200,
        headers: { "content-type": "application/x-gzip" },
      })
    : unexpected(u);
const lwdSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(LWD, {
    nowMs: N_LWD,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: lwdAnswer,
    ...o,
  });

// ---- arpav 78: the real Monte Piana table (saved 2026-12-04 19:28Z); one URL serves all three anchors
const N_ARP = Date.UTC(2026, 11, 4, 19, 30);
const arpAnswer: Answer = (u) =>
  u.href === arpavEndpoint((arpE()["station"] as Obj)["station_id"] as string)
    ? new Response(arpavFixture(ARPAV_FILE), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    : unexpected(u);
const arpSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(ARP, {
    nowMs: N_ARP,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: arpAnswer,
    ...o,
  });

// ---- eccc-swob 46: real-shaped hourly files (swobXml re-stamps the real 08:00Z file), depth varying by hour
const N_SWOB = Date.UTC(2026, 11, 4, 18, 30);
const A_SWOB = [Date.UTC(2026, 11, 4, 13), Date.UTC(2026, 11, 3, 13), Date.UTC(2026, 11, 2, 13)];
/** The served depth token (cm, one decimal) of the hourly file of hour `t`. */
const swobCm = (t: number): string =>
  `${String(30 + (Math.floor(t / H) % 5))}.${String(Math.floor(t / H) % 10)}`;
const swobBody = (t: number): string => swobXml(t, { value: swobCm(t) });
const swobAnswer: Answer = (u) => {
  const t = hourOfUrl(u.href);
  return t === null ? unexpected(u) : xml(swobBody(t));
};
const swobSc = (o: Partial<ScOpts> = {}): Scenario =>
  scenario(SWOB, {
    nowMs: N_SWOB,
    wsLocal: "2026-12-06 08:00",
    weLocal: "2026-12-08 08:00",
    station: swobAnswer,
    ...o,
  });

// ---- eccc-swob 47: the real CWIS files of 2026-12-02 03..10Z (fetched ~10:23Z), older rounds real-shaped
const N_SWR = Date.UTC(2026, 11, 2, 10, 23);
const A_SWR = [Date.UTC(2026, 11, 2, 6), Date.UTC(2026, 11, 1, 6), Date.UTC(2026, 10, 30, 6)];
const REAL_FROM = Date.UTC(2026, 11, 2, 3);
const REAL_TO = Date.UTC(2026, 11, 2, 10);
/** The depth (cm) of the files of 47's run: 15 in the real files, 14 on 2026-12-01, 13 on 2026-11-30. */
const swobRealCm = (t: number): string =>
  t >= REAL_FROM && t <= REAL_TO ? "15" : t >= Date.UTC(2026, 11, 1) ? "14" : "13";
const swobRealBody = (t: number): string =>
  t >= REAL_FROM && t <= REAL_TO
    ? realSwob(new Date(t).getUTCHours())
    : swobXml(t, { value: swobRealCm(t) });
const swobRealAnswer: Answer = (u) => {
  const t = hourOfUrl(u.href);
  return t === null ? unexpected(u) : xml(swobRealBody(t));
};
const swobRealSc = (): Scenario =>
  scenario(SWOB_R, {
    nowMs: N_SWR,
    wsLocal: "2026-12-04 00:00",
    weLocal: "2026-12-06 00:00",
    station: swobRealAnswer,
  });

// ================================================================ runs

interface Run extends RunResult {
  /** the station requests, in order */
  st: Net["reqs"];
  /** the most requests in flight at once */
  maxInflight: number;
}
const NONE = ["--region", "none"];
/** price with a recording fake network; every run is checked against the 24-request cap (A27.3). */
async function price(e: Env, sc: Scenario, extra: string[] = NONE): Promise<Run> {
  const net = fakeNet(sc);
  const inner = net.fetch;
  let inflight = 0;
  let maxInflight = 0;
  net.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    try {
      return await inner(input, init);
    } finally {
      inflight--;
    }
  };
  const r = await runCli(priceArgv(e, sc, extra), { net, nowMs: sc.nowMs, ledger: e.ledger });
  const st = r.net.reqs.filter((q) => STATION_HOSTS.includes(new URL(q.url).hostname));
  assert.ok(st.length <= 24, `at most 24 station requests per run (A27.3), got ${st.length}`);
  return { ...r, st, maxInflight };
}

interface Priced {
  e: Env;
  sc: Scenario;
  name: string;
  path: string;
  text: string;
  json: PricingFile;
}
/** The pricing file of the run of `sc` (its name is built from the window and the run clock). */
function pricingOf(e: Env, sc: Scenario): Priced {
  const name = pricingName(sc.source.id, wsMs(sc), weMs(sc), Math.floor(sc.nowMs / 1000) * 1000);
  const path = join(e.records, "pricing", name);
  if (!existsSync(path)) {
    const there = existsSync(join(e.records, "pricing"))
      ? readdirSync(join(e.records, "pricing")).join(", ")
      : "(no pricing directory)";
    assert.fail(`no pricing file ${name}; records/pricing holds: ${there}`);
  }
  const text = readFileSync(path, "utf8");
  return { e, sc, name, path, text, json: JSON.parse(text) as PricingFile };
}
/** price and require OPEN (exit 0). */
async function priced(sc: Scenario, e: Env = envA27(), extra: string[] = NONE): Promise<Priced> {
  const r = await price(e, sc, extra);
  assert.equal(r.code, 0, `price exit ${r.code} (want 0, OPEN)\n${r.all}`);
  return pricingOf(e, sc);
}
const stationResponses = (p: PricingFile) =>
  p.responses.filter((x) => STATION_HOSTS.includes(new URL(x.url).hostname));
const leadOf = (sc: Scenario): number => r2((wsMs(sc) / 1000 - Math.floor(sc.nowMs / 1000)) / 3600);

/** Consecutive station requests are >= 1 s apart on the virtual clock, waited through the injected sleep. */
function assertSpaced(r: Run): void {
  for (let i = 1; i < r.st.length; i++)
    assert.ok(
      r.st[i]!.t - r.st[i - 1]!.t >= 1000,
      `station requests ${i - 1} and ${i} are ${(r.st[i]!.t - r.st[i - 1]!.t).toFixed(0)} ms apart`,
    );
  const slept = r.net.slept.reduce((a, b) => a + b, 0);
  assert.ok(slept >= 1000 * Math.max(0, r.st.length - 1), `slept ${slept} ms in total`);
  assert.equal(r.maxInflight, 1, "requests run one at a time");
}

// ================================================================ the reference (anchors)

function anchorRow(
  src: Src,
  a: number,
  v: { mm: number; n: number } | { why: string; n: number },
): Anchor {
  const local = localText(a, src.tz);
  const at = String(a / 1000);
  return "mm" in v
    ? { local, at, mm: v.mm, n_valid: v.n, why: null }
    : { local, at, mm: null, n_valid: v.n, why: v.why };
}
/** Independent: the §20.3 anchor of `a` over `rs` (refAnchor of the helpers). */
function refRow(src: Src, a: number, rs: readonly Reading[]): Anchor {
  const v = refAnchor(rs, a, src.maxHs);
  return anchorRow(src, a, "mm" in v ? { mm: v.mm, n: v.n_valid } : { why: v.why, n: v.n_valid });
}
/** The settlement code itself: oracle/src/depth.ts anchorValue over the oracle reader's readings. */
function settleRow(src: Src, a: number, rs: readonly DepthReading[]): Anchor {
  const v = settleAnchor(rs, a, src.maxHs);
  return anchorRow(
    src,
    a,
    "mm" in v ? { mm: v.mm, n: v.used.length } : { why: v.none, n: v.used.length },
  );
}
const noData = (src: Src, a: number): Anchor => ({
  local: localText(a, src.tz),
  at: String(a / 1000),
  mm: null,
  n_valid: 0,
  why: "no_data",
});

/** SLF rows read from the raw text by hand: measure_date and the HS token (cm, 3 decimals) -> floor(cm x 10). */
function slfReadings(text: string): Reading[] {
  const out: Reading[] = [];
  for (const m of text.matchAll(/"measure_date":"([^"]+)","HS":(null|-?[0-9.]+)/g))
    out.push({ at: Date.parse(m[1]!), mm: m[2] === "null" ? null : decToMm(m[2]!, "cm") });
  return out;
}
/** South Tyrol rows read by hand: DATE (CET/CEST) and VALUE (cm, one decimal) -> floor(cm x 10). */
const stReadings = (text: string): Reading[] =>
  rowsOf(text).map((r) => ({
    at: instantOf(r.date),
    mm: r.value === "null" ? null : mmOf(r.value),
  }));
/** SWOB: one reading per hourly file at its hour, from the served token. */
const swobReadings = (urls: readonly string[], cmAt: (t: number) => string): Reading[] =>
  urls.map((u) => {
    const t = hourOfUrl(u)!;
    return { at: t, mm: decToMm(cmAt(t), "cm") };
  });

const slot = (a: number): number => a + 180 * MIN;
const stUrl = (a: number): string => suedtirolRoundUrl(ST_ENDPOINT, slot(a))!;
const swobUrls = (a: number, endpoint = SWOB_ENDPOINT): string[] =>
  swobRoundUrls(endpoint, slot(a))!;

/** The expected station_check of a run that checked `rows` (A27.3: the newest 3; held_back_to null unless a SWOB stop). */
function check(src: Src, rows: Anchor[], heldBackTo: string | null): PricingFile["station_check"] {
  return {
    anchors: rows,
    held_back_to: heldBackTo,
    latest_mm: rows.find((x) => x.mm !== null)?.mm ?? null,
    max_hs_mm: src.maxHs,
  };
}

// ================================================================ attach, create-check, learn

/** Writes market record `id` for a priced file (threshold = its fair line); returns the record path. */
function writeRecord(g: Priced, id = 7, chain = false): { path: string; record: Obj } {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const path = join(g.e.records, "markets", `${String(id)}.json`);
  const runAt = Date.parse(g.json.run_at);
  const base = marketRecord({
    id,
    sourceId: g.sc.source.id,
    wsLocal: g.sc.wsLocal,
    weLocal: g.sc.weLocal,
    ws: wsMs(g.sc),
    we: weMs(g.sc),
    thresholdMm: g.json.fair.line_mm,
    openingBps: 5000,
    writtenAt: new Date(runAt + 10 * MIN).toISOString(),
    ...(chain ? { rulesHash: CHAIN_RULES } : {}),
  });
  const record = chain ? chainRecord(base) : base;
  writeFileSync(path, jsonText(record));
  return { path, record };
}
/** attach with a recording fake network: it must make no request. */
async function attach(g: Priced, id = 7): Promise<RunResult> {
  const r = await runCli(
    [
      "attach",
      "--market",
      String(id),
      "--pricing",
      g.path,
      "--records",
      g.e.records,
      "--table",
      g.e.table,
      "--sources",
      g.e.sources,
    ],
    { net: fakeNet(g.sc), nowMs: Date.parse(g.json.run_at) + 30 * MIN },
  );
  assert.equal(
    r.net.reqs.length,
    0,
    `attach made a request: ${r.net.reqs.map((q) => q.url).join(" ")}`,
  );
  return r;
}
type CheckResult = Awaited<ReturnType<typeof checkPricingForCreate>>;
/** create-check at the file's fair line and 50/50, one hour after the run; counts global fetch calls. */
async function createCheck(g: Priced): Promise<{ res: CheckResult; fetched: number }> {
  const before = globalFetchCalls();
  const res = await checkPricingForCreate(
    {
      pricingPath: g.path,
      recordsDir: g.e.records,
      sourcesPath: g.e.sources,
      tablePaths: [g.e.table],
    },
    {
      sourceId: g.sc.source.id,
      windowStart: wsMs(g.sc) / 1000,
      windowEnd: weMs(g.sc) / 1000,
      thresholdMm: g.json.fair.line_mm,
      openingPBps: 5000,
      nowMs: Date.parse(g.json.run_at) + H,
    },
  );
  return { res, fetched: globalFetchCalls() - before };
}
/** A refused attach: exit 2, a `refused:` line, the record untouched. */
async function assertAttachRefuses(g: Priced, what: string): Promise<void> {
  const rec = writeRecord(g);
  const before = readFileSync(rec.path, "utf8");
  const r = await attach(g);
  assert.equal(r.code, 2, `${what}: attach exit ${r.code}, want 2\n${r.all}`);
  assert.ok(
    r.all.split("\n").some((l) => l.startsWith("refused:")),
    `${what}: no refused line\n${r.all}`,
  );
  assert.equal(readFileSync(rec.path, "utf8"), before, `${what}: record untouched`);
}
async function assertCheckRefuses(g: Priced, what: string): Promise<void> {
  const { res, fetched } = await createCheck(g);
  assert.equal(fetched, 0, "create-check made no request");
  assert.equal(res.ok, false, `${what}: create-check passed an edited file`);
}
/**
 * Replaces the station bodies whose URL matches with `edit(text)`: each new body is stored under its own sha256
 * and the file's `responses` entry follows (bytes, sha256), so only the re-derivation can notice.
 */
function editStationBodies(
  g: Priced,
  match: (url: string) => boolean,
  edit: (text: string) => string,
): void {
  const j = JSON.parse(g.text) as PricingFile;
  let n = 0;
  for (const r of j.responses) {
    if (!STATION_HOSTS.includes(new URL(r.url).hostname) || !match(r.url)) continue;
    const old = readFileSync(join(g.e.records, "pricing", "raw", r.sha256), "utf8");
    const next = Buffer.from(edit(old), "utf8");
    assert.notEqual(next.toString("utf8"), old, "helper: the edit changes the body");
    const sha = sha256hex(next);
    writeFileSync(join(g.e.records, "pricing", "raw", sha), next);
    r.sha256 = sha;
    r.bytes = next.length;
    n++;
  }
  assert.ok(n > 0, "helper: a station body was edited");
  g.text = jsonText(j);
  g.json = j;
  writeFileSync(g.path, g.text);
}
/** Overwrites one stored station body in place (it no longer hashes to its name). */
function corruptStationBody(g: Priced): void {
  const r = stationResponses(g.json)[0]!;
  const p = join(g.e.records, "pricing", "raw", r.sha256);
  writeFileSync(p, Buffer.concat([readFileSync(p), Buffer.from(" ")]));
}
/** Changes the URL of the first station response in the file (canonical rewrite). */
function editStationUrl(g: Priced, edit: (url: string) => string): void {
  const j = JSON.parse(g.text) as PricingFile;
  const r = j.responses.find((x) => STATION_HOSTS.includes(new URL(x.url).hostname))!;
  const next = edit(r.url);
  assert.notEqual(next, r.url, "helper: the edit changes the URL");
  r.url = next;
  g.text = jsonText(j);
  g.json = j;
  writeFileSync(g.path, g.text);
}
/** Every reading of a body + 10 cm (anchors and latest_mm change by 100 mm). */
const SHIFT: Record<(typeof NEW_NETWORKS)[number], (t: string) => string> = {
  "slf-imis": (t) =>
    t.replace(/"HS":(\d+)\./g, (_m, n: string) => `"HS":${String(Number(n) + 10)}.`),
  "suedtirol-meteo": (t) =>
    t.replace(/"VALUE":(\d+)\./g, (_m, n: string) => `"VALUE":${String(Number(n) + 10)}.`),
  "geosphere-tawes": (t) =>
    t.replace(/,8989044,(\d+)\./g, (_m, n: string) => `,8989044,${String(Number(n) + 10)}.`),
  "eccc-swob": (t) =>
    t.replace(
      /(name="avg_snw_dpth_pst5mts" uom="cm" value=")(\d+)/,
      (_m, p: string, n: string) => `${p}${String(Number(n) + 10)}`,
    ),
};

const LEARN_NOW = Date.UTC(2026, 11, 20, 12);
/** attach market `id` (on chain, settled NO at 120 mm) for a priced file. */
async function onChain(g: Priced, chain: FakeChain, id: number): Promise<string> {
  const { path, record } = writeRecord(g, id, true);
  const r = await attach(g, id);
  assert.equal(r.code, 0, `helper: attach ${String(id)}\n${r.all}`);
  await putMarket(
    chain,
    record["market"] as string,
    chainFields(
      { id, ws: wsMs(g.sc), we: weMs(g.sc) },
      { sourceId: g.sc.source.id, thresholdMm: g.json.fair.line_mm },
    ),
  );
  return path;
}
async function learn(e: Env, chain: FakeChain): Promise<{ r: RunResult; rows: HistoryRow[] }> {
  const out = join(e.dir, "out");
  mkdirSync(out, { recursive: true });
  const r = await runWithChain(
    [
      "learn",
      "--records",
      e.records,
      "--history",
      e.history,
      "--table",
      e.table,
      "--sources",
      e.sources,
      "--out-dir",
      out,
      ...CHAIN_FLAGS,
    ],
    chain,
    LEARN_NOW,
  );
  const hp = join(out, "history.json");
  const rows = existsSync(hp)
    ? (JSON.parse(readFileSync(hp, "utf8")) as History).rows.filter((x) =>
        x.origin.startsWith("market:"),
      )
    : [];
  return { r, rows };
}

// ================================================================ A27.6 completeness

describe("A27.6: completeness - NETWORK_PLANS covers exactly the oracle's depth networks", () => {
  it("the keys of NETWORK_PLANS equal oracle/src/sources.ts DEPTH_ONLY_NETWORKS (planGaps finds nothing)", () => {
    const gaps = planGaps(DEPTH_ONLY_NETWORKS);
    assert.deepEqual(gaps, [], gaps.join("\n"));
    assert.deepEqual(
      Object.keys(NETWORK_PLANS).sort(),
      [...DEPTH_ONLY_NETWORKS].sort(),
      "a plan for a network the oracle does not read",
    );
  });
  it("today's oracle list holds the fourteen depth networks (A27 adds the new ones; geosphere-tawes in A27.8, lwd-smet in §20.23, lwd-bayern in §20.24, arpav in §20.25, bc-asws and swob-bc-tran in §20.26/§20.27, avalanche-canada in §20.30, meteofrance-obs in §20.22)", () => {
    assert.deepEqual([...DEPTH_ONLY_NETWORKS].sort(), [
      "arpav",
      "avalanche-canada",
      "bc-asws",
      "eccc-swob",
      "geosphere-tawes",
      "jma-amedas",
      "lwd-bayern",
      "lwd-smet",
      "meteofrance-obs",
      "nrcs-snotel",
      "nwac",
      "slf-imis",
      "suedtirol-meteo",
      "swob-bc-tran",
    ]);
  });
  it("a new oracle depth network without a plan fails with the exact A27 message", () => {
    assert.deepEqual(planGaps([...DEPTH_ONLY_NETWORKS, "alps-depth"]), [A27_MESSAGE("alps-depth")]);
    assert.equal(
      A27_MESSAGE("alps-depth"),
      "pricing has no plan for depth network alps-depth: add it to oracle/tools/opening-odds/networks.ts (docs/pricing.md A27)",
    );
  });
  it("two missing networks: one message each, in list order", () => {
    assert.deepEqual(planGaps(["zz-depth", ...DEPTH_ONLY_NETWORKS, "aa-depth"]), [
      A27_MESSAGE("zz-depth"),
      A27_MESSAGE("aa-depth"),
    ]);
  });
  it("planGaps uses own keys only (no prototype names)", () => {
    assert.deepEqual(planGaps(["constructor", "__proto__", "toString"]), [
      A27_MESSAGE("constructor"),
      A27_MESSAGE("__proto__"),
      A27_MESSAGE("toString"),
    ]);
  });
});

// ================================================================ A27.1 / A27.2 table, keys, hosts

describe("A27.1/A27.2: one plan per network - host, key pattern, units, check", () => {
  it("hosts: the three new networks as the oracle pins them; SNOTEL, JMA, NWAC unchanged", () => {
    const host = (n: string): string => NETWORK_PLANS[n]!.host;
    assert.equal(host("slf-imis"), SLF_HOST);
    assert.equal(host("slf-imis"), new URL(slfImisEndpointFor("WFJ2")).hostname);
    assert.equal(host("suedtirol-meteo"), ST_HOST);
    assert.equal(host("suedtirol-meteo"), new URL(suedtirolEndpointFor("61690SF")).hostname);
    assert.equal(host("eccc-swob"), SWOB_HOST);
    assert.equal(
      host("eccc-swob"),
      new URL(SWOB_ENDPOINT).hostname,
      "the loader-pinned endpoint's host",
    );
    assert.equal(host("nrcs-snotel"), "wcc.sc.egov.usda.gov");
    assert.equal(host("jma-amedas"), "www.jma.go.jp");
    assert.equal(host("nwac"), "nwac.us");
  });
  it("each plan host = the host of the oracle's own endpoint (slfImisEndpointFor, suedtirolUrl, SWOB entry 46)", () => {
    assert.equal(NETWORK_PLANS["slf-imis"]!.host, new URL(slfImisEndpointFor("WFJ2")).hostname);
    assert.equal(
      NETWORK_PLANS["suedtirol-meteo"]!.host,
      new URL(suedtirolUrl("61690SF", Date.UTC(2026, 11, 4, 10))).hostname,
    );
    assert.equal(NETWORK_PLANS["eccc-swob"]!.host, new URL(SWOB_ENDPOINT).hostname);
  });
  it("key patterns of the new networks (A27.2), anchored", () => {
    const re = (n: string): RegExp => NETWORK_PLANS[n]!.keyRe;
    for (const ok of ["WFJ2", "GOR2", "SLF2", "DAV5"]) assert.ok(re("slf-imis").test(ok), ok);
    for (const bad of ["wfj2", "WFJ", "WFJ22", "WFJ2 ", "WFJ2\n", "WF2", "ABCDE2", ""])
      assert.ok(!re("slf-imis").test(bad), JSON.stringify(bad));
    for (const ok of ["61690SF", "74200MS"]) assert.ok(re("suedtirol-meteo").test(ok), ok);
    for (const bad of ["6169SF", "61690sf", "61690S", "61690SFX", "61690SF\n", ""])
      assert.ok(!re("suedtirol-meteo").test(bad), JSON.stringify(bad));
    // the oracle loader's own eccc-swob station_id pattern: exactly 4 upper-case letters
    for (const ok of ["CWIS", "CXYZ"]) assert.ok(re("eccc-swob").test(ok), ok);
    for (const bad of ["CWI", "CWISS", "cwis", "CW1S", "CWIS\n", ""])
      assert.ok(!re("eccc-swob").test(bad), JSON.stringify(bad));
  });
  it("the earlier networks' station ids still match their key patterns", () => {
    assert.ok(NETWORK_PLANS["nrcs-snotel"]!.keyRe.test("1103:AK:SNTL"));
    assert.ok(NETWORK_PLANS["nrcs-snotel"]!.keyRe.test("766:UT:SNTL"));
    assert.ok(NETWORK_PLANS["jma-amedas"]!.keyRe.test("12471"));
    for (const id of ["5", "14", "27", "54"]) assert.ok(NETWORK_PLANS["nwac"]!.keyRe.test(id), id);
  });
  it("units: cm for the three new networks; SNOTEL in/cm, JMA cm, NWAC in as before", () => {
    const u = (n: string): string[] => [...NETWORK_PLANS[n]!.units].sort();
    for (const n of NEW_NETWORKS) assert.deepEqual(u(n), ["cm"], n);
    assert.deepEqual(u("nrcs-snotel"), ["cm", "in"]);
    assert.deepEqual(u("jma-amedas"), ["cm"]);
    assert.deepEqual(u("nwac"), ["in"]);
  });
  it("check: the new networks use the generic round check; SNOTEL, JMA and NWAC keep their own paths", () => {
    for (const n of NEW_NETWORKS) assert.equal(NETWORK_PLANS[n]!.check, "round", n);
    assert.equal(NETWORK_PLANS["nrcs-snotel"]!.check, "snotel");
    assert.equal(NETWORK_PLANS["jma-amedas"]!.check, "jma");
    assert.equal(NETWORK_PLANS["nwac"]!.check, "nwac");
  });
  it("STATION_KEY_RE (schema.ts) accepts the three new key forms and still the earlier ones", () => {
    for (const k of [
      "slf-imis:WFJ2",
      "suedtirol-meteo:61690SF",
      "eccc-swob:CWIS",
      "nrcs-snotel:1103:AK:SNTL",
      "jma-amedas:12471",
      "nwac:5",
    ])
      assert.ok(STATION_KEY_RE.test(k), k);
  });
  it("STATION_KEY_RE refuses keys that break a new network's pattern, and unknown networks", () => {
    for (const k of [
      "slf-imis:wfj2",
      "slf-imis:WFJ",
      "suedtirol-meteo:6169SF",
      "suedtirol-meteo:61690sf",
      "eccc-swob:CWI",
      "eccc-swob:CWIS1",
      "eccc-swob:cwis",
      "alps-depth:WFJ2",
      "eccc:CWIS",
    ])
      assert.ok(!STATION_KEY_RE.test(k), k);
  });
  it("fit accepts a history with rows of the three new keys (each its own station, its region)", async () => {
    const e = envA27();
    const rows: HistoryRow[] = [];
    for (const [key, region] of [
      ["slf-imis:WFJ2", "Rockies-CO"],
      ["suedtirol-meteo:61690SF", "none"],
      ["eccc-swob:CWIS", "Rockies-CO"],
    ] as const)
      for (const d of [1, 2, 3])
        rows.push(
          row({ key, region, start: `2024-01-0${String(d)}`, band: "mild", obs_mm: 60 + 40 * d }),
        );
    const h = history(rows);
    const hist = join(e.dir, "h-a27.json");
    writeFileSync(hist, jsonText(h));
    const out = join(e.dir, "f-a27.json");
    const r = await runCli(["fit", "--history", hist, "--out", out]);
    assert.equal(r.code, 0, r.all);
    const t = JSON.parse(readFileSync(out, "utf8")) as Factors;
    assert.deepEqual(t, refFit(h));
    assert.deepEqual(t.stations["slf-imis:WFJ2"], { region: "Rockies-CO" });
    assert.deepEqual(t.stations["suedtirol-meteo:61690SF"], { region: "none" });
    assert.deepEqual(t.stations["eccc-swob:CWIS"], { region: "Rockies-CO" });
  });
  it("no second list: price.ts and create-check.ts name no network list or host map; the new names live in the table", () => {
    const strip = (p: string): string =>
      readFileSync(p, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    const NAMES = "nrcs-snotel|jma-amedas|nwac|slf-imis|suedtirol-meteo|eccc-swob";
    for (const f of ["price.ts", "create-check.ts"]) {
      const t = strip(join(TOOL_DIR, f));
      assert.ok(
        !new RegExp(`\\[\\s*["'](${NAMES})["']\\s*,`).test(t),
        `${f}: an array literal of network names`,
      );
      assert.ok(
        !new RegExp(`["'](${NAMES})["']\\s*:`).test(t),
        `${f}: an object keyed by network name`,
      );
      assert.ok(!/\bnwac\s*:\s*[A-Z_]*HOST\b/.test(t), `${f}: a host map entry for nwac`);
    }
    for (const f of ["price.ts", "create-check.ts", "attach.ts", "learn.ts"]) {
      const t = strip(join(TOOL_DIR, f));
      for (const n of NEW_NETWORKS)
        assert.ok(
          !t.includes(`"${n}"`) && !t.includes(`'${n}'`),
          `${f} names ${n} (the table is the only list)`,
        );
    }
  });
});

// ================================================================ A27.3 the exact URL list, spacing, cap

describe("A27.3: the exact station URLs for a fixed run time, one at a time, >= 1 s apart, <= 24", () => {
  it("slf-imis at 2026-12-04 11:45Z: ONE request, the entry endpoint with period_in_days=7 (it serves all three mornings)", async () => {
    const e = envA27();
    const r = await price(e, slfSc());
    assert.ok(r.code === 0 || r.code === 3, r.all);
    assert.deepEqual(
      r.st.map((q) => q.url),
      ["https://measurement-api.slf.ch/public/api/imis/station/WFJ2/measurements?period_in_days=7"],
    );
    assert.equal(r.st[0]!.url, SLF_URL);
    assert.equal(
      r.st[0]!.url,
      slfImisEndpointFor("WFJ2").replace(/period_in_days=3$/, "period_in_days=7"),
    );
    assert.notEqual(r.st[0]!.url, slfImisEndpointFor("WFJ2"), "not the entry endpoint as is");
    assert.equal(r.net.reqs.length, 6, "five forecasts and one station request");
    assert.equal(r.net.reqs.at(-1)!.url, SLF_URL, "the station comes after the forecasts (§11.6)");
    assert.equal(
      new Headers(r.st[0]!.init?.headers).get("user-agent"),
      "pow-markets-opening-odds/1 (non-commercial)",
    );
    assert.equal(r.st[0]!.init?.redirect, "error");
  });
  it("suedtirol-meteo at 2026-12-04 11:40Z: three round URLs = suedtirolRoundUrl(endpoint, a + 180 min), newest first", async () => {
    const e = envA27();
    const r = await price(e, stSc());
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const want = A_ST.map(stUrl);
    const base =
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS";
    assert.deepEqual(want, [
      `${base}&date_from=20261203&date_to=20261205`,
      `${base}&date_from=20261202&date_to=20261204`,
      `${base}&date_from=20261201&date_to=20261203`,
    ]);
    assert.deepEqual(
      r.st.map((q) => q.url),
      want,
    );
    assertSpaced(r);
  });
  it("eccc-swob at 2026-12-04 18:30Z: 18 URLs = swobRoundUrls(endpoint, a + 180 min) per morning, each once", async () => {
    const e = envA27();
    const r = await price(e, swobSc());
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const want = A_SWOB.flatMap((a) => swobUrls(a));
    assert.equal(want.length, 18);
    assert.equal(new Set(want).size, 18);
    const dir = "https://dd.weather.gc.ca/today/observations/swob-ml";
    assert.equal(want[0], `${dir}/20261204/CWIS/2026-12-04-1100-CWIS-AUTO-swob.xml`);
    assert.equal(want[5], `${dir}/20261204/CWIS/2026-12-04-1600-CWIS-AUTO-swob.xml`);
    assert.equal(want[6], `${dir}/20261203/CWIS/2026-12-03-1100-CWIS-AUTO-swob.xml`);
    assert.equal(want[17], `${dir}/20261202/CWIS/2026-12-02-1600-CWIS-AUTO-swob.xml`);
    for (const u of want) assert.ok(swobHourId(u) !== null, u);
    assert.deepEqual(
      r.st.map((q) => q.url),
      want,
    );
    assertSpaced(r);
  });
  it("slf-imis: the three mornings' identical URL is fetched once, at every run time of the day", async () => {
    for (const now of [Date.UTC(2026, 11, 4, 10, 0), N_SLF, Date.UTC(2026, 11, 4, 23, 59)]) {
      const e = envA27();
      const r = await price(e, slfSc({ nowMs: now }));
      assert.ok(r.code === 0 || r.code === 3, r.all);
      assert.deepEqual(
        r.st.map((q) => q.url),
        [SLF_URL],
        new Date(now).toISOString(),
      );
    }
  });
  it("the round anchors follow §11.4.7 eligibility: suedtirol at 09:59Z checks 12-03, 12-02, 12-01 (12-04 not yet eligible)", async () => {
    const now = Date.UTC(2026, 11, 4, 9, 59);
    const e = envA27();
    const r = await price(e, stSc({ nowMs: now }));
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const anchors = [Date.UTC(2026, 11, 3, 7), Date.UTC(2026, 11, 2, 7), Date.UTC(2026, 11, 1, 7)];
    assert.deepEqual(
      r.st.map((q) => q.url),
      anchors.map(stUrl),
    );
    const sc0 = pricingOf(e, stSc({ nowMs: now })).json.station_check;
    assert.deepEqual(
      sc0.anchors.map((a) => a.local),
      ["2026-12-03 08:00", "2026-12-02 08:00", "2026-12-01 08:00"],
    );
    assert.equal(sc0.held_back_to, null, "A27 review 2: only a SWOB stop sets it");
  });
  it("every station response is kept content-addressed and listed with its URL and status (A3), after the forecasts", async () => {
    for (const sc of [slfSc(), stSc(), swobSc()]) {
      const e = envA27();
      const r = await price(e, sc);
      assert.ok(r.code === 0 || r.code === 3, r.all);
      const p = pricingOf(e, sc).json;
      const resp = stationResponses(p);
      assert.deepEqual(
        resp.map((x) => x.url),
        r.st.map((q) => q.url),
      );
      assert.deepEqual(p.responses.slice(-resp.length), resp, "the station responses come last");
      for (const [i, x] of resp.entries()) {
        const body = r.st[i]!.body!;
        assert.deepEqual([x.status, x.bytes, x.sha256], [200, body.length, sha256hex(body)], x.url);
        assert.deepEqual(
          readFileSync(join(e.records, "pricing", "raw", x.sha256)),
          Buffer.from(body),
        );
      }
    }
  });
});

// ================================================================ A27.3 anchors from the real saved bodies

describe("A27.3: anchors from the oracle's saved bodies equal the settlement rule", () => {
  it("slf-imis WFJ2 (real body): 472, 484, 483 mm at 08:00 Europe/Zurich, 9 readings each; held_back_to null", async () => {
    const e = envA27();
    const sc = slfSc();
    const rs = slfReadings(REAL_WFJ2_TEXT);
    const want = A_SLF.map((a) => refRow(SLF, a, rs));
    const settle = slfImisDepth(REAL_WFJ2_TEXT, { code: "WFJ2" }).readings;
    assert.deepEqual(
      want,
      A_SLF.map((a) => settleRow(SLF, a, settle)),
      "helper: the reference = the settlement code",
    );
    // hand-checked in test/fixtures/depth/slf-imis/README.md
    assert.deepEqual(
      want.map((x) => [x.local, x.mm, x.n_valid]),
      [
        ["2026-12-04 08:00", 472, 9],
        ["2026-12-03 08:00", 484, 9],
        ["2026-12-02 08:00", 483, 9],
      ],
    );
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(SLF, want, null));
    assert.deepEqual(p.blocks, []);
    assert.equal(p.decision, "open");
  });
  it("suedtirol-meteo 61690SF (real body): each morning from its own round body, read with the request URL", async () => {
    const e = envA27();
    const sc = stSc();
    const want = A_ST.map((a) => refRow(ST, a, stReadings(stBody(stUrl(a)))));
    assert.deepEqual(
      want,
      A_ST.map((a) =>
        settleRow(
          ST,
          a,
          suedtirolDepth(stBody(stUrl(a)), { stationId: "61690SF", url: stUrl(a) }).readings,
        ),
      ),
      "helper: the reference = the settlement code",
    );
    for (const x of want) {
      assert.ok(x.mm !== null, `fixture: ${x.local} has a depth`);
      assert.equal(x.n_valid, 25, `${x.local}: 10-minute rows 06:00..10:00 CET`);
    }
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(ST, want, null));
    assert.deepEqual(p.blocks, []);
  });
  it("eccc-swob 47 (the six REAL hourly files 04..09Z of 2026-12-02, older rounds real-shaped): 150 mm from 5 files", async () => {
    const e = envA27();
    const sc = swobRealSc();
    const realUrls = swobUrls(A_SWR[0]!);
    assert.deepEqual(
      realUrls.map((u) => hourOfUrl(u)),
      [4, 5, 6, 7, 8, 9].map((h) => Date.UTC(2026, 11, 2, h)),
      "fixture: the newest round is the real files 04..09Z",
    );
    const want = A_SWR.map((a) => refRow(SWOB_R, a, swobReadings(swobUrls(a), swobRealCm)));
    assert.deepEqual(
      want,
      A_SWR.map((a) =>
        settleRow(
          SWOB_R,
          a,
          swobUrls(a).flatMap(
            (u) =>
              swobDepth(swobRealBody(hourOfUrl(u)!), {
                stationId: "CWIS",
                mscId: "7041312",
                hour: swobHourId(u)!,
              }).readings,
          ),
        ),
      ),
      "helper: the reference = the settlement code",
    );
    assert.deepEqual(
      want.map((x) => [x.local, x.mm, x.n_valid]),
      [
        ["2026-12-02 00:00", 150, 5],
        ["2026-12-01 00:00", 140, 5],
        ["2026-11-30 00:00", 130, 5],
      ],
    );
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(
      r.st.map((q) => q.url),
      A_SWR.flatMap((a) => swobUrls(a)),
    );
    assert.deepEqual(p.station_check, check(SWOB_R, want, null));
  });
  it("eccc-swob 46 (varying depths): each morning the lower median of its round's 5 files inside a +- 120 min; the 6th file never counts", async () => {
    const e = envA27();
    const sc = swobSc();
    const want = A_SWOB.map((a) => refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)));
    assert.deepEqual(
      want,
      A_SWOB.map((a) =>
        settleRow(
          SWOB,
          a,
          swobUrls(a).flatMap(
            (u) =>
              swobDepth(swobBody(hourOfUrl(u)!), {
                stationId: "CWIS",
                mscId: "7041312",
                hour: swobHourId(u)!,
              }).readings,
          ),
        ),
      ),
      "helper: the reference = the settlement code",
    );
    for (const x of want) assert.equal(x.n_valid, 5, x.local);
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(SWOB, want, null));
    assert.deepEqual(p.blocks, []);
  });
  it("A27.3 'latest_mm as §11.4.7': the newest morning with a depth (the newest has none -> the second)", async () => {
    const e = envA27();
    // the newest SWOB morning's files report MSNG: no reading, no depth (few)
    const msng: Answer = (u) => {
      const t = hourOfUrl(u.href);
      if (t === null) return unexpected(u);
      return xml(t >= A_SWOB[0]! - 3 * H ? swobXml(t, { value: "MSNG" }) : swobBody(t));
    };
    const sc = swobSc({ station: msng });
    const rows = A_SWOB.map((a, i) =>
      i === 0
        ? anchorRow(SWOB, a, { why: "few", n: 0 })
        : refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)),
    );
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(SWOB, rows, null));
    assert.equal(p.station_check.latest_mm, rows[1]!.mm);
  });
});

// ================================================================ A27.3 gaps, failures, the SWOB 404 stop

describe("A27.3: a failed request or a rejected body -> that round's mornings no_data; gaps block", () => {
  it("slf-imis at 09:59Z: the 7-day body covers all three mornings (12-03, 12-02, 12-01) - no false gap", async () => {
    const now = Date.UTC(2026, 11, 4, 9, 59);
    const body = slf7Day();
    // fixture self-checks: the built body is what the oracle reads as 336 rows of WFJ2 from 2026-11-27T12:00Z
    const parsed = slfImisDepth(body, { code: "WFJ2" });
    assert.equal(parsed.stamps.length, 336);
    assert.equal(parsed.stamps[0], Date.UTC(2026, 10, 27, 12));
    assert.equal(parsed.through_ms, Date.UTC(2026, 11, 4, 11, 30));
    const anchors = [Date.UTC(2026, 11, 3, 7), Date.UTC(2026, 11, 2, 7), Date.UTC(2026, 11, 1, 7)];
    const rows = anchors.map((a) => refRow(SLF, a, slfReadings(body)));
    assert.deepEqual(
      rows,
      anchors.map((a) => settleRow(SLF, a, parsed.readings)),
      "helper: the reference = the settlement code",
    );
    // 12-03 and 12-02 from the real rows; 12-01 07:00Z from the real 12-04 rows shifted by 72 h (472 mm)
    assert.deepEqual(
      rows.map((x) => [x.local, x.mm, x.n_valid]),
      [
        ["2026-12-03 08:00", 484, 9],
        ["2026-12-02 08:00", 483, 9],
        ["2026-12-01 08:00", 472, 9],
      ],
    );
    // the 3-day body alone would miss 2026-12-01 08:00 (the false gap the amendment removes)
    assert.equal(refRow(SLF, anchors[2]!, slfReadings(REAL_WFJ2_TEXT)).why, "few", "fixture");
    const e = envA27();
    const sc = slfSc({ nowMs: now, station: slfAnswer(body) });
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      r.st.map((q) => q.url),
      [SLF_URL],
    );
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(SLF, rows, null));
    assert.deepEqual(p.blocks, []);
  });
  it("fewer than 3 mornings with depth -> station_gap: slf-imis, the 2026-12-03 rows 05:00..09:00Z without HS (few)", async () => {
    const a3 = Date.UTC(2026, 11, 3, 7);
    let n = 0;
    const body = REAL_WFJ2_TEXT.replace(
      /"measure_date":"([^"]+)","HS":-?[0-9.]+/g,
      (m, d: string) => {
        const t = Date.parse(d);
        if (t < a3 - 2 * H || t > a3 + 2 * H) return m;
        n++;
        return `"measure_date":"${d}","HS":null`;
      },
    );
    assert.equal(n, 9, "fixture: nine rows nulled");
    const rows = A_SLF.map((a) => refRow(SLF, a, slfReadings(body)));
    assert.deepEqual(
      rows.map((x) => [x.mm, x.why, x.n_valid]),
      [
        [472, null, 9],
        [null, "few", 0],
        [483, null, 9],
      ],
    );
    const e = envA27();
    const sc = slfSc({ station: slfAnswer(body) });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const p = pricingOf(e, sc).json;
    assert.deepEqual(p.station_check, check(SLF, rows, null));
    assert.deepEqual(p.blocks, [
      { code: "station_gap", text: "station has no depth at 2026-12-03 08:00 (few)" },
    ]);
    assert.equal(p.decision, "do_not_open");
  });
  for (const [what, answer] of [
    ["the request fails at the network", (): Response | Error => new Error("ECONNRESET")],
    ["status 500", (): Response | Error => json("oops", 500)],
    [
      "a body the reader rejects (refuse-exponent-hs-WFJ2.json)",
      (): Response | Error => json(slfFixture("refuse-exponent-hs-WFJ2.json")),
    ],
    [
      "another station's rows (drift-station-code-WFJ2.json)",
      (): Response | Error => json(slfFixture("drift-station-code-WFJ2.json")),
    ],
  ] as const)
    it(`slf-imis, ${what}: all three mornings no_data, station_gap, DO NOT OPEN, file written (not a run failure)`, async () => {
      const e = envA27();
      const sc = slfSc({ station: (u) => (u.href === SLF_URL ? answer() : unexpected(u)) });
      const r = await price(e, sc);
      assert.equal(r.code, 3, r.all);
      assert.equal(r.st.length, 1, "no retry");
      const p = pricingOf(e, sc).json;
      assert.deepEqual(
        p.station_check,
        check(
          SLF,
          A_SLF.map((a) => noData(SLF, a)),
          null,
        ),
      );
      const gap = p.blocks.find((b) => b.code === "station_gap");
      assert.ok(gap !== undefined, JSON.stringify(p.blocks));
      assert.ok(
        gap.text.startsWith(
          "station has no depth at 2026-12-04 08:00, 2026-12-03 08:00, 2026-12-02 08:00 (no_data, no_data, no_data)",
        ),
        gap.text,
      );
      assert.equal(p.decision, "do_not_open");
      const listed = stationResponses(p);
      if (what === "the request fails at the network")
        assert.deepEqual(listed, [], "no response to list");
      else assert.equal(listed.length, 1, "the response is listed (§11.4.7)");
      if (what === "status 500") assert.equal(listed[0]!.status, 500);
    });
  it("suedtirol-meteo: a 404 is an ordinary failure (no stop): 2026-12-03 no_data, the other mornings read, 3 requests", async () => {
    const e = envA27();
    const r2url = stUrl(A_ST[1]!);
    const sc = stSc({
      station: (u) => (u.href === r2url ? new Response("Not Found", { status: 404 }) : stAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    assert.equal(r.st.length, 3, "all three rounds requested");
    const p = pricingOf(e, sc).json;
    const rows = A_ST.map((a, i) =>
      i === 1 ? noData(ST, a) : refRow(ST, a, stReadings(stBody(stUrl(a)))),
    );
    assert.deepEqual(p.station_check, check(ST, rows, null));
    const gap = p.blocks.find((b) => b.code === "station_gap");
    assert.ok(
      gap?.text.startsWith("station has no depth at 2026-12-03 08:00 (no_data)"),
      JSON.stringify(p.blocks),
    );
  });
  it("suedtirol-meteo: a rejected body (derived exponent VALUE) -> only that round's morning no_data", async () => {
    const e = envA27();
    const r1url = stUrl(A_ST[0]!);
    const sc = stSc({
      station: (u) => (u.href === r1url ? json(stFixture(DERIVED.exponent)) : stAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const rows = A_ST.map((a, i) =>
      i === 0 ? noData(ST, a) : refRow(ST, a, stReadings(stBody(stUrl(a)))),
    );
    assert.deepEqual(pricingOf(e, sc).json.station_check, check(ST, rows, null));
  });
  it("suedtirol-meteo: the body is read with its request URL - rows before the round's date_from reject it", async () => {
    // the whole real body (from 2026-12-02 00:00 CET) answered for the newest round (date_from 20261203)
    const e = envA27();
    const r1url = stUrl(A_ST[0]!);
    const whole = stFixture(FILE_61690SF);
    assert.throws(
      () => suedtirolDepth(whole, { stationId: "61690SF", url: r1url }),
      "fixture: the oracle rejects it",
    );
    const sc = stSc({ station: (u) => (u.href === r1url ? json(whole) : stAnswer(u)) });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    assert.deepEqual(pricingOf(e, sc).json.station_check.anchors[0], noData(ST, A_ST[0]!));
  });
  it("eccc-swob: one hourly file failing (500) makes its round's morning no_data; the other rounds read", async () => {
    const e = envA27();
    const bad = swobUrls(A_SWOB[1]!)[2]!;
    const sc = swobSc({
      station: (u) => (u.href === bad ? new Response("x", { status: 500 }) : swobAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    assert.equal(r.st.length, 18, "the walk goes on");
    const rows = A_SWOB.map((a, i) =>
      i === 1 ? noData(SWOB, a) : refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)),
    );
    assert.deepEqual(pricingOf(e, sc).json.station_check, check(SWOB, rows, null));
  });
  it("eccc-swob: swobHourId binds each body to its hour - a file stamped one hour later is rejected, even the 6th (outside a +- 120 min)", async () => {
    const e = envA27();
    const sixth = swobUrls(A_SWOB[1]!)[5]!;
    const t6 = hourOfUrl(sixth)!;
    assert.equal(
      t6,
      A_SWOB[1]! + 3 * H,
      "fixture: the 6th file is the slot hour, outside the anchor window",
    );
    const sc = swobSc({
      station: (u) => (u.href === sixth ? xml(swobBody(t6 + H)) : swobAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const rows = A_SWOB.map((a, i) =>
      i === 1 ? noData(SWOB, a) : refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)),
    );
    assert.deepEqual(pricingOf(e, sc).json.station_check, check(SWOB, rows, null));
  });
  it("eccc-swob: a 404 on an older round stops the walk (archive gone): 1 morning held, held_back_to its date, no older request", async () => {
    const e = envA27();
    const gone = new Set([...swobUrls(A_SWOB[1]!), ...swobUrls(A_SWOB[2]!)]);
    const sc = swobSc({
      station: (u) =>
        gone.has(u.href) ? new Response("<html>404</html>", { status: 404 }) : swobAnswer(u),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const urls = r.st.map((q) => q.url);
    assert.deepEqual(urls.slice(0, 6), swobUrls(A_SWOB[0]!), "the newest round is fetched whole");
    assert.ok(
      urls.length >= 7 && urls.length <= 12,
      `the walk stops in the second round (${urls.length} requests)`,
    );
    for (const u of swobUrls(A_SWOB[2]!))
      assert.ok(!urls.includes(u), `no request of the third round: ${u}`);
    const g = pricingOf(e, sc);
    const p = g.json;
    const rows = [refRow(SWOB, A_SWOB[0]!, swobReadings(swobUrls(A_SWOB[0]!), swobCm))];
    assert.deepEqual(p.station_check, check(SWOB, rows, "2026-12-03"));
    const nd = p.blocks.find((b) => b.code === "no_data");
    assert.ok(
      nd?.text.startsWith("the station site holds only 1 mornings"),
      JSON.stringify(p.blocks),
    );
    assert.ok(!p.blocks.some((b) => b.code === "station_gap"), "the morning held has a depth");
    assert.equal(p.decision, "do_not_open");
    // the stop re-derives offline (attach replays the same walk over the stored bodies)
    writeRecord(g);
    const a = await attach(g);
    assert.equal(a.code, 0, a.all);
  });
  it("eccc-swob: a 404 on the third round only -> 2 mornings held, held_back_to 2026-12-02", async () => {
    const e = envA27();
    const gone = new Set(swobUrls(A_SWOB[2]!));
    const sc = swobSc({
      station: (u) =>
        gone.has(u.href) ? new Response("<html>404</html>", { status: 404 }) : swobAnswer(u),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const p = pricingOf(e, sc).json;
    const rows = A_SWOB.slice(0, 2).map((a) => refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)));
    assert.deepEqual(p.station_check, check(SWOB, rows, "2026-12-02"));
    assert.ok(
      p.blocks.some(
        (b) => b.code === "no_data" && b.text.startsWith("the station site holds only 2 mornings"),
      ),
      JSON.stringify(p.blocks),
    );
  });
});

// ================================================================ hosts, units, region (A27.2, A27.7)

describe("A27.2: hosts and units of the entry", () => {
  const cases: [string, (es: Obj[]) => void, number][] = [
    [
      "slf-imis with an extra allowed host",
      (es) => {
        es[0]!["allowed_hosts"] = [SLF_HOST, "example.org"];
      },
      70,
    ],
    [
      "suedtirol-meteo without its host",
      (es) => {
        es[1]!["allowed_hosts"] = ["example.org"];
      },
      75,
    ],
    [
      "eccc-swob without its host",
      (es) => {
        es[2]!["allowed_hosts"] = ["example.org"];
      },
      46,
    ],
  ];
  for (const [what, edit, id] of cases)
    it(`host not in allowed_hosts refused before any request: ${what}`, async () => {
      const e = envA27(edit);
      const src = [SLF, ST, SWOB].find((s) => s.id === id)!;
      const sc = scenario(src, {
        nowMs: N_SWOB,
        wsLocal: "2026-12-06 08:00",
        weLocal: "2026-12-08 08:00",
        station: unexpected,
      });
      const r = await price(e, sc);
      assertRefused(r, "allowed_hosts");
      assert.equal(r.net.reqs.length, 0, "refused before any request");
      assert.deepEqual(filesUnder(e.records), []);
    });
  it("eccc-swob with units in is refused (loader or network/units not supported), before any request", async () => {
    const e = envA27((es) => {
      es[2]!["units"] = "in";
    });
    const r = await price(e, swobSc());
    assertRefused(r, "units");
    assert.equal(r.net.reqs.length, 0);
  });
});

describe("A27.3: the slf-imis entry endpoint must end exactly in period_in_days=3", () => {
  for (const [what, endpoint] of [
    [
      "period_in_days=7",
      slfImisEndpointFor("WFJ2").replace(/period_in_days=3$/, "period_in_days=7"),
    ],
    [
      "period_in_days=1",
      slfImisEndpointFor("WFJ2").replace(/period_in_days=3$/, "period_in_days=1"),
    ],
    ["period_in_days=3&x=1", `${slfImisEndpointFor("WFJ2")}&x=1`],
    ["period_in_days=30", `${slfImisEndpointFor("WFJ2")}0`],
  ] as const)
    it(`an entry endpoint ending in ${what} is refused before any request`, async () => {
      const e = envA27((es) => {
        es[0]!["endpoint"] = endpoint;
      });
      const r = await price(e, slfSc());
      assertRefused(r, "period_in_days");
      assert.equal(r.net.reqs.length, 0, "refused before any request");
      assert.deepEqual(filesUnder(e.records), []);
    });
});

describe("A27.7: --region required (A2); none = pooled factor; a known region", () => {
  for (const [name, mk] of [
    ["slf-imis", slfSc],
    ["suedtirol-meteo", stSc],
    ["eccc-swob", swobSc],
  ] as const)
    it(`${name}: without --region refused before any request, nothing written`, async () => {
      const e = envA27();
      const r = await price(e, mk(), []);
      assertRefused(r, "--region is required for a station not in the table");
      assert.equal(r.net.reqs.length, 0);
      assert.deepEqual(filesUnder(e.records), []);
    });
  it("an unknown region is refused, naming the known ones", async () => {
    const e = envA27();
    const r = await price(e, slfSc(), ["--region", "Alps"]);
    assertRefused(r, "unknown region Alps");
    assert.equal(r.net.reqs.length, 0);
  });
  it("--region none: the pooled factor (how pooled, region none, from the flag) and pooled residuals, as the reference", async () => {
    const e = envA27();
    const g = await priced(slfSc(), e);
    const p = g.json;
    assert.equal(p.station.key, "slf-imis:WFJ2");
    const fo = refFactor(realFit(), {
      key: "slf-imis:WFJ2",
      nDays: 2,
      band: p.forecast.band,
      region: "none",
      leadH: leadOf(g.sc),
    });
    if (typeof fo === "string") assert.fail(`reference refused: ${fo}`);
    assert.deepEqual(p.factor, fo.factor);
    assert.deepEqual(p.residuals, fo.residuals);
    assert.equal(p.factor.how, "pooled");
    assert.equal(p.factor.region, "none");
    assert.equal(p.factor.region_from, "flag");
    assert.ok(
      !("station_proxy" in p.factor) && !("proxies_sha256" in p.factor),
      "no A21 proxy fields",
    );
  });
  it("--region Rockies-CO (a known region chosen by the operator): the region factor, as the reference", async () => {
    const e = envA27();
    const sc = stSc();
    const r = await price(e, sc, ["--region", "Rockies-CO"]);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const p = pricingOf(e, sc).json;
    const fo = refFactor(realFit(), {
      key: "suedtirol-meteo:61690SF",
      nDays: 2,
      band: p.forecast.band,
      region: "Rockies-CO",
      leadH: leadOf(sc),
    });
    if (typeof fo === "string") assert.fail(`reference refused: ${fo}`);
    assert.deepEqual(p.factor, fo.factor);
    assert.deepEqual(p.residuals, fo.residuals);
    assert.equal(p.factor.how, "region");
  });
  it("the pricing file of each new network: station block from the entry, tz, floor 20, the cm (5 cm) grid", async () => {
    for (const [src, mk] of [
      [SLF, slfSc],
      [ST, stSc],
      [SWOB, swobSc],
    ] as const) {
      const e = envA27();
      const g = await priced(mk(), e);
      const p = g.json;
      assert.deepEqual(p.station, {
        key: keyOf(src),
        name: src.name,
        network: src.network,
        lat: src.lat,
        lon: src.lon,
        elevation_m: src.elev,
      });
      assert.equal(p.tz, src.tz);
      assert.equal(p.floor_mm, 20);
      assert.equal(p.fair.grid, "5cm");
      assert.equal(p.fair.line_mm % 50, 0);
    }
  });
});

// ================================================================ A27.5 guards

describe("A27.5: network-specific guards stay; the new networks need no consent and no ledger", () => {
  it("the three new entries have no consent field and price OPEN; no NWAC ledger is read or written", async () => {
    for (const [i, mk] of [slfSc, stSc, swobSc].entries()) {
      assert.equal(entries()[i]!["consent"], undefined, "fixture: no consent");
      const e = envA27();
      const g = await priced(mk(), e);
      assert.equal(g.json.decision, "open");
      assert.ok(!existsSync(e.ledger), "no nwac ledger");
      assert.ok(!existsSync(dirname(e.ledger)), "no ledger directory");
    }
  });
  it("NWAC consent is unchanged: the retired 415 without consent is refused with the A21 message", async () => {
    const e = makeEnv(undefined, "sources-nwac.yaml");
    const sc = alyeska({
      source: NWAC_SRC[415]!,
      wsLocal: "2026-12-06 08:00",
      weLocal: "2026-12-08 08:00",
      nowMs: Date.UTC(2026, 11, 4, 22, 30),
    });
    const r = await runPrice(e, sc, ["--region", "PNW"]);
    assertRefused(r, "nwac source 415 has no recorded consent");
    assert.equal(r.net.reqs.length, 0);
  });
});

// ================================================================ A27.4 re-derivation offline

const PRICERS = [
  ["slf-imis", slfSc],
  ["suedtirol-meteo", stSc],
  ["eccc-swob", swobSc],
  ["geosphere-tawes", twSc],
] as const;
const URL_EDIT: Record<(typeof NEW_NETWORKS)[number], (u: string) => string> = {
  "slf-imis": (u) => u.replace("period_in_days=7", "period_in_days=3"),
  "suedtirol-meteo": (u) => u.replace("date_to=20261205", "date_to=20261206"),
  "eccc-swob": (u) => u.replace("2026-12-04-1100-CWIS", "2026-12-04-1000-CWIS"),
  "geosphere-tawes": (u) => u.replace("end=2026-12-04T10:00", "end=2026-12-04T09:00"),
};

describe("A27.4: attach, create-check and learn re-derive a priced file offline", () => {
  for (const [name, mk] of PRICERS) {
    it(`${name}: create-check passes the genuine OPEN file without any request`, async () => {
      const g = await priced(mk());
      const { res, fetched } = await createCheck(g);
      assert.equal(fetched, 0, "create-check made no request");
      if (!res.ok) assert.fail(`ok: false (${res.reason})`);
      assert.equal(res.block["station_key"], keyOf(g.sc.source));
      assert.equal(res.block["pricing_sha256"], sha256hex(g.text));
      assert.equal(res.block["decision"], "open");
    });
    it(`${name}: attach writes the block with no request (station key, region none, responses)`, async () => {
      const g = await priced(mk());
      const rec = writeRecord(g);
      const r = await attach(g);
      assert.equal(r.code, 0, r.all);
      const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
      assert.equal(block["pricing_sha256"], sha256hex(g.text));
      assert.equal(block["station_key"], keyOf(g.sc.source));
      assert.equal(block["region"], "none");
      assert.deepEqual(
        block["responses_sha256"],
        g.json.responses.map((x) => x.sha256),
      );
    });
    it(`${name}: an edited station body (re-hashed, listed) does not re-derive: attach and create-check refuse`, async () => {
      const g = await priced(mk());
      editStationBodies(g, () => true, SHIFT[name]);
      await assertCheckRefuses(g, "edited body");
      await assertAttachRefuses(g, "edited body");
    });
    it(`${name}: a stored station body that no longer hashes to its name is refused`, async () => {
      const g = await priced(mk());
      corruptStationBody(g);
      await assertCheckRefuses(g, "corrupt body");
      await assertAttachRefuses(g, "corrupt body");
    });
    it(`${name}: an edited station URL is refused (the plan rebuilds the URL list from the entry and run time)`, async () => {
      const g = await priced(mk());
      editStationUrl(g, URL_EDIT[name]);
      await assertCheckRefuses(g, "edited URL");
      await assertAttachRefuses(g, "edited URL");
    });
  }
  it("eccc-swob: a station response dropped from the file is refused (the round is fetched whole)", async () => {
    const g = await priced(swobSc());
    const j = JSON.parse(g.text) as PricingFile;
    const drop = swobUrls(A_SWOB[0]!)[5]!;
    j.responses = j.responses.filter((x) => x.url !== drop);
    g.text = jsonText(j);
    g.json = j;
    writeFileSync(g.path, g.text);
    await assertCheckRefuses(g, "dropped response");
    await assertAttachRefuses(g, "dropped response");
  });
  it("eccc-swob: two station responses swapped is refused (the order is the plan's)", async () => {
    const g = await priced(swobSc());
    const j = JSON.parse(g.text) as PricingFile;
    const n = j.responses.length;
    const [a, b] = [j.responses[n - 2]!, j.responses[n - 1]!];
    j.responses[n - 2] = b;
    j.responses[n - 1] = a;
    g.text = jsonText(j);
    g.json = j;
    writeFileSync(g.path, g.text);
    await assertAttachRefuses(g, "swapped responses");
  });
  it("learn: rows under the station's own key and the region used (none; Rockies-CO), from offline re-derivation", async () => {
    const e = envA27();
    const chain = new FakeChain();
    const slf = await priced(slfSc(), e);
    const st = pricingOf(
      e,
      await (async () => {
        const sc = stSc();
        const r = await price(e, sc, ["--region", "Rockies-CO"]);
        assert.ok(r.code === 0 || r.code === 3, r.all);
        return sc;
      })(),
    );
    await onChain(slf, chain, 2701);
    await onChain(st, chain, 2702);
    const { r, rows } = await learn(e, chain);
    assert.equal(r.code, 0, r.all);
    const byId = (id: string) => rows.find((x) => x.origin === `market:${id}`);
    const a = byId("2701");
    const b = byId("2702");
    assert.ok(a !== undefined && b !== undefined, `both markets learned:\n${r.all}`);
    assert.deepEqual(
      [a.key, a.region, a.n_days, a.band, a.fc_mean_mm, a.obs_mm, a.start],
      [
        "slf-imis:WFJ2",
        "none",
        2,
        slf.json.forecast.band,
        slf.json.forecast.F_mm,
        120,
        "2026-12-06",
      ],
    );
    assert.deepEqual(
      [b.key, b.region, b.n_days, b.start],
      ["suedtirol-meteo:61690SF", "Rockies-CO", 2, "2026-12-06"],
    );
    const t = JSON.parse(readFileSync(join(e.dir, "out", "factors.json"), "utf8")) as Factors;
    assert.deepEqual(t.stations["slf-imis:WFJ2"], { region: "none" });
    assert.deepEqual(t.stations["suedtirol-meteo:61690SF"], { region: "Rockies-CO" });
  });
  it("learn: an eccc-swob market is learned too", async () => {
    const e = envA27();
    const chain = new FakeChain();
    const g = await priced(swobSc(), e);
    await onChain(g, chain, 2703);
    const { r, rows } = await learn(e, chain);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      rows.map((x) => [x.origin, x.key, x.region]),
      [["market:2703", "eccc-swob:CWIS", "none"]],
      r.all,
    );
  });
  it("learn: an edited station body (pricing_sha256 followed in the record) skips the market", async () => {
    const e = envA27();
    const chain = new FakeChain();
    const g = await priced(slfSc(), e);
    const recPath = await onChain(g, chain, 2704);
    editStationBodies(g, () => true, SHIFT["slf-imis"]);
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as { pricing: Obj };
    rec.pricing["pricing_sha256"] = sha256hex(g.text);
    writeFileSync(recPath, jsonText(rec));
    const { r, rows } = await learn(e, chain);
    assert.deepEqual(rows, [], `nothing learned:\n${r.all}`);
    assert.ok(
      r.all.split("\n").some((l) => l.startsWith("skipped market 2704:")),
      `a skip line for 2704:\n${r.all}`,
    );
  });
});

// ================================================================ A27.1 SNOTEL, JMA, NWAC unchanged

/**
 * The history of the saved legacy files: 4 stations x 10 rows for 2- and 3-day windows (x spread over
 * ln 0.4 .. ln 1.9). S1 (= Alyeska 410) and jma-amedas:12471 (= Sounkyo 411) are table stations; Wells Creek and
 * Stevens Pass make the A21 proxies valid for Baker (PNW).
 */
function legacyHistory(): History {
  const MULT = [0.4, 0.55, 0.7, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.9];
  const rows: HistoryRow[] = [];
  const st: [string, string][] = [
    [S1, "AK-coastal"],
    ["jma-amedas:12471", "Hokkaido"],
    [WELLS_CREEK, "PNW"],
    [STEVENS_PASS, "PNW"],
  ];
  st.forEach(([key, region], s) => {
    for (const n of [2, 3])
      MULT.forEach((m, i) =>
        rows.push(
          row({
            key,
            region,
            start: `2024-01-${String(i + 1).padStart(2, "0")}`,
            n_days: n,
            band: i % 2 === 1 ? "mild" : "cold",
            fc_mean_mm: 150,
            obs_mm: Math.round(150 * m * (1 + s / 20)),
          }),
        ),
      );
  });
  return history(rows);
}
const LEGACY_DIR = join(PRICING_FIXTURES, "a27-legacy");
const LEGACY: {
  what: string;
  sources: string;
  sc: () => Scenario;
  extra: string[];
  name: string;
}[] = [
  {
    what: "SNOTEL (Alyeska 410)",
    sources: "sources.yaml",
    sc: () => alyeska(),
    extra: [],
    name: "410-20261202T1700Z-20261205T1700Z-20261201T144507Z.json",
  },
  {
    what: "JMA (Sounkyo 411)",
    sources: "sources.yaml",
    sc: () => sounkyo(),
    extra: [],
    name: "411-20261202T2300Z-20261204T2300Z-20261201T144507Z.json",
  },
  {
    what: "NWAC (Baker 412)",
    sources: "sources-nwac.yaml",
    sc: () =>
      alyeska({
        source: NWAC_SRC[412]!,
        wsLocal: "2026-12-06 08:00",
        weLocal: "2026-12-08 08:00",
        nowMs: Date.UTC(2026, 11, 4, 22, 30),
      }),
    extra: ["--region", "PNW"],
    name: "412-20261206T1600Z-20261208T1600Z-20261204T223000Z.json",
  },
];
const legacyText = (name: string): string => readFileSync(join(LEGACY_DIR, `${name}.body`), "utf8");

describe("A27.1: SNOTEL, JMA and NWAC files of A16-A25 re-derive unchanged", () => {
  for (const L of LEGACY) {
    it(`${L.what}: price writes the saved pre-A27 file byte for byte`, async () => {
      const e = makeEnv(legacyHistory(), L.sources);
      const sc = L.sc();
      const r = await runPrice(e, sc, L.extra);
      assert.equal(r.code, 0, r.all);
      const got = readFileSync(join(e.records, "pricing", L.name), "utf8");
      const want = legacyText(L.name);
      if (got !== want) {
        const g = JSON.parse(got) as Obj;
        const w = JSON.parse(want) as Obj;
        const diff = Object.keys(w).filter((k) => JSON.stringify(g[k]) !== JSON.stringify(w[k]));
        assert.fail(
          `the file differs from the pre-A27 file in: ${diff.join(", ") || "(bytes only)"}`,
        );
      }
    });
    it(`${L.what}: the saved pre-A27 file re-derives offline (attach, create-check)`, async () => {
      const e = makeEnv(legacyHistory(), L.sources);
      const sc = L.sc();
      const text = legacyText(L.name);
      const p = JSON.parse(text) as PricingFile;
      const raw = join(e.records, "pricing", "raw");
      mkdirSync(raw, { recursive: true });
      for (const resp of p.responses) {
        const u = new URL(resp.url);
        const res = serve(sc, reqName(u), u);
        if (res instanceof Error) throw res;
        const b = Buffer.from(await res.arrayBuffer());
        assert.equal(
          sha256hex(b),
          resp.sha256,
          `fixture: the scenario serves the saved body of ${resp.url}`,
        );
        writeFileSync(join(raw, resp.sha256), b);
      }
      const path = join(e.records, "pricing", L.name);
      writeFileSync(path, text);
      const g: Priced = { e, sc, name: L.name, path, text, json: p };
      // create-check first: it refuses a pricing file a market already uses
      const { res, fetched } = await createCheck(g);
      assert.equal(fetched, 0, "create-check made no request");
      if (!res.ok) assert.fail(`create-check: ok: false (${res.reason})`);
      const rec = writeRecord(g);
      const r = await attach(g);
      assert.equal(r.code, 0, r.all);
      const block = (JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Obj }).pricing;
      assert.equal(block["pricing_sha256"], sha256hex(text));
    });
  }
});

// ================================================================ A27 review amendments (2026-12-04)

const NOT_FOUND = (): Response => new Response("<html>404 Not Found</html>", { status: 404 });

describe("A27 review 1: SWOB newest hour - a 404 on the LAST file of a round is left out", () => {
  const N_1602 = Date.UTC(2026, 11, 4, 16, 2);
  it("entry 46 at 16:02Z: the 16:00Z file (newest hour, not yet published) answers 404 -> the morning still resolves, no stop, OPEN", async () => {
    const newest = swobUrls(A_SWOB[0]!);
    assert.equal(
      hourOfUrl(newest[5]!),
      Date.UTC(2026, 11, 4, 16),
      "fixture: the last URL is the 16:00Z hour",
    );
    const rows = A_SWOB.map((a) => refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)));
    for (const x of rows) assert.ok(x.mm !== null, `fixture: ${x.local} has a depth`);
    const e = envA27();
    const sc = swobSc({
      nowMs: N_1602,
      station: (u) => (u.href === newest[5] ? NOT_FOUND() : swobAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      r.st.map((q) => q.url),
      A_SWOB.flatMap((a) => swobUrls(a)),
      "not a stop: every round is fetched",
    );
    const g = pricingOf(e, sc);
    assert.deepEqual(g.json.station_check, check(SWOB, rows, null));
    assert.deepEqual(g.json.blocks, []);
    // the re-derivation leaves the same file out
    writeRecord(g);
    const a = await attach(g);
    assert.equal(a.code, 0, a.all);
  });
  it("a 404 on the last file of an OLDER round (others 200) is left out too: no stop, all three mornings resolve", async () => {
    const last = swobUrls(A_SWOB[1]!)[5]!;
    const e = envA27();
    const sc = swobSc({ station: (u) => (u.href === last ? NOT_FOUND() : swobAnswer(u)) });
    const r = await price(e, sc);
    assert.equal(r.code, 0, r.all);
    assert.equal(r.st.length, 18);
    const rows = A_SWOB.map((a) => refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)));
    assert.deepEqual(pricingOf(e, sc).json.station_check, check(SWOB, rows, null));
  });
  it("a 404 on a MIDDLE file of an older round still counts as before: the walk stops there", async () => {
    const mid = swobUrls(A_SWOB[1]!)[2]!;
    const e = envA27();
    const sc = swobSc({ station: (u) => (u.href === mid ? NOT_FOUND() : swobAnswer(u)) });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const urls = r.st.map((q) => q.url);
    for (const u of swobUrls(A_SWOB[2]!))
      assert.ok(!urls.includes(u), `no request of the third round: ${u}`);
    const p = pricingOf(e, sc).json;
    const rows = [refRow(SWOB, A_SWOB[0]!, swobReadings(swobUrls(A_SWOB[0]!), swobCm))];
    assert.deepEqual(p.station_check, check(SWOB, rows, "2026-12-03"));
    assert.ok(
      p.blocks.some(
        (b) => b.code === "no_data" && b.text.startsWith("the station site holds only 1 mornings"),
      ),
      JSON.stringify(p.blocks),
    );
  });
});

describe("A27 review 2: held_back_to only on a SWOB stop", () => {
  for (const [name, mk] of [
    ["slf-imis", slfSc],
    ["suedtirol-meteo", stSc],
    ["eccc-swob (no 404)", swobSc],
  ] as const)
    it(`${name}: held_back_to null and no "does not hold" line printed`, async () => {
      const e = envA27();
      const sc = mk();
      const r = await price(e, sc);
      assert.equal(r.code, 0, r.all);
      assert.equal(pricingOf(e, sc).json.station_check.held_back_to, null);
      assert.ok(!r.all.includes("does not hold"), r.all);
    });
});

describe("A27 review 3: one decoding, the settlement engine's (TextDecoder utf-8, fatal; a BOM stripped)", () => {
  const BOM = "﻿";
  /** Re-derivation agrees with price: create-check ok iff OPEN (never a re-derivation failure), attach exit 0. */
  async function agrees(g: Priced): Promise<void> {
    const { res, fetched } = await createCheck(g);
    assert.equal(fetched, 0);
    if (g.json.decision === "open") {
      if (!res.ok) assert.fail(`create-check: ok: false (${res.reason}) for an OPEN file`);
    } else if (!res.ok) assert.ok(!res.reason.includes("re-derive"), `create-check: ${res.reason}`);
    else assert.fail("create-check passed a DO NOT OPEN file");
    writeRecord(g);
    const a = await attach(g);
    assert.equal(a.code, 0, `attach disagrees with price\n${a.all}`);
  }
  function rawStartsWithBom(g: Priced, host: string): void {
    const resp = g.json.responses.filter((x) => new URL(x.url).hostname === host);
    assert.ok(resp.length > 0, `a ${host} response`);
    for (const x of resp) {
      const raw = readFileSync(join(g.e.records, "pricing", "raw", x.sha256));
      assert.deepEqual(
        [...raw.subarray(0, 3)],
        [0xef, 0xbb, 0xbf],
        "the stored body keeps the bytes as served",
      );
    }
  }
  for (const [name, plain, bom] of [
    [
      "slf-imis",
      (): Scenario => slfSc(),
      (): Scenario =>
        slfSc({
          station: (u) => (u.href === SLF_URL ? json(BOM + REAL_WFJ2_TEXT) : unexpected(u)),
        }),
    ],
    [
      "suedtirol-meteo",
      (): Scenario => stSc(),
      (): Scenario =>
        stSc({
          station: (u) => (parseUrl(u.href) === null ? unexpected(u) : json(BOM + stBody(u.href))),
        }),
    ],
  ] as const)
    it(`${name}: a body with a leading BOM is READ - the same mornings as without it, in price and re-derivation`, async () => {
      const e0 = envA27();
      const g0 = await priced(plain(), e0);
      for (const x of g0.json.station_check.anchors)
        assert.ok(x.mm !== null, `fixture: ${x.local}`);
      const e = envA27();
      const sc = bom();
      const r = await price(e, sc);
      assert.equal(r.code, 0, r.all);
      const g = pricingOf(e, sc);
      rawStartsWithBom(g, name === "slf-imis" ? SLF_HOST : ST_HOST);
      assert.deepEqual(g.json.station_check, g0.json.station_check);
      assert.equal(g.json.decision, "open");
      await agrees(g);
    });
  it("nrcs-snotel (Alyeska 410): a CSV with a leading BOM is READ - the same mornings as without it", async () => {
    const e0 = makeEnv();
    const sc0 = alyeska();
    const r0 = await runPrice(e0, sc0);
    assert.ok(r0.code === 0 || r0.code === 3, r0.all);
    const want = pricingOf(e0, sc0).json.station_check;
    assert.ok(
      want.anchors.every((x) => x.mm !== null),
      "fixture: every morning has a depth without the BOM",
    );
    const e = makeEnv();
    const sc: Scenario = alyeska({
      respond: (n) => (n === "snotel" ? new Response(BOM + snotelCsv(sc)) : undefined),
    });
    const r = await runPrice(e, sc);
    assert.ok(r.code === 0 || r.code === 3, r.all);
    const g = pricingOf(e, sc);
    rawStartsWithBom(g, "wcc.sc.egov.usda.gov");
    assert.deepEqual(g.json.station_check, want);
    await agrees(g);
  });

  /** `text` as UTF-8 with the single byte 0xFF put right after the first occurrence of `after`. */
  function withBadByte(text: string, after: string): Uint8Array {
    const i = text.indexOf(after);
    assert.ok(i >= 0, `fixture: ${after} in the body`);
    const cut = i + after.length;
    return Buffer.concat([
      Buffer.from(text.slice(0, cut), "utf8"),
      Buffer.from([0xff]),
      Buffer.from(text.slice(cut), "utf8"),
    ]);
  }
  const bytes = (b: Uint8Array, type: string): Response =>
    new Response(b, { status: 200, headers: { "content-type": type } });
  it("slf-imis: an invalid UTF-8 byte (inside an ignored key name) -> all three mornings no_data; re-derivation agrees", async () => {
    // a lenient decoder would read this body (the key is ignored); the engine's fatal decoder rejects it
    const bad = withBadByte(REAL_WFJ2_TEXT, '"DW_30MIN_SD');
    assert.throws(
      () => new TextDecoder("utf-8", { fatal: true }).decode(bad),
      "fixture: invalid UTF-8",
    );
    assert.doesNotThrow(
      () => slfImisDepth(new TextDecoder("utf-8").decode(bad), { code: "WFJ2" }),
      "fixture: only the decoding rejects it",
    );
    const e = envA27();
    const sc = slfSc({
      station: (u) => (u.href === SLF_URL ? bytes(bad, "application/json") : unexpected(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    const g = pricingOf(e, sc);
    assert.deepEqual(
      g.json.station_check,
      check(
        SLF,
        A_SLF.map((a) => noData(SLF, a)),
        null,
      ),
    );
    assert.deepEqual(
      readFileSync(join(e.records, "pricing", "raw", stationResponses(g.json)[0]!.sha256)),
      Buffer.from(bad),
      "the body is kept as served",
    );
    await agrees(g);
  });
  it("eccc-swob: one hourly file with an invalid UTF-8 byte (in stn_nam) -> only its round's morning no_data; re-derivation agrees", async () => {
    const target = swobUrls(A_SWOB[1]!)[2]!;
    const t = hourOfUrl(target)!;
    const bad = withBadByte(swobBody(t), 'value="CHARLEVOIX');
    assert.doesNotThrow(
      () =>
        swobDepth(new TextDecoder("utf-8").decode(bad), {
          stationId: "CWIS",
          mscId: "7041312",
          hour: swobHourId(target)!,
        }),
      "fixture: only the decoding rejects it",
    );
    const e = envA27();
    const sc = swobSc({
      station: (u) => (u.href === target ? bytes(bad, "application/xml") : swobAnswer(u)),
    });
    const r = await price(e, sc);
    assert.equal(r.code, 3, r.all);
    assert.equal(r.st.length, 18, "not a stop");
    const g = pricingOf(e, sc);
    const rows = A_SWOB.map((a, i) =>
      i === 1 ? noData(SWOB, a) : refRow(SWOB, a, swobReadings(swobUrls(a), swobCm)),
    );
    assert.deepEqual(g.json.station_check, check(SWOB, rows, null));
    await agrees(g);
  });
  it("a deterministic Open-Meteo body with a leading BOM round-trips: price reads it, attach re-derives (exit 0)", async () => {
    const e = makeEnv();
    const sc: Scenario = alyeska({
      respond: (n) => (n === "det" ? new Response(BOM + JSON.stringify(detBody(sc))) : undefined),
    });
    const r = await runPrice(e, sc);
    assert.ok(r.code === 0 || r.code === 3, `price reads the BOM forecast body\n${r.all}`);
    const g = pricingOf(e, sc);
    rawStartsWithBom(g, "api.open-meteo.com");
    // the same forecast as without the BOM
    const e0 = makeEnv();
    const sc0 = alyeska();
    const r0 = await runPrice(e0, sc0);
    assert.ok(r0.code === 0 || r0.code === 3, r0.all);
    assert.deepEqual(g.json.forecast, pricingOf(e0, sc0).json.forecast);
    writeRecord(g);
    const a = await attach(g);
    assert.equal(a.code, 0, a.all);
  });
});

interface RoundCase {
  c: RoundInput;
  calls: string[];
  get: (name: string, url: string) => Promise<{ status: number | null; text: string | null }>;
}
/** A RoundInput for roundCheck (A27 review 4 and 7); the getter records every call and answers 500. */
function roundCase(network: RoundInput["network"], endpoint: string): RoundCase {
  const src =
    network === "slf-imis"
      ? SLF
      : network === "suedtirol-meteo"
        ? ST
        : network === "geosphere-tawes"
          ? TW
          : SWOB;
  const calls: string[] = [];
  return {
    c: {
      network,
      endpoint,
      stationId: src.stationId,
      units: "cm",
      day: { tz: src.tz, ends_at: "08:00" },
      dataTz: null,
      nowMs: network === "eccc-swob" ? N_SWOB : N_SLF,
      maxHsMm: src.maxHs,
      mscId: network === "eccc-swob" ? "7041312" : undefined,
    },
    calls,
    get: (_name, url) => {
      calls.push(url);
      return Promise.resolve({ status: 500, text: null });
    },
  };
}
const noSleep = (): Promise<void> => Promise.resolve();

describe("A27 review 4: every round URL is https: with exactly the plan host, else refused before any request", () => {
  const slf = slfImisEndpointFor("WFJ2");
  const cases: [string, RoundInput["network"], string][] = [
    ["slf-imis, http:", "slf-imis", slf.replace("https:", "http:")],
    ["slf-imis, a longer host", "slf-imis", slf.replace(SLF_HOST, `${SLF_HOST}.evil.example`)],
    [
      "slf-imis, userinfo before another host",
      "slf-imis",
      slf.replace(SLF_HOST, `${SLF_HOST}@evil.example`),
    ],
    ["suedtirol-meteo, http:", "suedtirol-meteo", ST_ENDPOINT.replace("https:", "http:")],
    [
      "suedtirol-meteo, another host",
      "suedtirol-meteo",
      ST_ENDPOINT.replace(ST_HOST, "evil.example"),
    ],
    ["eccc-swob, http:", "eccc-swob", SWOB_ENDPOINT.replace("https:", "http:")],
    ["eccc-swob, another host", "eccc-swob", SWOB_ENDPOINT.replace(SWOB_HOST, "evil.example")],
    ["eccc-swob, a port", "eccc-swob", SWOB_ENDPOINT.replace(SWOB_HOST, `${SWOB_HOST}:8443`)],
  ];
  for (const [what, network, endpoint] of cases)
    it(`${what}: roundCheck refuses with zero fetches`, async () => {
      const k = roundCase(network, endpoint);
      await assert.rejects(roundCheck(k.get, noSleep, k.c), (err: unknown) => {
        assert.ok(err instanceof Refused, `a Refused, got ${String(err)}`);
        return true;
      });
      assert.deepEqual(k.calls, [], "no request");
    });
  it("helper self-check: the genuine endpoints are requested (the getter's 500 -> no_data, not a refusal)", async () => {
    for (const [network, endpoint] of [
      ["slf-imis", slf],
      ["suedtirol-meteo", ST_ENDPOINT],
      ["eccc-swob", SWOB_ENDPOINT],
    ] as const) {
      const k = roundCase(network, endpoint);
      const sc = await roundCheck(k.get, noSleep, k.c);
      assert.ok(k.calls.length > 0, network);
      for (const u of k.calls) assert.equal(new URL(u).hostname, NETWORK_PLANS[network]!.host);
      assert.ok(
        sc.anchors.every((a) => a.why === "no_data"),
        network,
      );
    }
  });
});

describe("A27 review 7: the SLF period check runs before any request (the tool's own refusal)", () => {
  for (const tail of [
    "period_in_days=7",
    "period_in_days=1",
    "period_in_days=3&x=1",
    "period_in_days=30",
  ])
    it(`an slf-imis endpoint ending in ${tail}: roundCheck refuses naming period_in_days=3, zero fetches`, async () => {
      const endpoint = slfImisEndpointFor("WFJ2").replace(/period_in_days=3$/, tail);
      assert.notEqual(endpoint, slfImisEndpointFor("WFJ2"));
      const k = roundCase("slf-imis", endpoint);
      await assert.rejects(roundCheck(k.get, noSleep, k.c), (err: unknown) => {
        assert.ok(err instanceof Refused, `a Refused, got ${String(err)}`);
        assert.ok(err.message.includes("period_in_days=3"), err.message);
        return true;
      });
      assert.deepEqual(k.calls, [], "no request");
    });
});

describe("A27 review 5: attach dispatches on the plan's check like price (each of the seven networks)", () => {
  it("a priced file of every network in NETWORK_PLANS passes create-check and attaches offline (exit 0, no request)", async () => {
    const done: string[] = [];
    const one = async (g: Priced, network: string): Promise<void> => {
      assert.equal(g.json.station.network, network);
      const { res, fetched } = await createCheck(g);
      assert.equal(fetched, 0);
      if (!res.ok) assert.fail(`${network}: create-check ok: false (${res.reason})`);
      writeRecord(g);
      const a = await attach(g);
      assert.equal(a.code, 0, `${network}: attach\n${a.all}`);
      done.push(network);
    };
    for (const [network, mk] of PRICERS) await one(await priced(mk()), network);
    // lwd-smet (docs/oracle.md §20.23): a gzip body, so it has its own tests (pricing/lwd-smet.test.ts); covered here
    await one(await priced(lwdSc()), "lwd-smet");
    const legacy: [number, string][] = [
      [0, "nrcs-snotel"],
      [1, "jma-amedas"],
      [2, "nwac"],
    ];
    for (const [i, network] of legacy) {
      const L = LEGACY[i]!;
      const e = makeEnv(legacyHistory(), L.sources);
      const sc = L.sc();
      const r = await runPrice(e, sc, L.extra);
      assert.equal(r.code, 0, r.all);
      await one(pricingOf(e, sc), network);
    }
    // lwd-bayern (docs/oracle.md §20.24) and arpav (§20.25) are consent-gated and behind the request ledger, and
    // bc-asws and swob-bc-tran (§20.26, §20.27) use the same generic round check as eccc-swob: their plans, URLs,
    // readers, ledger and round checks on real bodies are covered in a27-lwd-bayern.test.ts, arpav.test.ts and
    // a27-bc.test.ts; a full priced file of them is not built here (open gap, see docs/pricing.md). meteofrance-obs
    // (§20.22) is keyed and in metres: its plan has no units, so the pricing tool refuses it and no priced file exists
    assert.deepEqual(
      [
        ...done,
        "lwd-bayern",
        "arpav",
        "bc-asws",
        "swob-bc-tran",
        "avalanche-canada",
        "meteofrance-obs",
      ].sort(),
      Object.keys(NETWORK_PLANS).sort(),
      "every plan covered",
    );
  });
});

describe("A27 review 6: frozen tables, anchored key patterns", () => {
  it("DEPTH_ONLY_NETWORKS, NETWORK_PLANS, each plan and each units array are frozen", () => {
    assert.ok(Object.isFrozen(DEPTH_ONLY_NETWORKS), "DEPTH_ONLY_NETWORKS");
    assert.ok(Object.isFrozen(NETWORK_PLANS), "NETWORK_PLANS");
    for (const [n, plan] of Object.entries(NETWORK_PLANS)) {
      assert.ok(Object.isFrozen(plan), `plan ${n}`);
      assert.ok(Object.isFrozen(plan.units), `units of ${n}`);
    }
  });
  it("every keyRe has no flags and is anchored ^...$", () => {
    for (const [n, plan] of Object.entries(NETWORK_PLANS)) {
      assert.equal(plan.keyRe.flags, "", `${n}: flags ${plan.keyRe.flags}`);
      assert.match(plan.keyRe.source, /^\^.*\$$/, `${n}: ${plan.keyRe.source}`);
    }
  });
});

describe("§20.23, §20.25: consent networks priced end to end through the shared request ledger", () => {
  for (const [name, mk] of [
    ["arpav", arpSc],
    ["lwd-smet", lwdSc],
  ] as const) {
    it(`${name}: a normal run prices OPEN from real anchors (every anchor has data) and records its key in the ledger`, async () => {
      const g = await priced(mk());
      assert.equal(g.json.station.network, name);
      assert.ok(!g.json.blocks.some((b) => b.code === "rate_limited"));
      assert.match(readFileSync(g.e.ledger, "utf8"), new RegExp(`"${name}:`));
    });
    it(`${name}: a second run 10 minutes later is rate_limited: no station request, the block carries the network label`, async () => {
      const g = await priced(mk());
      const later = mk({ nowMs: g.sc.nowMs + 10 * 60_000 });
      const r = await price(g.e, later);
      assert.notEqual(r.code, 0, r.all);
      assert.equal(r.st.length, 0, "no station request");
      const p = pricingOf(g.e, later);
      const block = p.json.blocks.find((b) => b.code === "rate_limited");
      assert.ok(block !== undefined, "rate_limited block");
      assert.ok(block.text.startsWith(`${name} request limit:`), block.text);
    });
  }
});
