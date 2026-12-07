// docs/oracle.md §11.2 `acis-stndata@1` (data.rcc-acis.org StnData, element `snow`, inches; `T` trace = 0,
// `M` missing, `A`/`S` accumulated → missing for every day involved; the day ends at the station's
// observation time, label end), §3.1 D21 (network noaa-acis → host data.rcc-acis.org, element snow), §3.3
// (GET only), §3.7 (1 in = 25.4 mm exactly, rounded down once), O3–O6, O23. ACIS Web Services doc:
// "missing data values are returned as M and trace values ... as T. Accumulated values will have an A
// appended"; add code `t` = "Time of observation (in Local Standard Time)". Synthetic replies in the
// recorded layout; real replies in acis-backtest.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { ENGINES } from "../../../src/adapter.ts";
import { windowDays } from "../../../src/days.ts";
import * as acis from "../../../src/engines/acis-stndata/v1.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  ACIS_HEADERS,
  ALYESKA_SIDS,
  acisJson,
  acisResponse,
  alyeskaEntry,
  brightonEntry,
} from "../../helpers/readers-r2a.ts";
import { conformance, fails, okDays } from "../../helpers/r2a-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const E = brightonEntry();
const EXTRACT = { field: "snow" };
const parseJson = (text: string | Uint8Array, entry = E) => acis.parse(acisResponse(text), entry);
const items = (...rows: [string, string, number][]) => acisJson(rows);

conformance({
  label: "acis-stndata@1",
  mod: acis,
  extract: EXTRACT,
  extractJson: '{"field":"snow"}',
  badExtracts: [
    { field: "snwd" },
    { field: "pcpn" },
    { field: "SNOW" },
    { field: "snow", add: "t" },
  ],
  network: "noaa-acis",
  unit: "in",
  entry: brightonEntry,
  wrongStation: () => brightonEntry({ station: { ...E.station!, station_id: "427845" } }),
  response: (rows, over) => acisResponse(acisJson(rows.map(([d, v]) => [d, v, 10])), over),
  headers: ACIS_HEADERS,
  okContentTypes: ["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"],
  badContentTypes: [
    "text/plain",
    "text/html",
    "text/csv",
    "application/javascript",
    "application/x-json",
  ],
  freeDates: true,
  date0: "2025-12-01",
  zeroCells: ["T"],
  missingCells: [
    ["M", "not_measured"],
    ["S", "flagged"],
    ["1.2A", "flagged"],
  ],
  badMarkers: [
    { zero: [], trace: [], missing: ["M"], not_final: [] },
    { zero: ["T"], trace: [], missing: ["M"], not_final: [] },
    { zero: [], trace: ["T"], missing: [], not_final: [] },
    { zero: [], trace: ["T"], missing: ["M", "S"], not_final: [] },
    { zero: [], trace: ["T"], missing: ["M"], not_final: ["A"] },
  ],
  badEncodings: ["latin1", "UTF-8", "ascii"],
  badDays: [
    { tz: "Etc/GMT+7", ends_at: "10:30", label: "end" },
    { tz: "Etc/GMT+7", ends_at: "10:00", label: "start" },
    { tz: "Etc/GMT+7", ends_at: "10:00:00", label: "end" },
    { tz: "Etc/GMT+7", ends_at: "1000", label: "end" },
    // R2a review: the obs hour is local standard time, so the day must be in a fixed-offset zone
    { tz: "America/Denver", ends_at: "10:00", label: "end" },
    { tz: "America/Anchorage", ends_at: "06:00", label: "end" },
    { tz: "Europe/Vienna", ends_at: "10:00", label: "end" },
  ],
  badEndpoints: [
    "https://data.rcc-acis.org/StnMeta?sids=427846",
    "https://data.rcc-acis.org/MultiStnData?sids=427846&elems=snow",
    "https://data.rcc-acis.org/GridData?loc=-111.58,40.60&elems=snow",
    "https://rcc-acis.org/StnData?sid=427846&elems=snow",
    "https://www.rcc-acis.org/StnData?sid=427846&elems=snow",
  ],
  maxCase: { max: 254, at: "10", over: "10.04" },
});

describe("acis-stndata@1: requests (one GET, params= JSON)", () => {
  it("the exact URL: sid, sdate, edate, elems [{snow, add t}], meta [name, sids]", () => {
    const p = acis.engine.create(EXTRACT);
    const r = p.requests(E, "2026-12-01", "2026-12-07");
    assert.deepEqual(r, [
      {
        url: "https://data.rcc-acis.org/StnData?params=%7B%22sid%22%3A%22427846%22%2C%22sdate%22%3A%222026-12-01%22%2C%22edate%22%3A%222026-12-07%22%2C%22elems%22%3A%5B%7B%22name%22%3A%22snow%22%2C%22add%22%3A%22t%22%7D%5D%2C%22meta%22%3A%5B%22name%22%2C%22sids%22%5D%7D",
      },
    ]);
    const params: unknown = JSON.parse(decodeURIComponent(r[0]!.url.split("?params=")[1]!));
    assert.deepEqual(params, {
      sid: "427846",
      sdate: "2026-12-01",
      edate: "2026-12-07",
      elems: [{ name: "snow", add: "t" }],
      meta: ["name", "sids"],
    });
    assert.equal("accept" in r[0]!, false);
  });

  it("another station; deterministic; throws on bad dates", () => {
    const p = acis.engine.create(EXTRACT);
    const r = p.requests(alyeskaEntry(), "2027-01-31", "2027-02-01");
    assert.match(
      r[0]!.url,
      /^https:\/\/data\.rcc-acis\.org\/StnData\?params=%7B%22sid%22%3A%22500243%22%2C%22sdate%22%3A%222027-01-31%22%2C%22edate%22%3A%222027-02-01%22/,
    );
    assert.deepEqual(r, p.requests(alyeskaEntry(), "2027-01-31", "2027-02-01"));
    assert.throws(() => p.requests(E, "2027-02-02", "2027-02-01"));
    assert.throws(() => p.requests(E, "2027-02-30", "2027-03-01"));
    assert.throws(() => p.requests(E, "por", "por"));
  });
});

describe("acis-stndata@1: values and markers (ACIS doc)", () => {
  it("inches → whole mm rounded down once; T is 0; M is missing", () => {
    const res = parseJson(
      items(
        ["2025-12-01", "0.0", 10],
        ["2025-12-02", "T", 10],
        ["2025-12-03", "11.5", 10],
        ["2025-12-04", "M", 10],
        ["2025-12-05", "0.1", 10],
        ["2025-12-06", "19.0", 10],
        ["2025-12-07", "4.6", 10],
      ),
    );
    assert.deepEqual(okDays(res), [
      { day: "2025-12-01", mm: 0, final: true },
      { day: "2025-12-02", mm: 0, final: true },
      { day: "2025-12-03", mm: 292, final: true },
      { day: "2025-12-04", missing: true, reason: "not_measured" },
      { day: "2025-12-05", mm: 2, final: true },
      { day: "2025-12-06", mm: 482, final: true },
      { day: "2025-12-07", mm: 116, final: true },
    ]);
  });

  it("an accumulation (S, S, then nA) is missing for every day involved, neighbours unaffected", () => {
    const res = parseJson(
      items(
        ["2025-12-01", "1.0", 10],
        ["2025-12-02", "S", 10],
        ["2025-12-03", "S", 10],
        ["2025-12-04", "6.5A", 10],
        ["2025-12-05", "2.0", 10],
      ),
    );
    assert.deepEqual(okDays(res), [
      { day: "2025-12-01", mm: 25, final: true },
      { day: "2025-12-02", missing: true, reason: "flagged" },
      { day: "2025-12-03", missing: true, reason: "flagged" },
      { day: "2025-12-04", missing: true, reason: "flagged" },
      { day: "2025-12-05", mm: 50, final: true },
    ]);
  });

  for (const v of [
    "A",
    "t",
    "m",
    "s",
    "1.2a",
    "1.2 A",
    "1.2AA",
    "A1.2",
    "",
    "-",
    "T ",
    " M",
    "0.0T",
    "Trace",
  ])
    it(`value ${JSON.stringify(v)} → format`, () => {
      fails(parseJson(items(["2025-12-01", "1.0", 10], ["2025-12-02", v, 10])), "format", v);
    });

  it("R2a review: accumulated forms are missing for every day they cover, never range-checked or fatal", () => {
    const res = parseJson(
      items(
        ["2025-12-01", "1.0", 10],
        ["2025-12-02", "90.0A", 10],
        ["2025-12-03", "TA", 10],
        ["2025-12-04", "MA", 10],
        ["2025-12-05", "SA", 10],
        ["2025-12-06", "01.0A", 10],
        ["2025-12-07", "1.2345A", 10],
        ["2025-12-08", "2.0", 10],
      ),
    );
    const days = okDays(res);
    assert.deepEqual(days[0], { day: "2025-12-01", mm: 25, final: true });
    for (const d of days.slice(1, 7))
      assert.deepEqual(d, { day: d.day, missing: true, reason: "flagged" });
    assert.deepEqual(days[7], { day: "2025-12-08", mm: 50, final: true });
  });

  it("R2a review: an accumulated value far above max_daily_mm is not a range error", () => {
    const e = brightonEntry({ max_daily_mm: 254 });
    assert.deepEqual(
      okDays(parseJson(items(["2025-12-01", "S", 10], ["2025-12-02", "90.0A", 10]), e)),
      [
        { day: "2025-12-01", missing: true, reason: "flagged" },
        { day: "2025-12-02", missing: true, reason: "flagged" },
      ],
    );
  });
});

describe("acis-stndata@1: the observation hour (add t, local standard time)", () => {
  const at = (obs: number, entry = E) => {
    const opts = entry.station!.station_id === "500243" ? { sids: ALYESKA_SIDS } : {};
    return okDays(parseJson(acisJson([["2025-12-01", "2.0", obs]], opts), entry))[0];
  };

  it("obs = the hour of day.ends_at → value", () => {
    assert.deepEqual(at(10), { day: "2025-12-01", mm: 50, final: true });
    assert.deepEqual(at(6, alyeskaEntry()), { day: "2025-12-01", mm: 50, final: true });
  });

  it("R2a review: obs 0 (not recorded, e.g. GHCN-D history) → missing flagged in the live parser", () => {
    assert.deepEqual(at(0), { day: "2025-12-01", missing: true, reason: "flagged" });
    assert.deepEqual(at(0, alyeskaEntry()), {
      day: "2025-12-01",
      missing: true,
      reason: "flagged",
    });
  });

  it("obs 24 matches ends_at 00:00", () => {
    const midnight = brightonEntry({
      day: { tz: "Etc/GMT+7", ends_at: "00:00", label: "end" },
    });
    assert.deepEqual(at(24, midnight), { day: "2025-12-01", mm: 50, final: true });
    assert.deepEqual(at(0, midnight), { day: "2025-12-01", missing: true, reason: "flagged" });
  });

  for (const obs of [7, 8, 9, 11, 17, 24])
    it(`another hour (${obs}) → missing flagged: the measuring day differs from the rules text`, () => {
      assert.deepEqual(at(obs), { day: "2025-12-01", missing: true, reason: "flagged" });
    });

  it("a trace with another hour is flagged too; M stays not_measured", () => {
    assert.deepEqual(okDays(parseJson(items(["2025-12-01", "T", 8], ["2025-12-02", "M", 8]))), [
      { day: "2025-12-01", missing: true, reason: "flagged" },
      { day: "2025-12-02", missing: true, reason: "not_measured" },
    ]);
  });

  for (const bad of ["-1", "25", '"10"', "10.5", "null", "true", "[]"])
    it(`obs ${bad} → format`, () => {
      const body = `{"meta":{"sids": ["427846 2"], "name": "SILVER LAKE BRIGHTON"},\n"data":[["2025-12-01",["2.0",${bad}]]]}\n`;
      fails(parseJson(body), "format", bad);
    });
});

describe("acis-stndata@1: reply drift fails closed (§3.6)", () => {
  const ok = items(["2025-12-01", "1.0", 10]);

  it("an ACIS error object (200 with {error}) → schema", () => {
    fails(parseJson('{"error":"Unknown sid"}\n'), "schema");
    fails(parseJson('{"error":"no data available"}'), "schema");
  });

  it("top-level keys other than exactly meta and data → schema", () => {
    fails(parseJson(`{"data":[["2025-12-01",["1.0",10]]]}`), "schema", "no meta");
    fails(parseJson(`{"meta":{"sids":["427846 2"],"name":"X"}}`), "schema", "no data");
    fails(
      parseJson(
        `{"meta":{"sids":["427846 2"],"name":"X"},"data":[["2025-12-01",["1.0",10]]],"smry":[]}`,
      ),
      "schema",
      "extra key",
    );
    fails(parseJson(`[["2025-12-01",["1.0",10]]]`), "schema", "array at top");
    fails(parseJson(`"x"`), "schema", "string at top");
  });

  it("meta.sids must name the station (id part before the space) → else schema", () => {
    fails(
      parseJson(acisJson([["2025-12-01", "1.0", 10]], { sids: ["4278460 2", "USC00427847 6"] })),
      "schema",
    );
    fails(parseJson(acisJson([["2025-12-01", "1.0", 10]], { sids: [] })), "schema");
    fails(
      parseJson(`{"meta":{"name":"X"},"data":[["2025-12-01",["1.0",10]]]}`),
      "schema",
      "no sids",
    );
    fails(
      parseJson(`{"meta":{"sids":"427846 2","name":"X"},"data":[["2025-12-01",["1.0",10]]]}`),
      "schema",
      "sids not an array",
    );
    assert.ok(
      parseJson(acisJson([["2025-12-01", "1.0", 10]], { sids: ["PKCU1 7", "427846 2"] })).ok,
    );
  });

  it("the station may be named by any of its ids (USC00500243 for Alyeska)", () => {
    const e = alyeskaEntry({ station: { ...alyeskaEntry().station!, station_id: "USC00500243" } });
    const body = acisJson([["2025-12-01", "1.0", 6]], { sids: ALYESKA_SIDS, name: "ALYESKA" });
    assert.deepEqual(okDays(parseJson(body, e)), [{ day: "2025-12-01", mm: 25, final: true }]);
    assert.ok(parseJson(body, alyeskaEntry()).ok);
    fails(parseJson(body, brightonEntry()), "schema");
  });

  it("item shapes other than [date, [value, obs]] → format", () => {
    const bodies = [
      `["2025-12-01","1.0"]`,
      `["2025-12-01",["1.0"]]`,
      `["2025-12-01",["1.0",10,"x"]]`,
      `["2025-12-01",["1.0",10],["2.0",10]]`,
      `["2025-12-01",[1.0,10]]`,
      `["2025-12-01",{"v":"1.0","t":10}]`,
      `{"date":"2025-12-01"}`,
      `[20251201,["1.0",10]]`,
      `"2025-12-01"`,
    ];
    for (const b of bodies)
      fails(parseJson(`{"meta":{"sids":["427846 2"],"name":"X"},"data":[${b}]}`), "format", b);
    fails(
      parseJson(`{"meta":{"sids":["427846 2"],"name":"X"},"data":"none"}`),
      "format",
      "data not an array",
    );
  });

  it("an empty data array → empty", () => {
    fails(parseJson(`{"meta":{"sids":["427846 2"],"name":"X"},"data":[]}`), "empty");
  });

  for (const d of [
    "2025-12-1",
    "20251201",
    "2025-13-01",
    "2025-02-29",
    "12/01/2025",
    "",
    "2025-12-01T00:00",
  ])
    it(`date ${JSON.stringify(d)} → date`, () => {
      fails(parseJson(acisJson([[d, "1.0", 10]])), "date", d);
    });

  it("truncated or invalid JSON → format; not UTF-8 → schema", () => {
    fails(parseJson(ok.slice(0, -5)), "format");
    fails(parseJson(ok.replace('"data"', "data")), "format");
    fails(parseJson(`${ok}{}`), "format", "trailing garbage");
    const bad = Buffer.from(ok, "utf8");
    bad[bad.indexOf(Buffer.from("SILVER"))] = 0xff;
    fails(parseJson(new Uint8Array(bad)), "schema");
  });

  it("an HTML page (Cloudflare error) with 200 → schema or format, never values", () => {
    const r = acis.parse(
      acisResponse("<!DOCTYPE html><html><title>Attention Required! | Cloudflare</title></html>"),
      E,
    );
    assert.ok(!r.ok && (r.error === "schema" || r.error === "format"));
    assert.equal("days" in r, false);
  });

  it("the meta name is not read; whitespace layout of the JSON does not matter", () => {
    const compact = `{"meta":{"sids":["427846 2"],"name":"ANYTHING"},"data":[["2025-12-01",["1.0",10]],["2025-12-02",["T",10]]]}`;
    const spaced = `{\n  "meta": { "sids": [ "427846 2" ], "name": "" },\n  "data": [ [ "2025-12-01", [ "1.0", 10 ] ], [ "2025-12-02", [ "T", 10 ] ] ]\n}\n`;
    const want = [
      { day: "2025-12-01", mm: 25, final: true },
      { day: "2025-12-02", mm: 0, final: true },
    ];
    assert.deepEqual(okDays(parseJson(compact)), want);
    assert.deepEqual(okDays(parseJson(spaced)), want);
  });
});

describe("acis-stndata@1: R2a review — fixed-offset day (local standard time)", () => {
  it("the recorded entries use Etc/GMT+7 (Brighton, 10:00) and Etc/GMT+9 (Alyeska, 06:00) and parse", () => {
    assert.deepEqual(E.day, { tz: "Etc/GMT+7", ends_at: "10:00", label: "end" });
    assert.deepEqual(alyeskaEntry().day, { tz: "Etc/GMT+9", ends_at: "06:00", label: "end" });
    assert.ok(parseJson(items(["2025-12-01", "1.0", 10])).ok);
  });

  for (const tz of [
    "America/Denver",
    "America/Anchorage",
    "America/Boise",
    "Europe/Vienna",
    "Asia/Tokyo",
  ])
    it(`day.tz ${tz} (a zone with DST or a name, not a fixed offset) → schema`, () => {
      const e = brightonEntry({ day: { tz, ends_at: "10:00", label: "end" } });
      fails(parseJson(items(["2025-12-01", "1.0", 10]), e), "schema", tz);
      fails(
        acis.engine.create(EXTRACT).parse(e, [acisResponse(items(["2025-12-01", "1.0", 10]))]),
        "schema",
        tz,
      );
    });

  it("March DST change (2026-03-08): every measuring day stays 24 h, ending 17:00Z (10:00 MST)", () => {
    const days = windowDays(
      E.day,
      BigInt(Date.parse("2026-03-05T17:00:00Z") / 1000),
      BigInt(Date.parse("2026-03-11T17:00:00Z") / 1000),
    );
    assert.ok(days !== null);
    assert.deepEqual(
      days.map((x) => x.date),
      ["2026-03-06", "2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10", "2026-03-11"],
    );
    for (const x of days) assert.equal(x.end - x.start, 86_400n, x.date);
    const d9 = days.find((x) => x.date === "2026-03-09")!;
    assert.equal(d9.start, BigInt(Date.parse("2026-03-08T17:00:00Z") / 1000));
    const res = parseJson(
      items(
        ["2026-03-07", "1.0", 10],
        ["2026-03-08", "2.0", 10],
        ["2026-03-09", "3.0", 10],
        ["2026-03-10", "4.0", 10],
      ),
    );
    assert.deepEqual(
      okDays(res).map((d) => ("mm" in d ? d.mm : null)),
      [25, 50, 76, 101],
    );
    const denver = brightonEntry({ day: { tz: "America/Denver", ends_at: "10:00", label: "end" } });
    fails(
      parseJson(items(["2026-03-08", "2.0", 10]), denver),
      "schema",
      "DST zone across the change",
    );
  });
});

describe("acis-stndata@1: R2a review — backtest-only parser version (§12.1)", () => {
  it("parseBacktest accepts obs 0 (history without an hour) and otherwise equals parse", () => {
    const body = items(
      ["2025-12-01", "1.0", 0],
      ["2025-12-02", "2.0", 10],
      ["2025-12-03", "3.0", 8],
    );
    assert.deepEqual(okDays(acis.parseBacktest(acisResponse(body), E)), [
      { day: "2025-12-01", mm: 25, final: true },
      { day: "2025-12-02", mm: 50, final: true },
      { day: "2025-12-03", missing: true, reason: "flagged" },
    ]);
    assert.deepEqual(okDays(acis.parse(acisResponse(body), E))[0], {
      day: "2025-12-01",
      missing: true,
      reason: "flagged",
    });
  });

  it("parseBacktest is not an engine: never registered, never reachable from sources.yaml", () => {
    for (const k of ENGINES.keys()) assert.ok(!k.includes("backtest"), k);
    assert.equal(typeof acis.parseBacktest, "function");
  });

  it("parseBacktest keeps every other rule (entry checks, manual refusal)", () => {
    const body = acisResponse(items(["2025-12-01", "1.0", 0]));
    fails(
      acis.parseBacktest(
        body,
        brightonEntry({ day: { tz: "America/Denver", ends_at: "10:00", label: "end" } }),
      ),
      "schema",
    );
    const manual = brightonEntry({ settlement: "manual" });
    delete manual.parser;
    fails(acis.parseBacktest(body, manual), "schema");
  });
});
