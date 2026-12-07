// docs/oracle.md §11.2 `geosphere-klima@1` (klima-v2-1d CSV, `shneu_manu` cm, `-1` = no new snow, the 24 h
// sum observed at 06 UTC and labelled by its END date), §3.1 D21 (network geosphere → host
// dataset.api.hub.geosphere.at, field shneu_manu), §3.3, §3.6, §3.7, R1 review additions, O3–O6, O23.
// Synthetic CSVs in the recorded layout; the real recording is in geosphere-backtest.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RawResponse } from "../../../src/adapter.ts";
import { windowDays } from "../../../src/days.ts";
import * as gs from "../../../src/engines/geosphere-klima/v1.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  GS_HEADER,
  GS_HEADER_NOFLAG,
  GS_HEADERS,
  gsCsv,
  gsResponse,
  gsRow,
  obergurglEntry,
} from "../../helpers/readers-r2a.ts";
import { conformance, dayOf, fails, okDays } from "../../helpers/r2a-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const E = obergurglEntry();
const parseCsv = (
  csv: string | Uint8Array,
  entry = E,
  over: Partial<Omit<RawResponse, "body">> = {},
) => gs.parse(gsResponse(csv, over), entry);

conformance({
  label: "geosphere-klima@1",
  mod: gs,
  extract: { field: "shneu_manu" },
  extractJson: '{"field":"shneu_manu"}',
  badExtracts: [
    { field: "shneu_manu_flag" },
    { field: "SHNEU_MANU" },
    { field: "schnee" },
    { field: "shneu_manu", flag: "shneu_manu_flag" },
  ],
  network: "geosphere",
  unit: "cm",
  entry: obergurglEntry,
  wrongStation: () =>
    obergurglEntry({
      station: {
        ...obergurglEntry().station!,
        station_id: "15001",
        name: "GeoSphere Mayrhofen 15001",
      },
    }),
  response: (rows, over) => gsResponse(gsCsv(rows.map(([date, v]) => gsRow(date, v))), over),
  headers: GS_HEADERS,
  okContentTypes: ["text/csv", "text/csv; charset=utf-8", "TEXT/CSV", "text/csv;charset=UTF-8"],
  badContentTypes: [
    "application/json",
    "text/html",
    "text/plain",
    "application/geo+json",
    "text/csvx",
  ],
  freeDates: true,
  date0: "2025-12-01",
  zeroCells: ["-1", "-1.0"],
  missingCells: [["", "blank"]],
  badMarkers: [
    { zero: ["-1"], trace: [], missing: [""], not_final: [] },
    { zero: [], trace: [], missing: [""], not_final: [] },
    { zero: ["-1", "-1.0"], trace: [], missing: [], not_final: [] },
    { zero: ["-1", "-1.0"], trace: ["-1"], missing: [""], not_final: [] },
    { zero: ["-1.0", "-1"], trace: [], missing: [""], not_final: [] },
  ],
  badEncodings: ["latin1", "UTF-8", "utf-16"],
  badDays: [
    { tz: "UTC", ends_at: "06:00", label: "start" },
    { tz: "UTC", ends_at: "07:00", label: "end" },
    { tz: "Europe/Vienna", ends_at: "06:00", label: "end" },
    { tz: "Europe/Vienna", ends_at: "07:00", label: "end" },
  ],
  badEndpoints: [
    "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v1-1d?parameters=shneu_manu&station_ids=66&start=2026-11-01&end=2026-11-30&output_format=csv",
    "https://dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min?parameters=SCHNEE&station_ids=66",
    "https://hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu&station_ids=66",
  ],
  maxCase: { max: 1500, at: "150", over: "150.1" },
});

describe("geosphere-klima@1: constants and requests", () => {
  it("HEADERS and FLAG_CODES as recorded (the flag column is optional)", () => {
    assert.deepEqual([...gs.HEADERS], [GS_HEADER, GS_HEADER_NOFLAG]);
    assert.deepEqual([...gs.FLAG_CODES], ["0", "10", "11", "12", "20", "21", "22"]);
  });

  it("requests: one GET of klima-v2-1d for the station, start/end = the day labels", () => {
    const p = gs.engine.create({ field: "shneu_manu" });
    assert.deepEqual(p.requests(E, "2026-12-01", "2026-12-07"), [
      {
        url: "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag&station_ids=66&start=2026-12-01&end=2026-12-07&output_format=csv",
      },
    ]);
    const mayrhofen = obergurglEntry({
      station: { ...obergurglEntry().station!, station_id: "15001" },
    });
    assert.deepEqual(p.requests(mayrhofen, "2027-01-31", "2027-01-31"), [
      {
        url: "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag&station_ids=15001&start=2027-01-31&end=2027-01-31&output_format=csv",
      },
    ]);
    assert.deepEqual(
      p.requests(E, "2026-12-01", "2026-12-07"),
      p.requests(E, "2026-12-01", "2026-12-07"),
    );
  });

  it("requests throws on a bad date or from > to", () => {
    const p = gs.engine.create({ field: "shneu_manu" });
    for (const [a, b] of [
      ["2026-12-08", "2026-12-07"],
      ["2026-02-30", "2026-03-01"],
      ["2026-12-1", "2026-12-07"],
      ["", "2026-12-07"],
      ["2026-12-01", "2026-12-01T00:00"],
    ] as const)
      assert.throws(() => p.requests(E, a, b), Error, `${a}..${b}`);
  });
});

describe("geosphere-klima@1: values and markers", () => {
  it("-1 and -1.0 (kein Schnee) are 0; 0.0 is 0; blank is missing; the day label is the END date", () => {
    const csv = gsCsv([
      gsRow("2025-12-01", "-1.0"),
      gsRow("2025-12-02", "-1"),
      gsRow("2025-12-03", "0.0"),
      gsRow("2025-12-04", "13.0"),
      gsRow("2025-12-05", ""),
      gsRow("2025-12-06", "83.0"),
    ]);
    assert.deepEqual(okDays(parseCsv(csv)), [
      { day: "2025-12-01", mm: 0, final: true },
      { day: "2025-12-02", mm: 0, final: true },
      { day: "2025-12-03", mm: 0, final: true },
      { day: "2025-12-04", mm: 130, final: true },
      { day: "2025-12-05", missing: true, reason: "blank" },
      { day: "2025-12-06", mm: 830, final: true },
    ]);
  });

  for (const v of ["-1.00", "-1.5", "-0", "-10", "-2.0"])
    it(`${v} is not the zero marker → range`, () => {
      fails(parseCsv(gsCsv([gsRow("2025-12-01", v)])), "range", v);
    });

  for (const v of ["- 1", "−1", "-1 ", " -1", "-1,0", "--1"])
    it(`${JSON.stringify(v)} → format`, () => {
      fails(
        parseCsv(new Uint8Array(Buffer.from(gsCsv([gsRow("2025-12-01", v)]), "utf8"))),
        "format",
        v,
      );
    });

  it("every documented flag code (and a blank flag) is accepted and never changes the value", () => {
    for (const f of ["", "0", "10", "11", "12", "20", "21", "22"])
      assert.deepEqual(
        okDays(parseCsv(gsCsv([gsRow("2025-12-01", "5.0", f)]))),
        [{ day: "2025-12-01", mm: 50, final: true }],
        f,
      );
  });

  for (const f of ["1", "2", "9", "30", "020", "x", " 20", "20 ", "-1", "null"])
    it(`flag ${JSON.stringify(f)} → format`, () => {
      fails(parseCsv(gsCsv([gsRow("2025-12-01", "5.0", f)])), "format", f);
    });

  it("the substation cell is not read", () => {
    const rows = [
      "2025-12-01T00:00+00:00,66,1.0,20,17301",
      "2025-12-02T00:00+00:00,66,2.0,20,",
      "2025-12-03T00:00+00:00,66,3.0,20,999999",
    ];
    assert.deepEqual(
      okDays(parseCsv(gsCsv(rows))).map((x) => ("mm" in x ? x.mm : null)),
      [10, 20, 30],
    );
  });

  it("the header without the flag column (as served for parameters=shneu_manu) parses the same", () => {
    const rows = [
      "2026-11-20T00:00+00:00,66,13.0,17301",
      "2026-11-21T00:00+00:00,66,-1.0,17301",
      "2026-11-22T00:00+00:00,66,,17301",
    ];
    assert.deepEqual(okDays(parseCsv(gsCsv(rows, { header: GS_HEADER_NOFLAG }))), [
      { day: "2026-11-20", mm: 130, final: true },
      { day: "2026-11-21", mm: 0, final: true },
      { day: "2026-11-22", missing: true, reason: "blank" },
    ]);
  });

  it("a flag-layout row under the no-flag header (5 cells for 4 columns) → format", () => {
    fails(parseCsv(gsCsv([gsRow("2025-12-01", "1.0")], { header: GS_HEADER_NOFLAG })), "format");
  });

  it("END label (§11.2): row D is the 24 h ending 06 UTC D; windowDays maps it so", () => {
    const res = parseCsv(gsCsv([gsRow("2026-01-15", "7.0")]));
    assert.deepEqual(dayOf(res, "2026-01-15"), { day: "2026-01-15", mm: 70, final: true });
    const days = windowDays(
      E.day,
      BigInt(Date.parse("2026-01-14T06:00:00Z") / 1000),
      BigInt(Date.parse("2026-01-15T06:00:00Z") / 1000),
    );
    assert.ok(days !== null);
    assert.deepEqual(
      days.map((x) => x.date),
      ["2026-01-15"],
    );
  });
});

describe("geosphere-klima@1: header and layout drift fail closed (§3.6)", () => {
  const rows = [gsRow("2025-12-01", "5.0")];
  const variants: [string, string][] = [
    ["missing shneu_manu", "time,station,shneu_manu_flag,substation"],
    ["missing station", "time,shneu_manu,shneu_manu_flag,substation"],
    ["reordered", "station,time,shneu_manu,shneu_manu_flag,substation"],
    ["extra column", `${GS_HEADER},snow`],
    ["renamed", "time,station,shneu_auto,shneu_manu_flag,substation"],
    ["upper case", GS_HEADER.toUpperCase()],
    ["semicolons", GS_HEADER.replaceAll(",", ";")],
    ["trailing separator", `${GS_HEADER},`],
    ["trailing space", `${GS_HEADER} `],
    [
      "quoted",
      GS_HEADER.split(",")
        .map((c) => `"${c}"`)
        .join(","),
    ],
    ["no substation", "time,station,shneu_manu,shneu_manu_flag"],
  ];
  for (const [what, header] of variants)
    it(`${what} → schema`, () => {
      fails(parseCsv(gsCsv(rows, { header })), "schema", what);
    });

  it("no header (data first) → schema", () => {
    fails(parseCsv(`${gsRow("2025-12-01", "5.0")}\n`), "schema");
  });

  it("a JSON or GeoJSON reply (wrong output_format) served as text/csv → schema", () => {
    fails(parseCsv('{"type":"FeatureCollection","features":[]}\n'), "schema");
    fails(parseCsv('{"detail":"Invalid parameter shneu_manu"}\n'), "schema");
  });

  it("an HTML error page → schema", () => {
    fails(
      parseCsv("<html><body>502 Bad Gateway</body></html>\n", E, {
        headers: { "content-type": "text/html" },
      }),
      "schema",
    );
    fails(parseCsv("<!DOCTYPE html><html><title>Just a moment...</title></html>\n"), "schema");
  });
});

describe("geosphere-klima@1: encodings and line ends", () => {
  const BASIC = gsCsv([gsRow("2025-12-01", "1.0"), gsRow("2025-12-02", "-1.0")]);
  const WANT = [
    { day: "2025-12-01", mm: 10, final: true },
    { day: "2025-12-02", mm: 0, final: true },
  ];
  it("LF (as served) and CRLF give the same result", () => {
    assert.deepEqual(okDays(parseCsv(BASIC)), WANT);
    assert.deepEqual(
      okDays(
        parseCsv(gsCsv([gsRow("2025-12-01", "1.0"), gsRow("2025-12-02", "-1.0")], { eol: "\r\n" })),
      ),
      WANT,
    );
  });

  it("one leading UTF-8 BOM is dropped; two → schema", () => {
    const one = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(BASIC, "latin1")]);
    assert.deepEqual(okDays(parseCsv(new Uint8Array(one))), WANT);
    const two = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
      Buffer.from(BASIC, "latin1"),
    ]);
    fails(parseCsv(new Uint8Array(two)), "schema");
  });

  it("a UTF-16 file → schema", () => {
    fails(
      parseCsv(
        new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(BASIC, "utf16le")])),
      ),
      "schema",
    );
    fails(parseCsv(new Uint8Array(Buffer.from(BASIC, "utf16le"))), "schema");
  });

  it("invalid UTF-8 in an unread cell does not throw", () => {
    const body = Buffer.from(gsCsv(["2025-12-01T00:00+00:00,66,4.0,20,ÿþ"]), "latin1");
    assert.deepEqual(okDays(parseCsv(new Uint8Array(body))), [
      { day: "2025-12-01", mm: 40, final: true },
    ]);
  });

  it("no final line end (truncated) → format", () => {
    fails(parseCsv(BASIC.slice(0, -1)), "format");
    fails(parseCsv(BASIC.slice(0, -4)), "format");
    fails(parseCsv(`${GS_HEADER}\n2025-12-01T00:00+00`), "format");
  });

  it("a stray CR inside a line → format", () => {
    for (const line of [
      "2025-12-01T00:00+00:00,66,5.0\r,20,17301",
      "2025-12-01T00:00+00:00\r,66,5.0,20,17301",
      "2025-12-01T00:00+00:00,66,5.0,20,17301\r2025-12-02T00:00+00:00,66,1.0,20,17301",
    ])
      fails(parseCsv(gsCsv([line])), "format", JSON.stringify(line));
    fails(parseCsv(`${GS_HEADER}\n${gsRow("2025-12-01", "5.0")}\r\r\n`), "format", "CRCRLF");
  });

  it("zero data rows → empty; an empty line → format", () => {
    fails(parseCsv(`${GS_HEADER}\n`), "empty");
    fails(parseCsv(`${GS_HEADER}\r\n`), "empty");
    fails(parseCsv(gsCsv([gsRow("2025-12-01", "5.0"), "", gsRow("2025-12-02", "5.0")])), "format");
    fails(parseCsv(`${BASIC}\n`), "format");
  });
});

describe("geosphere-klima@1: rows", () => {
  it("a wrong station anywhere fails the whole response → schema", () => {
    fails(
      parseCsv(gsCsv([gsRow("2025-12-01", "5.0"), gsRow("2025-12-02", "5.0", "20", "15001")])),
      "schema",
    );
    fails(parseCsv(gsCsv([gsRow("2025-12-01", "5.0", "20", "066")])), "schema");
    fails(parseCsv(gsCsv([gsRow("2025-12-01", "5.0", "20", "")])), "schema");
  });

  it("a wrong number of cells → format", () => {
    fails(parseCsv(gsCsv(["2025-12-01T00:00+00:00,66,5.0,20"])), "format");
    fails(parseCsv(gsCsv(["2025-12-01T00:00+00:00,66,5.0,20,17301,x"])), "format");
    fails(parseCsv(gsCsv(["2025-12-01T00:00+00:00;66;5.0;20;17301"])), "format");
  });

  for (const t of [
    "2025-12-01T06:00+00:00",
    "2025-12-01T00:00Z",
    "2025-12-01T00:00:00+00:00",
    "2025-12-01T00:00+01:00",
    "2025-12-01",
    "01.12.2025",
    "2025-13-01T00:00+00:00",
    "2025-02-29T00:00+00:00",
    "2025-12-00T00:00+00:00",
    "2025-12-1T00:00+00:00",
    "",
  ])
    it(`time ${JSON.stringify(t)} → date`, () => {
      fails(parseCsv(gsCsv([`${t},66,5.0,20,17301`])), "date", t);
    });
});

describe("geosphere-klima@1: R2a review additions", () => {
  it("guard: a flag of 0 or blank (unchecked) is still final — the first published value counts (§4.1, D3)", () => {
    const csv = gsCsv([
      gsRow("2026-11-27", "19.0", "0"),
      gsRow("2026-11-28", "4.0", ""),
      gsRow("2026-11-29", "-1.0", "0"),
      gsRow("2026-11-30", "", "0"),
    ]);
    assert.deepEqual(okDays(parseCsv(csv)), [
      { day: "2026-11-27", mm: 190, final: true },
      { day: "2026-11-28", mm: 40, final: true },
      { day: "2026-11-29", mm: 0, final: true },
      { day: "2026-11-30", missing: true, reason: "blank" },
    ]);
  });
});
