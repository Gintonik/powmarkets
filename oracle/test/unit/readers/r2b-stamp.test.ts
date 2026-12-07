// TEST-CONTRACT.md "Milestone R2b", "Stamps": docs/oracle.md §3.4 items 2–5 (dated values, the stamp window,
// the 10-minute future and 48-hour stale guards, year completion within 48 h), D20 (time-only refused,
// date-only kind), §12.3 item 6 (stamp windows at their edges, DST weeks). The update stamps the resort pages
// print, in the exact forms seen on the recorded pages (Vail LastUpdatedText, Jackson ISO, the Powdr
// Published Date, Grand Hirafu, Sapporo Teine, Snowbasin, Wolf Creek, Lake Louise, Tomamu).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  STAMP_FUTURE_MS,
  STAMP_MAX_AGE_MS,
  ZONE_ABBREVIATIONS,
  checkStampFormat,
  stampDay,
  stampInstantMs,
  type StampOutcome,
} from "../../../src/engines/common.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { testResort } from "../../helpers/readers-r2b.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

function entry(
  tz: string,
  window: [string, string] | null = ["05:00", "11:00"],
  kind: "full" | "date-only" = "full",
  reportTz: string | null = tz,
): SourceEntry {
  const e = testResort("json-path@1", {}, { tz, day: { tz, ends_at: "06:00", label: "end" } });
  e.report = { field: "value", stamp: "stamp", stamp_kind: kind };
  if (reportTz !== null) e.report.tz = reportTz;
  if (window !== null) e.report.stamp_window = window;
  return e;
}
const at = (iso: string): number => Date.parse(iso);
const day = (d: string): StampOutcome => ({ kind: "day", day: d });
function failsWith(o: StampOutcome, error: "date" | "schema", detail?: RegExp): void {
  if (o.kind !== "fail") assert.fail(`expected ${error}, got ${JSON.stringify(o)}`);
  assert.equal(o.error, error, o.detail);
  assert.equal(typeof o.detail, "string");
  if (detail) assert.match(o.detail, detail);
}

const VAIL = "[Updated] MMMM D, YYYY [at] h:mm A Z";
const ISO_OFFSET = "YYYY-MM-DD[T]HH:mm:ss.SSSZZ";
const POWDR = "[Published Date]: YYYY-MM-DD HH:mm:ss";
const HIRAFU = "積雪状況 YYYY.M.D h:mmA";
const TEINE = "[UPDATED] YYYY.MM.DD H:mm";
const SNOWBASIN = "MMM D h:mm A Z";
const WOLF = "[Updated]: MMM D, YYYY - HH:mm";
const LOUISE = "dddd, MMMM D, YYYY [at] h:mm A";
const TOMAMU = "YYYY.MM.DD HH:mm 更新";

describe("R2b stamps: constants", () => {
  it("10 minutes, 48 hours", () => {
    assert.equal(STAMP_FUTURE_MS, 600_000);
    assert.equal(STAMP_MAX_AGE_MS, 172_800_000);
  });
  it("zone abbreviations name an offset (minutes east of UTC) and the standard/daylight state", () => {
    const pairs = (k: string) =>
      [...(ZONE_ABBREVIATIONS[k] ?? [])].map(([o, d]) => `${o}/${d}`).sort();
    assert.deepEqual(pairs("PST"), ["-480/false"]);
    assert.deepEqual(pairs("PDT"), ["-420/true"]);
    assert.deepEqual(pairs("PT"), ["-420/true", "-480/false"]);
    assert.deepEqual(pairs("MST"), ["-420/false"]);
    assert.deepEqual(pairs("MDT"), ["-360/true"]);
    assert.deepEqual(pairs("MT"), ["-360/true", "-420/false"]);
    assert.deepEqual(pairs("JST"), ["540/false"]);
    assert.deepEqual(pairs("UTC"), ["0/false"]);
    assert.equal(ZONE_ABBREVIATIONS["XST"], undefined);
  });
});

describe("R2b stamps: the format language (checkStampFormat)", () => {
  for (const f of [
    VAIL,
    ISO_OFFSET,
    POWDR,
    HIRAFU,
    TEINE,
    SNOWBASIN,
    WOLF,
    LOUISE,
    TOMAMU,
    "YYYY-MM-DD[T]HH:mm",
    "MMM D, h:mm A Z",
    "ddd, MMM D, YYYY h:mm a",
  ])
    it(`full format accepted: ${f}`, () => {
      assert.doesNotThrow(() => {
        checkStampFormat(f);
      });
    });
  for (const f of ["YYYY.MM.DD", "dddd, MMM. D, YYYY", "YYYY-MM-DD", "D.M.YYYY"])
    it(`date-only format accepted with dateOnly: ${f}`, () => {
      assert.doesNotThrow(() => {
        checkStampFormat(f, { dateOnly: true });
      });
      assert.throws(() => {
        checkStampFormat(f);
      }, /format/);
    });
  const bad: [string, string][] = [
    ["HH:mm", "time-only (D20)"],
    ["H:mm A", "time-only, 24-hour with A"],
    ["[updated] h:mm A", "time-only with a literal"],
    ["h:mm A Z", "time-only with a zone"],
    ["MMM D", "no time and no year"],
    ["YYYY-MM-DD HH", "no minutes"],
    ["YYYY-MM-DD mm:ss", "no hours"],
    ["YYYY-MM-DD hh:mm", "12-hour without A"],
    ["YYYY-MM-DD HH:mm A", "24-hour with A"],
    ["YYYY-MM-DD HH:mm Z ZZ", "two zones"],
    ["YYYY-MM-DD MMM HH:mm", "two months"],
    ["YYYY-MM-DD HH:mm H", "two hours"],
    ["YYYY-MM-DD HH:mm:ss SSS ss", "a token twice"],
    ["YYYY-MM-DD HH:mm.SSS", "SSS without ss"],
    ["Updated MMMM D, YYYY at h:mm A Z", "letters outside brackets (Updated, at)"],
    ["YYYY-MM-DDTHH:mm", "a bare T"],
    ["YYYY-MM-DD [HH:mm", "unclosed ["],
    ["YYYY-MM-DD] HH:mm", "stray ]"],
    ["YY-MM-DD HH:mm", "YY is no token"],
    ["", "empty"],
  ];
  for (const [f, why] of bad)
    it(`refused: ${JSON.stringify(f)} (${why})`, () => {
      assert.throws(() => {
        checkStampFormat(f);
      }, /format/);
    });
  it("date-only formats need a year and no time", () => {
    assert.throws(() => {
      checkStampFormat("MM/DD", { dateOnly: true });
    }, /format/);
    assert.throws(() => {
      checkStampFormat("YYYY-MM-DD HH:mm", { dateOnly: true });
    }, /format/);
    assert.throws(() => {
      checkStampFormat("YYYY-MM-DD Z", { dateOnly: true });
    }, /format/);
  });
});

describe("R2b stamps: the printed forms of the recorded pages (§3.4 item 2)", () => {
  // tz 2026e: British Columbia keeps UTC-7 all year from 2026 (tzdata "MST", standard time; ICU prints "PDT").
  // The recorded Vail pages print "PST" (UTC-8), which no longer matches Vancouver: a schema error, fail-closed.
  it('Vail "Updated November 30, 2026 at 3:54 AM PST" (Whistler, window 02:00–11:00) → schema under 2026e', () => {
    const e = entry("America/Vancouver", ["02:00", "11:00"]);
    const text = "Updated November 30, 2026 at 3:54 AM PST";
    failsWith(stampDay(e, VAIL, text, at("2026-11-30T12:30:00Z")), "schema");
  });
  it('Vail "Updated November 30, 2026 at 3:54 AM MST" and "... PDT" (Whistler, window 02:00–11:00) date 30 Nov', () => {
    const e = entry("America/Vancouver", ["02:00", "11:00"]);
    for (const z of ["MST", "PDT"])
      assert.deepEqual(
        stampDay(e, VAIL, `Updated November 30, 2026 at 3:54 AM ${z}`, at("2026-11-30T12:30:00Z")),
        day("2026-11-30"),
        z,
      );
  });
  it("Vail afternoon rewrite 2:01 PM MST or PDT → intraday; the recorded PST form → schema", () => {
    const e = entry("America/Vancouver", ["02:00", "11:00"]);
    const f = at("2026-11-30T23:23:28Z");
    for (const z of ["MST", "PDT"])
      assert.deepEqual(stampDay(e, VAIL, `Updated November 30, 2026 at 2:01 PM ${z}`, f), {
        kind: "intraday",
      });
    failsWith(stampDay(e, VAIL, "Updated November 30, 2026 at 2:01 PM PST", f), "schema");
  });
  it("Vail stale early-season page (Stevens, 31 h old) still dates its own morning", () => {
    const e = entry("America/Los_Angeles");
    assert.deepEqual(
      stampDay(e, VAIL, "Updated November 29, 2026 at 8:13 AM PST", at("2026-11-30T23:23:34Z")),
      day("2026-11-29"),
    );
  });
  it("the abbreviation must match the zone's offset at that instant: PST in Denver, PDT in Denver in November, PST in Vancouver in November 2026 → schema", () => {
    const f = at("2026-11-30T12:30:00Z");
    const van = entry("America/Vancouver", ["02:00", "11:00"]);
    failsWith(
      stampDay(entry("America/Denver"), VAIL, "Updated November 30, 2026 at 5:54 AM PST", f),
      "schema",
    );
    failsWith(
      stampDay(entry("America/Denver"), VAIL, "Updated November 30, 2026 at 4:54 AM PDT", f),
      "schema",
    );
    failsWith(stampDay(van, VAIL, "Updated November 30, 2026 at 3:54 AM PST", f), "schema");
    failsWith(stampDay(van, VAIL, "Updated November 30, 2026 at 3:54 AM XST", f), "schema");
  });
  it("tz 2026e, Vancouver on UTC-7 all year: 30 Nov 2026 accepts MST (tzdata) and PDT (ICU's name), refuses PST; 15 Apr 2026 (DST) refuses MST", () => {
    const van = entry("America/Vancouver", ["02:00", "11:00"]);
    const nov = at("2026-11-30T12:30:00Z");
    for (const z of ["MST", "PDT"])
      assert.deepEqual(
        stampDay(van, VAIL, `Updated November 30, 2026 at 3:54 AM ${z}`, nov),
        day("2026-11-30"),
        z,
      );
    failsWith(stampDay(van, VAIL, "Updated November 30, 2026 at 3:54 AM PST", nov), "schema");
    const apr = at("2026-04-15T12:30:00Z");
    assert.deepEqual(
      stampDay(van, VAIL, "Updated April 15, 2026 at 3:54 AM PDT", apr),
      day("2026-04-15"),
    );
    failsWith(stampDay(van, VAIL, "Updated April 15, 2026 at 3:54 AM MST", apr), "schema");
    failsWith(stampDay(van, VAIL, "Updated April 15, 2026 at 3:54 AM PST", apr), "schema");
  });
  it("stampInstantMs applies the same abbreviation rule (Vancouver 30 Nov 2026 03:54 is 10:54Z)", () => {
    const t = (tz: string, text: string): number | null => stampInstantMs(tz, VAIL, text);
    const nov = Date.parse("2026-11-30T10:54:00Z");
    assert.equal(t("America/Vancouver", "Updated November 30, 2026 at 3:54 AM MST"), nov);
    assert.equal(t("America/Vancouver", "Updated November 30, 2026 at 3:54 AM PDT"), nov);
    assert.equal(t("America/Vancouver", "Updated November 30, 2026 at 3:54 AM PST"), null);
    assert.equal(t("America/Vancouver", "Updated November 30, 2026 at 3:54 AM XST"), null);
    assert.equal(t("America/Denver", "Updated November 30, 2026 at 3:54 AM PDT"), null);
    assert.equal(
      t("America/Denver", "Updated November 30, 2026 at 3:54 AM MST"),
      Date.parse("2026-11-30T10:54:00Z"),
    );
    assert.equal(
      t("America/Vancouver", "Updated April 15, 2026 at 3:54 AM PDT"),
      Date.parse("2026-04-15T10:54:00Z"),
    );
    assert.equal(t("America/Vancouver", "Updated April 15, 2026 at 3:54 AM MST"), null);
  });
  it("the abbreviation names the daylight state too: PT or PDT in Denver in winter (-420, but standard time) → schema", () => {
    const e = entry("America/Denver");
    const f = at("2026-11-30T15:00:00Z");
    failsWith(stampDay(e, VAIL, "Updated November 30, 2026 at 6:54 AM PT", f), "schema");
    failsWith(stampDay(e, VAIL, "Updated November 30, 2026 at 6:54 AM PDT", f), "schema");
    assert.deepEqual(
      stampDay(e, VAIL, "Updated November 30, 2026 at 6:54 AM MT", f),
      day("2026-11-30"),
    );
    assert.deepEqual(
      stampDay(e, VAIL, "Updated November 30, 2026 at 6:54 AM MST", f),
      day("2026-11-30"),
    );
  });
  it("Phoenix keeps MST all year: MST and MT fit in July, MDT and PDT do not", () => {
    const e = entry("America/Phoenix");
    const f = at("2026-07-01T14:00:00Z");
    assert.deepEqual(
      stampDay(e, VAIL, "Updated July 1, 2026 at 6:54 AM MST", f),
      day("2026-07-01"),
    );
    assert.deepEqual(stampDay(e, VAIL, "Updated July 1, 2026 at 6:54 AM MT", f), day("2026-07-01"));
    failsWith(stampDay(e, VAIL, "Updated July 1, 2026 at 6:54 AM MDT", f), "schema");
    failsWith(stampDay(e, VAIL, "Updated July 1, 2026 at 6:54 AM PDT", f), "schema");
  });
  it("summer: PDT matches Vancouver in July, PST then does not", () => {
    const e = entry("America/Vancouver", ["02:00", "11:00"]);
    const f = at("2026-07-01T12:00:00Z");
    assert.deepEqual(
      stampDay(e, VAIL, "Updated July 1, 2026 at 3:54 AM PDT", f),
      day("2026-07-01"),
    );
    failsWith(stampDay(e, VAIL, "Updated July 1, 2026 at 3:54 AM PST", f), "schema");
  });
  it('Jackson Hole "2026-11-30T06:15:00.000-07:00"', () => {
    const e = entry("America/Denver");
    assert.deepEqual(
      stampDay(e, ISO_OFFSET, "2026-11-30T06:15:00.000-07:00", at("2026-11-30T23:23:10Z")),
      day("2026-11-30"),
    );
  });
  it("an ISO offset that is not Denver's at that instant → schema (-06:00 in November, +00:00)", () => {
    const e = entry("America/Denver");
    const f = at("2026-11-30T23:23:10Z");
    failsWith(stampDay(e, ISO_OFFSET, "2026-11-30T06:15:00.000-06:00", f), "schema");
    failsWith(stampDay(e, ISO_OFFSET, "2026-11-30T13:15:00.000+00:00", f), "schema");
  });
  it('the Powdr feed "Published Date: 2026-11-30 05:30:00" has no zone: local in report.tz', () => {
    assert.deepEqual(
      stampDay(
        entry("America/Denver", ["04:30", "11:00"]),
        POWDR,
        "Published Date: 2026-11-30 05:30:00",
        at("2026-11-30T23:23:14Z"),
      ),
      day("2026-11-30"),
    );
    // Mt. Bachelor: the same text in Los Angeles is another instant, same local day
    assert.deepEqual(
      stampDay(
        entry("America/Los_Angeles"),
        POWDR,
        "Published Date: 2026-11-30 07:00:00",
        at("2026-11-30T23:23:19Z"),
      ),
      day("2026-11-30"),
    );
    // Copper 05:00:38 is inside 04:00–11:00, not inside 05:30–11:00
    assert.deepEqual(
      stampDay(
        entry("America/Denver", ["04:00", "11:00"]),
        POWDR,
        "Published Date: 2026-11-30 05:00:38",
        at("2026-11-30T23:23:24Z"),
      ),
      day("2026-11-30"),
    );
    assert.deepEqual(
      stampDay(
        entry("America/Denver", ["05:30", "11:00"]),
        POWDR,
        "Published Date: 2026-11-30 05:00:38",
        at("2026-11-30T23:23:24Z"),
      ),
      { kind: "intraday" },
    );
  });
  it("report.tz decides, not src.tz (report.tz Tokyo, src.tz Denver)", () => {
    const e = entry("America/Denver", ["05:00", "11:00"], "full", "Asia/Tokyo");
    assert.deepEqual(
      stampDay(e, POWDR, "Published Date: 2026-12-01 07:10:00", at("2026-11-30T23:00:00Z")),
      day("2026-12-01"),
    );
    const noReportTz = entry("Asia/Tokyo", ["05:00", "11:00"], "full", null);
    assert.deepEqual(
      stampDay(
        noReportTz,
        POWDR,
        "Published Date: 2026-12-01 07:10:00",
        at("2026-11-30T23:00:00Z"),
      ),
      day("2026-12-01"),
    );
  });
  it('Grand Hirafu "積雪状況 2026.11.30 7:34AM" and "積雪状況 2026.12.1 7:10AM"', () => {
    const e = entry("Asia/Tokyo");
    assert.deepEqual(
      stampDay(e, HIRAFU, "積雪状況 2026.11.30 7:34AM", at("2026-11-29T23:00:00Z")),
      day("2026-11-30"),
    );
    assert.deepEqual(
      stampDay(e, HIRAFU, "積雪状況 2026.12.1 7:10AM", at("2026-11-30T23:23:40Z")),
      day("2026-12-01"),
    );
    // M and D take no leading zero; the literal must match exactly
    failsWith(
      stampDay(e, HIRAFU, "積雪状況 2026.12.01 7:10AM", at("2026-11-30T23:23:40Z")),
      "date",
    );
    failsWith(stampDay(e, HIRAFU, "積雪 2026.12.1 7:10AM", at("2026-11-30T23:23:40Z")), "date");
    failsWith(
      stampDay(e, HIRAFU, "積雪状況 2026.12.1 7:10 AM", at("2026-11-30T23:23:40Z")),
      "date",
    );
  });
  it('Sapporo Teine "UPDATED 2026.11.30 15:28" (window 05:00–20:00; 05:00–11:00 makes it intraday)', () => {
    const f = at("2026-11-30T07:00:00Z");
    assert.deepEqual(
      stampDay(entry("Asia/Tokyo", ["05:00", "20:00"]), TEINE, "UPDATED 2026.11.30 15:28", f),
      day("2026-11-30"),
    );
    assert.deepEqual(stampDay(entry("Asia/Tokyo"), TEINE, "UPDATED 2026.11.30 15:28", f), {
      kind: "intraday",
    });
    failsWith(
      stampDay(entry("Asia/Tokyo", ["05:00", "20:00"]), TEINE, "Updated 2026.11.30 15:28", f),
      "date",
    );
  });
  it('Tomamu "2026.11.30 17:07 更新"', () => {
    assert.deepEqual(
      stampDay(
        entry("Asia/Tokyo", ["05:00", "20:00"]),
        TOMAMU,
        "2026.11.30 17:07 更新",
        at("2026-11-30T23:23:47Z"),
      ),
      day("2026-11-30"),
    );
  });
  it('Wolf Creek "Updated: Nov 30, 2026 - 06:11"', () => {
    assert.deepEqual(
      stampDay(
        entry("America/Denver", ["04:00", "11:00"]),
        WOLF,
        "Updated: Nov 30, 2026 - 06:11",
        at("2026-11-30T23:24:03Z"),
      ),
      day("2026-11-30"),
    );
  });
  it('Lake Louise "Monday, November 30, 2026 at 5:05 AM"; a weekday that disagrees → date', () => {
    const e = entry("America/Edmonton", ["03:00", "11:00"]);
    const f = at("2026-11-30T23:24:13Z");
    assert.deepEqual(
      stampDay(e, LOUISE, "Monday, November 30, 2026 at 5:05 AM", f),
      day("2026-11-30"),
    );
    failsWith(stampDay(e, LOUISE, "Tuesday, November 30, 2026 at 5:05 AM", f), "date");
    failsWith(stampDay(e, LOUISE, "monday, November 30, 2026 at 5:05 AM", f), "date");
    failsWith(stampDay(e, LOUISE, "Monday, november 30, 2026 at 5:05 AM", f), "date");
  });
  it("12 AM is 00:xx and 12 PM is 12:xx", () => {
    const f = "MMM D, YYYY h:mm A";
    const e = entry("America/Denver", ["00:00", "01:00"]);
    assert.deepEqual(
      stampDay(e, f, "Nov 30, 2026 12:30 AM", at("2026-11-30T15:00:00Z")),
      day("2026-11-30"),
    );
    assert.deepEqual(stampDay(e, f, "Nov 30, 2026 12:30 PM", at("2026-11-30T20:00:00Z")), {
      kind: "intraday",
    });
    failsWith(stampDay(e, f, "Nov 30, 2026 13:30 PM", at("2026-11-30T21:00:00Z")), "date");
    failsWith(stampDay(e, f, "Nov 30, 2026 0:30 AM", at("2026-11-30T15:00:00Z")), "date");
  });
});

describe("R2b stamps: a day and month without a year (§3.4 item 5)", () => {
  const sb = (): SourceEntry => entry("America/Denver", ["04:30", "11:00"]);
  it('Snowbasin "Nov 30 6:32 AM MT": the year that puts it within 48 h before fetched_at', () => {
    assert.deepEqual(
      stampDay(sb(), SNOWBASIN, "Nov 30 6:32 AM MT", at("2026-11-30T23:23:57Z")),
      day("2026-11-30"),
    );
  });
  it("no year fits (a stale page, > 48 h) → undated, never an error and never the fetch date", () => {
    assert.deepEqual(stampDay(sb(), SNOWBASIN, "Nov 30 6:32 AM MT", at("2026-12-02T13:33:00Z")), {
      kind: "undated",
    });
    assert.deepEqual(stampDay(sb(), SNOWBASIN, "Nov 30 6:32 AM MT", at("2027-06-01T12:00:00Z")), {
      kind: "undated",
    });
  });
  it("exactly 48 h still fits", () => {
    assert.deepEqual(
      stampDay(sb(), SNOWBASIN, "Nov 30 6:32 AM MT", at("2026-12-02T13:32:00Z")),
      day("2026-11-30"),
    );
  });
  it("New Year: 'Dec 31 7:00 AM MT' read on 1 January is last year's", () => {
    assert.deepEqual(
      stampDay(sb(), SNOWBASIN, "Dec 31 7:00 AM MT", at("2027-01-01T15:00:00Z")),
      day("2026-12-31"),
    );
  });
  it("New Year: 'Jan 1 7:00 AM MT' read on 31 December fits no year (15 h ahead) → undated", () => {
    assert.deepEqual(stampDay(sb(), SNOWBASIN, "Jan 1 7:00 AM MT", at("2026-12-31T23:00:00Z")), {
      kind: "undated",
    });
  });
  it("the completed year is checked against the zone as well: 'MT' in Los Angeles → schema", () => {
    failsWith(
      stampDay(
        entry("America/Los_Angeles"),
        SNOWBASIN,
        "Nov 30 6:32 AM MT",
        at("2026-11-30T23:23:57Z"),
      ),
      "schema",
    );
  });
  it("Sun Valley 'Nov 30, 12:47 PM MT' (Boise, Mountain time) → intraday", () => {
    assert.deepEqual(
      stampDay(
        entry("America/Boise", ["03:00", "11:00"]),
        "MMM D, h:mm A Z",
        "Nov 30, 12:47 PM MT",
        at("2026-11-30T23:24:08Z"),
      ),
      { kind: "intraday" },
    );
  });
  it("29 February without a year: only a leap year can hold it", () => {
    const e = entry("America/Denver", ["04:30", "11:00"]);
    assert.deepEqual(
      stampDay(e, SNOWBASIN, "Feb 29 7:00 AM MT", at("2028-02-29T16:00:00Z")),
      day("2028-02-29"),
    );
    assert.deepEqual(stampDay(e, SNOWBASIN, "Feb 29 7:00 AM MT", at("2027-03-01T16:00:00Z")), {
      kind: "undated",
    });
  });
});

describe("R2b stamps: edges, future and stale (§3.4 item 4, §12.3 item 6)", () => {
  const f = "YYYY-MM-DD HH:mm:ss";
  const e = (): SourceEntry => entry("America/Denver");
  // 2026-11-30 07:00:00 MST = 14:00:00Z
  it("10 minutes ahead is fine; 1 ms more → date (future)", () => {
    assert.deepEqual(
      stampDay(e(), f, "2026-11-30 07:00:00", at("2026-11-30T13:50:00.000Z")),
      day("2026-11-30"),
    );
    failsWith(
      stampDay(e(), f, "2026-11-30 07:00:00", at("2026-11-30T13:49:59.999Z")),
      "date",
      /future/,
    );
  });
  it("48 h old is fine; 1 ms more → date (stale_stamp:)", () => {
    assert.deepEqual(
      stampDay(e(), f, "2026-11-30 07:00:00", at("2026-12-02T14:00:00.000Z")),
      day("2026-11-30"),
    );
    failsWith(
      stampDay(e(), f, "2026-11-30 07:00:00", at("2026-12-02T14:00:00.001Z")),
      "date",
      /^stale_stamp:/,
    );
  });
  it("stale is checked before the window: an old afternoon stamp is date, not intraday", () => {
    failsWith(
      stampDay(e(), f, "2026-11-20 15:00:00", at("2026-11-30T15:00:00Z")),
      "date",
      /^stale_stamp:/,
    );
  });
  it("window edges in seconds: 05:00:00 in, 04:59:59 out, 10:59:59 in, 11:00:00 out", () => {
    const fetched = at("2026-11-30T19:00:00Z");
    assert.deepEqual(stampDay(e(), f, "2026-11-30 05:00:00", fetched), day("2026-11-30"));
    assert.deepEqual(stampDay(e(), f, "2026-11-30 04:59:59", fetched), { kind: "intraday" });
    assert.deepEqual(stampDay(e(), f, "2026-11-30 10:59:59", fetched), day("2026-11-30"));
    assert.deepEqual(stampDay(e(), f, "2026-11-30 11:00:00", fetched), { kind: "intraday" });
  });
  for (const [text, why] of [
    ["2026-11-30 07:00", "seconds missing"],
    ["2026-11-30 07:00:00 ", "trailing space"],
    [" 2026-11-30 07:00:00", "leading space"],
    ["2026-11-30T07:00:00", "another separator"],
    ["2026-11-30 7:00:00", "HH needs two digits"],
    ["07:00:00", "time-only"],
    ["2026-13-30 07:00:00", "month 13"],
    ["2026-11-31 07:00:00", "31 November"],
    ["2026-02-29 07:00:00", "29 February 2026"],
    ["2026-11-30 24:00:00", "hour 24"],
    ["2026-11-30 07:60:00", "minute 60"],
    ["2026-11-30 07:00:60", "second 60"],
    ["1899-11-30 07:00:00", "year 1899"],
    ["２０２６-11-30 07:00:00", "full-width digits"],
  ] as const)
    it(`${JSON.stringify(text)} (${why}) → date`, () => {
      failsWith(stampDay(e(), f, text, at("2026-11-30T15:00:00Z")), "date");
    });
});

describe("R2b stamps: DST (§12.3 item 6)", () => {
  const f = "YYYY-MM-DD HH:mm";
  const fz = "YYYY-MM-DD HH:mm Z";
  it("a zone-less local time in the spring-forward gap → date", () => {
    failsWith(
      stampDay(
        entry("America/Denver", ["00:00", "11:00"]),
        f,
        "2026-03-08 02:30",
        at("2026-03-08T15:00:00Z"),
      ),
      "date",
    );
  });
  it("the day after the change still maps (MDT now)", () => {
    assert.deepEqual(
      stampDay(
        entry("America/Denver"),
        "YYYY-MM-DD HH:mm Z",
        "2026-03-09 06:00 MDT",
        at("2026-03-09T13:00:00Z"),
      ),
      day("2026-03-09"),
    );
    failsWith(
      stampDay(entry("America/Denver"), fz, "2026-03-09 06:00 MST", at("2026-03-09T13:30:00Z")),
      "schema",
    );
  });
  // 2026-11-01 01:30 happens twice in Denver: 07:30Z (MDT) and 08:30Z (MST)
  const fold = (): SourceEntry => entry("America/Denver", ["00:00", "11:00"]);
  it("a zone-less time in the fall-back fold → the earlier instant", () => {
    // fetched 07:25Z: the earlier instant is 5 min ahead (fine), the later one 65 min ahead (future)
    assert.deepEqual(
      stampDay(fold(), f, "2026-11-01 01:30", at("2026-11-01T07:25:00Z")),
      day("2026-11-01"),
    );
  });
  it("an abbreviation picks the instant it names", () => {
    assert.deepEqual(
      stampDay(fold(), fz, "2026-11-01 01:30 MDT", at("2026-11-01T07:25:00Z")),
      day("2026-11-01"),
    );
    failsWith(
      stampDay(fold(), fz, "2026-11-01 01:30 MST", at("2026-11-01T07:25:00Z")),
      "date",
      /future/,
    );
    assert.deepEqual(
      stampDay(fold(), fz, "2026-11-01 01:30 MST", at("2026-11-01T08:35:00Z")),
      day("2026-11-01"),
    );
  });
});

describe("R2b stamps: entry checks", () => {
  const f = "YYYY-MM-DD HH:mm";
  const fetched = at("2026-11-30T15:00:00Z");
  it("no report block → schema", () => {
    const e = entry("America/Denver");
    delete e.report;
    failsWith(stampDay(e, f, "2026-11-30 07:00", fetched), "schema");
  });
  it("day.label start → schema", () => {
    const e = entry("America/Denver");
    e.day = { tz: "America/Denver", ends_at: "06:00", label: "start" };
    failsWith(stampDay(e, f, "2026-11-30 07:00", fetched), "schema");
  });
  it("no window, or start ≥ end → schema", () => {
    failsWith(stampDay(entry("America/Denver", null), f, "2026-11-30 07:00", fetched), "schema");
    failsWith(
      stampDay(entry("America/Denver", ["11:00", "05:00"]), f, "2026-11-30 07:00", fetched),
      "schema",
    );
    failsWith(
      stampDay(entry("America/Denver", ["05:00", "05:00"]), f, "2026-11-30 07:00", fetched),
      "schema",
    );
  });
  it("a time-only format → schema (never dated from the fetch time)", () => {
    failsWith(stampDay(entry("America/Denver"), "HH:mm", "07:00", fetched), "schema");
  });
  it("the kind and the format must agree", () => {
    failsWith(
      stampDay(entry("America/Denver", null, "date-only"), f, "2026-11-30 07:00", fetched),
      "schema",
    );
    failsWith(stampDay(entry("America/Denver"), "YYYY-MM-DD", "2026-11-30", fetched), "schema");
  });
});

describe("R2b stamps: D20 date-only (§3.4 item 3a)", () => {
  const f = "dddd, MMM. D, YYYY";
  const e = (): SourceEntry => entry("America/Denver", null, "date-only");
  it('"Saturday, Nov. 28, 2026": that day on 28 Nov and on 29 Nov (local)', () => {
    assert.deepEqual(
      stampDay(e(), f, "Saturday, Nov. 28, 2026", at("2026-11-28T15:00:00Z")),
      day("2026-11-28"),
    );
    assert.deepEqual(
      stampDay(e(), f, "Saturday, Nov. 28, 2026", at("2026-11-30T06:59:00Z")),
      day("2026-11-28"),
    );
  });
  it("two days later (local) → date stale_stamp:", () => {
    failsWith(
      stampDay(e(), f, "Saturday, Nov. 28, 2026", at("2026-11-30T07:00:00Z")),
      "date",
      /^stale_stamp:/,
    );
  });
  it("before the printed date (local) → date (future)", () => {
    failsWith(
      stampDay(e(), f, "Saturday, Nov. 28, 2026", at("2026-11-28T06:59:00Z")),
      "date",
      /future/,
    );
  });
  it("the weekday must agree", () => {
    failsWith(stampDay(e(), f, "Sunday, Nov. 28, 2026", at("2026-11-28T15:00:00Z")), "date");
  });
  it('Tokyo "2026.11.30" (no time at all) with the window ignored', () => {
    const t = entry("Asia/Tokyo", null, "date-only");
    assert.deepEqual(
      stampDay(t, "YYYY.MM.DD", "2026.11.30", at("2026-11-30T03:00:00Z")),
      day("2026-11-30"),
    );
  });
});
