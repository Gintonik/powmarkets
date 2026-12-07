// docs/oracle.md §20.14.4 observe → report for v4 markets (with §20.3 items 6–8, §4.2, §19.7b item 9, R6, O3, O40):
//  - `observe` runs unchanged on derived day pins; falls give 0; the 20 mm floor and the 1000 mm cap are in the pin;
//  - YES at the first day end where the running sum reaches threshold_mm, observed_until = that day's end anchor;
//  - NO only when every day has a value, observed_until = window_end; value_mm = sum of counted day values;
//  - a day without a pin is pending until lock(d) + 12 h (lock = a_i + publish_lag_min) and primary_closed, then
//    missing (never 0); a pending day blocks YES; YES may skip a missing day (R6); never NO with a missing day;
//  - series POWOBS/3 with start/end from the pins, each line's source_id = the primary; raw_data_hash = sha256(text);
//  - a v4 day pin without start_mm/end_mm → incomplete;
//  - VOID: signers refuse at window_end + 72 h (too_late);
//  - marketSpecFor/matchRules: a DEPTH_GAIN entry offers exactly the v4 candidate without backup (O40).
// Pins come from the real round → ingest path (helpers/depth-auto.ts), source 511 (JMA twin, cm × 10 = mm).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "../../../src/admin/solana.ts";
import { lockTimeMs, observe, BACKUP_GRACE_MS, type PinLookup } from "../../../src/settle.ts";
import { marketSpecFor } from "../../../src/signer/sign.ts";
import { matchRules, rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import type { Pin } from "../../../src/pins.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { zer } from "../../helpers/checker.ts";
import {
  AUTO_JMA,
  DAY,
  HOUR,
  MIN,
  REAL_JMA,
  RULES_HEX,
  autoEntries,
  burst,
  checkerRound,
  entry,
  freshChecker,
  lookup,
  powobs3,
  sec,
  sha,
  steps,
  utc,
  v4Spec,
  type Checker,
  type Truth,
} from "../../helpers/depth-auto.ts";

const SRC = () => entry(AUTO_JMA);
const A = [0, 1, 2, 3].map((i) => utc(2026, 12, 9, 23) + i * DAY); // 08:00 JST, 12-10 … 12-13
const D = ["2026-12-11", "2026-12-12", "2026-12-13"];
const WS = A[0]!;
const WE = A[3]!;
const LATE = WE + 6 * HOUR; // after every anchor's round, before +72 h
// the §20.3 worked example: 820 → 1180 (360) → 1120 (0, settling) → 1310 (190); sum 550
const WORKED: Truth = steps([
  [0, 82],
  [A[1]! - 3 * HOUR, 118],
  [A[2]! - 3 * HOUR, 112],
  [A[3]! - 3 * HOUR, 131],
]);

/** A checker that has run the first burst round of each anchor in `which` (default all four). */
function pinned(truth: Truth, which = [0, 1, 2, 3]): Checker {
  const c = freshChecker("settle-depth");
  for (const i of which) checkerRound(c, SRC(), burst(A[i]!), { truth });
  return c;
}
function obs(r: ReturnType<typeof observe>) {
  assert.equal(r.reason, null, `expected an observation, got ${String(r.reason)}`);
  return r.observation;
}

describe("§20.3 worked example through observe (v4, POWOBS/3)", () => {
  const c = pinned(WORKED);
  it("day pins 360, 0, 190 with their start and end depths", () => {
    assert.deepEqual(
      D.map((d) => {
        const p = c.pins.get(AUTO_JMA, d)!;
        return [p.mm, p.start_mm, p.end_mm];
      }),
      [
        [360, 820, 1180],
        [0, 1180, 1120],
        [190, 1120, 1310],
      ],
    );
  });
  it("a 50.0 cm market resolves YES at the day-3 boundary: value 550, observed_until a_3", () => {
    const o = obs(observe(v4Spec(SRC(), WS, WE, 500), lookup(c.pins), LATE));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 550);
    assert.equal(o.observed_until, sec(A[3]!));
    const golden = powobs3(AUTO_JMA, RULES_HEX, [
      ["2026-12-11", 360, AUTO_JMA, 820, 1180],
      ["2026-12-12", 0, AUTO_JMA, 1180, 1120],
      ["2026-12-13", 190, AUTO_JMA, 1120, 1310],
    ]);
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
  });
  it("a 60.0 cm market resolves NO once day 3 is pinned: observed_until = window_end", () => {
    const o = obs(observe(v4Spec(SRC(), WS, WE, 600), lookup(c.pins), LATE));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 550);
    assert.equal(o.observed_until, sec(WE));
    assert.equal(o.series_text.split("\n").filter((l) => /^\d{4}-/.test(l)).length, 3);
  });
  it("a 30.0 cm market: YES at day 1 (360 ≥ 300), observed_until a_1, ONE line in the series", () => {
    const o = obs(observe(v4Spec(SRC(), WS, WE, 300), lookup(c.pins), LATE));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 360);
    assert.equal(o.observed_until, sec(A[1]!));
    assert.equal(
      o.series_text,
      powobs3(AUTO_JMA, RULES_HEX, [["2026-12-11", 360, AUTO_JMA, 820, 1180]]),
    );
  });
  it("threshold exactly the sum (550) is YES; 551 is NO", () => {
    assert.equal(obs(observe(v4Spec(SRC(), WS, WE, 550), lookup(c.pins), LATE)).outcome, 0);
    assert.equal(obs(observe(v4Spec(SRC(), WS, WE, 551), lookup(c.pins), LATE)).outcome, 1);
  });
});

describe("§20.14.4 YES timing: never intraday, only after the round that pins a_i", () => {
  it("day-1 YES needs a_1: before its round there is no observation; right after it, YES", () => {
    const c = pinned(WORKED, [0]);
    const r = observe(v4Spec(SRC(), WS, WE, 300), lookup(c.pins), A[1]! + 119 * MIN);
    assert.equal(r.observation, null);
    checkerRound(c, SRC(), burst(A[1]!), { truth: WORKED });
    const o = obs(observe(v4Spec(SRC(), WS, WE, 300), lookup(c.pins), burst(A[1]!)));
    assert.equal(o.observed_until, sec(A[1]!));
  });
});

describe("§20.14.4 missing vs pending (O3, §19.7b item 9, R6)", () => {
  // day 1 has no value: a_1 never qualifies (no readings around it); days 2 and 3 are fine
  const holeAtA1: Truth = (t) => (Math.abs(t - A[1]!) <= 2 * HOUR ? null : WORKED(t));
  const c = pinned(holeAtA1);
  const lag = SRC().publish_lag_min!;
  const deadline1 = A[1]! + lag * MIN + BACKUP_GRACE_MS;
  it("lock(d) = a_i + publish_lag_min (from the anchor)", () => {
    assert.equal(lockTimeMs(SRC(), D[0]!), A[1]! + lag * MIN);
  });
  it("no anchor a_1 → days 1 AND 2 have no pin (no bridging over a missing anchor)", () => {
    assert.equal(c.pins.get(AUTO_JMA, D[0]!), undefined);
    assert.equal(c.pins.get(AUTO_JMA, D[1]!), undefined);
    assert.equal(c.pins.get(AUTO_JMA, D[2]!)?.mm, 190);
  });
  it("before the deadline the missing day is pending: incomplete, even for a line day 3 alone reaches", () => {
    const now = Math.min(deadline1 - 1, LATE);
    assert.equal(observe(v4Spec(SRC(), WS, WE, 100), lookup(c.pins), now).reason, "incomplete");
  });
  it("after the deadline but primary_closed false: still pending → incomplete", () => {
    const now = Math.max(deadline1, LATE) + HOUR;
    assert.equal(
      observe(v4Spec(SRC(), WS, WE, 100), lookup(c.pins, false), now).reason,
      "incomplete",
    );
  });
  it("R6: after the deadline and closed, YES may skip the missing days: day 3's 190 ≥ 100 → YES at a_3, one line", () => {
    const now = Math.max(deadline1, A[2]! + lag * MIN + BACKUP_GRACE_MS, LATE) + HOUR;
    const o = obs(observe(v4Spec(SRC(), WS, WE, 100), lookup(c.pins), now));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, sec(A[3]!));
    assert.equal(
      o.series_text,
      powobs3(AUTO_JMA, RULES_HEX, [["2026-12-13", 190, AUTO_JMA, 1120, 1310]]),
    );
  });
  it("never NO with a missing day (a missing day is never 0): sum 190 < 600 → incomplete", () => {
    const now = WE + 71 * HOUR;
    assert.equal(observe(v4Spec(SRC(), WS, WE, 600), lookup(c.pins), now).reason, "incomplete");
  });
  it("VOID: at window_end + 72 h the signers stop (too_late); the keeper voids (50/50)", () => {
    assert.equal(
      observe(v4Spec(SRC(), WS, WE, 600), lookup(c.pins), WE + 72 * HOUR).reason,
      "too_late",
    );
    assert.equal(
      observe(v4Spec(SRC(), WS, WE, 100), lookup(c.pins), WE + 72 * HOUR).reason,
      "too_late",
    );
  });
  it("§20.14.9 14d shape: < 3 readings around a_1 and the other days below the line → incomplete, never NO", () => {
    const sparse: Truth = (t) => (t === A[1]! || t === A[1]! + HOUR ? 118 : holeAtA1(t));
    const c2 = pinned(sparse);
    for (const now of [LATE, deadline1 + HOUR, WE + 71 * HOUR])
      assert.equal(observe(v4Spec(SRC(), WS, WE, 1000), lookup(c2.pins), now).reason, "incomplete");
  });
});

describe("§20.14.4 capped day (> 1000 mm) is missing, never 0", () => {
  const big: Truth = steps([
    [0, 50],
    [A[1]! - 3 * HOUR, 151], // rise 1010 mm → no day pin
    [A[2]! - 3 * HOUR, 160],
    [A[3]! - 3 * HOUR, 170],
  ]);
  const c = pinned(big);
  it("no pin for the capped day; the next day uses the capped day's end anchor as its start", () => {
    assert.equal(c.pins.get(AUTO_JMA, D[0]!), undefined);
    const p = c.pins.get(AUTO_JMA, D[1]!);
    assert.deepEqual([p?.mm, p?.start_mm, p?.end_mm], [90, 1510, 1600]);
  });
  it("NO is never reached; after the deadline a YES on the other days is possible (R6)", () => {
    const now = WE + 30 * HOUR;
    assert.equal(observe(v4Spec(SRC(), WS, WE, 1000), lookup(c.pins), now).reason, "incomplete");
    const o = obs(observe(v4Spec(SRC(), WS, WE, 150), lookup(c.pins), now));
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, sec(A[3]!));
  });
});

describe("§20.14.4 a v4 day pin without start_mm/end_mm → incomplete (depth_pin_corrupt)", () => {
  const c = pinned(WORKED);
  for (const drop of ["start_mm", "end_mm"] as const)
    it(`a pin missing ${drop}`, () => {
      const l: PinLookup = {
        get: (s, d) => {
          const p = c.pins.get(s, d);
          if (p === undefined || d !== D[1]) return p;
          const q: Pin = { ...p };
          if (drop === "start_mm") delete q.start_mm;
          else delete q.end_mm;
          return q;
        },
        primaryClosed: () => true,
      };
      assert.equal(observe(v4Spec(SRC(), WS, WE, 600), l, LATE).reason, "incomplete");
      assert.equal(observe(v4Spec(SRC(), WS, WE, 500), l, LATE).reason, "incomplete");
    });
});

describe("§20.14.6 the hash covers each day's start and end depth", () => {
  it("two checkers whose anchors differ but whose rises are equal have different raw_data_hash", () => {
    const shifted: Truth = steps([
      [0, 83],
      [A[1]! - 3 * HOUR, 119],
      [A[2]! - 3 * HOUR, 113],
      [A[3]! - 3 * HOUR, 132],
    ]);
    const a = obs(observe(v4Spec(SRC(), WS, WE, 600), lookup(pinned(WORKED).pins), LATE));
    const b = obs(observe(v4Spec(SRC(), WS, WE, 600), lookup(pinned(shifted).pins), LATE));
    assert.equal(a.value_mm, b.value_mm);
    assert.equal(a.outcome, b.outcome);
    assert.notEqual(a.raw_data_hash, b.raw_data_hash);
  });
});

describe("§20.14.4 / O40 rules: a DEPTH_GAIN entry offers exactly the v4 candidate without backup", () => {
  const sources = autoEntries();
  const addr = new PublicKey(new Uint8Array(32).fill(9));
  const textFor = (e: ReturnType<typeof entry>, depth: boolean) => {
    const input = rulesInputFor({
      marketId: 7n,
      entry: e,
      backup: null,
      thresholdMm: 250,
      windowStart: sec(WS),
      windowEnd: sec(WE),
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    });
    if (!depth) delete input.depth;
    return buildRulesText(input);
  };
  const acct = (srcId: number, text: string) =>
    makeMarket({
      market_id: 7n,
      source_id: srcId,
      threshold_mm: 250,
      window_start: sec(WS),
      window_end: sec(WE),
      dispute_window: 43_200n,
      dispute_bond: 5_000_000n,
      rules_hash: rulesHash(text),
      status: "Trading",
    });
  it("the v4 text of 511 → spec with rules v4, backup null", () => {
    const text = textFor(SRC(), true);
    assert.ok(text.startsWith("pow.markets rules v4\n"));
    const r = marketSpecFor(addr, acct(AUTO_JMA, text), sources);
    assert.ok("spec" in r, "reason" in r ? r.reason : "");
    assert.equal(r.spec.rules, "v4");
    assert.equal(r.spec.backup, null);
    const m = matchRules(acct(AUTO_JMA, text), SRC(), null);
    assert.equal(m?.version, "v4");
  });
  it("a v2-shaped text on the DEPTH_GAIN entry → rules_mismatch (never a v2/v3 label for depth)", () => {
    const r = marketSpecFor(addr, acct(AUTO_JMA, textFor(SRC(), false)), sources);
    assert.deepEqual(r, { reason: "rules_mismatch" });
  });
  it("a v4 hash on an HN_SUM auto source → rules_mismatch (§20.8)", () => {
    const hn = zer({ status: "enabled", settlement: "auto", backup_id: null });
    const v4 = textFor(SRC(), true);
    const map = new Map(sources);
    map.set(hn.id, hn);
    assert.deepEqual(marketSpecFor(addr, acct(hn.id, v4), map), { reason: "rules_mismatch" });
  });
  it("the manual twin (411) is never settled by the checkers (O23)", () => {
    const e = sources.get(REAL_JMA)!;
    assert.deepEqual(marketSpecFor(addr, acct(REAL_JMA, textFor(e, true)), sources), {
      reason: "manual",
    });
  });
});
