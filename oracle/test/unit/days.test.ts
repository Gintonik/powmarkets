// docs/oracle.md §3.4 (measuring days, window mapping) and §3.9 (`day: { tz, ends_at, label }`):
// oracle/src/days.ts maps a market window onto a source's measuring days. Pure; times are unix
// seconds (bigint).
//   label: end   → day D covers [D−1 at ends_at, D at ends_at) in day.tz
//   label: start → day D covers [D at ends_at, D+1 at ends_at) in day.tz
// The window's days are those whose span lies inside [windowStart, windowEnd); valid only if both
// ends are exact day boundaries, else null (unmappable).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { windowDays, type MeasuringDay } from "../../src/days.ts";
import { ORACLE_SRC } from "../helpers/paths.ts";

const s = (iso: string) => BigInt(Date.parse(iso) / 1000);
const iso = (sec: bigint) => new Date(Number(sec) * 1000).toISOString().replace(".000Z", "Z");
type Day = { date: string; start: string; end: string };
function days(day: MeasuringDay, from: string, to: string): Day[] | null {
  const r = windowDays(day, s(from), s(to));
  if (r === null) return null;
  for (const d of r) {
    assert.equal(typeof d.start, "bigint");
    assert.equal(typeof d.end, "bigint");
  }
  return r.map((d: { date: string; start: bigint; end: bigint }) => ({
    date: d.date,
    start: iso(d.start),
    end: iso(d.end),
  }));
}

// Météo-France QUOT (§11.1): 06 UTC D to 06 UTC D+1, labelled by its start.
const MF: MeasuringDay = { tz: "UTC", ends_at: "06:00", label: "start" };
const UTC_END: MeasuringDay = { tz: "UTC", ends_at: "06:00", label: "end" };
// Alta (§3.4): the local calendar day, labelled by its start.
const ALTA: MeasuringDay = { tz: "America/Denver", ends_at: "00:00", label: "start" };
// Cervinia (§3.9 example): a rolling report whose day ends at 08:00 local, labelled by its end.
const CERVINIA: MeasuringDay = { tz: "Europe/Rome", ends_at: "08:00", label: "end" };

describe("windowDays: aligned windows", () => {
  it("UTC 06:00, label start: the G1 window is 3 days labelled by their start", () => {
    assert.deepEqual(days(MF, "2026-12-03T06:00:00Z", "2026-12-06T06:00:00Z"), [
      { date: "2026-12-03", start: "2026-12-03T06:00:00Z", end: "2026-12-04T06:00:00Z" },
      { date: "2026-12-04", start: "2026-12-04T06:00:00Z", end: "2026-12-05T06:00:00Z" },
      { date: "2026-12-05", start: "2026-12-05T06:00:00Z", end: "2026-12-06T06:00:00Z" },
    ]);
  });

  it("UTC 06:00, label end: the same window is labelled by each day's end", () => {
    assert.deepEqual(
      days(UTC_END, "2026-12-03T06:00:00Z", "2026-12-06T06:00:00Z")!.map((d) => d.date),
      ["2026-12-04", "2026-12-05", "2026-12-06"],
    );
  });

  it("a one-day window", () => {
    assert.deepEqual(days(MF, "2026-12-03T06:00:00Z", "2026-12-04T06:00:00Z"), [
      { date: "2026-12-03", start: "2026-12-03T06:00:00Z", end: "2026-12-04T06:00:00Z" },
    ]);
  });

  it("labels cross the year boundary", () => {
    assert.deepEqual(
      days(MF, "2026-12-31T06:00:00Z", "2027-01-02T06:00:00Z")!.map((d) => d.date),
      ["2026-12-31", "2027-01-01"],
    );
    assert.deepEqual(
      days(UTC_END, "2026-12-31T06:00:00Z", "2027-01-02T06:00:00Z")!.map((d) => d.date),
      ["2027-01-01", "2027-01-02"],
    );
  });

  it("a local calendar day labelled by its end (00:00, label end) is the next date", () => {
    const day: MeasuringDay = { tz: "America/Denver", ends_at: "00:00", label: "end" };
    assert.deepEqual(days(day, "2026-12-03T07:00:00Z", "2026-12-04T07:00:00Z"), [
      { date: "2026-12-04", start: "2026-12-03T07:00:00Z", end: "2026-12-04T07:00:00Z" },
    ]);
  });

  it("a multi-week window (21 days across the Europe spring change) tiles it exactly", () => {
    // 2027-03-15 is labelled by its end (08:00 CET on 03-15); the last day ends 08:00 CEST on 04-04.
    const r = days(CERVINIA, "2027-03-14T07:00:00Z", "2027-04-04T06:00:00Z")!;
    assert.equal(r.length, 21);
    assert.equal(r[0]!.date, "2027-03-15");
    assert.equal(r[20]!.date, "2027-04-04");
    assert.equal(r[0]!.start, "2027-03-14T07:00:00Z");
    assert.equal(r[20]!.end, "2027-04-04T06:00:00Z");
    for (let i = 1; i < r.length; i++) {
      assert.equal(r[i]!.start, r[i - 1]!.end, "contiguous");
      const prev = new Date(`${r[i - 1]!.date}T00:00:00Z`).getTime();
      assert.equal(new Date(`${r[i]!.date}T00:00:00Z`).getTime() - prev, 86_400_000, "consecutive");
    }
    const lengths = r.map((d) => (Date.parse(d.end) - Date.parse(d.start)) / 1000);
    assert.equal(lengths.filter((x) => x === 82_800).length, 1, "one 23 h day");
    assert.equal(lengths.filter((x) => x === 86_400).length, 20);
  });

  it("a 6-week UTC window has 42 days", () => {
    const r = days(MF, "2026-11-01T06:00:00Z", "2026-12-13T06:00:00Z")!;
    assert.equal(r.length, 42);
    assert.equal(r[41]!.date, "2026-12-12");
  });
});

describe("windowDays: DST in local-day sources", () => {
  it("America/Denver spring-forward 2027-03-14: a 23 h local day", () => {
    assert.deepEqual(days(ALTA, "2027-03-13T07:00:00Z", "2027-03-16T06:00:00Z"), [
      { date: "2027-03-13", start: "2027-03-13T07:00:00Z", end: "2027-03-14T07:00:00Z" },
      { date: "2027-03-14", start: "2027-03-14T07:00:00Z", end: "2027-03-15T06:00:00Z" },
      { date: "2027-03-15", start: "2027-03-15T06:00:00Z", end: "2027-03-16T06:00:00Z" },
    ]);
  });

  it("America/Denver fall-back 2027-11-07: a 25 h local day", () => {
    assert.deepEqual(days(ALTA, "2027-11-06T06:00:00Z", "2027-11-09T07:00:00Z"), [
      { date: "2027-11-06", start: "2027-11-06T06:00:00Z", end: "2027-11-07T06:00:00Z" },
      { date: "2027-11-07", start: "2027-11-07T06:00:00Z", end: "2027-11-08T07:00:00Z" },
      { date: "2027-11-08", start: "2027-11-08T07:00:00Z", end: "2027-11-09T07:00:00Z" },
    ]);
  });

  it("Europe/Rome 08:00 label end across 2027-03-28 (CET → CEST)", () => {
    assert.deepEqual(days(CERVINIA, "2027-03-27T07:00:00Z", "2027-03-29T06:00:00Z"), [
      { date: "2027-03-28", start: "2027-03-27T07:00:00Z", end: "2027-03-28T06:00:00Z" },
      { date: "2027-03-29", start: "2027-03-28T06:00:00Z", end: "2027-03-29T06:00:00Z" },
    ]);
  });

  it("Europe/Rome 08:00 label end across 2027-10-31 (CEST → CET)", () => {
    assert.deepEqual(days(CERVINIA, "2027-10-30T06:00:00Z", "2027-10-31T07:00:00Z"), [
      { date: "2027-10-31", start: "2027-10-30T06:00:00Z", end: "2027-10-31T07:00:00Z" },
    ]);
  });

  it("a boundary that was right in winter is wrong after the change (07:00Z in Rome summer)", () => {
    assert.equal(days(CERVINIA, "2027-03-29T07:00:00Z", "2027-03-31T06:00:00Z"), null);
    assert.equal(days(CERVINIA, "2027-03-27T07:00:00Z", "2027-03-29T07:00:00Z"), null);
  });

  it("does not depend on the process time zone", () => {
    const before = process.env["TZ"];
    try {
      process.env["TZ"] = "Asia/Kathmandu";
      assert.equal(days(ALTA, "2027-03-13T07:00:00Z", "2027-03-16T06:00:00Z")!.length, 3);
    } finally {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    }
  });
});

describe("windowDays: misaligned windows → null", () => {
  for (const [label, from, to] of [
    ["start 1 s late", "2026-12-03T06:00:01Z", "2026-12-06T06:00:00Z"],
    ["start 1 s early", "2026-12-03T05:59:59Z", "2026-12-06T06:00:00Z"],
    ["end 1 s early", "2026-12-03T06:00:00Z", "2026-12-06T05:59:59Z"],
    ["end 1 s late", "2026-12-03T06:00:00Z", "2026-12-06T06:00:01Z"],
    ["both an hour off", "2026-12-03T07:00:00Z", "2026-12-06T07:00:00Z"],
    ["local midnight instead of 06 UTC", "2026-12-02T23:00:00Z", "2026-12-05T23:00:00Z"],
    ["shorter than one day", "2026-12-03T06:00:00Z", "2026-12-03T18:00:00Z"],
  ] as const) {
    it(label, () => {
      assert.equal(days(MF, from, to), null);
    });
  }

  it("an empty or reversed window is null", () => {
    assert.equal(windowDays(MF, s("2026-12-03T06:00:00Z"), s("2026-12-03T06:00:00Z")), null);
    assert.equal(windowDays(MF, s("2026-12-04T06:00:00Z"), s("2026-12-03T06:00:00Z")), null);
  });
});

describe("windowDays: purity", () => {
  it("same input, same output; the day object is not modified", () => {
    const day = Object.freeze({ ...ALTA });
    const a = windowDays(day, s("2027-03-13T07:00:00Z"), s("2027-03-16T06:00:00Z"));
    const b = windowDays(day, s("2027-03-13T07:00:00Z"), s("2027-03-16T06:00:00Z"));
    assert.deepEqual(a, b);
    assert.deepEqual(day, ALTA);
  });

  it("static: days.ts has only type imports, no clock, env, I/O or randomness", () => {
    const raw = readFileSync(join(ORACLE_SRC, "days.ts"), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    const re = /(?:^|[\s;])import\s+(?!type\s)(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g;
    const valueImports = [...src.matchAll(re)].map((m) => m[1]);
    assert.deepEqual(valueImports, [], "days.ts may import types only");
    assert.doesNotMatch(src, /\bimport\s*\(|\brequire\s*\(/);
    assert.doesNotMatch(src, /\bprocess\b/);
    assert.doesNotMatch(src, /\bDate\.now\b|\bperformance\b|new\s+Date\s*\(\s*\)|\bMath\.random\b/);
    assert.doesNotMatch(src, /\bfetch\s*\(/);
  });
});

describe("review: the 400-day cap (§3.4 Window mapping)", () => {
  const start = s("2026-01-01T06:00:00Z");
  const DAY_S = 86_400n;
  it("a 400-day window maps to 400 days", () => {
    const r = windowDays(MF, start, start + 400n * DAY_S);
    assert.ok(r !== null);
    assert.equal(r.length, 400);
  });
  it("a 401-day window throws (treated as unmappable)", () => {
    assert.throws(() => windowDays(MF, start, start + 401n * DAY_S), Error);
  });
  it("a window of 100 years throws", () => {
    assert.throws(() => windowDays(MF, start, start + 36_525n * DAY_S), Error);
  });
});
