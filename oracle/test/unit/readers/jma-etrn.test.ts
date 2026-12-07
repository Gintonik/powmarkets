// docs/oracle.md §11.2 `jma-etrn@1` (etrn daily_a1 / daily_s1 HTML table, column 降雪の深さの合計 in cm;
// markers per JMA's legend page 値欄の記号の説明: `--` none (0), `)` 準正常値 (counts), `]` 資料不足値
// (not final), `///` and `×` missing, blank missing, `#` withheld), §3.4 (JST calendar day: JMA's 日界 for
// snowfall is 24時), §3.1 D21 (network jma → host www.data.jma.go.jp, field 降雪の深さの合計), §3.3, §3.6,
// §3.7, O3–O6, O23. Synthetic pages built from the recorded page layout; real pages in
// jma-backtest.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DayValue, RawResponse } from "../../../src/adapter.ts";
import { windowDays } from "../../../src/days.ts";
import * as jma from "../../../src/engines/jma-etrn/v1.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  JMA_FIXTURES,
  JMA_HEADERS,
  JMA_ROW_START,
  type JmaPageOpts,
  jmaPage,
  jmaResponse,
  jmaRow,
  jmaUrl,
  naganoS1Entry,
  nozawaEntry,
  tableHeadOf,
  yuzawaEntry,
} from "../../helpers/readers-r2a.ts";
import { assertConsecutive, conformance, fails, okDays } from "../../helpers/r2a-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const E = nozawaEntry();
const EXTRACT = { field: "降雪の深さの合計" };
const P = () => jma.engine.create(EXTRACT);
const VIEW = "https://www.data.jma.go.jp/stats/etrn/view/";

/** One page of the given month; `cells` keyed by day number (others "0"). */
function page(
  y: number,
  m: number,
  cells: Record<number, string> = {},
  opts: JmaPageOpts = {},
): string {
  const arr: string[] = [];
  for (const [d, v] of Object.entries(cells)) arr[Number(d) - 1] = v;
  return jmaPage(y, m, arr, opts);
}
const parseHtml = (
  html: string | Uint8Array,
  entry = E,
  over: Partial<Omit<RawResponse, "body">> = {},
) => jma.parse(jmaResponse(html, over), entry);
const day1 = (cell: string) => okDays(parseHtml(page(2025, 12, { 1: cell })))[0]!;

conformance({
  label: "jma-etrn@1",
  mod: jma,
  extract: EXTRACT,
  extractJson: '{"field":"降雪の深さの合計"}',
  badExtracts: [
    { field: "最深積雪" },
    { field: "降雪の深さの合計(cm)" },
    { field: "降雪" },
    { field: "降雪の深さの合計", column: 16 },
  ],
  network: "jma",
  unit: "cm",
  entry: nozawaEntry,
  wrongStation: () => yuzawaEntry(),
  response: (rows, over) => {
    const [y, m] = rows[0]![0].split("-").map(Number) as [number, number];
    const cells: Record<number, string> = {};
    for (const [date, v] of rows) {
      assert.equal(date.slice(0, 7), rows[0]![0].slice(0, 7), "JMA bodies hold one month");
      cells[Number(date.slice(8, 10))] = v;
    }
    return jmaResponse(page(y, m, cells), over);
  },
  headers: JMA_HEADERS,
  okContentTypes: ["text/html; charset=UTF-8", "text/html", "TEXT/HTML; charset=utf-8"],
  badContentTypes: ["text/plain", "application/xhtml+xml", "application/json", "text/csv"],
  freeDates: false,
  date0: "2025-12-01",
  zeroCells: ["--", "0"],
  urlSensitive: true,
  missingCells: [
    ["///", "not_measured"],
    ["×", "not_measured"],
    ["", "blank"],
    ["#", "flagged"],
  ],
  badMarkers: [
    { zero: ["--"], trace: [], missing: ["///"], not_final: [] },
    { zero: [], trace: [], missing: ["///"], not_final: ["]"] },
    { zero: ["--"], trace: [], missing: [], not_final: ["]"] },
    { zero: ["--"], trace: ["0"], missing: ["///"], not_final: ["]"] },
    { zero: ["--"], trace: [], missing: ["///"], not_final: [")"] },
  ],
  badEncodings: ["shift_jis", "latin1", "UTF-8", "euc-jp"],
  badDays: [
    { tz: "Asia/Tokyo", ends_at: "00:00", label: "end" },
    { tz: "Asia/Tokyo", ends_at: "09:00", label: "start" },
    { tz: "UTC", ends_at: "15:00", label: "start" },
    { tz: "UTC", ends_at: "00:00", label: "start" },
  ],
  badEndpoints: [
    `${VIEW}hourly_a1.php?prec_no=48&block_no=0393&year=2026&month=11&day=1&view=`,
    `${VIEW}monthly_a1.php?prec_no=48&block_no=0393&year=2026&month=11&day=&view=`,
    `${VIEW}daily_a1.php?block_no=0393&year=2026&month=11&day=&view=`,
    `${VIEW}daily_a1.php?prec_no=48&year=2026&month=11&day=&view=`,
    `${VIEW}daily_a1.php?prec_no=48&block_no=47610&year=2026&month=11&day=&view=`,
    `${VIEW}daily_s1.php?prec_no=48&block_no=0393&year=2026&month=11&day=&view=`,
    `${VIEW}daily_a1.php?prec_no=4&block_no=0393&year=2026&month=11&day=&view=`,
    "https://www.jma.go.jp/stats/etrn/view/daily_a1.php?prec_no=48&block_no=0393&year=2026&month=11&day=&view=",
    "http://www.data.jma.go.jp/stats/etrn/view/daily_a1.php?prec_no=48&block_no=0393&year=2026&month=11&day=&view=",
  ],
  maxCase: { max: 1500, at: "150", over: "150.1" },
});

describe("jma-etrn@1: constants", () => {
  it("FIELD, COLUMN, CELLS", () => {
    assert.equal(jma.FIELD, "降雪の深さの合計");
    assert.deepEqual({ ...jma.COLUMN }, { a1: 16, s1: 17 });
    assert.deepEqual({ ...jma.CELLS }, { a1: 18, s1: 21 });
  });

  it("TABLE_HEAD.a1 and .s1 are the recorded table heads, byte for byte", () => {
    const a1 = tableHeadOf(
      readFileSync(join(JMA_FIXTURES, "daily_a1_48_0393_2026_11.html"), "utf8"),
    );
    const s1 = tableHeadOf(
      readFileSync(join(JMA_FIXTURES, "daily_s1_48_47610_2026_01.html"), "utf8"),
    );
    assert.equal(jma.TABLE_HEAD.a1, a1);
    assert.equal(jma.TABLE_HEAD.s1, s1);
    assert.ok(a1.startsWith('<table id="tablefix1" class="data2_s">'));
    assert.ok(a1.includes("降雪の深さの<br>合計(cm)"));
    assert.ok(s1.startsWith("<table id='tablefix1' class='data2_s'>"));
    // the same head in every recorded a1 page (2023–2026, both stations)
    for (const f of [
      "daily_a1_48_0393_2023_12.html",
      "daily_a1_54_0544_2025_02.html",
      "daily_a1_54_0544_2026_12.html",
    ])
      assert.equal(tableHeadOf(readFileSync(join(JMA_FIXTURES, f), "utf8")), a1, f);
  });
});

describe("jma-etrn@1: requests (one page per calendar month)", () => {
  it("a window inside one month → one page", () => {
    assert.deepEqual(P().requests(E, "2026-12-05", "2026-12-07"), [
      { url: `${VIEW}daily_a1.php?prec_no=48&block_no=0393&year=2026&month=12&day=&view=` },
    ]);
  });

  it("a window across New Year → December then January, months as recorded (no leading zero)", () => {
    assert.deepEqual(P().requests(E, "2026-12-30", "2027-01-02"), [
      { url: `${VIEW}daily_a1.php?prec_no=48&block_no=0393&year=2026&month=12&day=&view=` },
      { url: `${VIEW}daily_a1.php?prec_no=48&block_no=0393&year=2027&month=1&day=&view=` },
    ]);
  });

  it("five months; another station; the s1 layout", () => {
    assert.equal(P().requests(yuzawaEntry(), "2026-11-15", "2027-03-01").length, 5);
    assert.deepEqual(P().requests(yuzawaEntry(), "2027-02-28", "2027-03-01"), [
      { url: `${VIEW}daily_a1.php?prec_no=54&block_no=0544&year=2027&month=2&day=&view=` },
      { url: `${VIEW}daily_a1.php?prec_no=54&block_no=0544&year=2027&month=3&day=&view=` },
    ]);
    assert.deepEqual(P().requests(naganoS1Entry(), "2026-01-10", "2026-01-11"), [
      { url: `${VIEW}daily_s1.php?prec_no=48&block_no=47610&year=2026&month=1&day=&view=` },
    ]);
  });

  it("throws on a bad date or from > to", () => {
    for (const [a, b] of [
      ["2026-12-08", "2026-12-07"],
      ["2026-02-29", "2026-03-01"],
      ["2026-12", "2026-12-07"],
    ] as const)
      assert.throws(() => P().requests(E, a, b), Error, `${a}..${b}`);
  });
});

describe("jma-etrn@1: the snowfall cell, per JMA's legend", () => {
  const values: [string, number, boolean][] = [
    ["12", 120, true],
    ["12 )", 120, false],
    ["12 ]", 120, false],
    ["--", 0, true],
    ["-- )", 0, false],
    ["-- ]", 0, false],
    ["0", 0, true],
    ["0 )", 0, false],
    ["0 ]", 0, false],
    ["150", 1500, true],
    ["12.5 ]", 125, false],
  ];
  for (const [cell, mm, final] of values)
    it(`${JSON.stringify(cell)} → ${mm} mm, final ${final}`, () => {
      assert.deepEqual(day1(cell), { day: "2025-12-01", mm, final });
    });

  const missing: [string, string][] = [
    ["///", "not_measured"],
    ["×", "not_measured"],
    ["", "blank"],
    ["#", "flagged"],
  ];
  for (const [cell, reason] of missing)
    it(`${JSON.stringify(cell)} → missing ${reason}, never 0 (O3)`, () => {
      assert.deepEqual(day1(cell), { day: "2025-12-01", missing: true, reason });
    });

  for (const cell of [
    "12)",
    "12]",
    "12  )",
    "12 ) ",
    "12 ]]",
    "12 )]",
    ") 12",
    "12 *",
    "12 @",
    "12 #",
    "12 ×",
    "---",
    "-- --",
    "--)",
    "//",
    "////",
    "/// ]",
    "× )",
    "# ]",
    "x",
    "X",
    "12cm",
    "１２",
    ")",
    " )",
    "—",
    "12&nbsp;)",
  ])
    it(`${JSON.stringify(cell)} → format`, () => {
      fails(parseHtml(page(2025, 12, { 3: cell })), "format", cell);
    });

  for (const cell of ["-3 ]", "-3 )"])
    it(`${JSON.stringify(cell)} → range`, () => {
      fails(parseHtml(page(2025, 12, { 3: cell })), "range", cell);
    });

  it("a whole month: values, markers and missing days in order; days are the JST dates", () => {
    const res = parseHtml(
      page(2026, 2, { 1: "5", 2: "5 )", 3: "5 ]", 4: "--", 5: "///", 28: "×" }),
    );
    const days = okDays(res);
    assert.equal(days.length, 28);
    assertConsecutive(days);
    assert.deepEqual(days.slice(0, 6), [
      { day: "2026-02-01", mm: 50, final: true },
      { day: "2026-02-02", mm: 50, final: false },
      { day: "2026-02-03", mm: 50, final: false },
      { day: "2026-02-04", mm: 0, final: true },
      { day: "2026-02-05", missing: true, reason: "not_measured" },
      { day: "2026-02-06", mm: 0, final: true },
    ]);
    assert.deepEqual(days[27], { day: "2026-02-28", missing: true, reason: "not_measured" });
    for (const d of days) assert.equal("stamp" in d, false);
  });

  it("days not yet observed (plain day cells, ///) are missing, never 0", () => {
    const html = page(
      2026,
      12,
      Object.fromEntries(Array.from({ length: 31 }, (_, i) => [i + 1, "///"])),
      {
        dayCell: "plain",
      },
    );
    const days = okDays(parseHtml(html));
    assert.equal(days.length, 31);
    for (const d of days)
      assert.deepEqual(d, { day: d.day, missing: true, reason: "not_measured" });
  });

  it("JST calendar day (§3.4, 日界 24時): 2026-01-15 = [15:00Z Jan 14, 15:00Z Jan 15)", () => {
    const days = windowDays(
      E.day,
      BigInt(Date.parse("2026-01-14T15:00:00Z") / 1000),
      BigInt(Date.parse("2026-01-15T15:00:00Z") / 1000),
    );
    assert.ok(days !== null);
    assert.deepEqual(
      days.map((x) => x.date),
      ["2026-01-15"],
    );
  });

  it("the s1 (staffed observatory) layout reads column 17 of 21", () => {
    const html = page(2026, 1, { 1: "--", 2: "9", 3: "4 ]" }, { layout: "s1" });
    const days = okDays(parseHtml(html, naganoS1Entry()));
    assert.deepEqual(days.slice(0, 3), [
      { day: "2026-01-01", mm: 0, final: true },
      { day: "2026-01-02", mm: 90, final: true },
      { day: "2026-01-03", mm: 40, final: false },
    ]);
    fails(parseHtml(html, nozawaEntry()), "schema", "an s1 page read as a1");
    fails(parseHtml(page(2026, 1, { 2: "9" }), naganoS1Entry()), "schema", "an a1 page read as s1");
  });
});

describe("jma-etrn@1: page drift fails closed (§3.6)", () => {
  const BASE = page(2026, 1, { 2: "7" });

  it("the base page parses (31 days)", () => {
    assert.equal(okDays(parseHtml(BASE)).length, 31);
  });

  it("no title, two titles, or another view's title → schema", () => {
    fails(parseHtml(BASE.replace(/<h3[^>]*>[^<]*<\/h3>/, "")), "schema", "no h3");
    fails(parseHtml(BASE.replace(/(<h3[^>]*>[^<]*<\/h3>)/, "$1$1")), "schema", "two h3");
    fails(parseHtml(BASE.replace("（日ごとの値）", "（時間ごとの値）")), "schema", "hourly title");
    fails(parseHtml(BASE.replace("　主な要素", "　詳細（降水量）")), "schema", "detail view title");
    fails(parseHtml(BASE.replace("2026年1月", "2026年 1月")), "schema", "spaced month");
  });

  it("title month or year disagreeing with the rows → date", () => {
    fails(parseHtml(BASE.replace("2026年1月", "2025年1月")), "date", "year");
    fails(parseHtml(BASE.replace("2026年1月", "2026年3月")), "date", "month with links of January");
    fails(parseHtml(BASE.replace("2026年1月", "2026年2月")), "date", "28-day month with 31 rows");
  });

  it("a changed table head → schema", () => {
    fails(
      parseHtml(BASE.replace("降雪の深さの<br>合計(cm)", "降雪量<br>(cm)")),
      "schema",
      "renamed",
    );
    fails(
      parseHtml(BASE.replace('<th rowspan="2" scope="col">最深積雪<br>(cm)</th>', "")),
      "schema",
      "column removed",
    );
    fails(
      parseHtml(BASE.replace('<th rowspan="3" scope="col">日照<br>時間<br>(h)</th>', "")),
      "schema",
      "sunshine removed",
    );
    fails(
      parseHtml(
        BASE.replace(
          '<table id="tablefix1" class="data2_s">',
          '<table id="tablefix1" class="data2_m">',
        ),
      ),
      "schema",
    );
    fails(parseHtml(BASE.replace("tablefix1", "tablefix2")), "schema", "no table");
  });

  it("the table head twice → schema", () => {
    const head = jma.TABLE_HEAD.a1;
    fails(parseHtml(BASE.replace("</body>", `${head}</table></body>`)), "schema");
  });

  it("a row with a missing or extra cell → format", () => {
    const short = BASE.replace("<td class=data_0_0>0.0</td>", "");
    fails(parseHtml(short), "format", "17 cells in row 1");
    const long = BASE.replace(
      "<td class=data_0_0>0.0</td>",
      "<td class=data_0_0>0.0</td><td class=data_0_0>0.0</td>",
    );
    fails(parseHtml(long), "format", "19 cells in row 1");
  });

  it("a line inside the table that is not a data row, or no closing tag → format", () => {
    const at = BASE.indexOf(JMA_ROW_START);
    fails(parseHtml(BASE.slice(0, at) + "<tr><td>x</td></tr>\n" + BASE.slice(at)), "format");
    const rowsEnd = BASE.indexOf("</table>", at);
    fails(parseHtml(BASE.slice(0, rowsEnd) + "<!-- -->\n" + BASE.slice(rowsEnd)), "format");
    fails(parseHtml(BASE.slice(0, rowsEnd)), "format", "cut after the rows");
  });

  it("a missing day, an extra day, swapped days → date", () => {
    const lines = BASE.split("\n");
    const rowIdx = lines
      .map((l, i) => (l.startsWith(JMA_ROW_START) ? i : -1))
      .filter((i) => i >= 0);
    assert.equal(rowIdx.length, 31);
    const drop = lines.filter((_, i) => i !== rowIdx[30]);
    fails(parseHtml(drop.join("\n")), "date", "30 rows for January");
    const dropMid = lines.filter((_, i) => i !== rowIdx[14]);
    fails(parseHtml(dropMid.join("\n")), "date", "day 15 missing");
    const extra = [...lines];
    extra.splice(rowIdx[30]! + 1, 0, jmaRow(2026, 1, 32, "0"));
    fails(parseHtml(extra.join("\n")), "date", "day 32");
    const swapped = [...lines];
    [swapped[rowIdx[3]!], swapped[rowIdx[4]!]] = [swapped[rowIdx[4]!]!, swapped[rowIdx[3]!]!];
    fails(parseHtml(swapped.join("\n")), "date", "days 4 and 5 swapped");
  });

  it("a day link that disagrees with its row → date", () => {
    const r5 = jmaRow(2026, 1, 5, "0");
    fails(parseHtml(BASE.replace(r5, r5.replace("day=5&", "day=6&"))), "date", "link day");
    fails(parseHtml(BASE.replace(r5, r5.replace(">5</a>", ">6</a>"))), "date", "text day");
    fails(parseHtml(BASE.replace(r5, r5.replace("month=01&", "month=02&"))), "date", "link month");
    fails(parseHtml(BASE.replace(r5, r5.replace("year=2026&", "year=2025&"))), "date", "link year");
    fails(
      parseHtml(BASE.replace(r5, r5.replace("hourly_a1.php", "hourly_s1.php"))),
      "format",
      "s1 link in an a1 page",
    );
  });

  it("the station anchor: any prec_no/block_no other than the endpoint's → schema", () => {
    const r5 = jmaRow(2026, 1, 5, "0");
    fails(
      parseHtml(BASE.replace(r5, r5.replace("block_no=0393", "block_no=0544"))),
      "schema",
      "row link",
    );
    fails(
      parseHtml(BASE.replace("prec_no=48&block_no=0393", "prec_no=54&block_no=0544")),
      "schema",
      "first nav link",
    );
    const stripped = page(2026, 1, {}, { dayCell: "plain" }).replaceAll(
      "prec_no=48&block_no=0393",
      "prec_no=&block_no=",
    );
    fails(parseHtml(stripped), "schema", "no anchor at all");
    fails(parseHtml(BASE, yuzawaEntry()), "schema", "the Nozawa page for Yuzawa");
  });

  it("not UTF-8 → schema; an HTML error or bot page → schema", () => {
    const bad = Buffer.from(BASE, "utf8");
    const at = bad.indexOf(Buffer.from("降雪の深さ", "utf8"));
    bad[at] = 0xff;
    fails(parseHtml(new Uint8Array(bad)), "schema", "invalid UTF-8");
    fails(parseHtml(new Uint8Array(Buffer.from(BASE, "utf16le"))), "schema", "UTF-16");
    fails(
      parseHtml(readFileSync(join(JMA_FIXTURES, "remark.html"), "utf8")),
      "schema",
      "the legend page",
    );
    fails(
      parseHtml("<!DOCTYPE html><html><title>404｜気象庁</title></html>\n"),
      "schema",
      "404 page with 200",
    );
    fails(
      parseHtml("<html><head><title>Just a moment...</title></head></html>"),
      "schema",
      "challenge",
    );
  });
});

describe("jma-etrn@1: several months in one parse", () => {
  const dec = jmaResponse(page(2025, 12, { 31: "3" }));
  const jan = jmaResponse(page(2026, 1, { 1: "4 ]" }));
  const feb = jmaResponse(page(2026, 2));

  it("consecutive months concatenate in order (Dec 31 → Jan 1 has no gap)", () => {
    const days = okDays(P().parse(E, [dec, jan, feb]));
    assert.equal(days.length, 31 + 31 + 28);
    assertConsecutive(days);
    const by = new Map(days.map((d) => [d.day, d] as [string, DayValue]));
    assert.deepEqual(by.get("2025-12-31"), { day: "2025-12-31", mm: 30, final: true });
    assert.deepEqual(by.get("2026-01-01"), { day: "2026-01-01", mm: 40, final: false });
  });

  it("reversed, repeated or non-consecutive months → date", () => {
    fails(P().parse(E, [jan, dec]), "date", "reversed");
    fails(P().parse(E, [dec, dec]), "date", "repeated");
    fails(P().parse(E, [dec, feb]), "date", "January missing");
  });

  it("one bad page fails them all, with no values (O4)", () => {
    fails(P().parse(E, [dec, jmaResponse(page(2026, 1, { 9: "x" }))]), "format");
    fails(P().parse(E, [dec, jmaResponse(page(2026, 1), { status: 500 })]), "http");
    fails(
      P().parse(E, [dec, jmaResponse(page(2026, 1, {}, { prec: "54", block: "0544" }))]),
      "schema",
    );
  });
});

describe("jma-etrn@1: R2a review additions", () => {
  it("`n )` (準正常値, up to 20% of the source data missing) is not final; `n ]` stays not final", () => {
    const days = okDays(parseHtml(page(2026, 1, { 1: "8 )", 2: "8 ]", 3: "8", 4: "-- )" })));
    assert.deepEqual(days.slice(0, 4), [
      { day: "2026-01-01", mm: 80, final: false },
      { day: "2026-01-02", mm: 80, final: false },
      { day: "2026-01-03", mm: 80, final: true },
      { day: "2026-01-04", mm: 0, final: false },
    ]);
  });

  it("guard: `///`, `×` and blank are missing, `#` is flagged, `--` is 0 (spec R2a)", () => {
    const days = okDays(parseHtml(page(2026, 1, { 1: "///", 2: "×", 3: "", 4: "#", 5: "--" })));
    assert.deepEqual(days.slice(0, 5), [
      { day: "2026-01-01", missing: true, reason: "not_measured" },
      { day: "2026-01-02", missing: true, reason: "not_measured" },
      { day: "2026-01-03", missing: true, reason: "blank" },
      { day: "2026-01-04", missing: true, reason: "flagged" },
      { day: "2026-01-05", mm: 0, final: true },
    ]);
  });

  it("the title month must equal the month requested in raw.url → else schema", () => {
    const dec = page(2025, 12, { 1: "3" });
    assert.ok(parseHtml(dec, E, { url: jmaUrl(2025, 12) }).ok);
    fails(
      parseHtml(dec, E, { url: jmaUrl(2026, 1) }),
      "schema",
      "a Dec-2025 page for a Jan-2026 URL",
    );
    fails(parseHtml(dec, E, { url: jmaUrl(2024, 12) }), "schema", "another year");
    fails(
      parseHtml(dec, E, {
        url: `${VIEW}daily_a1.php?prec_no=48&block_no=0393&year=2025&day=&view=`,
      }),
      "schema",
      "no month in the URL",
    );
    fails(
      P().parse(E, [jmaResponse(dec), jmaResponse(page(2026, 1), { url: jmaUrl(2026, 2) })]),
      "schema",
      "second page answers another month",
    );
  });

  it("requests are exactly the URLs recorded in the fixtures (month without a leading zero)", () => {
    assert.deepEqual(P().requests(E, "2024-01-05", "2024-01-06"), [
      { url: `${VIEW}daily_a1.php?prec_no=48&block_no=0393&year=2024&month=1&day=&view=` },
    ]);
    assert.deepEqual(P().requests(yuzawaEntry(), "2025-12-01", "2025-12-31"), [
      { url: `${VIEW}daily_a1.php?prec_no=54&block_no=0544&year=2025&month=12&day=&view=` },
    ]);
    const url = P().requests(E, "2024-01-05", "2024-01-06")[0]!.url;
    const rec = readFileSync(join(JMA_FIXTURES, "daily_a1_48_0393_2024_01.html"));
    assert.equal(okDays(parseHtml(new Uint8Array(rec), E, { url })).length, 31);
  });

  it("the station anchor also matches `&amp;`", () => {
    const amp = page(2026, 1, { 2: "7" }, { dayCell: "plain" }).replaceAll(
      "prec_no=48&block_no=0393",
      "prec_no=48&amp;block_no=0393",
    );
    assert.ok(!amp.includes("prec_no=48&block_no="));
    const days = okDays(parseHtml(amp));
    assert.equal(days.length, 31);
    assert.deepEqual(days[1], { day: "2026-01-02", mm: 70, final: true });
    const other = amp.replace("prec_no=48&amp;block_no=0393", "prec_no=54&amp;block_no=0544");
    fails(parseHtml(other, E, { url: jmaUrl(2026, 1) }), "schema", "another station behind &amp;");
  });

  it("at most 40,000 days per parse across all responses → else date", () => {
    const months: [number, number][] = [];
    let total = 0;
    let y = 1900;
    let m = 1;
    for (;;) {
      const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
      months.push([y, m]);
      if (total + n > 40_000) break; // the last month crosses the cap
      total += n;
      if (m === 12) {
        m = 1;
        y++;
      } else m++;
    }
    const responses = months.map(([y, m]) => jmaResponse(page(y, m)));
    const ok = P().parse(E, responses.slice(0, -1));
    assert.equal(okDays(ok).length, total);
    assert.ok(total <= 40_000);
    fails(P().parse(E, responses), "date", `${total} + one month`);
  });
});
