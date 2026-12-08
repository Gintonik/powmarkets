// docs/oracle.md §20.22 at the engine level (§20.14.2 "Engine": engines/depth/v1.ts, pure): the settlement engine
// `meteofrance-obs@1` (field sss) parses the five bodies of a round, each against the `date` of its own URL.
//  - [] , sss null and a record for another time (validity_time ≠ the URL's date) give no reading for that hour;
//    the round is still ok (not a failure);
//  - every reader refusal is reported as `schema` (note: engines report every reader refusal
//    as `schema`, like all existing depth networks);
//  - `days` is always empty (a depth body can never pin an HN day); rows keep the reader's mm values.
// Source 570 (auto, station 74056405) of test/helpers/meteofrance-obs.ts, loaded by the real loader. Spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor, type ParseResult, type RawResponse } from "../../../src/adapter.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import {
  HOUR,
  MF_AUTO_ID,
  anchorHours,
  mfAutoEntry,
  mfBody,
  mfBodyOf,
  mfDoc,
  mfRecordText,
  mfUrl,
  MF_STATION,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(): SourceEntry {
  if (cached === null) {
    const d = mfDoc([mfAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("mf-engine"), d, lockFor(d));
    const e = loadSources(f.sources, f.lock).get(MF_AUTO_ID);
    assert.ok(e, "entry 570 loaded");
    cached = e;
  }
  return cached;
}
const A = utc(2026, 12, 10, 7);
const SLOT = utc(2026, 12, 10, 10);
const HOURS = anchorHours(A);

/** The round's five responses; `body(k, h)` may override hour k's body text. */
function round(
  body: (k: number, h: number) => string | undefined = () => undefined,
): RawResponse[] {
  return HOURS.map((h, k) =>
    rawResponse(
      body(k, h) ?? mfBody(h, { sss: `0.8${String(k)}` }),
      mfUrl(MF_STATION, h),
      SLOT + 2000 + k * 1000,
    ),
  );
}
const parse = (rs: RawResponse[]): ParseResult => {
  const p = parserFor(src());
  assert.ok(p, "auto entry has a parser");
  return p.parse(src(), rs);
};
const rowsOf = (r: ParseResult): [number, number][] => {
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.days, [], "a depth parse never yields days");
  assert.ok(r.depth, "no depth part");
  return [...r.depth.rows]
    .map(([t, mm]) => [t, mm] as [number, number])
    .sort((a, b) => a[0] - b[0]);
};

describe("§20.22 engine meteofrance-obs@1: a good round", () => {
  it("parser id names the engine meteofrance-obs@1", () => {
    assert.match(parserFor(src())!.id, /^meteofrance-obs@1#[0-9a-f]{12}$/);
  });
  it("five hours 0.80 … 0.84 m → rows [t, 800 … 840] at the five URL hours", () => {
    assert.deepEqual(
      rowsOf(parse(round())),
      HOURS.map((h, k) => [h, 800 + 10 * k]),
    );
  });
});

describe("§20.22 engine: no reading for an hour is not a failure", () => {
  for (const [label, text] of [
    ["[]", () => "[]"],
    ["sss null", (h: number) => mfBody(h, { sss: null })],
    [
      "validity_time one hour earlier (nearest available)",
      (h: number) => mfBody(h - HOUR, { sss: "0.5" }),
    ],
    [
      "validity_time six minutes later",
      (h: number) =>
        mfBody(h, { validity: new Date(h + 6 * 60_000).toISOString().slice(0, 19) + "Z" }),
    ],
  ] as const)
    it(`hour 07Z answered with ${label}: ok, four rows, 07Z absent`, () => {
      const rows = rowsOf(parse(round((k, h) => (k === 2 ? text(h) : undefined))));
      assert.equal(rows.length, 4, JSON.stringify(rows));
      assert.ok(!rows.some(([t]) => t === HOURS[2]));
    });
  it("all five [] → ok with no rows", () => {
    assert.deepEqual(rowsOf(parse(round(() => "[]"))), []);
  });
  it("bodies swapped between two URLs (each record answers the other hour): those two hours give no reading", () => {
    const rows = rowsOf(
      parse(round((k) => (k === 0 ? mfBody(HOURS[1]!) : k === 1 ? mfBody(HOURS[0]!) : undefined))),
    );
    assert.deepEqual(
      rows.map(([t]) => t),
      HOURS.slice(2),
    );
  });
});

describe("§20.22 engine: a reader refusal in any hour → ok:false `schema` (the whole round)", () => {
  const cases: [string, (h: number) => string][] = [
    ["two objects", (h) => mfBodyOf([mfRecordText(h), mfRecordText(h)])],
    ["wrong geo_id_insee", (h) => mfBody(h, { geo: "73296406" })],
    ["sss in exponent form", (h) => mfBody(h, { sss: "8.7e-1" })],
    ["sss as a string", (h) => mfBody(h, { sss: '"0.87"' })],
    ["validity_time with an offset", (h) => mfBody(h, { validity: "2026-12-10T08:00:00+01:00" })],
    ["no validity_time", (h) => mfBody(h, { drop: ["validity_time"] })],
    ["not JSON", () => "<html>maintenance</html>"],
    ["an object, not an array", (h) => mfRecordText(h)],
  ];
  for (const [label, text] of cases)
    it(`${label} in hour 08Z → schema`, () => {
      const r = parse(round((k, h) => (k === 3 ? text(h) : undefined)));
      assert.ok(!r.ok, JSON.stringify(r).slice(0, 300));
      assert.equal(r.error, "schema", r.detail);
    });
});
