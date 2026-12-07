// docs/oracle.md §18.4 "Selection limits in create-market (SPEC §6.5; replaces the
// 2026-12-01 limits)" and SPEC §6.5:
// --storm-id (required; A.3 `REGIONCODE-YYYYMMDD-short`, its region code = the source's region's code);
// "open" = on-chain status not Finalized (a void ends Finalized too). After step 11 every check runs and
// every failure is listed:
// - resort point = the source entry's resort_lat/resort_lon, else that source's display.yaml lat/lon;
//   neither → refused. Distances: haversine, R = 6371 km.
// - area: refused if 2 or more open markets have resort points within 150 km (inclusive) of the new one
//   (`refused: area: 2 open markets within 150 km: <ids with km>`);
// - storm: refused if 2 or more open markets carry the same storm_id in their admin records (records
//   without storm_id never match);
// - overall: refused at MAX_OPEN_MARKETS = 12 open (oracle/src/admin/limits.ts);
// - spacing: refused if an open market's resort point is < 15 km away (`refused: spacing: market <n>
//   (<resort>) is <x.y> km away (minimum 15 km)`), or it settles on the same source id, or on a source with
//   the same station.station_id;
// - --owner-exception "<reason>" (1–200 chars, no control/format chars) overrides any of them; the summary
//   prints each overridden check; the record stores owner_exception {reason, overrode: [...]};
// - a resume of the exact same creation skips the checks (storm id must match; an earlier exception kept);
// - unreadable records or market accounts, or an open market whose source is not in sources.yaml → refused;
// - the summary prints the open count overall, within 150 km, for the storm, and the nearest open market
//   with its distance.
// Run end to end with FakeChain so the tests do not depend on where the tool implements each check.
//
// The tool reads display.yaml from `--display <path>` (default oracle/display.yaml; the spec names no
// flag). Every run here passes it.
// Review rulings (2026-12-02): spacing refuses at < 15 km (exactly 15.0 km is allowed); the area
// counts <= 150 km; the storm refusal names the storm and the market ids; the overall, same-source and
// same-station refusals name the ids; a storm record whose market is not on chain does not count;
// owner_exception.overrode names are area|storm|overall|spacing|same_source|same_station.
// §20.12a (corrected 2026-12-03): the 5-day trading length is a guideline: a warning only, never a failure, and
// never in owner_exception.overrode; a resume is not re-checked.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parse as parseYaml, stringify as toYaml } from "yaml";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import { createAdminChain } from "../../../src/admin/shared.ts";
import { lockHash } from "../../../src/sources.ts";
import { createCoder, loadIdl } from "../../../../services/common/src/idl.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  ADMIN_FIXTURES,
  FakeChain,
  G1,
  IDL_PATH,
  PROGRAM_ID,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  type RunResult,
} from "../../helpers/admin.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { autoDoc, lockOf } from "../../helpers/auto-sources.ts";

const roles = makeRoles("admin-selection-keys");
const ADMIN = roles.admin.keypair.publicKey;
const WS = G1.windowStart;
const DAY = 86_400n;
const STORM = "ALPS-20261203-zermatt";
const REASON = "Owner approved: two separate storm cells over the Valais";

// ---------------------------------------------------------------- geometry (SPEC: haversine, R = 6371)

type Pt = readonly [number, number];
const R_KM = 6371;
const KM_PER_DEG = (R_KM * Math.PI) / 180;
const rad = (d: number) => (d * Math.PI) / 180;
/** Haversine, asin form. */
function havAsin(a: Pt, b: Pt): number {
  const s =
    Math.sin(rad(b[0] - a[0]) / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.sqrt(s));
}
/** Haversine, atan2 form (an implementation may use either). */
function havAtan(a: Pt, b: Pt): number {
  const s =
    Math.sin(rad(b[0] - a[0]) / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * R_KM * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}
function nextDown(x: number): number {
  const f = new Float64Array([x]);
  const u = new BigUint64Array(f.buffer);
  u[0] = x > 0 ? u[0]! - 1n : u[0]! + 1n;
  return f[0]!;
}
/** The point `km` due north of `base` (same meridian). */
const north = (base: Pt, km: number): Pt => [base[0] + km / KM_PER_DEG, base[1]];
/** A point due north whose distance is `km` up to float noise and never above it in either form. */
function exactlyNorth(base: Pt, km: number): Pt {
  let lat = base[0] + km / KM_PER_DEG;
  for (let i = 0; i < 256; i++) {
    const p: Pt = [lat, base[1]];
    if (havAsin(base, p) <= km && havAtan(base, p) <= km) return p;
    lat = nextDown(lat);
  }
  throw new Error("test: no float point at the boundary");
}

function nextUp(x: number): number {
  const f = new Float64Array([x]);
  const u = new BigUint64Array(f.buffer);
  u[0] = x >= 0 ? u[0]! + 1n : u[0]! - 1n;
  return f[0]!;
}
/** A point due north whose distance is `km` up to float noise and never below it in either form. */
function atLeastNorth(base: Pt, km: number): Pt {
  let lat = base[0] + km / KM_PER_DEG;
  for (let i = 0; i < 256; i++) {
    const p: Pt = [lat, base[1]];
    if (havAsin(base, p) >= km && havAtan(base, p) >= km) return p;
    lat = nextUp(lat);
  }
  throw new Error("test: no float point at the boundary");
}

/** Resort point of the new market's source 7 (Zermatt; resort_lat/resort_lon of the admin fixture). */
const ZERMATT: Pt = [46.0207, 7.7491];
/** Fixture points (b): Niseko Moiwa and Niseko Grand Hirafu, about 7.8 km apart. */
const MOIWA: Pt = [42.8727, 140.604];
const NISEKO: Pt = [42.8626, 140.6989];
/** Far from Zermatt and from each other (South Atlantic band, 2° of latitude apart). */
const far = (i: number): Pt => [-40 + 2 * i, -20];

// ---------------------------------------------------------------- generated fixture world

type Obj = Record<string, unknown>;
interface Gen {
  id: number;
  resort: string;
  region?: string;
  /** resort_lat/resort_lon in sources.yaml */
  point?: Pt;
  /** lat/lon in display.yaml */
  display?: Pt;
  /** a D21 twin of source 7: same station_id ZER, station and resort at `point` */
  zerTwin?: boolean;
}
const FIXTURE_SOURCES = parseYaml(readFileSync(join(ADMIN_FIXTURES, "sources.yaml"), "utf8")) as {
  version: number;
  sources: Obj[];
};
const fixtureEntry = (id: number): Obj =>
  structuredClone(FIXTURE_SOURCES.sources.find((e) => e["id"] === id)!);

function genEntry(g: Gen): Obj {
  if (g.zerTwin === true) {
    const e = fixtureEntry(7);
    const p = g.point!;
    e["id"] = g.id;
    e["key"] = `zer-twin-${g.id}`;
    e["resort"] = g.resort;
    e["region"] = g.region ?? "Alps";
    e["resort_lat"] = p[0];
    e["resort_lon"] = p[1];
    const st = e["station"] as Obj;
    st["lat"] = p[0];
    st["lon"] = p[1];
    st["distance_km"] = 0;
    delete e["backup_id"];
    e["fixtures"] = `oracle/fixtures/zer-twin-${g.id}`;
    return e;
  }
  // a hand-read resort report (clone of fixture source 30: UTC-midnight days, mm)
  const e = fixtureEntry(30);
  const hex = g.id.toString(16).padStart(64, "0");
  e["id"] = g.id;
  e["key"] = `gen-${g.id}`;
  e["resort"] = g.resort;
  e["region"] = g.region ?? "Alps";
  e["name"] = `${g.resort} daily snow report`;
  e["url"] = `https://example.org/gen/${g.id}`;
  e["listing"] = {
    url: `https://example.org/gen/${g.id}`,
    quote: "New snow (daily)",
    snapshot_sha256: hex,
  };
  e["endpoint"] = `https://example.org/api/gen-${g.id}.json`;
  if (g.point !== undefined) {
    e["resort_lat"] = g.point[0];
    e["resort_lon"] = g.point[1];
  }
  return e;
}

const REGIONS_TEXT = [
  "regions:",
  "  - name: Alps",
  "    code: ALPS",
  '    season: { from: "11-01", to: "04-30" }',
  "  - name: Rockies",
  "    code: ROCKIES",
  '    season: { from: "11-01", to: "04-30" }',
  "  - name: Japan",
  "    code: JAPAN",
  '    season: { from: "11-01", to: "04-30" }',
  "  - name: Testland",
  "    code: TESTLAND",
  "",
].join("\n");

function writeWorld(
  dir: string,
  gens: Gen[],
): { sources: string; display: string; regions: string } {
  // rule (§20.14 note): new markets need an auto source. These tests are about the selection
  // limits, so every manual entry of the world (fixture 7/8, the generated resorts and ZER twins) is its auto twin
  // (same id, name, url, day: the rules text and the limits are unchanged).
  const doc = autoDoc({
    version: 1,
    sources: [...FIXTURE_SOURCES.sources.map((e) => structuredClone(e)), ...gens.map(genEntry)],
  });
  const entries: Record<string, { sha256: string; parser_hash: string | null }> = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    if (e["settlement"] !== "manual") continue; // auto entries are not used here and keep their own lock in helpers
    entries[String(e["id"])] = { sha256: lockHash(e), parser_hash: null };
  }
  // keep the auto entries of the fixture locked exactly as writeAdminSources does
  for (const e of doc.sources) {
    if (e["settlement"] === "manual") continue;
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = {
      sha256: lockHash(e),
      parser_hash: sha256Canon(e["parser"]),
    };
  }
  const sources = join(dir, "sources.yaml");
  writeFileSync(sources, toYaml(doc));
  writeFileSync(join(dir, "sources.lock.json"), JSON.stringify({ version: 1, entries }));
  const disp: Record<string, Obj> = {};
  for (const g of gens) {
    if (g.display === undefined) continue;
    disp[String(g.id)] = {
      name: `${g.resort} daily snow report`,
      url: `https://example.org/gen/${g.id}`,
      field_label: "New snow (daily)",
      place: g.resort,
      region: g.region ?? "Alps",
      lat: g.display[0],
      lon: g.display[1],
      elevation_m: 1500,
      units_hint: "metric",
    };
  }
  const display = join(dir, "display.yaml");
  writeFileSync(display, toYaml({ version: 1, sources: disp }));
  const regions = join(dir, "regions.yaml");
  writeFileSync(regions, REGIONS_TEXT);
  return { sources, display, regions };
}
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
const sha256Canon = (v: unknown) => createHash("sha256").update(canon(v), "utf8").digest("hex");

// ---------------------------------------------------------------- env

/** The new market: source 7 (Zermatt, G1 window) unless `newMarket` names a generated source. */
interface NewMarket {
  source: number;
  resort: string;
  start: string;
  end: string;
}
/** Generated sources use source 30's UTC-midnight days. */
const genWindow = (source: number, resort: string): NewMarket => ({
  source,
  resort,
  start: "2026-12-03 00:00",
  end: "2026-12-06 00:00",
});

interface Env {
  rec: string;
  dir: string;
  chain: FakeChain;
  argv: () => string[];
  run: (
    extra?: string[],
    o?: { answers?: (string | null)[]; isTTY?: boolean },
  ) => Promise<RunResult>;
}
function env(
  o: {
    storm?: string | null;
    open?: MarketAccount[];
    records?: Record<string, unknown>[];
    now?: bigint;
    gens?: Gen[];
    newMarket?: NewMarket;
  } = {},
): Env {
  const d = makeTmpDir("admin-selection");
  const w = writeWorld(d, o.gens ?? []);
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
  mkdirSync(join(rec, "markets"), { recursive: true });
  for (const r of o.records ?? [])
    writeFileSync(
      join(rec, "markets", `${String(r["market_id"])}.json`),
      `${JSON.stringify(r, null, 2)}\n`,
    );
  const c = new FakeChain(chainConfig(roles, { next_market_id: 123n }), o.now ?? WS - DAY);
  for (const m of o.open ?? []) c.putMarket(m);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const nm = o.newMarket ?? {
    source: 7,
    resort: "Zermatt",
    start: G1.windowStartLocal,
    end: G1.windowEndLocal,
  };
  const flags = [
    "--config",
    cfg,
    "--idl",
    IDL_PATH,
    "--sources",
    w.sources,
    "--display",
    w.display,
    "--records-dir",
    rec,
    "--regions",
    w.regions,
    "--admin-key",
    roles.admin.path,
    "--source",
    String(nm.source),
    "--resort",
    nm.resort,
    "--window-start",
    nm.start,
    "--window-end",
    nm.end,
    "--threshold-mm",
    "250",
    "--market-id",
    "next",
    "--opening-p-bps",
    "5000",
    "--low-confidence",
    "false",
    "--seed",
    "100000000",
    ...(o.storm === null ? [] : ["--storm-id", o.storm ?? STORM]),
  ];
  return {
    rec,
    dir: d,
    chain: c,
    argv: () => [...flags],
    run: (extra = [], ro = {}) =>
      runTool(runCreateMarket, [...flags, ...extra], {
        chain: c,
        answers: ro.answers ?? [],
        isTTY: ro.isTTY ?? true,
      }),
  };
}

/** An existing market on generated source `source` (window 30 days later: never overlaps). */
function mk(
  id: bigint,
  source: number,
  resort: string,
  status: MarketAccount["status"] = "Trading",
  over: Partial<MarketAccount> = {},
): MarketAccount {
  return makeMarket({
    market_id: id,
    source_id: source,
    resort,
    window_start: WS + 30n * DAY,
    window_end: WS + 33n * DAY,
    status,
    ...over,
  });
}
/** n open markets far from everything, on generated sources 500.. (ids from `firstId`). */
function farOpen(n: number, firstId = 70): { gens: Gen[]; open: MarketAccount[] } {
  const gens: Gen[] = [];
  const open: MarketAccount[] = [];
  for (let i = 0; i < n; i++) {
    gens.push({ id: 500 + i, resort: `Faraway${i}`, point: far(i) });
    open.push(mk(BigInt(firstId + i), 500 + i, `Faraway${i}`));
  }
  return { gens, open };
}
/** An admin market record (§18.6 shape, the fields the checks read). */
const record = (id: number, storm: string | null, source = 1): Record<string, unknown> => ({
  kind: "pow.create-market/1",
  market_id: String(id),
  state: "seeded",
  inputs: {
    source_id: source,
    resort: "Somewhere",
    ...(storm === null ? {} : { storm_id: storm }),
    seed: "100000000",
  },
});
/** Two open far markets (60, 61) both recorded with STORM: the per-storm limit is reached. */
function stormPair(storm = STORM): {
  gens: Gen[];
  open: MarketAccount[];
  records: Record<string, unknown>[];
} {
  const gens: Gen[] = [
    { id: 600, resort: "Stormone", point: far(10) },
    { id: 601, resort: "Stormtwo", point: far(11) },
  ];
  return {
    gens,
    open: [mk(60n, 600, "Stormone"), mk(61n, 601, "Stormtwo")],
    records: [record(60, storm, 600), record(61, storm, 601)],
  };
}

const created = (e: Env) => join(e.rec, "markets", "123.json");
function refusedRun(e: Env, r: RunResult, frag?: string): string {
  assert.equal(r.code, 2, r.all);
  const line = refusedLine(r);
  if (frag !== undefined) assert.ok(r.all.includes(frag), `"${frag}" not in:\n${r.all}`);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
  assert.equal(existsSync(created(e)), false, "no record written");
  return line;
}
function okRun(e: Env, r: RunResult): void {
  assert.equal(r.code, 0, r.all);
  assert.equal(e.chain.sends.length, 2, "create + seed sent");
}
const yes = { answers: ["yes"] as (string | null)[] };
const dry = { isTTY: false };
const lines = (r: RunResult) => r.all.split("\n");

const OVERRIDE_NAMES = ["area", "storm", "overall", "spacing", "same_source", "same_station"];
/** owner_exception.overrode of the new market's record, sorted; every entry one of OVERRIDE_NAMES. */
function overrodeNames(path: string): string[] {
  const x = readJson(path)["owner_exception"] as Record<string, unknown>;
  const list = x["overrode"];
  assert.ok(Array.isArray(list), `overrode is not a list: ${JSON.stringify(x)}`);
  for (const v of list)
    assert.ok(OVERRIDE_NAMES.includes(v as string), `unknown name ${JSON.stringify(v)}`);
  assert.equal(new Set(list).size, list.length, `duplicate names: ${JSON.stringify(list)}`);
  return [...(list as string[])].sort();
}
const overrodeCategories = (e: Env): string[] => overrodeNames(created(e));

// ---------------------------------------------------------------- geometry self-check

describe("test geometry (haversine, R = 6371 km)", () => {
  it("the boundary point is 150 km from Zermatt up to float noise, never above", () => {
    const p = exactlyNorth(ZERMATT, 150);
    assert.ok(Math.abs(havAsin(ZERMATT, p) - 150) < 1e-9);
    assert.ok(Math.abs(havAtan(ZERMATT, p) - 150) < 1e-9);
  });
  it("the 15 km point is 15 km from Zermatt up to float noise, never below", () => {
    const p = atLeastNorth(ZERMATT, 15);
    assert.ok(Math.abs(havAsin(ZERMATT, p) - 15) < 1e-9);
    assert.ok(havAsin(ZERMATT, p) >= 15 && havAtan(ZERMATT, p) >= 15);
  });
  it("Moiwa–Niseko (fixture points) is 7.8 km", () => {
    assert.equal(havAsin(MOIWA, NISEKO).toFixed(1), "7.8");
  });
});

// ---------------------------------------------------------------- --storm-id (still valid)

describe("--storm-id: required, A.3 format, region code of the source (§18.4)", () => {
  it("missing --storm-id is refused (exit 2, nothing sent)", async () => {
    const e = env({ storm: null });
    assert.equal((await e.run([], yes)).code, 2);
    assert.equal(e.chain.sends.length, 0);
  });
  it(`${STORM} (ALPS = the region code of source 7, region Alps) is accepted`, async () => {
    const e = env();
    const r = await e.run([], yes);
    okRun(e, r);
    assert.equal((readJson(created(e))["inputs"] as Record<string, unknown>)["storm_id"], STORM);
  });
  for (const id of [
    "ALPS-20261203-a",
    "ALPS-20261203-abcdefghij123456", // 16 characters
    "ALPS-20280229-x", // 2028-02-29 exists
  ]) {
    it(`${id} is accepted`, async () => {
      const e = env({ storm: id });
      const r = await e.run(["--dry-run"], dry);
      assert.equal(r.code, 0, r.all);
    });
  }
  // §20.12 (amended 2026-12-02): any well-formed code is accepted for any region; a known region
  // with a code other than its own only warns.
  for (const [label, id, code] of [
    ["another region's code (ROCKIES)", "ROCKIES-20261203-zermatt", "ROCKIES"],
    ["a code no region has (XX)", "XX-20261203-zermatt", "XX"],
    ["a new code (PYR)", "PYR-20261203-zermatt", "PYR"],
    ["a 16-character code", "ABCDEFGHIJKLMNOP-20261203-zermatt", "ABCDEFGHIJKLMNOP"],
  ] as const) {
    it(`§20.12: --storm-id with ${label} is accepted and prints the code warning`, async () => {
      const e = env({ storm: id });
      const r = await e.run(["--dry-run"], { isTTY: false });
      assert.equal(r.code, 0, r.all);
      assert.ok(
        [...r.out, ...r.err].includes(
          `warning: storm_id code ${code} differs from region Alps code ALPS`,
        ),
        r.all,
      );
    });
  }
  it("§20.12: the region's own code prints no code warning", async () => {
    const e = env();
    const r = await e.run(["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
    assert.ok(!r.all.includes("warning: storm_id code"), r.all);
  });
  for (const [label, id] of [
    ["a 1-character code", "A-20261203-zermatt"],
    ["a 17-character code", "ABCDEFGHIJKLMNOPQ-20261203-zermatt"],
    ["a lowercase region code", "alps-20261203-zermatt"],
    ["an uppercase short part", "ALPS-20261203-Zermatt"],
    ["a short part of 17 characters", "ALPS-20261203-abcdefghij1234567"],
    ["an empty short part", "ALPS-20261203-"],
    ["a short part with a hyphen", "ALPS-20261203-zer-matt"],
    ["a short part with an underscore", "ALPS-20261203-zer_matt"],
    ["an impossible date (2026-13-03)", "ALPS-20261303-zermatt"],
    ["an impossible date (2027-02-29)", "ALPS-20270229-zermatt"],
    ["a 7-digit date", "ALPS-2026120-zermatt"],
    ["underscores as separators", "ALPS_20261203_zermatt"],
    ["a trailing space", "ALPS-20261203-zermatt "],
    ["a zero-width character", "ALPS-20261203-zer​matt"],
    ["an empty value", ""],
  ] as const) {
    it(`--storm-id with ${label} is refused`, async () => {
      const e = env({ storm: id });
      refusedRun(e, await e.run([], yes));
    });
  }
});

// ---------------------------------------------------------------- the 2026-12-01 limits are gone

describe("the 2026-12-01 limits no longer apply (replaced 2026-12-02)", () => {
  it("3 open markets overall (far away, no storm) → allowed (the old cap was 3)", async () => {
    const f = farOpen(3);
    const e = env({ gens: f.gens, open: f.open });
    okRun(e, await e.run([], yes));
  });
  it("one open market already recorded with the same storm → allowed (the old rule was one per storm)", async () => {
    const e = env({
      gens: [{ id: 600, resort: "Stormone", point: far(10) }],
      open: [mk(60n, 600, "Stormone")],
      records: [record(60, STORM, 600)],
    });
    okRun(e, await e.run([], yes));
  });
});

// ---------------------------------------------------------------- open = not Finalized

describe("open = on-chain status not Finalized", () => {
  for (const s of ["Created", "Trading", "Proposed", "Disputed"] as const) {
    it(`a ${s} market 5 km away counts as open (spacing refuses)`, async () => {
      const e = env({
        gens: [{ id: 501, resort: "Nearby", point: north(ZERMATT, 5) }],
        open: [mk(50n, 501, "Nearby", s)],
      });
      refusedRun(e, await e.run([], yes), "spacing");
    });
  }
  for (const outcome of ["Yes", "No", "Void"] as const) {
    it(`a Finalized (${outcome}) market 5 km away is not open → allowed`, async () => {
      const e = env({
        gens: [{ id: 501, resort: "Nearby", point: north(ZERMATT, 5) }],
        open: [mk(50n, 501, "Nearby", "Finalized", { outcome })],
      });
      okRun(e, await e.run([], yes));
    });
  }
});

// ---------------------------------------------------------------- §18.4 (2026-12-03): what counts for which limit

// docs/oracle.md §18.4: for the COUNT limits (per
// area, per storm, overall) a market counts only while it is `Trading` and chain time < its window_end; for minimum
// spacing and same source/station every market not yet `Finalized` still counts.
describe("§18.4 count limits count only Trading markets before window_end; spacing and same station count all", () => {
  const NOW = WS - DAY; // env's default chain time
  const ended = (id: bigint, source: number, resort: string): MarketAccount =>
    mk(id, source, resort, "Trading", { window_start: NOW - 3n * DAY, window_end: NOW - 3_600n });
  const notCounting: [string, (id: bigint, source: number, resort: string) => MarketAccount][] = [
    ["Proposed", (id, s, r) => mk(id, s, r, "Proposed")],
    ["Disputed", (id, s, r) => mk(id, s, r, "Disputed")],
    ["Created", (id, s, r) => mk(id, s, r, "Created")],
    ["Trading with an ended window", ended],
  ];
  for (const [label, make] of notCounting) {
    it(`overall: 11 Trading + 1 ${label} → allowed (the 12th does not count)`, async () => {
      const f = farOpen(12);
      f.open[11] = make(81n, 511, "Faraway11");
      const e = env(f);
      okRun(e, await e.run([], yes));
    });
    it(`area: 1 Trading + 1 ${label} within 150 km → allowed`, async () => {
      const gens: Gen[] = [20, 80].map((km, i) => ({
        id: 510 + i,
        resort: `Area${i}`,
        point: north(ZERMATT, km),
      }));
      const open = [mk(50n, 510, "Area0"), make(51n, 511, "Area1")];
      const e = env({ gens, open });
      okRun(e, await e.run([], yes));
    });
    it(`per storm: 1 Trading + 1 ${label} with the same storm_id → allowed`, async () => {
      const f = stormPair();
      f.open[1] = make(61n, 601, "Stormtwo");
      const e = env(f);
      okRun(e, await e.run([], yes));
    });
    it(`spacing: a ${label} market 5 km away still refuses`, async () => {
      const e = env({
        gens: [{ id: 501, resort: "Nearby", point: north(ZERMATT, 5) }],
        open: [make(50n, 501, "Nearby")],
      });
      refusedRun(e, await e.run([], yes), "spacing");
    });
    it(`same station: a ${label} market on a D21 twin of source 7 (station ZER, 40 km away) still refuses`, async () => {
      const e = env({
        gens: [{ id: 520, resort: "Zertwin", point: north(ZERMATT, 40), zerTwin: true }],
        open: [make(50n, 520, "Zertwin")],
      });
      const r = await e.run([], yes);
      refusedRun(e, r);
      assert.match(r.all, /station/i, r.all);
    });
  }
  it("control: 12 Trading before window_end still refuse overall", async () => {
    refusedRun(env(farOpen(12)), await env(farOpen(12)).run([], yes));
  });
});

// ---------------------------------------------------------------- resort point

describe("resort point: resort_lat/resort_lon, else display.yaml lat/lon, else refused", () => {
  it("an open market whose source has only a display.yaml point 5 km away → spacing refuses", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Displayonly", display: north(ZERMATT, 5) }],
      open: [mk(50n, 501, "Displayonly")],
    });
    refusedRun(e, await e.run([], yes), "spacing");
  });
  it("resort_lat/lon wins over display.yaml: resort point 500 km away, display point 5 km → allowed", async () => {
    const e = env({
      gens: [
        { id: 501, resort: "Splitpoint", point: north(ZERMATT, 500), display: north(ZERMATT, 5) },
      ],
      open: [mk(50n, 501, "Splitpoint")],
    });
    okRun(e, await e.run([], yes));
  });
  it("resort_lat/lon wins over display.yaml: resort point 5 km away, display point 500 km → refused", async () => {
    const e = env({
      gens: [
        { id: 501, resort: "Splitpoint", point: north(ZERMATT, 5), display: north(ZERMATT, 500) },
      ],
      open: [mk(50n, 501, "Splitpoint")],
    });
    refusedRun(e, await e.run([], yes), "spacing");
  });
  it("an open market whose source has neither point → refused", async () => {
    const e = env({ gens: [{ id: 501, resort: "Nowhere" }], open: [mk(50n, 501, "Nowhere")] });
    refusedRun(e, await e.run([], yes));
  });
  it("a Finalized market whose source has neither point is ignored → allowed", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Nowhere" }],
      open: [mk(50n, 501, "Nowhere", "Finalized", { outcome: "No" })],
    });
    okRun(e, await e.run([], yes));
  });
  it("the new market's source with neither point → refused even with nothing open", async () => {
    const e = env({ gens: [{ id: 501, resort: "Nowhere" }], newMarket: genWindow(501, "Nowhere") });
    refusedRun(e, await e.run([], yes));
  });
  it("the new market's source with neither point → refused in --dry-run too", async () => {
    const e = env({ gens: [{ id: 501, resort: "Nowhere" }], newMarket: genWindow(501, "Nowhere") });
    refusedRun(e, await e.run(["--dry-run"], dry));
  });
  it("the new market's source with only a display.yaml point works (allowed)", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Displayonly", display: north(ZERMATT, 300) }],
      newMarket: genWindow(501, "Displayonly"),
    });
    okRun(e, await e.run([], yes));
  });
  it("the new market's display.yaml point is used for its area (2 open within 150 km of it → refused)", async () => {
    const base = north(ZERMATT, 300);
    const e = env({
      gens: [
        { id: 501, resort: "Displayonly", display: base },
        { id: 502, resort: "Aone", point: north(base, 20) },
        { id: 503, resort: "Atwo", point: north(base, 60) },
      ],
      open: [mk(50n, 502, "Aone"), mk(51n, 503, "Atwo")],
      newMarket: genWindow(501, "Displayonly"),
    });
    refusedRun(e, await e.run([], yes), "area");
  });
});

// ---------------------------------------------------------------- per area (≤ 2 open within 150 km)

describe("per area: refused when 2 or more open markets are within 150 km", () => {
  const near = (kms: number[], exact = false): { gens: Gen[]; open: MarketAccount[] } => ({
    gens: kms.map((km, i) => ({
      id: 510 + i,
      resort: `Area${i}`,
      point: exact && km === 150 ? exactlyNorth(ZERMATT, 150) : north(ZERMATT, km),
    })),
    open: kms.map((_, i) => mk(BigInt(50 + i), 510 + i, `Area${i}`)),
  });
  it("1 open within 150 km (80 km) → allowed, record has no owner_exception", async () => {
    const e = env(near([80]));
    okRun(e, await e.run([], yes));
    assert.equal(readJson(created(e))["owner_exception"], undefined);
  });
  it("2 open within 150 km (20, 149 km) → refused: area: 2 open markets within 150 km, ids with km", async () => {
    const e = env(near([20, 149]));
    refusedRun(e, await e.run([], yes), "refused: area: 2 open markets within 150 km:");
    const line = lines(await e.run([], yes)).find((l) => l.includes("area:"))!;
    for (const [id, km] of [
      ["50", "20"],
      ["51", "149"],
    ])
      assert.match(line, new RegExp(`\\b${id}\\b[^,;]*\\b${km}(\\.\\d+)?\\s?km`), line);
  });
  it('3 open within 150 km → refused ("2 or more")', async () => {
    const e = env(near([20, 80, 120]));
    refusedRun(e, await e.run([], yes), "refused: area: 3 open markets within 150 km:");
  });
  it("boundary: the second market at exactly 150 km counts as within → refused", async () => {
    const e = env(near([20, 150], true));
    refusedRun(e, await e.run([], yes), "refused: area: 2 open markets within 150 km:");
  });
  it("just outside: the second market at 150.05 km is not within → allowed", async () => {
    const e = env(near([20, 150.05]));
    okRun(e, await e.run([], yes));
  });
  it("a Finalized market within 150 km does not count (1 open + 1 Finalized → allowed)", async () => {
    const n = near([20, 100]);
    n.open[1] = mk(51n, 511, "Area1", "Finalized", { outcome: "Yes" });
    const e = env(n);
    okRun(e, await e.run([], yes));
  });
  it("markets in another area do not count (1 near + 5 far → allowed)", async () => {
    const n = near([80]);
    const f = farOpen(5);
    const e = env({ gens: [...n.gens, ...f.gens], open: [...n.open, ...f.open] });
    okRun(e, await e.run([], yes));
  });
  it("an open market counted by its display.yaml point (no resort_lat) → refused", async () => {
    const n = near([20]);
    n.gens.push({ id: 519, resort: "Areadisp", display: north(ZERMATT, 120) });
    n.open.push(mk(59n, 519, "Areadisp"));
    const e = env(n);
    refusedRun(e, await e.run([], yes), "refused: area: 2 open markets within 150 km:");
  });
});

// ---------------------------------------------------------------- per storm (≤ 2 open)

describe("per storm: refused when 2 or more open markets carry the same storm_id in their records", () => {
  it("2 open markets recorded with the same storm → refused (exit 2, nothing sent)", async () => {
    const e = env(stormPair());
    const r = await e.run([], yes);
    refusedRun(e, r, "refused: storm:");
    const line = lines(r).find((l) => l.startsWith("refused: storm:"))!;
    assert.ok(line.includes(STORM), `storm id not named: ${line}`);
    assert.match(line, /\b60\b/, line);
    assert.match(line, /\b61\b/, line);
  });
  it("a storm record whose market is not on chain does not count (1 open + 1 missing → allowed)", async () => {
    const s = stormPair();
    s.open = [s.open[0]!];
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("two storm records whose markets are not on chain do not count → allowed", async () => {
    const s = stormPair();
    s.open = [];
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("2 recorded with the same storm, one of them Finalized → allowed", async () => {
    const s = stormPair();
    s.open[1] = mk(61n, 601, "Stormtwo", "Finalized", { outcome: "Void" });
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("2 open markets recorded with other storms → allowed", async () => {
    const s = stormPair("ALPS-20261204-other");
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("2 open markets with records without storm_id (pre-rule) → allowed", async () => {
    const s = stormPair();
    s.records = [record(60, null, 600), record(61, null, 601)];
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("one with the storm and one pre-rule record → allowed", async () => {
    const s = stormPair();
    s.records = [record(60, STORM, 600), record(61, null, 601)];
    const e = env(s);
    okRun(e, await e.run([], yes));
  });
  it("3 open with the same storm → refused", async () => {
    const s = stormPair();
    s.gens.push({ id: 602, resort: "Stormthree", point: far(12) });
    s.open.push(mk(62n, 602, "Stormthree"));
    s.records.push(record(62, STORM, 602));
    const e = env(s);
    const r = await e.run([], yes);
    refusedRun(e, r, "refused: storm:");
    const line = lines(r).find((l) => l.startsWith("refused: storm:"))!;
    assert.ok(line.includes(STORM), line);
    for (const id of ["60", "61", "62"]) assert.match(line, new RegExp(`\\b${id}\\b`), line);
  });
});

// ---------------------------------------------------------------- overall (≤ 12 open)

describe("overall: MAX_OPEN_MARKETS = 12 (oracle/src/admin/limits.ts)", () => {
  it("limits.ts exports MAX_OPEN_MARKETS = 12", async () => {
    const m = (await import("../../../src/admin/limits.ts")) as Record<string, unknown>;
    assert.equal(m["MAX_OPEN_MARKETS"], 12);
  });
  it("11 open → allowed", async () => {
    const f = farOpen(11);
    const e = env(f);
    okRun(e, await e.run([], yes));
  });
  it("12 open → refused (exit 2, nothing sent)", async () => {
    const f = farOpen(12);
    const e = env(f);
    const r = await e.run([], yes);
    refusedRun(e, r);
    const line = lines(r).find((l) => l.startsWith("refused: overall:"));
    assert.ok(line !== undefined, `no overall refusal:\n${r.all}`);
    assert.match(line, /\b12\b/, line);
    for (let id = 70; id < 82; id++) assert.match(line, new RegExp(`\\b${id}\\b`), line);
  });
  it("13 open → refused", async () => {
    const e = env(farOpen(13));
    refusedRun(e, await e.run([], yes));
  });
  it("11 open + 4 Finalized → allowed", async () => {
    const f = farOpen(15);
    for (let i = 11; i < 15; i++)
      f.open[i] = mk(BigInt(70 + i), 500 + i, `Faraway${i}`, "Finalized", { outcome: "No" });
    const e = env(f);
    okRun(e, await e.run([], yes));
  });
});

// ---------------------------------------------------------------- minimum spacing

describe("spacing: < 15 km, the same source id, or the same station_id → refused", () => {
  it("an open market 14.9 km away → refused: spacing: market 50 (Closeby) is 14.9 km away (minimum 15 km)", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Closeby", point: north(ZERMATT, 14.9) }],
      open: [mk(50n, 501, "Closeby")],
    });
    refusedRun(
      e,
      await e.run([], yes),
      "refused: spacing: market 50 (Closeby) is 14.9 km away (minimum 15 km)",
    );
  });
  it("an open market 0.5 km away → refused with 0.5 km", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Nextdoor", point: north(ZERMATT, 0.5) }],
      open: [mk(50n, 501, "Nextdoor")],
    });
    refusedRun(
      e,
      await e.run([], yes),
      "spacing: market 50 (Nextdoor) is 0.5 km away (minimum 15 km)",
    );
  });
  it("an open market at the same point (0.0 km) → refused", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Samespot", point: ZERMATT }],
      open: [mk(50n, 501, "Samespot")],
    });
    refusedRun(e, await e.run([], yes), "is 0.0 km away (minimum 15 km)");
  });
  it("an open market 15.1 km away → allowed", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Justfar", point: north(ZERMATT, 15.1) }],
      open: [mk(50n, 501, "Justfar")],
    });
    okRun(e, await e.run([], yes));
  });
  it("an open market exactly 15.0 km away → allowed (refused only below 15 km)", async () => {
    const e = env({
      gens: [{ id: 501, resort: "Boundary", point: atLeastNorth(ZERMATT, 15) }],
      open: [mk(50n, 501, "Boundary")],
    });
    okRun(e, await e.run([], yes));
  });
  it("two open markets too close → both listed", async () => {
    const e = env({
      gens: [
        { id: 501, resort: "Closeone", point: north(ZERMATT, 3) },
        { id: 502, resort: "Closetwo", point: north(ZERMATT, 9) },
      ],
      open: [mk(50n, 501, "Closeone"), mk(51n, 502, "Closetwo")],
    });
    const r = await e.run([], yes);
    refusedRun(e, r, "market 50 (Closeone) is 3.0 km away");
    assert.ok(r.all.includes("market 51 (Closetwo) is 9.0 km away"), r.all);
  });
  it("an open market on the same source id (7, later window) → refused", async () => {
    const e = env({ open: [mk(50n, 7, "Zermatt")] });
    const r = await e.run([], yes);
    refusedRun(e, r);
    assert.ok(
      lines(r).some((l) => l.startsWith("refused:") && /source/i.test(l) && /\b50\b/.test(l)),
      `no same-source refusal naming 50:\n${r.all}`,
    );
  });
  it("an open market on another source with the same station_id (ZER), 31 km away → refused", async () => {
    const e = env({
      gens: [{ id: 701, resort: "Zermatt", point: north(ZERMATT, 31), zerTwin: true }],
      open: [mk(50n, 701, "Zermatt")],
    });
    const r = await e.run([], yes);
    refusedRun(e, r);
    assert.match(r.all, /refused:[^\n]*\b50\b[^\n]*station[^\n]*\bZER\b/, r.all);
    assert.doesNotMatch(r.all, /km away/, "31 km: no distance refusal");
  });
  it("a Finalized market on the same source id is not open → allowed", async () => {
    const e = env({ open: [mk(50n, 7, "Zermatt", "Finalized", { outcome: "Yes" })] });
    okRun(e, await e.run([], yes));
  });
});

// ---------------------------------------------------------------- (b) Moiwa vs Niseko

describe("required case (b): Moiwa and Niseko never both open (fixture points, 7.8 km)", () => {
  const gens: Gen[] = [
    { id: 801, resort: "Moiwa", region: "Japan", point: MOIWA },
    { id: 802, resort: "Niseko", region: "Japan", point: NISEKO },
  ];
  it("Niseko open, new Moiwa → refused: spacing: market 50 (Niseko) is 7.8 km away (minimum 15 km)", async () => {
    const e = env({
      gens,
      open: [mk(50n, 802, "Niseko")],
      newMarket: genWindow(801, "Moiwa"),
      storm: "JAPAN-20261203-niseko",
    });
    refusedRun(
      e,
      await e.run([], yes),
      "refused: spacing: market 50 (Niseko) is 7.8 km away (minimum 15 km)",
    );
  });
  it("Moiwa open, new Niseko → refused the same way", async () => {
    const e = env({
      gens,
      open: [mk(50n, 801, "Moiwa")],
      newMarket: genWindow(802, "Niseko"),
      storm: "JAPAN-20261203-niseko",
    });
    refusedRun(
      e,
      await e.run([], yes),
      "spacing: market 50 (Moiwa) is 7.8 km away (minimum 15 km)",
    );
  });
  it("Niseko Finalized, new Moiwa → allowed", async () => {
    const e = env({
      gens,
      open: [mk(50n, 802, "Niseko", "Finalized", { outcome: "No" })],
      newMarket: genWindow(801, "Moiwa"),
      storm: "JAPAN-20261203-niseko",
    });
    okRun(e, await e.run([], yes));
  });
  it("Niseko open, new Moiwa with --owner-exception → created, overrode = [spacing]", async () => {
    const e = env({
      gens,
      open: [mk(50n, 802, "Niseko")],
      newMarket: genWindow(801, "Moiwa"),
      storm: "JAPAN-20261203-niseko",
    });
    okRun(e, await e.run(["--owner-exception", "Owner: split storm, west and east face"], yes));
    assert.deepEqual(overrodeCategories(e), ["spacing"]);
  });
});

// ---------------------------------------------------------------- every failure listed

/** Fails all four: area (20, 60, 100, 10 km), storm (60, 61), overall (12 open), spacing (10 km). */
function allFour(): { gens: Gen[]; open: MarketAccount[]; records: Record<string, unknown>[] } {
  const s = stormPair();
  const gens: Gen[] = [
    ...s.gens,
    { id: 520, resort: "Aone", point: north(ZERMATT, 20) },
    { id: 521, resort: "Atwo", point: north(ZERMATT, 60) },
    { id: 522, resort: "Athree", point: north(ZERMATT, 100) },
    { id: 523, resort: "Tooclose", point: north(ZERMATT, 10) },
  ];
  const open = [
    ...s.open,
    mk(52n, 520, "Aone"),
    mk(53n, 521, "Atwo"),
    mk(54n, 522, "Athree"),
    mk(55n, 523, "Tooclose"),
  ];
  const f = farOpen(6);
  return { gens: [...gens, ...f.gens], open: [...open, ...f.open], records: s.records };
}

describe("all checks run and every failure is listed", () => {
  it("area, storm, overall and spacing all fail → exit 2, each one listed", async () => {
    const e = env(allFour());
    const r = await e.run([], yes);
    refusedRun(e, r);
    assert.ok(r.all.includes("area: 4 open markets within 150 km"), r.all);
    assert.ok(r.all.includes("refused: storm:"), `storm not listed:\n${r.all}`);
    assert.ok(r.all.includes("market 55 (Tooclose) is 10.0 km away (minimum 15 km)"), r.all);
    assert.ok(
      lines(r).some((l) => /\b12\b/.test(l) && /open/i.test(l) && !/area/.test(l)),
      `overall (12 open) not listed:\n${r.all}`,
    );
  });
  it("--dry-run lists the same failures (exit 2)", async () => {
    const e = env(allFour());
    const r = await e.run(["--dry-run"], dry);
    refusedRun(e, r, "spacing");
    assert.ok(/area:/.test(r.all) && r.all.includes("refused: storm:"), r.all);
  });
});

// ---------------------------------------------------------------- --owner-exception

describe("--owner-exception overrides any check and is recorded (§18.4)", () => {
  const exceptionOf = (e: Env) =>
    readJson(created(e))["owner_exception"] as Record<string, unknown>;
  const cases: [string, () => Parameters<typeof env>[0], string[]][] = [
    [
      "area",
      () => ({
        gens: [20, 80, 120].map((km, i) => ({
          id: 510 + i,
          resort: `Area${i}`,
          point: north(ZERMATT, km),
        })),
        open: [0, 1, 2].map((i) => mk(BigInt(50 + i), 510 + i, `Area${i}`)),
      }),
      ["area"],
    ],
    ["storm", () => stormPair(), ["storm"]],
    ["overall", () => farOpen(12), ["overall"]],
    [
      "spacing",
      () => ({
        gens: [{ id: 501, resort: "Closeby", point: north(ZERMATT, 5) }],
        open: [mk(50n, 501, "Closeby")],
      }),
      ["spacing"],
    ],
    ["all four", () => allFour(), ["area", "overall", "spacing", "storm"]],
    // the same source (7) is also 0 km away and the same station (ZER)
    [
      "same source",
      () => ({ open: [mk(50n, 7, "Zermatt")] }),
      ["same_source", "same_station", "spacing"],
    ],
    [
      "same station (31 km away)",
      () => ({
        gens: [{ id: 701, resort: "Zermatt", point: north(ZERMATT, 31), zerTwin: true }],
        open: [mk(50n, 701, "Zermatt")],
      }),
      ["same_station"],
    ],
  ];
  for (const [label, setup, cats] of cases) {
    it(`overrides ${label}: created; record owner_exception {reason, overrode} lists exactly ${cats.join(", ")}`, async () => {
      const e = env(setup());
      const r = await e.run(["--owner-exception", REASON], yes);
      okRun(e, r);
      const x = exceptionOf(e);
      assert.equal(x["reason"], REASON);
      assert.deepEqual(Object.keys(x).sort(), ["overrode", "reason"]);
      assert.deepEqual(overrodeCategories(e), cats);
      assert.equal((readJson(created(e))["inputs"] as Record<string, unknown>)["storm_id"], STORM);
      assert.ok(r.all.includes(REASON), "reason printed");
    });
  }
  it("the summary prints each overridden check (all four)", async () => {
    const e = env(allFour());
    const r = await e.run(["--dry-run", "--owner-exception", REASON], dry);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.match(r.all, /exception/i);
    assert.match(r.all, /area/i);
    assert.ok(r.all.includes(STORM) || /storm/i.test(r.all));
    assert.match(r.all, /spacing/i);
    assert.ok(r.all.includes("Tooclose"), r.all);
  });
  it("with nothing to override, --owner-exception is accepted; overrode is empty or the field absent", async () => {
    const e = env();
    const r = await e.run(["--owner-exception", REASON], yes);
    okRun(e, r);
    const x = readJson(created(e))["owner_exception"] as Record<string, unknown> | undefined;
    if (x !== undefined) assert.deepEqual(x["overrode"], []);
  });
  for (const [label, reason] of [
    ["1 character", "x"],
    ["200 characters", "r".repeat(200)],
    ["non-ASCII text", "Freigabe durch den Eigentümer — zwei Zellen"],
  ] as const) {
    it(`a reason of ${label} is accepted`, async () => {
      const e = env(stormPair());
      const r = await e.run(["--owner-exception", reason], yes);
      okRun(e, r);
      assert.equal(exceptionOf(e)["reason"], reason);
    });
  }
  for (const [label, reason] of [
    ["empty", ""],
    ["201 characters", "r".repeat(201)],
    ["a newline", "approved\nby owner"],
    ["a tab", "approved\tby owner"],
    ["a carriage return", "approved\rby owner"],
    ["NUL", "approved\u0000"],
    ["DEL", "approved\u007f"],
    ["NEL (C1)", "approved\u0085"],
    ["U+200B (Cf)", "approved​"],
    ["U+202E (Cf)", "approved‮"],
    ["U+FEFF (Cf)", "﻿approved"],
    ["U+00AD (Cf)", "appro­ved"],
  ] as const) {
    it(`a reason with ${label} is refused`, async () => {
      const e = env(stormPair());
      refusedRun(e, await e.run(["--owner-exception", reason], yes));
    });
  }
});

// ---------------------------------------------------------------- summary lines

describe("summary: open overall, within 150 km, for the storm, nearest open market with distance", () => {
  // open: 61 at 42 km (within 150), 70..73 far → 5 open overall, 1 within 150 km (the area limit is 2);
  // 61 recorded with STORM → 1 for the storm; nearest = 61 at 42.0 km.
  function state(): Parameters<typeof env>[0] {
    const f = farOpen(4);
    return {
      gens: [...f.gens, { id: 531, resort: "Nearest", point: north(ZERMATT, 42) }],
      open: [...f.open, mk(61n, 531, "Nearest")],
      records: [record(61, STORM, 531)],
    };
  }
  it("--dry-run shows 5 open overall, 1 within 150 km, 1 for the storm, nearest market 61 at 42 km", async () => {
    const e = env(state());
    const r = await e.run(["--dry-run"], dry);
    assert.equal(r.code, 0, r.all);
    const ls = lines(r);
    assert.ok(r.all.includes(STORM), r.all);
    assert.ok(
      ls.some((l) => /open/i.test(l) && /\b5\b/.test(l) && !/150/.test(l)),
      `overall 5 not shown:\n${r.all}`,
    );
    assert.ok(
      ls.some((l) => /150\s?km/.test(l) && /\b1\b/.test(l)),
      `within 150 km 1 not shown:\n${r.all}`,
    );
    assert.ok(
      ls.some((l) => /storm/i.test(l) && /\b1\b/.test(l)),
      `storm count 1 not shown:\n${r.all}`,
    );
    const nearest = ls.find((l) => /nearest/i.test(l));
    assert.ok(nearest !== undefined, `no nearest line:\n${r.all}`);
    assert.match(nearest, /\b61\b/);
    assert.match(nearest, /\b42(\.0+)?\s?km/);
  });
  it("the same summary is printed before the typed yes", async () => {
    const e = env(state());
    const r = await e.run([], yes);
    okRun(e, r);
    assert.ok(
      lines(r).some((l) => /nearest/i.test(l) && /\b61\b/.test(l)),
      r.all,
    );
  });
  it("--dry-run refuses a bad --storm-id the same way", async () => {
    // §20.12: another region's code is only a warning now; a malformed code is still refused
    const e = env({ storm: "alps-20261203-zermatt" });
    refusedRun(e, await e.run(["--dry-run"], { isTTY: false }));
  });
  it("with no open market the summary shows 0 open and no nearest market", async () => {
    const e = env();
    const r = await e.run(["--dry-run"], dry);
    assert.equal(r.code, 0, r.all);
    assert.ok(
      lines(r).some((l) => /open/i.test(l) && /\b0\b/.test(l)),
      r.all,
    );
  });
});

// ---------------------------------------------------------------- resume

describe("a resumed creation skips the selection checks (§18.4, step 11)", () => {
  /** First run: create lands, the seed fails; the market stays Created with its record. */
  async function half(e: Env, extra: string[] = []): Promise<void> {
    e.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
    const first = await e.run(extra, yes);
    assert.notEqual(first.code, 0, first.all);
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    e.chain.failSend = null;
  }
  const replace = (args: string[], flag: string, v: string) =>
    args.map((a, i) => (args[i - 1] === flag ? v : a));

  it("after the first run, a new market 5 km away, 12 open and 2 more with the storm: the resume still seeds", async () => {
    const f = farOpen(10);
    const s = stormPair();
    const e = env({
      gens: [...f.gens, ...s.gens, { id: 541, resort: "Latecomer", point: north(ZERMATT, 5) }],
      open: [mk(60n, 600, "Stormone")],
      records: [record(60, STORM, 600)],
    });
    await half(e);
    for (const m of f.open) e.chain.putMarket(m);
    e.chain.putMarket(mk(61n, 601, "Stormtwo"));
    writeFileSync(join(e.rec, "markets", "61.json"), JSON.stringify(record(61, STORM, 601)));
    e.chain.putMarket(mk(65n, 541, "Latecomer"));
    const again = await e.run([], yes);
    assert.equal(again.code, 0, again.all);
    const last = e.chain.sends[e.chain.sends.length - 1]!;
    assert.deepEqual(last.names, ["seed_liquidity"], "only the seed step ran");
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Trading");
  });
  it("a resume with a different --storm-id than the record's is refused, nothing sent", async () => {
    const e = env();
    await half(e);
    const sends = e.chain.sends.length;
    const r = await runTool(
      runCreateMarket,
      replace(e.argv(), "--storm-id", "ALPS-20261203-saasfee"),
      { chain: e.chain, answers: ["yes"] },
    );
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, sends, "no seed sent");
    assert.equal((readJson(created(e))["inputs"] as Record<string, unknown>)["storm_id"], STORM);
  });
  it("a resume without --owner-exception keeps the earlier owner_exception", async () => {
    const e = env(stormPair());
    await half(e, ["--owner-exception", REASON]);
    const before = readJson(created(e))["owner_exception"];
    assert.equal((before as Record<string, unknown>)["reason"], REASON);
    const r = await e.run([], yes);
    assert.equal(r.code, 0, r.all);
    const rec = readJson(created(e));
    assert.equal(rec["state"], "seeded");
    assert.deepEqual(rec["owner_exception"], before);
    assert.deepEqual(overrodeCategories(e), ["storm"]);
  });
  it("a resume with another --owner-exception reason keeps the earlier owner_exception", async () => {
    const e = env(stormPair());
    await half(e, ["--owner-exception", REASON]);
    const before = readJson(created(e))["owner_exception"];
    const r = await e.run(["--owner-exception", "a later, different reason"], yes);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(readJson(created(e))["owner_exception"], before);
  });
});

// ---------------------------------------------------------------- fail closed

describe("fail closed: records", () => {
  it("records/markets that is a file (ENOTDIR) → refused", async () => {
    const e = env();
    rmSync(join(e.rec, "markets"), { recursive: true });
    writeFileSync(join(e.rec, "markets"), "not a directory\n");
    const r = await e.run([], yes);
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
  });
  it("an unreadable records/markets (EACCES) → refused", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root ignores directory permissions");
      return;
    }
    const e = env({ records: [record(50, "ALPS-20261204-other")] });
    chmodSync(join(e.rec, "markets"), 0o000);
    try {
      const r = await e.run([], yes);
      assert.equal(r.code, 2, r.all);
      refusedLine(r);
      assert.equal(e.chain.sends.length, 0);
    } finally {
      chmodSync(join(e.rec, "markets"), 0o755);
    }
  });
  it("an unreadable record file (EACCES) → refused", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root ignores file permissions");
      return;
    }
    const e = env({ records: [record(50, "ALPS-20261204-other")] });
    chmodSync(join(e.rec, "markets", "50.json"), 0o000);
    try {
      const r = await e.run([], yes);
      assert.equal(r.code, 2, r.all);
      refusedLine(r);
      assert.equal(e.chain.sends.length, 0);
    } finally {
      chmodSync(join(e.rec, "markets", "50.json"), 0o644);
    }
  });
  it("a record that is not JSON → refused", async () => {
    const e = env();
    writeFileSync(join(e.rec, "markets", "50.json"), "{ not json\n");
    const r = await e.run([], yes);
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
  });
  it("no records/markets directory yet (ENOENT) is fine: the first market", async () => {
    const e = env();
    rmSync(join(e.rec, "markets"), { recursive: true });
    assert.equal((await e.run([], yes)).code, 0);
  });
  for (const [label, inputs] of [
    ["inputs a string", "ALPS-20261203-zermatt"],
    ["inputs null", null],
    ["inputs an array", [STORM]],
    ["inputs a number", 7],
  ] as const) {
    it(`a record with ${label} → refused`, async () => {
      const r0 = { ...record(50, "x"), inputs };
      const e = env({ records: [r0] });
      const r = await e.run([], yes);
      assert.equal(r.code, 2, r.all);
      refusedLine(r);
      assert.equal(e.chain.sends.length, 0);
    });
  }
  for (const [label, storm] of [
    ["a number", 20261203],
    ["null", null],
    ["an object", { id: STORM }],
    ["an array", [STORM]],
    ["true", true],
  ] as const) {
    it(`a record whose storm_id is ${label} → refused`, async () => {
      const r0 = record(50, "x");
      (r0["inputs"] as Record<string, unknown>)["storm_id"] = storm;
      const e = env({ records: [r0] });
      const r = await e.run([], yes);
      assert.equal(r.code, 2, r.all);
      refusedLine(r);
      assert.equal(e.chain.sends.length, 0);
    });
  }
  it("a record with no storm_id key is skipped (allowed)", async () => {
    const r0 = record(50, "x");
    delete (r0["inputs"] as Record<string, unknown>)["storm_id"];
    const e = env({ records: [r0] });
    assert.equal((await e.run([], yes)).code, 0);
  });
});

describe("fail closed: an open market's source is not in sources.yaml", () => {
  it("an open market on source 999 (not in sources.yaml) → refused, nothing sent", async () => {
    const e = env({ open: [mk(50n, 999, "Ghost")] });
    refusedRun(e, await e.run([], yes));
  });
  it("--dry-run refuses it the same way", async () => {
    const e = env({ open: [mk(50n, 999, "Ghost")] });
    refusedRun(e, await e.run(["--dry-run"], dry));
  });
  it("with --owner-exception it is still refused (an unreadable state is not a limit)", async () => {
    const e = env({ open: [mk(50n, 999, "Ghost")] });
    refusedRun(e, await e.run(["--owner-exception", REASON], yes));
  });
  it("a Finalized market on source 999 is ignored → allowed", async () => {
    const e = env({ open: [mk(50n, 999, "Ghost", "Finalized", { outcome: "Void" })] });
    okRun(e, await e.run([], yes));
  });
});

describe("fail closed: an undecodable Market account", () => {
  it("create-market stops (non-zero exit, nothing sent, no record) when the market scan reports an undecodable account", async () => {
    const e = env();
    e.chain.markets = () =>
      Promise.reject(
        new Error("undecodable Market account 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"),
      );
    const r = await e.run([], yes);
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /undecodable/, r.all);
    assert.equal(existsSync(created(e)), false, "no record");
    assert.equal(e.chain.sends.length, 0);
  });
  it("with --owner-exception an undecodable account still stops it", async () => {
    const e = env();
    e.chain.markets = () => Promise.reject(new Error("undecodable Market account x"));
    const r = await e.run(["--owner-exception", REASON], yes);
    assert.notEqual(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("createAdminChain().markets() rejects when one program account with the Market discriminator does not decode", async () => {
    const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
    const bad = Buffer.concat([
      Buffer.from(coder.accountDiscriminator("Market")),
      Buffer.from([1, 2, 3]),
    ]);
    const pubkey = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const m = JSON.parse(body) as { id: unknown; method: string };
        const result =
          m.method === "getProgramAccounts"
            ? [
                {
                  pubkey,
                  account: {
                    data: [bad.toString("base64"), "base64"],
                    executable: false,
                    lamports: 1_000_000,
                    owner: PROGRAM_ID.toBase58(),
                    rentEpoch: 0,
                    space: bad.length,
                  },
                },
              ]
            : null;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      });
    });
    await new Promise<void>((ok) =>
      server.listen(0, "127.0.0.1", () => {
        ok();
      }),
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const chain = createAdminChain(`http://127.0.0.1:${port}`, coder);
      await assert.rejects(chain.markets(), (e: unknown) => e instanceof Error);
    } finally {
      server.close();
    }
  });
});

// ---------------------------------------------------------------- (a) today's real state

// The REAL oracle/sources.yaml (+ lock), oracle/display.yaml and config/regions.yaml.
// Open today: market 0 Alta (source 100, display.yaml point 40.5882,-111.6384), market 1 Alyeska (410,
// resort point 60.9705,-149.098), market 2 Kurodake (411, resort point 43.7262,142.9551).
// Brighton (102) has resort point 40.598,-111.5837: 4.7 km from Alta, so the spacing rule REFUSES it.
// Snowbasin (104, display.yaml 41.2004,-111.8653) is 70.7 km from Alta: inside Alta's 150 km area but
// more than 15 km away: the Wasatch market that passes.
describe("required case (a): today's state (real sources.yaml, display.yaml)", () => {
  const REAL_SOURCES = join(ORACLE_ROOT, "sources.yaml");
  const REAL_DISPLAY = join(ORACLE_ROOT, "display.yaml");
  const ALTA: Pt = [40.5882, -111.6384];
  const real = parseYaml(readFileSync(REAL_SOURCES, "utf8")) as { sources: Obj[] };
  const realDisplay = parseYaml(readFileSync(REAL_DISPLAY, "utf8")) as {
    sources: Record<string, Obj>;
  };
  const entry = (id: number) => real.sources.find((e) => e["id"] === id)!;
  const pointOf = (id: number): Pt => {
    const e = entry(id);
    if (typeof e["resort_lat"] === "number") return [e["resort_lat"], e["resort_lon"] as number];
    const d = realDisplay.sources[String(id)]!;
    return [d["lat"] as number, d["lon"] as number];
  };
  const WASATCH_STORM = "ROCKIES-20261204-wasatch";
  function realEnv(source: number, resort: string, start: string, end: string): Env {
    const d = makeTmpDir("admin-selection-real");
    // rule (§20.14 note): today's real entries are all manual and a NEW market needs an auto
    // source. This case is about the selection limits on today's real map, so the new market's source is its auto
    // twin (same id, place and day) in a copy of the real sources.yaml; everything else is as committed.
    const realAuto = autoDoc(real, [source]);
    const realSources = join(d, "sources.yaml");
    writeFileSync(realSources, toYaml(realAuto));
    writeFileSync(join(d, "sources.lock.json"), JSON.stringify(lockOf(realAuto)));
    const cfg = writeAdminConfig(d, roles);
    const rec = join(d, "records");
    mkdirSync(join(rec, "markets"), { recursive: true });
    // today's records: made before the rule, no storm_id
    for (const [id, src] of [
      [0, 100],
      [1, 410],
      [2, 411],
    ] as const)
      writeFileSync(join(rec, "markets", `${id}.json`), JSON.stringify(record(id, null, src)));
    const c = new FakeChain(
      chainConfig(roles, { next_market_id: 3n }),
      BigInt(Date.UTC(2026, 11, 3, 12) / 1000),
    );
    const later = BigInt(Date.UTC(2026, 11, 10) / 1000);
    c.putMarket(
      makeMarket({
        market_id: 0n,
        source_id: 100,
        resort: "Alta",
        status: "Trading",
        window_start: later,
        window_end: later + 3n * DAY,
      }),
    );
    c.putMarket(
      makeMarket({
        market_id: 1n,
        source_id: 410,
        resort: "Alyeska",
        status: "Trading",
        metric: "DepthGain" as never,
        window_start: later,
        window_end: later + 3n * DAY,
      }),
    );
    c.putMarket(
      makeMarket({
        market_id: 2n,
        source_id: 411,
        resort: "Kurodake",
        status: "Trading",
        metric: "DepthGain" as never,
        window_start: later,
        window_end: later + 3n * DAY,
      }),
    );
    c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
    c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
    const flags = [
      "--config",
      cfg,
      "--idl",
      IDL_PATH,
      "--sources",
      realSources,
      "--display",
      REAL_DISPLAY,
      "--records-dir",
      rec,
      "--regions",
      REGIONS_YAML,
      "--admin-key",
      roles.admin.path,
      "--source",
      String(source),
      "--resort",
      resort,
      "--window-start",
      start,
      "--window-end",
      end,
      "--threshold-mm",
      "250",
      "--market-id",
      "next",
      "--opening-p-bps",
      "5000",
      "--low-confidence",
      "false",
      "--seed",
      "100000000",
      "--storm-id",
      WASATCH_STORM,
    ];
    return {
      rec,
      dir: d,
      chain: c,
      argv: () => [...flags],
      run: (extra = [], ro = {}) =>
        runTool(runCreateMarket, [...flags, ...extra], {
          chain: c,
          answers: ro.answers ?? [],
          isTTY: ro.isTTY ?? true,
        }),
    };
  }
  const createdReal = (e: Env) => join(e.rec, "markets", "3.json");

  it("the real points: Alta–Snowbasin 70.7 km, Alta–Brighton 4.7 km, Alyeska and Kurodake > 150 km", () => {
    assert.deepEqual(pointOf(100), ALTA);
    assert.equal(havAsin(ALTA, pointOf(104)).toFixed(1), "70.7");
    assert.equal(havAsin(ALTA, pointOf(102)).toFixed(1), "4.7");
    assert.ok(havAsin(pointOf(104), pointOf(410)) > 150);
    assert.ok(havAsin(pointOf(104), pointOf(411)) > 150);
    for (const id of [100, 102, 104, 410, 411]) assert.equal(entry(id)["status"], "enabled");
  });
  it("a new Snowbasin (104) market for a Wasatch storm passes: 3 open, 1 within 150 km, nearest Alta at 70.7 km", async () => {
    const e = realEnv(104, "Snowbasin", "2026-12-05 06:30", "2026-12-07 06:30");
    const r = await e.run([], yes);
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 2);
    const rec = readJson(createdReal(e));
    assert.equal(rec["owner_exception"], undefined);
    assert.equal((rec["inputs"] as Record<string, unknown>)["storm_id"], WASATCH_STORM);
    const ls = lines(r);
    assert.ok(
      ls.some((l) => /open/i.test(l) && /\b3\b/.test(l) && !/150/.test(l)),
      r.all,
    );
    assert.ok(
      ls.some((l) => /150\s?km/.test(l) && /\b1\b/.test(l)),
      r.all,
    );
    const nearest = ls.find((l) => /nearest/i.test(l));
    assert.ok(nearest !== undefined, r.all);
    assert.match(nearest, /\b0\b/);
    assert.match(nearest, /70\.7\s?km/);
  });
  it("a new Brighton (102) market is REFUSED today: spacing: market 0 (Alta) is 4.7 km away", async () => {
    const e = realEnv(102, "Brighton", "2026-12-05 08:00", "2026-12-07 08:00");
    const r = await e.run([], yes);
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.ok(r.all.includes("spacing: market 0 (Alta) is 4.7 km away (minimum 15 km)"), r.all);
    assert.equal(e.chain.sends.length, 0);
  });
  it("Brighton with --owner-exception is created; overrode = [spacing] only", async () => {
    const e = realEnv(102, "Brighton", "2026-12-05 08:00", "2026-12-07 08:00");
    const r = await e.run(["--owner-exception", "Owner: Wasatch market next to Alta"], yes);
    assert.equal(r.code, 0, r.all);
    const x = readJson(createdReal(e))["owner_exception"] as Record<string, unknown>;
    assert.equal(x["reason"], "Owner: Wasatch market next to Alta");
    assert.deepEqual(overrodeNames(createdReal(e)), ["spacing"]);
  });
});

// ---------------------------------------------------------------- §20.12a: 5-day guideline

// §20.12a: create-market only WARNS (step 10, chain time) when window_end - now > 432_000 s:
// `warning: market would trade for more than 5 days (window_end - now = <n> s > 432000); guideline only`. No refusal, no
// owner exception: nothing about duration is ever recorded in owner_exception.overrode.
const DURATION_WARN =
  "warning: market would trade for more than 5 days (window_end - now = 432001 s > 432000); guideline only";

describe("§20.12a: the 5-day guideline (window_end - now > 432_000 s warns), end to end", () => {
  const WE = G1.windowEnd;
  it("window_end - now = 432_000 s: created (exit 0), no warning", async () => {
    const e = env({ now: WE - 432_000n });
    const r = await e.run([], yes);
    okRun(e, r);
    assert.ok(!r.all.includes("more than 5 days"), r.all);
    assert.ok(!r.all.includes("warning: window_start"), r.all);
  });
  it("window_end - now = 432_001 s: created (exit 0) with exactly the guideline warning; no owner_exception", async () => {
    const e = env({ now: WE - 432_001n });
    const r = await e.run([], yes);
    okRun(e, r);
    assert.ok(lines(r).includes(DURATION_WARN), r.all);
    assert.ok(!r.all.includes("refused:"), r.all);
    assert.equal(readJson(created(e))["owner_exception"], undefined);
  });
  it("--dry-run: exit 0 and the same warning", async () => {
    const e = env({ now: WE - 432_001n });
    const r = await e.run(["--dry-run"], dry);
    assert.equal(r.code, 0, r.all);
    assert.ok(lines(r).includes(DURATION_WARN), r.all);
  });
  it("with --owner-exception: created; overrode never names duration", async () => {
    const e = env({ now: WE - 432_001n });
    const r = await e.run(["--owner-exception", REASON], yes);
    okRun(e, r);
    const x = readJson(created(e))["owner_exception"] as { overrode?: string[] } | undefined;
    assert.ok(!(x?.overrode ?? []).includes("duration"), JSON.stringify(x));
  });
  it("over 5 days and 12 open overall, no exception: refused for overall only (the warning is no failure)", async () => {
    const f = farOpen(12);
    const e = env({ ...f, now: WE - 432_001n });
    const r = await e.run([], yes);
    const line = refusedRun(e, r);
    assert.ok(!line.includes("more than 5 days"), line);
    assert.ok(r.all.includes("overall"), r.all);
  });
  it("over 5 days and 12 open overall with --owner-exception: created; overrode = [overall]", async () => {
    const f = farOpen(12);
    const e = env({ ...f, now: WE - 432_001n });
    const r = await e.run(["--owner-exception", REASON], yes);
    okRun(e, r);
    assert.deepEqual(overrodeCategories(e), ["overall"]);
  });
});

describe("§20.12a: a resume is not re-checked (review 2026-12-02)", () => {
  const WE = G1.windowEnd;
  it("a Created market resumed at now = window_end - 432_001 seeds without the warning; a fresh creation warns", async () => {
    const e = env();
    e.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
    const first = await e.run([], yes);
    assert.notEqual(first.code, 0, first.all);
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    e.chain.failSend = null;
    e.chain.now = WE - 432_001n;
    const again = await e.run([], yes);
    assert.equal(again.code, 0, again.all);
    assert.ok(!again.all.includes("more than 5 days"), again.all);
    const last = e.chain.sends[e.chain.sends.length - 1]!;
    assert.deepEqual(last.names, ["seed_liquidity"], "only the seed step ran");
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Trading");

    const fresh = env({ now: WE - 432_001n });
    const r = await fresh.run([], yes);
    okRun(fresh, r);
    assert.ok(lines(r).includes(DURATION_WARN), r.all);
  });
});

// ---------------------------------------------------------------- resume re-checks nothing (§18.4)

// docs/oracle.md §18.4 "Flags and order" (merge ruling, 2026-12-02): a resume re-checks nothing here (no
// records, display points or limits) and prints "(resume: limits not re-checked)"; its own market is not
// counted as open. A display file that does not load refuses a new creation only.
describe("§18.4 a resume re-checks nothing (no records, display points or limits)", () => {
  const NOT_RECHECKED = "(resume: limits not re-checked)";
  async function half(e: Env): Promise<void> {
    e.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
    const first = await e.run([], yes);
    assert.notEqual(first.code, 0, first.all);
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Created");
    e.chain.failSend = null;
  }
  function seeded(e: Env, r: RunResult): void {
    assert.equal(r.code, 0, r.all);
    const last = e.chain.sends[e.chain.sends.length - 1]!;
    assert.deepEqual(last.names, ["seed_liquidity"], "only the seed step ran");
    assert.equal(e.chain.getMarket(pdas.market(123n)[0]).status, "Trading");
  }
  const breakDisplay = (e: Env) => {
    writeFileSync(join(e.dir, "display.yaml"), "version: 1\nsources: [this is: not, a map\n");
  };

  it("(a) another open market's source is missing from sources.yaml: the resume still seeds", async () => {
    const e = env();
    await half(e);
    e.chain.putMarket(mk(50n, 999, "Ghost"));
    seeded(e, await e.run([], yes));
  });
  it("(b) display.yaml no longer loads: the resume still seeds", async () => {
    const e = env();
    await half(e);
    breakDisplay(e);
    seeded(e, await e.run([], yes));
  });
  it("(c) 12 other markets open (the overall limit would fail): the resume still seeds, no exception needed", async () => {
    const f = farOpen(12);
    const e = env({ gens: f.gens });
    await half(e);
    for (const m of f.open) e.chain.putMarket(m);
    const r = await e.run([], yes);
    seeded(e, r);
    assert.ok(!r.all.includes("refused:"), r.all);
    assert.equal(readJson(created(e))["owner_exception"], undefined);
  });
  it("(a)+(b)+(c) together: the resume still seeds", async () => {
    const f = farOpen(12);
    const e = env({ gens: f.gens });
    await half(e);
    for (const m of f.open) e.chain.putMarket(m);
    e.chain.putMarket(mk(50n, 999, "Ghost"));
    breakDisplay(e);
    seeded(e, await e.run([], yes));
  });
  it(`the summary prints ${NOT_RECHECKED} on the within, storm and nearest lines`, async () => {
    const f = farOpen(2);
    const e = env({ gens: f.gens });
    await half(e);
    for (const m of f.open) e.chain.putMarket(m);
    const r = await e.run([], yes);
    seeded(e, r);
    const ls = lines(r);
    for (const [label, re] of [
      ["within 150 km", /within 150\s?km/i],
      ["for this storm", /for this storm/i],
      ["nearest", /nearest/i],
    ] as const) {
      const l = ls.find((x) => re.test(x));
      assert.ok(l !== undefined, `no ${label} line:\n${r.all}`);
      assert.ok(l.includes(NOT_RECHECKED), `${label}: ${l}`);
    }
  });
  it('"open markets:" does not count the resumed market itself (2 others open → 2)', async () => {
    const f = farOpen(2);
    const e = env({ gens: f.gens });
    await half(e);
    for (const m of f.open) e.chain.putMarket(m);
    const r = await e.run([], yes);
    seeded(e, r);
    const l = lines(r).find((x) => /^open markets:/i.test(x.trim()));
    assert.ok(l !== undefined, `no "open markets:" line:\n${r.all}`);
    assert.match(l, /^open markets:\s*2\b/i, l);
  });
  it('"open markets:" is 0 when the resumed market is the only one open', async () => {
    const e = env();
    await half(e);
    const r = await e.run([], yes);
    seeded(e, r);
    const l = lines(r).find((x) => /^open markets:/i.test(x.trim()));
    assert.ok(l !== undefined, r.all);
    assert.match(l, /^open markets:\s*0\b/i, l);
  });
  it("(2) a new creation with a display.yaml that does not load is still refused, nothing sent", async () => {
    const e = env();
    breakDisplay(e);
    refusedRun(e, await e.run([], yes));
  });
  it("(2) --dry-run refuses it the same way", async () => {
    const e = env();
    breakDisplay(e);
    refusedRun(e, await e.run(["--dry-run"], dry));
  });
  it("(2) --owner-exception does not override a display file that does not load", async () => {
    const e = env();
    breakDisplay(e);
    refusedRun(e, await e.run(["--owner-exception", REASON], yes));
  });
});
