// docs/oracle.md §20.14.7 depth alerts (signer outbox; alerts never change a value, O50), at n and n + 1:
//  - depth_drop: an anchor pin more than 300 mm below the previous boundary's pin (checked when either of the pair is
//    pinned); subject depth_drop:<letter>:<source_id>:<lower anchor UTC>;
//  - depth_flat: at an anchor pin a, depth_seen has ≥ 12 readings in [a − 24 h, a] and all are equal (R11);
//  - depth_step: two consecutive valid readings of one snapshot differ by more than 100 mm; subject uses the next
//    boundary UTC;
//  - depth_spread / depth_range / depth_cap: each its own alert kind and subject (//    `depth_spread:<letter>:…`), so none is swallowed by another alert of the same day;
//  - only while some non-final market's window [window_start − 120 min, window_end + 72 h] covers the instant
//    (pins.ingest ctx.cover; absent = covered).
// `<anchor UTC>` = YYYY-MM-DDTHH:MMZ. SWOB (546, cm with one decimal, so 300/301 mm and 100/101 mm are exact) and
// SNOTEL (510, a 48 h body for the 24 h flat window). Real round → ingest path.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  AUTO_SWOB,
  DAY,
  HOUR,
  burst,
  checkerRound,
  entry,
  freshChecker,
  isoMin,
  steps,
  utc,
  type Checker,
  type Truth,
} from "../../helpers/depth-auto.ts";

const SW = () => entry(AUTO_SWOB);
const B0 = utc(2026, 12, 10, 13); // 08:00 EST
const B1 = B0 + DAY;
const subjects = (c: Checker, prefix: string) =>
  c.pins
    .alerts()
    .map((a) => a.subject)
    .filter((s) => s.startsWith(prefix));

describe("§20.14.7 depth_drop (> 300 mm below the previous boundary's pin)", () => {
  const run = (
    end: number,
    order: "forward" | "backward" = "forward",
    cover?: (t: number) => boolean,
  ) => {
    const c = freshChecker("alert-drop");
    const t: Truth = steps([
      [0, 80],
      [B1 - 3 * HOUR, end],
    ]);
    const slots = order === "forward" ? [burst(B0), burst(B1)] : [burst(B1), burst(B0)];
    for (const s of slots)
      checkerRound(c, SW(), s, { truth: t, ...(cover === undefined ? {} : { cover }) });
    return c;
  };
  it("a fall of exactly 300 mm (800 → 500): no alert", () => {
    assert.deepEqual(subjects(run(50), "depth_drop:"), []);
  });
  it("a fall of 301 mm (800 → 499): depth_drop:a:546:<lower anchor UTC>", () => {
    const c = run(49.9);
    assert.equal(c.pins.getAnchor(AUTO_SWOB, B1)?.mm, 499);
    assert.deepEqual(subjects(c, "depth_drop:"), [`depth_drop:a:${AUTO_SWOB}:${isoMin(B1)}`]);
  });
  it("checked when either of the pair is pinned: the later (lower) anchor pinned first, the earlier one after", () => {
    assert.deepEqual(subjects(run(49.9, "backward"), "depth_drop:"), [
      `depth_drop:a:${AUTO_SWOB}:${isoMin(B1)}`,
    ]);
  });
  it("not covered by any market window: no alert, same pins (O50)", () => {
    const quiet = run(49.9, "forward", () => false);
    const loud = run(49.9);
    assert.deepEqual(subjects(quiet, "depth_drop:"), []);
    assert.deepEqual(
      quiet.pins.listAnchors(AUTO_SWOB).map((a) => [a.anchor_ms, a.mm]),
      loud.pins.listAnchors(AUTO_SWOB).map((a) => [a.anchor_ms, a.mm]),
    );
  });
  it("the day after a drop still gets its rise (alerts never change a value)", () => {
    const c = run(49.9);
    assert.equal(c.pins.get(AUTO_SWOB, "2026-12-11")?.mm, 0);
  });
});

describe("§20.14.7 depth_step (two consecutive valid readings of one snapshot differ by > 100 mm)", () => {
  // the step is between B0 − 2 h and B0 − 1 h, so the next boundary is B0
  const run = (before: number, after: number, cover?: (t: number) => boolean) => {
    const c = freshChecker("alert-step");
    const t: Truth = steps([
      [0, before],
      [B0 - HOUR, after],
    ]);
    checkerRound(c, SW(), burst(B0), { truth: t, ...(cover === undefined ? {} : { cover }) });
    return c;
  };
  it("100 mm (50.0 → 60.0 cm): no alert", () => {
    assert.deepEqual(subjects(run(50, 60), "depth_step:"), []);
  });
  it("101 mm (50.0 → 60.1 cm): depth_step:a:546:<boundary ending the day of the second reading>", () => {
    assert.deepEqual(subjects(run(50, 60.1), "depth_step:"), [
      `depth_step:a:${AUTO_SWOB}:${isoMin(B0)}`,
    ]);
  });
  it("a fall of 101 mm is a step too", () => {
    assert.deepEqual(subjects(run(60.1, 50), "depth_step:"), [
      `depth_step:a:${AUTO_SWOB}:${isoMin(B0)}`,
    ]);
  });
  it("not covered: no alert", () => {
    assert.deepEqual(
      subjects(
        run(50, 60.1, () => false),
        "depth_step:",
      ),
      [],
    );
  });
});

describe("§20.14.7 depth_flat (R11: ≥ 12 first-seen readings in [a − 24 h, a], all equal)", () => {
  const SN = () => entry(AUTO_SNOTEL);
  const A = utc(2026, 12, 10, 17); // 08:00 AKST
  /** valid readings only for the `n` hours a − (n − 1) h … a, plus a + 1 h and a + 2 h (so the anchor pins). */
  const run = (n: number, odd?: number) => {
    const c = freshChecker("alert-flat");
    const t: Truth = (x) => {
      if (x > A) return x <= A + 2 * HOUR ? 30 : undefined;
      if (x < A - (n - 1) * HOUR) return null;
      return odd !== undefined && x === A - 5 * HOUR ? odd : 30;
    };
    checkerRound(c, SN(), burst(A), { truth: t });
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, A)?.mm, 762, "the anchor pins");
    return c;
  };
  const want = `depth_flat:a:${AUTO_SNOTEL}:${isoMin(A)}`;
  it("11 equal readings: no alert", () => {
    assert.ok(!subjects(run(11), "depth_flat:").includes(want));
  });
  it("12 equal readings: depth_flat at the anchor", () => {
    assert.ok(
      subjects(run(12), "depth_flat:").includes(want),
      JSON.stringify(subjects(run(12), "")),
    );
  });
  it("25 readings with one different: no alert", () => {
    assert.ok(!subjects(run(25, 31), "depth_flat:").includes(want));
  });
  it("depth_seen keeps the FIRST-seen value of each reading time (alerts only)", () => {
    const c = run(12);
    const t: Truth = () => 31;
    checkerRound(c, SN(), burst(A, 1), { truth: t });
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, A)?.mm, 762, "the pin is unchanged");
  });
});

describe("§20.14.7 depth_spread and depth_range alerts (their own kinds)", () => {
  const JM = () => entry(AUTO_JMA);
  const A = utc(2026, 12, 9, 23);
  const detailOf = (c: Checker): string[] => c.pins.alerts().map((a) => a.kind);
  it("a qualifying snapshot giving spread → depth_spread; no pin", () => {
    const c = freshChecker("alert-spread");
    const v = new Map([
      [A - 2 * HOUR, 10],
      [A - HOUR, 30],
      [A, 50],
      [A + HOUR, 70],
      [A + 2 * HOUR, 90],
    ]);
    checkerRound(c, JM(), burst(A), { truth: (t) => v.get(t) ?? 50 });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A), undefined);
    assert.ok(detailOf(c).includes("depth_spread"), JSON.stringify(c.pins.alerts()));
  });
  it("few valid readings with ≥ 1 out-of-range row in the window → depth_range", () => {
    const c = freshChecker("alert-range");
    const over = JM().max_hs_mm! / 10 + 1;
    const v = new Map([
      [A - 2 * HOUR, over],
      [A - HOUR, over],
      [A, over],
      [A + HOUR, 50],
      [A + 2 * HOUR, 50],
    ]);
    checkerRound(c, JM(), burst(A), { truth: (t) => v.get(t) ?? 50 });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A), undefined);
    assert.ok(detailOf(c).includes("depth_range"), JSON.stringify(c.pins.alerts()));
  });
  it("few valid readings and none out of range (a gap) → no depth_range", () => {
    const c = freshChecker("alert-gap");
    checkerRound(c, JM(), burst(A), { truth: (t) => (Math.abs(t - A) <= HOUR ? null : 50) });
    assert.ok(!detailOf(c).includes("depth_range"));
  });
});

describe("§20.14.7 depth_spread / depth_range / depth_cap: distinct subjects, never swallowed", () => {
  it("two spread anchors in ONE SNOTEL round (one fetch date) give two depth_spread alerts", () => {
    const src = entry(AUTO_SNOTEL);
    const A = utc(2026, 12, 10, 17);
    const scatter = new Map<number, number>();
    for (const a of [A - DAY, A])
      [10, 20, 30, 40, 50].forEach((v, i) => scatter.set(a + (i - 2) * HOUR, v));
    const c = freshChecker("alert-two-spreads");
    checkerRound(c, src, burst(A), { truth: (t) => scatter.get(t) ?? 30 });
    const subj = c.pins
      .alerts()
      .filter((a) => a.kind === "depth_spread")
      .map((a) => a.subject);
    assert.equal(
      new Set(subj).size,
      2,
      `two distinct depth_spread subjects: ${JSON.stringify(subj)}`,
    );
    for (const x of subj) assert.ok(x.startsWith(`depth_spread:a:${AUTO_SNOTEL}:`), x);
  });
  it("a spread anchor, a range anchor and a capped day in one round: three kinds, three subjects", () => {
    const src = entry(AUTO_SNOTEL);
    const A = utc(2026, 12, 10, 17);
    const over = Math.ceil(src.max_hs_mm! / 25.4) + 10; // inches above max_hs_mm
    const v = new Map<number, number | null>();
    // A − DAY: scattered (spread)
    [10, 20, 30, 40, 50].forEach((x, i) => v.set(A - DAY + (i - 2) * HOUR, x));
    // A: three out of range, two valid (few + range)
    [over, over, over, 30, 30].forEach((x, i) => v.set(A + (i - 2) * HOUR, x));
    const c = freshChecker("alert-three-kinds");
    checkerRound(c, src, burst(A), { truth: (t) => (v.has(t) ? v.get(t)! : 30) });
    // a capped day: a second source round where the next day rises 50 in (1270 mm)
    const kinds = new Set(c.pins.alerts().map((a) => a.kind));
    assert.ok(
      kinds.has("depth_spread") && kinds.has("depth_range"),
      JSON.stringify(c.pins.alerts()),
    );
    const c2 = freshChecker("alert-cap");
    checkerRound(c2, src, burst(A), {
      truth: steps([
        [0, 30],
        [A - 3 * HOUR, 80],
      ]),
    });
    const all = [...c.pins.alerts(), ...c2.pins.alerts()].filter((a) =>
      ["depth_spread", "depth_range", "depth_cap"].includes(a.kind),
    );
    assert.deepEqual([...new Set(all.map((a) => a.kind))].sort(), [
      "depth_cap",
      "depth_range",
      "depth_spread",
    ]);
    assert.equal(new Set(all.map((a) => a.subject)).size, all.length, JSON.stringify(all));
  });
});
