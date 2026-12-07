// The common R2b battery (TEST-CONTRACT.md "Milestone R2b", "Common rules"), run once per resort-page engine
// (json-path@1, html-fields@1, text-regex@1) on a synthetic page that has one value and one update stamp:
// engine shape and parser id (§3.3), extract refusals, the entry checks (§3.9 report.field / report.stamp,
// encoding), the response checks (status, content type, charset, empty, UTF-8), the value rules (§3.7 units,
// markers, strictness, bounds; missing is never 0, O3), fail closed (O4), the rolling-report mapping through the
// stamp window (§3.4 item 2, its edges, the 10-minute future and 48-hour stale guards, a missing stamp), the
// D20 date-only kind, O23 (manual entries) and purity (§3.3, O5). Engine-specific selectors, real pages and
// drift live in each engine's own test file.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DayValue, EngineDef, ParseResult, RawResponse } from "../../src/adapter.ts";
import { ENGINES, isParserDrift, parserFor } from "../../src/adapter.ts";
import type { Engine, SourceEntry } from "../../src/sources.ts";
import { HOUR, MINUTE, synthetic, T_FETCH, testResort } from "./readers-r2b.ts";

export interface EngineModule {
  ENGINE: string;
  engine: EngineDef;
  parse: (raw: RawResponse, entry: SourceEntry) => ParseResult;
}

export interface R2bHarness {
  label: Engine;
  mod: EngineModule;
  /** The synthetic extract: value + stamp (format "YYYY-MM-DD HH:mm"), nothing else. */
  extract: Record<string, unknown>;
  /** Its canonical JSON written out by hand (keys sorted at every level, no whitespace). */
  extractJson: string;
  /** The same extract with the stamp format replaced (for the D20 date-only cases). */
  withFormat: (format: string) => Record<string, unknown>;
  badExtracts: unknown[];
  okContentTypes: string[];
  badContentTypes: string[];
  /** A page whose value text is `value` and whose stamp text is `stamp` (null: no stamp element at all). */
  doc: (value: string, stamp: string | null) => string;
  /** html: the reader collapses ASCII whitespace at the ends of a text, so those no-trim cases do not apply. */
  collapsesWhitespace?: boolean;
}

export const sha12 = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

/** ok with exactly one dated value for `day`. */
export function dated(res: ParseResult, day: string): DayValue {
  if (!res.ok) assert.fail(`expected ok, got ${JSON.stringify(res)}`);
  assert.equal("intraday" in res, false, "not intraday");
  assert.equal("undated" in res, false, "not undated");
  assert.equal(res.days.length, 1, JSON.stringify(res.days));
  const v = res.days[0]!;
  assert.equal(v.day, day);
  return v;
}

export function fails(res: ParseResult, kind: string, what = ""): void {
  if (res.ok) assert.fail(`expected ${kind}, got ok ${what}: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(res.error, kind, `${what}: ${res.detail}`);
  assert.equal(typeof res.detail, "string");
  assert.equal("days" in res, false, "a failed parse carries no values (O4)");
  assert.equal(isParserDrift(res), kind !== "http");
}

export function intraday(res: ParseResult, stamp: string): void {
  assert.deepEqual(res, { ok: true, days: [], intraday: true, stamp });
}

export function undatedRes(res: ParseResult, stamp: string): void {
  assert.deepEqual(res, { ok: true, days: [], undated: true, stamp });
}

const STAMP = "2026-11-30 07:15"; // 14:15Z, 45 min before T_FETCH
const DAY = "2026-11-30";

export function r2bConformance(h: R2bHarness): void {
  const { mod } = h;
  const entry = (over: Partial<SourceEntry> = {}): SourceEntry =>
    testResort(h.label, structuredClone(h.extract), over);
  const media = (h.okContentTypes[0] ?? "").split(";")[0]!;
  const page = (
    value: string,
    stamp: string | null = STAMP,
    over: Partial<Omit<RawResponse, "body">> = {},
  ): RawResponse => synthetic(h.doc(value, stamp), media, over);
  const one = (value: string, e = entry()): ParseResult => mod.parse(page(value), e);
  const both = (raw: RawResponse, e: SourceEntry): ParseResult[] => [
    mod.parse(raw, e),
    mod.engine.create(e.parser!.extract).parse(e, [raw]),
  ];
  const valueOf = (res: ParseResult): DayValue => dated(res, DAY);

  describe(`${h.label}: engine (R2b common)`, () => {
    it("ENGINE, engine.engine and the registry agree", () => {
      assert.equal(mod.ENGINE, h.label);
      assert.equal(mod.engine.engine, h.label);
      assert.equal(ENGINES.get(h.label), mod.engine);
    });

    it("id = engine # sha256(canonical extract)[0:12]; parserFor agrees", () => {
      assert.equal(JSON.stringify(JSON.parse(h.extractJson)), h.extractJson);
      const p = mod.engine.create(structuredClone(h.extract));
      assert.equal(p.id, `${h.label}#${sha12(h.extractJson)}`);
      assert.equal(parserFor(entry())?.id, p.id);
    });

    it("a different extract is a different parser id (§3.3: the spec is hashed)", () => {
      const a = mod.engine.create(structuredClone(h.extract)).id;
      const b = mod.engine.create(h.withFormat("YYYY-MM-DD H:mm")).id;
      assert.notEqual(a, b);
    });

    it("requests = the entry's endpoint, whatever the dates", () => {
      const p = mod.engine.create(structuredClone(h.extract));
      const e = entry();
      assert.deepEqual(p.requests(e, "2026-11-01", "2026-11-30"), [{ url: e.endpoint }]);
      assert.deepEqual(p.requests(e, "2027-01-01", "2027-01-01"), [{ url: e.endpoint }]);
    });

    const generic: unknown[] = [
      {},
      { ...h.extract, extra: 1 },
      { stamp: h.extract["stamp"] },
      { value: h.extract["value"] },
      { ...h.extract, value: "x" },
      { ...h.extract, value: null },
      { ...h.extract, stamp: [] },
      h.withFormat("HH:mm"), // time-only (D20)
      h.withFormat("[Updated] H:mm"), // time-only with a literal
      h.withFormat("YYYY-MM-DD HH:mm x"), // a letter that is no token
      h.withFormat("YYYY-MM-DD HH:mm:ss.SSS [UTC"), // unclosed [
      h.withFormat("YYYY-MM-DD hh:mm"), // 12-hour without A
      h.withFormat("YYYY-MM-DD HH:mm A"), // 24-hour with A
      h.withFormat(""),
      h.withFormat("MM/DD"), // neither full nor date-only (no year, no time)
    ];
    for (const bad of [...generic, ...h.badExtracts])
      it(`create refuses ${JSON.stringify(bad).slice(0, 160)}`, () => {
        assert.throws(() => mod.engine.create(bad as Record<string, unknown>), /extract/);
      });

    it("the module parse(raw, entry) equals Parser.parse(entry, [raw])", () => {
      const [a, b] = both(page("12"), entry());
      assert.deepEqual(a, b);
      assert.ok(a!.ok);
    });

    it("no response or two responses → format", () => {
      const p = mod.engine.create(structuredClone(h.extract));
      fails(p.parse(entry(), []), "format");
      fails(p.parse(entry(), [page("1"), page("1")]), "format");
    });

    it("the helper refuses an entry of another engine, or one whose extract create refuses", () => {
      const other = entry();
      other.parser = { engine: "meteoswiss-nime@1", extract: { field: "hns000d0" } };
      fails(mod.parse(page("1"), other), "schema");
      const bad = entry();
      bad.parser = { engine: h.label, extract: { nonsense: true } };
      const r = mod.parse(page("1"), bad);
      fails(r, "schema");
      if (!r.ok) assert.match(r.detail, /extract/);
    });
  });

  describe(`${h.label}: one rolling value, dated by its stamp (§3.4 item 2)`, () => {
    it("value and stamp → the measuring day of the stamp's local date, with the stamp as printed", () => {
      const res = one("12");
      assert.deepEqual(res, {
        ok: true,
        days: [{ day: DAY, mm: 120, final: true, stamp: STAMP }],
        stamp: STAMP,
      });
    });

    const cm: [string, number][] = [
      ["0", 0],
      ["12.5", 125],
      ["0.1", 1],
      ["0.04", 0],
      ["0.5", 5],
      ["33.333", 333],
      ["7", 70],
      ["150", 1500],
    ];
    for (const [v, mm] of cm)
      it(`cm ${v} → ${mm} mm (exact, rounded down once)`, () => {
        assert.deepEqual(valueOf(one(v)), { day: DAY, mm, final: true, stamp: STAMP });
      });

    const inch: [string, number][] = [
      ["0", 0],
      ["3.5", 88],
      ["0.1", 2],
      ["1", 25],
      ["0.04", 1],
      ["11.5", 292],
      ["9.5", 241],
    ];
    for (const [v, mm] of inch)
      it(`in ${v} → ${mm} mm`, () => {
        assert.deepEqual(valueOf(one(v, entry({ units: "in" }))), {
          day: DAY,
          mm,
          final: true,
          stamp: STAMP,
        });
      });

    it("m and mm entries", () => {
      assert.equal((valueOf(one("0.25", entry({ units: "m" }))) as { mm: number }).mm, 250);
      assert.equal((valueOf(one("37", entry({ units: "mm" }))) as { mm: number }).mm, 37);
    });

    it("decimal_comma: 12,5 → 125, and then 12.5 → format", () => {
      const e = entry({ decimal_comma: true });
      assert.equal((valueOf(one("12,5", e)) as { mm: number }).mm, 125);
      fails(one("12.5", e), "format");
      fails(one("12,5"), "format");
    });
  });

  describe(`${h.label}: markers and missing (§3.3 missing is not zero, §3.7, O3)`, () => {
    const markers = { zero: ["--"], trace: ["T"], missing: ["", "n/a"], not_final: ["prov"] };
    const e = (): SourceEntry => entry({ markers: structuredClone(markers) });

    it('"" → missing blank, never 0', () => {
      const v = valueOf(one("", e()));
      assert.deepEqual(v, { day: DAY, missing: true, reason: "blank" });
      assert.equal("mm" in v, false);
      const res = one("", e());
      assert.ok(res.ok);
      assert.equal(res.stamp, STAMP);
    });
    it("another missing marker → not_measured", () => {
      assert.deepEqual(valueOf(one("n/a", e())), {
        day: DAY,
        missing: true,
        reason: "not_measured",
      });
    });
    it("a not_final marker → missing flagged", () => {
      assert.deepEqual(valueOf(one("prov", e())), { day: DAY, missing: true, reason: "flagged" });
    });
    it("zero and trace markers → 0 mm, final", () => {
      for (const z of ["--", "T"])
        assert.deepEqual(valueOf(one(z, e())), { day: DAY, mm: 0, final: true, stamp: STAMP }, z);
    });
    it("markers are exact: 'N/A', 't', '-' are not markers → format", () => {
      for (const v of ["N/A", "t", "-", "—"]) fails(one(v, e()), "format", v);
    });
    it('without "" among the missing markers an empty value → format', () => {
      fails(
        one("", entry({ markers: { zero: [], trace: [], missing: [], not_final: [] } })),
        "format",
      );
    });
  });

  describe(`${h.label}: strict numbers (§3.7, R1/R2a review additions)`, () => {
    const ws =
      h.collapsesWhitespace === true ? [" 5", "5 ", "5　"] : [" 5", "5 ", "\t5", "5\t", " ", " 5"];
    for (const v of ws)
      it(`no trimming: ${JSON.stringify(v)} → format`, () => {
        fails(one(v), "format", v);
      });
    for (const v of ["00", "05", "007", "01.5", "00.5"])
      it(`no leading zeros: ${v} → format`, () => {
        fails(one(v), "format", v);
      });
    for (const v of [
      "abc",
      "1.2345",
      "1234567",
      "1e2",
      ".5",
      "5.",
      "+5",
      "0x10",
      "10-15",
      "5+",
      "１２",
      "1 000",
      "12cm",
      "12 cm",
      "null",
      "-",
    ])
      it(`value ${JSON.stringify(v)} → format`, () => {
        fails(one(v), "format", v);
      });
    for (const v of ["-2", "-0.5", "-12.5"])
      it(`negative ${v} → range`, () => {
        fails(one(v), "range", v);
      });
    it("max_daily_mm: exactly the bound is fine, above it → range", () => {
      const e = entry({ max_daily_mm: 300 });
      assert.equal((valueOf(one("30", e)) as { mm: number }).mm, 300);
      fails(one("30.1", e), "range");
      fails(one("2001", entry({ units: "mm" })), "range");
    });
    it("an afternoon (intraday) page still fails closed on a bad value", () => {
      fails(
        mod.parse(
          page("x", "2026-11-30 14:00", { fetched_at_ms: Date.parse("2026-11-30T22:00:00Z") }),
          entry(),
        ),
        "format",
      );
      fails(
        mod.parse(
          page("-1", "2026-11-30 14:00", { fetched_at_ms: Date.parse("2026-11-30T22:00:00Z") }),
          entry(),
        ),
        "range",
      );
    });
  });

  describe(`${h.label}: the stamp window and its edges (§3.4 items 2 and 4, §12.3 item 6)`, () => {
    const at = (stamp: string, fetched: string, value = "4", e = entry()): ParseResult =>
      mod.parse(page(value, stamp, { fetched_at_ms: Date.parse(fetched) }), e);

    it("05:00 (window start, inclusive) → that day", () => {
      dated(at("2026-11-30 05:00", "2026-11-30T15:00:00Z"), DAY);
    });
    it("10:59 → that day; 11:00 (window end, exclusive) → intraday, the stamp kept", () => {
      dated(at("2026-11-30 10:59", "2026-11-30T18:00:00Z"), DAY);
      intraday(at("2026-11-30 11:00", "2026-11-30T18:00:00Z"), "2026-11-30 11:00");
    });
    it("04:59 → intraday (e.g. a late-night update)", () => {
      intraday(at("2026-11-30 04:59", "2026-11-30T15:00:00Z"), "2026-11-30 04:59");
    });
    it("an afternoon 'since 08:00' update → intraday, never a value", () => {
      intraday(at("2026-11-30 14:01", "2026-11-30T23:00:00Z", "3"), "2026-11-30 14:01");
    });
    it("report.stamp_window is the entry's: 02:00–11:00 takes 03:54", () => {
      const e = entry();
      e.report = { ...e.report!, stamp_window: ["02:00", "11:00"] };
      dated(at("2026-11-30 03:54", "2026-11-30T12:00:00Z", "4", e), DAY);
      intraday(at("2026-11-30 03:54", "2026-11-30T12:00:00Z"), "2026-11-30 03:54");
    });
    it("the stamp is read in report.tz (Asia/Tokyo here), never the fetch time", () => {
      const e = entry({
        tz: "Asia/Tokyo",
        day: { tz: "Asia/Tokyo", ends_at: "07:30", label: "end" },
      });
      e.report = { ...e.report!, tz: "Asia/Tokyo" };
      // 2026-12-01 07:10 JST = 2026-11-30T22:10Z; fetched 22:30Z (still 30 Nov in UTC)
      dated(at("2026-12-01 07:10", "2026-11-30T22:30:00Z", "1", e), "2026-12-01");
    });
    it("a stamp exactly 10 minutes ahead of fetched_at is fine; 1 ms more → date (future)", () => {
      dated(at("2026-11-30 07:15", "2026-11-30T14:05:00Z"), DAY);
      const r = at("2026-11-30 07:15", "2026-11-30T14:04:59.999Z");
      fails(r, "date");
      if (!r.ok) assert.match(r.detail, /future/);
    });
    it("a stamp exactly 48 h old is fine; 1 ms older → date (stale_stamp)", () => {
      dated(at("2026-11-30 07:15", "2026-12-02T14:15:00Z"), DAY);
      const r = at("2026-11-30 07:15", "2026-12-02T14:15:00.001Z");
      fails(r, "date");
      if (!r.ok) assert.match(r.detail, /^stale_stamp:/);
    });
    it("a stale page fails even when its value is fine (Kaimaktsalan trap, §3.4 item 4)", () => {
      fails(at("2026-11-25 07:15", "2026-11-30T15:00:00Z"), "date");
    });
    it("no stamp at all → date", () => {
      fails(mod.parse(page("4", null), entry()), "date");
    });
    const badStamps = [
      "07:15",
      "Nov 30 07:15",
      "2026-11-30",
      "2026-11-30T07:15",
      "yesterday",
      "",
      "2026-11-30 07:15",
    ];
    // html collapses ASCII whitespace in a text, so these two are the same stamp there
    if (h.collapsesWhitespace !== true) badStamps.push("2026-11-30  07:15", "2026-11-30 07:15 ");
    for (const s of badStamps)
      it(`a stamp not in the declared format (${JSON.stringify(s)}) → date`, () => {
        fails(mod.parse(page("4", s), entry()), "date", s);
      });
    for (const s of [
      "2026-13-01 07:15",
      "2026-02-30 07:15",
      "2026-11-31 07:15",
      "2026-11-30 24:00",
      "2026-11-30 07:60",
      "2101-11-30 07:15",
    ])
      it(`an impossible stamp ${s} → date`, () => {
        fails(at(s, "2026-11-30T15:00:00Z"), "date", s);
      });
    it("the stamp window outlives the fetch: a 31 h old morning stamp still dates its own day", () => {
      dated(at("2026-11-29 08:13", "2026-11-30T23:23:00Z"), "2026-11-29");
    });
  });

  describe(`${h.label}: entry checks (§3.9 report keys, encoding)`, () => {
    const res = (e: SourceEntry): ParseResult[] => both(page("1"), e);
    it("the standard entry parses", () => {
      for (const r of res(entry())) assert.ok(r.ok);
    });
    it("encoding other than utf8 → schema", () => {
      for (const enc of ["latin1", "shift_jis", "UTF8"])
        for (const r of res(entry({ encoding: enc }))) fails(r, "schema", enc);
    });
    it("no report block → schema", () => {
      const e = entry();
      delete e.report;
      for (const r of res(e)) fails(r, "schema");
    });
    type Report = NonNullable<SourceEntry["report"]>;
    const reportCases: [string, (r: Report) => void][] = [
      ["field names the stamp key", (r) => (r.field = "stamp")],
      ["stamp names the value key", (r) => (r.stamp = "value")],
      ["no field", (r) => delete r.field],
      ["no stamp", (r) => delete r.stamp],
    ];
    for (const [what, edit] of reportCases)
      it(`report.field must be "value" and report.stamp "stamp": ${what} → schema`, () => {
        const e = entry();
        e.report = { ...e.report! };
        edit(e.report);
        for (const r of res(e)) fails(r, "schema", what);
      });
    it("day.label start → schema (a rolling report labels the day that ends at ends_at)", () => {
      for (const r of res(
        entry({ day: { tz: "America/Denver", ends_at: "06:00", label: "start" } }),
      ))
        fails(r, "schema");
    });
    it("a full entry without a stamp window, or with start ≥ end → schema", () => {
      for (const w of [undefined, ["11:00", "05:00"], ["05:00", "05:00"]] as const) {
        const e = entry();
        e.report = { ...e.report! };
        if (w === undefined) delete e.report.stamp_window;
        else e.report.stamp_window = [w[0], w[1]];
        for (const r of res(e)) fails(r, "schema", String(w));
      }
    });
    it("report.tz absent → the entry's tz", () => {
      const e = entry();
      delete e.report!.tz;
      dated(mod.parse(page("1"), e), DAY);
    });
  });

  describe(`${h.label}: D20 date-only stamps (§3.4 item 3a)`, () => {
    const dateOnly = (over: Partial<SourceEntry> = {}): SourceEntry => {
      const e = testResort(h.label, h.withFormat("YYYY-MM-DD"), over);
      e.report = { ...e.report!, stamp_kind: "date-only" };
      return e;
    };
    const at = (stamp: string, fetched: string, e = dateOnly()): ParseResult =>
      mod.parse(page("5", stamp, { fetched_at_ms: Date.parse(fetched) }), e);
    it("the printed date on the local fetch date → that day", () => {
      assert.deepEqual(at("2026-11-30", "2026-11-30T15:00:00Z"), {
        ok: true,
        days: [{ day: "2026-11-30", mm: 50, final: true, stamp: "2026-11-30" }],
        stamp: "2026-11-30",
      });
    });
    it("one day before the local fetch date → that day; two days → date (stale_stamp)", () => {
      dated(at("2026-11-29", "2026-11-30T15:00:00Z"), "2026-11-29");
      const r = at("2026-11-28", "2026-11-30T15:00:00Z");
      fails(r, "date");
      if (!r.ok) assert.match(r.detail, /^stale_stamp:/);
    });
    it("a date after the local fetch date → date (local: 06:00Z is still 29 Nov in Denver)", () => {
      fails(at("2026-11-30", "2026-11-30T06:00:00Z"), "date");
      fails(at("2026-12-01", "2026-11-30T15:00:00Z"), "date");
    });
    it("a date-only stamp on a full entry, or a full format on a date-only entry → schema", () => {
      const full = testResort(h.label, h.withFormat("YYYY-MM-DD"));
      fails(mod.parse(page("5", "2026-11-30"), full), "schema");
      const e = entry();
      e.report = { ...e.report!, stamp_kind: "date-only" };
      fails(mod.parse(page("5", STAMP), e), "schema");
    });
  });

  describe(`${h.label}: response checks (§3.3 fail closed, §3.6)`, () => {
    for (const status of [404, 500, 503, 304, 204, 429, 301])
      it(`status ${status} → http`, () => {
        fails(mod.parse(page("1", STAMP, { status }), entry()), "http");
      });
    it("accepted content types", () => {
      for (const ct of h.okContentTypes)
        assert.ok(mod.parse(page("1", STAMP, { headers: { "content-type": ct } }), entry()).ok, ct);
    });
    it("another content type, or none → schema", () => {
      for (const ct of [...h.badContentTypes, ""])
        fails(
          mod.parse(page("1", STAMP, { headers: { "content-type": ct } }), entry()),
          "schema",
          ct,
        );
      fails(mod.parse(page("1", STAMP, { headers: {} }), entry()), "schema");
    });
    it("a charset other than utf-8 → schema", () => {
      for (const cs of ["iso-8859-1", "shift_jis", "utf-16"])
        fails(
          mod.parse(
            page("1", STAMP, { headers: { "content-type": `${media}; charset=${cs}` } }),
            entry(),
          ),
          "schema",
          cs,
        );
    });
    it("zero bytes → empty", () => {
      fails(mod.parse(synthetic(new Uint8Array(0), media), entry()), "empty");
    });
    it("invalid UTF-8 → schema; one leading BOM is fine", () => {
      const good = Buffer.from(h.doc("1", STAMP), "utf8");
      const broken = Buffer.concat([good, Buffer.from([0xff, 0xfe, 0x80])]);
      fails(mod.parse(synthetic(new Uint8Array(broken), media), entry()), "schema");
      const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]);
      dated(mod.parse(synthetic(new Uint8Array(bom), media), entry()), DAY);
    });
    it("a bot-challenge or error page in the right content type → schema, not a value", () => {
      const challenge =
        media === "text/plain"
          ? "Just a moment...\nChecking your browser before accessing the site.\n"
          : media === "application/json"
            ? '{"error":"The system cannot process your request","support_id":"1234"}'
            : "<html><head><title>Just a moment...</title></head><body><p>The system cannot process your request.</p></body></html>";
      fails(mod.parse(synthetic(challenge, media), entry()), "schema");
    });
  });

  describe(`${h.label}: O23, the module parse(raw, entry) refuses a manual entry`, () => {
    it("manual → schema naming manual; Parser.parse ignores settlement", () => {
      const manual = entry({ settlement: "manual" });
      const extract = structuredClone(manual.parser!.extract);
      delete manual.parser;
      const r = mod.parse(page("1"), manual);
      if (r.ok) assert.fail("a manual entry was parsed");
      assert.equal(r.error, "schema");
      assert.match(r.detail, /manual/);
      assert.deepEqual(
        mod.engine.create(extract).parse(manual, [page("1")]),
        mod.parse(page("1"), entry()),
      );
    });
  });

  describe(`${h.label}: purity and determinism (§3.3, O5)`, () => {
    it("same bytes and fetched_at → same result, whatever the URL", () => {
      const a = mod.parse(page("4"), entry());
      const b = mod.parse(
        page("4", STAMP, {
          url: "https://other.example.org/a",
          final_url: "https://other.example.org/b",
        }),
        entry(),
      );
      assert.deepEqual(a, b);
      assert.ok(a.ok);
    });
    it("fetched_at_ms matters only through the stamp rules (a few minutes later: same value)", () => {
      const a = mod.parse(page("4", STAMP, { fetched_at_ms: T_FETCH }), entry());
      const b = mod.parse(
        page("4", STAMP, { fetched_at_ms: T_FETCH + 5 * MINUTE + HOUR }),
        entry(),
      );
      assert.deepEqual(a, b);
    });
    it("the input is not mutated", () => {
      const raw = page("4");
      const before = Buffer.from(raw.body);
      const e = entry();
      const json = JSON.stringify(e);
      const extract = JSON.stringify(h.extract);
      mod.parse(raw, e);
      mod.engine.create(e.parser!.extract).parse(e, [raw]);
      assert.deepEqual(Buffer.from(raw.body), before);
      assert.equal(JSON.stringify(e), json);
      assert.equal(JSON.stringify(h.extract), extract);
    });
    it("the result does not depend on process.env.TZ", () => {
      const saved = process.env.TZ;
      try {
        process.env.TZ = "Pacific/Kiritimati";
        const a = mod.parse(page("4"), entry());
        process.env.TZ = "America/Adak";
        const b = mod.parse(page("4"), entry());
        assert.deepEqual(a, b);
        assert.ok(a.ok);
      } finally {
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      }
    });
  });
}
