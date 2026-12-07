// The common R2a battery (TEST-CONTRACT.md "Milestone R2a", "Common rules"), run once per national-station
// engine: engine shape and parser id (§3.3), the D21 per-network entry checks (§3.1 rule 1: network,
// pinned host, the one field), units and markers (§3.7), the R1-review strictness and date bounds, fail
// closed for the whole response (§3.6, O4), missing is never 0 (O3), the module helper refuses manual
// entries (O23), and purity (O5). Engine-specific drift, markers and backtests live in each engine's own
// test files.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DayValue, EngineDef, ParseResult, RawResponse } from "../../src/adapter.ts";
import { ENGINES, isParserDrift, parserFor } from "../../src/adapter.ts";
import type { MeasuringDay } from "../../src/days.ts";
import type { Network, SourceEntry } from "../../src/sources.ts";
import { rawResponse } from "./readers.ts";
import { addDays } from "./readers-r2a.ts";

type Reason = "blank" | "not_measured" | "absent" | "flagged";
type Rows = [string, string][];

export interface EngineModule {
  ENGINE: string;
  engine: EngineDef;
  parse: (raw: RawResponse, entry: SourceEntry) => ParseResult;
}

export interface Harness {
  label: string;
  mod: EngineModule;
  extract: Record<string, unknown>;
  /** The canonical JSON of `extract`, written out by hand (keys sorted, no whitespace). */
  extractJson: string;
  badExtracts: Record<string, unknown>[];
  network: Network;
  unit: "cm" | "in";
  entry: (over?: Partial<SourceEntry>) => SourceEntry;
  /** Same network and endpoint form, another station: the body's station anchor no longer matches. */
  wrongStation: () => SourceEntry;
  /** A valid response whose rows are `[YYYY-MM-DD, value cell]` (JMA: all in one month). */
  response: (rows: Rows, over?: Partial<Omit<RawResponse, "body">>) => RawResponse;
  headers: Record<string, string>;
  okContentTypes: string[];
  badContentTypes: string[];
  /** false for JMA: one response is one calendar month, so arbitrary date sequences cannot be built. */
  freeDates: boolean;
  /** First date of synthetic bodies (JMA: the 1st of a 31-day month). */
  date0: string;
  zeroCells: string[];
  missingCells: [string, Reason][];
  badMarkers: SourceEntry["markers"][];
  badEncodings: string[];
  badDays: MeasuringDay[];
  badEndpoints: string[];
  /** An entry bound where `at` converts to exactly `max` mm and `over` to `max + 1` or more. */
  maxCase: { max: number; at: string; over: string };
  /**
   * JMA (R2a review): the page's title month must equal the month requested in `raw.url`, so only
   * `final_url` and `fetched_at_ms` may vary freely; for the others the whole URL does not matter.
   */
  urlSensitive?: boolean;
}

const OTHER_NETWORKS: Network[] = [
  "meteoswiss",
  "geosphere",
  "meteofrance",
  "jma",
  "noaa-acis",
  "eccc",
];
const UNITS = ["mm", "cm", "m", "in"] as const;

const sha12 = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

export function okDays(res: ParseResult): DayValue[] {
  if (!res.ok) assert.fail(`expected ok, got ${JSON.stringify(res)}`);
  assert.equal("undated" in res, false);
  return res.days;
}

export function fails(res: ParseResult, kind: string, what = ""): void {
  if (res.ok) assert.fail(`expected ${kind}, got ok ${what}: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(res.error, kind, `${what}: ${res.detail}`);
  assert.equal(typeof res.detail, "string");
  assert.equal("days" in res, false, "a failed parse carries no values (O4)");
  assert.equal(isParserDrift(res), kind !== "http");
}

export function dayOf(res: ParseResult, day: string): DayValue {
  const d = okDays(res).find((x) => x.day === day);
  assert.ok(d !== undefined, `no result for ${day}`);
  return d;
}

/** Days are strictly ascending and consecutive (absent days are filled in). */
export function assertConsecutive(days: DayValue[]): void {
  for (let i = 1; i < days.length; i++)
    assert.equal(days[i]!.day, addDays(days[i - 1]!.day, 1), `day ${i}`);
}

export function conformance(h: Harness): void {
  const { mod } = h;
  const E = h.entry();
  const d = (n: number): string => addDays(h.date0, n);
  const one = (cell: string, entry = E): ParseResult =>
    mod.parse(h.response([[h.date0, cell]]), entry);
  const both = (raw: RawResponse, entry: SourceEntry): ParseResult[] => [
    mod.parse(raw, entry),
    mod.engine.create(h.extract).parse(entry, [raw]),
  ];
  const GOOD = h.response([
    [d(0), "0"],
    [d(1), "12"],
    [d(2), "3"],
  ]);

  describe(`${h.label}: engine (R2a common)`, () => {
    it("ENGINE, engine.engine and the registry agree", () => {
      assert.equal(mod.ENGINE, h.label);
      assert.equal(mod.engine.engine, h.label);
      assert.equal(ENGINES.get(h.label), mod.engine);
    });

    it("create accepts exactly the one extract; id = engine # sha256(canonical extract)[0:12]", () => {
      const p = mod.engine.create(h.extract);
      assert.equal(p.id, `${h.label}#${sha12(h.extractJson)}`);
      const viaEntry = parserFor(E);
      assert.ok(viaEntry !== null);
      assert.equal(viaEntry.id, p.id);
    });

    const generic: Record<string, unknown>[] = [
      {},
      { ...h.extract, extra: "x" },
      { ...h.extract, field: "hns000d0" },
      { ...h.extract, field: [h.extract["field"]] },
      { value: h.extract["field"] },
    ];
    for (const bad of [...generic, ...h.badExtracts])
      it(`create refuses ${JSON.stringify(bad)}`, () => {
        assert.throws(() => mod.engine.create(bad), /extract/);
      });

    it("the module parse(raw, entry) equals Parser.parse(entry, [raw])", () => {
      const [a, b] = both(GOOD, E);
      assert.deepEqual(a, b);
      assert.ok(a!.ok);
    });

    it("no response → format", () => {
      fails(mod.engine.create(h.extract).parse(E, []), "format");
    });
  });

  describe(`${h.label}: values (§3.7, O3)`, () => {
    const conv: [string, number][] =
      h.unit === "cm"
        ? [
            ["0", 0],
            ["12.5", 125],
            ["0.1", 1],
            ["0.04", 0],
            ["0.5", 5],
            ["33.333", 333],
            ["7", 70],
          ]
        : [
            ["0", 0],
            ["3.5", 88],
            ["0.1", 2],
            ["1", 25],
            ["0.04", 1],
            ["11.5", 292],
            ["0.33", 8],
          ];
    it(`${h.unit} → whole mm, exact and rounded down once`, () => {
      const res = mod.parse(h.response(conv.map(([cell], i): [string, string] => [d(i), cell])), E);
      conv.forEach(([cell, mm], i) => {
        assert.deepEqual(dayOf(res, d(i)), { day: d(i), mm, final: true }, cell);
      });
    });

    it("values carry no stamp key; the printed date is the day label (O6)", () => {
      for (const v of okDays(mod.parse(GOOD, E))) assert.equal("stamp" in v, false);
      assert.deepEqual(dayOf(mod.parse(GOOD, E), d(1)), {
        day: d(1),
        mm: h.unit === "cm" ? 120 : 304,
        final: true,
      });
    });

    for (const z of h.zeroCells)
      it(`documented zero ${JSON.stringify(z)} → 0 mm, final`, () => {
        assert.deepEqual(dayOf(one(z), h.date0), { day: h.date0, mm: 0, final: true });
      });

    for (const [cell, reason] of h.missingCells)
      it(`${JSON.stringify(cell)} → missing (${reason}), never 0 (O3)`, () => {
        const v = dayOf(one(cell), h.date0);
        assert.deepEqual(v, { day: h.date0, missing: true, reason });
        assert.equal("mm" in v, false);
      });

    for (const v of [" 5", "5 ", "\t5", "5\t", " ", "0 ", " 5"])
      it(`no trimming: ${JSON.stringify(v)} → format`, () => {
        fails(one(v), "format", v);
      });

    for (const v of ["00", "05", "007", "01.5", "00.5", "000"])
      it(`no leading zeros: ${v} → format`, () => {
        fails(one(v), "format", v);
      });

    for (const v of [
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
      "10-15",
      "5+",
      "１２",
    ])
      it(`value ${JSON.stringify(v)} → format`, () => {
        fails(one(v), "format", v);
      });

    for (const v of ["-2", "-0.5", "-12.5"])
      it(`negative ${v} → range`, () => {
        fails(one(v), "range", v);
      });

    it("max_daily_mm: exactly the bound is fine, above it fails the whole response → range", () => {
      const e = h.entry({ max_daily_mm: h.maxCase.max });
      assert.deepEqual(dayOf(one(h.maxCase.at, e), h.date0), {
        day: h.date0,
        mm: h.maxCase.max,
        final: true,
      });
      fails(
        mod.parse(
          h.response([
            [d(0), "1"],
            [d(1), h.maxCase.over],
          ]),
          e,
        ),
        "range",
      );
    });

    it("one bad cell among good ones yields no values at all (O4)", () => {
      const good: Rows = Array.from({ length: 20 }, (_, i): [string, string] => [d(i), String(i)]);
      fails(mod.parse(h.response([...good, [d(20), "x"]]), E), "format");
      fails(mod.parse(h.response([[d(0), "x"], ...good.slice(1)]), E), "format");
      fails(mod.parse(h.response([...good, [d(20), "-3"]]), E), "range");
    });
  });

  if (h.freeDates)
    describe(`${h.label}: dates (R1 review additions)`, () => {
      it("a missing calendar day between rows is absent, never 0", () => {
        const days = okDays(
          mod.parse(
            h.response([
              [d(0), "5"],
              [d(3), "3"],
            ]),
            E,
          ),
        );
        const k = h.unit === "cm" ? 10 : 25;
        assert.deepEqual(days, [
          { day: d(0), mm: 5 * k + (h.unit === "in" ? 2 : 0), final: true },
          { day: d(1), missing: true, reason: "absent" },
          { day: d(2), missing: true, reason: "absent" },
          { day: d(3), mm: h.unit === "cm" ? 30 : 76, final: true },
        ]);
      });

      it("a duplicate date → date (never pick one of two values)", () => {
        fails(
          mod.parse(
            h.response([
              [d(0), "5"],
              [d(0), "5"],
            ]),
            E,
          ),
          "date",
        );
        fails(
          mod.parse(
            h.response([
              [d(0), "5"],
              [d(0), "9"],
            ]),
            E,
          ),
          "date",
        );
      });

      it("dates going backwards → date", () => {
        fails(
          mod.parse(
            h.response([
              [d(1), "5"],
              [d(0), "6"],
            ]),
            E,
          ),
          "date",
        );
      });

      it("leap days and year ends are real dates", () => {
        const days = okDays(
          mod.parse(
            h.response([
              ["2023-12-31", "1"],
              ["2024-01-01", "1"],
              ["2024-02-28", "1"],
              ["2024-02-29", "2"],
              ["2024-03-01", "3"],
            ]),
            E,
          ),
        );
        assert.equal(days[0]!.day, "2023-12-31");
        assert.equal(days[days.length - 1]!.day, "2024-03-01");
        assertConsecutive(days);
      });

      it("years outside 1900–2100 → date; the bounds themselves are fine", () => {
        for (const x of ["1899-12-31", "2101-01-01", "1000-01-01", "9999-12-31"])
          fails(mod.parse(h.response([[x, "1"]]), E), "date", x);
        assert.ok(mod.parse(h.response([["1900-01-01", "1"]]), E).ok);
        assert.ok(mod.parse(h.response([["2100-12-31", "1"]]), E).ok);
      });

      it("a gap of 400 days between rows is fine, 401 → date", () => {
        const a = "2020-01-01";
        const ok = mod.parse(
          h.response([
            [a, "1"],
            [addDays(a, 400), "2"],
          ]),
          E,
        );
        assert.equal(okDays(ok).length, 401);
        fails(
          mod.parse(
            h.response([
              [a, "1"],
              [addDays(a, 401), "2"],
            ]),
            E,
          ),
          "date",
        );
      });

      it("40,000 days per response are fine, 40,001 → date", () => {
        const first = "1950-01-01";
        const rows = (span: number): Rows => {
          const out: Rows = [];
          for (let k = 0; k < span - 1; k += 400) out.push([addDays(first, k), "0"]);
          out.push([addDays(first, span - 1), "0"]);
          return out;
        };
        const ok = mod.parse(h.response(rows(40_000)), E);
        assert.equal(okDays(ok).length, 40_000);
        fails(mod.parse(h.response(rows(40_001)), E), "date");
      });
    });

  describe(`${h.label}: response checks`, () => {
    for (const status of [404, 500, 503, 304, 204, 429])
      it(`status ${status} → http`, () => {
        fails(mod.parse(h.response([[d(0), "1"]], { status }), E), "http");
      });

    it("accepted content types", () => {
      for (const ct of h.okContentTypes)
        assert.ok(
          mod.parse(h.response([[d(0), "1"]], { headers: { "content-type": ct } }), E).ok,
          ct,
        );
    });

    it("another content type, or none → schema", () => {
      for (const ct of [...h.badContentTypes, ""])
        fails(
          mod.parse(h.response([[d(0), "1"]], { headers: { "content-type": ct } }), E),
          "schema",
          ct,
        );
      fails(mod.parse(h.response([[d(0), "1"]], { headers: {} }), E), "schema");
    });

    it("zero bytes → empty", () => {
      fails(mod.parse(rawResponse(new Uint8Array(0), { headers: h.headers }), E), "empty");
    });
  });

  describe(`${h.label}: D21 entry checks (§3.1 rule 1: network, pinned host, one field)`, () => {
    it("the standard entry parses", () => {
      for (const r of both(GOOD, E)) assert.ok(r.ok);
    });

    for (const n of OTHER_NETWORKS.filter((x) => x !== h.network))
      it(`station.network ${n} → schema`, () => {
        const e = h.entry();
        e.station = { ...e.station!, network: n };
        for (const r of both(GOOD, e)) fails(r, "schema", n);
      });

    it("no station block → schema", () => {
      const e = h.entry();
      delete e.station;
      for (const r of both(GOOD, e)) fails(r, "schema");
    });

    it("another station of the same network → schema (station anchor)", () => {
      for (const r of both(GOOD, h.wrongStation())) fails(r, "schema");
    });

    for (const url of [
      "https://example.org/data.csv",
      "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
      "https://snow-forecast.com/x",
      ...h.badEndpoints,
    ])
      it(`endpoint ${url} → schema`, () => {
        for (const r of both(GOOD, h.entry({ endpoint: url }))) fails(r, "schema", url);
      });

    for (const u of UNITS.filter((x) => x !== h.unit))
      it(`units ${u} → units`, () => {
        for (const r of both(GOOD, h.entry({ units: u }))) fails(r, "units", u);
      });

    for (const enc of h.badEncodings)
      it(`encoding ${enc} → schema`, () => {
        for (const r of both(GOOD, h.entry({ encoding: enc }))) fails(r, "schema", enc);
      });

    it("decimal_comma true → schema", () => {
      for (const r of both(GOOD, h.entry({ decimal_comma: true }))) fails(r, "schema");
    });

    for (const m of h.badMarkers)
      it(`markers ${JSON.stringify(m)} → schema`, () => {
        for (const r of both(GOOD, h.entry({ markers: m }))) fails(r, "schema");
      });

    for (const day of h.badDays)
      it(`day ${JSON.stringify(day)} → schema`, () => {
        for (const r of both(GOOD, h.entry({ day }))) fails(r, "schema");
      });
  });

  describe(`${h.label}: O23, the module parse(raw, entry) refuses a manual entry`, () => {
    it("manual → schema naming manual; Parser.parse ignores settlement", () => {
      const manual = h.entry({ settlement: "manual" });
      delete manual.parser;
      delete manual.fetch_at;
      const res = mod.parse(GOOD, manual);
      if (res.ok) assert.fail("a manual entry was parsed");
      assert.equal(res.error, "schema");
      assert.match(res.detail, /manual/);
      assert.deepEqual(mod.engine.create(h.extract).parse(manual, [GOOD]), mod.parse(GOOD, E));
    });
  });

  describe(`${h.label}: purity and determinism (§3.3, O5)`, () => {
    it("same bytes → same result, whatever fetched_at_ms or URL", () => {
      const a = mod.parse(h.response([[d(0), "4"]], { fetched_at_ms: 0 }), E);
      const b = mod.parse(
        h.response([[d(0), "4"]], { fetched_at_ms: Date.parse("2099-01-01T00:00:00Z") }),
        E,
      );
      const c = mod.parse(
        h.response(
          [[d(0), "4"]],
          h.urlSensitive === true
            ? { final_url: "https://example.org/b" }
            : { url: "https://example.org/a", final_url: "https://example.org/b" },
        ),
        E,
      );
      assert.deepEqual(a, b);
      assert.deepEqual(a, c);
      assert.ok(a.ok);
    });

    it("the input is not mutated", () => {
      const raw = h.response([[d(0), "4"]]);
      const before = Buffer.from(raw.body);
      const entry = h.entry();
      const json = JSON.stringify(entry);
      mod.parse(raw, entry);
      assert.deepEqual(Buffer.from(raw.body), before);
      assert.equal(JSON.stringify(entry), json);
    });

    it("the result does not depend on process.env.TZ", () => {
      const saved = process.env.TZ;
      try {
        process.env.TZ = "Pacific/Kiritimati";
        const a = mod.parse(GOOD, E);
        process.env.TZ = "America/Adak";
        const b = mod.parse(GOOD, E);
        assert.deepEqual(a, b);
        assert.ok(a.ok);
      } finally {
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      }
    });
  });
}
