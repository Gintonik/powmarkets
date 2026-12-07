// docs/oracle.md §20.20 (GeoSphere TAWES reader): the URL builder and the reader of one-station CSV bodies of
// https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min, plus the §20.3 anchor at 08:00
// Europe/Vienna on a real day. Written from the spec only.
//  - URL (exactly): ...tawes-v1-10min?parameters=SCHNEE&station_ids=<ID>&start=<FROM>&end=<TO>&output_format=csv,
//    parameters in that order, FROM/TO = YYYY-MM-DDTHH:MM (UTC, no seconds, no zone, ':' unencoded);
//    TO = the slot floored to the hour, FROM = TO - 32 h. The entry's endpoint is the template with FROM_ISO/TO_ISO.
//  - Body: first line exactly `time,station,SCHNEE`; rows `YYYY-MM-DDTHH:MM+00:00,<id>,<value>`; times strictly
//    ascending, unique, on the 10-minute grid, offset exactly +00:00; other header/offset/column count, unordered or
//    duplicate -> format (whole response); header only -> format; every row's station = the entry's id, else
//    parser_drift (whole response). Value `-?\d{1,4}(\.\d{1,3})?` or empty; anything else -> format.
//    mm = cm x 10 cut toward zero, then the sign, on the decimal string (integer part x 10 + first decimal digit); empty -> missing;
//    negative or above max_hs_mm -> range (an invalid reading, not a failed response).
// Interfaces as GUESSED in test/helpers/tawes.ts. No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue, dayRise } from "../../../src/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HEADER,
  HOUR,
  MIN,
  REAL_11311_TEXT,
  REAL_8989044_TEXT,
  bodyForUrl,
  cmTextToMm,
  fixture,
  parseTawesUrl,
  rowsOf,
  rowTime,
  tawesBody,
  tawesEndpoint,
  tawesEndpointForFn,
  tawesReader,
  tawesRoundUrlFn,
  tawesUrlAt,
  tawesUrlTo,
  utc,
  type Row,
  type TawesParse,
} from "../../helpers/tawes.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = async (text: string, id = "11311"): Promise<TawesParse> =>
  (await tawesReader())(text, id);
const mms = (p: TawesParse) => p.readings.map((r) => r.mm);
/** A reading the §20.3 rule could count: a number, not marked invalid. */
const counted = (p: TawesParse, t: number) =>
  p.readings.filter(
    (r) => r.at_ms === t && typeof r.mm === "number" && !("invalid" in (r as object)),
  );

/** Refused: throws an Error (never returns a result). */
async function refuses(text: string, id = "11311"): Promise<Error> {
  const f = await tawesReader();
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

const T0 = utc(2026, 12, 4, 6); // on the 10-minute grid
const rows = (vals: string[], start = T0): Row[] => vals.map((v, i) => [start + i * 10 * MIN, v]);
const body = (vals: string[], start = T0, id = "11311") => tawesBody(id, rows(vals, start));

// ---------------------------------------------------------------- the saved samples (self-check)

describe("test inputs: the saved samples", () => {
  it("both real bodies: header exactly `time,station,SCHNEE`, LF, final LF, one station, 10-minute grid", () => {
    for (const [text, id, n] of [
      [REAL_8989044_TEXT, "8989044", 313],
      [REAL_11311_TEXT, "11311", 193],
    ] as const) {
      assert.ok(text.startsWith(`${HEADER}\n`));
      assert.ok(text.endsWith("\n") && !text.includes("\r"));
      const r = rowsOf(text);
      assert.equal(r.length, n);
      for (const [i, [t, s, v]] of r.entries()) {
        assert.equal(s, id);
        assert.match(v, /^\d+\.\d$/);
        if (i > 0) assert.equal(t - r[i - 1]![0], 10 * MIN);
      }
      assert.equal(
        tawesBody(
          id,
          r.map(([t, , v]) => [t, v] as Row),
        ),
        text,
        "tawesBody rebuilds it",
      );
    }
  });
  it("the file names give the request windows: 8989044 2026-12-02T07:00..12-04T11:00, 11311 12-03T03:00..12-04T11:00", () => {
    assert.equal(rowsOf(REAL_8989044_TEXT)[0]![0], utc(2026, 12, 2, 7));
    assert.equal(rowsOf(REAL_8989044_TEXT).at(-1)![0], utc(2026, 12, 4, 11));
    assert.equal(rowsOf(REAL_11311_TEXT)[0]![0], utc(2026, 12, 3, 3));
    assert.equal(rowsOf(REAL_11311_TEXT).at(-1)![0], utc(2026, 12, 4, 11));
  });
  const derived: [string, (realLine: string) => string][] = [
    ["derived-11311-wrong-station.csv", (l) => l.replace(",11311,", ",11312,")],
    ["derived-11311-offset-0100.csv", (l) => l.replace("+00:00,", "+01:00,")],
    ["derived-11311-exponent.csv", (l) => l.replace(/,[^,]*$/, ",3e0")],
    ["derived-11311-text-value.csv", (l) => l.replace(/,[^,]*$/, ",NaN")],
    ["derived-11311-off-grid.csv", (l) => l.replace("T07:00+", "T07:05+")],
  ];
  for (const [name, f] of derived)
    it(`${name} differs from the real 11311 body only in the 2026-12-04T07:00 row`, () => {
      const real = REAL_11311_TEXT.split("\n");
      const got = fixture(name).split("\n");
      assert.equal(got.length, real.length);
      const diff = real.flatMap((l, i) => (l === got[i] ? [] : [i]));
      assert.equal(diff.length, 1);
      assert.ok(real[diff[0]!]!.startsWith("2026-12-04T07:00+00:00,"));
      assert.equal(got[diff[0]!], f(real[diff[0]!]!));
    });
  it("derived duplicate / unordered / empty-values / header-only are what the README says", () => {
    const real = REAL_11311_TEXT.split("\n");
    const i = real.findIndex((l) => l.startsWith("2026-12-04T07:00+"));
    const dup = [...real];
    dup.splice(i + 1, 0, real[i]!);
    assert.equal(fixture("derived-11311-duplicate.csv"), dup.join("\n"));
    const un = [...real];
    [un[i], un[i + 1]] = [un[i + 1]!, un[i]!];
    assert.equal(fixture("derived-11311-unordered.csv"), un.join("\n"));
    const em = real.map((l) =>
      /^2026-12-04T(06:50|07:00|07:10|07:20)\+/.test(l) ? l.replace(/,[^,]*$/, ",") : l,
    );
    assert.equal(fixture("derived-11311-empty-values.csv"), em.join("\n"));
    assert.equal(fixture("derived-11311-header-only.csv"), `${HEADER}\n`);
  });
});

// ---------------------------------------------------------------- URL builder

const RESEARCH = Date.parse("2026-12-04T11:44:19Z");
const URL_CASES: [string, string, number, string][] = [
  [
    "station 11311, slot 2026-12-04 11:44:19Z (the research run): exactly the saved 11311 window",
    "11311",
    RESEARCH,
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2026-12-03T03:00&end=2026-12-04T11:00&output_format=csv",
  ],
  [
    "station 8989044, slot exactly on the hour (07:00:00.000Z) keeps that hour",
    "8989044",
    Date.parse("2026-12-04T07:00:00.000Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=8989044&start=2026-12-02T23:00&end=2026-12-04T07:00&output_format=csv",
  ],
  [
    "slot 08:59:59.999Z floors to 08:00Z",
    "8989044",
    Date.parse("2026-12-04T08:59:59.999Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=8989044&start=2026-12-03T00:00&end=2026-12-04T08:00&output_format=csv",
  ],
  [
    "across a month and a year (slot 2027-01-01 03:07Z, from 2026-12-30T19:00)",
    "11311",
    Date.parse("2027-01-01T03:07:00Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2026-12-30T19:00&end=2027-01-01T03:00&output_format=csv",
  ],
  [
    "across 29 February (slot 2028-03-01 05:30Z, from 2028-02-28T21:00)",
    "11311",
    Date.parse("2028-03-01T05:30:00Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2028-02-28T21:00&end=2028-03-01T05:00&output_format=csv",
  ],
  [
    "the Vienna DST day 2027-03-28 (slot 09:15Z): UTC times, no shift",
    "8989044",
    Date.parse("2027-03-28T09:15:00Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=8989044&start=2027-03-27T01:00&end=2027-03-28T09:00&output_format=csv",
  ],
  [
    "the smallest id form (1000)",
    "1000",
    Date.parse("2026-12-10T12:00:00Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=1000&start=2026-12-09T04:00&end=2026-12-10T12:00&output_format=csv",
  ],
  [
    "the largest id form (9999999)",
    "9999999",
    Date.parse("2026-12-10T12:00:00Z"),
    "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=9999999&start=2026-12-09T04:00&end=2026-12-10T12:00&output_format=csv",
  ],
];

describe("§20.20 URL builder: the exact string (FROM/TO from the slot)", () => {
  it("the hand-built strings above are the helper's form (independent check of the helper)", () => {
    for (const [, id, slot, want] of URL_CASES) {
      assert.equal(tawesUrlAt(id, slot), want);
      const u = parseTawesUrl(want)!;
      assert.equal(u.to, Math.floor(slot / HOUR) * HOUR);
      assert.equal(u.to - u.from, 32 * HOUR);
    }
  });
  it("tawesEndpointFor(id) is exactly the template with FROM_ISO and TO_ISO", async () => {
    const f = await tawesEndpointForFn();
    assert.equal(
      f("8989044"),
      "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=8989044&start=FROM_ISO&end=TO_ISO&output_format=csv",
    );
    assert.equal(f("11311"), tawesEndpoint("11311"));
  });
  for (const [label, id, slot, want] of URL_CASES)
    it(`${label} (endpoint template filled for the slot)`, async () => {
      const fill = await tawesRoundUrlFn();
      assert.equal(fill(tawesEndpoint(id), slot), want);
    });
  it("tawesUrl(id, slot) (depth-snapshots.ts) gives the same exact strings", async () => {
    const m = (await import("../../../src/depth-snapshots.ts")) as unknown as Record<
      string,
      unknown
    >;
    const f = m["tawesUrl"] as (id: string, slot: number) => string;
    assert.equal(typeof f, "function", "depth-snapshots.ts exports tawesUrl");
    for (const [, id, slot, want] of URL_CASES) assert.equal(f(id, slot), want);
  });
  it("TAWES_WINDOW_MS is 32 h", async () => {
    const m = await import("../../../src/depth-snapshots.ts");
    assert.equal(m.TAWES_WINDOW_MS, 32 * HOUR);
  });
  it("deterministic from the slot: every instant within one hour gives the same URL; the next hour another", async () => {
    const fill = await tawesRoundUrlFn();
    const h = utc(2026, 12, 10, 9);
    const want = fill(tawesEndpoint("11311"), h);
    for (const dt of [0, 1, MIN, 15 * MIN, 30 * MIN, HOUR - 1])
      assert.equal(fill(tawesEndpoint("11311"), h + dt), want);
    assert.notEqual(fill(tawesEndpoint("11311"), h + HOUR), want);
  });
  it("no seconds, no zone suffix, ':' unencoded (no %3A, no Z, no +00:00 in the URL)", async () => {
    const u = (await tawesRoundUrlFn())(tawesEndpoint("11311"), RESEARCH)!;
    assert.ok(!u.includes("%3A") && !u.includes("%3a"), u);
    assert.ok(!/T\d\d:\d\d:\d\d/.test(u), u);
    assert.ok(!/T\d\d:\d\dZ/.test(u) && !u.includes("+00:00") && !u.includes("%2B"), u);
  });
  it("an endpoint without the tokens is not filled (null or a throw, never a URL)", async () => {
    const fill = await tawesRoundUrlFn();
    const fixed = tawesUrlTo("11311", utc(2026, 12, 4, 11));
    let got: string | null = null;
    try {
      got = fill(fixed, RESEARCH);
    } catch {
      got = null;
    }
    assert.equal(got, null);
  });
});

// ---------------------------------------------------------------- real bodies

describe("§20.20 reader on the real samples", () => {
  for (const [id, text] of [
    ["8989044", REAL_8989044_TEXT],
    ["11311", REAL_11311_TEXT],
  ] as const)
    it(`station ${id}: every row a reading, at_ms = the row time, mm = integer part x 10 + first decimal`, async () => {
      const p = await read(text, id);
      const real = rowsOf(text);
      assert.equal(p.readings.length, real.length);
      assert.deepEqual(
        p.readings.map((r) => [r.at_ms, r.mm]),
        real.map(([t, , v]) => [t, cmTextToMm(v)]),
      );
      assert.equal(p.through_ms, utc(2026, 12, 4, 11));
      if (p.stamps !== undefined)
        assert.deepEqual(
          p.stamps,
          real.map(([t]) => t),
        );
    });
  it("8989044: 21.0 -> 210 mm and 20.0 -> 200 mm (the only two values)", async () => {
    const p = await read(REAL_8989044_TEXT, "8989044");
    assert.deepEqual([...new Set(mms(p))].sort(), [200, 210]);
    assert.deepEqual(p.readings[0], { at_ms: utc(2026, 12, 2, 7), mm: 210 });
    assert.deepEqual(p.readings.at(-1), { at_ms: utc(2026, 12, 4, 11), mm: 200 });
  });
});

describe("§20.20 + §20.3: the anchor at 08:00 Europe/Vienna (07:00Z in winter), ±120 min, on real days", () => {
  it("08:00 Europe/Vienna on 2026-12-03 and 2026-12-04 is 07:00Z (CET, UTC+1)", () => {
    const f = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Vienna",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    assert.equal(f.format(new Date(utc(2026, 12, 3, 7))), "08:00");
    assert.equal(f.format(new Date(utc(2026, 12, 4, 7))), "08:00");
  });
  it("8989044, 2026-12-03 07:00Z: 25 readings 05:00Z..09:00Z, all 21.0 cm -> 210 mm", async () => {
    const p = await read(REAL_8989044_TEXT, "8989044");
    const a = anchorValue(p.readings, utc(2026, 12, 3, 7), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 210);
    assert.equal(a.used.length, 25);
    assert.equal(Math.min(...a.used.map((r) => r.at_ms)), utc(2026, 12, 3, 5));
    assert.equal(Math.max(...a.used.map((r) => r.at_ms)), utc(2026, 12, 3, 9));
  });
  it("8989044, 2026-12-04 07:00Z: 25 readings, all 20.0 cm -> 200 mm; the day ending 2026-12-04 08:00 rose 0", async () => {
    const p = await read(REAL_8989044_TEXT, "8989044");
    const a = anchorValue(p.readings, utc(2026, 12, 3, 7), 4000);
    const b = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a && "mm" in b, JSON.stringify([a, b]));
    assert.equal(b.mm, 200);
    assert.equal(b.used.length, 25);
    assert.equal(dayRise(a.mm, b.mm), 0);
    assert.equal(dayRise(a.mm, b.mm, 10), 0);
  });
  // 11311 2026-12-04 05:00..09:00Z: 11 x 2.0, then 06:50, 07:00, 07:10, 07:20 = 3.0, then 10 x 2.0.
  it("11311, 2026-12-04 07:00Z: 21 x 20 mm and 4 x 30 mm -> lower median 20 mm (25 readings)", async () => {
    const p = await read(REAL_11311_TEXT);
    const a = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 20);
    assert.equal(a.used.length, 25);
    assert.equal(a.used.filter((r) => r.mm === 30).length, 4);
  });
  it("11311, 2026-12-03 07:00Z -> 20 mm (25 readings); the 04:50Z and 09:10Z rows are outside", async () => {
    const p = await read(REAL_11311_TEXT);
    const a = anchorValue(p.readings, utc(2026, 12, 3, 7), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 20);
    assert.equal(a.used.length, 25);
    assert.ok(
      !a.used.some(
        (r) => r.at_ms === utc(2026, 12, 3, 4, 50) || r.at_ms === utc(2026, 12, 3, 9, 10),
      ),
    );
  });
  it("derived 11311 with the four 3.0 values empty: those are missing (not 0); the anchor is 20 mm from 21 readings", async () => {
    const p = await read(fixture("derived-11311-empty-values.csv"));
    const a = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 20);
    assert.equal(a.used.length, 21);
    for (const t of [
      utc(2026, 12, 4, 6, 50),
      utc(2026, 12, 4, 7),
      utc(2026, 12, 4, 7, 10),
      utc(2026, 12, 4, 7, 20),
    ]) {
      assert.deepEqual(counted(p, t), [], new Date(t).toISOString());
      if (p.stamps !== undefined)
        assert.ok(p.stamps.includes(t), "an empty row is still a time present");
    }
    assert.equal(p.through_ms, utc(2026, 12, 4, 11));
  });
});

// ---------------------------------------------------------------- the request window (32 h)

describe("§20.20 window: TO = slot floored to the hour, FROM = TO - 32 h, on the real 8989044 rows", () => {
  it("a 32 h window holds 193 ten-minute rows (both ends included): the real 11311 body is one", async () => {
    const p = await read(bodyForUrl(tawesUrlAt("11311", RESEARCH)));
    assert.equal(p.readings.length, 193);
    assert.equal(p.readings[0]!.at_ms, utc(2026, 12, 3, 3));
    assert.equal(p.through_ms, utc(2026, 12, 4, 11));
    assert.equal(bodyForUrl(tawesUrlAt("11311", RESEARCH)), REAL_11311_TEXT);
  });
  it("the 10:00 local round (09:00Z, 2026-12-04) holds the whole window of that day's 08:00 anchor and reaches a + 120 min", async () => {
    const url = (await tawesRoundUrlFn())(tawesEndpoint("8989044"), utc(2026, 12, 4, 9, 2))!;
    const p = await read(bodyForUrl(url), "8989044");
    assert.equal(p.through_ms, utc(2026, 12, 4, 9));
    const a = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a && a.mm === 200 && a.used.length === 25, JSON.stringify(a));
  });
  it("the 14:00 local round (13:00Z, 2026-12-04) still holds the whole window of the previous day's anchor (FROM = 12-03 05:00Z)", async () => {
    const url = (await tawesRoundUrlFn())(tawesEndpoint("8989044"), utc(2026, 12, 4, 13, 5))!;
    assert.equal(parseTawesUrl(url)?.from, utc(2026, 12, 3, 5));
    const p = await read(bodyForUrl(url), "8989044");
    const a = anchorValue(p.readings, utc(2026, 12, 3, 7), 4000);
    assert.ok("mm" in a && a.mm === 210 && a.used.length === 25, JSON.stringify(a));
  });
  // NOTE: with FROM = TO - 32 h and the anchor window 06:00..10:00 local, the last round that holds the previous day's
  // window whole is 14:00 local (13:00Z in winter); from 15:00 local the first readings are cut off. The previous day's
  // anchor is then no longer reachable from that round (the current day's window is, from 10:00 local).
  it("the 15:00 local round (14:00Z) starts at 12-03 06:00Z: 19 of the previous day's 25 readings (the arithmetic of FROM = TO - 32 h)", async () => {
    const url = (await tawesRoundUrlFn())(tawesEndpoint("8989044"), utc(2026, 12, 4, 14))!;
    assert.equal(parseTawesUrl(url)?.from, utc(2026, 12, 3, 6));
    const p = await read(bodyForUrl(url), "8989044");
    const a = anchorValue(p.readings, utc(2026, 12, 3, 7), 4000);
    assert.equal(a.used.length, 19);
  });
});

// ---------------------------------------------------------------- mm: decimal string, integers only

describe("§20.20 mm = cm x 10 cut toward zero, then the sign, on the decimal string (integer part x 10 + first decimal digit)", () => {
  const table: [string, number][] = [
    ["0", 0],
    ["0.0", 0],
    ["0.05", 0],
    ["0.1", 1],
    ["0.999", 9],
    ["1", 10],
    ["2.0", 20],
    ["20.5", 205],
    ["20.59", 205],
    ["21.0", 210],
    ["21.999", 219],
    ["21.09", 210],
    ["100", 1000],
    ["399.9", 3999],
    ["400.0", 4000],
    ["9999", 99990],
    ["9999.9", 99999],
    ["9999.999", 99999],
    ["0012.3", 123],
  ];
  it(`${table.length} values in one body: ${table.map(([v, m]) => `${v}→${String(m)}`).join(", ")}`, async () => {
    const p = await read(body(table.map(([v]) => v)));
    assert.deepEqual(
      mms(p),
      table.map(([, m]) => m),
    );
    for (const [v, m] of table) assert.equal(cmTextToMm(v), m, `helper ${v}`);
  });
});

describe("§20.20 validity: empty -> missing; negative or above max_hs_mm -> range (one invalid reading, not a failed body)", () => {
  it("an empty value gives no reading; the time is still present (stamps, through_ms) unless it trails the last value", async () => {
    const p = await read(body(["20.0", "", "21.0", ""]));
    assert.deepEqual(p.readings, [
      { at_ms: T0, mm: 200 },
      { at_ms: T0 + 20 * MIN, mm: 210 },
    ]);
    // live edge (audit MEDIUM-2): the empty row after the last value is not part of the series
    assert.equal(p.through_ms, T0 + 20 * MIN);
    if (p.stamps !== undefined)
      assert.deepEqual(
        p.stamps,
        [0, 1, 2].map((i) => T0 + i * 10 * MIN),
      );
  });
  it("all empty: no reading, no time (through_ms null)", async () => {
    const p = await read(body(["", "", ""]));
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, null);
    if (p.stamps !== undefined) assert.deepEqual(p.stamps, []);
  });
  it("live edge: rows empty from anchor + 100 min on do not reach anchor + 120 min (through_ms stops at the last value)", async () => {
    // 05:00Z..09:00Z (anchor 07:00Z + 120 min = 09:00Z); values up to 08:40Z, empty from 08:40Z + 10 min = a + 110 on
    const from = utc(2026, 12, 4, 5);
    const vals = Array.from({ length: 25 }, (_, i) =>
      from + i * 10 * MIN >= utc(2026, 12, 4, 8, 40) ? "" : "20.0",
    );
    const p = await read(body(vals, from));
    const a7 = utc(2026, 12, 4, 7);
    assert.equal(p.through_ms, utc(2026, 12, 4, 8, 30));
    assert.ok(p.through_ms < a7 + 120 * MIN, "must not reach a + 120 min");
    if (p.stamps !== undefined) assert.ok(!p.stamps.includes(utc(2026, 12, 4, 9)));
  });
  it("live edge: empty rows in the middle stay (only a trailing run goes)", async () => {
    const p = await read(body(["20.0", "", "", "21.0"]));
    assert.equal(p.through_ms, T0 + 30 * MIN);
  });
  for (const v of ["-0", "-0.0", "-0.05"])
    it(`${v} is a true zero (Object.is(mm, 0)), never -0`, async () => {
      const p = await read(body([v]));
      assert.equal(p.readings.length, 1);
      assert.ok(Object.is(p.readings[0]!.mm, 0), String(p.readings[0]!.mm));
    });
  it("tawesCmToMm: -5.05 is -50 and an empty token is null", async () => {
    const m = (await import("../../../src/depth-readers.ts")) as unknown as {
      tawesCmToMm: (t: string) => number | null;
    };
    assert.equal(m.tawesCmToMm("-5.05"), -50);
    assert.equal(m.tawesCmToMm(""), null);
    assert.ok(Object.is(m.tawesCmToMm("-0.05"), 0));
  });
  it("empty values are never 0: an anchor with 2 values and 23 empty rows has no depth (few)", async () => {
    const vals = Array.from({ length: 25 }, (_, i) => (i === 0 || i === 24 ? "20.0" : ""));
    const p = await read(body(vals, utc(2026, 12, 4, 5)));
    const a = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok(!("mm" in a), JSON.stringify(a));
  });
  // §20.20 (amended 2026-12-04): a negative value gives a negative mm (magnitude x 10 cut toward zero, then the
  // sign); §20.3 item 1 then reads -50 <= mm <= 0 as 0 and below -50 as invalid. Checked on the outcome.
  for (const v of ["-0.5", "-1.0", "-5.0", "-5.1", "-21.0", "-9999.9"])
    it(`a negative value ${v} does not fail the body (one reading only)`, async () => {
      const p = await read(body(["20.0", v, "20.0"]));
      assert.equal(p.through_ms, T0 + 20 * MIN);
      assert.deepEqual(
        p.readings.filter((r) => r.at_ms !== T0 + 10 * MIN).map((r) => r.mm),
        [200, 200],
      );
    });
  for (const [v, mm] of [
    ["-0.05", 0],
    ["-0.55", -5],
    ["-0.5", -5],
    ["-1.0", -10],
    ["-5.0", -50],
    ["-5.1", -51],
    ["-21.09", -210],
  ] as const)
    it(`${v} cm reads as ${String(mm)} mm (cut toward zero, then the sign)`, async () => {
      const p = await read(body([v]));
      assert.equal(p.readings.length, 1);
      assert.equal(p.readings[0]!.mm + 0, mm);
    });
  const fiveOf = async (v: string) => {
    const p = await read(body([v, v, v, v, v], utc(2026, 12, 4, 6, 40)));
    return anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
  };
  for (const v of ["-0.5", "-1.0", "-5.0"])
    it(`five readings of ${v} cm give an anchor of 0 mm (§20.3 item 1: -50..0 mm reads as 0)`, async () => {
      const a = await fiveOf(v);
      assert.ok("mm" in a, JSON.stringify(a));
      assert.equal(a.mm, 0);
      assert.equal(a.used.length, 5);
    });
  for (const v of ["-5.1", "-21.0", "-9999.9"])
    it(`five readings of ${v} cm (below -50 mm) give NO depth at the anchor`, async () => {
      const a = await fiveOf(v);
      assert.ok(!("mm" in a), JSON.stringify(a));
    });
  it("one value of 9999.9 (99999 mm) among real readings is one invalid reading at the anchor; the body reads", async () => {
    const real = rowsOf(REAL_11311_TEXT).map(([t, , v]) => [t, v] as Row);
    const i = real.findIndex(([t]) => t === utc(2026, 12, 4, 7));
    real[i] = [utc(2026, 12, 4, 7), "9999.9"];
    const p = await read(tawesBody("11311", real));
    assert.equal(p.through_ms, utc(2026, 12, 4, 11));
    const a = anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    assert.ok("mm" in a && a.mm === 20, JSON.stringify(a));
    assert.equal(a.used.length, 24);
  });
  it("max_hs_mm 4000: 400.0 cm counts, 400.1 cm is invalid", async () => {
    const at = async (v: string) => {
      const p = await read(body([v, v, v, v, v], utc(2026, 12, 4, 6, 40)));
      return anchorValue(p.readings, utc(2026, 12, 4, 7), 4000);
    };
    const ok = await at("400.0");
    assert.ok("mm" in ok && ok.mm === 4000, JSON.stringify(ok));
    assert.ok(!("mm" in (await at("400.1"))));
  });
});

// ---------------------------------------------------------------- refusals (whole response)

describe("§20.20 refusals: header (first line exactly `time,station,SCHNEE`)", () => {
  const rs = rows(["20.0", "20.0"]);
  for (const [label, h] of [
    ["SCHNEE lower case", "time,station,schnee"],
    ["Time capitalised", "Time,station,SCHNEE"],
    ["another parameter (HSCHNEE)", "time,station,HSCHNEE"],
    ["another order", "station,time,SCHNEE"],
    ["an extra column", "time,station,SCHNEE,TL"],
    ["a missing column", "time,SCHNEE"],
    ["a trailing space", "time,station,SCHNEE "],
    ["a semicolon separator", "time;station;SCHNEE"],
    ["quoted names", '"time","station","SCHNEE"'],
    ["a UTF-8 BOM before it", `\uFEFF${HEADER}`],
  ] as const)
    it(`header with ${label} is refused`, async () => {
      await refuses(tawesBody("11311", rs, h));
    });
  it("no header (rows only) is refused", async () => {
    await refuses(tawesBody("11311", rs).split("\n").slice(1).join("\n"));
  });
  it("the header and no row is refused (the derived header-only body)", async () => {
    await refuses(fixture("derived-11311-header-only.csv"));
  });
  it("the header without a final LF and no row is refused", async () => {
    await refuses(HEADER);
  });
  for (const [label, text] of [
    ["an empty body", ""],
    ["a JSON error body", '{"message":"Too Many Requests"}'],
    ["an HTML error page", "<html><body>429 Too Many Requests</body></html>"],
    ["a truncated body (cut inside a row)", REAL_11311_TEXT.slice(0, 200)],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(text);
    });
});

describe("§20.20 refusals: station (every row's station = the entry's id; else parser_drift, whole response)", () => {
  it("the derived body with one row of station 11312 is refused", async () => {
    await refuses(fixture("derived-11311-wrong-station.csv"));
  });
  it("the real 8989044 body read for 11311 is refused", async () => {
    await refuses(REAL_8989044_TEXT, "11311");
  });
  it("the real 11311 body read for 8989044 is refused", async () => {
    await refuses(REAL_11311_TEXT, "8989044");
  });
  for (const s of ["011311", " 11311", "11311 ", "11311.0", "", "1131"])
    it(`a row with station ${JSON.stringify(s)} is refused`, async () => {
      await refuses(
        tawesBody("11311", [
          [T0, "2.0"],
          [T0 + 10 * MIN, "2.0", s],
        ]),
      );
    });
  it("a wrong station in a row with an EMPTY value still refuses the whole body", async () => {
    await refuses(
      tawesBody("11311", [
        [T0, "2.0"],
        [T0 + 10 * MIN, "", "11312"],
      ]),
    );
  });
  for (const id of ["999", "10000000", "011311", "0", "", "abc"])
    it(`an expected station id ${JSON.stringify(id)} (not ^[1-9][0-9]{3,6}$) is refused`, async () => {
      await refuses(tawesBody(id, rows(["2.0"])), id);
    });
});

describe("§20.20 refusals: times (exact form, offset +00:00, 10-minute grid, strictly ascending, unique)", () => {
  it("the derived body with one +01:00 offset is refused", async () => {
    await refuses(fixture("derived-11311-offset-0100.csv"));
  });
  it("the derived off-grid body (07:05) is refused", async () => {
    await refuses(fixture("derived-11311-off-grid.csv"));
  });
  it("the derived duplicate body is refused", async () => {
    await refuses(fixture("derived-11311-duplicate.csv"));
  });
  it("the derived unordered body is refused", async () => {
    await refuses(fixture("derived-11311-unordered.csv"));
  });
  const t1 = minuteIsoOf(T0 + 10 * MIN);
  for (const [label, raw] of [
    ["offset Z", `${t1}Z`],
    ["offset -00:00", `${t1}-00:00`],
    ["offset +0000", `${t1}+0000`],
    ["offset +02:00", `${t1}+02:00`],
    ["no offset", t1],
    ["seconds (…:10:00+00:00)", `${t1}:00+00:00`],
    ["a space instead of T", `${t1.replace("T", " ")}+00:00`],
    ["a lower-case t", `${t1.replace("T", "t")}+00:00`],
    ["an impossible day (2026-02-30)", "2026-02-30T06:10+00:00"],
    ["an impossible hour (24:00)", "2026-12-04T24:00+00:00"],
    ["a quoted time", `"${t1}+00:00"`],
    ["an epoch number", String((T0 + 10 * MIN) / 1000)],
  ] as const)
    it(`a row time with ${label} is refused`, async () => {
      await refuses(
        tawesBody("11311", [
          [T0, "2.0"],
          [{ raw }, "2.0"],
        ]),
      );
    });
  for (const [label, rs] of [
    [
      "a duplicate time with the same value",
      [
        [T0, "2.0"],
        [T0 + 10 * MIN, "2.0"],
        [T0 + 10 * MIN, "2.0"],
      ],
    ],
    [
      "a duplicate time with another value",
      [
        [T0, "2.0"],
        [T0 + 10 * MIN, "2.0"],
        [T0 + 10 * MIN, "3.0"],
      ],
    ],
    [
      "a duplicate time with one empty value",
      [
        [T0, "2.0"],
        [T0 + 10 * MIN, ""],
        [T0 + 10 * MIN, "2.0"],
      ],
    ],
    [
      "two rows out of order",
      [
        [T0 + 10 * MIN, "2.0"],
        [T0, "2.0"],
        [T0 + 20 * MIN, "2.0"],
      ],
    ],
    [
      "the whole list descending",
      [
        [T0 + 20 * MIN, "2.0"],
        [T0 + 10 * MIN, "2.0"],
        [T0, "2.0"],
      ],
    ],
    [
      "a 5-minute time",
      [
        [T0, "2.0"],
        [T0 + 5 * MIN, "2.0"],
      ],
    ],
    [
      "a 1-minute time",
      [
        [T0, "2.0"],
        [T0 + 11 * MIN, "2.0"],
      ],
    ],
  ] as [string, Row[]][])
    it(`${label} is refused`, async () => {
      await refuses(tawesBody("11311", rs));
    });
  it("a duplicate time among the real rows refuses the whole body", async () => {
    const real = rowsOf(REAL_8989044_TEXT).map(([t, , v]) => [t, v] as Row);
    real.splice(100, 0, real[100]!);
    await refuses(tawesBody("8989044", real), "8989044");
  });
  it("control: a gap (rows left out, still on the grid) is not a refusal", async () => {
    const p = await read(
      tawesBody("11311", [
        [T0, "2.0"],
        [T0 + 40 * MIN, "3.0"],
      ]),
    );
    assert.deepEqual(mms(p), [20, 30]);
  });
});

describe("§20.20 refusals: column count", () => {
  for (const [label, line] of [
    ["two columns", `${rowTime(T0 + 10 * MIN)},11311`],
    ["four columns", `${rowTime(T0 + 10 * MIN)},11311,2.0,`],
    ["four columns with a value", `${rowTime(T0 + 10 * MIN)},11311,2.0,3.0`],
    ["one column", rowTime(T0 + 10 * MIN)],
    ["an empty line in the middle", ""],
    ["a decimal comma (2,0)", `${rowTime(T0 + 10 * MIN)},11311,2,0`],
  ] as const)
    it(`a row with ${label} is refused`, async () => {
      const text = `${HEADER}\n${rowTime(T0)},11311,2.0\n${line}\n${rowTime(T0 + 20 * MIN)},11311,2.0\n`;
      await refuses(text);
    });
});

describe("§20.20 refusals: value tokens (-?\\d{1,4}(\\.\\d{1,3})? or empty; anything else -> format)", () => {
  it("the derived exponent body (3e0) is refused", async () => {
    await refuses(fixture("derived-11311-exponent.csv"));
  });
  it("the derived text body (NaN) is refused", async () => {
    await refuses(fixture("derived-11311-text-value.csv"));
  });
  for (const raw of [
    "2e1",
    "2E1",
    "2.0e0",
    "1e-1",
    "NaN",
    "nan",
    "Infinity",
    "-Infinity",
    "null",
    "n/a",
    "abc",
    "21.",
    ".5",
    "+21.0",
    "21.0000",
    "10000",
    "10000.0",
    "-10000",
    " 21.0",
    "21.0 ",
    '"21.0"',
    "0x15",
    "21.0.0",
    "--1",
    "-",
    "٢١",
    "２１",
  ])
    it(`value ${JSON.stringify(raw)} is refused (the whole body)`, async () => {
      await refuses(body(["20.0", "20.0", raw]));
    });
  it("a bad token anywhere refuses the round even if the other 192 real rows are fine (2e0 at the end)", async () => {
    const real = rowsOf(REAL_11311_TEXT).map(([t, , v]) => [t, v] as Row);
    real[real.length - 1] = [real.at(-1)![0], "2e0"];
    await refuses(tawesBody("11311", real));
  });
  for (const ok of ["0", "-0", "-0.0", "9999", "9999.999", "1.123"])
    it(`control: value ${ok} is in the grammar (not refused)`, async () => {
      await read(body(["20.0", ok]));
    });
});

function minuteIsoOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}
