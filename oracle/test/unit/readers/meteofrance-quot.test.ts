// docs/oracle.md §11.2 `meteofrance-quot@1` (BASE/QUOT `Q_<dept>_latest-<Y-1>-<Y>_autres-parametres.csv.gz`,
// gzipped `;` CSV, HNEIGEF cm with QHNEIGEF: only flags 0/1 pin, 2/9/blank are not_final), §4.1 (day 06 UTC
// D → 06 UTC D+1, label start; fetched once a day after 07:30 UTC), §3.1 D21 (network meteofrance → host
// meteofrance.s3.sbg.io.cloud.ovh.net, field HNEIGEF + flag QHNEIGEF 0/1), §3.3 (gunzip inside the pure
// parse), §3.6, §3.7, §16 ("06 UTC day mapping; flags 0/1 pin, 2/9/blank do not; gzip body parsed
// deterministically"), O3–O6, O23. Synthetic files in the recorded layout; real files in
// meteofrance-backtest.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { windowDays } from "../../../src/days.ts";
import * as mf from "../../../src/engines/meteofrance-quot/v1.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  MF_HEADER,
  MF_HEADERS,
  MF_URL_73,
  chamonixEntry,
  gz,
  mfCsv,
  mfResponse,
  mfRow,
  tignesEntry,
  valDisereEntry,
} from "../../helpers/readers-r2a.ts";
import { conformance, dayOf, fails, okDays } from "../../helpers/r2a-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const E = tignesEntry();
const EXTRACT = { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] };
const ymd = (iso: string) => iso.replaceAll("-", "");
const parseCsv = (csv: string, entry = E) => mf.parse(mfResponse(gz(csv)), entry);
const parseBytes = (body: Uint8Array, entry = E) => mf.parse(mfResponse(body), entry);
const BASE = "https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/";

conformance({
  label: "meteofrance-quot@1",
  mod: mf,
  extract: EXTRACT,
  extractJson: '{"field":"HNEIGEF","flag":"QHNEIGEF","flag_ok":[0,1]}',
  badExtracts: [
    { field: "HNEIGEF" },
    { field: "HNEIGEF", flag: "QHNEIGEF" },
    { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1, 9] },
    { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [1, 0] },
    { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: ["0", "1"] },
    { field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0] },
    { field: "NEIGETOT06", flag: "QNEIGETOT06", flag_ok: [0, 1] },
    { field: "HNEIGEF", flag: "QNEIGETOTX", flag_ok: [0, 1] },
  ],
  network: "meteofrance",
  unit: "cm",
  entry: tignesEntry,
  wrongStation: () => valDisereEntry(),
  response: (rows, over) =>
    mfResponse(gz(mfCsv(rows.map(([date, v]) => mfRow(ymd(date), v)))), over),
  headers: MF_HEADERS,
  okContentTypes: ["application/gzip", "APPLICATION/GZIP", "application/gzip; charset=binary"],
  badContentTypes: [
    "application/x-gzip",
    "application/octet-stream",
    "binary/octet-stream",
    "text/csv",
    "application/xml",
    "text/html",
  ],
  freeDates: true,
  date0: "2025-12-01",
  zeroCells: [],
  missingCells: [["", "blank"]],
  badMarkers: [
    { zero: [], trace: [], missing: [], not_final: [] },
    { zero: [], trace: [], missing: [""], not_final: ["9"] },
    { zero: ["0"], trace: [], missing: [""], not_final: [] },
    { zero: [], trace: [], missing: ["", "-"], not_final: [] },
  ],
  badEncodings: ["latin1", "UTF-8", "windows-1252"],
  badDays: [
    { tz: "UTC", ends_at: "06:00", label: "end" },
    { tz: "UTC", ends_at: "07:00", label: "start" },
    { tz: "Europe/Paris", ends_at: "06:00", label: "start" },
    { tz: "Europe/Paris", ends_at: "07:00", label: "start" },
  ],
  badEndpoints: [
    `${BASE}Q_73_previous-1950-2024_autres-parametres.csv.gz`,
    `${BASE}Q_73_avant-1949_autres-parametres.csv.gz`,
    `${BASE}Q_73_latest-2025-2026_RR-T-Vent.csv.gz`,
    `${BASE}Q_73_latest-2025-2027_autres-parametres.csv.gz`,
    `${BASE}Q_73_latest-2025-2026_autres-parametres.csv`,
    "https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/HOR/H_73_latest-2020-2029.csv.gz",
    "https://object.files.data.gouv.fr/meteofrance/data/synchro_ftp/BASE/QUOT/Q_73_latest-2025-2026_autres-parametres.csv.gz",
  ],
  maxCase: { max: 1500, at: "150", over: "151" },
});

describe("meteofrance-quot@1: constants and requests", () => {
  it("HEADER is the recorded 88-column header; MAX_INFLATED_BYTES is 32 MiB", () => {
    assert.equal(mf.HEADER, MF_HEADER);
    assert.equal(mf.HEADER.split(";").length, 88);
    assert.equal(mf.HEADER.split(";")[50], "HNEIGEF");
    assert.equal(mf.HEADER.split(";")[51], "QHNEIGEF");
    assert.equal(mf.MAX_INFLATED_BYTES, 33_554_432);
  });

  it("requests: the latest-<Y-1>-<Y> file of the endpoint's department, Y = the year of `to` + 2 days", () => {
    const p = mf.engine.create(EXTRACT);
    assert.deepEqual(p.requests(E, "2026-12-01", "2026-12-07"), [
      { url: `${BASE}Q_73_latest-2025-2026_autres-parametres.csv.gz` },
    ]);
    assert.deepEqual(p.requests(E, "2026-12-30", "2027-01-02"), [
      { url: `${BASE}Q_73_latest-2026-2027_autres-parametres.csv.gz` },
    ]);
    assert.deepEqual(p.requests(chamonixEntry(), "2026-11-28", "2026-11-28"), [
      { url: `${BASE}Q_74_latest-2025-2026_autres-parametres.csv.gz` },
    ]);
    const corsica = tignesEntry({
      endpoint: `${BASE}Q_2A_latest-2025-2026_autres-parametres.csv.gz`,
      station: { ...E.station!, station_id: "20004002" },
    });
    assert.deepEqual(p.requests(corsica, "2027-02-01", "2027-02-03"), [
      { url: `${BASE}Q_2A_latest-2026-2027_autres-parametres.csv.gz` },
    ]);
  });

  it("requests never names a previous-… or avant-… file and is deterministic", () => {
    const p = mf.engine.create(EXTRACT);
    for (const [a, b] of [
      ["2024-12-01", "2024-12-07"],
      ["1990-01-01", "1990-01-02"],
      ["2026-12-01", "2026-12-07"],
    ] as const) {
      const r = p.requests(E, a, b);
      assert.equal(r.length, 1);
      assert.match(
        r[0]!.url,
        /^https:\/\/meteofrance\.s3\.sbg\.io\.cloud\.ovh\.net\/data\/synchro_ftp\/BASE\/QUOT\/Q_73_latest-\d{4}-\d{4}_autres-parametres\.csv\.gz$/,
      );
      assert.deepEqual(r, p.requests(E, a, b));
    }
  });

  it("requests throws on a bad date, from > to, or an endpoint that is not a latest file", () => {
    const p = mf.engine.create(EXTRACT);
    assert.throws(() => p.requests(E, "2026-12-08", "2026-12-07"));
    assert.throws(() => p.requests(E, "2026-12-01", "2026-13-01"));
    assert.throws(() =>
      p.requests(
        tignesEntry({ endpoint: `${BASE}Q_73_previous-1950-2024_autres-parametres.csv.gz` }),
        "2026-12-01",
        "2026-12-02",
      ),
    );
  });

  it("station_id must be the 8-digit NUM_POSTE → else schema", () => {
    const body = mfResponse(gz(mfCsv([mfRow("20251201", "5")])));
    for (const id of ["7329640", "732964000", "73296400 ", "TIGNES", ""])
      fails(
        mf.parse(body, tignesEntry({ station: { ...E.station!, station_id: id } })),
        "schema",
        id,
      );
  });
});

describe("meteofrance-quot@1: QHNEIGEF (only 0 and 1 are final, §11.2)", () => {
  for (const q of ["0", "1"])
    it(`flag ${q} → final value`, () => {
      assert.deepEqual(okDays(parseCsv(mfCsv([mfRow("20251201", "29", q)]))), [
        { day: "2025-12-01", mm: 290, final: true },
      ]);
    });

  for (const q of ["2", "9", ""])
    it(`flag ${JSON.stringify(q)} → not final (never pins, O3)`, () => {
      assert.deepEqual(okDays(parseCsv(mfCsv([mfRow("20251201", "29", q)]))), [
        { day: "2025-12-01", mm: 290, final: false },
      ]);
    });

  for (const q of ["1", "9", "", "0"])
    it(`a blank HNEIGEF with flag ${JSON.stringify(q)} → missing blank, never 0`, () => {
      assert.deepEqual(okDays(parseCsv(mfCsv([mfRow("20251201", "", q)]))), [
        { day: "2025-12-01", missing: true, reason: "blank" },
      ]);
    });

  for (const q of ["3", "10", "01", " 1", "1 ", "A", "-1", "1.0"])
    it(`flag ${JSON.stringify(q)} → format`, () => {
      fails(parseCsv(mfCsv([mfRow("20251201", "5", q)])), "format", q);
    });

  it("a bad value is format even with a not-final flag; a range error too", () => {
    fails(parseCsv(mfCsv([mfRow("20251201", "x", "9")])), "format");
    fails(parseCsv(mfCsv([mfRow("20251201", "151", "9")])), "range");
  });
});

describe("meteofrance-quot@1: the department file holds many stations", () => {
  const other = (date: string, v: string, q = "1") => mfRow(date, v, q, "73304404", "VAL D'ISERE");
  it("other stations' rows are skipped, even with values this engine would refuse", () => {
    const csv = mfCsv([
      other("20251130", "abc", "X"),
      other("20251201", "-5", ""),
      mfRow("20251201", "12"),
      mfRow("20251202", "0"),
      "99999999;" + "x".repeat(40) + ";" + new Array<string>(86).fill("?").join(";"),
    ]);
    assert.deepEqual(okDays(parseCsv(csv)), [
      { day: "2025-12-01", mm: 120, final: true },
      { day: "2025-12-02", mm: 0, final: true },
    ]);
  });

  it("the same file read for another station gives that station's rows", () => {
    const csv = mfCsv([mfRow("20251201", "12"), other("20251201", "7"), other("20251202", "", "")]);
    assert.deepEqual(okDays(parseCsv(csv, valDisereEntry())), [
      { day: "2025-12-01", mm: 70, final: true },
      { day: "2025-12-02", missing: true, reason: "blank" },
    ]);
  });

  it("every line of every station must have exactly 88 cells → else format", () => {
    const short = other("20251201", "7").split(";").slice(0, 87).join(";");
    fails(parseCsv(mfCsv([mfRow("20251201", "12"), short])), "format");
    fails(parseCsv(mfCsv([mfRow("20251201", "12"), `${other("20251201", "7")};`])), "format");
    fails(parseCsv(mfCsv([mfRow("20251201", "12").split(";").slice(0, 87).join(";")])), "format");
  });

  it("no row for the station → schema (the station anchor)", () => {
    fails(parseCsv(mfCsv([other("20251201", "7")])), "schema");
    fails(parseCsv(mfCsv([mfRow("20251201", "7", "1", "73296401")])), "schema");
  });

  it("the station's rows out of order, even with other rows between them → date", () => {
    fails(
      parseCsv(mfCsv([mfRow("20251202", "1"), other("20251201", "7"), mfRow("20251201", "1")])),
      "date",
    );
  });

  for (const d of [
    "2025-12-01",
    "2025121",
    "202512011",
    "20251301",
    "20250229",
    "20251200",
    "",
    " 20251201",
    "18991231",
    "21010101",
  ])
    it(`AAAAMMJJ ${JSON.stringify(d)} → date`, () => {
      fails(parseCsv(mfCsv([mfRow(d, "5")])), "date", d);
    });
});

describe("meteofrance-quot@1: §4.1 day mapping (06 UTC D → 06 UTC D+1, label start)", () => {
  it("row 20260115 is the day labelled 2026-01-15 = [06:00Z Jan 15, 06:00Z Jan 16)", () => {
    assert.deepEqual(dayOf(parseCsv(mfCsv([mfRow("20260115", "8")])), "2026-01-15"), {
      day: "2026-01-15",
      mm: 80,
      final: true,
    });
    const days = windowDays(
      E.day,
      BigInt(Date.parse("2026-01-15T06:00:00Z") / 1000),
      BigInt(Date.parse("2026-01-16T06:00:00Z") / 1000),
    );
    assert.ok(days !== null);
    assert.deepEqual(
      days.map((x) => x.date),
      ["2026-01-15"],
    );
    assert.equal(
      windowDays(
        E.day,
        BigInt(Date.parse("2026-01-15T00:00:00Z") / 1000),
        BigInt(Date.parse("2026-01-16T00:00:00Z") / 1000),
      ),
      null,
      "a calendar-day window is not a union of 06 UTC days",
    );
  });
});

describe("meteofrance-quot@1: gzip (§3.3: gunzip inside the pure parse)", () => {
  const CSV = mfCsv([mfRow("20251201", "12"), mfRow("20251202", "3", "9")]);
  const WANT = [
    { day: "2025-12-01", mm: 120, final: true },
    { day: "2025-12-02", mm: 30, final: false },
  ];

  it("a valid gzip body parses; compression level does not matter", () => {
    assert.deepEqual(okDays(parseBytes(gz(CSV))), WANT);
  });

  it("a plain (not gzipped) CSV, an XML or HTML error page → schema", () => {
    fails(parseBytes(new Uint8Array(Buffer.from(CSV, "latin1"))), "schema");
    fails(
      parseBytes(
        new Uint8Array(
          Buffer.from(
            "<?xml version='1.0' encoding='UTF-8'?>\n<Error><Code>NoSuchKey</Code></Error>",
          ),
        ),
      ),
      "schema",
    );
    fails(parseBytes(new Uint8Array(Buffer.from("<html><body>503</body></html>"))), "schema");
    fails(parseBytes(new Uint8Array([0x1f])), "schema");
  });

  it("a truncated gzip stream → format", () => {
    const g = gz(CSV);
    fails(parseBytes(g.slice(0, g.length - 10)), "format");
    fails(parseBytes(g.slice(0, 12)), "format");
    fails(parseBytes(g.slice(0, 2)), "format");
  });

  it("a CRC or length mismatch in the trailer → format", () => {
    const g = gz(CSV);
    const crc = new Uint8Array(g);
    crc[crc.length - 8] = crc[crc.length - 8]! ^ 0xff;
    fails(parseBytes(crc), "format");
    const len = new Uint8Array(g);
    len[len.length - 1] = len[len.length - 1]! ^ 0x01;
    fails(parseBytes(len), "format");
  });

  it("a corrupt deflate stream → format (never a partial read)", () => {
    const g = new Uint8Array(gz(CSV));
    g[14] = g[14]! ^ 0xff;
    g[15] = g[15]! ^ 0xff;
    fails(parseBytes(g), "format");
  });

  it("gzip of nothing → empty; gzip of the header alone → empty", () => {
    fails(parseBytes(gz("")), "empty");
    fails(parseBytes(gz(`${MF_HEADER}\n`)), "empty");
  });

  it(`decompressed-size cap: exactly MAX_INFLATED_BYTES parses, one byte more → format`, () => {
    const cap = 33_554_432;
    const sized = (n: number): string => {
      const head = `${MF_HEADER}\n${mfRow("20251201", "12")}\n`;
      let rest = n - head.length;
      const parts: string[] = [head];
      const filler = (nameLen: number) => `99999999;${"A".repeat(nameLen)}${";".repeat(86)}\n`; // 96 + nameLen bytes
      while (rest >= 1096) {
        parts.push(filler(904));
        rest -= 1000;
      }
      parts.push(filler(rest - 96));
      const s = parts.join("");
      assert.equal(s.length, n);
      return s;
    };
    const atCap = parseBytes(gz(sized(cap)));
    assert.deepEqual(okDays(atCap), [{ day: "2025-12-01", mm: 120, final: true }]);
    fails(parseBytes(gz(sized(cap + 1))), "format");
  });

  it("a gzip bomb far over the cap is refused without reading values (format)", () => {
    // 67 MB of well-formed rows of another station: without the cap this would parse fine.
    const filler = `99999999;${"A".repeat(904)}${";".repeat(86)}\n`; // 1000 bytes, 88 cells
    const bomb = gz(
      Buffer.concat([
        Buffer.from(`${MF_HEADER}\n${mfRow("20251201", "12")}\n`, "latin1"),
        Buffer.alloc(67_000_000, filler, "latin1"),
      ]),
    );
    assert.ok(bomb.length < 5 * 1024 * 1024, "fits the 5 MiB fetch cap");
    fails(parseBytes(bomb), "format");
  });
});

describe("meteofrance-quot@1: header and layout drift fail closed (§3.6)", () => {
  const rows = [mfRow("20251201", "5")];
  const cols = MF_HEADER.split(";");
  const variants: [string, string][] = [
    ["HNEIGEF renamed", cols.map((c) => (c === "HNEIGEF" ? "HNEIGE" : c)).join(";")],
    ["QHNEIGEF renamed", cols.map((c) => (c === "QHNEIGEF" ? "QHNEIGE" : c)).join(";")],
    [
      "HNEIGEF and NEIGETOTX swapped",
      cols
        .map((c) => (c === "HNEIGEF" ? "NEIGETOTX" : c === "NEIGETOTX" ? "HNEIGEF" : c))
        .join(";"),
    ],
    ["lower case", MF_HEADER.toLowerCase()],
    ["comma separated", MF_HEADER.replaceAll(";", ",")],
    ["extra column", `${MF_HEADER};NEWCOL`],
    ["one column dropped", cols.slice(0, 87).join(";")],
    ["trailing separator", `${MF_HEADER};`],
    ["the RR-T-Vent header", "NUM_POSTE;NOM_USUEL;LAT;LON;ALTI;AAAAMMJJ;RR;QRR;TN;QTN"],
  ];
  for (const [what, header] of variants)
    it(`${what} → schema`, () => {
      fails(parseCsv(mfCsv(rows, { header })), "schema", what);
    });

  it("LF and CRLF give the same result; a stray CR → format; no final line end → format", () => {
    const want = [{ day: "2025-12-01", mm: 50, final: true }];
    assert.deepEqual(okDays(parseCsv(mfCsv(rows))), want);
    assert.deepEqual(okDays(parseCsv(mfCsv(rows, { eol: "\r\n" }))), want);
    fails(parseCsv(mfCsv([mfRow("20251201", "5\r")])), "format");
    fails(parseCsv(mfCsv(rows).slice(0, -1)), "format");
    fails(parseCsv(mfCsv([...rows, "", mfRow("20251202", "5")])), "format");
  });

  it("the content-length or URL of the response does not matter (pure)", () => {
    const g = gz(mfCsv(rows));
    assert.deepEqual(
      mf.parse(
        mfResponse(g, { url: MF_URL_73, headers: { ...MF_HEADERS, "content-length": "1" } }),
        E,
      ),
      mf.parse(mfResponse(g), E),
    );
  });
});

describe("meteofrance-quot@1: R2a review additions", () => {
  it("the file year is the year of `to + 2 days` (D+2 publication)", () => {
    const p = mf.engine.create(EXTRACT);
    const file = (from: string, to: string) => p.requests(E, from, to)[0]!.url.slice(BASE.length);
    assert.equal(
      file("2026-12-24", "2026-12-31"),
      "Q_73_latest-2026-2027_autres-parametres.csv.gz",
    );
    assert.equal(
      file("2026-12-30", "2026-12-30"),
      "Q_73_latest-2026-2027_autres-parametres.csv.gz",
    );
    assert.equal(
      file("2026-12-29", "2026-12-29"),
      "Q_73_latest-2025-2026_autres-parametres.csv.gz",
    );
    assert.equal(
      file("2028-02-27", "2028-02-28"),
      "Q_73_latest-2027-2028_autres-parametres.csv.gz",
    );
  });

  it("exactly one gzip member: two concatenated members → schema (even if together they are valid)", () => {
    const csv = mfCsv([mfRow("20251201", "12"), mfRow("20251202", "3")]);
    const cut = csv.indexOf(mfRow("20251202", "3"));
    const two = Buffer.concat([gz(csv.slice(0, cut)), gz(csv.slice(cut))]);
    fails(parseBytes(new Uint8Array(two)), "schema", "two members");
    fails(
      parseBytes(new Uint8Array(Buffer.concat([gz(csv), gz("")]))),
      "schema",
      "empty second member",
    );
  });

  it("bytes after the gzip member (trailing zeros, garbage) → schema", () => {
    const g = gz(mfCsv([mfRow("20251201", "12")]));
    fails(parseBytes(new Uint8Array(Buffer.concat([g, Buffer.alloc(16)]))), "schema", "16 zeros");
    fails(parseBytes(new Uint8Array(Buffer.concat([g, Buffer.alloc(1)]))), "schema", "one zero");
    fails(parseBytes(new Uint8Array(Buffer.concat([g, Buffer.from("x")]))), "schema", "garbage");
    assert.ok(parseBytes(g).ok, "the single member alone parses");
  });

  for (const dept of ["AB", "BA", "0A", "A0", "9B", "2AB", "980", "123", "AAA", "2a", "96A"])
    it(`department ${dept} is not [0-9]{2} | 2A | 2B | 97[0-9] → schema, and requests throws`, () => {
      const e = tignesEntry({
        endpoint: `${BASE}Q_${dept}_latest-2025-2026_autres-parametres.csv.gz`,
      });
      fails(mf.parse(mfResponse(gz(mfCsv([mfRow("20251201", "5")]))), e), "schema", dept);
      assert.throws(() => mf.engine.create(EXTRACT).requests(e, "2026-12-01", "2026-12-02"));
    });

  for (const dept of ["01", "73", "95", "2A", "2B", "971", "974", "976", "979"])
    it(`guard: department ${dept} is accepted`, () => {
      const e = tignesEntry({
        endpoint: `${BASE}Q_${dept}_latest-2025-2026_autres-parametres.csv.gz`,
      });
      assert.ok(mf.parse(mfResponse(gz(mfCsv([mfRow("20251201", "5")]))), e).ok, dept);
      assert.deepEqual(mf.engine.create(EXTRACT).requests(e, "2026-12-01", "2026-12-02"), [
        { url: `${BASE}Q_${dept}_latest-2025-2026_autres-parametres.csv.gz` },
      ]);
    });
});
