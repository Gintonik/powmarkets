// docs/oracle.md §20.19 (SLF IMIS reader): the endpoint builder, the reader of one-station
// https://measurement-api.slf.ch/public/api/imis/station/<CODE>/measurements?period_in_days=3 bodies, the settlement
// engine slf-imis-depth@1 on them, and the §20.3 anchor on real days. Written from the spec only.
//  - Endpoint (exactly): https://measurement-api.slf.ch/public/api/imis/station/<CODE>/measurements?period_in_days=3
//    (slfImisEndpointFor(code)).
//  - Body: a JSON array of objects ascending by measure_date; required keys station_code (string, = the entry's code,
//    else parser_drift for the whole response), measure_date (YYYY-MM-DDTHH:MM:SSZ, UTC, minutes 00 or 30, seconds
//    00), HS (a number or null); other keys ignored. Any other shape, a non-UTC or off-grid time, unordered or
//    duplicate times, HS missing or of another type → format for the whole response. An empty array → format.
//  - HS from the RAW token: -?\d{1,4}(\.\d{1,6})? or null; exponents, NaN, strings → format. mm = floor(cm × 10) on
//    the decimal string (44.792 → 447, 0.4 → 4, 57 → 570). A negative token gives a negative mm (-0.4 → -4, toward
//    zero on the digits, then the sign) and §20.3 item 1 applies (-50..0 → 0, below -50 invalid); a value above
//    max_hs_mm is an invalid reading, not a failed response; null is missing.
//  - A reading more than 10 min after fetched_at is dropped (as the other networks; §20.19 amended 2026-12-04).
//  - The engine maps reader refusals ("format" in the spec text) to the error kind `schema`, as for every network
//    (§20.19 amended); a wrong station_code is parser_drift (any non-http failure).
// Interfaces as ASSUMED in test/helpers/slf-imis.ts. No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isParserDrift, parserFor, type ParseResult } from "../../../src/adapter.ts";
import { anchorValue } from "../../../src/depth.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  DERIVED,
  HALF,
  MAX_HS_MM,
  REAL_FIRST,
  REAL_GOR2_TEXT,
  REAL_LAST,
  REAL_ROWS,
  REAL_WFJ2_TEXT,
  SLF_AUTO_ID,
  SLF_DIR,
  cmTokenToMm,
  fixtureText,
  grid,
  isoS,
  rawResponse,
  realTokens,
  rowTexts,
  seq,
  slfAutoEntry,
  slfBody,
  slfDoc,
  slfEndpointFor,
  slfReader,
  slfUrl,
  utc,
  validOf,
  type RowSpec,
  type SlfParse,
} from "../../helpers/slf-imis.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = async (text: string, code = "WFJ2"): Promise<SlfParse> =>
  (await slfReader())(text, code);
const mms = (p: SlfParse) => validOf(p).map((r) => r.mm);

/** Refused by the reader: throws an Error (never returns a result). */
async function refuses(text: string, code = "WFJ2"): Promise<Error> {
  const f = await slfReader();
  let caught: unknown = null;
  try {
    const r = f(text, code);
    assert.fail(`not refused: ${JSON.stringify(r).slice(0, 300)}`);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, String(caught));
  assert.ok(!/AssertionError/.test(caught.name), caught.message);
  assert.ok(!(caught instanceof RangeError), `stack or range failure: ${caught.message}`);
  return caught;
}

// The settlement engine on the auto entry 570 (WFJ2), loaded by the real loader.
let srcCache: SourceEntry | null = null;
function autoSrc(): SourceEntry {
  if (srcCache !== null) return srcCache;
  const d = slfDoc([slfAutoEntry()]);
  const f = writeDepthSources(makeTmpDir("slf-imis-reader-src"), d);
  const e = loadSources(f.sources, f.lock).get(SLF_AUTO_ID);
  assert.ok(e, "auto entry 570 loaded");
  srcCache = e;
  return e;
}
const FETCHED = utc(2026, 12, 4, 11, 45); // the research run saved the bodies at about 11:45Z
function engineParse(text: string, fetchedAt = FETCHED, status = 200): ParseResult {
  const src = autoSrc();
  const p = parserFor(src);
  assert.ok(p, "auto entry has a parser");
  return p.parse(src, [rawResponse(text, slfUrl("WFJ2"), fetchedAt, status)]);
}
function engineRefused(text: string, kind: string, fetchedAt = FETCHED): void {
  const r = engineParse(text, fetchedAt);
  assert.ok(!r.ok, `not refused: ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.error, kind, JSON.stringify(r));
}

const T0 = utc(2026, 12, 2, 10); // on the 30-min grid
const body = (rows: RowSpec[], code = "WFJ2") => slfBody(rows, code);

// ---------------------------------------------------------------- the saved samples (self-check)

describe("test inputs: the saved SLF IMIS bodies", () => {
  for (const code of ["WFJ2", "GOR2"] as const)
    it(`${code}: 144 rows 2026-12-01T12:00Z … 2026-12-04T11:30Z every 30 min, own station_code, HS numbers`, () => {
      const rows = JSON.parse(code === "WFJ2" ? REAL_WFJ2_TEXT : REAL_GOR2_TEXT) as Record<
        string,
        unknown
      >[];
      assert.equal(rows.length, REAL_ROWS);
      for (const [i, r] of rows.entries()) {
        assert.equal(r["station_code"], code);
        assert.equal(r["measure_date"], isoS(REAL_FIRST + i * HALF));
        assert.equal(typeof r["HS"], "number");
      }
      assert.equal(Date.parse(String(rows.at(-1)!["measure_date"])), REAL_LAST);
    });
});

// ---------------------------------------------------------------- endpoint

describe("§20.19 endpoint: the exact string (slfImisEndpointFor)", () => {
  for (const [code, want] of [
    [
      "WFJ2",
      "https://measurement-api.slf.ch/public/api/imis/station/WFJ2/measurements?period_in_days=3",
    ],
    [
      "GOR2",
      "https://measurement-api.slf.ch/public/api/imis/station/GOR2/measurements?period_in_days=3",
    ],
    [
      "DAV2",
      "https://measurement-api.slf.ch/public/api/imis/station/DAV2/measurements?period_in_days=3",
    ],
    [
      "ABC1",
      "https://measurement-api.slf.ch/public/api/imis/station/ABC1/measurements?period_in_days=3",
    ],
  ] as const)
    it(`${code} → ${want}`, async () => {
      assert.equal((await slfEndpointFor())(code), want);
      assert.equal(slfUrl(code), want);
    });
  it("the string is a canonical https URL on exactly measurement-api.slf.ch (WHATWG href equal, no port)", async () => {
    const u = (await slfEndpointFor())("WFJ2");
    const p = new URL(u);
    assert.equal(p.href, u);
    assert.equal(p.protocol, "https:");
    assert.equal(p.hostname, "measurement-api.slf.ch");
    assert.equal(p.port, "");
    assert.equal(p.search, "?period_in_days=3");
    assert.ok(!u.includes("daily-snow"));
  });
});

// ---------------------------------------------------------------- real bodies

describe("§20.19 reader on the real samples", () => {
  for (const code of ["WFJ2", "GOR2"] as const)
    it(`${code}: 144 readings, at_ms = measure_date, mm = floor(cm × 10) of the raw token`, async () => {
      const p = await read(code === "WFJ2" ? REAL_WFJ2_TEXT : REAL_GOR2_TEXT, code);
      const toks = realTokens(code);
      const v = validOf(p);
      assert.equal(v.length, REAL_ROWS);
      assert.deepEqual(
        v.map((r) => r.at_ms),
        toks.map(([t]) => t),
      );
      for (const [i, r] of v.entries())
        assert.equal(r.mm, cmTokenToMm(toks[i]![1]), `${isoS(r.at_ms)} token ${toks[i]![1]}`);
      assert.equal(p.through_ms, REAL_LAST);
      if (p.stamps !== undefined)
        assert.deepEqual(
          p.stamps,
          toks.map(([t]) => t),
        );
    });
  it("WFJ2 2026-12-04T11:30:00Z: 44.752 cm → 447 mm (the last row)", async () => {
    const v = validOf(await read(REAL_WFJ2_TEXT));
    assert.deepEqual(v.at(-1), { at_ms: REAL_LAST, mm: 447 });
  });
  it("WFJ2 holds the spec's own example token 44.792 → 447 mm", async () => {
    const at = realTokens("WFJ2").find(([, t]) => t === "44.792");
    assert.ok(at, "44.792 is in the WFJ2 sample");
    const v = validOf(await read(REAL_WFJ2_TEXT));
    assert.equal(v.find((r) => r.at_ms === at[0])?.mm, 447);
  });
  it("other keys (temperatures, wind, …) are ignored: an extra HN_1D / HS_MODEL key changes nothing", async () => {
    const rows = seq(["44.792", "45.1", "46"], T0).map((r) => ({
      ...r,
      extra: '"HN_1D":12.5,"HS_MODEL":99.9,"TS0_30MIN_MEAN":-0.418',
    }));
    assert.deepEqual(mms(await read(body(rows))), [447, 451, 460]);
  });
});

describe("§20.19 + §20.3: the anchor on real days (08:00 Europe/Zurich = 07:00Z, ±120 min, 9 readings)", () => {
  // WFJ2 2026-12-03 05:00..09:00Z: 48.632 48.412 46.622 48.462 48.612 49.002 47.572 47.752 47.162
  //   → 486 484 466 484 486 490 475 477 471; sorted 466 471 475 477 [484] 484 486 486 490; lower median 484.
  it("WFJ2 2026-12-03T07:00Z → 484 mm from 9 readings", async () => {
    const a = anchorValue(validOf(await read(REAL_WFJ2_TEXT)), utc(2026, 12, 3, 7), MAX_HS_MM);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 484);
    assert.equal(a.used.length, 9);
    assert.deepEqual(
      a.used.map((r) => r.at_ms).sort((x, y) => x - y),
      Array.from({ length: 9 }, (_, i) => utc(2026, 12, 3, 5) + i * HALF),
    );
  });
  // WFJ2 2026-12-02: 482 478 482 483 478 484 484 486 486 → 483; 2026-12-04: 477 472 478 477 476 471 472 472 469 → 472.
  it("WFJ2 2026-12-02T07:00Z → 483 mm, 2026-12-04T07:00Z → 472 mm (days 12-03 and 12-04 rose 1 and −12 mm)", async () => {
    const v = validOf(await read(REAL_WFJ2_TEXT));
    const a = anchorValue(v, utc(2026, 12, 2, 7), MAX_HS_MM);
    const c = anchorValue(v, utc(2026, 12, 4, 7), MAX_HS_MM);
    assert.ok("mm" in a && "mm" in c, JSON.stringify([a, c]));
    assert.equal(a.mm, 483);
    assert.equal(c.mm, 472);
  });
  // GOR2 2026-12-03: 57.653 57.323 57.613 57.623 57.453 57.673 57.423 57.513 57.693
  //   → 576 573 576 576 574 576 574 575 576; sorted 573 574 574 575 [576] 576 576 576 576 → 576.
  it("GOR2 2026-12-03T07:00Z → 576 mm; 2026-12-02 → 581 mm; 2026-12-04 → 571 mm", async () => {
    const v = validOf(await read(REAL_GOR2_TEXT, "GOR2"));
    const want: [number, number][] = [
      [utc(2026, 12, 2, 7), 581],
      [utc(2026, 12, 3, 7), 576],
      [utc(2026, 12, 4, 7), 571],
    ];
    for (const [a, mm] of want) {
      const r = anchorValue(v, a, MAX_HS_MM);
      assert.ok("mm" in r, JSON.stringify(r));
      assert.equal(r.mm, mm, isoS(a));
    }
  });
});

// ---------------------------------------------------------------- mm conversion

describe("§20.19 mm = floor(cm × 10) on the decimal string (integer part × 10 + first decimal digit)", () => {
  const table: [string, number][] = [
    ["44.792", 447], // the spec's examples
    ["0.4", 4],
    ["57", 570],
    ["0", 0],
    ["0.0", 0],
    ["0.09", 0],
    ["0.999999", 9],
    ["1.05", 10],
    ["57.0", 570],
    ["99.95", 999],
    ["48.212", 482],
    ["46.622", 466],
    ["123.456789", 1234],
    ["499.99", 4999],
    ["500", 5000],
    ["9999", 99990],
    ["9999.999999", 99999],
  ];
  it(`${String(table.length)} tokens read in one body: ${table.map(([t, m]) => `${t}→${String(m)}`).join(", ")}`, async () => {
    const p = await read(
      body(
        seq(
          table.map(([t]) => t),
          T0,
        ),
      ),
    );
    assert.deepEqual(
      mms(p).slice(0, table.length),
      table.map(([, m]) => m),
    );
  });
  it("the hand conversion used by these tests agrees with the table (self-check)", () => {
    for (const [t, m] of table) assert.equal(cmTokenToMm(t), m, t);
  });
});

describe("§20.19 validity: null → missing, negative → negative mm then §20.3 item 1, above max_hs_mm → invalid (never a failed response)", () => {
  it("[t, null]: no reading; the time still counts (through_ms, stamps)", async () => {
    const p = await read(body(seq(["50.0", "null", "51.0", "null"], T0)));
    assert.deepEqual(validOf(p), [
      { at_ms: T0, mm: 500 },
      { at_ms: T0 + 2 * HALF, mm: 510 },
    ]);
    assert.equal(p.through_ms, T0 + 3 * HALF);
    if (p.stamps !== undefined)
      assert.deepEqual(
        p.stamps,
        [0, 1, 2, 3].map((i) => T0 + i * HALF),
      );
  });
  it("all null: no reading, through_ms = the last time", async () => {
    const p = await read(body(seq(["null", "null", "null"], T0)));
    assert.deepEqual(validOf(p), []);
    assert.equal(p.through_ms, T0 + 2 * HALF);
  });
  // Spec change 2026-12-04: a negative token gives a negative mm (floor toward zero on the digits, then the sign);
  // §20.3 item 1 then applies (-50 ≤ mm ≤ 0 reads as 0, below -50 invalid).
  const negTable: [string, number][] = [
    ["-0.4", -4],
    ["-0.1", -1],
    ["-0.09", 0], // -0.0 on the digits → 0
    ["-0", 0],
    ["-0.0", 0],
    ["-1", -10],
    ["-1.25", -12], // toward zero on the digits (not -13)
    ["-4.9", -49],
    ["-5.0", -50],
    ["-5.09", -50],
    ["-5.1", -51],
    ["-9999.9", -99999],
  ];
  it(`negative tokens read as negative mm: ${negTable.map(([t, m]) => `${t}→${String(m)}`).join(", ")}`, async () => {
    const p = await read(
      body(
        seq(
          negTable.map(([t]) => t),
          T0,
        ),
      ),
    );
    const v = validOf(p);
    assert.deepEqual(
      v.map((r) => r.at_ms),
      negTable.map((_, i) => T0 + i * HALF),
    );
    // strict: "-0" must be 0, never -0
    assert.deepEqual(
      v.map((r) => r.mm),
      negTable.map(([, m]) => m),
    );
    for (const [t, m] of negTable) assert.ok(Object.is(cmTokenToMm(t), m), t);
  });
  it("nine readings of -0.4 cm around an anchor: anchor 0 mm (§20.3 item 1: -50 ≤ mm ≤ 0 reads as 0)", async () => {
    const a = utc(2026, 12, 2, 7);
    const p = await read(body(seq(Array(9).fill("-0.4") as string[], a - 4 * HALF)));
    const r = anchorValue(validOf(p), a, MAX_HS_MM);
    assert.ok("mm" in r && r.mm === 0, JSON.stringify(r));
  });
  it("nine readings of -5.0 cm (-50 mm): anchor 0 mm; nine of -5.1 cm (-51 mm): no depth (invalid)", async () => {
    const a = utc(2026, 12, 2, 7);
    const at = async (tok: string) =>
      anchorValue(
        validOf(await read(body(seq(Array(9).fill(tok) as string[], a - 4 * HALF)))),
        a,
        MAX_HS_MM,
      );
    const z = await at("-5.0");
    assert.ok("mm" in z && z.mm === 0, JSON.stringify(z));
    const n = await at("-5.1");
    assert.ok(!("mm" in n), JSON.stringify(n));
  });
  it("null readings are never 0: 2 values and 7 nulls around the anchor → no depth (few)", async () => {
    const a = utc(2026, 12, 2, 7);
    const toks = ["50.0", "null", "null", "null", "null", "null", "null", "null", "50.0"];
    const r = anchorValue(validOf(await read(body(seq(toks, a - 4 * HALF)))), a, MAX_HS_MM);
    assert.ok(!("mm" in r), JSON.stringify(r));
  });
  it(`max_hs_mm ${String(MAX_HS_MM)}: 500.0 cm (5000 mm) reads; 500.1 cm (5001 mm) is invalid`, async () => {
    const a = utc(2026, 12, 2, 7);
    const at = (tok: string) => async () =>
      anchorValue(
        validOf(await read(body(seq(Array(9).fill(tok) as string[], a - 4 * HALF)))),
        a,
        MAX_HS_MM,
      );
    const ok = await at("500.0")();
    assert.ok("mm" in ok && ok.mm === 5000, JSON.stringify(ok));
    assert.ok(!("mm" in (await at("500.1")())));
    assert.ok(!("mm" in (await at("9999.9")())));
  });
  it("one glitch above max among nine is ignored: the anchor is the median of the other eight", async () => {
    const a = utc(2026, 12, 2, 7);
    const toks = ["50.0", "50.1", "50.2", "50.3", "9999.9", "50.4", "50.5", "50.6", "50.7"];
    const r = anchorValue(validOf(await read(body(seq(toks, a - 4 * HALF)))), a, MAX_HS_MM);
    assert.ok("mm" in r, JSON.stringify(r));
    // 500 501 502 503 504 505 506 507 → lower median v[3] = 503
    assert.equal(r.mm, 503);
  });
});

// ---------------------------------------------------------------- refusals (reader)

describe("§20.19 reader refusals: shape", () => {
  const real = REAL_WFJ2_TEXT;
  for (const [label, text] of [
    ["an empty array (no data is not zero snow)", "[]"],
    ["an empty body", ""],
    ["not JSON (an HTML error page)", "<html><body>502 Bad Gateway</body></html>"],
    ["a truncated body", real.slice(0, 3000)],
    ["trailing text after the array", `${real}x`],
    ["an object wrapping the array", `{"data":${real}}`],
    ["an object (one row, not in an array)", rowTexts(real)[0]!],
    ["null", "null"],
    ["an array of numbers", "[1,2]"],
    ["an array with a null row", "[null]"],
    ["an array of arrays", `[${real}]`],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(text);
    });
  it("a row without station_code is refused", async () => {
    await refuses(body(seq(["50.0", "50.1"], T0)).replace(/"station_code":"WFJ2",/, ""));
  });
  it("a row without measure_date is refused", async () => {
    const t = body(seq(["50.0", "50.1"], T0)).replace(`"measure_date":"${isoS(T0)}",`, "");
    assert.ok(!t.includes(isoS(T0)));
    await refuses(t);
  });
  it("a row without HS is refused", async () => {
    await refuses(body([...seq(["50.0"], T0), { date: T0 + HALF, hs: undefined }]));
  });
  it("station_code as a number is refused", async () => {
    await refuses(body(seq(["50.0"], T0)).replace('"station_code":"WFJ2"', '"station_code":2'));
  });
  it("measure_date as a number (epoch ms) is refused", async () => {
    await refuses(body(seq(["50.0"], T0)).replace(`"${isoS(T0)}"`, String(T0)));
  });
});

describe("§20.19 reader refusals: HS tokens (raw text: -?\\d{1,4}(\\.\\d{1,6})? or null only)", () => {
  for (const raw of [
    "4.4792e1", // exponent
    "4.4792E1",
    "4.4792e+1",
    "1e1",
    "447e-1",
    "1E0",
    '"44.792"', // string
    '""',
    '"null"',
    "NaN", // not JSON
    "Infinity",
    "-Infinity",
    "true",
    "false",
    "[]",
    "{}",
    '{"value":44.792}',
    "12345", // 5 integer digits
    "12345.6",
    "-12345",
    "1.1234567", // 7 decimals
    "01.5", // not JSON numbers
    ".5",
    "1.",
    "+1.5",
    "0x10",
  ])
    it(`HS ${raw} is refused (the whole body)`, async () => {
      await refuses(body([...seq(["50.0", "50.1"], T0), { date: T0 + 2 * HALF, hs: raw }]));
    });
  it("one exponent token among the 144 real rows refuses the round (the last row 4.4752e1)", async () => {
    await refuses(
      DERIVED.find((d) => d.file === "refuse-exponent-hs-WFJ2.json")!.make(REAL_WFJ2_TEXT),
    );
  });
  it("control: 6 decimals and 4 integer digits are accepted (9999.999999)", async () => {
    assert.deepEqual(mms(await read(body(seq(["9999.999999"], T0)))), [99999]);
  });
});

describe("§20.19 reader refusals: times (YYYY-MM-DDTHH:MM:SSZ, minutes 00/30, seconds 00, ascending, unique)", () => {
  const two = (second: string): string =>
    body([
      { date: T0, hs: "50.0" },
      { date: second, hs: "50.1" },
    ]);
  for (const [label, d] of [
    ["minutes 15 (off the 30-min grid)", "2026-12-02T10:15:00Z"],
    ["minutes 45", "2026-12-02T10:45:00Z"],
    ["seconds 01", "2026-12-02T10:30:01Z"],
    ["milliseconds (.000Z)", "2026-12-02T10:30:00.000Z"],
    ["an offset +00:00 instead of Z", "2026-12-02T10:30:00+00:00"],
    ["an offset +01:00 (the same instant in Swiss time)", "2026-12-02T11:30:00+01:00"],
    ["no zone (local time)", "2026-12-02T10:30:00"],
    ["a lower-case z", "2026-12-02T10:30:00z"],
    ["a space instead of T", "2026-12-02 10:30:00Z"],
    ["no seconds", "2026-12-02T10:30Z"],
    ["a date only", "2026-12-03"],
    ["not a real day (2026-02-30)", "2026-02-30T10:30:00Z"],
    ["hour 24", "2026-12-02T24:00:00Z"],
    ["an empty string", ""],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(two(d));
    });
  it("a duplicate time with the same HS is refused", async () => {
    await refuses(
      body([
        { date: T0, hs: "50.0" },
        { date: T0 + HALF, hs: "50.1" },
        { date: T0 + HALF, hs: "50.1" },
      ]),
    );
  });
  it("a duplicate time with another HS is refused", async () => {
    await refuses(
      body([
        { date: T0, hs: "50.0" },
        { date: T0 + HALF, hs: "50.1" },
        { date: T0 + HALF, hs: "50.9" },
      ]),
    );
  });
  it("two times out of order are refused", async () => {
    await refuses(
      body([
        { date: T0 + HALF, hs: "50.1" },
        { date: T0, hs: "50.0" },
        { date: T0 + 2 * HALF, hs: "50.2" },
      ]),
    );
  });
  it("the whole list descending (the real rows reversed) is refused", async () => {
    await refuses(`[${rowTexts(REAL_WFJ2_TEXT).reverse().join(",")}]`);
  });
  it("control: a gap (a missing 30-min row) is not a refusal", async () => {
    const p = await read(
      body([
        { date: T0, hs: "50.0" },
        { date: T0 + 3 * HALF, hs: "50.1" },
      ]),
    );
    assert.deepEqual(mms(p), [500, 501]);
  });
});

describe("§20.19 reader refusals: station_code must be the entry's code in every row", () => {
  it("one row of another station (GOR2) is refused", async () => {
    await refuses(
      body([
        { date: T0, hs: "50.0" },
        { date: T0 + HALF, hs: "50.1", code: "GOR2" },
      ]),
    );
  });
  it("a lower-case code (wfj2) is refused", async () => {
    await refuses(body(seq(["50.0"], T0, "wfj2")));
  });
  it("the real GOR2 body read for WFJ2 is refused; the real WFJ2 body read for GOR2 is refused", async () => {
    await refuses(REAL_GOR2_TEXT, "WFJ2");
    await refuses(REAL_WFJ2_TEXT, "GOR2");
  });
});

// ---------------------------------------------------------------- derived fixtures (edited copies)

describe("§20.19 derived fixtures (test/fixtures/depth/slf-imis/, edited copies of the WFJ2 sample)", () => {
  for (const d of DERIVED)
    it(`${d.file} is exactly the real WFJ2 body with ${d.what}`, () => {
      assert.ok(existsSync(join(SLF_DIR, d.file)), `missing fixture ${d.file}`);
      assert.equal(fixtureText(d.file), d.make(REAL_WFJ2_TEXT));
    });
  for (const d of DERIVED.filter((x) => x.want !== "ok"))
    it(`reader: ${d.file} is refused`, async () => {
      await refuses(fixtureText(d.file));
    });
  it("reader: ok-null-hs: 143 readings, the 10:00Z row missing, through_ms unchanged", async () => {
    const p = await read(fixtureText("ok-null-hs-WFJ2.json"));
    const v = validOf(p);
    assert.equal(v.length, REAL_ROWS - 1);
    assert.ok(!v.some((r) => r.at_ms === utc(2026, 12, 4, 10)));
    assert.equal(p.through_ms, REAL_LAST);
  });
  it("reader: ok-negative-hs: 144 readings, the 10:00Z row -4 mm", async () => {
    const v = validOf(await read(fixtureText("ok-negative-hs-WFJ2.json")));
    assert.equal(v.length, REAL_ROWS);
    assert.equal(v.find((r) => r.at_ms === utc(2026, 12, 4, 10))?.mm, -4);
  });
  it("reader: ok-above-max-hs: reads; the anchor of 2026-12-04 07:00Z ignores it (9 other readings → 472)", async () => {
    const v = validOf(await read(fixtureText("ok-above-max-hs-WFJ2.json")));
    const r = anchorValue(v, utc(2026, 12, 4, 7), MAX_HS_MM);
    assert.ok("mm" in r && r.mm === 472, JSON.stringify(r));
  });
});

// ---------------------------------------------------------------- the settlement engine (error kinds)

describe("§20.19 engine slf-imis-depth@1: schema and parser_drift for the whole response, late rows dropped", () => {
  it("the real WFJ2 body: ok, 144 rows = the reader's mm, days always empty (§20.14.2)", () => {
    const r = engineParse(REAL_WFJ2_TEXT);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.days, []);
    assert.ok(r.depth, "a depth round");
    const toks = realTokens("WFJ2");
    assert.deepEqual(
      r.depth.rows,
      toks.map(([t, tok]) => [t, cmTokenToMm(tok)]),
    );
  });
  // Ruling: reader refusals map to `schema`, as for every depth network.
  for (const d of DERIVED.filter((x) => x.want === "format"))
    it(`${d.file} → schema (${d.what})`, () => {
      engineRefused(fixtureText(d.file), "schema");
    });
  it("drift-station-code-WFJ2.json → parser_drift (a failure other than http, whole response)", () => {
    const r = engineParse(fixtureText("drift-station-code-WFJ2.json"));
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 300));
    assert.ok(isParserDrift(r), JSON.stringify(r));
  });
  it("the real GOR2 body served for the WFJ2 entry → parser_drift", () => {
    const r = engineParse(REAL_GOR2_TEXT);
    assert.equal(r.ok, false);
    assert.ok(isParserDrift(r), JSON.stringify(r));
  });
  for (const d of DERIVED.filter((x) => x.want === "ok"))
    it(`${d.file} → ok (an invalid or missing reading is not a failed response)`, () => {
      const r = engineParse(fixtureText(d.file));
      assert.ok(r.ok, JSON.stringify(r));
    });
  it("ok-negative-hs: the -0.4 row is kept in the round as -4 mm (the range rule is applied later by anchorValue)", () => {
    const r = engineParse(fixtureText("ok-negative-hs-WFJ2.json"));
    assert.ok(r.ok && r.depth, JSON.stringify(r));
    assert.deepEqual(
      r.depth.rows.find(([t]) => t === utc(2026, 12, 4, 10)),
      [utc(2026, 12, 4, 10), -4],
    );
  });
  // Ruling: rows later than fetched_at + 10 min are dropped (buildSnapshots,
  // as for the other networks); the rest of the response is accepted.
  const dropsLate = (fetchedAt: number) => {
    const r = engineParse(REAL_WFJ2_TEXT, fetchedAt);
    assert.ok(r.ok && r.depth, JSON.stringify(r).slice(0, 300));
    const want = realTokens("WFJ2")
      .filter(([t]) => t <= fetchedAt + 10 * 60_000)
      .map(([t, tok]) => [t, cmTokenToMm(tok)]);
    assert.ok(want.length > 0 && want.length < REAL_ROWS);
    assert.deepEqual(r.depth.rows, want);
  };
  it("rows more than 10 min after fetched_at (11:19Z: the 11:30Z row) are dropped, the rest accepted", () => {
    dropsLate(REAL_LAST - 11 * 60_000);
  });
  it("rows more than 10 min after fetched_at (10:30Z: 11:00Z and 11:30Z) are dropped, the rest accepted", () => {
    dropsLate(REAL_LAST - 60 * 60_000);
  });
  it("control: the newest reading exactly 10 min after fetched_at is not date", () => {
    const r = engineParse(REAL_WFJ2_TEXT, REAL_LAST - 10 * 60_000);
    assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
  });
  // Audit M2: a same-host redirect to another path (e.g. the modelled /daily-snow) with a valid-shaped body fails.
  it("a response whose final_url is not the entry endpoint (a redirect to /daily-snow) → the round fails", () => {
    const src = autoSrc();
    const p = parserFor(src);
    assert.ok(p, "auto entry has a parser");
    const raw = {
      ...rawResponse(REAL_WFJ2_TEXT, slfUrl("WFJ2"), FETCHED),
      final_url: "https://measurement-api.slf.ch/public/api/imis/daily-snow/WFJ2?period_in_days=3",
    };
    const r = p.parse(src, [raw]);
    assert.ok(!r.ok, JSON.stringify(r).slice(0, 300));
    assert.equal(r.error, "format");
  });
  it("an oversized HS token gives a short error detail (L1: at most about 40 characters of it are echoed)", async () => {
    const big = `1${"0".repeat(5000)}`;
    const e = await refuses(body(seq([big], T0)));
    assert.ok(e.message.length <= 200, `${String(e.message.length)} characters`);
    const r = engineParse(body(seq([big], T0)));
    assert.ok(!r.ok);
    assert.ok(r.detail.length <= 200, `${String(r.detail.length)} characters`);
  });
  it("an HTTP 404 → http (not parser_drift)", () => {
    const r = engineParse('{"detail":"Not Found"}', FETCHED, 404);
    assert.ok(!r.ok);
    assert.equal(r.error, "http");
  });
  it("a synthetic 3-day body in the API's shape reads (control for the refusals above)", () => {
    const rows = grid(FETCHED - 3 * 86_400_000, utc(2026, 12, 4, 11, 30), () => "50.0");
    const r = engineParse(slfBody(rows));
    assert.ok(
      r.ok && r.depth && r.depth.rows.length === rows.length,
      JSON.stringify(r).slice(0, 300),
    );
  });
});
