// docs/oracle.md §20.21 "the checker on an entry" with §20.14.2/§20.14.3: an automatic suedtirol-meteo entry
// (engine suedtirol-hs@1) through the checker's own round path (parserFor(src).requests with the slot, archive every
// body, parse the round, ingest once; test/helpers/depth-auto.ts checkerRound), and the schedule: "normal hourly
// rounds" (§20.21 Rate: no slots and no cap, unlike nwac), i.e. hourly on the hour plus the §20.14.2 bursts
// a + 120 min + k·15 min, k = 0…8, per anchor of an open market.
// The fake station answers with the saved rows in [FROM 00:00 local, fetch time]. Expected anchors computed by hand
// from the saved rows (lower median of 25 readings 05:00Z..09:00Z):
//   61690SF Piz La Ila: 12-02 → 292, 12-03 → 297, 12-04 → 297 mm; 74200MS Seiser Alm: 12-03 → 290, 12-04 → 290 mm.
// Engine refusals: the reader's refusals reach the round as ok:false; the error kind is `schema`, the kind every
// depth network's engine uses for a reader refusal (§20.21 calls the reader refusal `format`).
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextSlot, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { checkerRound, freshChecker, sqlAll } from "../../helpers/depth-auto.ts";
import {
  DERIVED,
  FILE_61690SF,
  FILE_74200MS,
  HOUR,
  MIN,
  SUED_AUTO_ID,
  bodyForUrl,
  bodyOf,
  fixtureRows,
  fixtureText,
  rawResponse,
  suedtirolAutoEntry,
  suedtirolDoc,
  urlAt,
  utc,
} from "../../helpers/suedtirol.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ID74 = 572;
const doc = suedtirolDoc([
  suedtirolAutoEntry(),
  suedtirolAutoEntry({ id: ID74, scode: "74200MS" }),
]);
const paths = writeDepthSources(makeTmpDir("sued-checker-src"), doc, lockFor(doc));
const ALL = loadSources(paths.sources, paths.lock);
const SRC: SourceEntry = ALL.get(SUED_AUTO_ID)!;
const SRC74: SourceEntry = ALL.get(ID74)!;

const A2 = utc(2026, 12, 2, 7); // 08:00 CET
const A3 = utc(2026, 12, 3, 7);
const A4 = utc(2026, 12, 4, 7);

/** The station: saved rows of `file` in the request's window up to the fetch time. */
const station = (file: string) => (url: string, at: number) =>
  rawResponse(bodyForUrl(url, at, file), url, at);

describe("§20.21 checker rounds on an auto entry (61690SF Piz La Ila)", () => {
  it("each round requests exactly the §20.21 URL of its slot", () => {
    const c = freshChecker("sued-checker-urls");
    const r = checkerRound(c, SRC, A3 + 2 * HOUR, { web: station(FILE_61690SF), lagMs: 7 * MIN });
    assert.deepEqual(r.urls, [
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261204",
    ]);
    assert.ok(r.result.ok, JSON.stringify(r.result));
  });
  it("rounds at 12-03 09:00Z and 12-04 09:00Z pin 12-02 → 292, 12-03 → 297, 12-04 → 297 mm", () => {
    const c = freshChecker("sued-checker-pins");
    for (const slot of [A3 + 2 * HOUR, A4 + 2 * HOUR]) {
      const r = checkerRound(c, SRC, slot, { web: station(FILE_61690SF), lagMs: 7 * MIN });
      assert.ok(r.result.ok, JSON.stringify(r.result));
      assert.deepEqual(r.urls, [urlAt("61690SF", slot)]);
    }
    assert.equal(c.pins.getAnchor(SUED_AUTO_ID, A2)?.mm, 292);
    assert.equal(c.pins.getAnchor(SUED_AUTO_ID, A3)?.mm, 297);
    assert.equal(c.pins.getAnchor(SUED_AUTO_ID, A4)?.mm, 297);
  });
  it("the derived day pins carry start/end depths: 292 → 297 (rise 5 mm, below the floor → 0) and 297 → 297", () => {
    const c = freshChecker("sued-checker-days");
    for (const slot of [A3 + 2 * HOUR, A4 + 2 * HOUR])
      checkerRound(c, SRC, slot, { web: station(FILE_61690SF), lagMs: 7 * MIN });
    const rows = sqlAll(c.stateDir, "SELECT * FROM pins WHERE source_id = ?", SUED_AUTO_ID);
    const pairs = rows.map((r) => [r["start_mm"], r["end_mm"], r["mm"]]);
    assert.ok(
      pairs.some(([s, e, mm]) => s === 292 && e === 297 && mm === 0),
      JSON.stringify(rows),
    );
    assert.ok(
      pairs.some(([s, e, mm]) => s === 297 && e === 297 && mm === 0),
      JSON.stringify(rows),
    );
  });
  it("an anchor is not pinned before a + 120 min is in the body (round at 08:00Z sees only to 08:07Z)", () => {
    const c = freshChecker("sued-checker-early");
    checkerRound(c, SRC, A4 + HOUR, { web: station(FILE_61690SF), lagMs: 7 * MIN });
    assert.equal(c.pins.getAnchor(SUED_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(SUED_AUTO_ID, A3)?.mm, 297);
  });
});

describe("§20.21 the real 74200MS body as recorded (its own request, 20261203 … 20261205)", () => {
  const slot = utc(2026, 12, 4, 11); // 12:00 CET; the body's newest row is 11:30Z, fetched 11:40Z
  it("the slot's URL is the saved sample's request", () => {
    assert.deepEqual(
      checkerRound(freshChecker("sued-74-url"), SRC74, slot, {
        web: (u, at) => rawResponse(fixtureText(FILE_74200MS), u, at),
        lagMs: 40 * MIN,
      }).urls,
      [
        "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261203&date_to=20261205",
      ],
    );
  });
  it("the body byte-for-byte pins 12-03 → 290 and 12-04 → 290 mm", () => {
    const c = freshChecker("sued-74-pins");
    const r = checkerRound(c, SRC74, slot, {
      web: (u, at) => rawResponse(fixtureText(FILE_74200MS), u, at),
      lagMs: 40 * MIN,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result));
    assert.equal(c.pins.getAnchor(ID74, A3)?.mm, 290);
    assert.equal(c.pins.getAnchor(ID74, A4)?.mm, 290);
  });
  for (const [label, file] of [
    ["a CEST label in December", DERIVED.cestInDecember],
    ["ascending order", DERIVED.ascending],
    ["a duplicate row", DERIVED.duplicate],
    ["an exponent value", DERIVED.exponent],
    ["an empty array", DERIVED.empty],
  ] as const)
    it(`${label} (derived fixture): the round fails whole (ok:false, schema), nothing is pinned`, () => {
      const c = freshChecker("sued-74-bad");
      const r = checkerRound(c, SRC74, slot, {
        web: (u, at) => rawResponse(fixtureText(file), u, at),
        lagMs: 40 * MIN,
      });
      assert.equal(r.result.ok, false, JSON.stringify(r.result).slice(0, 300));
      assert.equal((r.result as { error?: string }).error, "schema", JSON.stringify(r.result));
      assert.equal(c.pins.getAnchor(ID74, A3), undefined);
      assert.equal(c.pins.getAnchor(ID74, A4), undefined);
    });
  it("the body for another station's request (61690SF rows answered to the 74200MS URL) still reads: the code is checked only through the URL", () => {
    // control for §20.21 "The body carries no station field": nothing in the body can be checked against the code
    const c = freshChecker("sued-74-other");
    const r = checkerRound(c, SRC74, slot, {
      web: (u, at) =>
        rawResponse(
          bodyOf(fixtureRows(FILE_61690SF).filter((x) => !x.date.startsWith("2026-12-02"))),
          u,
          at,
        ),
      lagMs: 40 * MIN,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result));
  });
  it("a body fetched before its newest row (fetched 08:00Z, rows to 11:30Z): the later rows are dropped, the round still reads (no pin reaches an anchor beyond the capture)", () => {
    const c = freshChecker("sued-74-future");
    const r = checkerRound(c, SRC74, utc(2026, 12, 4, 7, 55), {
      web: (u, at) => rawResponse(fixtureText(FILE_74200MS), u, at),
      lagMs: 5 * MIN,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    const depth = (r.result as { depth?: { times: number[]; capture_ms: number } }).depth;
    assert.ok(depth !== undefined);
    assert.ok(depth.times.every((t) => t <= depth.capture_ms));
  });
  it("a response whose final_url is another station's URL (same-host redirect) fails the round (schema)", () => {
    const c = freshChecker("sued-74-redirect");
    const r = checkerRound(c, SRC74, slot, {
      web: (u, at) => ({
        ...rawResponse(fixtureText(FILE_74200MS), u, at),
        final_url: u.replace("station_code=74200MS", "station_code=61690SF"),
      }),
      lagMs: 40 * MIN,
    });
    assert.equal(r.result.ok, false, JSON.stringify(r.result).slice(0, 300));
    assert.equal((r.result as { error?: string }).error, "schema", JSON.stringify(r.result));
  });
});

// ---------------------------------------------------------------- schedule

const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const ctx = (markets: { ws: number; we: number }[]): ScheduleCtx => ({
  learned: null,
  markets: markets.map((m) => ({ window_start: sec(m.ws), window_end: sec(m.we), final: false })),
  first_fetch_ms: null,
  hasDay: () => false,
});
function walk(s: SourceEntry, c: ScheduleCtx, from: number, to: number): number[] {
  const out: number[] = [];
  let t = from;
  for (let guard = 0; guard < 5000; guard++) {
    const x = nextSlot(s, c, t);
    if (x === null || x.at_ms > to) break;
    assert.ok(x.at_ms > t, `slot ${String(x.at_ms)} not after ${String(t)}`);
    out.push(x.at_ms);
    t = x.at_ms;
  }
  return out;
}
const iso = (ms: number) => new Date(ms).toISOString();

describe("§20.21 schedule: normal hourly rounds plus the §20.14.2 anchor bursts (no nwac-style slots)", () => {
  // market 2026-12-09 08:00 → 2026-12-11 08:00 CET: anchors 07:00Z on 12-09, 12-10, 12-11
  const c = ctx([{ ws: utc(2026, 12, 9, 7), we: utc(2026, 12, 11, 7) }]);
  const from = utc(2026, 12, 8);
  const to = utc(2026, 12, 12);
  it("every hour on the hour from 12-08 00:00Z to 12-12 00:00Z is a slot", () => {
    const got = new Set(walk(SRC, c, from - 1, to));
    for (let t = from; t <= to; t += HOUR) assert.ok(got.has(t), `no slot at ${iso(t)}`);
  });
  it("bursts a + 120 min + k·15 min (09:00Z … 11:00Z) on the anchor days, and no other off-hour slot", () => {
    const got = walk(SRC, c, from - 1, to);
    const off = got.filter((t) => t % HOUR !== 0);
    const want: number[] = [];
    for (const d of [9, 10, 11])
      for (let k = 0; k <= 8; k++) {
        const t = utc(2026, 12, d, 9) + k * 15 * MIN;
        if (t % HOUR !== 0) want.push(t);
      }
    assert.deepEqual(off.map(iso), want.map(iso));
  });
  it("without any market: hourly only (no bursts), still every hour", () => {
    const got = walk(SRC, ctx([]), from - 1, utc(2026, 12, 9));
    assert.deepEqual(
      got.map(iso),
      Array.from({ length: 25 }, (_, i) => iso(from + i * HOUR)),
    );
  });
});
