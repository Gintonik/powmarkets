// docs/oracle.md §13.3b "pow-web" (depth markets showed "0 cm so far" until a day closed):
// for a recorder feed with `metric: "DEPTH_GAIN"` and a non-null `so_far` on an open market, snowSoFar gives
// `window_total_mm = so_far.provisional_mm`, `status: "reported"` (unless the feed is stale) and `provisional: true`
// (false everywhere else); the completed `days` stay as they are. Settled phases are unchanged.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFeedFile, snowSoFar } from "../../src/readings.ts";
import { pdas } from "../../../common/test/helpers/program.ts";

const M0 = pdas.market(0n)[0].toBase58();
const NOW = Date.UTC(2026, 11, 11, 21) / 1000; // 2026-12-11T21:00Z, inside the window
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const WINDOW = [{ date: "2026-12-11" }, { date: "2026-12-12" }];

type Obj = Record<string, unknown>;
interface Pins {
  market_id: string;
  days: Obj[];
  total_mm_reported: number;
  notes: string[];
  so_far?: unknown;
}
interface Rec extends Obj {
  pins_by_market: Record<string, Pins>;
}
const pin0 = (f: Rec): Pins => f.pins_by_market[M0]!;
const SO_FAR = {
  start_mm: 1041,
  start_at: "2026-12-11T17:00:00Z",
  now_mm: 1092,
  now_at: "2026-12-11T20:00:00Z",
  open_day_mm: 51,
  provisional_mm: 76,
  provisional: true,
};
/** A depth (DEPTH_GAIN) recorder feed for source 40: day 2026-12-11 = 25 mm completed, day 2 open (+51). */
function depthRec(mut: (f: Rec) => void = () => undefined): Rec {
  const f: Rec = {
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
    pins_by_market: {
      [M0]: {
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
        notes: ["display only; this market settles by hand"],
        so_far: structuredClone(SO_FAR),
      },
    },
    powscout: null,
  };
  mut(f);
  return f;
}
const market = (phase = "open") => ({
  phase,
  source_id: 40,
  address: M0,
  market_id: "0",
  window_days: WINDOW,
});
const run = (
  f: Obj | null,
  phase = "open",
  kind: "recorder" | "checkers" = "recorder",
  now = NOW,
) =>
  snowSoFar(
    market(phase) as never,
    "Alyeska",
    f === null ? null : parseFeedFile(f, f["source_id"] as number, kind),
    now,
  ) as ReturnType<typeof snowSoFar> & { provisional?: unknown };

describe("§13.3b pow-web: a DEPTH_GAIN recorder feed with so_far on an open market", () => {
  it("the feed parses (so_far is additive)", () => {
    assert.ok(parseFeedFile(depthRec(), 40, "recorder"));
  });
  it("window_total_mm = so_far.provisional_mm (76), status reported, provisional true; days unchanged", () => {
    const s = run(depthRec());
    assert.equal(s.window_total_mm, 76);
    assert.equal(s.status, "reported");
    assert.equal(s.provisional, true);
    assert.deepEqual(
      s.days,
      [{ day: "2026-12-11", mm: 25 }],
      "the completed days stay as they are",
    );
  });
  it("day 1 with no completed day yet: provisional 50 → total 50 and reported (not waiting_first_report)", () => {
    const s = run(
      depthRec((f) => {
        pin0(f).days = [];
        pin0(f).total_mm_reported = 0;
        pin0(f).so_far = {
          ...SO_FAR,
          start_mm: 1016,
          start_at: "2026-12-10T17:00:00Z",
          now_mm: 1066,
          open_day_mm: 50,
          provisional_mm: 50,
        };
        f["latest"] = null;
      }),
    );
    assert.equal(s.window_total_mm, 50);
    assert.equal(s.status, "reported");
    assert.equal(s.provisional, true);
    assert.deepEqual(s.days, []);
  });
  it("an open day of 0 (under the 20 mm floor): total = completed days, still provisional", () => {
    const s = run(
      depthRec((f) => {
        pin0(f).so_far = { ...SO_FAR, now_mm: 1056, open_day_mm: 0, provisional_mm: 25 };
      }),
    );
    assert.equal(s.window_total_mm, 25);
    assert.equal(s.status, "reported");
    assert.equal(s.provisional, true);
  });
  it("amended: phase paused (window running) also shows the provisional total", () => {
    const s = run(depthRec(), "paused");
    assert.equal(s.window_total_mm, 76);
    assert.equal(s.status, "reported");
    assert.equal(s.provisional, true);
    assert.deepEqual(s.days, [{ day: "2026-12-11", mm: 25 }]);
  });
  it("a stale feed (generated 4 h ago) → feed_stale, still the provisional total", () => {
    const s = run(depthRec((f) => (f["generated_at"] = iso(NOW - 4 * 3_600))));
    assert.equal(s.status, "feed_stale");
    assert.equal(s.window_total_mm, 76);
    assert.equal(s.provisional, true);
  });
});

describe("§13.3b pow-web: provisional false everywhere else, behaviour unchanged", () => {
  for (const phase of ["result_in", "challenged", "settled_yes", "settled_no", "called_off"])
    it(`settled phase ${phase}: status settled, provisional false, the same as without so_far`, () => {
      const a = run(depthRec(), phase);
      const b = run(
        depthRec((f) => delete pin0(f).so_far),
        phase,
      );
      assert.equal(a.status, "settled");
      assert.equal(a.provisional, false);
      assert.deepEqual(a, b);
    });
  it("so_far null: provisional false, total = the completed days (25), the same as without so_far", () => {
    const a = run(depthRec((f) => (pin0(f).so_far = null)));
    const b = run(depthRec((f) => delete pin0(f).so_far));
    assert.equal(a.provisional, false);
    assert.equal(a.window_total_mm, 25);
    assert.equal(a.status, "reported");
    assert.deepEqual(a, b);
  });
  it("a recorder feed without metric DEPTH_GAIN carrying so_far: ignored (provisional false, unchanged)", () => {
    const a = run(depthRec((f) => delete f["metric"]));
    const b = run(
      depthRec((f) => {
        delete f["metric"];
        delete pin0(f).so_far;
      }),
    );
    assert.equal(a.provisional, false);
    assert.equal(a.window_total_mm, 25);
    assert.deepEqual(a, b);
  });
  it("an HN_SUM recorder feed (no metric, no so_far): provisional false, total from reported days", () => {
    const s = run(
      depthRec((f) => {
        delete f["metric"];
        delete f["depth_now"];
        delete pin0(f).so_far;
      }),
    );
    assert.equal(s.provisional, false);
    assert.equal(s.window_total_mm, 25);
    assert.equal(s.status, "reported");
  });
  it("a checkers feed: provisional false", () => {
    const f = depthRec((f) => {
      delete f["metric"];
      delete f["depth_now"];
      delete pin0(f).so_far;
      f["source_id"] = 1;
      f["latest"] = { ...(f["latest"] as Obj), checkers_agreeing: 2 };
      const p = pin0(f);
      p.days = [{ day: "2026-12-11", mm: 25, agreeing_checkers: 2, status: "locked" }];
      delete (p as Partial<Pins>).total_mm_reported;
      (p as unknown as Obj)["total_mm_agreed"] = 25;
      p.notes = [];
    });
    const s = run(f, "open", "checkers");
    assert.equal(s.status, "reported");
    assert.equal(s.window_total_mm, 25);
    assert.equal(s.provisional, false);
  });
  it("no feed at all: provisional false", () => {
    const s = run(null);
    assert.equal(s.status, "feed_unavailable");
    assert.equal(s.provisional, false);
  });
  for (const phase of ["opening", "waiting"])
    it(`a phase whose window is not running (${phase}): provisional false, the same as without so_far`, () => {
      // §13.3b amended: the provisional total applies while the window is running (open or paused) only.
      const a = run(depthRec(), phase);
      const b = run(
        depthRec((f) => delete pin0(f).so_far),
        phase,
      );
      assert.equal(a.provisional, false);
      assert.deepEqual(a, b);
    });
});

describe("audit: an inconsistent so_far is refused (read as none): provisional false, completed-days total", () => {
  const withSoFar = (patch: Obj) =>
    run(depthRec((f) => (pin0(f).so_far = { ...SO_FAR, ...patch })));
  const refused = (s: ReturnType<typeof run>, why: string) => {
    assert.equal(s.provisional, false, why);
    assert.equal(s.window_total_mm, 25, why);
    assert.equal(s.status, "reported", why);
    assert.deepEqual(s.days, [{ day: "2026-12-11", mm: 25 }], why);
  };
  it("the valid case alongside: 1041 → 1092, open 51, provisional 25 + 51 = 76 is accepted", () => {
    const s = withSoFar({});
    assert.equal(s.provisional, true);
    assert.equal(s.window_total_mm, 76);
  });
  it("(a) provisional_mm ≠ total + open (77 instead of 76)", () => {
    refused(withSoFar({ provisional_mm: 77 }), "provisional off by one");
    refused(withSoFar({ provisional_mm: 51 }), "provisional without the completed days");
  });
  it("(b) open_day_mm ≠ the floored rise (50 for a 51 mm rise, provisional consistent with it)", () => {
    refused(withSoFar({ open_day_mm: 50, provisional_mm: 75 }), "open 50 for a 51 rise");
  });
  it("(c) a rise of 1500 (1041 → 2541), open 1500, provisional 1525", () => {
    refused(withSoFar({ now_mm: 2541, open_day_mm: 1500, provisional_mm: 1525 }), "rise over 1000");
  });
  it("(c) boundary: a rise of exactly 1000 is accepted, 1001 refused", () => {
    const ok = withSoFar({ now_mm: 2041, open_day_mm: 1000, provisional_mm: 1025 });
    assert.equal(ok.provisional, true);
    assert.equal(ok.window_total_mm, 1025);
    refused(withSoFar({ now_mm: 2042, open_day_mm: 1001, provisional_mm: 1026 }), "rise 1001");
  });
  it("(d) provisional_mm = Number.MAX_SAFE_INTEGER", () => {
    refused(withSoFar({ provisional_mm: Number.MAX_SAFE_INTEGER }), "MAX_SAFE_INTEGER");
  });
  it("(e) a 19 mm rise (1041 → 1060) with open 19 (must be 0), provisional 44", () => {
    refused(withSoFar({ now_mm: 1060, open_day_mm: 19, provisional_mm: 44 }), "19 under the floor");
    const ok = withSoFar({ now_mm: 1060, open_day_mm: 0, provisional_mm: 25 });
    assert.equal(ok.provisional, true, "19 mm with open 0 is the consistent form");
    assert.equal(ok.window_total_mm, 25);
  });
  it("a negative change with open 0 is accepted; with a negative open it is refused", () => {
    assert.equal(withSoFar({ now_mm: 1000, open_day_mm: 0, provisional_mm: 25 }).provisional, true);
    refused(withSoFar({ now_mm: 1000, open_day_mm: -41, provisional_mm: -16 }), "negative open");
  });
  it("day 1, no completed day: an inconsistent so_far leaves the market waiting_first_report", () => {
    const s = run(
      depthRec((f) => {
        pin0(f).days = [];
        pin0(f).total_mm_reported = 0;
        pin0(f).so_far = {
          ...SO_FAR,
          start_mm: 1016,
          now_mm: 1066,
          open_day_mm: 50,
          provisional_mm: 51,
        };
        f["latest"] = null;
      }),
    );
    assert.equal(s.provisional, false);
    assert.equal(s.status, "waiting_first_report");
    assert.equal(s.window_total_mm, null);
  });
});
