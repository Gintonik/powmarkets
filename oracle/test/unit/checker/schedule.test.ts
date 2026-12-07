// Milestone C, schedule.ts: "what to fetch when" (docs/oracle.md §3.5 D24, §16 "Cadence"). National station files
// at their fetch_at UTC times with hourly retries while the expected day is missing (stopping at the next fetch_at,
// or at window_end + 72 h of the last open market); resort pages hourly plus every 15 min inside the learned update
// window (median local stamp time ± 1 h, from the last 14 days); recording at 15 min; manual entries never (O23).
// Several days are walked, including both US DST changes of 2027 and the EU spring change.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOUR_MS,
  LEARN_MIN_OBSERVATIONS,
  LEARN_SPAN_MS,
  NO_DATA_TIMEOUT_MS,
  QUARTER_MS,
  WINDOW_HALF_MIN,
  WINDOW_MOVED_MIN,
  dayEndMs,
  expectedDay,
  learnUpdateWindow,
  nextSlot,
  windowMoved,
  type ScheduleCtx,
  type Slot,
  type UpdateWindow,
} from "../../../src/schedule.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { HOUR, sec, snowbird, utc, zer } from "../../helpers/checker.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

/** Every slot in (from, to), by walking nextSlot. */
function slots(src: SourceEntry, ctx: ScheduleCtx, from: number, to: number): Slot[] {
  const out: Slot[] = [];
  let t = from;
  for (let guard = 0; guard < 10_000; guard++) {
    const s = nextSlot(src, ctx, t);
    if (s === null || s.at_ms >= to) return out;
    assert.ok(s.at_ms > t, `nextSlot must move forward (${s.at_ms} after ${t})`);
    out.push(s);
    t = s.at_ms;
  }
  assert.fail("too many slots");
}
const ctx = (over: Partial<ScheduleCtx> = {}): ScheduleCtx => ({
  learned: null,
  markets: [],
  first_fetch_ms: 0,
  hasDay: () => true,
  ...over,
});
/** An open market on ZER over 17–20 Nov 2026 (§4.8: retries only for days inside an open market's window). */
const OPEN_M = {
  window_start: sec(utc(2026, 11, 17, 6)),
  window_end: sec(utc(2026, 11, 21, 6)),
  final: false,
};
const iso = (s: Slot[]): string[] =>
  s.map(
    (x) => `${new Date(x.at_ms).toISOString().slice(5, 16)} ${x.kind}${x.day ? " " + x.day : ""}`,
  );
const enabledResort = (over: Partial<SourceEntry> = {}): SourceEntry =>
  snowbird({ status: "enabled", ...over });
/** Denver local wall time → instant, for a known offset (MST −7, MDT −6). */
const den = (y: number, mo: number, d: number, h: number, mi: number, off: 6 | 7): number =>
  utc(y, mo, d, h + off, mi);

describe("schedule: constants", () => {
  it("15 min, 1 h, 14 days, 3 stamps, ±60 min, 30 min, 72 h", () => {
    assert.equal(QUARTER_MS, 900_000);
    assert.equal(HOUR_MS, 3_600_000);
    assert.equal(LEARN_SPAN_MS, 1_209_600_000);
    assert.equal(LEARN_MIN_OBSERVATIONS, 3);
    assert.equal(WINDOW_HALF_MIN, 60);
    assert.equal(WINDOW_MOVED_MIN, 30);
    assert.equal(NO_DATA_TIMEOUT_MS, 259_200_000);
  });
});

describe("schedule: the learned update window (median local stamp ± 1 h)", () => {
  const NOW = utc(2026, 12, 10, 0);
  const at = (d: number, h: number, m: number, s = 0): number => utc(2026, 12, d, h + 7, m, s); // MST

  it("median of five Snowbird-style morning stamps (local minutes, lower median)", () => {
    const stamps = [at(1, 5, 30), at(2, 5, 0), at(3, 6, 15), at(4, 7, 0), at(5, 5, 45)];
    assert.deepEqual(learnUpdateWindow(enabledResort(), stamps, NOW), {
      median_min: 345,
      from_min: 285,
      to_min: 405,
    });
  });

  it("even count → the lower median", () => {
    const stamps = [at(1, 5, 0), at(2, 5, 30), at(3, 5, 45), at(4, 6, 15)];
    assert.equal(learnUpdateWindow(enabledResort(), stamps, NOW)?.median_min, 330);
  });

  it("fewer than 3 stamps → null; exactly 3 → a window", () => {
    assert.equal(learnUpdateWindow(enabledResort(), [], NOW), null);
    assert.equal(learnUpdateWindow(enabledResort(), [at(1, 5, 30), at(2, 5, 30)], NOW), null);
    assert.equal(
      learnUpdateWindow(enabledResort(), [at(1, 5, 30), at(2, 5, 30), at(3, 5, 30)], NOW)
        ?.median_min,
      330,
    );
  });

  it("seconds are dropped", () => {
    const stamps = [at(1, 5, 30, 59), at(2, 5, 30, 1), at(3, 5, 30, 30)];
    assert.equal(learnUpdateWindow(enabledResort(), stamps, NOW)?.median_min, 330);
  });

  it("only the last 14 days count: now − 14 d included, 1 ms older excluded, future excluded", () => {
    const old = NOW - LEARN_SPAN_MS;
    const base = [at(5, 6, 0), at(6, 6, 0)];
    // Two stamps inside + a third one at the edge: 3 stamps make a window, 2 do not.
    assert.notEqual(
      learnUpdateWindow(enabledResort(), [...base, old], NOW),
      null,
      "exactly 14 days old counts",
    );
    assert.equal(learnUpdateWindow(enabledResort(), [...base, old - 1], NOW), null);
    assert.equal(learnUpdateWindow(enabledResort(), [...base, NOW + 1], NOW), null);
    assert.notEqual(learnUpdateWindow(enabledResort(), [...base, NOW], NOW), null);
  });

  it("local time across DST: 05:30 MST and 05:30 MDT are the same minute", () => {
    const stamps = [
      den(2027, 3, 12, 5, 30, 7),
      den(2027, 3, 13, 5, 30, 7),
      den(2027, 3, 14, 5, 30, 6),
      den(2027, 3, 15, 5, 30, 6),
      den(2027, 3, 16, 5, 30, 6),
    ];
    assert.deepEqual(learnUpdateWindow(enabledResort(), stamps, utc(2027, 3, 17, 0)), {
      median_min: 330,
      from_min: 270,
      to_min: 390,
    });
  });

  it("the zone is report.tz when present", () => {
    const e = enabledResort();
    e.report = { ...e.report, tz: "America/Los_Angeles" };
    const stamps = [at(1, 6, 30), at(2, 6, 30), at(3, 6, 30)]; // 06:30 MST = 05:30 PST
    assert.equal(learnUpdateWindow(e, stamps, NOW)?.median_min, 330);
  });

  it("wraps around midnight modulo 1440", () => {
    const stamps = [at(1, 0, 30), at(2, 0, 30), at(3, 0, 30)];
    assert.deepEqual(learnUpdateWindow(enabledResort(), stamps, NOW), {
      median_min: 30,
      from_min: 1410,
      to_min: 90,
    });
  });

  it("windowMoved: > 30 min only; null on either side is no move", () => {
    const w = (m: number): UpdateWindow => ({ median_min: m, from_min: m - 60, to_min: m + 60 });
    assert.equal(windowMoved(w(330), w(360)), false);
    assert.equal(windowMoved(w(330), w(300)), false);
    assert.equal(windowMoved(w(330), w(361)), true);
    assert.equal(windowMoved(w(330), w(299)), true);
    assert.equal(windowMoved(null, w(330)), false);
    assert.equal(windowMoved(w(330), null), false);
  });
});

describe("schedule: day ends and the expected day", () => {
  it("dayEndMs: label start (ZER, UTC 06:00) and label end (Snowbird, 05:30 Denver, DST)", () => {
    assert.equal(dayEndMs(zer().day, "2026-11-19"), utc(2026, 11, 20, 6));
    assert.equal(dayEndMs(enabledResort().day, "2027-03-13"), utc(2027, 3, 13, 12, 30));
    assert.equal(dayEndMs(enabledResort().day, "2027-03-14"), utc(2027, 3, 14, 11, 30));
    assert.equal(dayEndMs(enabledResort().day, "2027-11-07"), utc(2027, 11, 7, 12, 30));
  });

  it("expectedDay: the latest day with day_end + publish_lag ≤ t (ZER lag 150 min)", () => {
    assert.equal(expectedDay(zer(), utc(2026, 11, 20, 8, 30)), "2026-11-19");
    assert.equal(expectedDay(zer(), utc(2026, 11, 20, 8, 30) - 1), "2026-11-18");
    assert.equal(expectedDay(zer(), utc(2026, 11, 20, 12, 30)), "2026-11-19");
    assert.equal(expectedDay(zer({ publish_lag_min: 0 }), utc(2026, 11, 20, 6)), "2026-11-19");
  });

  it("expectedDay across the EU spring change (day ends 07:00 Europe/Zurich, lag 150)", () => {
    const e = zer({ day: { tz: "Europe/Zurich", ends_at: "07:00", label: "end" } });
    // 2027-03-27 ends 07:00 CET = 06:00Z; 2027-03-28 ends 07:00 CEST = 05:00Z.
    assert.equal(expectedDay(e, utc(2027, 3, 27, 8, 30)), "2027-03-27");
    assert.equal(expectedDay(e, utc(2027, 3, 27, 8, 30) - 1), "2027-03-26");
    assert.equal(expectedDay(e, utc(2027, 3, 28, 7, 30)), "2027-03-28");
    assert.equal(expectedDay(e, utc(2027, 3, 28, 7, 30) - 1), "2027-03-27");
  });
});

describe("schedule: manual, recording, retired", () => {
  it("manual entries are never scheduled (O23)", () => {
    for (const base of [zer(), enabledResort(), zer({ status: "recording" })]) {
      const m = { ...base, settlement: "manual" as const };
      delete (m as Partial<SourceEntry>).parser;
      delete (m as Partial<SourceEntry>).fetch_at;
      assert.equal(nextSlot(m, ctx({ hasDay: () => false }), utc(2026, 11, 20, 0)), null);
    }
  });

  it("recording: every 15 min all day, whatever the kind (96 a day)", () => {
    for (const src of [zer({ status: "recording" }), snowbird()]) {
      const day = slots(src, ctx(), utc(2026, 11, 20, 0) - 1, utc(2026, 11, 21, 0));
      assert.equal(day.length, 96);
      assert.ok(day.every((s) => s.kind === "recording" && s.at_ms % QUARTER_MS === 0));
      assert.equal(day[0]!.at_ms, utc(2026, 11, 20, 0));
    }
    assert.equal(
      nextSlot(snowbird(), ctx(), utc(2026, 11, 20, 12, 7))?.at_ms,
      utc(2026, 11, 20, 12, 15),
    );
    assert.equal(
      nextSlot(snowbird(), ctx(), utc(2026, 11, 20, 12, 15) - 1)?.at_ms,
      utc(2026, 11, 20, 12, 15),
    );
    assert.equal(
      nextSlot(snowbird(), ctx(), utc(2026, 11, 20, 12, 15))?.at_ms,
      utc(2026, 11, 20, 12, 30),
    );
  });

  it("retired: only while an open market's window_end + 72 h lies ahead", () => {
    const r = zer({ status: "retired" });
    assert.equal(nextSlot(r, ctx(), utc(2026, 11, 20, 0)), null);
    const open = ctx({ markets: [OPEN_M] });
    assert.deepEqual(nextSlot(r, open, utc(2026, 11, 23, 9)), {
      at_ms: utc(2026, 11, 23, 12, 30),
      kind: "fetch_at",
      day: "2026-11-22",
    });
    assert.equal(nextSlot(r, open, utc(2026, 11, 24, 5)), null, "08:30Z is past 24 Nov 06:00Z");
    const done = ctx({ markets: [{ ...OPEN_M, final: true }] });
    assert.equal(nextSlot(r, done, utc(2026, 11, 22, 0)), null);
  });
});

describe("schedule: national station files (fetch_at + hourly retries)", () => {
  const Z = zer(); // fetch_at 08:30Z, 12:30Z; lag 150 min

  it("only at fetch_at while the expected day is there, several days", () => {
    const s = slots(Z, ctx(), utc(2026, 11, 20, 0), utc(2026, 11, 23, 0));
    assert.deepEqual(iso(s), [
      "11-20T08:30 fetch_at 2026-11-19",
      "11-20T12:30 fetch_at 2026-11-19",
      "11-21T08:30 fetch_at 2026-11-20",
      "11-21T12:30 fetch_at 2026-11-20",
      "11-22T08:30 fetch_at 2026-11-21",
      "11-22T12:30 fetch_at 2026-11-21",
    ]);
  });

  it("expected day missing, no open market: no retries, only fetch_at (§4.8 amends D24)", () => {
    const c = ctx({ hasDay: (d) => d !== "2026-11-19" });
    const s = slots(Z, c, utc(2026, 11, 20, 8), utc(2026, 11, 21, 13));
    assert.deepEqual(iso(s), [
      "11-20T08:30 fetch_at 2026-11-19",
      "11-20T12:30 fetch_at 2026-11-19",
      "11-21T08:30 fetch_at 2026-11-20",
      "11-21T12:30 fetch_at 2026-11-20",
    ]);
  });

  it("expected day missing inside an open market's window: hourly retries", () => {
    const c = ctx({ hasDay: (d) => d !== "2026-11-19", markets: [OPEN_M] });
    const s = slots(Z, c, utc(2026, 11, 20, 8), utc(2026, 11, 20, 13));
    assert.deepEqual(iso(s), [
      "11-20T08:30 fetch_at 2026-11-19",
      "11-20T09:30 retry 2026-11-19",
      "11-20T10:30 retry 2026-11-19",
      "11-20T11:30 retry 2026-11-19",
      "11-20T12:30 fetch_at 2026-11-19",
    ]);
  });

  it("a retry chain ends as soon as the day is pinned (hasDay read at call time)", () => {
    let pinned = false;
    const c = ctx({ hasDay: (d) => d !== "2026-11-19" || pinned, markets: [OPEN_M] });
    assert.equal(nextSlot(Z, c, utc(2026, 11, 20, 9, 30))?.at_ms, utc(2026, 11, 20, 10, 30));
    pinned = true;
    assert.deepEqual(nextSlot(Z, c, utc(2026, 11, 20, 10, 30)), {
      at_ms: utc(2026, 11, 20, 12, 30),
      kind: "fetch_at",
      day: "2026-11-19",
    });
  });

  it("with an open market the retries run until window_end + 72 h (exclusive)", () => {
    const c = ctx({ hasDay: (d) => d !== "2026-11-19", markets: [OPEN_M] });
    assert.deepEqual(nextSlot(Z, c, utc(2026, 11, 22, 13, 0)), {
      at_ms: utc(2026, 11, 22, 13, 30),
      kind: "retry",
      day: "2026-11-19",
    });
    assert.deepEqual(nextSlot(Z, c, utc(2026, 11, 24, 5, 0)), {
      at_ms: utc(2026, 11, 24, 5, 30),
      kind: "retry",
      day: "2026-11-19",
    });
    assert.deepEqual(nextSlot(Z, c, utc(2026, 11, 24, 5, 30)), {
      at_ms: utc(2026, 11, 24, 8, 30),
      kind: "fetch_at",
      day: "2026-11-23",
    });
    // The bound itself is excluded: fetch_at on the hour (lag 0) puts a retry exactly on 24 Nov 06:00Z.
    const Z0 = zer({ fetch_at: ["08:00Z", "12:00Z"], publish_lag_min: 0 });
    assert.deepEqual(nextSlot(Z0, c, utc(2026, 11, 24, 4)), {
      at_ms: utc(2026, 11, 24, 5),
      kind: "retry",
      day: "2026-11-19",
    });
    assert.equal(nextSlot(Z0, c, utc(2026, 11, 24, 5))?.at_ms, utc(2026, 11, 24, 8));
  });

  it("a final market does not extend the retries", () => {
    const c = ctx({
      hasDay: (d) => d !== "2026-11-19",
      markets: [{ ...OPEN_M, final: true }],
    });
    assert.deepEqual(nextSlot(Z, c, utc(2026, 11, 21, 8, 30)), {
      at_ms: utc(2026, 11, 21, 12, 30),
      kind: "fetch_at",
      day: "2026-11-20",
    });
  });

  it("a retry on a fetch_at instant is one slot, kind fetch_at", () => {
    const two = zer({ fetch_at: ["08:30Z", "09:30Z"] });
    const c = ctx({ hasDay: (d) => d !== "2026-11-19", markets: [OPEN_M] });
    const s = slots(two, c, utc(2026, 11, 20, 8), utc(2026, 11, 20, 11));
    assert.deepEqual(iso(s), [
      "11-20T08:30 fetch_at 2026-11-19",
      "11-20T09:30 fetch_at 2026-11-19",
      "11-20T10:30 retry 2026-11-19",
    ]);
  });

  it("one fetch_at a day (Météo-France style 07:30Z)", () => {
    const mf = zer({ fetch_at: ["07:30Z"], publish_lag_min: 0 });
    const s = slots(mf, ctx(), utc(2026, 11, 20, 0), utc(2026, 11, 22, 0));
    assert.deepEqual(
      s.map((x) => x.at_ms),
      [utc(2026, 11, 20, 7, 30), utc(2026, 11, 21, 7, 30)],
    );
  });
});

describe("schedule: resort pages (hourly + 15 min in the learned window)", () => {
  const W: UpdateWindow = { median_min: 390, from_min: 330, to_min: 450 }; // 05:30–07:30 local

  it("no learned window yet → hourly on the hour only", () => {
    const s = slots(enabledResort(), ctx(), utc(2026, 12, 1, 0), utc(2026, 12, 1, 4));
    assert.deepEqual(
      s.map((x) => [x.at_ms, x.kind]),
      [
        [utc(2026, 12, 1, 1), "hourly"],
        [utc(2026, 12, 1, 2), "hourly"],
        [utc(2026, 12, 1, 3), "hourly"],
      ],
    );
  });

  it("winter day (MST): 05:30–07:15 local every 15 min, hourly elsewhere", () => {
    const s = slots(
      enabledResort(),
      ctx({ learned: W }),
      utc(2026, 12, 1, 10, 30),
      utc(2026, 12, 1, 16, 30),
    );
    assert.deepEqual(iso(s), [
      "12-01T11:00 hourly",
      "12-01T12:00 hourly",
      "12-01T12:30 window",
      "12-01T12:45 window",
      "12-01T13:00 window",
      "12-01T13:15 window",
      "12-01T13:30 window",
      "12-01T13:45 window",
      "12-01T14:00 window",
      "12-01T14:15 window",
      "12-01T15:00 hourly",
      "12-01T16:00 hourly",
    ]);
  });

  it("over several days the count is 24 hourly + 8 window slots minus the 2 shared ones", () => {
    const s = slots(
      enabledResort(),
      ctx({ learned: W }),
      utc(2026, 12, 1, 7) - 1,
      utc(2026, 12, 4, 7),
    );
    assert.equal(s.length, 3 * (24 + 8 - 2));
  });

  it("DST start: the local window moves one hour earlier in UTC (13 vs 14 Mar 2027)", () => {
    const win = (d: number): number[] =>
      slots(enabledResort(), ctx({ learned: W }), utc(2027, 3, d, 7) - 1, utc(2027, 3, d + 1, 6))
        .filter((x) => x.kind === "window")
        .map((x) => x.at_ms);
    const q = (start: number): number[] =>
      Array.from({ length: 8 }, (_, i) => start + i * QUARTER_MS);
    assert.deepEqual(win(13), q(den(2027, 3, 13, 5, 30, 7)));
    assert.deepEqual(win(14), q(den(2027, 3, 14, 5, 30, 6)));
    assert.equal(den(2027, 3, 14, 5, 30, 6), utc(2027, 3, 14, 11, 30));
  });

  it("a window over the spring-forward gap (01:30–03:30 local, 14 Mar 2027) has 4 slots", () => {
    const g: UpdateWindow = { median_min: 150, from_min: 90, to_min: 210 };
    const w = slots(enabledResort(), ctx({ learned: g }), utc(2027, 3, 14, 7), utc(2027, 3, 14, 11))
      .filter((x) => x.kind === "window")
      .map((x) => x.at_ms);
    assert.deepEqual(w, [
      utc(2027, 3, 14, 8, 30), // 01:30 MST
      utc(2027, 3, 14, 8, 45), // 01:45 MST
      utc(2027, 3, 14, 9, 0), // 03:00 MDT
      utc(2027, 3, 14, 9, 15), // 03:15 MDT
    ]);
  });

  it("a window over the fall-back fold (00:30–02:30 local, 7 Nov 2027): both 01:xx passes, 12 slots", () => {
    const f: UpdateWindow = { median_min: 90, from_min: 30, to_min: 150 };
    const s = slots(
      enabledResort(),
      ctx({ learned: f }),
      utc(2027, 11, 7, 5, 59),
      utc(2027, 11, 7, 10, 1),
    );
    const w = s.filter((x) => x.kind === "window").map((x) => x.at_ms);
    assert.equal(w.length, 12);
    assert.equal(w[0], utc(2027, 11, 7, 6, 30)); // 00:30 MDT
    assert.equal(w[11], utc(2027, 11, 7, 9, 15)); // 02:15 MST
    assert.deepEqual(
      s.filter((x) => x.kind === "hourly").map((x) => x.at_ms),
      [utc(2027, 11, 7, 6), utc(2027, 11, 7, 10)],
    );
  });

  it("a station kind with fetch_at never gets the resort cadence", () => {
    const s = slots(zer(), ctx({ learned: W }), utc(2026, 12, 1, 0), utc(2026, 12, 2, 0));
    assert.ok(s.every((x) => x.kind === "fetch_at"));
    assert.equal(s.length, 2);
  });

  it("slots are exact instants (no jitter inside the pure schedule)", () => {
    const s = slots(enabledResort(), ctx({ learned: W }), utc(2026, 12, 1, 0), utc(2026, 12, 2, 0));
    assert.ok(s.every((x) => x.at_ms % QUARTER_MS === 0));
    assert.ok(s.filter((x) => x.kind === "hourly").every((x) => x.at_ms % HOUR === 0));
  });
});

describe("schedule: §4.8 review regressions", () => {
  const Z = zer();

  it("circular median: page changes at 23:55, 00:05, 00:15 learn 00:05 (window 23:05–01:05)", () => {
    const at = (d: number, h: number, m: number): number => utc(2026, 12, d, h + 7, m); // MST
    const stamps = [at(1, 23, 55), at(3, 0, 5), at(4, 0, 15)];
    assert.deepEqual(learnUpdateWindow(enabledResort(), stamps, utc(2026, 12, 10, 0)), {
      median_min: 5,
      from_min: 1385,
      to_min: 65,
    });
    const five = [at(1, 23, 50), at(2, 23, 58), at(4, 0, 2), at(5, 0, 10), at(6, 0, 20)];
    assert.equal(learnUpdateWindow(enabledResort(), five, utc(2026, 12, 10, 0))?.median_min, 2);
  });

  it("an old blank day with one open market gives no hourly retry", () => {
    const c = ctx({ hasDay: (d) => d !== "2026-11-10", markets: [OPEN_M] });
    const s = slots(Z, c, utc(2026, 11, 20, 0), utc(2026, 11, 21, 0));
    assert.ok(
      s.every((x) => x.kind === "fetch_at"),
      iso(s).join(", "),
    );
    assert.equal(s.length, 2);
  });

  it("a missing expected day outside every open market's window gives no retry", () => {
    // Market over 17–18 Nov, still open (not final); on 22 Nov the expected day 21 Nov is missing.
    const m = {
      window_start: sec(utc(2026, 11, 17, 6)),
      window_end: sec(utc(2026, 11, 19, 6)),
      final: false,
    };
    const c = ctx({ hasDay: (d) => d !== "2026-11-21", markets: [m] });
    const s = slots(Z, c, utc(2026, 11, 22, 0), utc(2026, 11, 22, 23));
    assert.deepEqual(iso(s), [
      "11-22T08:30 fetch_at 2026-11-21",
      "11-22T12:30 fetch_at 2026-11-21",
    ]);
  });

  it("no retries before the source's first recorded fetch (or with none)", () => {
    const missing = (d: string): boolean => d !== "2026-11-19";
    const none = ctx({ hasDay: missing, markets: [OPEN_M], first_fetch_ms: null });
    assert.equal(nextSlot(Z, none, utc(2026, 11, 20, 8, 30))?.at_ms, utc(2026, 11, 20, 12, 30));
    const later = ctx({
      hasDay: missing,
      markets: [OPEN_M],
      first_fetch_ms: utc(2026, 11, 20, 10),
    });
    assert.equal(nextSlot(Z, later, utc(2026, 11, 20, 8, 30))?.at_ms, utc(2026, 11, 20, 12, 30));
    assert.equal(nextSlot(Z, later, utc(2026, 11, 20, 12, 30))?.at_ms, utc(2026, 11, 20, 13, 30));
    const before = ctx({
      hasDay: missing,
      markets: [OPEN_M],
      first_fetch_ms: utc(2026, 11, 20, 8, 30),
    });
    assert.equal(nextSlot(Z, before, utc(2026, 11, 20, 8, 30))?.at_ms, utc(2026, 11, 20, 9, 30));
  });
});
