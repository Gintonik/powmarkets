// The "measured so far" line on the forecast chart: from the display recorder's hourly depth
// readings (`hours`), by the same rule as the totals, so it always meets the official numbers: the counted days' ends
// (the day chips) and the provisional "so far". Derived numbers only: never a raw depth, never the station.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFeedFile, snowSoFar } from "../../src/readings.ts";
import { publicSoFar } from "../../src/redact.ts";
import { pdas } from "../../../common/test/helpers/program.ts";

const M0 = pdas.market(0n)[0].toBase58();
const S = (iso: string) => Date.parse(iso) / 1000;
const NOW = S("2026-12-11T21:00:00Z");
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
// two Anchorage measuring days (08:00 local = 17:00Z), named by their end date
const WINDOW = [
  { date: "2026-12-11", start: S("2026-12-10T17:00:00Z"), end: S("2026-12-11T17:00:00Z") },
  { date: "2026-12-12", start: S("2026-12-11T17:00:00Z"), end: S("2026-12-12T17:00:00Z") },
];
const HOURS = [
  { at: "2026-12-10T17:00:00Z", mm: 1016 }, // the window start itself: the line starts at 0 anyway
  { at: "2026-12-10T18:00:00Z", mm: 1016 },
  { at: "2026-12-10T20:00:00Z", mm: 1030 }, // +14: under the 20 mm floor, counts 0
  { at: "2026-12-11T05:00:00Z", mm: 1060 }, // +44
  { at: "2026-12-11T17:00:00Z", mm: 1041 }, // the day's end: +25, the official day
  { at: "2026-12-11T18:00:00Z", mm: 1050 }, // open day +9: 0
  { at: "2026-12-11T20:00:00Z", mm: 1092 }, // open day +51: 25 + 51 = 76, the provisional total
];

type Obj = Record<string, unknown>;
function rec(mut: (pin: Obj, f: Obj) => void = () => undefined): Obj {
  const pin: Obj = {
    market_id: "0",
    days: [
      {
        day: "2026-12-11",
        mm: 25,
        start_mm: 1016,
        end_mm: 1041,
        agreeing_checkers: 0,
        status: "reported",
      },
    ],
    total_mm_reported: 25,
    so_far: {
      start_mm: 1041,
      start_at: "2026-12-11T17:00:00Z",
      now_mm: 1092,
      now_at: "2026-12-11T20:00:00Z",
      open_day_mm: 51,
      provisional_mm: 76,
      provisional: true,
    },
    hours: structuredClone(HOURS),
    notes: ["display only; this market settles by hand"],
  };
  const f: Obj = {
    v: 1,
    display_only: true,
    source_id: 40,
    metric: "DEPTH_GAIN",
    depth_now: { mm: 1092, at: "2026-12-11T20:00:00Z" },
    generated_at: iso(NOW - 60),
    latest: {
      day: "2026-12-11",
      mm: 25,
      value_text: "25 mm",
      period: "day",
      stamp_as_printed: null,
      stamp_utc: "2026-12-11T17:00:00Z",
      fetched_at: iso(NOW - 120),
      parse_ok: true,
      checkers_agreeing: 0,
    },
    last_error_kind: null,
    last_checked_at: iso(NOW - 120),
    typical_update_local: null,
    tz: "America/Anchorage",
    pins_by_market: { [M0]: pin },
    powscout: null,
  };
  mut(pin, f);
  return f;
}
const so = (f: Obj, now = NOW, phase: "open" | "settled_yes" | "waiting" = "open") =>
  snowSoFar(
    { phase, source_id: 40, address: M0, market_id: "0", window_days: WINDOW },
    "Station X",
    parseFeedFile(f, 40, "recorder"),
    now,
  );

describe("measured so far line", () => {
  it("follows the settlement rule hour by hour and meets the official numbers", () => {
    const s = so(rec());
    assert.deepEqual(s.measured?.line, [
      [S("2026-12-10T17:00:00Z"), 0],
      [S("2026-12-10T18:00:00Z"), 0],
      [S("2026-12-10T20:00:00Z"), 0],
      [S("2026-12-11T05:00:00Z"), 25], // +44 then settled to +25: held at the day's official 25
      [S("2026-12-11T17:00:00Z"), 25],
      [S("2026-12-11T18:00:00Z"), 25],
      [S("2026-12-11T20:00:00Z"), 76],
    ]);
    assert.deepEqual(s.measured.marks, [
      { day: "2026-12-11", at: S("2026-12-11T17:00:00Z"), mm: 25, total_mm: 25 },
    ]);
    // the end of the line is the "so far" number; each mark is its day chip
    assert.equal(s.measured.line.at(-1)?.[1], s.window_total_mm);
    assert.deepEqual(
      s.measured.marks.map((k) => ({ day: k.day, mm: k.mm })),
      s.days,
    );
  });
  it("never goes down: settling holds the day's high, capped by the day's end", () => {
    // the open day: +51 at 19:00, settles to +40 at 19:30, +45 at 20:00 (the latest: the provisional total)
    const s = so(
      rec((pin) => {
        (pin.hours as Obj[]).splice(
          6,
          1,
          { at: "2026-12-11T19:00:00Z", mm: 1092 },
          { at: "2026-12-11T19:30:00Z", mm: 1081 },
          { at: "2026-12-11T20:00:00Z", mm: 1086 },
        );
        (pin.so_far as Obj).now_mm = 1086;
        (pin.so_far as Obj).open_day_mm = 45;
        (pin.so_far as Obj).provisional_mm = 70;
      }),
    );
    const v = (s.measured?.line ?? []).map(([, mm]) => mm);
    for (let i = 1; i < v.length; i++)
      assert.ok((v[i] as number) >= (v[i - 1] as number), `down at ${i}: ${v.join(",")}`);
    assert.deepEqual(v.slice(-3), [70, 70, 70]);
    assert.equal(v.at(-1), s.window_total_mm);
  });
  it("the official day wins at its end, also without a reading there", () => {
    const s = so(rec((pin) => ((pin.hours as Obj[]).splice(4, 1), undefined)));
    assert.deepEqual(
      s.measured?.line.find(([t]) => t === S("2026-12-11T17:00:00Z")),
      [S("2026-12-11T17:00:00Z"), 25],
    );
  });
  it("none before the window starts", () => {
    assert.equal(so(rec(), S("2026-12-10T16:00:00Z")).measured, null);
  });
  it("after close: the whole window, nothing after its end", () => {
    const f = rec((pin) => {
      pin.days = [
        {
          day: "2026-12-11",
          mm: 25,
          start_mm: 1016,
          end_mm: 1041,
          agreeing_checkers: 0,
          status: "reported",
        },
        {
          day: "2026-12-12",
          mm: 60,
          start_mm: 1041,
          end_mm: 1101,
          agreeing_checkers: 0,
          status: "reported",
        },
      ];
      pin.total_mm_reported = 85;
      pin.so_far = null;
      (pin.hours as Obj[]).push(
        { at: "2026-12-12T17:00:00Z", mm: 1101 },
        { at: "2026-12-12T19:00:00Z", mm: 1300 },
      );
    });
    const s = so(f, S("2026-12-13T00:00:00Z"), "settled_yes");
    assert.deepEqual(s.measured?.line.at(-1), [S("2026-12-12T17:00:00Z"), 85]);
    assert.deepEqual(
      s.measured.marks.map((k) => k.total_mm),
      [25, 85],
    );
    // the second day's hours now hang on its own start anchor
    assert.deepEqual(
      s.measured.line.find(([t]) => t === S("2026-12-11T20:00:00Z")),
      [S("2026-12-11T20:00:00Z"), 76],
    );
  });
  it("a broken rise (over 1000 mm) is left out", () => {
    const s = so(rec((pin) => (pin.hours as Obj[]).push({ at: "2026-12-11T19:00:00Z", mm: 2100 })));
    assert.ok(!s.measured?.line.some(([t]) => t === S("2026-12-11T19:00:00Z")));
  });
  it("absent or malformed hours: no line, everything else unchanged", () => {
    const bad: ((pin: Obj) => void)[] = [
      (pin) => delete pin.hours,
      (pin) => (pin.hours = "x"),
      (pin) => (pin.hours = [{ at: "2026-12-10T18:00:00Z", mm: 1.5 }]),
      (pin) =>
        (pin.hours = [
          { at: "2026-12-10T19:00:00Z", mm: 1 },
          { at: "2026-12-10T18:00:00Z", mm: 1 },
        ]),
      (pin) => (pin.hours = [{ at: "yesterday", mm: 1 }]),
      (pin) =>
        (pin.hours = Array.from({ length: 800 }, (_, i) => ({
          at: iso(S("2026-12-10T17:00:00Z") + i * 3600),
          mm: 1,
        }))),
    ];
    for (const b of bad) {
      const s = so(rec(b));
      assert.equal(s.measured, null);
      assert.equal(s.window_total_mm, 76);
      assert.equal(s.status, "reported");
    }
  });
  it("the oracle's shape: an empty array is no line; sub-hourly reading times are fine", () => {
    assert.equal(so(rec((pin) => (pin.hours = []))).measured, null);
    const s = so(
      rec((pin) => (pin.hours as Obj[]).splice(5, 1, { at: "2026-12-11T18:50:00Z", mm: 1070 })),
    );
    assert.deepEqual(
      s.measured?.line.find(([t]) => t === S("2026-12-11T18:50:00Z")),
      [S("2026-12-11T18:50:00Z"), 54],
    );
  });
  it("only for depth recorder feeds", () => {
    assert.equal(so(rec((_, f) => delete f.metric)).measured, null);
  });
  it("public while open: derived numbers only, no raw depth", () => {
    const p = publicSoFar(so(rec()));
    assert.ok(p.measured);
    const raw = new Set(HOURS.map((h) => h.mm));
    for (const [, v] of p.measured.line) assert.ok(!raw.has(v), `raw depth ${v}`);
    assert.doesNotMatch(JSON.stringify(p.measured), /Station X|start_mm|now_mm/);
  });
});
