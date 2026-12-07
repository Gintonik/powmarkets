// docs/oracle.md §20.24: the Lawinenwarndienst Bayern reader (`lwdBayernDepth`, `lwdBayernMm`) on the three real
// samples (stations 2, 8, 14, fetched 2026-12-04 19:29Z) and on bodies built from them. Written from the spec only.
//  - body: a JSON array, ascending by TS ("YYYY-MM-DD HH:MM:SS", read as UTC+01:00 all year), each row with ID (the
//    station id), HS (number, null or absent) and ignored keys; every refusal throws "depth reader: ...";
//  - mm: cm x 10 cut toward zero on the decimal string, then the sign; null / absent HS is no reading, never 0;
//  - the fixed-CET rule: no daylight-saving decision anywhere; a newest TS later than the capture + 5 min refuses;
//  - binding: the request URL (when given) must be exactly the station's endpoint.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { lwdBayernDepth, lwdBayernMm } from "../../../src/depth-readers.ts";
import { lwdBayernEndpointFor } from "../../../src/sources.ts";
import {
  FIX_DIR,
  HOUR,
  MIN,
  REAL_ANCHORS,
  REAL_FETCHED_AT,
  REAL_NEWEST,
  bodyOf,
  fixtureRows,
  fixtureText,
  instantOf,
  mmOf,
  rowText,
  rowsOf,
  series,
  tsOf,
  urlOf,
  utc,
  type Row,
} from "../../helpers/lwd-bayern.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = (text: string, id = "2", fetchedAtMs: number | null = REAL_FETCHED_AT) =>
  lwdBayernDepth(text, { stationId: id, url: urlOf(id), fetchedAtMs });
const refuses = (text: string, id = "2", fetchedAtMs: number | null = REAL_FETCHED_AT): void => {
  assert.throws(() => {
    read(text, id, fetchedAtMs);
  }, /^Error: depth reader: /);
};
/** A short synthetic body of station `id`: 05:00..09:00Z on 2026-12-04 (06:00..10:00 CET), 41.x cm. */
const MORNING = (id = "2"): Row[] =>
  series(
    id,
    utc(2026, 12, 4, 5),
    utc(2026, 12, 4, 9),
    (t) => `41.${String((t / (10 * MIN)) % 10)}`,
  );
const AFTER_MORNING = utc(2026, 12, 4, 9, 30);

describe("§20.24 endpoint", () => {
  it("lwdBayernEndpointFor(id) is the exact URL, no query", () => {
    assert.equal(lwdBayernEndpointFor("2"), "https://api-la-dok.bayern.de/public/weatherWeb/2");
    assert.equal(lwdBayernEndpointFor("14"), urlOf(14));
  });
});

describe("§20.24 the real samples", () => {
  for (const id of ["2", "8", "14"]) {
    it(`station ${id}: every row's reading is cm x 10 of its raw token, in ascending time`, () => {
      const text = fixtureText(`weatherWeb-${id}.json`);
      const rows = rowsOf(text);
      const p = read(text, id);
      assert.equal(p.stamps.length, rows.length);
      assert.deepEqual(
        p.stamps,
        rows.map((r) => instantOf(r.ts)),
      );
      assert.deepEqual(
        p.readings,
        rows
          .filter((r) => r.hs !== "null")
          .map((r) => ({ at_ms: instantOf(r.ts), mm: mmOf(r.hs!) })),
      );
      assert.equal(p.through_ms, utc(2026, 12, 4, 19, 10));
      assert.equal(p.stamps[0], utc(2026, 12, 1, 23, 10)); // 2026-12-02 00:10 CET
    });
    it(`station ${id}: the newest valid reading and the 08:00 CET anchors are the hand-computed ones`, () => {
      const p = read(fixtureText(`weatherWeb-${id}.json`), id);
      assert.equal(p.readings.at(-1)?.mm, REAL_NEWEST[id]);
      for (const [day, want] of Object.entries(REAL_ANCHORS[id]!)) {
        const a = anchorValue(p.readings, Date.parse(`${day}T07:00:00Z`), 4000);
        assert.ok("mm" in a, `${id} ${day}: ${JSON.stringify(a)}`);
        assert.equal(a.mm, want, `${id} ${day}`);
        assert.equal(a.used.length, 25);
      }
    });
  }
  it("Fellhorn (8) has no 10-minute row at 02:20 CET on 2026-12-02: a time without a reading, not a refusal", () => {
    const p = read(fixtureText("weatherWeb-8.json"), "8");
    const missing = utc(2026, 12, 2, 1, 20);
    assert.ok(!p.stamps.includes(missing));
    assert.ok(
      p.stamps.includes(utc(2026, 12, 2, 1, 10)) && p.stamps.includes(utc(2026, 12, 2, 1, 30)),
    );
    assert.equal(p.stamps.length, 408);
  });
  it("the same samples read offline: no URL, no capture time", () => {
    for (const id of ["2", "8", "14"])
      assert.equal(
        lwdBayernDepth(fixtureText(`weatherWeb-${id}.json`), {
          stationId: id,
          url: null,
          fetchedAtMs: null,
        }).readings.length,
        rowsOf(fixtureText(`weatherWeb-${id}.json`)).length,
      );
  });
  it("the saved fixture folder holds the station list too (20 stations, ids 1..20)", () => {
    const list = JSON.parse(fixtureText("stations-20261204.json")) as { stationId: string }[];
    assert.equal(list.length, 20);
    assert.deepEqual(
      list.map((s) => Number(s.stationId)).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    assert.ok(FIX_DIR.endsWith("lwd-bayern"));
  });
});

describe("§20.24 HS token to whole millimetres (cm x 10 cut toward zero on the digits, then the sign)", () => {
  const table: [string, number][] = [
    ["31.5", 315],
    ["43", 430],
    ["0", 0],
    ["0.04", 0],
    ["0.4", 4],
    ["26.799999999999997", 267],
    ["41.29", 412],
    ["999.9", 9999],
    ["9999.9", 99999],
    ["-0.4", -4],
    ["-0.04", 0],
    ["-2.37", -23],
    ["-0", 0],
    ["-0.0", 0],
  ];
  for (const [tok, mm] of table)
    it(`${tok} -> ${String(mm)}`, () => {
      assert.equal(lwdBayernMm(tok), mm);
      assert.ok(!Object.is(lwdBayernMm(tok), -0), "never -0");
    });
  it("5 or more integer digits is an invalid reading (null), not a refusal", () => {
    assert.equal(lwdBayernMm("10000"), null);
    assert.equal(lwdBayernMm("-12345.6"), null);
  });
  for (const bad of [
    "2.68e1",
    "1E3",
    "NaN",
    "Infinity",
    "",
    "+3",
    ".5",
    "5.",
    "1,5",
    "0x10",
    " 4",
    "--1",
  ])
    it(`token ${JSON.stringify(bad)} throws`, () => {
      assert.throws(() => lwdBayernMm(bad), /^Error: depth reader: /);
    });
  it("through a body: an exponent HS refuses the whole body, a 5-digit HS drops that reading only", () => {
    const rows = MORNING();
    const withExp = rows.map((r, i) => (i === 3 ? { ...r, hs: "4.12e1" } : r));
    refuses(bodyOf(withExp), "2", AFTER_MORNING);
    const big = rows.map((r, i) => (i === 3 ? { ...r, hs: "12345.6" } : r));
    const p = read(bodyOf(big), "2", AFTER_MORNING);
    assert.equal(p.readings.length, rows.length - 1);
    assert.equal(p.stamps.length, rows.length);
  });
});

describe("§20.24 time: UTC+01:00 all year, one instant per TS string", () => {
  it("2026-12-04 08:00:00 is 07:00Z", () => {
    const p = read(bodyOf(MORNING()), "2", AFTER_MORNING);
    assert.ok(p.stamps.includes(utc(2026, 12, 4, 7)));
    assert.equal(tsOf(utc(2026, 12, 4, 7)), "2026-12-04 08:00:00");
  });
  // literal TS strings, so the expected instants do not come from the helper's own conversion
  const lit = (stamps: string[]): Row[] => stamps.map((ts) => ({ ts, hs: "10.0", id: "2" }));
  it("no daylight saving: 2026-07-15 12:00:00 is 11:00Z, never 10:00Z", () => {
    const p = read(
      bodyOf(lit(["2026-07-15 11:50:00", "2026-07-15 12:00:00"])),
      "2",
      utc(2026, 7, 15, 11, 30),
    );
    assert.deepEqual(p.stamps, [utc(2026, 7, 15, 10, 50), utc(2026, 7, 15, 11)]);
  });
  it("the spring change (2026-03-29 02:30:00, a time that does not exist in Europe/Berlin) is 01:30Z, accepted", () => {
    const p = read(
      bodyOf(lit(["2026-03-29 02:20:00", "2026-03-29 02:30:00", "2026-03-29 03:00:00"])),
      "2",
      utc(2026, 3, 29, 2, 20),
    );
    assert.deepEqual(p.stamps, [
      utc(2026, 3, 29, 1, 20),
      utc(2026, 3, 29, 1, 30),
      utc(2026, 3, 29, 2),
    ]);
  });
  it("the autumn change: 2026-10-25 02:30:00 is exactly one instant (01:30Z); a repeat of it refuses as a duplicate", () => {
    const rows = lit(["2026-10-25 02:20:00", "2026-10-25 02:30:00", "2026-10-25 03:00:00"]);
    const p = read(bodyOf(rows), "2", utc(2026, 10, 25, 2, 20));
    assert.deepEqual(p.stamps, [
      utc(2026, 10, 25, 1, 20),
      utc(2026, 10, 25, 1, 30),
      utc(2026, 10, 25, 2),
    ]);
    refuses(
      bodyOf(lit(["2026-10-25 02:20:00", "2026-10-25 02:30:00", "2026-10-25 02:30:00"])),
      "2",
      utc(2026, 10, 25, 2, 20),
    );
    // the second pass through 02:30 (CET) would be written again after 03:00 by a civil-time clock: unordered, refused
    refuses(
      bodyOf(lit(["2026-10-25 02:30:00", "2026-10-25 03:00:00", "2026-10-25 02:30:00"])),
      "2",
      utc(2026, 10, 25, 2, 20),
    );
  });
  it("a TS must be 'YYYY-MM-DD HH:MM:SS': 'T' separator, a zone label or an offset refuses", () => {
    const base = MORNING();
    for (const mut of [
      (t: string) => t.replace(" ", "T"),
      (t: string) => `${t}Z`,
      (t: string) => `${t} CET`,
      (t: string) => `${t}+01:00`,
      (t: string) => t.slice(0, 16),
      (t: string) => t.replace("2026-12-04", "04.12.2026"),
    ])
      refuses(
        bodyOf(base.map((r, i) => (i === 2 ? { ...r, ts: mut(r.ts) } : r))),
        "2",
        AFTER_MORNING,
      );
  });
  it("off the 10-minute grid, seconds other than 00, an impossible date or time refuse", () => {
    const base = MORNING();
    for (const ts of [
      "2026-12-04 06:15:00",
      "2026-12-04 06:10:30",
      "2026-12-04 06:11:00",
      "2026-02-30 06:10:00",
      "2026-13-04 06:10:00",
      "2026-12-04 24:00:00",
      "2026-12-04 06:60:00",
    ])
      refuses(bodyOf(base.map((r, i) => (i === 2 ? { ...r, ts } : r))), "2", AFTER_MORNING);
  });
  it("unordered and repeated TS refuse (the API sends ascending rows)", () => {
    const base = MORNING();
    refuses(bodyOf([...base].reverse()), "2", AFTER_MORNING);
    const swapped = [...base];
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    refuses(bodyOf(swapped), "2", AFTER_MORNING);
    refuses(bodyOf([base[0]!, base[1]!, base[1]!, base[2]!]), "2", AFTER_MORNING);
  });
});

describe("§20.24 the fail-closed guard: a newest TS later than the capture + 5 min refuses", () => {
  const rows = MORNING(); // newest 10:00 CET = 09:00Z
  it("accepted at the capture, and up to 5 min before the newest row", () => {
    read(bodyOf(rows), "2", utc(2026, 12, 4, 9, 0));
    read(bodyOf(rows), "2", utc(2026, 12, 4, 8, 55));
  });
  it("refused 5 min + 1 ms before the newest row, and when the clock reads an hour behind (CEST regime)", () => {
    refuses(bodyOf(rows), "2", utc(2026, 12, 4, 8, 55) - 1);
    refuses(bodyOf(rows), "2", utc(2026, 12, 4, 9) - HOUR);
    // a summer body written in CEST wall time: the newest TS (CEST) lies about 45 min after the capture
    const summerWall = series("2", utc(2026, 7, 15, 6), utc(2026, 7, 15, 9), () => "0"); // CEST clock 08:00..11:00 shown as TS below
    const cest = summerWall.map((r) => ({ ...r, ts: tsOf(instantOf(r.ts) + HOUR) })); // wall time = UTC+2
    refuses(bodyOf(cest), "2", utc(2026, 7, 15, 9, 13)); // fetched 13 min after the real newest row
  });
  it("is not applied when no capture time is given (the offline tool)", () => {
    read(bodyOf(rows), "2", null);
  });
  it("the lower bound: accepted at exactly 50 min of lag, refused 1 ms beyond (the body is stale, or not UTC+01:00)", () => {
    read(bodyOf(rows), "2", utc(2026, 12, 4, 9, 50));
    refuses(bodyOf(rows), "2", utc(2026, 12, 4, 9, 50) + 1);
    refuses(bodyOf(rows), "2", utc(2026, 12, 9));
  });
  it("the real sample (lag 19 min) read as if fetched at 20:19Z, 69 min later: refused; its TS shifted by -60 min (a UTC clock) is refused", () => {
    refuses(fixtureText("weatherWeb-2.json"), "2", utc(2026, 12, 4, 20, 19));
    const shifted = fixtureText("weatherWeb-2.json").replace(
      /"TS":"([^"]*)"/g,
      (_m, ts: string) => `"TS":"${tsOf(instantOf(ts) - HOUR + HOUR - 60 * MIN)}"`,
    );
    assert.notEqual(shifted, fixtureText("weatherWeb-2.json"));
    refuses(shifted, "2", REAL_FETCHED_AT); // newest 19:10 CET-shifted: 79 min before the capture
    read(fixtureText("weatherWeb-2.json"), "2", REAL_FETCHED_AT); // control
  });
});

describe("§20.24 shape: every refusal is the whole response", () => {
  const rows = MORNING();
  it("not an array / empty array / not objects / trailing text / invalid JSON", () => {
    for (const t of [
      "{}",
      "null",
      '"x"',
      "7",
      "[]",
      "[1,2]",
      "[null]",
      "[[]]",
      "",
      "[",
      `${bodyOf(rows)} x`,
    ])
      refuses(t, "2", AFTER_MORNING);
  });
  it("more than 500 rows, or a body over 256 KiB", () => {
    const many = series("2", utc(2026, 12, 1), utc(2026, 12, 4, 9), () => "10"); // 3.4 days = about 490 rows
    assert.ok(many.length <= 500, String(many.length));
    read(bodyOf(many), "2", AFTER_MORNING);
    const more = series("2", utc(2026, 11, 29), utc(2026, 12, 4, 9), () => "10");
    assert.ok(more.length > 500);
    refuses(bodyOf(more), "2", AFTER_MORNING);
    const pad = `"x":"${"a".repeat(262_144)}"`;
    refuses(`[${rowText(rows[0]!, `,${pad}`)}]`, "2", AFTER_MORNING);
  });
  it("another station's ID, an absent ID, a numeric ID, a null ID refuse", () => {
    refuses(bodyOf(rows.map((r, i) => (i === 4 ? { ...r, id: "8" } : r))), "2", AFTER_MORNING);
    refuses(bodyOf(rows.map((r) => ({ ...r, id: "8" }))), "2", AFTER_MORNING);
    const text = bodyOf(rows);
    refuses(text.replace('"ID":"2",', ""), "2", AFTER_MORNING);
    refuses(text.replaceAll('"ID":"2"', '"ID":2'), "2", AFTER_MORNING);
    refuses(text.replaceAll('"ID":"2"', '"ID":null'), "2", AFTER_MORNING);
    refuses(text.replace('"ID":"2"', '"ID":"02"'), "2", AFTER_MORNING);
  });
  it("TS absent, TS not a string, a duplicate key in a row refuse", () => {
    const text = bodyOf(rows);
    refuses(text.replace(/"TS":"[^"]*",/, ""), "2", AFTER_MORNING);
    refuses(text.replace(/"TS":"[^"]*"/, '"TS":20261204'), "2", AFTER_MORNING);
    refuses(text.replace('"STATID":"0"', '"STATID":"0","HS":1'), "2", AFTER_MORNING);
  });
  it("HS of another type refuses: string, boolean, array, object, NaN, quoted number", () => {
    for (const bad of [
      '"41.2"',
      "true",
      "false",
      "[41.2]",
      '{"v":1}',
      "NaN",
      "Infinity",
      "-",
      "41.2.3",
    ])
      refuses(bodyOf(rows.map((r, i) => (i === 5 ? { ...r, hs: bad } : r))), "2", AFTER_MORNING);
  });
  it("a body in which no row has an HS key refuses (a renamed field is drift, not 'no snow')", () => {
    refuses(bodyOf(rows.map((r) => ({ ...r, hs: undefined }))), "2", AFTER_MORNING);
  });
  it("a body of nothing but null HS reads: no readings, every time still counted (never 0)", () => {
    const p = read(bodyOf(rows.map((r) => ({ ...r, hs: "null" }))), "2", AFTER_MORNING);
    assert.deepEqual(p.readings, []);
    assert.equal(p.stamps.length, rows.length);
    assert.equal(p.through_ms, utc(2026, 12, 4, 9));
  });
  it("null HS and an absent HS key in single rows are times without a reading (never 0)", () => {
    const mixed = rows.map((r, i) =>
      i === 3 ? { ...r, hs: "null" } : i === 4 ? { ...r, hs: undefined } : r,
    );
    const p = read(bodyOf(mixed), "2", AFTER_MORNING);
    assert.equal(p.readings.length, rows.length - 2);
    assert.equal(p.stamps.length, rows.length);
    for (const r of p.readings) assert.ok(r.mm > 0);
    assert.ok(!p.readings.some((r) => r.at_ms === instantOf(rows[3]!.ts)));
    assert.ok(!p.readings.some((r) => r.at_ms === instantOf(rows[4]!.ts)));
  });
  it("other keys are ignored and key order is not significant", () => {
    const shuffled = rows.map(
      (r) => `{"TS":"${r.ts}","HS":${r.hs!},"ID":"2","ff":1.5,"dd":200,"nested":{"a":[1,2]}}`,
    );
    const p = read(`[${shuffled.join(",")}]`, "2", AFTER_MORNING);
    assert.equal(p.readings.length, rows.length);
  });
  it("negative HS gives a negative mm (the §20.3 rule then reads -50..0 as 0)", () => {
    const rows2 = rows.map((r, i) =>
      i === 3 ? { ...r, hs: "-0.4" } : i === 4 ? { ...r, hs: "-7.1" } : r,
    );
    const p = read(bodyOf(rows2), "2", AFTER_MORNING);
    assert.equal(p.readings[3]?.mm, -4);
    assert.equal(p.readings[4]?.mm, -71);
  });
  it("whitespace between tokens is fine; a BOM or a control character in a string is not", () => {
    const pretty = JSON.stringify(JSON.parse(bodyOf(rows)), null, 2);
    // JSON.stringify writes 41.0 as 41: values stay the same here because the synthetic tokens have a decimal digit
    assert.equal(read(pretty, "2", AFTER_MORNING).stamps.length, rows.length);
    refuses(`\uFEFF${bodyOf(rows)}`, "2", AFTER_MORNING);
    refuses(bodyOf(rows).replace('"STATID":"0"', '"STATID":"0\u0001"'), "2", AFTER_MORNING);
  });
});

describe("§20.24 binding to the station through the request URL", () => {
  const text = bodyOf(MORNING());
  it("the URL must be exactly the station's endpoint", () => {
    lwdBayernDepth(text, { stationId: "2", url: urlOf(2), fetchedAtMs: AFTER_MORNING });
    for (const url of [
      urlOf(8),
      `${urlOf(2)}/`,
      `${urlOf(2)}?x=1`,
      `${urlOf(2)}#a`,
      "ftp" + urlOf(2).slice(5),
      urlOf(2).replace(".de", ".de:443"),
      urlOf(2).replace("api-la-dok", "lawinenwarndienst"),
      urlOf(2).replace("weatherWeb", "weatherstations"),
      urlOf(2).toUpperCase(),
      "",
    ])
      assert.throws(
        () => lwdBayernDepth(text, { stationId: "2", url, fetchedAtMs: AFTER_MORNING }),
        /^Error: depth reader: /,
        url,
      );
  });
  it("the expected station id must be 1..999 without leading zeros", () => {
    for (const id of ["", "0", "01", "1000", "a", "2 ", "-1"])
      assert.throws(
        () => lwdBayernDepth(text, { stationId: id, url: null, fetchedAtMs: null }),
        /^Error: depth reader: /,
        id,
      );
    for (const id of ["1", "20", "999"])
      assert.doesNotThrow(
        () =>
          lwdBayernDepth(bodyOf(MORNING(id)), {
            stationId: id,
            url: urlOf(id),
            fetchedAtMs: AFTER_MORNING,
          }),
        id,
      );
  });
  it("a real body of station 8 read as station 2 refuses (rows carry ID 8)", () => {
    refuses(fixtureText("weatherWeb-8.json"), "2");
  });
  it("saved samples are real: the first rows carry the bytes the service sent", () => {
    const t = fixtureText("weatherWeb-2.json");
    assert.ok(
      t.startsWith(
        '[{"_id":"6b0f565c2436566ee734ee96","TS":"2026-12-02 00:10:00","ID":"2","HS":43.1,',
      ),
    );
    assert.equal(fixtureRows(2).length, 409);
  });
});
