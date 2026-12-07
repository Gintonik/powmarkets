// docs/oracle.md §20.14.2 (and §20.4 "Schedule"): the fetch schedule of an automatic DEPTH_GAIN source.
//  - hourly on the hour, PLUS a + 120 min + k·15 min, k = 0…8, for every anchor a_0…a_N of every non-final market on
//    the source; a burst slot that equals an hourly slot runs once;
//  - anchors are the source's day boundaries (`day.ends_at` local) per local date, DST-safe;
//  - `recording`: the same, with bursts at EVERY day boundary (not 15 min all day; R7);
//  - `retired`: until the last open market's window_end + 72 h, then nothing;
//  - `fetch_at` is not used (forbidden for depth entries).
// Pure: `nextSlot(src, ctx, afterMs)` is walked over a span and the slot instants are compared with the set the
// spec defines. DST days in Europe/Zurich, America/Denver (spring and autumn) and Asia/Tokyo (none).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextSlot, type ScheduleCtx } from "../../../src/schedule.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { AUTO_JMA, DAY, HOUR, MIN, entry, sec, utc } from "../../helpers/depth-auto.ts";

const Q = 15 * MIN;
const withTz = (tz: string, over: Partial<SourceEntry> = {}): SourceEntry => ({
  ...entry(AUTO_JMA),
  tz,
  day: { tz, ends_at: "08:00", label: "end" },
  ...over,
});
const ctx = (markets: { ws: number; we: number; final?: boolean }[]): ScheduleCtx => ({
  learned: null,
  markets: markets.map((m) => ({
    window_start: sec(m.ws),
    window_end: sec(m.we),
    final: m.final ?? false,
  })),
  first_fetch_ms: null,
  hasDay: () => false,
});

/** Every slot nextSlot gives in (from, to], in order. */
function walk(src: SourceEntry, c: ScheduleCtx, from: number, to: number) {
  const out: { at_ms: number; kind: string }[] = [];
  let t = from;
  for (let guard = 0; guard < 5000; guard++) {
    const s = nextSlot(src, c, t);
    if (s === null || s.at_ms > to) break;
    assert.ok(s.at_ms > t, `slot ${s.at_ms} not after ${t}`);
    out.push({ at_ms: s.at_ms, kind: s.kind });
    t = s.at_ms;
  }
  return out;
}
const hours = (from: number, to: number): number[] => {
  const o: number[] = [];
  for (let t = Math.floor(from / HOUR) * HOUR + HOUR; t <= to; t += HOUR) o.push(t);
  return o;
};
const bursts = (anchors: number[]): number[] =>
  anchors.flatMap((a) => Array.from({ length: 9 }, (_, k) => a + 120 * MIN + k * Q));
const expected = (from: number, to: number, anchors: number[]): number[] =>
  [...new Set([...hours(from, to), ...bursts(anchors).filter((t) => t > from && t <= to)])].sort(
    (a, b) => a - b,
  );
const iso = (ms: number) => new Date(ms).toISOString();

describe("§20.14.2 schedule: hourly plus 15-min bursts from a + 120 min for 2 h (Asia/Tokyo, no DST)", () => {
  // market 2026-12-10 08:00 → 12-13 08:00 JST: anchors 23:00Z on 12-09 … 12-12
  const a = [
    utc(2026, 12, 9, 23),
    utc(2026, 12, 10, 23),
    utc(2026, 12, 11, 23),
    utc(2026, 12, 12, 23),
  ];
  const src = entry(AUTO_JMA);
  const c = ctx([{ ws: a[0]!, we: a[3]! }]);
  const from = utc(2026, 12, 9, 12);
  const to = utc(2026, 12, 13, 12);
  const got = walk(src, c, from, to);
  it("exactly the hourly slots ∪ a_i + 120 min + k·15 min (k = 0…8) for a_0…a_N, each once", () => {
    assert.deepEqual(
      got.map((s) => iso(s.at_ms)),
      expected(from, to, a).map(iso),
    );
  });
  it("burst slots off the hour have kind anchor; whole hours with no burst have kind hourly", () => {
    const burstSet = new Set(bursts(a));
    for (const s of got) {
      if (s.at_ms % HOUR !== 0) assert.equal(s.kind, "anchor", iso(s.at_ms));
      else if (!burstSet.has(s.at_ms)) assert.equal(s.kind, "hourly", iso(s.at_ms));
    }
  });
  it("the last burst is a + 120 min + 8·15 min = a + 4 h; a + 4 h 15 min is not a slot", () => {
    const set = new Set(got.map((s) => s.at_ms));
    for (const x of a) {
      assert.ok(set.has(x + 4 * HOUR), iso(x + 4 * HOUR));
      assert.ok(!set.has(x + 4 * HOUR + Q), iso(x + 4 * HOUR + Q));
      assert.ok(!set.has(x + 105 * MIN), "nothing at a + 105 min");
      assert.ok(set.has(x + 135 * MIN));
    }
  });
  it("no fetch_at slots: the source has none and none are made up", () => {
    assert.ok(got.every((s) => s.kind !== "fetch_at" && s.kind !== "retry"));
  });
  it("between anchors only whole hours (no 15-min polls all day)", () => {
    const mid = got.filter((s) => s.at_ms > a[1]! + 5 * HOUR && s.at_ms < a[2]! + 2 * HOUR);
    assert.ok(mid.length > 10);
    assert.ok(mid.every((s) => s.at_ms % HOUR === 0));
  });
});

describe("§20.14.2 schedule: markets", () => {
  const src = entry(AUTO_JMA);
  const a0 = utc(2026, 12, 9, 23);
  it("no market: hourly only", () => {
    const got = walk(src, ctx([]), a0, a0 + DAY);
    assert.deepEqual(
      got.map((s) => s.at_ms),
      hours(a0, a0 + DAY),
    );
  });
  it("a final market adds no bursts", () => {
    const got = walk(src, ctx([{ ws: a0, we: a0 + DAY, final: true }]), a0, a0 + 2 * DAY);
    assert.deepEqual(
      got.map((s) => s.at_ms),
      hours(a0, a0 + 2 * DAY),
    );
  });
  it("two overlapping markets: the union of their anchors, each burst slot once", () => {
    const c = ctx([
      { ws: a0, we: a0 + 2 * DAY },
      { ws: a0 + DAY, we: a0 + 3 * DAY },
    ]);
    const anchors = [a0, a0 + DAY, a0 + 2 * DAY, a0 + 3 * DAY];
    const got = walk(src, c, a0 - HOUR, a0 + 4 * DAY);
    assert.deepEqual(
      got.map((s) => iso(s.at_ms)),
      expected(a0 - HOUR, a0 + 4 * DAY, anchors).map(iso),
    );
  });
  it("a market whose window has not started yet already gets its a_0 burst", () => {
    const got = walk(src, ctx([{ ws: a0 + DAY, we: a0 + 2 * DAY }]), a0, a0 + DAY + 4 * HOUR);
    const set = new Set(got.map((s) => s.at_ms));
    assert.ok(set.has(a0 + DAY + 135 * MIN), "a_0 burst");
    assert.ok(!set.has(a0 + 135 * MIN), "the day before is not an anchor of this market");
  });
});

describe("§20.14.2 schedule: DST-safe anchors per local date", () => {
  const cases: [string, string, number[]][] = [
    // Europe/Zurich spring forward 2027-03-28: 08:00 CET = 07:00Z, then 08:00 CEST = 06:00Z
    [
      "Europe/Zurich spring",
      "Europe/Zurich",
      [utc(2027, 3, 27, 7), utc(2027, 3, 28, 6), utc(2027, 3, 29, 6)],
    ],
    // Europe/Zurich fall back 2026-10-25: 08:00 CEST = 06:00Z, then 08:00 CET = 07:00Z
    [
      "Europe/Zurich autumn",
      "Europe/Zurich",
      [utc(2026, 10, 24, 6), utc(2026, 10, 25, 7), utc(2026, 10, 26, 7)],
    ],
    // America/Denver spring forward 2027-03-14: 08:00 MST = 15:00Z, then 08:00 MDT = 14:00Z
    [
      "America/Denver spring",
      "America/Denver",
      [utc(2027, 3, 13, 15), utc(2027, 3, 14, 14), utc(2027, 3, 15, 14)],
    ],
    // America/Denver fall back 2026-11-01: 08:00 MDT = 14:00Z, then 08:00 MST = 15:00Z
    [
      "America/Denver autumn",
      "America/Denver",
      [utc(2026, 10, 31, 14), utc(2026, 11, 1, 15), utc(2026, 11, 2, 15)],
    ],
    [
      "Asia/Tokyo (no DST) same week",
      "Asia/Tokyo",
      [utc(2027, 3, 26, 23), utc(2027, 3, 27, 23), utc(2027, 3, 28, 23)],
    ],
  ];
  for (const [label, tz, anchors] of cases)
    it(`${label}: bursts follow 08:00 local on each date`, () => {
      const src = withTz(tz);
      const from = anchors[0]! - 6 * HOUR;
      const to = anchors[2]! + 6 * HOUR;
      const got = walk(src, ctx([{ ws: anchors[0]!, we: anchors[2]! }]), from, to);
      assert.deepEqual(
        got.map((s) => iso(s.at_ms)),
        expected(from, to, anchors).map(iso),
      );
    });
});

describe("§20.14.2 schedule: recording and retired (R7)", () => {
  const a0 = utc(2026, 12, 9, 23);
  it("recording: bursts at EVERY day boundary, no market needed; otherwise hourly; kind recording", () => {
    const src = withTz("Asia/Tokyo", { status: "recording" });
    const from = a0 - 6 * HOUR;
    const to = a0 + 3 * DAY;
    const got = walk(src, ctx([]), from, to);
    const anchors = [a0, a0 + DAY, a0 + 2 * DAY, a0 + 3 * DAY];
    assert.deepEqual(
      got.map((s) => iso(s.at_ms)),
      expected(from, to, anchors).map(iso),
    );
    assert.ok(
      got.every((s) => s.kind === "recording"),
      JSON.stringify([...new Set(got.map((s) => s.kind))]),
    );
  });
  it("retired: slots (with bursts) until the last open market's window_end + 72 h, then null", () => {
    const src = withTz("Asia/Tokyo", { status: "retired" });
    const we = a0 + 2 * DAY;
    const c = ctx([{ ws: a0, we }]);
    const got = walk(src, c, a0 - HOUR, we + 80 * HOUR);
    const last = got[got.length - 1]!.at_ms;
    assert.ok(last < we + 72 * HOUR, `last slot ${iso(last)} must be before window_end + 72 h`);
    assert.ok(last >= we + 71 * HOUR, `slots continue up to the bound (${iso(last)})`);
    assert.equal(nextSlot(src, c, we + 72 * HOUR), null);
    const set = new Set(got.map((s) => s.at_ms));
    assert.ok(set.has(we + 135 * MIN), "the a_N burst is kept for a retired source");
  });
  it("retired with only final markets: null", () => {
    const src = withTz("Asia/Tokyo", { status: "retired" });
    assert.equal(nextSlot(src, ctx([{ ws: a0, we: a0 + DAY, final: true }]), a0), null);
  });
  it("manual DEPTH_GAIN entry: never scheduled (O23)", () => {
    const src = withTz("Asia/Tokyo", { settlement: "manual" });
    assert.equal(nextSlot(src, ctx([{ ws: a0, we: a0 + DAY }]), a0), null);
  });
});
