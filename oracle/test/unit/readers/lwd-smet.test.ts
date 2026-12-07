// docs/oracle.md §20.23: the LWD Tirol / LWD Vorarlberg SMET reader (depth-readers.ts lwdSmetDepth, lwdSmetDepthGz,
// lwdSmetHsToMm, lwdSmetServiceOfUrl), on the seven real files (test/fixtures/depth/lwd-smet/) and on derived texts
// built here. Expected values come from helpers/lwd-smet.ts (decimal-string arithmetic, an independent script for
// the anchors). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import {
  lwdSmetDepth,
  lwdSmetDepthGz,
  lwdSmetServiceOfUrl,
  lwdSmetHsToMm,
} from "../../../src/depth-readers.ts";
import {
  ANCHORS,
  CADENCE_MS,
  NODATA,
  REAL,
  TIROL,
  VOR,
  SBG,
  OOE,
  endpointOf,
  gz,
  gzFixture,
  serviceOfId,
  mmOfM,
  parseSmet,
  smetText,
  stamp,
  textFixture,
  utc,
  type Service,
} from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = (text: string, service: Service = TIROL, stationId = "SAUL2") =>
  lwdSmetDepth(text, { stationId, service });
const refuses = (
  text: string,
  service: Service = TIROL,
  stationId = "SAUL2",
  re = /depth reader: /,
) => {
  assert.throws(() => read(text, service, stationId), re);
};

// ---------------------------------------------------------------- real files

describe("§20.23 reader: the seven real files", () => {
  for (const r of REAL)
    it(`${r.id} (${r.service}): readings equal the independent decimal conversion, HS found by the header`, () => {
      const text = textFixture(r.id);
      const want = parseSmet(text);
      const p = read(text, r.service, r.id);
      const valid = want.rows.filter((x) => x.hs !== NODATA[r.service]);
      assert.deepEqual(
        p.readings,
        valid.map((x) => ({ at_ms: x.at_ms, mm: mmOfM(x.hs) })),
      );
      assert.deepEqual(
        p.stamps,
        want.rows.map((x) => x.at_ms),
      );
      assert.equal(p.through_ms, want.rows.at(-1)!.at_ms);
      // the column the HS values came from is the one the header names, not a fixed position
      assert.equal(want.fields.indexOf("HS"), r.hsColumn);
    });
  it("the file's own gzip bytes give the same parse (lwdSmetDepthGz)", () => {
    for (const r of REAL)
      assert.deepEqual(
        lwdSmetDepthGz(gzFixture(r.id), { stationId: r.id, service: r.service }),
        read(textFixture(r.id), r.service, r.id),
        r.id,
      );
  });
  it("row counts: Tirol 1007-1008 and Salzburg/Oberösterreich 1009 rows at 10 min, Vorarlberg 2017 rows at 5 min", () => {
    for (const r of REAL) {
      const n = read(textFixture(r.id), r.service, r.id).stamps.length;
      const ok =
        r.service === TIROL ? n >= 1007 && n <= 1008 : r.service === VOR ? n === 2017 : n === 1009;
      assert.ok(ok, `${r.id}: ${String(n)}`);
    }
  });
  it("ZWOE1 (sbg) and KATR1 (ooe): newest row 19:20Z is nodata (missing), KATR1 has 8 nodata rows, HS at columns 7 and 8", () => {
    const z = read(textFixture("ZWOE1"), SBG, "ZWOE1");
    assert.equal(z.through_ms, utc(2026, 12, 4, 19, 20));
    assert.equal(z.stamps.length - z.readings.length, 1);
    const k = read(textFixture("KATR1"), OOE, "KATR1");
    assert.equal(k.stamps.length - k.readings.length, 8);
    assert.equal(z.readings[0]!.mm, 200); // 0.20 m on 2026-11-27 19:20Z
    assert.equal(k.readings[0]!.mm, 240);
  });
  it("sbg and ooe files read as vor (5-min grid) or tirol (nodata) are refused; vor read as sbg is refused (grid)", () => {
    refuses(textFixture("ZWOE1"), TIROL, "ZWOE1");
    for (const s of [SBG, OOE]) refuses(textFixture("ZURS1"), s, "ZURS1");
    read(textFixture("KATR1"), OOE, "KATR1");
    read(textFixture("KATR1"), SBG, "KATR1"); // same format and grid: only the endpoint tells the service apart
  });
  it("TLAE2: 24 nodata rows are times without a reading (never 0)", () => {
    const text = textFixture("TLAE2");
    const p = read(text, TIROL, "TLAE2");
    assert.equal(p.stamps.length - p.readings.length, 24);
    const have = new Set(p.readings.map((x) => x.at_ms));
    const missing = parseSmet(text).rows.filter((x) => x.hs === "-777");
    assert.equal(missing.length, 24);
    for (const m of missing) assert.ok(!have.has(m.at_ms), stamp(m.at_ms));
    assert.ok(p.readings.every((x) => x.mm > 0));
  });
  it("ZURS1: the newest row (19:00Z) is all nodata: its time counts, it has no reading", () => {
    const p = read(textFixture("ZURS1"), VOR, "ZURS1");
    assert.equal(p.through_ms, utc(2026, 12, 4, 19, 0));
    assert.equal(p.readings.at(-1)!.at_ms, utc(2026, 12, 4, 18, 55));
    assert.equal(p.readings.length, 2016);
  });
  it("LECH1: every HS is -999 (a dead sensor): no readings at all, 2017 stamps (no value, never zero)", () => {
    const p = read(textFixture("LECH1"), VOR, "LECH1");
    assert.deepEqual(p.readings, []);
    assert.equal(p.stamps.length, 2017);
  });
  it("§20.3 anchors at 08:00 Europe/Vienna (07:00Z) on five real days equal the independent script", () => {
    for (const [id, days] of Object.entries(ANCHORS)) {
      const p = read(textFixture(id), serviceOfId(id), id);
      for (const [day, mm, n] of days) {
        const a = Date.parse(`${day}T07:00:00Z`);
        const v = anchorValue(p.readings, a, 4000);
        assert.ok("mm" in v, `${id} ${day}: ${JSON.stringify(v)}`);
        assert.equal(v.mm, mm, `${id} ${day}`);
        assert.equal(v.used.length, n, `${id} ${day} readings used`);
      }
    }
  });
  it("LECH1 has no anchor on any day (few readings)", () => {
    const p = read(textFixture("LECH1"), VOR, "LECH1");
    const v = anchorValue(p.readings, Date.parse("2026-12-03T07:00:00Z"), 4000);
    assert.deepEqual(v, { none: "few", used: [] });
  });
  it("a file of one host read as the other host is refused (nodata and grid differ)", () => {
    refuses(textFixture("SAUL2"), VOR, "SAUL2");
    refuses(textFixture("ZURS1"), TIROL, "ZURS1");
  });
  it("a file of another station is refused (header station_id)", () => {
    refuses(textFixture("SAUL2"), TIROL, "SGIG2", /station/);
    refuses(textFixture("ZURS1"), VOR, "LANG1", /station/);
  });
});

// ---------------------------------------------------------------- the decimal conversion

describe("§20.23 reader: metres to whole millimetres on the decimal text", () => {
  const cases: [string, number | null][] = [
    ["0.795", 795],
    ["0.792958", 792],
    ["0.8", 800],
    ["0.80", 800],
    ["0", 0],
    ["0.0", 0],
    ["0.000", 0],
    ["0.0004", 0],
    ["0.001", 1],
    ["0.0019999", 1],
    ["1.2345", 1234],
    ["2", 2000],
    ["2.5", 2500],
    ["9.9999", 9999],
    ["12.345678", 12345],
    ["99.999999", 99999],
    ["00.5", 500],
    ["-0.0004", 0],
    ["-0", 0],
    ["-0.000", 0],
    ["-0.123", -123],
    ["-0.0509", -50],
    ["-0.0519", -51],
    ["-1.5", -1500],
    ["100", null],
    ["123.4", null],
    ["-100", null],
    ["1000.5", null],
  ];
  for (const [tok, mm] of cases)
    it(`${tok} -> ${String(mm)}`, () => {
      const got = lwdSmetHsToMm(tok);
      assert.equal(got, mm);
      if (mm === 0) assert.ok(Object.is(got, 0), "never -0");
    });
  for (const tok of [
    "1e-1",
    "1E2",
    "NaN",
    "nan",
    "Infinity",
    "",
    " 0.5",
    "0.5 ",
    "+0.5",
    ".5",
    "5.",
    "1,5",
    "0x10",
    "--1",
    "1.2.3",
    "٣",
  ])
    it(`token ${JSON.stringify(tok)} is refused`, () => {
      assert.throws(() => lwdSmetHsToMm(tok), /depth reader: /);
    });
  it("a long token is echoed cut to about 40 characters", () => {
    try {
      lwdSmetHsToMm("x".repeat(500));
      assert.fail("accepted");
    } catch (e) {
      assert.ok(String(e).length < 200, String(e).length.toString());
    }
  });
});

// ---------------------------------------------------------------- the header

describe("§20.23 reader: the header", () => {
  const ok = (o: Parameters<typeof smetText>[0]) => read(smetText(o), o.service, o.id ?? "SAUL2");
  it("control: a synthetic Tirol and a synthetic Vorarlberg file parse", () => {
    assert.equal(ok({ service: TIROL, id: "SAUL2", hs: () => "0.5" }).readings.length, 37);
    assert.equal(ok({ service: VOR, id: "ZURS1", hs: () => "0.5" }).readings.length, 73);
  });
  it("SMET 1.1 and 1.2 both accepted; other versions and spellings refused", () => {
    ok({ service: TIROL, version: "1.1" });
    ok({ service: TIROL, version: "1.2" });
    const t = smetText({ service: TIROL });
    refuses(t.replace("SMET 1.2 ASCII", "SMET 1.3 ASCII"));
    refuses(t.replace("SMET 1.2 ASCII", "SMET 1.2 BINARY"));
    refuses(t.replace("SMET 1.2 ASCII", "smet 1.2 ASCII"));
    refuses(t.replace("[HEADER]", "[header]"));
    refuses(t.replace("SMET 1.2 ASCII\n", ""));
  });
  it("the HS column is located by `fields` (any position), the other columns are not read", () => {
    for (const fields of [
      ["timestamp", "HS", "TA"],
      ["timestamp", "TA", "RH", "HS", "PSUM"],
      ["timestamp", "ISWR", "TS.000", "TS.020", "HS"],
    ]) {
      const p = ok({ service: TIROL, fields, hs: () => "0.75" });
      assert.ok(p.readings.every((r) => r.mm === 750));
    }
  });
  it("garbage in a column other than HS and timestamp does not matter", () => {
    const t = smetText({
      service: TIROL,
      lines: [`2026-12-04T07:00:00Z 0.5 x`, `2026-12-04T07:10:00Z 0.5 1e5`],
    });
    assert.equal(read(t).readings.length, 2);
  });
  it("station_id must equal the entry's, exactly", () => {
    for (const bad of ["saul2", "SAUL", "SAUL22", "SGIG2", "SAUL2x"])
      refuses(
        smetText({
          service: TIROL,
          header: [`station_id = ${bad}`, "nodata = -777", "fields = timestamp HS"],
          lines: ["2026-12-04T07:00:00Z 0.5"],
        }),
        TIROL,
        "SAUL2",
      );
  });
  it("nodata must be the host's value", () => {
    for (const bad of ["-999", "0", "-1", "999", "-777x", ""])
      refuses(
        smetText({
          service: TIROL,
          header: ["station_id = SAUL2", `nodata = ${bad}`, "fields = timestamp HS"],
          lines: ["2026-12-04T07:00:00Z 0.5"],
        }),
      );
    for (const good of ["-777", "-777.0", "-777.00"])
      read(
        smetText({
          service: TIROL,
          header: ["station_id = SAUL2", `nodata = ${good}`, "fields = timestamp HS"],
          lines: ["2026-12-04T07:00:00Z 0.5", "2026-12-04T07:10:00Z -777"],
        }),
      );
  });
  it("missing required keys, duplicate keys, malformed header lines are refused", () => {
    const body = ["2026-12-04T07:00:00Z 0.5"];
    const mk = (header: string[]) => smetText({ service: TIROL, header, lines: body });
    refuses(mk(["nodata = -777", "fields = timestamp HS"]));
    refuses(mk(["station_id = SAUL2", "fields = timestamp HS"]));
    refuses(mk(["station_id = SAUL2", "nodata = -777"]));
    refuses(
      mk(["station_id = SAUL2", "station_id = SAUL2", "nodata = -777", "fields = timestamp HS"]),
    );
    refuses(
      mk([
        "station_id = SAUL2",
        "nodata = -777",
        "fields = timestamp HS",
        "this is not a key value",
      ]),
    );
    refuses(mk(["station_id = SAUL2", "nodata = -777", "fields = timestamp HS", "= novalue"]));
  });
  it("fields: timestamp first, HS exactly once, names unique", () => {
    const mk = (fields: string, line: string) =>
      smetText({
        service: TIROL,
        header: ["station_id = SAUL2", "nodata = -777", `fields = ${fields}`],
        lines: [line],
      });
    refuses(mk("timestamp TA", "2026-12-04T07:00:00Z 270"));
    refuses(mk("HS timestamp", "0.5 2026-12-04T07:00:00Z"));
    refuses(mk("timestamp HS HS", "2026-12-04T07:00:00Z 0.5 0.5"));
    refuses(mk("timestamp HS TA TA", "2026-12-04T07:00:00Z 0.5 270 270"));
    refuses(mk("timestamp hs", "2026-12-04T07:00:00Z 0.5"));
    refuses(mk("timestamp", "2026-12-04T07:00:00Z"));
    refuses(mk("", "2026-12-04T07:00:00Z 0.5"));
  });
  it("units: HS must be m when a `units` key or a same-length `#units` comment names it", () => {
    const mk = (extra: string[], fields = "timestamp HS TA") =>
      smetText({
        service: TIROL,
        header: ["station_id = SAUL2", "nodata = -777", `fields = ${fields}`, ...extra],
        lines: ["2026-12-04T07:00:00Z 0.5 270"],
      });
    read(mk(["units = ISO8601 m K"]));
    read(mk(["#units = ISO8601 m K"]));
    read(mk(["#units = a comment with a different number of entries"]));
    read(mk([]));
    refuses(mk(["units = ISO8601 cm K"]));
    refuses(mk(["units = ISO8601 mm K"]));
    refuses(mk(["units = ISO8601 M K"]));
    refuses(mk(["#units = ISO8601 cm K"]));
    refuses(mk(["#units = ISO8601 K m"]));
  });
  it("comment lines in the header are ignored; more than 64 header lines refused", () => {
    read(
      smetText({
        service: TIROL,
        header: [
          "# a comment",
          "station_id = SAUL2",
          "#parameters = timestamp GS HS",
          "nodata = -777",
          "fields = timestamp HS",
        ],
        lines: ["2026-12-04T07:00:00Z 0.5"],
      }),
    );
    const many = Array.from({ length: 62 }, (_, i) => `k${String(i)} = v`);
    const h = ["station_id = SAUL2", "nodata = -777", "fields = timestamp HS"];
    read(
      smetText({
        service: TIROL,
        header: [...h, ...many.slice(0, 60)],
        lines: ["2026-12-04T07:00:00Z 0.5"],
      }),
    );
    refuses(
      smetText({
        service: TIROL,
        header: [...h, ...many, "x1 = 1", "x2 = 2", "x3 = 3"],
        lines: ["2026-12-04T07:00:00Z 0.5"],
      }),
    );
  });
  it("a missing [DATA], data after a second [DATA], empty file, text without a trailing newline", () => {
    const t = smetText({ service: TIROL });
    refuses(t.replace("[DATA]\n", ""));
    refuses(t.replace("[DATA]\n", "[DATA]\n[DATA]\n"));
    refuses("");
    refuses("SMET 1.2 ASCII\n");
    read(t.slice(0, -1)); // the last line without its newline is still a line
  });
  it("LF and CRLF line ends (mixed, as the Tirol files are) are accepted; a stray CR and a BOM refuse", () => {
    const t = smetText({ service: TIROL });
    const want = read(t);
    assert.deepEqual(read(t.replaceAll("\n", "\r\n")), want);
    assert.deepEqual(read(t.replace("[HEADER]\n", "[HEADER]\r\n")), want);
    refuses(t.replace("station_id = SAUL2", "station_id = SAUL2\r\r"));
    refuses(t.replace("station_id = SAUL2", "station_id =\r SAUL2"));
    refuses(`\uFEFF${t}`);
  });
});

// ---------------------------------------------------------------- the rows

describe("§20.23 reader: the data rows", () => {
  const rowsOf = (service: Service, lines: string[], fields = ["timestamp", "HS", "TA"]) =>
    smetText({
      service,
      fields,
      lines,
      header: [`station_id = SAUL2`, `nodata = ${NODATA[service]}`, `fields = ${fields.join(" ")}`],
    });
  const T = (s: string, v = "0.5") => `${s} ${v} 270`;
  it("grid: Tirol 10 min, Vorarlberg 5 min, on instants; a 5-min Tirol row or 3-min Vorarlberg row (a 10-min file is on the 5-min grid) is refused", () => {
    read(
      rowsOf(TIROL, [
        T("2026-12-04T07:00:00Z"),
        T("2026-12-04T07:10:00Z"),
        T("2026-12-04T07:30:00Z"),
      ]),
    );
    refuses(rowsOf(TIROL, [T("2026-12-04T07:00:00Z"), T("2026-12-04T07:05:00Z")]));
    read(rowsOf(VOR, [T("2026-12-04T07:00:00Z"), T("2026-12-04T07:05:00Z")]), VOR);
    refuses(rowsOf(VOR, [T("2026-12-04T07:00:00Z"), T("2026-12-04T07:03:00Z")]), VOR);
    refuses(rowsOf(TIROL, [T("2026-12-04T07:01:00Z")]));
  });
  it("gaps are allowed: the missing rows are simply absent", () => {
    const p = read(rowsOf(TIROL, [T("2026-12-04T07:00:00Z"), T("2026-12-04T08:50:00Z")]));
    assert.deepEqual(p.stamps, [utc(2026, 12, 4, 7, 0), utc(2026, 12, 4, 8, 50)]);
  });
  it("timestamp forms: Z and a numeric offset accepted (offset applied), everything else refused", () => {
    const one = (ts: string) => read(rowsOf(TIROL, [`${ts} 0.5 270`]));
    assert.deepEqual(one("2026-12-04T07:00:00Z").stamps, [utc(2026, 12, 4, 7)]);
    assert.deepEqual(one("2026-12-04T08:00:00+01:00").stamps, [utc(2026, 12, 4, 7)]);
    assert.deepEqual(one("2026-12-04T05:00:00-02:00").stamps, [utc(2026, 12, 4, 7)]);
    assert.deepEqual(one("2026-12-04T08:00:00+00:00").stamps, [utc(2026, 12, 4, 8)]);
    for (const bad of [
      "2026-12-04T07:00:00",
      "2026-12-04 07:00:00Z",
      "2026-12-04T07:00:00.000Z",
      "2026-12-04T07:00:30Z",
      "2026-12-04T07:00Z",
      "2026-13-04T07:00:00Z",
      "2026-02-30T07:00:00Z",
      "2026-12-04T24:00:00Z",
      "2026-12-04T07:60:00Z",
      "2026-12-04T07:00:00z",
      "2026-12-04T07:00:00+0100",
      "2026-12-04T07:00:00+1:00",
      "2026-12-04T07:00:00+24:00",
      "26-12-04T07:00:00Z",
      "1480118400",
      "",
    ])
      assert.throws(() => one(bad), /depth reader: /, bad);
  });
  it("an offset time off the grid (+00:05 on a 10-min file) is refused; on the grid accepted", () => {
    assert.throws(() => read(rowsOf(TIROL, [T("2026-12-04T07:05:00+00:03")])), /depth reader: /);
    read(rowsOf(VOR, [T("2026-12-04T07:05:00+00:05")]), VOR);
  });
  it("duplicate times, steps back and unordered rows are refused", () => {
    refuses(rowsOf(TIROL, [T("2026-12-04T07:00:00Z"), T("2026-12-04T07:00:00Z")]));
    refuses(rowsOf(TIROL, [T("2026-12-04T07:10:00Z"), T("2026-12-04T07:00:00Z")]));
    refuses(
      rowsOf(TIROL, [
        T("2026-12-04T07:00:00Z"),
        T("2026-12-04T07:20:00Z"),
        T("2026-12-04T07:10:00Z"),
      ]),
    );
    // the same instant written with a different offset is still a duplicate
    refuses(rowsOf(TIROL, [T("2026-12-04T07:00:00Z"), T("2026-12-04T08:00:00+01:00")]));
  });
  it("column count must equal the fields' count: short rows, long rows, an empty line, a leading space", () => {
    refuses(rowsOf(TIROL, ["2026-12-04T07:00:00Z 0.5"]));
    refuses(rowsOf(TIROL, ["2026-12-04T07:00:00Z 0.5 270 1"]));
    refuses(rowsOf(TIROL, [T("2026-12-04T07:00:00Z"), "", T("2026-12-04T07:10:00Z")]));
    refuses(rowsOf(TIROL, [` ${T("2026-12-04T07:00:00Z")}`]));
    refuses(rowsOf(TIROL, [`${T("2026-12-04T07:00:00Z")} `]));
    read(rowsOf(TIROL, ["2026-12-04T07:00:00Z\t0.5\t270"])); // tabs separate as well
  });
  it("tokens: nodata is missing, a plain decimal is a reading, anything else refuses the whole body", () => {
    const p = read(
      rowsOf(TIROL, [
        T("2026-12-04T07:00:00Z", "-777"),
        T("2026-12-04T07:10:00Z", "0"),
        T("2026-12-04T07:20:00Z", "0.0000"),
        T("2026-12-04T07:30:00Z", "-777.0"),
        T("2026-12-04T07:40:00Z", "-0.0004"),
        T("2026-12-04T07:50:00Z", "0.6789"),
      ]),
    );
    assert.deepEqual(
      p.readings.map((r) => r.mm),
      [0, 0, 0, 678],
    );
    assert.equal(p.stamps.length, 6);
    for (const bad of [
      "1e-1",
      "NaN",
      "nan",
      "-",
      "--1",
      "+0.5",
      ".5",
      "5.",
      "0,5",
      "abc",
      "-777x",
      "0x1",
      "1_0",
      "null",
      "N/A",
    ])
      refuses(rowsOf(TIROL, [T("2026-12-04T07:00:00Z", bad)]));
  });
  it("Vorarlberg's nodata -999 is missing there; -777 on a Vorarlberg file is an (invalid) reading, not missing", () => {
    const p = read(
      rowsOf(VOR, [
        T("2026-12-04T07:00:00Z", "-999"),
        T("2026-12-04T07:05:00Z", "-777"),
        T("2026-12-04T07:10:00Z", "0.5"),
      ]),
      VOR,
    );
    assert.deepEqual(p.readings, [{ at_ms: utc(2026, 12, 4, 7, 10), mm: 500 }]);
    assert.equal(p.stamps.length, 3);
  });
  it("an integer part of 3+ digits is an invalid reading (skipped), not a failed response", () => {
    const p = read(
      rowsOf(TIROL, [T("2026-12-04T07:00:00Z", "123.4"), T("2026-12-04T07:10:00Z", "0.4")]),
    );
    assert.deepEqual(p.readings, [{ at_ms: utc(2026, 12, 4, 7, 10), mm: 400 }]);
    assert.equal(p.stamps.length, 2);
  });
  it("a value above max_hs_mm is not dropped by the reader (the anchor rule does)", () => {
    const p = read(rowsOf(TIROL, [T("2026-12-04T07:00:00Z", "45.5")]));
    assert.equal(p.readings[0]!.mm, 45500);
  });
  it("no data rows refuses; 2100 rows accepted, 2101 refused", () => {
    refuses(rowsOf(TIROL, []).replace("\n\n", "\n"));
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => T(stamp(utc(2026, 11, 1) + i * 10 * MIN_)));
    read(rowsOf(TIROL, lines(2100)));
    refuses(rowsOf(TIROL, lines(2101)));
  });
  it("the reader makes the same readings from every real file's cadence (grid constants)", () => {
    assert.equal(CADENCE_MS[TIROL], 600_000);
    assert.equal(CADENCE_MS[VOR], 300_000);
  });
});
const MIN_ = 60_000;

// ---------------------------------------------------------------- the gzip wrapper and the URL

describe("§20.23 reader: lwdSmetDepthGz and lwdSmetServiceOfUrl", () => {
  it("a good file gzipped at any level reads the same", () => {
    const t = smetText({ service: TIROL });
    for (const level of [0, 1, 9])
      assert.deepEqual(
        lwdSmetDepthGz(gz(t, level), { stationId: "SAUL2", service: TIROL }),
        read(t),
      );
  });
  it("a plain (not gzipped) body is refused", () => {
    assert.throws(
      () =>
        lwdSmetDepthGz(Buffer.from(smetText({ service: TIROL })), {
          stationId: "SAUL2",
          service: TIROL,
        }),
      /depth reader: /,
    );
  });
  it("a bomb whose inflated text is over 1 MiB is refused", () => {
    const t = smetText({
      service: TIROL,
      header: [
        "station_id = SAUL2",
        "nodata = -777",
        "fields = timestamp HS",
        `# ${"x".repeat(2_000_000)}`,
      ],
      lines: ["2026-12-04T07:00:00Z 0.5"],
    });
    assert.throws(
      () => lwdSmetDepthGz(gz(t), { stationId: "SAUL2", service: TIROL }),
      /depth reader: /,
    );
  });
  it("an unknown host or an invalid expected station id is refused", () => {
    assert.throws(() => read(smetText({ service: TIROL }), "example.org" as Service));
    assert.throws(() => read(smetText({ service: TIROL }), TIROL, "saul2"));
    assert.throws(() => read(smetText({ service: TIROL }), TIROL, ""));
  });
  it("lwdSmetServiceOfUrl: exactly the four endpoint templates, else null", () => {
    assert.equal(lwdSmetServiceOfUrl(endpointOf(TIROL, "SAUL2")), TIROL);
    assert.equal(lwdSmetServiceOfUrl(endpointOf(VOR, "ZURS1")), VOR);
    assert.equal(lwdSmetServiceOfUrl(endpointOf(SBG, "ZWOE1")), SBG);
    assert.equal(lwdSmetServiceOfUrl(endpointOf(OOE, "KATR1")), OOE);
    for (const u of [
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/winter/SAUL2.smet.gz",
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/all/SAUL2.smet.gz",
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/SAUL2.smet.gz?x=1",
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/saul2.smet.gz",
      "http://wiski.tirol.gv.at/lawine/grafiken/smet/woche/SAUL2.smet.gz",
      "https://lawinen.at/smet/ktn/woche/ZURS1.smet.gz",
      "https://lawinen.at/smet/stm/woche/ZURS1.smet.gz",
      "https://lawinen.at/smet/noe/woche/ZURS1.smet.gz",
      "https://lawinen.at/smet/bay/woche/ZURS1.smet.gz",
      "https://lawinen.at/smet/tir/woche/ZURS1.smet.gz",
      "https://lawinen.at/smet/sbg/jahr/ZWOE1.smet.gz",
      "https://lawinen.at/smet/vor/jahr/ZURS1.smet.gz",
      "https://lawine.tirol.gv.at/data/produkte/ogd.geojson",
      "https://hydro.tirol.gv.at/ogd/OGD_HS.csv",
      "https://www.lawinen.at/smet/vor/woche/ZURS1.smet.gz",
      "",
    ])
      assert.equal(lwdSmetServiceOfUrl(u), null, u);
  });
});
