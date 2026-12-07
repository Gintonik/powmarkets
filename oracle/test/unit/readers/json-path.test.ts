// TEST-CONTRACT.md "Milestone R2b", `json-path@1`: docs/oracle.md §3.3 (JSONPath-lite, anchors = required keys
// and exact values, v0.9 `json_after` for JSON embedded in a page), §3.2 item 4a (isModeled), §3.4 item 1 (Alta's
// per-day rows), §3.7 (numbers kept as text, never floats), R1 review strictness. Synthetic bodies here; the drift
// set at the end edits the REAL recorded pages (Jackson Hole snow.json, the Vail template, Alta).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ParseResult, RawResponse } from "../../../src/adapter.ts";
import * as jp from "../../../src/engines/json-path/v1.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HOUR,
  edited,
  recorded,
  replaceOnce,
  resortEntry,
  shifted,
  synthetic,
  testResort,
  withExtract,
  withReport,
} from "../../helpers/readers-r2b.ts";
import { dated, fails, intraday, r2bConformance } from "../../helpers/r2b-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const EXTRACT = {
  value: { path: "$.report.new24", type: "string" },
  stamp: { path: "$.report.updated", format: "YYYY-MM-DD HH:mm" },
};
const withFormat = (format: string): Record<string, unknown> => ({
  value: { path: "$.report.new24", type: "string" },
  stamp: { path: "$.report.updated", format },
});

r2bConformance({
  label: "json-path@1",
  mod: jp,
  extract: EXTRACT,
  extractJson:
    '{"stamp":{"format":"YYYY-MM-DD HH:mm","path":"$.report.updated"},"value":{"path":"$.report.new24","type":"string"}}',
  withFormat,
  badExtracts: [
    ...[
      "report.new24",
      "$",
      "$..new24",
      "$.report.*",
      "$.report[*]",
      "$.report[-1]",
      "$.report[01]",
      "$['report']",
      "$.report.",
      "$.1x",
      "@.report.new24",
      "$.report[0:2]",
      "$.report[?(@.x)]",
      "$.report[ 0]",
      '$["unterminated]',
      "",
      5,
    ].map((path) => ({ ...EXTRACT, value: { path, type: "string" } })),
    { ...EXTRACT, value: { path: "$.report.new24" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "integer" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "number", match: "^(.*)$" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "string", match: "(\\d+)" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "string", match: "^\\d+$" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "string", match: "^(\\d+)(x)$" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "string", match: "^([$" } },
    { ...EXTRACT, value: { path: "$.report.new24", type: "string", extra: 1 } },
    { ...EXTRACT, stamp: { path: "$.report.updated" } },
    { ...EXTRACT, stamp: { path: "@.updated", format: "YYYY-MM-DD HH:mm" } },
    { ...EXTRACT, stamp: { path: "$.report.updated", format: "YYYY-MM-DD HH:mm", type: "string" } },
    { ...EXTRACT, unit: { path: "$.report.unit" } },
    { ...EXTRACT, unit: { path: "$.report.unit", equals: "" } },
    { ...EXTRACT, unit: { path: "$.report.unit", equals: 1 } },
    { ...EXTRACT, anchors: {} },
    { ...EXTRACT, anchors: { "$.report.resort": 1 } },
    { ...EXTRACT, anchors: { "report.resort": "x" } },
    { ...EXTRACT, anchors: ["$.report.resort"] },
    { ...EXTRACT, json_after: "" },
    { ...EXTRACT, json_after: 5 },
    { ...EXTRACT, rows: "$.history" },
  ],
  okContentTypes: [
    "application/json",
    "application/json; charset=utf-8",
    "APPLICATION/JSON",
    "application/json;charset=UTF-8",
  ],
  badContentTypes: [
    "text/html",
    "text/plain",
    "application/javascript",
    "text/json",
    "application/ld+json",
  ],
  doc: (v, s) => JSON.stringify({ report: s === null ? { new24: v } : { new24: v, updated: s } }),
});

// ---------------------------------------------------------------- helpers

const STAMP = "2026-11-30 07:15";
const DAY = "2026-11-30";
const E = (extract: Record<string, unknown> = EXTRACT, over: Partial<SourceEntry> = {}) =>
  testResort("json-path@1", extract, over);
const J = (body: string, over: Partial<Omit<RawResponse, "body">> = {}) =>
  synthetic(body, "application/json", over);
const run = (
  body: string,
  extract: Record<string, unknown> = EXTRACT,
  over: Partial<SourceEntry> = {},
) => jp.parse(J(body), E(extract, over));
const mm = (res: ParseResult): number => {
  const v = dated(res, DAY);
  if (!("mm" in v)) assert.fail(`missing: ${JSON.stringify(v)}`);
  return v.mm;
};

// ---------------------------------------------------------------- paths and types

describe("json-path@1: JSONPath-lite resolution", () => {
  it('bracketed keys hold any text: $["24h new"] and $["Ä x"]', () => {
    const x = {
      ...EXTRACT,
      value: { path: '$["24h new"]["Ä x"]', type: "string" },
      stamp: { path: '$["up"]', format: "YYYY-MM-DD HH:mm" },
    };
    assert.equal(mm(run(JSON.stringify({ "24h new": { "Ä x": "3" }, up: STAMP }), x)), 30);
  });
  it("array indexes: $.peaks[1].new24", () => {
    const x = { ...EXTRACT, value: { path: "$.peaks[1].new24", type: "string" } };
    const body = JSON.stringify({
      peaks: [{ new24: "1" }, { new24: "7" }],
      report: { updated: STAMP },
    });
    assert.equal(mm(run(body, x)), 70);
  });
  it("an index past the end, a key on an array or an index on an object → schema", () => {
    const x = { ...EXTRACT, value: { path: "$.peaks[2].new24", type: "string" } };
    const body = JSON.stringify({
      peaks: [{ new24: "1" }, { new24: "7" }],
      report: { updated: STAMP },
    });
    fails(run(body, x), "schema");
    fails(run(body, { ...EXTRACT, value: { path: "$.peaks.new24", type: "string" } }), "schema");
    fails(
      run(JSON.stringify({ report: { new24: "1", updated: STAMP } }), {
        ...EXTRACT,
        value: { path: "$.report[0]", type: "string" },
      }),
      "schema",
    );
  });
  it("the value key absent → schema (never 0, never another key)", () => {
    fails(run(JSON.stringify({ report: { new24h: "1", updated: STAMP } })), "schema");
    fails(run(JSON.stringify({ report: {}, other: { new24: "1" } })), "schema");
  });
});

describe("json-path@1: strict types (§3.3, §3.7)", () => {
  const num = { ...EXTRACT, value: { path: "$.report.new24", type: "number" } };
  const body = (v: string) => `{"report":{"new24":${v},"updated":"${STAMP}"}}`;
  it("type string: a JSON number, boolean, object or array → schema", () => {
    for (const v of ["1", "true", "{}", "[]", '["1"]']) fails(run(body(v)), "schema", v);
  });
  it("type number: a JSON string → schema", () => {
    fails(run(body('"1"'), num), "schema");
  });
  const numbers: [string, number][] = [
    ["0", 0],
    ["4", 40],
    ["4.0", 40],
    ["9.5", 95],
    ["0.5", 5],
    ["12.25", 122],
    ["150", 1500],
  ];
  for (const [lex, want] of numbers)
    it(`a JSON number is read from its text: ${lex} cm → ${want} mm`, () => {
      assert.equal(mm(run(body(lex), num)), want);
    });
  it("inches as JSON numbers (Alta's 0.5 steps): 9.5 → 241, 13.5 → 342, 19 → 482", () => {
    for (const [lex, want] of [
      ["9.5", 241],
      ["13.5", 342],
      ["19", 482],
      ["0.5", 12],
    ] as const)
      assert.equal(mm(run(body(lex), num, { units: "in" })), want, lex);
  });
  for (const lex of ["1e2", "1E2", "1.5e1", "0.1234", "1234567", "100000000000000000000"])
    it(`JSON number ${lex} → format (§3.7 takes no exponent, ≤ 3 decimals, ≤ 6 digits)`, () => {
      fails(run(body(lex), num), "format", lex);
    });
  for (const lex of ["-1", "-0", "-0.5"])
    it(`JSON number ${lex} → range`, () => {
      fails(run(body(lex), num), "range", lex);
    });
  it('JSON null → format, unless markers.missing holds "null" (then missing not_measured)', () => {
    fails(run(body("null")), "format");
    fails(run(body("null"), num), "format");
    const e = E(EXTRACT, {
      markers: { zero: [], trace: [], missing: ["", "null"], not_final: [] },
    });
    assert.deepEqual(dated(jp.parse(J(body("null")), e), DAY), {
      day: DAY,
      missing: true,
      reason: "not_measured",
    });
  });
  it('a string value with match: "3 cm" via ^(.*) cm$', () => {
    const x = { ...EXTRACT, value: { path: "$.report.new24", type: "string", match: "^(.*) cm$" } };
    assert.equal(mm(run(body('"3 cm"'), x)), 30);
    fails(run(body('"3cm"'), x), "format");
    assert.deepEqual(dated(run(body('" cm"'), x), DAY), {
      day: DAY,
      missing: true,
      reason: "blank",
    });
  });
  it("the stamp must be a JSON string (number → schema), absent → date", () => {
    fails(run('{"report":{"new24":"1","updated":20261130}}'), "schema");
    fails(run('{"report":{"new24":"1","updated":null}}'), "schema");
    fails(run('{"report":{"new24":"1"}}'), "date");
  });
  it("stamp.match extracts the stamp text; no match → date", () => {
    const x = {
      ...EXTRACT,
      stamp: { path: "$.report.updated", match: "^As of (.*)$", format: "YYYY-MM-DD HH:mm" },
    };
    assert.deepEqual(run(body('"2"').replace(STAMP, `As of ${STAMP}`), x), {
      ok: true,
      days: [{ day: DAY, mm: 20, final: true, stamp: STAMP }],
      stamp: STAMP,
    });
    fails(run(body('"2"'), x), "date");
  });
});

describe("json-path@1: strict JSON (RFC 8259)", () => {
  const good = `{"report":{"new24":"1","updated":"${STAMP}"}}`;
  it("the good body parses, with whitespace around it", () => {
    assert.equal(mm(run(good)), 10);
    assert.equal(mm(run(`\r\n\t ${good} \n`)), 10);
  });
  const bad: [string, string][] = [
    ["trailing comma", good.replace('"}}', '",}}')],
    ["comment", `/* c */${good}`],
    ["single quotes", good.replace('"new24":"1"', "'new24':'1'")],
    ["NaN", good.replace('"updated"', '"x":NaN,"updated"')],
    ["leading zero", good.replace('"updated"', '"x":01,"updated"')],
    ["plus sign", good.replace('"updated"', '"x":+1,"updated"')],
    ["raw newline in a string", good.replace('"1"', '"1\n"')],
    ["bad escape", good.replace('"1"', '"\\x31"')],
    ["trailing garbage", `${good}x`],
    ["two values", `${good}${good}`],
    ["truncated", good.slice(0, -3)],
    ["unquoted key", good.replace('"report"', "report")],
    ["an HTML error page", "<html><body>502 Bad Gateway</body></html>"],
  ];
  for (const [why, body] of bad)
    it(`${why} → schema`, () => {
      fails(run(body), "schema", why);
    });
  it("a duplicate key anywhere → schema (never pick one of two values)", () => {
    fails(run(`{"report":{"new24":"1","new24":"9","updated":"${STAMP}"}}`), "schema");
    fails(run(`{"report":{"new24":"1","updated":"${STAMP}"},"x":{"a":1,"a":1}}`), "schema");
    fails(run(`{"report":{"new24":"1","updated":"${STAMP}"},"report":{}}`), "schema");
  });
  it(`nesting: ${jp.MAX_JSON_DEPTH} arrays/objects deep is fine, one more → schema`, () => {
    assert.equal(jp.MAX_JSON_DEPTH, 64);
    const nest = (n: number) => "[".repeat(n) + "0" + "]".repeat(n);
    // the document object itself is level 1, "x" holds the rest
    const doc = (n: number) => `{"x":${nest(n - 1)},"report":{"new24":"1","updated":"${STAMP}"}}`;
    assert.equal(mm(run(doc(64))), 10);
    fails(run(doc(65)), "schema");
  });
  it('escapes decode: \\u0031 is the digit 1, \\" and \\\\ inside strings', () => {
    assert.equal(
      mm(run(`{"report":{"new24":"\\u0031","updated":"${STAMP}","n":"a\\"b\\\\"}}`)),
      10,
    );
  });
  it('§3.2 item 4a: "isModeled": true anywhere → schema; false is not the flag; a truthy string is (R2b review 1)', () => {
    fails(run(`{"report":{"new24":"1","updated":"${STAMP}","isModeled":true}}`), "schema");
    fails(
      run(`{"meta":{"provider":{"isModeled":true}},"report":{"new24":"1","updated":"${STAMP}"}}`),
      "schema",
    );
    assert.equal(mm(run(`{"report":{"new24":"1","updated":"${STAMP}","isModeled":false}}`)), 10);
    fails(run(`{"report":{"new24":"1","updated":"${STAMP}","isModeled":"true"}}`), "schema");
  });
});

describe("json-path@1: unit and anchors", () => {
  const x = {
    ...EXTRACT,
    unit: { path: "$.report.unit", equals: "INCH" },
    anchors: { "$.report.resort": "Test Resort", '$["source"]': "staff" },
  };
  const body = (unit: string, resort = '"Test Resort"', source = '"staff"') =>
    `{"source":${source},"report":{"resort":${resort},"new24":"2","unit":${unit},"updated":"${STAMP}"}}`;
  const inE = () => E(x, { units: "in" });
  it("matching unit label and anchors → value", () => {
    assert.equal((dated(jp.parse(J(body('"INCH"')), inE()), DAY) as { mm: number }).mm, 50);
  });
  it("another unit label → units", () => {
    fails(jp.parse(J(body('"CM"')), inE()), "units");
    fails(jp.parse(J(body('"inch"')), inE()), "units");
  });
  it("unit label absent or not a string → schema", () => {
    fails(jp.parse(J(body("1")), inE()), "schema");
    fails(
      jp.parse(
        J(`{"source":"staff","report":{"resort":"Test Resort","new24":"2","updated":"${STAMP}"}}`),
        inE(),
      ),
      "schema",
    );
  });
  it("an anchor absent, different, re-cased or not a string → schema", () => {
    for (const [r, s] of [
      ['"Other Resort"', '"staff"'],
      ['"test resort"', '"staff"'],
      ["1", '"staff"'],
      ['"Test Resort"', '"model"'],
      ['"Test Resort"', "null"],
    ])
      fails(jp.parse(J(body('"INCH"', r, s)), inE()), "schema", `${r} ${s}`);
    fails(
      jp.parse(
        J(`{"report":{"resort":"Test Resort","new24":"2","unit":"INCH","updated":"${STAMP}"}}`),
        inE(),
      ),
      "schema",
    );
  });
});

// ---------------------------------------------------------------- json_after

describe("json-path@1: json_after (JSON embedded in a page, §3.3 v0.9)", () => {
  const MARK = "FR.snowReportData = ";
  const x = { ...EXTRACT, json_after: MARK };
  const obj = `{"report":{"new24":"3","updated":"${STAMP}"}}`;
  const html = (inner: string) =>
    `<!DOCTYPE html><html><head><script>var a = 1;\n    ${inner};\n    FR.unitsOfMeasurement = {};</script></head><body><p>24 Hour Snowfall</p></body></html>`;
  const H = (body: string, over: Partial<Omit<RawResponse, "body">> = {}) =>
    synthetic(body, "text/html", over);
  const go = (body: string, extract: Record<string, unknown> = x) => jp.parse(H(body), E(extract));
  it("finds the literal once and decodes the object right after it", () => {
    assert.equal(mm(go(html(`${MARK}${obj}`))), 30);
  });
  it("the page must be text/html (application/json → schema), and without json_after text/html → schema", () => {
    fails(jp.parse(synthetic(html(`${MARK}${obj}`), "application/json"), E(x)), "schema");
    fails(jp.parse(H(obj), E(EXTRACT)), "schema");
  });
  it("literal absent or found twice (anywhere, even inside a string) → schema", () => {
    fails(go(html(`FR.snowData = ${obj}`)), "schema");
    fails(go(html(`${MARK}${obj};\n${MARK}${obj}`)), "schema");
    fails(go(html(`${MARK}${obj.replace('"3"', `"3","note":"${MARK}"`)}`)), "schema");
  });
  it("the object must start right after the literal (no space, no other value) → else schema", () => {
    fails(go(html(`${MARK} ${obj}`)), "schema");
    fails(go(html(`${MARK}[${obj}]`)), "schema");
    fails(go(html(`${MARK}JSON.parse('${obj}')`)), "schema");
  });
  it("braces inside strings, escaped quotes and backslashes do not end the object", () => {
    const tricky = `{"note":"}{ \\" }\\\\","report":{"new24":"4","updated":"${STAMP}","t":"a\\\\"}}`;
    assert.equal(mm(go(html(`${MARK}${tricky}`))), 40);
  });
  it("only the matching brace ends it; bytes after it are not read", () => {
    assert.equal(mm(go(`<script>${MARK}${obj}; garbage {{{ "unterminated</script>`)), 30);
  });
  it("an unbalanced object (no end) → schema", () => {
    fails(go(`<script>${MARK}${obj.slice(0, -1)}</script>`), "schema");
    fails(go(`<script>${MARK}{"report":{"new24":"4","updated":"${STAMP}}}</script>`), "schema");
  });
  it("the substring must be strict JSON (JavaScript object syntax → schema)", () => {
    fails(go(html(`${MARK}{report:{new24:"3",updated:"${STAMP}"}}`)), "schema");
    fails(go(html(`${MARK}{"report":{"new24":"3","updated":"${STAMP}",}}`)), "schema");
  });
  it(`size cap: an object of exactly ${jp.MAX_EMBEDDED_JSON} code units is fine, one more → schema`, () => {
    assert.equal(jp.MAX_EMBEDDED_JSON, 1_048_576);
    const make = (len: number) => {
      const head = `{"report":{"new24":"3","updated":"${STAMP}"},"pad":"`;
      const tail = '"}';
      return head + "x".repeat(len - head.length - tail.length) + tail;
    };
    assert.equal(make(jp.MAX_EMBEDDED_JSON).length, jp.MAX_EMBEDDED_JSON);
    assert.equal(mm(go(`<script>${MARK}${make(jp.MAX_EMBEDDED_JSON)};</script>`)), 30);
    fails(go(`<script>${MARK}${make(jp.MAX_EMBEDDED_JSON + 1)};</script>`), "schema");
  });
});

// ---------------------------------------------------------------- rows (series)

describe("json-path@1: rows, a per-day series (§3.4 item 1, Alta)", () => {
  const X = {
    rows: "$.history",
    day: { path: "@.reported_at", format: "YYYY-MM-DD" },
    value: { path: "@.new_snow", type: "number" },
  };
  const series = (over: Partial<SourceEntry> = {}): SourceEntry => {
    const e = testResort("json-path@1", X, {
      units: "in",
      day: { tz: "America/Denver", ends_at: "00:00", label: "start" },
      publish_lag_min: 540,
      ...over,
    });
    delete e.report;
    return e;
  };
  const rows = (...r: [string, string][]) =>
    JSON.stringify({ history: r.map(([d, v]) => ({ reported_at: d, new_snow: "@" + v })) }).replace(
      /"@([^"]*)"/g,
      "$1",
    );
  const go = (body: string, e = series()) => jp.parse(J(body), e);
  const okDays = (res: ParseResult) => {
    if (!res.ok) assert.fail(JSON.stringify(res));
    assert.deepEqual(
      Object.keys(res).sort(),
      ["days", "ok"],
      "no stamp, intraday or undated on a series",
    );
    return res.days;
  };
  it("each row's own date is its day label; values in inches; no stamp", () => {
    assert.deepEqual(
      okDays(go(rows(["2026-11-27", "0"], ["2026-11-28", "4"], ["2026-11-29", "9.5"]))),
      [
        { day: "2026-11-27", mm: 0, final: true },
        { day: "2026-11-28", mm: 101, final: true },
        { day: "2026-11-29", mm: 241, final: true },
      ],
    );
  });
  it("a calendar day with no row is absent, never 0", () => {
    assert.deepEqual(okDays(go(rows(["2026-11-04", "1"], ["2026-11-06", "0"]))), [
      { day: "2026-11-04", mm: 25, final: true },
      { day: "2026-11-05", missing: true, reason: "absent" },
      { day: "2026-11-06", mm: 0, final: true },
    ]);
  });
  it("a duplicate or backwards date → date", () => {
    fails(go(rows(["2026-11-28", "4"], ["2026-11-28", "4"])), "date");
    fails(go(rows(["2026-11-29", "0"], ["2026-11-28", "4"])), "date");
  });
  it("401 days between rows → date; 400 is fine", () => {
    assert.equal(okDays(go(rows(["2025-01-01", "0"], ["2026-02-05", "0"]))).length, 401);
    fails(go(rows(["2025-01-01", "0"], ["2026-02-06", "0"])), "date");
  });
  it("a day not in the format, or not a real date → date; absent or not a string → schema", () => {
    fails(go(rows(["2026-11-31", "0"])), "date");
    fails(go(rows(["11/28/2026", "0"])), "date");
    fails(go(rows(["2026-11-28 00:00:00", "0"])), "date");
    fails(go('{"history":[{"new_snow":1}]}'), "schema");
    fails(go('{"history":[{"reported_at":20261128,"new_snow":1}]}'), "schema");
  });
  it("rows not an array → schema; [] → empty; a row that is not an object → schema", () => {
    fails(go('{"history":{"reported_at":"2026-11-28","new_snow":1}}'), "schema");
    fails(go('{"rows":[]}'), "schema");
    fails(go('{"history":[]}'), "empty");
    fails(go('{"history":[{"reported_at":"2026-11-28","new_snow":1},[1]]}'), "schema");
  });
  it("one bad value fails the whole response (O4): a string value, a negative, an exponent", () => {
    fails(go('{"history":[{"reported_at":"2026-11-28","new_snow":"4"}]}'), "schema");
    fails(go(rows(["2026-11-27", "1"], ["2026-11-28", "-1"])), "range");
    fails(go(rows(["2026-11-27", "1"], ["2026-11-28", "1e1"])), "format");
    fails(go('{"history":[{"reported_at":"2026-11-28","new_snow":null}]}'), "format");
  });
  it("a series entry carries no report block (it would name a stamp) → else schema", () => {
    const e = series();
    e.report = { field: "value", stamp_kind: "full" };
    fails(go(rows(["2026-11-28", "4"]), e), "schema");
  });
  it("the series extract refuses rolling keys and $-rooted row paths", () => {
    for (const bad of [
      { ...X, stamp: { path: "$.x", format: "YYYY-MM-DD HH:mm" } },
      { ...X, unit: { path: "$.u", equals: "in" } },
      { ...X, value: { path: "$.new_snow", type: "number" } },
      { ...X, day: { path: "$.reported_at", format: "YYYY-MM-DD" } },
      { ...X, day: { path: "@.reported_at", format: "YYYY-MM-DD HH:mm" } },
      { ...X, day: { path: "@.reported_at", format: "MM-DD" } },
      { ...X, rows: "@.history" },
      { rows: "$.history", value: X.value },
      { rows: "$.history", day: X.day },
    ])
      assert.throws(() => jp.engine.create(bad), /extract/, JSON.stringify(bad));
  });
});

// ---------------------------------------------------------------- real pages: drift (§12.1 drift/)

describe("json-path@1 drift on the real Jackson Hole snow.json (113)", () => {
  const rec = recorded("jacksonhole-report");
  const e = () => resortEntry("jacksonhole-report");
  const go = (raw: RawResponse) => jp.parse(raw, e());
  const ed = (f: (t: string) => string) => go(edited(rec.raw, f));
  it("the recording itself: Tram Summit Past 24 Hours 1 in on 30 Nov", () => {
    dated(go(rec.raw), "2026-11-30");
  });
  it("field renamed (newSnowLast24H → newSnowLast24Hrs) → schema", () => {
    fails(
      ed((t) => t.replaceAll('"newSnowLast24H"', '"newSnowLast24Hrs"')),
      "schema",
    );
  });
  const TRAM24 =
    '"newSnowLast24H":{"unit":"INCH","unitSymbol":"\\"","value":"1"},"newSnowSince6am"';
  const tram24 = (unit: string, value: string) =>
    ed((t) =>
      replaceOnce(
        t,
        TRAM24,
        `"newSnowLast24H":{"unit":${unit},"unitSymbol":"\\"","value":${value}},"newSnowSince6am"`,
      ),
    );
  it("the tram summit block renamed → schema; its name anchor changed → schema", () => {
    fails(
      ed((t) =>
        replaceOnce(
          t,
          '"tramSummit":{"name":"Tram Summit","altitude"',
          '"summit":{"name":"Tram Summit","altitude"',
        ),
      ),
      "schema",
    );
    fails(
      ed((t) => replaceOnce(t, '"name":"Tram Summit","altitude"', '"name":"Summit","altitude"')),
      "schema",
    );
  });
  it("unit INCH → CM → units; the mid-mountain unit is not read", () => {
    fails(tram24('"CM"', '"1"'), "units");
    dated(
      ed((t) =>
        replaceOnce(
          t,
          '"newSnowLast24H":{"unit":"INCH","unitSymbol":"\\"","value":"1"},"newSnowLast7D"',
          '"newSnowLast24H":{"unit":"CM","unitSymbol":"\\"","value":"1"},"newSnowLast7D"',
        ),
      ),
      "2026-11-30",
    );
  });
  it('an empty value → missing blank; "abc" → format; "1.5" → 38 mm; 1 as a number → schema; "-1" → range', () => {
    assert.deepEqual(dated(tram24('"INCH"', '""'), "2026-11-30"), {
      day: "2026-11-30",
      missing: true,
      reason: "blank",
    });
    fails(tram24('"INCH"', '"abc"'), "format");
    assert.equal((dated(tram24('"INCH"', '"1.5"'), "2026-11-30") as { mm: number }).mm, 38);
    fails(tram24('"INCH"', "1"), "schema");
    fails(tram24('"INCH"', '"-1"'), "range");
  });
  it("lastModified missing → date; in the other printed form (11/30/26, 6:15 AM) → date", () => {
    fails(
      ed((t) => replaceOnce(t, '"lastModified":"2026-11-30T06:15:00.000-07:00",', "")),
      "date",
    );
    fails(
      ed((t) => replaceOnce(t, '"2026-11-30T06:15:00.000-07:00"', '"11/30/26, 6:15 AM"')),
      "date",
    );
  });
  it("respTimestamp (the file regeneration time) is never the stamp", () => {
    const r = go(rec.raw);
    assert.ok(r.ok);
    assert.equal(r.stamp, "2026-11-30T06:15:00.000-07:00");
  });
  it("stale: read 49 h later → date (stale_stamp)", () => {
    fails(go(shifted(rec.raw, 49 * HOUR)), "date");
  });
  it("a second tramSummit key → schema; isModeled: true → schema", () => {
    fails(
      ed((t) => replaceOnce(t, '"base":{}},"weather"', '"base":{},"tramSummit":{}},"weather"')),
      "schema",
    );
    fails(
      ed((t) => replaceOnce(t, '{"respTimestamp"', '{"isModeled":true,"respTimestamp"')),
      "schema",
    );
  });
  it("truncated body → schema; served as text/html → schema; 503 → http", () => {
    fails(go({ ...rec.raw, body: rec.raw.body.subarray(0, rec.raw.body.length - 40) }), "schema");
    fails(go({ ...rec.raw, headers: { "content-type": "text/html" } }), "schema");
    fails(go({ ...rec.raw, status: 503 }), "http");
  });
});

describe("json-path@1 drift on the real Vail template (Whistler 117, Stevens 115)", () => {
  const w = recorded("whistler-report");
  const s = recorded("stevens-report");
  const we = () => resortEntry("whistler-report");
  const se = () => resortEntry("stevens-report");
  // tz 2026e: Vancouver is UTC-7 all year from Nov 2026 (tzdata MST, ICU PDT); the recorded "PST" never matches.
  const whistlerAs = (stamp: string, fetched = w.raw.fetched_at_ms): RawResponse => ({
    ...edited(w.raw, (t) =>
      replaceOnce(
        t,
        '"LastUpdatedText":"Updated November 30, 2026 at 2:01 PM PST"',
        `"LastUpdatedText":"Updated ${stamp}"`,
      ),
    ),
    fetched_at_ms: fetched,
  });
  it("the recordings: Whistler's PST stamp is a schema error under 2026e; Stevens dates 29 Nov", () => {
    fails(jp.parse(w.raw, we()), "schema");
    dated(jp.parse(s.raw, se()), "2026-11-29");
  });
  it("Whistler pages stamped MST or PDT (what 2026e accepts): the afternoon rewrite is intraday, the morning report dates 30 Nov", () => {
    for (const z of ["MST", "PDT"]) {
      intraday(
        jp.parse(whistlerAs(`November 30, 2026 at 2:01 PM ${z}`), we()),
        `Updated November 30, 2026 at 2:01 PM ${z}`,
      );
      const morning = whistlerAs(
        `November 30, 2026 at 3:54 AM ${z}`,
        Date.parse("2026-11-30T10:55:00Z"),
      );
      assert.deepEqual(jp.parse(morning, we()), {
        ok: true,
        days: [
          {
            day: "2026-11-30",
            mm: 25,
            final: true,
            stamp: `Updated November 30, 2026 at 3:54 AM ${z}`,
          },
        ],
        stamp: `Updated November 30, 2026 at 3:54 AM ${z}`,
      });
    }
    fails(
      jp.parse(
        whistlerAs("November 30, 2026 at 3:54 AM PST", Date.parse("2026-11-30T10:55:00Z")),
        we(),
      ),
      "schema",
    );
  });
  it("Whistler in DST (15 Apr 2026): PDT is read, MST is a schema error", () => {
    const fetched = Date.parse("2026-04-15T10:55:00Z");
    assert.equal(
      (
        jp.parse(whistlerAs("April 15, 2026 at 3:54 AM PDT", fetched), we()) as {
          days: { day: string }[];
        }
      ).days[0]?.day,
      "2026-04-15",
    );
    fails(jp.parse(whistlerAs("April 15, 2026 at 3:54 AM MST", fetched), we()), "schema");
  });
  it("the marker renamed or removed → schema", () => {
    fails(
      jp.parse(
        edited(s.raw, (t) => replaceOnce(t, "FR.snowReportData = ", "FR.snowData = ")),
        se(),
      ),
      "schema",
    );
  });
  it("a second FR.snowReportData = on the page → schema", () => {
    fails(
      jp.parse(
        edited(s.raw, (t) =>
          replaceOnce(
            t,
            "</body>",
            '<script>FR.snowReportData = {"TwentyFourHourSnowfall":{"Inches":"5"}};</script></body>',
          ),
        ),
        se(),
      ),
      "schema",
    );
  });
  it('TwentyFourHourSnowfall renamed → schema; Inches emptied → missing; Inches "N/A" → format', () => {
    fails(
      jp.parse(
        edited(s.raw, (t) => replaceOnce(t, '"TwentyFourHourSnowfall"', '"TwentyFourHourSnow"')),
        se(),
      ),
      "schema",
    );
    const inch = (v: string) =>
      edited(s.raw, (t) =>
        replaceOnce(
          t,
          '"TwentyFourHourSnowfall":{"Inches":"0"',
          `"TwentyFourHourSnowfall":{"Inches":${v}`,
        ),
      );
    assert.deepEqual(dated(jp.parse(inch('""'), se()), "2026-11-29"), {
      day: "2026-11-29",
      missing: true,
      reason: "blank",
    });
    fails(jp.parse(inch('"N/A"'), se()), "format");
    assert.equal((dated(jp.parse(inch('"7"'), se()), "2026-11-29") as { mm: number }).mm, 177);
  });
  it("the converted Centimeters field is never used", () => {
    const r = jp.parse(
      edited(s.raw, (t) =>
        replaceOnce(
          t,
          '"TwentyFourHourSnowfall":{"Inches":"0","Centimeters":"0"',
          '"TwentyFourHourSnowfall":{"Inches":"0","Centimeters":"99"',
        ),
      ),
      se(),
    );
    assert.equal((dated(r, "2026-11-29") as { mm: number }).mm, 0);
  });
  it("LastUpdatedText removed → date; with MST instead of PST → schema; a weekday-less, year-less form → date", () => {
    fails(
      jp.parse(
        edited(s.raw, (t) =>
          replaceOnce(t, ',"LastUpdatedText":"Updated November 29, 2026 at 8:13 AM PST"', ""),
        ),
        se(),
      ),
      "date",
    );
    fails(
      jp.parse(
        edited(s.raw, (t) =>
          replaceOnce(
            t,
            '"LastUpdatedText":"Updated November 29, 2026 at 8:13 AM PST"',
            '"LastUpdatedText":"Updated November 29, 2026 at 8:13 AM MST"',
          ),
        ),
        se(),
      ),
      "schema",
    );
    fails(
      jp.parse(
        edited(s.raw, (t) =>
          replaceOnce(
            t,
            '"LastUpdatedText":"Updated November 29, 2026 at 8:13 AM PST"',
            '"LastUpdatedText":"Updated 8:13 AM"',
          ),
        ),
        se(),
      ),
      "date",
    );
  });
  it("the UA stub page Vail serves to other user agents (HTTP 200, no data) → schema", () => {
    const stub = synthetic(
      "<html><head><title>Request Rejected</title></head><body>The system cannot process your request.<br><br>Please contact support with this support ID: 1234567890</body></html>",
      "text/html",
      { fetched_at_ms: s.raw.fetched_at_ms },
    );
    fails(jp.parse(stub, se()), "schema");
  });
  it("Stevens read more than 48 h after its 29 Nov 08:13 stamp → date", () => {
    fails(jp.parse(shifted(s.raw, 17 * HOUR), se()), "date");
  });
  it("the Whistler window catches the value when the stamp is in it (stamp window 00:00–23:59); the recorded PST stamp is a schema error", () => {
    const wide = withReport(we(), { stamp_window: ["00:00", "23:59"] });
    fails(jp.parse(w.raw, wide), "schema");
    for (const z of ["MST", "PDT"])
      assert.deepEqual(jp.parse(whistlerAs(`November 30, 2026 at 2:01 PM ${z}`), wide), {
        ok: true,
        days: [
          {
            day: "2026-11-30",
            mm: 25,
            final: true,
            stamp: `Updated November 30, 2026 at 2:01 PM ${z}`,
          },
        ],
        stamp: `Updated November 30, 2026 at 2:01 PM ${z}`,
      });
  });
});

describe("json-path@1 drift on the real Alta page (100)", () => {
  const a = recorded("alta-report");
  const e = () => resortEntry("alta-report");
  it("window.Alta twice → schema; renamed → schema", () => {
    fails(
      jp.parse(
        edited(a.raw, (t) =>
          replaceOnce(t, "<script>window.Alta = ", "<script>window.Alta = {};window.Alta = "),
        ),
        e(),
      ),
      "schema",
    );
    fails(
      jp.parse(
        edited(a.raw, (t) => replaceOnce(t, "window.Alta = ", "window.AltaData = ")),
        e(),
      ),
      "schema",
    );
  });
  it("history renamed → schema; a duplicated row → date; new_snow as a string → schema", () => {
    fails(
      jp.parse(
        edited(a.raw, (t) => replaceOnce(t, '"history":[', '"days":[')),
        e(),
      ),
      "schema",
    );
    fails(
      jp.parse(
        edited(a.raw, (t) =>
          replaceOnce(
            t,
            '{"id":20054549,',
            '{"id":20054549,"season":20262027,"reported_at":"2026-11-29","new_snow":0},{"id":20054549,',
          ),
        ),
        e(),
      ),
      "date",
    );
    fails(
      jp.parse(
        edited(a.raw, (t) =>
          replaceOnce(
            t,
            '"reported_at":"2026-11-28","new_snow":4',
            '"reported_at":"2026-11-28","new_snow":"4"',
          ),
        ),
        e(),
      ),
      "schema",
    );
  });
  it("the 28 Nov row re-dated to 29 Nov → date (duplicate day)", () => {
    fails(
      jp.parse(
        edited(a.raw, (t) =>
          replaceOnce(t, '"reported_at":"2026-11-28"', '"reported_at":"2026-11-29"'),
        ),
        e(),
      ),
      "date",
    );
  });
  it("a row deleted leaves its day absent, never 0", () => {
    const r = jp.parse(
      edited(a.raw, (t) => {
        const i = t.indexOf('{"id":20054548,');
        const j = t.indexOf("},", i) + 2;
        return t.slice(0, i) + t.slice(j);
      }),
      e(),
    );
    if (!r.ok) assert.fail(JSON.stringify(r));
    assert.deepEqual(
      r.days.find((d) => d.day === "2026-11-28"),
      { day: "2026-11-28", missing: true, reason: "absent" },
    );
  });
  it("the page cut inside the object → schema", () => {
    const text = Buffer.from(a.raw.body).toString("utf8");
    const cut = text.indexOf('"monthlySnowTotals"');
    fails(
      jp.parse(
        synthetic(text.slice(0, cut), "text/html", { fetched_at_ms: a.raw.fetched_at_ms }),
        e(),
      ),
      "schema",
    );
  });
  it("a series result never depends on fetched_at_ms (rows carry their own dates)", () => {
    assert.deepEqual(jp.parse(shifted(a.raw, 400 * 24 * HOUR), e()), jp.parse(a.raw, e()));
  });
  it("the Alta entry with the history path changed to a single object → schema", () => {
    const x = structuredClone(e().parser!.extract);
    x["rows"] = "$.weather.snowfall";
    fails(jp.parse(a.raw, withExtract(e(), x)), "schema");
  });
});
