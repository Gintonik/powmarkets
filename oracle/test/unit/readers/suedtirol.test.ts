// docs/oracle.md §20.21 (South Tyrol (Bolzano) reader): the URL builder and the reader of
// https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries bodies, plus the §20.3 anchor at 08:00
// Europe/Rome on a real day. Written from the spec only.
//  - URL (exactly): …/timeseries?station_code=<SCODE>&sensor_code=HS&date_from=<FROM>&date_to=<TO>, parameters in that
//    order, YYYYMMDD; FROM = Europe/Rome date of slot − 32 h; TO = Europe/Rome date of the slot PLUS ONE DAY.
//  - Body: JSON array of {"DATE": "YYYY-MM-DDTHH:MM:SS" + exactly CET|CEST, "VALUE": number|null}, newest first. The
//    label must match the Europe/Rome offset at that instant. Times strictly descending, unique, on the 10-min grid;
//    output ascending. Any other key set, label, order or grid, a time outside [FROM 00:00 local, fetched_at + 10 min],
//    or an empty array → format (whole response).
//  - VALUE: raw token -?\d{1,4}(\.\d{1,3})? or null; exponent, NaN, strings → format. mm = cut toward zero, then the sign, on the
//    decimal string (magnitude cut toward zero, then the sign); null → missing; a negative mm then
//    follows §20.3 item 1 (−50 ≤ mm ≤ 0 reads as 0, below −50 invalid; amended 2026-12-04).
// Interfaces as ASSUMED in test/helpers/suedtirol.ts. No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  DERIVED,
  FILE_61690SF,
  FILE_74200MS,
  HOUR,
  MIN,
  REAL_FETCHED_AT,
  bodyOf,
  fixtureRows,
  fixtureText,
  instantOf,
  mmOf,
  romeLabel,
  romeMidnight,
  rowsOf,
  series,
  suedtirolReader,
  suedtirolUrlBuilder,
  urlAt,
  urlFor,
  utc,
  validOf,
  windowOf,
  type ReadOpts,
  type Row,
  type SParse,
} from "../../helpers/suedtirol.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// the saved samples' own requests (see the file names)
const R61: ReadOpts = { dateFrom: "20261202", dateTo: "20261205", fetchedAtMs: REAL_FETCHED_AT };
const R74: ReadOpts = {
  dateFrom: "20261203",
  dateTo: "20261205",
  fetchedAtMs: REAL_FETCHED_AT,
  stationId: "74200MS",
};
const read = async (text: string, o: ReadOpts = R74): Promise<SParse> =>
  (await suedtirolReader())(text, o);

/** Refused: throws an Error (never returns a result). */
async function refuses(text: string, o: ReadOpts = R74): Promise<Error> {
  const f = await suedtirolReader();
  let caught: unknown = null;
  try {
    const r = f(text, o);
    assert.fail(`not refused: ${JSON.stringify(r).slice(0, 300)}`);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, String(caught));
  assert.ok(!/AssertionError/.test(caught.name), caught.message);
  assert.ok(!(caught instanceof RangeError), `stack or range failure: ${caught.message}`);
  return caught;
}

// A short synthetic winter body: 2026-12-04 06:00Z .. 09:00Z (07:00 .. 10:00 CET), fetched 09:05Z, FROM 20261203.
const S_FROM = utc(2026, 12, 4, 6);
const S_TO = utc(2026, 12, 4, 9);
const SYN: ReadOpts = { dateFrom: "20261203", fetchedAtMs: utc(2026, 12, 4, 9, 5) };
const syn = (value: (t: number) => string | undefined = () => "30.0"): Row[] =>
  series(S_FROM, S_TO, value);

// ---------------------------------------------------------------- the helper's samples (self-check)

describe("test inputs: the saved samples", () => {
  it("bodyOf(rowsOf(real)) is byte-identical to each real body (the derived bodies use the real byte style)", () => {
    for (const f of [FILE_61690SF, FILE_74200MS])
      assert.equal(bodyOf(rowsOf(fixtureText(f))), fixtureText(f));
  });
  it("61690SF: 364 rows, 12-04 12:30 CET … 12-02 00:00 CET; 74200MS: 220 rows, 12-04 12:30 … 12-03 00:00 CET", () => {
    const a = fixtureRows(FILE_61690SF);
    const b = fixtureRows(FILE_74200MS);
    assert.equal(a.length, 364);
    assert.equal(b.length, 220);
    assert.equal(a[0]!.date, "2026-12-04T12:30:00CET");
    assert.equal(a.at(-1)!.date, "2026-12-02T00:00:00CET");
    assert.equal(b[0]!.date, "2026-12-04T12:30:00CET");
    assert.equal(b.at(-1)!.date, "2026-12-03T00:00:00CET");
  });
  it("the helper's Europe/Rome labels reproduce every real DATE (CET in December)", () => {
    for (const r of fixtureRows(FILE_61690SF)) assert.equal(romeLabel(instantOf(r.date)), r.date);
  });
  it("the helper's EU rule: 2026-10-25 01:00Z and 2027-03-28 01:00Z are the changes", () => {
    assert.equal(romeLabel(utc(2026, 10, 25, 0, 50)), "2026-10-25T02:50:00CEST");
    assert.equal(romeLabel(utc(2026, 10, 25, 1, 0)), "2026-10-25T02:00:00CET");
    assert.equal(romeLabel(utc(2027, 3, 28, 0, 50)), "2027-03-28T01:50:00CET");
    assert.equal(romeLabel(utc(2027, 3, 28, 1, 0)), "2027-03-28T03:00:00CEST");
  });
});

// ---------------------------------------------------------------- URL builder

describe("§20.21 URL builder: the exact string for a slot", () => {
  const cases: [string, string, number, string][] = [
    [
      "61690SF, slot 2026-12-04 11:00Z (12:00 CET): FROM 12-03 (slot − 32 h = 12-03 04:00 CET), TO 12-05 (12-04 + 1)",
      "61690SF",
      utc(2026, 12, 4, 11),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "74200MS, slot 2026-12-04 09:00Z (the 08:00 anchor + 120 min): the saved sample's request (20261203 … 20261205)",
      "74200MS",
      utc(2026, 12, 4, 9),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "slot 2026-12-03 22:59:59.999Z (23:59 CET on 12-03): TO 12-04",
      "61690SF",
      utc(2026, 12, 3, 22, 59, 59) + 999,
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261204",
    ],
    [
      "slot just after local midnight, 2026-12-03 23:00Z (00:00 CET on 12-04): TO 12-05, FROM 12-02 (12-02 16:00 CET)",
      "61690SF",
      utc(2026, 12, 3, 23),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "slot 2026-12-03 23:05Z (00:05 CET on 12-04, just after local midnight, before UTC midnight)",
      "61690SF",
      utc(2026, 12, 3, 23, 5),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "slot 2026-12-04 06:59:59.999Z: slot − 32 h is 12-02 23:59 CET → FROM 12-02",
      "61690SF",
      utc(2026, 12, 4, 6, 59, 59) + 999,
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "slot 2026-12-04 07:00Z: slot − 32 h is 12-03 00:00 CET → FROM 12-03",
      "61690SF",
      utc(2026, 12, 4, 7),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "across a year: slot 2026-12-31 23:30Z (00:30 CET on 2027-01-01): FROM 2026-12-30, TO 2027-01-02",
      "74200MS",
      utc(2026, 12, 31, 23, 30),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261230&date_to=20270102",
    ],
    [
      "summer (CEST): slot 2027-07-01 22:00Z (00:00 CEST on 07-02): FROM 06-30, TO 07-03",
      "61690SF",
      utc(2027, 7, 1, 22),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20270630&date_to=20270703",
    ],
    [
      "summer (CEST): slot 2027-07-01 21:59Z (23:59 CEST on 07-01): TO 07-02",
      "61690SF",
      utc(2027, 7, 1, 21, 59),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20270630&date_to=20270702",
    ],
    [
      "end of February in a leap year: slot 2028-02-29 23:00Z (00:00 CET on 03-01): TO 03-02",
      "00700WS",
      utc(2028, 2, 29, 23),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=00700WS&sensor_code=HS&date_from=20280228&date_to=20280302",
    ],
  ];
  for (const [label, scode, slot, want] of cases)
    it(label, async () => {
      assert.equal((await suedtirolUrlBuilder())(scode, slot), want);
    });
  it("the strings above equal the helper's independent window rule (FROM = date(slot − 32 h), TO = date(slot) + 1 day)", () => {
    for (const [, scode, slot, want] of cases) {
      assert.equal(urlAt(scode, slot), want);
      const w = windowOf(slot);
      assert.equal(urlFor(scode, w.from, w.to), want);
    }
  });
  it("suedtirolWindowDates equals the independent rule every 10 min over a winter week and both DST weeks", async () => {
    const m = (await import("../../../src/depth-snapshots.ts")) as unknown as Record<
      string,
      unknown
    >;
    const f = m["suedtirolWindowDates"] as (s: number) => { from: string; to: string };
    assert.equal(typeof f, "function", "no export suedtirolWindowDates");
    assert.deepEqual(f(utc(2026, 12, 4, 3)), { from: "20261202", to: "20261205" });
    for (const start of [utc(2026, 12, 1), utc(2026, 10, 22), utc(2027, 3, 25)])
      for (let t = start; t < start + 7 * 24 * HOUR; t += 10 * MIN)
        assert.deepEqual(f(t), windowOf(t), new Date(t).toISOString());
  });
  it("deterministic from the slot: every instant of one local day (outside the FROM change) gives the same URL", async () => {
    const f = await suedtirolUrlBuilder();
    const base = utc(2026, 12, 4, 7); // 08:00 CET; FROM changes again at 2026-12-05 07:00Z
    const want = f("61690SF", base);
    for (const dt of [0, 1, MIN, HOUR, 10 * HOUR, 15 * HOUR + 59 * MIN])
      assert.equal(f("61690SF", base + dt), want);
    assert.notEqual(f("61690SF", utc(2026, 12, 4, 23)), want); // 00:00 CET on 12-05: TO moves
  });
});

// ---------------------------------------------------------------- the real samples

describe("§20.21 reader on the real samples (newest first → ascending output)", () => {
  for (const [file, opts, n] of [
    [FILE_61690SF, R61, 364],
    [FILE_74200MS, R74, 220],
  ] as const)
    it(`${file}: ${String(n)} readings ascending, at_ms from the label, mm = cm × 10 cut toward zero`, async () => {
      const p = await read(fixtureText(file), opts);
      const rows = fixtureRows(file);
      const want = rows
        .map((r) => ({ at_ms: instantOf(r.date), mm: mmOf(r.value) }))
        .sort((a, b) => a.at_ms - b.at_ms);
      assert.deepEqual(validOf(p), want);
      assert.equal(p.readings.length, n);
      for (let i = 1; i < p.readings.length; i++)
        assert.ok(p.readings[i]!.at_ms > p.readings[i - 1]!.at_ms, "readings not ascending");
      assert.equal(p.through_ms, utc(2026, 12, 4, 11, 30));
      assert.deepEqual(
        p.stamps,
        want.map((r) => r.at_ms),
      );
    });
  it("Piz La Ila 2026-12-04: 12:00 CET 29.1 cm → 291 mm (11:00Z); 12:30 CET 26.8 cm → 268 mm (11:30Z)", async () => {
    const p = await read(fixtureText(FILE_61690SF), R61);
    const v = new Map(validOf(p).map((r) => [r.at_ms, r.mm]));
    assert.equal(v.get(utc(2026, 12, 4, 11)), 291);
    assert.equal(v.get(utc(2026, 12, 4, 11, 30)), 268);
    assert.deepEqual(p.readings.at(-1), { at_ms: utc(2026, 12, 4, 11, 30), mm: 268 });
  });
  it("the oldest reading of 61690SF is 2026-12-02 00:00 CET = 2026-12-01T23:00Z (30.0 cm → 300 mm)", async () => {
    const p = await read(fixtureText(FILE_61690SF), R61);
    assert.deepEqual(p.readings[0], { at_ms: utc(2026, 12, 1, 23), mm: 300 });
  });
});

describe("§20.21 + §20.3: the anchor at 08:00 Europe/Rome (07:00Z in winter), ±120 min, on real days", () => {
  // Expected values computed by hand from the saved rows (cm × 10 cut toward zero on the decimal string, lower median of the
  // 25 readings 05:00Z..09:00Z = 06:00..10:00 CET).
  const cases: [string, string, ReadOpts, number, number][] = [
    ["Piz La Ila 2026-12-02 08:00 CET", FILE_61690SF, R61, utc(2026, 12, 2, 7), 292],
    ["Piz La Ila 2026-12-03 08:00 CET", FILE_61690SF, R61, utc(2026, 12, 3, 7), 297],
    ["Piz La Ila 2026-12-04 08:00 CET", FILE_61690SF, R61, utc(2026, 12, 4, 7), 297],
    ["Seiser Alm Zallinger 2026-12-03 08:00 CET", FILE_74200MS, R74, utc(2026, 12, 3, 7), 290],
    ["Seiser Alm Zallinger 2026-12-04 08:00 CET", FILE_74200MS, R74, utc(2026, 12, 4, 7), 290],
  ];
  for (const [label, file, opts, a, mm] of cases)
    it(`${label} → ${String(mm)} mm from 25 readings`, async () => {
      const p = await read(fixtureText(file), opts);
      const r = anchorValue(validOf(p), a, 4000);
      assert.ok("mm" in r, JSON.stringify(r));
      assert.equal(r.mm, mm);
      assert.equal(r.used.length, 25);
    });
  it("the anchor uses exactly 05:00Z..09:00Z (06:00..10:00 CET, both ends included)", async () => {
    const p = await read(fixtureText(FILE_61690SF), R61);
    const a = anchorValue(validOf(p), utc(2026, 12, 4, 7), 4000);
    const times = a.used.map((r) => r.at_ms).sort((x, y) => x - y);
    assert.equal(times[0], utc(2026, 12, 4, 5));
    assert.equal(times.at(-1), utc(2026, 12, 4, 9));
  });
  it("Piz La Ila: the day ending 2026-12-03 08:00 rose 297 − 292 = 5 mm; the next 297 − 297 = 0", async () => {
    const p = await read(fixtureText(FILE_61690SF), R61);
    const v = [2, 3, 4].map((d) => anchorValue(validOf(p), utc(2026, 12, d, 7), 4000));
    assert.ok(v.every((x) => "mm" in x));
    const mm = v.map((x) => ("mm" in x ? x.mm : NaN));
    assert.deepEqual([mm[1]! - mm[0]!, mm[2]! - mm[1]!], [5, 0]);
  });
});

// ---------------------------------------------------------------- mm conversion

describe("§20.21 mm = cm × 10 cut toward zero, then the sign, on the decimal string", () => {
  const table: [string, number][] = [
    ["0", 0],
    ["0.0", 0],
    ["0.09", 0],
    ["0.099", 0],
    ["0.1", 1],
    ["0.19", 1],
    ["1", 10],
    ["2.3", 23],
    ["4.1", 41],
    ["8.2", 82],
    ["16.4", 164],
    ["26.8", 268],
    ["26.80", 268],
    ["26.800", 268],
    ["26.89", 268], // half up / round would give 269
    ["26.899", 268],
    ["29.15", 291], // round would give 292
    ["100.05", 1000],
    ["400", 4000],
    ["9999.999", 99999], // the largest token of the grammar
  ];
  it(`${String(table.length)} tokens in one body: ${table.map(([t, m]) => `${t}→${String(m)}`).join(", ")}`, async () => {
    const start = utc(2026, 12, 4, 6);
    const rows: Row[] = table
      .map(([tok], i) => ({ date: romeLabel(start + i * 10 * MIN), value: tok }))
      .reverse();
    const p = await read(bodyOf(rows), SYN);
    assert.deepEqual(
      validOf(p).map((r) => r.mm),
      table.map(([, m]) => m),
    );
  });
  it("the helper's own decimal rule agrees with the table (independent check)", () => {
    for (const [tok, mm] of table) assert.equal(mmOf(tok), mm, tok);
  });
});

describe("§20.21 null → missing; negative → negative mm, then §20.3 item 1 (the body still reads)", () => {
  it("[t, null]: no reading at t; stamps and through_ms still include t", async () => {
    const vals = new Map([
      [S_TO, "null"],
      [S_TO - 10 * MIN, "30.0"],
      [S_TO - 20 * MIN, "null"],
    ]);
    const p = await read(bodyOf(syn((t) => vals.get(t) ?? "29.0")), SYN);
    const v = new Map(validOf(p).map((r) => [r.at_ms, r.mm]));
    assert.equal(v.has(S_TO), false);
    assert.equal(v.has(S_TO - 20 * MIN), false);
    assert.equal(v.get(S_TO - 10 * MIN), 300);
    assert.equal(p.through_ms, S_TO);
    assert.ok(p.stamps.includes(S_TO) && p.stamps.includes(S_TO - 20 * MIN));
  });
  it("all null: no valid reading, through_ms = the newest row", async () => {
    const p = await read(bodyOf(syn(() => "null")), SYN);
    assert.deepEqual(validOf(p), []);
    assert.equal(p.through_ms, S_TO);
  });
  it("nulls are never 0: an anchor with 2 values and 23 nulls has no depth", async () => {
    const p = await read(
      bodyOf(syn((t) => (t === S_FROM + HOUR || t === S_FROM + 2 * HOUR ? "30.0" : "null"))),
      SYN,
    );
    const a = anchorValue(validOf(p), utc(2026, 12, 4, 7), 4000);
    assert.ok(!("mm" in a), JSON.stringify(a));
  });
  // §20.21 (amended 2026-12-04): mm = the magnitude of cm × 10 cut toward zero, then the sign; a negative value gives a
  // negative mm and §20.3 item 1 applies: −50 ≤ mm ≤ 0 reads as 0 (bare-ground jitter), below −50 is invalid.
  // Checked on the reader plus the §20.3 anchor together: an anchor whose readings are all one value.
  for (const [tok, want] of [
    ["-0.1", 0], // −1 mm
    ["-0.05", 0], // −0.5 mm cut toward zero → 0
    ["-0.5", 0], // −5 mm
    ["-1", 0], // −10 mm
    ["-2.37", 0], // −23 mm (cut toward zero, not floor −24)
    ["-5.0", 0], // −50 mm: the edge, still 0
    ["-5.09", 0], // −50.9 → −50 (cut toward zero): still 0
    ["-5.1", null], // −51 mm: invalid
    ["-12.3", null], // −123 mm
    ["-9999.999", null],
  ] as const)
    it(`VALUE ${tok}: the body reads, the stamp is kept, and an anchor of only ${tok} is ${want === null ? "no depth (invalid)" : `${String(want)} mm`}`, async () => {
      const mixed = await read(bodyOf(syn((t) => (t === S_FROM + HOUR ? tok : "30.0"))), SYN);
      assert.ok(mixed.stamps.includes(S_FROM + HOUR));
      assert.equal(mixed.stamps.length, 19);
      const p = await read(bodyOf(syn(() => tok)), SYN);
      const a = anchorValue(validOf(p), utc(2026, 12, 4, 7), 4000);
      if (want === null) assert.ok(!("mm" in a), JSON.stringify(a).slice(0, 200));
      else assert.ok("mm" in a && a.mm === want, JSON.stringify(a).slice(0, 200));
    });
  it("small negatives never read as a negative depth: every valid reading of a −2.37 cm body is ≥ −50 and the anchor 0", async () => {
    const p = await read(bodyOf(syn(() => "-2.37")), SYN);
    for (const r of validOf(p)) assert.ok(r.mm >= -50 && r.mm <= 0, JSON.stringify(r));
  });
  it("control: 0.0 everywhere is a real 0 mm anchor (bare ground is not range)", async () => {
    const p = await read(bodyOf(syn(() => "0.0")), SYN);
    const a = anchorValue(validOf(p), utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a && a.mm === 0, JSON.stringify(a).slice(0, 200));
  });
  it("above max_hs_mm is range: 400.0 cm (4000 mm) counts with max_hs_mm 4000, 400.1 cm (4001 mm) does not", async () => {
    const ok = await read(bodyOf(syn(() => "400.0")), SYN);
    const a = anchorValue(validOf(ok), utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a && a.mm === 4000, JSON.stringify(a));
    const hi = await read(bodyOf(syn(() => "400.1")), SYN);
    const b = anchorValue(validOf(hi), utc(2026, 12, 4, 7), 4000);
    assert.ok(!("mm" in b), JSON.stringify(b));
  });
});

// ---------------------------------------------------------------- refusals: value tokens

describe("§20.21 refusals: VALUE tokens (grammar -?\\d+(\\.\\d+)? or null only)", () => {
  it("any number of fraction digits is read, only the first counts: 26.799999999999997 is 267 mm, 26.8123 is 268 mm", async () => {
    for (const [tok, mm] of [
      ["26.799999999999997", 267],
      ["26.8123", 268],
    ] as const) {
      const p = await read(bodyOf(syn((t) => (t === S_FROM + HOUR ? tok : "30.0"))), SYN);
      assert.equal(p.readings.find((r) => r.at_ms === S_FROM + HOUR)?.mm, mm, tok);
    }
  });
  it("5 or more integer digits is an invalid reading (skipped), not a refusal of the body", async () => {
    for (const tok of ["10000", "-99999", "12345.6"]) {
      const p = await read(bodyOf(syn((t) => (t === S_FROM + HOUR ? tok : "30.0"))), SYN);
      assert.equal(
        p.readings.some((r) => r.at_ms === S_FROM + HOUR),
        false,
        tok,
      );
      assert.ok(p.stamps.includes(S_FROM + HOUR), tok);
      assert.equal(p.readings.length, p.stamps.length - 1, tok);
    }
  });
  for (const tok of [
    "2.68e1",
    "1E1",
    "26.8e0",
    "1e-1",
    "NaN",
    "Infinity",
    "-Infinity",
    '"26.8"',
    '"null"',
    '""',
    "true",
    "false",
    "[]",
    "{}",
    "26.",
    ".5",
    "+26.8",
    "0x1A",
    "- 26.8",
  ])
    it(`VALUE ${tok} refuses the whole body`, async () => {
      await refuses(bodyOf(syn((t) => (t === S_FROM + HOUR ? tok : "30.0"))), SYN);
    });
  it("an exponent token in the newest row of the real sample (derived fixture) refuses it", async () => {
    await refuses(fixtureText(DERIVED.exponent), R74);
  });
});

// ---------------------------------------------------------------- refusals: shape

describe("§20.21 refusals: shape and key set", () => {
  const real = fixtureText(FILE_74200MS);
  const one = (obj: string): string => `[\n${obj}\n]`;
  const d = romeLabel(S_TO);
  for (const [label, text] of [
    ["an empty array", "[]"],
    ["an empty array with spaces", "[ ]"],
    ["an empty body", ""],
    ["not JSON (an HTML error page)", "<html><body>503 Service Unavailable</body></html>"],
    ["a truncated body", real.slice(0, 2000)],
    ["an object instead of an array", `{"DATE":"${d}","VALUE":30.0}`],
    ["the array wrapped in an object", `{"data":${bodyOf(syn())}}`],
    ["null", "null"],
    ["an array of arrays", `[["${d}",30.0]]`],
    ["an array holding null", "[null]"],
    ["an array holding a string", `["${d}"]`],
    ["a row with an extra key", one(`{"DATE":"${d}","VALUE":30.0,"UNIT":"cm"}`)],
    ["a row without VALUE", one(`{"DATE":"${d}"}`)],
    ["a row without DATE", one(`{"VALUE":30.0}`)],
    ["a row with lower-case keys", one(`{"date":"${d}","value":30.0}`)],
    ["a row with key VALUES", one(`{"DATE":"${d}","VALUES":30.0}`)],
    ["a row with DATE twice", one(`{"DATE":"${d}","DATE":"${d}","VALUE":30.0}`)],
    ["a row with VALUE twice", one(`{"DATE":"${d}","VALUE":30.0,"VALUE":31.0}`)],
    ["text after the array", `${bodyOf(syn())}\n[]`],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(text, SYN);
    });
  it("the derived empty-array fixture is refused", async () => {
    assert.equal(fixtureText(DERIVED.empty).trim(), "[]");
    await refuses(fixtureText(DERIVED.empty), R74);
  });
  it("control: the same rows written compactly (other whitespace) read the same", async () => {
    const rows = syn();
    const compact = JSON.stringify(rows.map((r) => ({ DATE: r.date, VALUE: Number(r.value) })));
    const a = await read(compact, SYN);
    const b = await read(bodyOf(rows), SYN);
    assert.deepEqual(validOf(a), validOf(b));
  });
});

// ---------------------------------------------------------------- refusals: DATE and the zone label

describe("§20.21 refusals: DATE form and the CET/CEST label", () => {
  const swap = (date: string) => bodyOf(syn().map((r, i) => (i === 3 ? { ...r, date } : r)));
  // row 3 of syn() is 2026-12-04 09:30 CET (08:30Z)
  it("control: row 3 of the synthetic body is 2026-12-04T09:30:00CET", () => {
    assert.equal(syn()[3]!.date, "2026-12-04T09:30:00CET");
  });
  for (const date of [
    "2026-12-04T09:30:00CEST", // wrong label: CEST in December
    "2026-12-04T10:30:00CEST", // same instant as 09:30 CET, but the label is wrong for December
    "2026-12-04T09:30:00",
    "2026-12-04T09:30:00Z",
    "2026-12-04T09:30:00UTC",
    "2026-12-04T09:30:00GMT",
    "2026-12-04T09:30:00MEZ",
    "2026-12-04T09:30:00cet",
    "2026-12-04T09:30:00+01:00",
    "2026-12-04T09:30:00 CET",
    "2026-12-04T09:30:00CET ",
    "2026-12-04 09:30:00CET",
    "2026-12-04T09:30CET",
    "2026-12-04T09:30:00.000CET",
    "2026-12-4T09:30:00CET",
    "04.12.2026 09:30:00CET",
    "2026-12-04T09:30:00CETX",
  ])
    it(`DATE ${JSON.stringify(date)} refuses the whole body`, async () => {
      await refuses(swap(date), SYN);
    });
  for (const [label, raw] of [
    ["DATE as a number", "1796376600000"],
    ["DATE null", "null"],
  ] as const)
    it(`${label} is refused`, async () => {
      const rows = syn();
      const text = bodyOf(rows).replace(`"DATE":"${rows[3]!.date}"`, `"DATE":${raw}`);
      assert.ok(text.includes(`"DATE":${raw}`));
      await refuses(text, SYN);
    });
  it("a CEST label on the newest row of the real December sample (derived fixture) is refused", async () => {
    await refuses(fixtureText(DERIVED.cestInDecember), R74);
  });
  it("summer: a July body labelled CEST reads; the same instants labelled CET are refused", async () => {
    const from = utc(2027, 7, 15, 4);
    const to = utc(2027, 7, 15, 8);
    const rows = series(from, to, () => "0.0");
    assert.ok(rows.every((r) => r.date.endsWith("CEST")));
    const o: ReadOpts = { dateFrom: "20270714", fetchedAtMs: to + 5 * MIN };
    const p = await read(bodyOf(rows), o);
    assert.equal(p.stamps.length, rows.length);
    assert.equal(p.through_ms, to);
    // the same instants written as UTC+01:00 with the CET label (wrong in July)
    const asCet = rows.map((r) => ({
      date: `${new Date(instantOf(r.date) + HOUR).toISOString().slice(0, 19)}CET`,
      value: r.value,
    }));
    assert.equal(instantOf(asCet[0]!.date), to); // the same instant, written with the wrong label
    await refuses(bodyOf(asCet), o);
  });
});

describe("§20.21 the label settles the repeated hour at the autumn change (2026-10-25, 03:00 CEST → 02:00 CET)", () => {
  // 00:00Z .. 02:00Z: 02:00..02:50 CEST (00:00..00:50Z), then 02:00..02:50 CET (01:00..01:50Z), then 03:00 CET.
  const from = utc(2026, 10, 24, 22); // 00:00 CEST on 10-25
  const to = utc(2026, 10, 25, 2);
  const o: ReadOpts = { dateFrom: "20261025", fetchedAtMs: to + 5 * MIN };
  const value = (t: number) => (t < utc(2026, 10, 25, 1) ? "40.0" : "41.0");
  it("the body reads; 02:30 CEST = 00:30Z (400 mm) and 02:30 CET = 01:30Z (410 mm) are two readings", async () => {
    const rows = series(from, to, value);
    assert.ok(rows.some((r) => r.date === "2026-10-25T02:30:00CEST"));
    assert.ok(rows.some((r) => r.date === "2026-10-25T02:30:00CET"));
    const p = await read(bodyOf(rows), o);
    const v = new Map(validOf(p).map((r) => [r.at_ms, r.mm]));
    assert.equal(v.get(utc(2026, 10, 25, 0, 30)), 400);
    assert.equal(v.get(utc(2026, 10, 25, 1, 30)), 410);
    assert.equal(p.stamps.length, 25); // 4 h + 1 on the 10-min grid, no instant twice
    assert.equal(p.through_ms, to);
  });
  it("03:00 CEST on 10-25 (the instant 01:00Z, which is already CET) is a wrong label", async () => {
    const rows = series(from, to, value).map((r) =>
      r.date === "2026-10-25T02:00:00CET" ? { ...r, date: "2026-10-25T03:00:00CEST" } : r,
    );
    await refuses(bodyOf(rows), o);
  });
  it("02:30 CEST written as 02:30 CET twice (the repeated hour labelled CET both times) is refused", async () => {
    const rows = series(from, to, value).map((r) =>
      r.date === "2026-10-25T02:30:00CEST" ? { ...r, date: "2026-10-25T02:30:00CET" } : r,
    );
    await refuses(bodyOf(rows), o);
  });
});

describe("§20.21 the spring change (2027-03-28, 02:00 CET → 03:00 CEST): labels must match", () => {
  const from = utc(2027, 3, 27, 23); // 00:00 CET on 03-28
  const to = utc(2027, 3, 28, 3);
  const o: ReadOpts = { dateFrom: "20270328", fetchedAtMs: to + 5 * MIN };
  it("a correctly labelled body reads (…01:50 CET, then 03:00 CEST; no 02:xx local)", async () => {
    const rows = series(from, to, () => "50.0");
    assert.ok(!rows.some((r) => r.date.startsWith("2027-03-28T02:")));
    const p = await read(bodyOf(rows), o);
    assert.equal(p.stamps.length, 25);
  });
  it("02:30 CET (= 01:30Z, when Rome is already CEST) is refused", async () => {
    const rows = series(from, to, () => "50.0").map((r) =>
      r.date === "2027-03-28T03:30:00CEST" ? { ...r, date: "2027-03-28T02:30:00CET" } : r,
    );
    await refuses(bodyOf(rows), o);
  });
  it("01:30 CEST (= 23:30Z on 03-27, when Rome is still CET) is refused", async () => {
    const rows = series(from, to, () => "50.0").map((r) =>
      r.date === "2027-03-28T00:30:00CET" ? { ...r, date: "2027-03-28T01:30:00CEST" } : r,
    );
    await refuses(bodyOf(rows), o);
  });
});

// ---------------------------------------------------------------- refusals: order, duplicates, grid

describe("§20.21 refusals: order (strictly descending), duplicates, the 10-minute grid", () => {
  it("the whole list ascending (derived fixture: the real 74200MS rows reversed) is refused", async () => {
    await refuses(fixtureText(DERIVED.ascending), R74);
  });
  it("a duplicate row (derived fixture: the real 08:00 CET row twice) is refused", async () => {
    await refuses(fixtureText(DERIVED.duplicate), R74);
  });
  it("a duplicate time with another value is refused", async () => {
    const rows = syn();
    rows.splice(4, 0, { date: rows[4]!.date, value: "31.0" });
    await refuses(bodyOf(rows), SYN);
  });
  it("two rows swapped is refused", async () => {
    const rows = syn();
    [rows[5], rows[6]] = [rows[6]!, rows[5]!];
    await refuses(bodyOf(rows), SYN);
  });
  it("a synthetic body in ascending order is refused", async () => {
    await refuses(bodyOf(syn().reverse()), SYN);
  });
  for (const t of ["09:35:00", "09:30:30", "09:31:00", "09:39:59"])
    it(`a time off the 10-minute grid (${t}) is refused`, async () => {
      const rows = syn().map((r, i) => (i === 3 ? { ...r, date: `2026-12-04T${t}CET` } : r));
      await refuses(bodyOf(rows), SYN);
    });
  it("control: a gap (rows left out) is not a refusal", async () => {
    const rows = syn().filter((_, i) => i !== 4 && i !== 5 && i !== 6);
    const p = await read(bodyOf(rows), SYN);
    assert.equal(validOf(p).length, 16);
  });
  it("control: a single row reads", async () => {
    const p = await read(bodyOf(syn().slice(0, 1)), SYN);
    assert.deepEqual(validOf(p), [{ at_ms: S_TO, mm: 300 }]);
  });
});

// ---------------------------------------------------------------- refusals: the window

describe("§20.21 refusals: a time outside [FROM 00:00 local, fetched_at + 10 min]", () => {
  const real = fixtureText(FILE_74200MS);
  it("FROM 00:00 local is 23:00Z the day before in winter (helper check)", () => {
    assert.equal(romeMidnight("20261203"), utc(2026, 12, 2, 23));
    assert.equal(romeMidnight("20270715"), utc(2027, 7, 14, 22));
  });
  it("74200MS read with FROM 20261203: its oldest row is exactly 12-03 00:00 CET (in the window)", async () => {
    assert.equal((await read(real, R74)).readings.length, 220);
  });
  it("74200MS read with FROM 20261204 (rows from 12-03 are before 00:00 local) is refused", async () => {
    await refuses(real, { ...R74, dateFrom: "20261204", dateTo: "20261206" });
  });
  it("61690SF read with FROM 20261203 (it holds 12-02) is refused", async () => {
    await refuses(fixtureText(FILE_61690SF), { ...R61, dateFrom: "20261203" });
  });
  it("control: a body starting after FROM 00:00 (74200MS read with FROM 20261202 … 20261205) is accepted", async () => {
    const p = await read(real, { ...R74, dateFrom: "20261202" });
    assert.equal(p.readings.length, 220);
  });
  it("one row 10 min before FROM 00:00 local (23:50 CET) is refused", async () => {
    const rows = series(utc(2026, 12, 2, 22, 50), utc(2026, 12, 3, 1), () => "29.0");
    await refuses(bodyOf(rows), { dateFrom: "20261203", fetchedAtMs: utc(2026, 12, 3, 1, 5) });
    const ok = series(utc(2026, 12, 2, 23), utc(2026, 12, 3, 1), () => "29.0");
    const p = await read(bodyOf(ok), { dateFrom: "20261203", fetchedAtMs: utc(2026, 12, 3, 1, 5) });
    assert.equal(p.readings.length, 13);
  });
  it("the newest row exactly fetched_at + 10 min is accepted (11:30Z row, fetched 11:20Z)", async () => {
    const p = await read(real, { dateFrom: "20261203", fetchedAtMs: utc(2026, 12, 4, 11, 20) });
    assert.equal(p.through_ms, utc(2026, 12, 4, 11, 30));
  });
  it("rows after fetched_at are not a refusal of the reader (the snapshot builder drops them)", async () => {
    const p = await read(real, {
      dateFrom: "20261203",
      fetchedAtMs: utc(2026, 12, 4, 11, 19, 59) + 999,
    });
    assert.equal(p.through_ms, utc(2026, 12, 4, 11, 30));
  });
  // The body has no station field: the station code is checked only through the URL (§20.21 "Station id").
  it("the request URL of another station than the one asked for is refused", async () => {
    await refuses(real, { ...R74, url: urlFor("61690SF", "20261203", "20261205") });
  });
  for (const [label, from, to] of [
    ["date_to = date_from + 1 day (no round asks for that)", "20261203", "20261204"],
    ["date_to = date_from + 4 days", "20261203", "20261207"],
    ["date_to before date_from", "20261205", "20261203"],
  ] as const)
    it(`a request window with ${label} is refused`, async () => {
      await refuses(real, { ...R74, dateFrom: from, dateTo: to });
    });
  for (const [label, url] of [
    [
      "sensor_code HN",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HN&date_from=20261203&date_to=20261205",
    ],
    [
      "parameters in another order",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_to=20261205&date_from=20261203",
    ],
    [
      "another host",
      "https://geoservices.example.org/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "the scheme http:",
      "http://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "dates with dashes",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=2026-12-03&date_to=2026-12-05",
    ],
  ] as const)
    it(`a request URL with ${label} is refused`, async () => {
      await refuses(real, { ...R74, url });
    });
  it("control: the saved sample's own request URL (74200MS, 20261203 … 20261205) reads", async () => {
    const p = await read(real, {
      ...R74,
      url: "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=74200MS&sensor_code=HS&date_from=20261203&date_to=20261205",
    });
    assert.equal(p.readings.length, 220);
  });
  it("a body from the future (fetched 2026-12-04 08:00Z, rows to 11:30Z) is read whole by the reader", async () => {
    const p = await read(real, { dateFrom: "20261203", fetchedAtMs: utc(2026, 12, 4, 8) });
    assert.equal(p.readings.length, 220);
  });
});
