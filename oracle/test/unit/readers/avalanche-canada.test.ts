// docs/oracle.md §20.30: the Avalanche Canada reader (`avalancheCanadaDepth`, `avalancheCanadaMm`) and the URL builders on
// the real samples (station 20, fetched 2026-12-05) and on bodies derived from them. Written from the spec only.
//  - body: a JSON array of rows with stationId (a JSON number = the entry's id), measurementDateTime
//    (YYYY-MM-DDTHH:00:00Z, UTC) and snowHeight (cm: number, null or absent); every refusal throws "depth reader: ...";
//  - mm: cm x 10 cut toward zero on the decimal string, then the sign, -0 is 0; null / absent is no reading, never 0;
//  - binding: the request URL (when given) must be exactly the station's URL form with a whole-hour window, and no row
//    may lie outside it; a duplicate time, a wrong or text stationId, a bad timestamp, a text value all refuse.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { avalancheCanadaDepth, avalancheCanadaMm } from "../../../src/depth-readers.ts";
import { avalancheCanadaRoundUrl, avalancheCanadaWindowIso } from "../../../src/depth-snapshots.ts";
import { avalancheCanadaEndpointFor } from "../../../src/sources.ts";
import {
  DEFAULT_FETCHED_AT,
  FILE_2025,
  FILE_2024,
  REAL_ANCHORS_2024,
  W2024_FROM,
  W2024_TO,
  FILE_DEFAULT,
  FILE_STATIONS,
  HOUR,
  REAL_ANCHORS_DEFAULT,
  REAL_ANCHOR_2025_0210,
  W2025_FROM,
  W2025_TO,
  badTimeBody,
  bodyOf,
  duplicateTimeBody,
  endpointOf,
  fixtureText,
  isoOf,
  manyRowsBody,
  mmOf,
  parsedRows,
  roundUrlOf,
  series,
  stringStationBody,
  tokenBody,
  url2025,
  urlOf,
  utc,
  wrongStationBody,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

/** The 2025 sample read with its own request URL (the bound form). */
const read2025 = (text: string) => avalancheCanadaDepth(text, { stationId: "20", url: url2025() });
const refuses = (
  text: string,
  url: string | null = url2025(),
  id = "20",
  why: RegExp = /./,
): void => {
  assert.throws(
    () => {
      avalancheCanadaDepth(text, { stationId: id, url });
    },
    new RegExp(`^Error: depth reader: .*(?:${why.source})`),
  );
};

describe("§20.30 endpoint and round window", () => {
  it("avalancheCanadaEndpointFor(id) is the template with FROM_ISO and TO_ISO, exactly", () => {
    assert.equal(
      avalancheCanadaEndpointFor("20"),
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=FROM_ISO&toDate=TO_ISO",
    );
    assert.equal(avalancheCanadaEndpointFor("159"), endpointOf(159));
  });
  it("the window of a slot: TO = the slot floored to the hour, FROM = TO - 36 h, YYYY-MM-DDTHH:00:00Z", () => {
    const slot = utc(2026, 12, 5, 19, 0, 0); // 11:00 America/Vancouver
    assert.deepEqual(avalancheCanadaWindowIso(slot), {
      from: "2026-12-04T07:00:00Z",
      to: "2026-12-05T19:00:00Z",
    });
    assert.deepEqual(avalancheCanadaWindowIso(slot + 37 * 60_000 + 11_000), {
      from: "2026-12-04T07:00:00Z",
      to: "2026-12-05T19:00:00Z",
    });
    assert.deepEqual(avalancheCanadaWindowIso(utc(2026, 12, 5, 7, 7)), {
      from: "2026-12-03T19:00:00Z",
      to: "2026-12-05T07:00:00Z",
    });
  });
  it("the round URL fills both tokens; null when the endpoint lacks one; deterministic", () => {
    const slot = utc(2026, 12, 5, 19);
    const want =
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=2026-12-04T07:00:00Z&toDate=2026-12-05T19:00:00Z";
    assert.equal(avalancheCanadaRoundUrl(endpointOf(20), slot), want);
    assert.equal(roundUrlOf(20, slot), want);
    assert.equal(avalancheCanadaRoundUrl(endpointOf(20), slot), want);
    assert.equal(
      avalancheCanadaRoundUrl("https://weather.prod.avalanche.ca/stations/20", slot),
      null,
    );
    assert.equal(
      avalancheCanadaRoundUrl(endpointOf(20).replace("TO_ISO", "2026-12-05T19:00:00Z"), slot),
      null,
    );
  });
  it("the window of a round at 11:00 or 13:00 local holds the previous day's whole 06:00-10:00 local anchor window", () => {
    // tz 2026e winter: Vancouver 11:00 MST (UTC-7) = 18:00Z, 13:00 = 20:00Z, 08:00 = 15:00Z; Edmonton 11:00 MST (UTC-6) = 17:00Z, 13:00 = 19:00Z, 08:00 = 14:00Z
    for (const [slotH, anchorUtcH] of [
      [18, 15],
      [20, 15],
      [17, 14],
      [19, 14],
    ] as const) {
      const w = avalancheCanadaWindowIso(utc(2026, 12, 5, slotH));
      const prevAnchor = utc(2026, 12, 4, anchorUtcH);
      assert.ok(Date.parse(w.from) <= prevAnchor - 2 * HOUR, `slot ${slotH}Z`);
      assert.equal(Date.parse(w.to), utc(2026, 12, 5, slotH), `slot ${slotH}Z`);
    }
  });
});

describe("§20.30 the real samples", () => {
  it("default window (no URL form, offline replay): 168 rows, every row's reading is cm x 10, ascending", () => {
    const rows = parsedRows(FILE_DEFAULT);
    const p = avalancheCanadaDepth(fixtureText(FILE_DEFAULT), { stationId: "20", url: null });
    assert.equal(p.stamps.length, 168);
    assert.equal(p.stamps.length, rows.length);
    assert.deepEqual(
      p.stamps,
      rows.map((r) => Date.parse(r["measurementDateTime"] as string)).sort((a, b) => a - b),
    );
    assert.deepEqual(
      p.readings,
      rows
        .filter((r) => r["snowHeight"] !== undefined)
        .map((r) => ({
          at_ms: Date.parse(r["measurementDateTime"] as string),
          mm: (r["snowHeight"] as number) * 10,
        }))
        .sort((a, b) => a.at_ms - b.at_ms),
    );
    assert.equal(p.through_ms, utc(2026, 12, 5, 10));
    assert.equal(p.stamps[0], utc(2026, 11, 28, 11));
    assert.equal(p.readings.at(-1)?.mm, 560);
  });
  it("default window: the 08:00 America/Vancouver (MST, UTC-7: 15:00Z) anchors are the hand-computed ones, 5 readings each", () => {
    const p = avalancheCanadaDepth(fixtureText(FILE_DEFAULT), { stationId: "20", url: null });
    for (const [day, want] of Object.entries(REAL_ANCHORS_DEFAULT)) {
      const a = anchorValue(p.readings, Date.parse(`${day}T15:00:00Z`), 4000);
      assert.ok("mm" in a, `${day}: ${JSON.stringify(a)}`);
      assert.equal(a.mm, want, day);
      assert.equal(a.used.length, 5, day);
    }
    // 2026-12-05: the newest row is 10:00Z, so the 15:00Z anchor (window 13:00Z..17:00Z) has no reading yet
    const today = anchorValue(p.readings, utc(2026, 12, 5, 15), 4000);
    assert.deepEqual("none" in today && today.none, "few");
  });
  it("2025 window with its request URL: 31 rows, hours without a row or without snowHeight are not readings", () => {
    const p = read2025(fixtureText(FILE_2025));
    assert.equal(p.stamps.length, 31);
    assert.equal(p.readings.length, 25);
    assert.equal(p.through_ms, W2025_TO);
    assert.equal(p.stamps[0], W2025_FROM);
    // 2025-02-11T19:00Z, 18:00Z, 17:00Z have rows with no snowHeight key: stamped, not read
    for (const h of [17, 18, 19]) {
      assert.ok(p.stamps.includes(utc(2025, 2, 11, h)), `stamp ${h}`);
      assert.ok(!p.readings.some((r) => r.at_ms === utc(2025, 2, 11, h)), `reading ${h}`);
    }
    // 2025-02-11T11:00Z has no row at all (a missing hour is just absent)
    assert.ok(!p.stamps.includes(utc(2025, 2, 11, 11)));
  });
  it("2025 window: the 02-10 anchor reads 1090 mm; the 02-11 anchor has only 2 readings -> no value, never 0", () => {
    const p = read2025(fixtureText(FILE_2025));
    const a10 = anchorValue(p.readings, utc(2025, 2, 10, 15), 4000);
    assert.ok("mm" in a10);
    assert.equal(a10.mm, REAL_ANCHOR_2025_0210);
    assert.equal(a10.used.length, 5);
    const a11 = anchorValue(p.readings, utc(2025, 2, 11, 15), 4000);
    assert.ok("none" in a11);
    assert.equal(a11.none, "few");
    assert.equal(a11.used.length, 2);
  });
  it("2024 window (third season, 2023-24): 24 rows, one without snowHeight; anchors 02-12 1060 mm and 02-13 1040 mm", () => {
    const p = avalancheCanadaDepth(fixtureText(FILE_2024), {
      stationId: "20",
      url: urlOf(20, W2024_FROM, W2024_TO),
    });
    assert.equal(p.stamps.length, 24);
    assert.equal(p.readings.length, 23); // 2024-02-13T07:00Z has a row with no snowHeight key
    assert.equal(p.through_ms, W2024_TO);
    for (const [day, want] of Object.entries(REAL_ANCHORS_2024)) {
      const [y, m, d] = day.split("-").map(Number);
      const a = anchorValue(p.readings, utc(y ?? 0, m ?? 0, d ?? 0, 15), 4000);
      assert.ok("mm" in a, day);
      assert.equal(a.mm, want.mm, day);
      assert.equal(a.used.length, want.n, day);
    }
  });
  it("the station list holds station 20 Blowdown Mid with its zone (America/Vancouver); ids are integers", () => {
    const list = JSON.parse(fixtureText(FILE_STATIONS)) as {
      stationId: number;
      name: string;
      timezone: string;
    }[];
    assert.equal(list.length, 159);
    const s = list.find((x) => x.stationId === 20);
    assert.ok(s);
    assert.equal(s.name, "Blowdown Mid");
    assert.equal(s.timezone, "America/Vancouver");
    assert.ok(
      list.every((x) => Number.isInteger(x.stationId) && x.stationId > 0 && x.stationId < 10000),
    );
  });
});

describe("§20.30 snowHeight token to whole millimetres (cm x 10 cut toward zero on the digits, then the sign)", () => {
  const table: [string, number][] = [
    ["56", 560],
    ["56.4", 564],
    ["56.49", 564],
    ["0", 0],
    ["0.04", 0],
    ["0.4", 4],
    ["26.799999999999997", 267],
    ["999.9", 9999],
    ["-0.4", -4],
    ["-0.04", 0],
    ["-2.37", -23],
    ["-0", 0],
    ["-0.0", 0],
    ["-5", -50],
  ];
  for (const [tok, mm] of table)
    it(`${tok} -> ${String(mm)} mm`, () => {
      assert.equal(avalancheCanadaMm(tok), mm);
      assert.ok(Object.is(avalancheCanadaMm(tok), mm), "never -0");
      assert.equal(mmOf(tok), mm, "the test's own conversion agrees");
    });
  it("5 or more integer digits is an invalid reading (null), not a refusal", () => {
    assert.equal(avalancheCanadaMm("10000"), null);
    assert.equal(avalancheCanadaMm("-12345.6"), null);
  });
  for (const tok of [
    "1e2",
    "1E2",
    "NaN",
    "",
    "-",
    "+5",
    ".5",
    "5.",
    "0x10",
    "1,5",
    "abc",
    "5 ",
    "--5",
  ])
    it(`${JSON.stringify(tok)} is refused`, () => {
      assert.throws(() => avalancheCanadaMm(tok), /^Error: depth reader: /);
    });
});

describe("§20.30 doctored variants: every refusal throws, none is a zero", () => {
  it("wrong stationId (every row of another station, number 21) is refused", () => {
    refuses(wrongStationBody(), url2025(), "20", /expected station/);
  });
  it("a stationId written as text is refused (the id is a JSON number)", () => {
    refuses(stringStationBody(), url2025(), "20", /numeric stationId/);
  });
  it("a missing stationId is refused", () => {
    refuses(
      fixtureText(FILE_2025).replace('"stationId":20,', ""),
      url2025(),
      "20",
      /numeric stationId/,
    );
  });
  it("the reader's expected id must be well formed (leading zero, 0, letters, 5 digits)", () => {
    for (const id of ["020", "0", "abc", "10000", "", "2 0"])
      refuses(fixtureText(FILE_2025), null, id);
  });
  it("a duplicate timestamp is refused (also when the two rows agree)", () => {
    refuses(duplicateTimeBody(), url2025(), "20", /appears twice/);
    const same = bodyOf([
      { t: utc(2025, 2, 10, 14), sh: "109" },
      { t: utc(2025, 2, 10, 14), sh: "109" },
    ]);
    refuses(same, null, "20", /appears twice/);
  });
  for (const bad of [
    "2025-02-11T19:00:00",
    "2025-02-11 19:00:00Z",
    "2025-02-11T19:00:00+00:00",
    "2025-02-11T19:00:00.000Z",
    "2025-02-11T19:30:00Z",
    "2025-02-11T19:00:30Z",
    "2025-02-11T24:00:00Z",
    "2025-02-30T19:00:00Z",
    "2025-2-11T19:00:00Z",
    "2025-02-11T19:00Z",
    "2025-02-11T19:00:00z",
    "1739300400",
    "",
  ])
    it(`a bad timestamp ${JSON.stringify(bad)} is refused`, () => {
      refuses(badTimeBody(bad), null, "20", /measurementDateTime/);
    });
  it("a missing or non-text measurementDateTime is refused", () => {
    refuses(
      fixtureText(FILE_2025).replace('"measurementDateTime":"2025-02-11T19:00:00Z",', ""),
      null,
    );
    refuses(fixtureText(FILE_2025).replace('"2025-02-11T19:00:00Z"', "1739300400"), null);
  });
  for (const raw of ['"108"', '"abc"', "true", "false", "[108]", "{}", '""', "1e2", "1.0E1", "NaN"])
    it(`a snowHeight of ${raw} is refused (text, boolean, container, exponent)`, () => {
      refuses(tokenBody(raw), null, "20", /snowHeight|JSON value|VALUE/);
    });
  it("a snowHeight of null is a time without a reading: stamped, not read, never 0", () => {
    const p = avalancheCanadaDepth(tokenBody("null"), { stationId: "20", url: null });
    const t = utc(2025, 2, 11, 16);
    assert.ok(p.stamps.includes(t));
    assert.ok(!p.readings.some((r) => r.at_ms === t));
    assert.equal(p.readings.length, 24);
  });
  it("a negative snowHeight gives a negative mm; -50..0 reads as 0 and below -50 is invalid in the anchor rule", () => {
    const base = { stationId: "20", url: null } as const;
    const rows = (v: string) => bodyOf(series(utc(2026, 12, 5, 13), utc(2026, 12, 5, 17), () => v));
    for (const [tok, mm] of [
      ["-0.4", -4],
      ["-5", -50],
      ["-5.1", -51],
      ["-0", 0],
    ] as const) {
      const p = avalancheCanadaDepth(rows(tok), base);
      assert.deepEqual(
        p.readings.map((r) => r.mm),
        [mm, mm, mm, mm, mm],
        tok,
      );
      const a = anchorValue(p.readings, utc(2026, 12, 5, 15), 4000);
      if (mm >= -50) assert.deepEqual("mm" in a && a.mm, 0, tok);
      else assert.deepEqual("none" in a && a.none, "few", tok);
    }
  });
  it("rows after the capture are read (stamped) by the reader; the snapshot builder is what drops them", () => {
    const text = `[{"stationId":20,"measurementDateTime":"2026-12-05T13:00:00Z","snowHeight":99},${fixtureText(FILE_DEFAULT).slice(1)}`;
    const p = avalancheCanadaDepth(text, { stationId: "20", url: null });
    assert.equal(p.through_ms, utc(2026, 12, 5, 13));
    assert.equal(p.readings.at(-1)?.mm, 990);
    assert.ok(DEFAULT_FETCHED_AT < utc(2026, 12, 5, 13));
  });
  it("not an array (an object, even {measurements: [...]}, a string, a number, null) is refused", () => {
    refuses('{"measurements":[]}', null);
    refuses(`{"measurements":${fixtureText(FILE_2025)}}`, null);
    refuses('"[]"', null);
    refuses("20", null);
    refuses("null", null);
  });
  it("an empty array, an empty body and trailing text are refused", () => {
    refuses("[]", null, "20", /empty array/);
    refuses("", null);
    refuses(`${fixtureText(FILE_2025)} x`, null);
    refuses(fixtureText(FILE_2025).slice(0, -1), null);
  });
  it("a row that is not an object, and a duplicate key in a row, are refused", () => {
    refuses("[20]", null);
    refuses(
      '[{"stationId":20,"stationId":20,"measurementDateTime":"2025-02-10T11:00:00Z","snowHeight":1}]',
      null,
    );
    refuses(
      '[{"stationId":20,"measurementDateTime":"2025-02-10T11:00:00Z","snowHeight":1,"snowHeight":1}]',
      null,
    );
  });
  it("no row with a snowHeight key at all is refused (a renamed field is drift, not no snow)", () => {
    refuses(
      fixtureText(FILE_2025).replaceAll('"snowHeight"', '"snow_height"'),
      null,
      "20",
      /no row has a snowHeight key/,
    );
    // every snowHeight present but null is a station without readings: not a refusal, no readings
    const nulls = bodyOf(series(utc(2026, 12, 5, 6), utc(2026, 12, 5, 10), () => null));
    const p = avalancheCanadaDepth(nulls, { stationId: "20", url: null });
    assert.equal(p.readings.length, 0);
    assert.equal(p.stamps.length, 5);
  });
  it("row cap: 400 rows read, 401 rows refused; the real 168-row body is far inside", () => {
    assert.equal(
      avalancheCanadaDepth(manyRowsBody(400), { stationId: "20", url: null }).stamps.length,
      400,
    );
    refuses(manyRowsBody(401), null, "20", /more rows/);
  });
  it("size cap: a valid body over 256 KiB (262144 bytes) is refused unread; 262144 itself is not", () => {
    const row = '{"stationId":20,"measurementDateTime":"2026-12-05T10:00:00Z","snowHeight":56}';
    const pad = (n: number): string => `[${row}${" ".repeat(n)}]`;
    const limit = 262_144;
    const base = Buffer.byteLength(pad(0), "utf8");
    assert.equal(
      avalancheCanadaDepth(pad(limit - base), { stationId: "20", url: null }).readings.length,
      1,
    );
    refuses(pad(limit - base + 1), null, "20", /larger than 256 KiB/);
    refuses(`[${row}${" ".repeat(300_000)}]`, null);
  });
  it("other keys are ignored: newSnow, hourlySnow, wind, null temperature (the real rows carry them)", () => {
    const text = `[{"stationId":20,"measurementDateTime":"2026-12-05T10:00:00Z","newSnow":7,"hourlySnow":3,"snowHeight":56,"windSpeedAvg":null,"x":{"y":[1,2]}}]`;
    const p = avalancheCanadaDepth(text, { stationId: "20", url: null });
    assert.deepEqual(p.readings, [{ at_ms: utc(2026, 12, 5, 10), mm: 560 }]);
  });
  it("order is not significant: newest first (as served) and oldest first read the same", () => {
    const rows = parsedRows(FILE_DEFAULT);
    const rev = JSON.stringify([...rows].reverse());
    const a = avalancheCanadaDepth(fixtureText(FILE_DEFAULT), { stationId: "20", url: null });
    const b = avalancheCanadaDepth(rev, { stationId: "20", url: null });
    assert.deepEqual(a, b);
  });
});

describe("§20.30 binding to the request URL and window", () => {
  const body = fixtureText(FILE_2025);
  it("the exact URL form reads; the same body with a URL of another station is refused", () => {
    assert.equal(read2025(body).readings.length, 25);
    refuses(body, urlOf(21, W2025_FROM, W2025_TO), "20", /another station/);
  });
  it("a URL that is not exactly the form is refused (host, path, scheme, query order, extra query, fragment, case)", () => {
    const good = url2025();
    for (const bad of [
      good.replace("https://", "http://"),
      good.replace("weather.prod.avalanche.ca", "weather.prod.avalanche.ca.evil.test"),
      good.replace("weather.prod.avalanche.ca", "api.avalanche.ca"),
      good.replace("/measurements", "/measurement"),
      good.replace("fromDate", "fromdate"),
      `${good}&x=1`,
      `${good}#f`,
      `${good}/`,
      good.replace(
        "fromDate=2025-02-10T11:00:00Z&toDate=2025-02-11T19:00:00Z",
        "toDate=2025-02-11T19:00:00Z&fromDate=2025-02-10T11:00:00Z",
      ),
      good.replace("/stations/20/", "/stations/020/"),
      good.replace("/stations/20/", "/stations/20/../20/"),
      "https://weather.prod.avalanche.ca/stations/20/measurements",
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=FROM_ISO&toDate=TO_ISO",
    ])
      refuses(body, bad);
  });
  it("a window that is not whole hours, is empty or reversed, or is over 8 days is refused", () => {
    refuses(
      body,
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=2025-02-10T11:30:00Z&toDate=2025-02-11T19:00:00Z",
    );
    refuses(body, urlOf(20, W2025_TO, W2025_FROM));
    refuses(body, urlOf(20, W2025_FROM, W2025_FROM));
    refuses(body, urlOf(20, W2025_TO - 8 * 24 * HOUR - HOUR, W2025_TO));
    refuses(
      body,
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=2025-02-30T11:00:00Z&toDate=2025-03-01T19:00:00Z",
    );
    assert.equal(
      avalancheCanadaDepth(body, {
        stationId: "20",
        url: urlOf(20, W2025_TO - 8 * 24 * HOUR, W2025_TO),
      }).stamps.length,
      31,
    );
  });
  it("a row outside the window refuses the whole body (before FROM or after TO)", () => {
    refuses(body, urlOf(20, W2025_FROM + HOUR, W2025_TO), "20", /outside the request window/);
    refuses(body, urlOf(20, W2025_FROM, W2025_TO - HOUR), "20", /outside the request window/);
    // inclusive at both ends: the first and the last row sit exactly on FROM and TO
    assert.equal(read2025(body).stamps.length, 31);
  });
  it("the default-window sample is not readable under a request URL that does not cover it", () => {
    refuses(fixtureText(FILE_DEFAULT), roundUrlOf(20, utc(2026, 12, 5, 19)));
    const p = avalancheCanadaDepth(fixtureText(FILE_DEFAULT), {
      stationId: "20",
      url: urlOf(20, utc(2026, 11, 28, 11), utc(2026, 12, 5, 11)),
    });
    assert.equal(p.stamps.length, 168);
  });
  it("a body assembled for a round window reads under that round's URL", () => {
    const slot = utc(2026, 12, 5, 19);
    const text = bodyOf(
      series(utc(2026, 12, 4, 11), utc(2026, 12, 5, 18), (t) => String(55 + ((t / HOUR) % 3))),
    );
    const p = avalancheCanadaDepth(text, { stationId: "20", url: roundUrlOf(20, slot) });
    assert.equal(p.stamps.length, 32);
    assert.equal(isoOf(p.through_ms ?? 0), "2026-12-05T18:00:00Z");
  });
});
