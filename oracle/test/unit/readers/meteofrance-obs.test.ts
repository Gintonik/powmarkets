// docs/oracle.md §20.22 (Météo-France observation API reader, keyed): the URL builders and the reader of one
// DPObs v2 `station/horaire` body, plus the §20.3 anchor from five hourly calls. Written from the spec only.
//  - Endpoint (exactly): https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=<ID>&format=json
//    &date=<DATE>, parameters in that order, <DATE> = YYYY-MM-DDTHH:00:00Z (UTC, whole hour); the entry's endpoint
//    is the template with DATE_ISO (meteofranceObsEndpointFor(id)).
//  - A round = one call per hour of the anchor window: the five whole hours a − 120 min … a + 120 min of the anchor
//    of the round's local day, converted to UTC (06:00–10:00 local for an 08:00 anchor); deterministic.
//  - Body: a JSON array; [] = no record (a missing hour, not an error); otherwise exactly one object with
//    geo_id_insee (string = station_id), validity_time (YYYY-MM-DDTHH:MM:SSZ), sss (number or null); other keys
//    ignored; validity_time ≠ the requested date → no reading (not a failure); more than one object, a missing
//    required key, a wrong type or a non-UTC time → refused.
//  - sss in metres; raw token -?\d{1,2}(\.\d{1,4})? or null; exponent, NaN, strings → refused; mm = the magnitude
//    of m × 1000 cut toward zero, then the sign (0.87 → 870, 1.2345 → 1234, -0.004 → -4); null → no reading.
// Inputs: the RECORDED responses (2026-12-04 06/07/08Z and the no-date call) first; the SYNTHETIC files only for what
// was not recorded ([] and the 6-minute record); everything else derived from the recorded 07:00Z record.
// Interfaces as ASSUMED in test/helpers/meteofrance-obs.ts. No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  EMPTY_TEXT,
  HOUR,
  MF_STATION,
  SIXMIN_TEXT,
  anchorHours,
  anchorUrls,
  horaireRecord,
  iso,
  metresTokenToMm,
  mfBody,
  mfBodyOf,
  mfDate,
  mfEndpoint,
  mfEndpointFor,
  mfReader,
  mfRecordText,
  mfRoundUrls,
  mfUrl,
  parseMfUrl,
  recordedText,
  utc,
  type MfParse,
  type RecordOpts,
} from "../../helpers/meteofrance-obs.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const H10 = utc(2026, 12, 4, 10); // the synthetic record's hour
const D10 = "2026-12-04T10:00:00Z";

const read = async (text: string, date: string | null = D10, id = MF_STATION): Promise<MfParse> =>
  (await mfReader())(text, id, date);
/** Refused: throws an Error (never returns a result). */
async function refuses(text: string, date: string | null = D10, id = MF_STATION): Promise<Error> {
  const f = await mfReader();
  let caught: unknown = null;
  try {
    const r = f(text, id, date);
    assert.fail(`not refused: ${JSON.stringify(r).slice(0, 300)}`);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, String(caught));
  assert.ok(!/AssertionError/.test(caught.name), caught.message);
  assert.ok(!(caught instanceof RangeError), `stack or range failure: ${caught.message}`);
  return caught;
}
const body = (o: RecordOpts = {}, h = H10) => mfBody(h, o);
const mm1 = async (tok: string): Promise<number> => {
  const p = await read(body({ sss: tok }));
  assert.equal(p.readings.length, 1, `token ${tok}: ${JSON.stringify(p)}`);
  return p.readings[0]!.mm;
};

// ---------------------------------------------------------------- test inputs (self-check)

describe("test inputs: the RECORDED responses and the derived bodies", () => {
  it("each RECORDED hour: one object, station 74056405, validity = the requested hour, sss 0.41 / 0.41 / 0.40", () => {
    for (const [w, h, sss] of [
      ["0600", 6, 0.41],
      ["0700", 7, 0.41],
      ["0800", 8, 0.4],
    ] as const) {
      const a = JSON.parse(recordedText(w)) as Record<string, unknown>[];
      assert.equal(a.length, 1);
      assert.equal(a[0]!["geo_id_insee"], MF_STATION);
      assert.equal(a[0]!["validity_time"], `2026-12-04T0${String(h)}:00:00Z`);
      assert.equal(a[0]!["sss"], sss);
    }
  });
  it("mfBody(07:00Z, sss 0.41) is byte-identical to the RECORDED 07:00Z response except the re-stamped times", () => {
    const a = (
      JSON.parse(mfBody(utc(2026, 12, 4, 7), { sss: "0.41" })) as Record<string, unknown>[]
    )[0]!;
    const f = horaireRecord();
    assert.deepEqual(Object.keys(a), Object.keys(f), "same keys in the same order");
    for (const k of Object.keys(f))
      if (k !== "reference_time" && k !== "insert_time") assert.deepEqual(a[k], f[k], k);
  });
  it("metresTokenToMm (the test's own integer conversion) gives the spec's examples", () => {
    assert.equal(metresTokenToMm("0.87"), 870);
    assert.equal(metresTokenToMm("1.2345"), 1234);
    assert.equal(metresTokenToMm("-0.004"), -4);
  });
});

// ---------------------------------------------------------------- URLs

describe("§20.22 meteofranceObsEndpointFor(id): the template with DATE_ISO", () => {
  it("74056405 → the exact template, parameters in the spec order", async () => {
    assert.equal(
      (await mfEndpointFor())("74056405"),
      "https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=74056405&format=json&date=DATE_ISO",
    );
  });
  it("leading zeros kept: 05046401 → id_station=05046401", async () => {
    assert.equal((await mfEndpointFor())("05046401"), mfEndpoint("05046401"));
  });
  it("never carries an apikey parameter", async () => {
    assert.doesNotMatch((await mfEndpointFor())("74056405"), /apikey/i);
  });
});

describe("§20.22 the five URLs of an anchor (exact strings, UTC, oldest first)", () => {
  const cases: [string, number, string[]][] = [
    [
      "08:00 CET 2026-12-10 (UTC+1): 05Z … 09Z",
      utc(2026, 12, 10, 7),
      [5, 6, 7, 8, 9].map((h) => `2026-12-10T0${String(h)}:00:00Z`),
    ],
    [
      "08:00 on 2027-03-27, the Saturday before spring-forward (CET): 05Z … 09Z",
      utc(2027, 3, 27, 7),
      [5, 6, 7, 8, 9].map((h) => `2027-03-27T0${String(h)}:00:00Z`),
    ],
    [
      "08:00 on 2027-03-28, spring-forward day (CEST, UTC+2 from 02:00): 04Z … 08Z",
      utc(2027, 3, 28, 6),
      [4, 5, 6, 7, 8].map((h) => `2027-03-28T0${String(h)}:00:00Z`),
    ],
    [
      "08:00 on 2026-10-24 (CEST): 04Z … 08Z",
      utc(2026, 10, 24, 6),
      [4, 5, 6, 7, 8].map((h) => `2026-10-24T0${String(h)}:00:00Z`),
    ],
    [
      "08:00 on 2026-10-25, fall-back day (CET from 03:00): 05Z … 09Z",
      utc(2026, 10, 25, 7),
      [5, 6, 7, 8, 9].map((h) => `2026-10-25T0${String(h)}:00:00Z`),
    ],
    [
      "09:00 CET (ends_at 09:00, the latest allowed): 06Z … 10Z",
      utc(2026, 12, 10, 8),
      ["06", "07", "08", "09", "10"].map((h) => `2026-12-10T${h}:00:00Z`),
    ],
    [
      "01:00 CET on 2027-01-01 (anchor 00:00Z): the window crosses the UTC date and the year",
      utc(2027, 1, 1, 0),
      [
        "2026-12-31T22:00:00Z",
        "2026-12-31T23:00:00Z",
        "2027-01-01T00:00:00Z",
        "2027-01-01T01:00:00Z",
        "2027-01-01T02:00:00Z",
      ],
    ],
  ];
  for (const [label, anchor, dates] of cases)
    it(label, async () => {
      const got = (await mfRoundUrls())(mfEndpoint(), anchor);
      const want = dates.map(
        (d) =>
          `https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=74056405&format=json&date=${d}`,
      );
      assert.deepEqual(got, want);
      assert.deepEqual(got, anchorUrls(anchor), "the hand-built helper agrees");
    });
  it("another station's endpoint gives that station's URLs (leading zeros kept)", async () => {
    const a = utc(2026, 12, 10, 7);
    assert.deepEqual((await mfRoundUrls())(mfEndpoint("05046401"), a), anchorUrls(a, "05046401"));
  });
  it("deterministic: the same anchor always gives the same five URLs; the next day's differ", async () => {
    const f = await mfRoundUrls();
    const a = utc(2026, 12, 10, 7);
    assert.deepEqual(f(mfEndpoint(), a), f(mfEndpoint(), a));
    assert.notDeepEqual(f(mfEndpoint(), a), f(mfEndpoint(), a + 24 * HOUR));
  });
  it("every URL is exactly the §20.22 form, a whole UTC hour, with no apikey anywhere", async () => {
    for (const u of (await mfRoundUrls())(mfEndpoint(), utc(2026, 12, 10, 7))) {
      const p = parseMfUrl(u);
      assert.ok(p !== null && p.hourMs !== null && p.hourMs % HOUR === 0, u);
      assert.doesNotMatch(u, /apikey/i, u);
      assert.equal(new URL(u).href, u, "the URL is its own WHATWG href (no re-encoding)");
    }
  });
});

// ---------------------------------------------------------------- the synthetic record

describe("§20.22 reader on the RECORDED responses (2026-12-04, AIGUILLES ROUGES-NIVOSE 74056405)", () => {
  for (const [w, h, mm] of [
    ["0600", 6, 410],
    ["0700", 7, 410],
    ["0800", 8, 400],
  ] as const)
    it(`${w}Z requested: one reading ${String(mm)} mm at ${String(h)}:00Z; through_ms = that hour`, async () => {
      const at = utc(2026, 12, 4, h);
      const p = await read(recordedText(w), mfDate(at));
      assert.deepEqual(p.readings, [{ at_ms: at, mm }]);
      assert.equal(p.through_ms, at);
    });
  it("the 08:00 Europe/Paris anchor (07:00Z) from the three recorded hours: 410, 410, 400 → lower median 410 (n = 3)", async () => {
    const readings = [];
    for (const [w, h] of [
      ["0600", 6],
      ["0700", 7],
      ["0800", 8],
    ] as const)
      readings.push(...(await read(recordedText(w), mfDate(utc(2026, 12, 4, h)))).readings);
    const a = anchorValue(readings, utc(2026, 12, 4, 7), 6000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 410);
    assert.equal(a.used.length, 3);
  });
  it("a recorded hour read for another requested date (06:00Z body for 07:00Z) → no reading", async () => {
    assert.deepEqual((await read(recordedText("0600"), "2026-12-04T07:00:00Z")).readings, []);
  });
  it("the RECORDED no-date call (date null): the newest reading, 400 mm at 12:00Z", async () => {
    const p = await read(recordedText("latest"), null);
    assert.deepEqual(p.readings, [{ at_ms: utc(2026, 12, 4, 12), mm: 400 }]);
  });
  it("a recorded body read for another station (73296406) is refused", async () => {
    await refuses(recordedText("0700"), "2026-12-04T07:00:00Z", "73296406");
  });
  it("the timestamp is validity_time from the body (UTC), not reference_time or insert_time", async () => {
    const p = await read(
      body({
        extra: { reference_time: "2026-12-04T13:59:59Z", insert_time: "2026-12-04T13:00:00Z" },
      }),
    );
    assert.deepEqual(
      p.readings.map((r) => r.at_ms),
      [H10],
    );
  });
  it("other keys are ignored (an unknown key, a missing documented key, a nested object)", async () => {
    for (const o of [
      { extra: { foo: { bar: [1, 2] }, sss_extra: "x" } },
      { drop: ["t", "td", "lat", "lon", "reference_time", "insert_time"] },
      { extra: { sss24: 1.5 } },
    ] as RecordOpts[])
      assert.deepEqual(
        (await read(body(o))).readings,
        [{ at_ms: H10, mm: 870 }],
        JSON.stringify(o),
      );
  });
  it("other hours: a record for 2026-12-05T06:00:00Z read for that date", async () => {
    const h = utc(2026, 12, 5, 6);
    const p = await read(mfBody(h, { sss: "1.2" }), mfDate(h));
    assert.deepEqual(p.readings, [{ at_ms: h, mm: 1200 }]);
  });
});

// ---------------------------------------------------------------- [] and null

describe("§20.22 [] and null: no reading, never a refusal, never 0", () => {
  it("the SYNTHETIC empty body [] gives no reading (a missing hour, not an error)", async () => {
    const p = await read(EMPTY_TEXT());
    assert.deepEqual(p.readings, []);
  });
  for (const t of ["[]", "[ ]", "[\n]\n"])
    it(`${JSON.stringify(t)} gives no reading`, async () => {
      assert.deepEqual((await read(t)).readings, []);
    });
  it("sss null gives no reading (the hour is present)", async () => {
    const p = await read(body({ sss: null }));
    assert.deepEqual(p.readings, []);
  });
  it("null is never 0: five hours, two values and three nulls → no anchor (few)", async () => {
    const a = utc(2026, 12, 10, 7);
    const readings = [];
    for (const [i, h] of anchorHours(a).entries()) {
      const p = await read(mfBody(h, { sss: i < 2 ? "0.5" : null }), mfDate(h));
      readings.push(...p.readings);
    }
    assert.equal(readings.length, 2);
    assert.ok(!("mm" in anchorValue(readings, a, 6000)));
  });
});

// ---------------------------------------------------------------- validity_time vs the requested date

describe("§20.22 validity_time must equal the requested date, else no reading for that hour (not a failure)", () => {
  for (const [label, validity] of [
    ["the hour before (nearest available record)", "2026-12-04T09:00:00Z"],
    ["the hour after", "2026-12-04T11:00:00Z"],
    ["the next day, same hour", "2026-12-05T10:00:00Z"],
    ["six minutes later (a 6-minute record)", "2026-12-04T10:06:00Z"],
    ["one second later", "2026-12-04T10:00:01Z"],
  ] as const)
    it(`${label}: ${validity} → no reading`, async () => {
      const p = await read(body({ validity }));
      assert.deepEqual(p.readings, []);
    });
  it("the SYNTHETIC 6-minute record (validity 10:24Z) read for date 10:00Z → no reading", async () => {
    assert.deepEqual((await read(SIXMIN_TEXT())).readings, []);
  });
  it("control: the same record with matching date reads", async () => {
    assert.equal((await read(body({ validity: D10 }))).readings.length, 1);
  });
});

// ---------------------------------------------------------------- mm conversion

describe("§20.22 mm = |m| × 1000 cut toward zero, then the sign (integer, no float)", () => {
  const table: [string, number][] = [
    ["0.87", 870],
    ["1.2345", 1234],
    ["-0.004", -4],
    ["0", 0],
    ["0.0", 0],
    ["1", 1000],
    ["12", 12000],
    ["0.0001", 0],
    ["0.0009", 0],
    ["0.001", 1],
    ["0.0019", 1],
    ["0.9999", 999],
    ["99.9999", 99999],
    ["-0.0009", 0],
    ["-0.0011", -1],
    ["-0.05", -50],
    ["-0.0519", -51],
    ["2.5", 2500],
    ["0.1234", 123],
  ];
  for (const [tok, want] of table)
    it(`${tok} m → ${String(want)} mm`, async () => {
      const got = await mm1(tok);
      assert.equal(got, want);
      assert.ok(Number.isInteger(got));
      assert.equal(metresTokenToMm(tok), want, "the test's own conversion agrees");
    });
  // Values where a float m × 1000 then a cut gives one mm too few (binary floating point): 1.001 × 1000 is
  // 1000.9999999999999 in IEEE doubles. The spec's integer rule must give the decimal answer.
  for (const [tok, want] of [
    ["1.001", 1001],
    ["1.005", 1005],
    ["1.0050", 1005],
    ["2.01", 2010],
    ["2.03", 2030],
    ["4.02", 4020],
    ["8.12", 8120],
    ["16.38", 16380],
    ["-1.005", -1005],
    ["-2.01", -2010],
  ] as const)
    it(`float trap: ${tok} m → ${String(want)} mm (not one less)`, async () => {
      assert.ok(
        Math.trunc(Number.parseFloat(tok) * 1000) !== want,
        `(self-check) ${tok} is a float trap`,
      );
      assert.equal(await mm1(tok), want);
    });
});

describe("§20.22 + §20.3 item 1: negative depths and max_hs_mm through the anchor rule", () => {
  const anchorOf = async (tok: string) => {
    const a = utc(2026, 12, 10, 7);
    const readings = [];
    for (const h of anchorHours(a))
      readings.push(...(await read(mfBody(h, { sss: tok }), mfDate(h))).readings);
    return anchorValue(readings, a, 6000);
  };
  it("-0.05 m (-50 mm) reads as 0", async () => {
    const a = await anchorOf("-0.05");
    assert.ok("mm" in a && a.mm === 0, JSON.stringify(a));
  });
  it("-0.0519 m (-51 mm) is invalid: no anchor", async () => {
    assert.ok(!("mm" in (await anchorOf("-0.0519"))));
  });
  it("6.0 m (6000 mm) ≤ max_hs_mm 6000 reads; 6.0011 m (6001 mm) is invalid", async () => {
    const ok = await anchorOf("6.0");
    assert.ok("mm" in ok && ok.mm === 6000, JSON.stringify(ok));
    assert.ok(!("mm" in (await anchorOf("6.0011"))));
  });
});

describe("§20.22 + §20.3: the anchor from the five hourly calls (≥ 3 valid, lower median, half within 100 mm)", () => {
  const a = utc(2026, 12, 10, 7);
  async function readingsOf(toks: (string | null)[]) {
    const out = [];
    for (const [i, h] of anchorHours(a).entries()) {
      const t = toks[i]!;
      const text = t === "[]" ? "[]" : mfBody(h, { sss: t });
      out.push(...(await read(text, mfDate(h))).readings);
    }
    return out;
  }
  it("0.80 0.82 0.81 0.85 0.84 → lower median 820 mm from 5 readings", async () => {
    const r = anchorValue(await readingsOf(["0.80", "0.82", "0.81", "0.85", "0.84"]), a, 6000);
    assert.ok("mm" in r && r.mm === 820 && r.used.length === 5, JSON.stringify(r));
  });
  it("two hours [] and three values → anchor from 3 readings (lower median)", async () => {
    const r = anchorValue(await readingsOf(["[]", "0.90", "[]", "0.92", "0.91"]), a, 6000);
    assert.ok("mm" in r && r.mm === 910 && r.used.length === 3, JSON.stringify(r));
  });
  it("three hours [] → no anchor (few)", async () => {
    const r = anchorValue(await readingsOf(["[]", "0.90", "[]", "[]", "0.91"]), a, 6000);
    assert.ok(!("mm" in r), JSON.stringify(r));
  });
});

// ---------------------------------------------------------------- refusals

describe("§20.22 refusals: body shape", () => {
  for (const [label, text] of [
    ["an empty body", ""],
    ["not JSON (an HTML error page)", "<html><body>503 Service Unavailable</body></html>"],
    [
      "a JSON object, not an array (the recorded record without its brackets)",
      recordedText("0700").trim().slice(1, -1),
    ],
    ["null", "null"],
    ["a string", '"[]"'],
    ["an array holding null", "[null]"],
    ["an array holding a number", "[1]"],
    ["an array holding an array", `[${recordedText("0700")}]`],
    ["an array holding a string", '["74056405"]'],
    ["a truncated recorded body", recordedText("0700").slice(0, 200)],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(text);
    });
  it("two objects (the same record twice) are refused", async () => {
    await refuses(mfBodyOf([mfRecordText(H10), mfRecordText(H10)]));
  });
  it("two objects (the requested hour and the hour before) are refused", async () => {
    await refuses(mfBodyOf([mfRecordText(H10), mfRecordText(H10 - HOUR)]));
  });
  it("two objects even if the second is for another station are refused", async () => {
    await refuses(mfBodyOf([mfRecordText(H10), mfRecordText(H10, { geo: "73296406" })]));
  });
  it("an empty object in the array is refused (required keys missing)", async () => {
    await refuses("[{}]");
  });
});

describe("§20.22 refusals: required keys and types", () => {
  const cases: [string, RecordOpts][] = [
    ["no geo_id_insee", { drop: ["geo_id_insee"] }],
    ["no validity_time", { drop: ["validity_time"] }],
    ["no sss", { drop: ["sss"] }],
    ["geo_id_insee as a number (74056405)", { geo: 74056405 }],
    ["geo_id_insee null", { geo: null }],
    ["validity_time as a number (ms)", { validity: H10 }],
    ["validity_time null", { validity: null }],
    ['sss as a string ("0.87")', { sss: '"0.87"' }],
    ["sss true", { sss: "true" }],
    ["sss an object", { sss: '{"v":0.87}' }],
    ["sss an array", { sss: "[0.87]" }],
  ];
  for (const [label, o] of cases)
    it(`${label} is refused`, async () => {
      await refuses(body(o));
    });
});

describe("§20.22 refusals: geo_id_insee must equal the entry's station_id", () => {
  for (const geo of ["73296406", "7405640", "074056405", "74056405 ", " 74056405", "74056406", ""])
    it(`geo_id_insee ${JSON.stringify(geo)} read for 74056405 is refused`, async () => {
      await refuses(body({ geo }));
    });
  it("a record of 74056405 read for station 73296406 is refused", async () => {
    await refuses(body(), D10, "73296406");
  });
  it("a [] body is not refused for any station (no record to check)", async () => {
    assert.deepEqual((await read("[]", D10, "73296406")).readings, []);
  });
});

describe("§20.22 refusals: validity_time must be YYYY-MM-DDTHH:MM:SSZ (UTC)", () => {
  for (const v of [
    "2026-12-04T10:00:00+00:00",
    "2026-12-04T11:00:00+01:00",
    "2026-12-04T10:00:00",
    "2026-12-04T10:00:00.000Z",
    "2026-12-04 10:00:00Z",
    "2026-12-04T10:00Z",
    "2026-12-04T10:00:00z",
    "20261204T100000Z",
    "",
  ])
    it(`validity_time ${JSON.stringify(v)} is refused (not "no reading")`, async () => {
      await refuses(body({ validity: v }));
    });
});

describe("§20.22 refusals: sss raw token grammar -?\\d{1,2}(\\.\\d{1,4})? or null", () => {
  for (const tok of [
    "8.7e-1",
    "1e0",
    "1E0",
    "0.87e0",
    "100",
    "123.4",
    "-100",
    "0.12345",
    "1.00000",
    "-0.00001",
  ])
    it(`sss ${tok} is refused (the whole call)`, async () => {
      await refuses(body({ sss: tok }));
    });
  for (const tok of ["NaN", "Infinity", "-Infinity", "nul", "NULL", "+0.87", ".87", "0.", "0x1"])
    it(`sss ${tok} (not JSON or not the grammar) is refused`, async () => {
      await refuses(body({ sss: tok }));
    });
});

describe("§20.22 refusals never echo a whole body (a refusal message stays short)", () => {
  it("the error message of a two-object body is ≤ 300 characters", async () => {
    const e = await refuses(mfBodyOf([mfRecordText(H10), mfRecordText(H10)]));
    assert.ok(e.message.length <= 300, e.message);
  });
});

// a record whose hour is right but whose URL date is built for another station must never cross: guarded above.
describe("§20.22 URL ↔ date helpers (self-check of the test's own builder)", () => {
  it("mfUrl/parseMfUrl round-trip", () => {
    const u = mfUrl(MF_STATION, H10);
    assert.equal(
      u,
      "https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=74056405&format=json&date=2026-12-04T10:00:00Z",
    );
    assert.deepEqual(parseMfUrl(u), { id: MF_STATION, hourMs: H10 });
    assert.equal(iso(H10), "2026-12-04T10:00:00.000Z");
  });
});
