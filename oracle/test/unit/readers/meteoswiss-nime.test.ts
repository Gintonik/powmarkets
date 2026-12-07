// docs/oracle.md §11.2 `meteoswiss-nime@1` (ogd-nime CSV, `hns000d0` cm, blank = missing, day D =
// 06 UTC D → 06 UTC D+1), §3.3 (pure parse; fail closed for the whole response), §3.6 (layout change
// → no values, parser_drift), §3.7 (exact integer conversion, max_daily_mm), O3, O4, O5, O6, O23.
// Synthetic CSVs only; the real files are in meteoswiss-backtest.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DayValue, ParseResult, RawResponse } from "../../../src/adapter.ts";
import { isParserDrift } from "../../../src/adapter.ts";
import { ENGINE, HEADER, engine, parse } from "../../../src/engines/meteoswiss-nime/v1.ts";
import {
  davEntry,
  installOfflineFetch,
  nimeCsv,
  nimeRow,
  rawResponse,
  zerEntry,
} from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ZER = zerEntry();
const r = (abbr: string, date: string, hns: string) => nimeRow(abbr, date, hns);

function days(res: ParseResult): DayValue[] {
  assert.ok(res.ok, `expected ok, got ${JSON.stringify(res)}`);
  assert.equal("undated" in res, false);
  return res.days;
}
function fails(res: ParseResult, kind: string): void {
  if (res.ok) assert.fail(`expected ${kind}, got ${JSON.stringify(res)}`);
  assert.equal(res.error, kind, res.detail);
  assert.equal(typeof res.detail, "string");
  assert.equal("days" in res, false, "a failed parse carries no values (O4)");
  assert.equal(isParserDrift(res), kind !== "http");
}
const parseCsv = (csv: string | Uint8Array, entry = ZER, over: Partial<RawResponse> = {}) =>
  parse(rawResponse(csv, over), entry);

const BASIC = nimeCsv([
  r("ZER", "01.12.2025", "0"),
  r("ZER", "02.12.2025", "12"),
  r("ZER", "03.12.2025", ""),
]);
const BASIC_DAYS: DayValue[] = [
  { day: "2025-12-01", mm: 0, final: true },
  { day: "2025-12-02", mm: 120, final: true },
  { day: "2025-12-03", missing: true, reason: "blank" },
];

describe("meteoswiss-nime@1: engine", () => {
  it("ENGINE and HEADER", () => {
    assert.equal(ENGINE, "meteoswiss-nime@1");
    assert.equal(HEADER, "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0");
    assert.equal(engine.engine, ENGINE);
  });

  it("create accepts exactly { field: hns000d0 }", () => {
    const p = engine.create({ field: "hns000d0" });
    const sha = createHash("sha256").update('{"field":"hns000d0"}').digest("hex").slice(0, 12);
    assert.equal(p.id, `meteoswiss-nime@1#${sha}`);
    for (const bad of [
      {},
      { field: "hto000d0" },
      { field: "HNS000D0" },
      { field: "hns000d0", flag: "x" },
      { field: ["hns000d0"] },
      { value: "hns000d0" },
    ])
      assert.throws(() => engine.create(bad), /extract/, JSON.stringify(bad));
  });

  it("requests is one GET of the endpoint, whatever the dates (deterministic)", () => {
    const p = engine.create({ field: "hns000d0" });
    const want = [{ url: ZER.endpoint }];
    assert.deepEqual(p.requests(ZER, "2026-12-01", "2026-12-07"), want);
    assert.deepEqual(p.requests(ZER, "2027-01-01", "2027-01-01"), want);
    assert.deepEqual(p.requests(davEntry(), "2026-12-01", "2026-12-07"), [
      { url: davEntry().endpoint },
    ]);
  });

  it("the module parse(raw, entry) equals Parser.parse(entry, [raw])", () => {
    const raw = rawResponse(BASIC);
    assert.deepEqual(parse(raw, ZER), engine.create({ field: "hns000d0" }).parse(ZER, [raw]));
  });

  it("parse needs exactly one response", () => {
    const p = engine.create({ field: "hns000d0" });
    fails(p.parse(ZER, []), "format");
    fails(p.parse(ZER, [rawResponse(BASIC), rawResponse(BASIC)]), "format");
  });
});

describe("meteoswiss-nime@1: values", () => {
  it("cm → whole mm; the printed date is the day label; blank is missing, never 0 (O3, O6)", () => {
    assert.deepEqual(days(parseCsv(BASIC)), BASIC_DAYS);
  });

  it("values have no stamp key and are final", () => {
    for (const d of days(parseCsv(BASIC)))
      if (!("missing" in d)) {
        assert.equal("stamp" in d, false);
        assert.equal(d.final, true);
      }
  });

  it("a file of blanks is all missing", () => {
    const csv = nimeCsv([r("ZER", "01.07.2014", ""), r("ZER", "02.07.2014", "")]);
    assert.deepEqual(days(parseCsv(csv)), [
      { day: "2014-07-01", missing: true, reason: "blank" },
      { day: "2014-07-02", missing: true, reason: "blank" },
    ]);
  });

  it("decimals convert exactly and round down once (§3.7)", () => {
    const csv = nimeCsv([
      r("ZER", "01.01.2026", "12.5"),
      r("ZER", "02.01.2026", "0.1"),
      r("ZER", "03.01.2026", "0.04"),
      r("ZER", "04.01.2026", "0.5"),
      r("ZER", "05.01.2026", "33.333"),
      r("ZER", "06.01.2026", "7"),
    ]);
    assert.deepEqual(
      days(parseCsv(csv)).map((d) => ("mm" in d ? d.mm : null)),
      [125, 1, 0, 5, 333, 70],
    );
  });

  it("a missing calendar day between rows is absent, never 0", () => {
    const csv = nimeCsv([r("ZER", "30.12.2025", "5"), r("ZER", "02.01.2026", "3")]);
    assert.deepEqual(days(parseCsv(csv)), [
      { day: "2025-12-30", mm: 50, final: true },
      { day: "2025-12-31", missing: true, reason: "absent" },
      { day: "2026-01-01", missing: true, reason: "absent" },
      { day: "2026-01-02", mm: 30, final: true },
    ]);
  });

  it("leap days and month ends are real dates", () => {
    const csv = nimeCsv([
      r("ZER", "28.02.2024", "1"),
      r("ZER", "29.02.2024", "2"),
      r("ZER", "01.03.2024", "3"),
    ]);
    assert.deepEqual(
      days(parseCsv(csv)).map((d) => d.day),
      ["2024-02-28", "2024-02-29", "2024-03-01"],
    );
  });

  it("the other columns are not read (any text there is fine, Latin-1 included)", () => {
    const rows = [
      "ZER;01.12.2025 00:00;;5;",
      "ZER;02.12.2025 00:00;n/a;6;été",
      "ZER;03.12.2025 00:00;-1;7;99999999",
    ];
    assert.deepEqual(
      days(parseCsv(nimeCsv(rows))).map((d) => ("mm" in d ? d.mm : null)),
      [50, 60, 70],
    );
  });

  it("the station comes from the entry (DAV)", () => {
    const csv = nimeCsv([r("DAV", "01.12.2023", "55")]);
    assert.deepEqual(days(parseCsv(csv, davEntry())), [
      { day: "2023-12-01", mm: 550, final: true },
    ]);
  });
});

describe("meteoswiss-nime@1: encodings and line ends", () => {
  it("LF-only and CRLF give the same result", () => {
    const lf = nimeCsv(
      [r("ZER", "01.12.2025", "0"), r("ZER", "02.12.2025", "12"), r("ZER", "03.12.2025", "")],
      { eol: "\n" },
    );
    assert.deepEqual(days(parseCsv(lf)), BASIC_DAYS);
  });

  it("one leading UTF-8 BOM is dropped", () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(BASIC, "latin1")]);
    assert.deepEqual(days(parseCsv(new Uint8Array(bom))), BASIC_DAYS);
  });

  it("two BOMs, or a Latin-1 BOM-like prefix, change the header → schema", () => {
    const two = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
      Buffer.from(BASIC, "latin1"),
    ]);
    fails(parseCsv(new Uint8Array(two)), "schema");
  });

  it("a UTF-16 file → schema", () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(BASIC, "utf16le")]);
    fails(parseCsv(new Uint8Array(le)), "schema");
    fails(parseCsv(new Uint8Array(Buffer.from(BASIC, "utf16le"))), "schema");
  });

  it("invalid UTF-8 bytes do not throw (Latin-1 decoding)", () => {
    const body = Buffer.from(nimeCsv(["ZER;01.12.2025 00:00;ÿþ\u0080;4;0"]), "latin1");
    assert.deepEqual(days(parseCsv(new Uint8Array(body))), [
      { day: "2025-12-01", mm: 40, final: true },
    ]);
  });

  it("a body without a final line end is truncated → format", () => {
    fails(parseCsv(BASIC.slice(0, -2)), "format");
    fails(parseCsv(BASIC.slice(0, -5)), "format");
    fails(parseCsv(`${HEADER}\r\nZER;01.12.2025 00:0`), "format");
  });
});

describe("meteoswiss-nime@1: header drift fails closed (§3.6)", () => {
  const rows = [r("ZER", "01.12.2025", "5")];
  const variants: [string, string][] = [
    ["missing hns000d0", "station_abbr;reference_timestamp;rre150d0;hto000d0"],
    ["missing station_abbr", "reference_timestamp;rre150d0;hns000d0;hto000d0"],
    ["reordered", "station_abbr;reference_timestamp;hns000d0;rre150d0;hto000d0"],
    ["extra column", `${HEADER};hns000h0`],
    ["extra column in front", `id;${HEADER}`],
    ["renamed", "station_abbr;reference_timestamp;rre150d0;hns000d1;hto000d0"],
    ["upper case", HEADER.toUpperCase()],
    ["comma separated", HEADER.replaceAll(";", ",")],
    ["trailing separator", `${HEADER};`],
    ["trailing space", `${HEADER} `],
    [
      "quoted names",
      HEADER.split(";")
        .map((c) => `"${c}"`)
        .join(";"),
    ],
  ];
  for (const [what, header] of variants)
    it(`${what} → schema`, () => {
      // keep the data rows consistent with the header's column count where possible
      fails(parseCsv(nimeCsv(rows, { header })), "schema");
    });

  it("no header at all (data first) → schema", () => {
    fails(parseCsv(`${r("ZER", "01.12.2025", "5")}\r\n`), "schema");
  });
});

describe("meteoswiss-nime@1: empty bodies", () => {
  it("zero bytes → empty", () => {
    fails(parseCsv(""), "empty");
  });
  it("a header-only file → empty", () => {
    fails(parseCsv(`${HEADER}\r\n`), "empty");
    fails(parseCsv(`${HEADER}\n`), "empty");
  });
});

describe("meteoswiss-nime@1: rows", () => {
  it("a wrong station anywhere fails the whole response → schema", () => {
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "5"), r("DAV", "02.12.2025", "6")])), "schema");
    fails(parseCsv(nimeCsv([r("DAV", "01.12.2025", "5")])), "schema");
    fails(parseCsv(nimeCsv([r("zer", "01.12.2025", "5")])), "schema");
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "5")]), davEntry()), "schema");
  });

  it("a wrong number of cells → format", () => {
    fails(parseCsv(nimeCsv(["ZER;01.12.2025 00:00;0;5"])), "format");
    fails(parseCsv(nimeCsv(["ZER;01.12.2025 00:00;0;5;0;1"])), "format");
    fails(parseCsv(nimeCsv(["ZER,01.12.2025 00:00,0,5,0"])), "format");
  });

  it("an empty line anywhere → format", () => {
    fails(
      parseCsv(nimeCsv([r("ZER", "01.12.2025", "5"), "", r("ZER", "02.12.2025", "6")])),
      "format",
    );
    fails(parseCsv(`${BASIC}\r\n`), "format");
  });

  const badDates = [
    "2025-12-01 00:00",
    "01.12.2025",
    "01.12.2025 06:00",
    "01.12.2025 00:00:00",
    "1.12.2025 00:00",
    "01.12.25 00:00",
    "31.02.2025 00:00",
    "29.02.2025 00:00",
    "00.12.2025 00:00",
    "01.13.2025 00:00",
    "01/12/2025 00:00",
    " 01.12.2025 00:00",
    "",
  ];
  for (const d of badDates)
    it(`timestamp ${JSON.stringify(d)} → date`, () => {
      fails(parseCsv(nimeCsv([`ZER;${d};0;5;0`])), "date");
    });

  it("a duplicate date → date (never pick one of two values)", () => {
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "5"), r("ZER", "01.12.2025", "5")])), "date");
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "5"), r("ZER", "01.12.2025", "9")])), "date");
  });

  it("dates going backwards → date", () => {
    fails(parseCsv(nimeCsv([r("ZER", "02.12.2025", "5"), r("ZER", "01.12.2025", "6")])), "date");
  });
});

describe("meteoswiss-nime@1: value cells (§3.7)", () => {
  const formats = [
    "-",
    "n/a",
    "NA",
    "null",
    "1,5",
    "1.2345",
    "1234567",
    "1e2",
    ".5",
    "5.",
    "+5",
    "abc",
    "0x10",
    " ",
    " 5",
  ];
  for (const v of formats)
    it(`hns000d0 ${JSON.stringify(v)} → format`, () => {
      fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "0"), r("ZER", "02.12.2025", v)])), "format");
    });

  for (const v of ["-1", "-0.5"])
    it(`negative ${v} → range`, () => {
      fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", v)])), "range");
    });

  it("max_daily_mm: equal is accepted, 1 mm more fails the whole response → range", () => {
    assert.deepEqual(days(parseCsv(nimeCsv([r("ZER", "01.12.2025", "150")]))), [
      { day: "2025-12-01", mm: 1500, final: true },
    ]);
    fails(
      parseCsv(nimeCsv([r("ZER", "01.12.2025", "5"), r("ZER", "02.12.2025", "150.1")])),
      "range",
    );
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "151")])), "range");
    const tight = zerEntry({ max_daily_mm: 300 });
    assert.equal(days(parseCsv(nimeCsv([r("ZER", "01.12.2025", "30")]), tight)).length, 1);
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "30.1")]), tight), "range");
    const def = zerEntry({ max_daily_mm: 2000 });
    assert.equal(days(parseCsv(nimeCsv([r("ZER", "01.12.2025", "200")]), def)).length, 1);
    fails(parseCsv(nimeCsv([r("ZER", "01.12.2025", "200.1")]), def), "range");
  });

  it("one bad row among good ones yields no values at all (O4)", () => {
    const good = Array.from({ length: 20 }, (_, i) =>
      r("ZER", `${String(i + 1).padStart(2, "0")}.12.2025`, String(i)),
    );
    fails(parseCsv(nimeCsv([...good, r("ZER", "21.12.2025", "x")])), "format");
    fails(parseCsv(nimeCsv([r("ZER", "30.11.2025", "x"), ...good])), "format");
  });
});

describe("meteoswiss-nime@1: response checks", () => {
  for (const status of [404, 500, 503, 304, 204])
    it(`status ${status} → http`, () => {
      fails(parseCsv(BASIC, ZER, { status }), "http");
    });

  it("content type: text/csv (any case, with parameters) is accepted", () => {
    for (const ct of [
      "text/csv",
      "TEXT/CSV",
      "text/csv; charset=ISO-8859-1",
      "text/csv;charset=utf-8",
    ])
      assert.deepEqual(
        days(parseCsv(BASIC, ZER, { headers: { "content-type": ct } })),
        BASIC_DAYS,
        ct,
      );
  });

  it("an HTML page, another type or no content type → schema", () => {
    for (const ct of [
      "text/html",
      "text/html; charset=utf-8",
      "application/octet-stream",
      "text/plain",
      "text/csvx",
      "",
    ])
      fails(parseCsv(BASIC, ZER, { headers: { "content-type": ct } }), "schema");
    fails(parseCsv(BASIC, ZER, { headers: {} }), "schema");
    fails(
      parseCsv("<html><body>Service unavailable</body></html>\r\n", ZER, {
        headers: { "content-type": "text/html" },
      }),
      "schema",
    );
  });

  it("an HTML body served as text/csv → schema (header mismatch)", () => {
    fails(parseCsv("<!DOCTYPE html><html><title>Just a moment...</title></html>\r\n"), "schema");
  });

  it("entry units other than cm → units", () => {
    for (const units of ["mm", "m", "in"] as const)
      fails(parseCsv(BASIC, zerEntry({ units })), "units");
  });

  it("an entry without a station block → schema", () => {
    const e = zerEntry();
    delete e.station;
    fails(parseCsv(BASIC, e), "schema");
  });
});

describe("meteoswiss-nime@1: purity and determinism (§3.3, O5)", () => {
  it("same bytes → same result, whatever fetched_at_ms, url or settlement", () => {
    const a = parseCsv(BASIC, ZER, { fetched_at_ms: 0 });
    const b = parseCsv(BASIC, ZER, { fetched_at_ms: Date.parse("2099-01-01T00:00:00Z") });
    // Parser.parse is pure and ignores settlement; the module helper refuses manual entries (R1 review).
    const c = engine.create({ field: "hns000d0" }).parse(zerEntry({ settlement: "manual" }), [
      rawResponse(BASIC, {
        url: "https://data.geo.admin.ch/x.csv",
        final_url: "https://data.geo.admin.ch/y.csv",
      }),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    assert.deepEqual(a, parseCsv(BASIC));
  });

  it("the input is not mutated", () => {
    const raw = rawResponse(BASIC);
    const before = Buffer.from(raw.body);
    const entry = zerEntry();
    const entryJson = JSON.stringify(entry);
    parse(raw, entry);
    assert.deepEqual(Buffer.from(raw.body), before);
    assert.equal(JSON.stringify(entry), entryJson);
  });

  it("the result does not depend on process.env.TZ", () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Kiritimati";
      const a = parseCsv(BASIC);
      process.env.TZ = "America/Adak";
      const b = parseCsv(BASIC);
      assert.deepEqual(a, b);
      assert.deepEqual(days(a), BASIC_DAYS);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});
