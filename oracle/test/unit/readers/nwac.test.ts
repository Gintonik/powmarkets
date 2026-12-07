// docs/oracle.md §20.18 (NWAC reader, consent-gated): the URL builder and the reader of one-station
// https://nwac.us/weather/graph-data bodies, plus the §20.3 anchor on a real day. Written from the spec only.
//  - URL (exactly): https://nwac.us/weather/graph-data?stations=nwac%3A<nwac_id>&vars=snow_depth&from=<ISO>&to=<ISO>
//    &units=default, parameters in that order, <ISO> = YYYY-MM-DDTHH:MM:SS.000Z, ':' as %3A (URLSearchParams, so
//    also inside the times); to = the slot floored to the hour, from = to − 32 h.
//  - Body: series[] with exactly one entry: variable snow_depth, kind raw, unit in, decimals 0, key nwac:<id>,
//    stid "<id>"; points [[epoch ms, value], …]; a value is an integer token -?\d{1,4} (inches) or null (no
//    reading); timestamps integer ms, whole hours, strictly ascending, no duplicates. Anything else refuses the
//    body. mm = floor(inches × 254 / 10), integers (rounded down, as §3.7).
// Interfaces as ASSUMED in test/helpers/nwac.ts (nwacDepth, nwacUrl). No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HOUR,
  REAL_27_TEXT,
  REAL_54_TEXT,
  bodyForUrl,
  hourly,
  nwacBody,
  nwacReader,
  nwacUrlBuilder,
  nwacUrlTo,
  parseNwacUrl,
  realPoints,
  realSeries,
  utc,
  type BodyOpts,
  type NwacParse,
  type Tok,
} from "../../helpers/nwac.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = async (text: string, id = 27): Promise<NwacParse> => (await nwacReader())(text, id);
const mms = (p: NwacParse) => p.readings.map((r) => r.mm);

/** Refused: throws an Error (never returns a result). */
async function refuses(text: string, id = 27): Promise<Error> {
  const f = await nwacReader();
  let caught: unknown = null;
  try {
    const r = f(text, id);
    assert.fail(`not refused: ${JSON.stringify(r).slice(0, 300)}`);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, String(caught));
  assert.ok(!/AssertionError/.test(caught.name), caught.message);
  assert.ok(!(caught instanceof RangeError), `stack or range failure: ${caught.message}`);
  return caught;
}

const T0 = utc(2026, 12, 2, 10); // a whole hour
const pts = (vals: Tok[], start = T0): [number, Tok][] => vals.map((v, i) => [start + i * HOUR, v]);
const body = (o: BodyOpts) => nwacBody(o);

// ---------------------------------------------------------------- the helper's samples (self-check)

describe("test inputs: the real one-station bodies", () => {
  it("nwacBody() with no options is byte-identical to the real station-27 body", () => {
    assert.equal(nwacBody(), REAL_27_TEXT);
  });
  it("each real body holds one series with the spec fields and 260 whole-hour points, no null", () => {
    for (const id of [27, 54] as const) {
      const s = realSeries(id);
      assert.equal(s["key"], `nwac:${String(id)}`);
      assert.equal(s["stid"], String(id));
      assert.equal(s["variable"], "snow_depth");
      assert.equal(s["kind"], "raw");
      assert.equal(s["unit"], "in");
      assert.equal(s["decimals"], 0);
      assert.equal(s.points.length, 260);
      assert.equal(s.points[0]![0], utc(2026, 11, 23, 0));
      assert.equal(s.points.at(-1)![0], utc(2026, 12, 3, 19));
    }
    assert.equal((JSON.parse(REAL_54_TEXT) as { series: unknown[] }).series.length, 1);
  });
});

// ---------------------------------------------------------------- URL builder

describe("§20.18 URL builder: the exact string", () => {
  const cases: [string, number, number, string][] = [
    [
      "station 27, slot 2026-12-03 19:44:18Z (the research run): to 19:00Z, from 2026-12-02 11:00Z",
      27,
      Date.parse("2026-12-03T19:44:18Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A27&vars=snow_depth&from=2026-12-02T11%3A00%3A00.000Z&to=2026-12-03T19%3A00%3A00.000Z&units=default",
    ],
    [
      "slot exactly on the hour (19:00:00.000Z) keeps that hour",
      27,
      Date.parse("2026-12-03T19:00:00.000Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A27&vars=snow_depth&from=2026-12-02T11%3A00%3A00.000Z&to=2026-12-03T19%3A00%3A00.000Z&units=default",
    ],
    [
      "slot 18:59:59.999Z floors to 18:00Z",
      54,
      Date.parse("2026-12-03T18:59:59.999Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A54&vars=snow_depth&from=2026-12-02T10%3A00%3A00.000Z&to=2026-12-03T18%3A00%3A00.000Z&units=default",
    ],
    [
      "across a month and a year (slot 2027-01-01 03:07Z, from 2026-12-30 19:00Z)",
      5,
      Date.parse("2027-01-01T03:07:00Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A5&vars=snow_depth&from=2026-12-30T19%3A00%3A00.000Z&to=2027-01-01T03%3A00%3A00.000Z&units=default",
    ],
    [
      "the largest id 9999, the 11:00 PST slot (19:00Z)",
      9999,
      Date.parse("2026-12-10T19:00:00Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A9999&vars=snow_depth&from=2026-12-09T11%3A00%3A00.000Z&to=2026-12-10T19%3A00%3A00.000Z&units=default",
    ],
    [
      "the smallest id 1",
      1,
      Date.parse("2026-12-10T21:00:00Z"),
      "https://nwac.us/weather/graph-data?stations=nwac%3A1&vars=snow_depth&from=2026-12-09T13%3A00%3A00.000Z&to=2026-12-10T21%3A00%3A00.000Z&units=default",
    ],
  ];
  for (const [label, id, slot, want] of cases)
    it(label, async () => {
      assert.equal((await nwacUrlBuilder())(id, slot), want);
    });
  it("the hand-built strings above equal URLSearchParams of the site's own form (independent check)", () => {
    for (const [, id, slot, want] of cases) {
      const to = Math.floor(slot / HOUR) * HOUR;
      const q = new URLSearchParams({
        stations: `nwac:${String(id)}`,
        vars: "snow_depth",
        from: new Date(to - 32 * HOUR).toISOString(),
        to: new Date(to).toISOString(),
        units: "default",
      });
      assert.equal(`https://nwac.us/weather/graph-data?${q.toString()}`, want);
      assert.equal(nwacUrlTo(id, to), want);
    }
  });
  it("deterministic from the slot: every instant within one hour gives the same URL", async () => {
    const f = await nwacUrlBuilder();
    const h = utc(2026, 12, 10, 19);
    const want = f(27, h);
    for (const dt of [0, 1, 60_000, 30 * 60_000, HOUR - 1]) assert.equal(f(27, h + dt), want);
    assert.notEqual(f(27, h + HOUR), want);
  });
});

// ---------------------------------------------------------------- real bodies

describe("§20.18 reader on the real samples", () => {
  for (const id of [27, 54] as const)
    it(`station ${String(id)}: 260 readings, at_ms = the point time, mm = floor(inches × 25.4)`, async () => {
      const p = await read(id === 27 ? REAL_27_TEXT : REAL_54_TEXT, id);
      const real = realSeries(id).points;
      assert.equal(p.readings.length, 260);
      assert.deepEqual(
        p.readings.map((r) => r.at_ms),
        real.map((x) => x[0]),
      );
      for (const [i, r] of p.readings.entries()) {
        const inches = real[i]![1];
        assert.equal(r.mm, Math.floor((inches * 254) / 10), new Date(r.at_ms).toISOString());
      }
      assert.equal(p.through_ms, utc(2026, 12, 3, 19));
      assert.deepEqual(
        p.stamps,
        real.map((x) => x[0]),
      );
    });
  it("station 27, 2026-12-03 19:00Z: 21 in → 533 mm (533.4)", async () => {
    const p = await read(REAL_27_TEXT);
    assert.deepEqual(p.readings.at(-1), { at_ms: utc(2026, 12, 3, 19), mm: 533 });
  });
});

describe("§20.18 + §20.3: the anchor on a real day (08:00 PST = 16:00Z, ±120 min)", () => {
  // nwac:27 2026-11-26 14..18Z: 16, 18, 17, 17, 17 in → 406, 457, 431, 431, 431 mm; lower median 431.
  // (Flooring each reading would give 431: the half-up rule of §20.18 decides this anchor.)
  it("nwac:27, 2026-11-26T16:00Z → 431 mm (5 readings, all within 100 mm)", async () => {
    const p = await read(REAL_27_TEXT);
    const a = anchorValue(p.readings, utc(2026, 11, 26, 16), 6000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 431);
    assert.equal(a.used.length, 5);
  });
  // nwac:27 2026-11-25 14..18Z: 11, 11, 10, 11, 11 in → 279, 279, 254, 279, 279; median 279. Day 11-26 rose 153 mm.
  it("nwac:27, 2026-11-25T16:00Z → 279 mm; the day ending 2026-11-26 08:00 rose 431 − 279 = 152 mm", async () => {
    const p = await read(REAL_27_TEXT);
    const a = anchorValue(p.readings, utc(2026, 11, 25, 16), 6000);
    const b = anchorValue(p.readings, utc(2026, 11, 26, 16), 6000);
    assert.ok("mm" in a && "mm" in b, JSON.stringify([a, b]));
    assert.equal(a.mm, 279);
    assert.equal(b.mm - a.mm, 152);
  });
  // nwac:54 2026-11-30 14..18Z: 17, 18, 19, 20, 21 in → 431, 457, 482, 508, 533; median 482.
  it("nwac:54, 2026-11-30T16:00Z (rising): 431, 457, 482, 508, 533 → 482 mm", async () => {
    const p = await read(REAL_54_TEXT, 54);
    const a = anchorValue(p.readings, utc(2026, 11, 30, 16), 6000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 482);
  });
  it("the anchor uses only the 14:00Z..18:00Z readings (both ends included)", async () => {
    const p = await read(REAL_27_TEXT);
    const a = anchorValue(p.readings, utc(2026, 11, 26, 16), 6000);
    assert.deepEqual(
      a.used.map((r) => r.at_ms).sort((x, y) => x - y),
      [14, 15, 16, 17, 18].map((h) => utc(2026, 11, 26, h)),
    );
  });
});

// ---------------------------------------------------------------- mm conversion

describe("§20.18 mm = floor(inches × 254 / 10), integer arithmetic, rounded down", () => {
  const table: [number, number][] = [
    [0, 0],
    [1, 25], // 25.4
    [2, 50], // 50.8 (half up would give 51)
    [3, 76], // 76.2
    [4, 101], // 101.6
    [5, 127], // 127.0
    [6, 152], // 152.4
    [7, 177], // 177.8
    [8, 203], // 203.2
    [9, 228], // 228.6
    [10, 254],
    [17, 431], // 431.8
    [19, 482], // 482.6
    [21, 533], // 533.4
    [22, 558], // 558.8
    [236, 5994], // 5994.4
    [9999, 253974], // 253974.6 (the largest 4-digit token)
  ];
  it(`${table.length} values read in one body: ${table.map(([i, m]) => `${String(i)}→${String(m)}`).join(", ")}`, async () => {
    const p = await read(body({ points: pts(table.map(([i]) => i)) }));
    assert.deepEqual(
      mms(p),
      table.map(([, m]) => m),
    );
  });
  it('the token "-0" reads as 0 mm', async () => {
    assert.deepEqual(mms(await read(body({ points: pts([{ raw: "-0" }]) }))), [0]);
  });
});

describe("§20.18 validity through the §20.3 rule (negative depths, max_hs_mm)", () => {
  /** Five readings of `inches` each at 14..18Z and the 16:00Z anchor with max_hs_mm 6000. */
  const anchorOf = async (inches: number) => {
    const p = await read(
      body({ points: pts([inches, inches, inches, inches, inches], utc(2026, 12, 2, 14)) }),
    );
    return anchorValue(p.readings, utc(2026, 12, 2, 16), 6000);
  };
  it("−1 in (−26 mm, floor of −25.4, within −50..0) counts as 0", async () => {
    const a = await anchorOf(-1);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 0);
  });
  it("−2 in (−51 mm, below −50) is invalid: no depth from five such readings", async () => {
    assert.ok(!("mm" in (await anchorOf(-2))));
  });
  it("236 in (5994 mm) ≤ max_hs_mm 6000 reads; 237 in (6020 mm) is invalid", async () => {
    const ok = await anchorOf(236);
    assert.ok("mm" in ok && ok.mm === 5994, JSON.stringify(ok));
    assert.ok(!("mm" in (await anchorOf(237))));
  });
});

// ---------------------------------------------------------------- null hours

describe("§20.18 null: a missing hour, no reading (the hour is still present)", () => {
  it("[t, null] gives no reading; stamps and through_ms still include t", async () => {
    const p = await read(body({ points: pts([20, null, 21, null]) }));
    assert.deepEqual(p.readings, [
      { at_ms: T0, mm: 508 },
      { at_ms: T0 + 2 * HOUR, mm: 533 },
    ]);
    assert.deepEqual(p.stamps, [T0, T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR]);
    assert.equal(p.through_ms, T0 + 3 * HOUR);
  });
  it("all null: no reading, through_ms = the last hour", async () => {
    const p = await read(body({ points: pts([null, null, null]) }));
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, T0 + 2 * HOUR);
  });
  it("null hours are never 0 (an anchor with 2 values and 3 nulls has no depth: few)", async () => {
    const p = await read(body({ points: pts([20, null, null, null, 20], utc(2026, 12, 2, 14)) }));
    const a = anchorValue(p.readings, utc(2026, 12, 2, 16), 6000);
    assert.ok(!("mm" in a), JSON.stringify(a));
  });
  it("a null TIMESTAMP ([null, 20]) is refused", async () => {
    await refuses(body({ points: [[{ raw: "null" }, 20]] }));
  });
});

// ---------------------------------------------------------------- refusals

describe("§20.18 refusals: shape", () => {
  const real = REAL_27_TEXT;
  for (const [label, text] of [
    ["an empty body", ""],
    ["not JSON (an HTML error page)", "<html><body>504 Gateway Timeout</body></html>"],
    ["a truncated body", real.slice(0, 2000)],
    ["a JSON array", "[]"],
    ["an object without series", '{"aggregated":false}'],
    ["series is an object", '{"series":{}}'],
    ["series is empty", '{"series":[]}'],
    ["series is null", '{"series":null}'],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(text);
    });
  it("two series: a second station's snow_depth (nwac:54) appended", async () => {
    const s54 = realSeries(54);
    await refuses(body({ extra: [s54] }));
  });
  it("two series: another variable (air_temp) of the same station appended", async () => {
    const extra = { ...realSeries(27), variable: "air_temp", unit: "F", points: [[T0, 30]] };
    await refuses(body({ extra: [extra] }));
  });
  it("two series: the same station's snow_depth twice", async () => {
    await refuses(body({ extra: [realSeries(27)] }));
  });
  it("control: the real top-level keys (aggregated, timezone, latest, range) are accepted", async () => {
    assert.equal((await read(REAL_27_TEXT)).readings.length, 260);
  });
});

describe("§20.18 refusals: series fields (unit, kind, decimals, variable, key, stid)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ['unit "cm"', { unit: "cm" }],
    ['unit "mm"', { unit: "mm" }],
    ['unit "IN"', { unit: "IN" }],
    ['unit "inches"', { unit: "inches" }],
    ["no unit", { unit: undefined }],
    ['kind "aggregated"', { kind: "aggregated" }],
    ['kind "derived"', { kind: "derived" }],
    ["no kind", { kind: undefined }],
    ["decimals 1", { decimals: 1 }],
    ['decimals "0" (a string)', { decimals: "0" }],
    ["no decimals", { decimals: undefined }],
    ['variable "snow_depth_24h"', { variable: "snow_depth_24h" }],
    ['variable "precipitation"', { variable: "precipitation" }],
    ["no variable", { variable: undefined }],
    ['key "nwac:54" (stid still "27")', { key: "nwac:54" }],
    ['key "27"', { key: "27" }],
    ['key "NWAC:27"', { key: "NWAC:27" }],
    ['key "nwac:027"', { key: "nwac:027" }],
    ["no key", { key: undefined }],
    ['stid "54" (key still nwac:27)', { stid: "54" }],
    ["stid 27 (a number, not a string)", { stid: 27 }],
    ['stid "027"', { stid: "027" }],
    ["no stid", { stid: undefined }],
  ];
  for (const [label, series] of cases)
    it(`${label} is refused`, async () => {
      await refuses(body({ series }));
    });
  it("the real station-54 body read for station 27 (key and stid both 54) is refused", async () => {
    await refuses(REAL_54_TEXT, 27);
  });
  it("the real station-27 body read for station 54 is refused", async () => {
    await refuses(REAL_27_TEXT, 54);
  });
  it("control: a wrong unit is refused even with only null values", async () => {
    await refuses(body({ series: { unit: "cm" }, points: pts([null, null]) }));
  });
});

describe("§20.18 refusals: value tokens (raw JSON text, integer -?\\d{1,4} or null only)", () => {
  for (const raw of [
    "21.5",
    "21.0",
    "-21.5",
    "0.5",
    "2e1",
    "1E1",
    "21e0",
    "10000",
    "-10000",
    "99999",
    '"21"',
    "true",
    "false",
    "[]",
    "{}",
  ])
    it(`value ${raw} is refused (the whole body)`, async () => {
      await refuses(body({ points: [...pts([20, 20]), [T0 + 2 * HOUR, { raw }]] }));
    });
  it("a float token anywhere refuses the round even if the other 259 real points are fine (21.5 at the end)", async () => {
    const real = realSeries(27).points.map(([t, v]) => [t, v] as [number, Tok]);
    real[real.length - 1] = [real.at(-1)![0], { raw: "21.5" }];
    await refuses(body({ points: real }));
  });
});

describe("§20.18 refusals: timestamps (integer ms, whole hours, strictly ascending, unique)", () => {
  const cases: [string, [number | { raw: string }, Tok][]][] = [
    [
      "a duplicate hour with the same value",
      [
        [T0, 20],
        [T0 + HOUR, 21],
        [T0 + HOUR, 21],
      ],
    ],
    [
      "a duplicate hour with another value",
      [
        [T0, 20],
        [T0 + HOUR, 21],
        [T0 + HOUR, 22],
      ],
    ],
    [
      "two hours out of order",
      [
        [T0 + HOUR, 21],
        [T0, 20],
        [T0 + 2 * HOUR, 22],
      ],
    ],
    [
      "the whole list descending",
      [
        [T0 + 2 * HOUR, 22],
        [T0 + HOUR, 21],
        [T0, 20],
      ],
    ],
    [
      "a time 1 ms past the hour",
      [
        [T0, 20],
        [T0 + HOUR + 1, 21],
      ],
    ],
    [
      "a half hour (xx:30)",
      [
        [T0, 20],
        [T0 + HOUR / 2, 21],
      ],
    ],
    [
      "a time as a string",
      [
        [T0, 20],
        [{ raw: `"${String(T0 + HOUR)}"` }, 21],
      ],
    ],
    [
      "a time with a fraction (…000.0)",
      [
        [T0, 20],
        [{ raw: `${String(T0 + HOUR)}.0` }, 21],
      ],
    ],
    [
      "a time in exponent form",
      [
        [T0, 20],
        [{ raw: "1.7953956e12" }, 21],
      ],
    ],
    [
      "a time in seconds, not ms",
      [
        [T0, 20],
        [(T0 + HOUR) / 1000, 21],
      ],
    ],
  ];
  for (const [label, points] of cases)
    it(`${label} is refused`, async () => {
      await refuses(body({ points }));
    });
  it("a duplicate hour among the real points refuses the whole body", async () => {
    const real = realSeries(27).points.map(([t, v]) => [t, v] as [number, Tok]);
    real.splice(100, 0, real[100]!);
    await refuses(body({ points: real }));
  });
  it("control: a gap (an hour left out) is not a refusal", async () => {
    const p = await read(
      body({
        points: [
          [T0, 20],
          [T0 + 3 * HOUR, 21],
        ],
      }),
    );
    assert.deepEqual(mms(p), [508, 533]);
  });
});

describe("§20.18 refusals: point shape", () => {
  for (const [label, raw] of [
    ["a point with one element", "[[1796324400000]]"],
    ["a point with three elements", "[[1796324400000,21,0]]"],
    ["a point that is an object", '[{"t":1796324400000,"v":21}]'],
    ["points is an object", '{"1796324400000":21}'],
    ["points is null", "null"],
  ] as const)
    it(`${label} is refused`, async () => {
      const text = nwacBody({ points: [[T0, 20]] }).replace(
        `"points":[[${String(T0)},20]]`,
        `"points":${raw}`,
      );
      assert.ok(text.includes(`"points":${raw}`));
      await refuses(text);
    });
  it("no points key is refused", async () => {
    const text = nwacBody({ points: [[T0, 20]] }).replace(`,"points":[[${String(T0)},20]]`, "");
    assert.ok(!text.includes('"points"'));
    await refuses(text);
  });
});

describe("§20.18 window: the 13:00 round (from = to − 32 h) holds the previous day's 06:00 local", () => {
  // Slot 13:00 PST on 2026-11-26 = 21:00Z: to 21:00Z, from 2026-11-25T13:00Z (05:00 PST). The previous day's anchor
  // 2026-11-25 08:00 PST (16:00Z) needs 14:00Z..18:00Z (06:00..10:00 PST); all five are in the body.
  const slot = utc(2026, 11, 26, 21);
  it("the URL's from is 2026-11-25T13:00Z, before 06:00 PST (14:00Z) of the previous day", async () => {
    const u = parseNwacUrl((await nwacUrlBuilder())(27, slot))!;
    assert.equal(u.from, utc(2026, 11, 25, 13));
    assert.ok(u.from <= utc(2026, 11, 25, 14));
  });
  it("read from that round's body (real points in the window): previous day's anchor 279 mm from 5 readings incl. 06:00, this day's 431 mm", async () => {
    const url = (await nwacUrlBuilder())(27, slot);
    const p = await read(bodyForUrl(url));
    const prev = anchorValue(p.readings, utc(2026, 11, 25, 16), 6000);
    assert.ok("mm" in prev, JSON.stringify(prev));
    assert.equal(prev.mm, 279);
    assert.equal(prev.used.length, 5);
    assert.ok(
      prev.used.some((r) => r.at_ms === utc(2026, 11, 25, 14)),
      "06:00 PST reading not used",
    );
    const cur = anchorValue(p.readings, utc(2026, 11, 26, 16), 6000);
    assert.ok("mm" in cur && cur.mm === 431, JSON.stringify(cur));
  });
});

describe("§20.18 the real window shape: a 32 h request window holds 33 hourly points", () => {
  it("a body cut to [to − 32 h, to] from the real points reads 33 readings", async () => {
    const to = utc(2026, 12, 3, 19);
    const real = realPoints(27);
    const p = await read(nwacBody({ points: hourly(to - 32 * HOUR, to, (t) => real.get(t)) }));
    assert.equal(p.readings.length, 33); // 32 h inclusive, no null hours in the real sample
    assert.equal(p.readings[0]!.at_ms, to - 32 * HOUR);
    assert.equal(p.through_ms, to);
  });
});
