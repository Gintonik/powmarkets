// docs/oracle.md §20.14.6 two-of-three agreement for v4 (with §4.4, §19.1, §19.3, O19):
// "agree" = exact equality of outcome, value_mm, observed_until and raw_data_hash. For v4 the hash covers each day's
// start and end depth, so two checkers whose anchors differ DISAGREE even when the rises are equal (first value per
// anchor counts; never a tolerance). With two in agreement the odd one raises proposal_mismatch (watcher); with no
// two in agreement nothing can be proposed (keeper: signer_disagreement). Three independent checkers (own archive and
// pins.sqlite each) run the real round → ingest path; the on-chain proposal is modelled from an observation.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sameObservation, observe, type Observation } from "../../../src/settle.ts";
import { judgeProposal, mismatchAlert } from "../../../src/signer/watcher.ts";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  DAY,
  HOUR,
  burst,
  checkerRound,
  entry,
  freshChecker,
  lookup,
  steps,
  utc,
  v4Spec,
  type Truth,
} from "../../helpers/depth-auto.ts";

const SRC = () => entry(AUTO_JMA);
const A = [0, 1, 2].map((i) => utc(2026, 12, 9, 23) + i * DAY);
const WS = A[0]!;
const WE = A[2]!;
const NOW = WE + 6 * HOUR;
const base: Truth = steps([
  [0, 50],
  [A[1]! - 3 * HOUR, 80],
  [A[2]! - 3 * HOUR, 95],
]); // days 300 + 150 = 450
const shifted: Truth = steps([
  [0, 51],
  [A[1]! - 3 * HOUR, 81],
  [A[2]! - 3 * HOUR, 96],
]); // same rises, every anchor 10 mm higher

function checkerObs(truths: Truth[], threshold = 400, slots?: number[]): Observation {
  const c = freshChecker("agree-depth");
  A.forEach((a, i) =>
    checkerRound(c, SRC(), slots?.[i] ?? burst(a), { truth: truths[i] ?? truths[0]! }),
  );
  const r = observe(v4Spec(SRC(), WS, WE, threshold), lookup(c.pins), NOW);
  assert.equal(r.reason, null, String(r.reason));
  return r.observation;
}
const onchain = (o: Observation) => ({
  report_outcome: o.outcome === 0 ? ("Yes" as const) : ("No" as const),
  report_value_mm: o.value_mm,
  report_observed_until: o.observed_until,
  report_raw_data_hash: Uint8Array.from(Buffer.from(o.raw_data_hash, "hex")),
  dispute_deadline: BigInt(NOW / 1000) + 43_200n,
});
const agreeingPairs = (os: Observation[]): number => {
  let n = 0;
  for (let i = 0; i < os.length; i++)
    for (let j = i + 1; j < os.length; j++) if (sameObservation(os[i]!, os[j]!)) n++;
  return n;
};

describe("§20.14.6 identical bodies on a, b, c: all three agree", () => {
  it("equal observations (all four fields), the proposal judged 'agree' by each", () => {
    const os = [checkerObs([base]), checkerObs([base]), checkerObs([base])];
    assert.equal(agreeingPairs(os), 3);
    for (const o of os) assert.equal(judgeProposal(onchain(os[0]!), o), "agree");
  });
});

describe("§20.14.6 anchors differ, rises equal: disagree (no tolerance, O19)", () => {
  it("same outcome and value_mm, different raw_data_hash → not the same observation", () => {
    const a = checkerObs([base]);
    const c = checkerObs([shifted]);
    assert.equal(a.outcome, c.outcome);
    assert.equal(a.value_mm, c.value_mm);
    assert.equal(a.observed_until, c.observed_until);
    assert.notEqual(a.raw_data_hash, c.raw_data_hash);
    assert.equal(sameObservation(a, c), false);
    assert.equal(judgeProposal(onchain(a), c), "disagree");
  });
});

describe("§20.14.6 c differs at one anchor (14b shape): a and b agree; c raises proposal_mismatch", () => {
  it("2 of 3 agree; c's verdict is disagree and its alert is proposal_mismatch", () => {
    const cTruth: Truth = (t) => (Math.abs(t - A[1]!) <= 2 * HOUR ? 82 : base(t));
    const a = checkerObs([base]);
    const b = checkerObs([base]);
    const c = checkerObs([cTruth]);
    assert.ok(sameObservation(a, b));
    assert.ok(!sameObservation(a, c));
    assert.equal(agreeingPairs([a, b, c]), 1);
    const v = judgeProposal(onchain(a), c);
    assert.equal(v, "disagree");
    const al = mismatchAlert("c", "MktV2", onchain(a), c, v);
    assert.equal(al.kind, "proposal_mismatch");
  });
});

describe("§20.14.6 three different anchors (14c shape): no two agree", () => {
  it("each pair differs: no proposal is possible (signer_disagreement at the keeper)", () => {
    const at =
      (cm: number): Truth =>
      (t) =>
        Math.abs(t - A[1]!) <= 2 * HOUR ? cm : base(t);
    const os = [checkerObs([at(80)]), checkerObs([at(81)]), checkerObs([at(83)])];
    assert.equal(agreeingPairs(os), 0);
  });
});

describe("§20.14.6 first value per anchor: a checker that saw a later (revised) snapshot first disagrees", () => {
  it("a and b pin a_1 from the first burst; c's first round is after the provider revised a_1 → c disagrees", () => {
    const revised: Truth = (t) => (Math.abs(t - A[1]!) <= 2 * HOUR ? 84 : base(t));
    const ca = freshChecker("agree-a");
    const cc = freshChecker("agree-c");
    for (const a of A) checkerRound(ca, SRC(), burst(a), { truth: base });
    // a later round on a sees the revision: a's anchor stays (first value counts)
    checkerRound(ca, SRC(), burst(A[1]!, 3), { truth: revised });
    checkerRound(cc, SRC(), burst(A[0]!), { truth: base });
    checkerRound(cc, SRC(), burst(A[1]!, 3), { truth: revised }); // c missed the earlier bursts
    checkerRound(cc, SRC(), burst(A[2]!), { truth: revised });
    const oa = observe(v4Spec(SRC(), WS, WE, 400), lookup(ca.pins), NOW).observation!;
    const oc = observe(v4Spec(SRC(), WS, WE, 400), lookup(cc.pins), NOW).observation!;
    assert.equal(ca.pins.getAnchor(AUTO_JMA, A[1]!)?.mm, 800);
    assert.equal(cc.pins.getAnchor(AUTO_JMA, A[1]!)?.mm, 840);
    assert.equal(sameObservation(oa, oc), false);
  });
  it("SNOTEL: a wiped checker re-pins old anchors from the 48 h body; with unrevised data it agrees again", () => {
    const src = entry(AUTO_SNOTEL);
    const a0 = utc(2026, 12, 9, 17);
    const a1 = a0 + DAY;
    const t: Truth = steps([
      [0, 30],
      [a1 - 3 * HOUR, 34],
    ]);
    const x = freshChecker("agree-sn-x");
    checkerRound(x, src, burst(a0), { truth: t });
    checkerRound(x, src, burst(a1), { truth: t });
    const wiped = freshChecker("agree-sn-wiped");
    checkerRound(wiped, src, burst(a1, 8), { truth: t }); // one body covers both anchors
    const spec = v4Spec(src, a0, a1, 50);
    const ox = observe(spec, lookup(x.pins), a1 + 6 * HOUR).observation!;
    const ow = observe(spec, lookup(wiped.pins), a1 + 6 * HOUR).observation!;
    assert.ok(sameObservation(ox, ow));
  });
});
