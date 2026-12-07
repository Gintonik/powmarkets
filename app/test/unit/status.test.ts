// src/lib/status.ts — docs/webapp.md §3.2 phase table (first matching row wins), the action rules of
// app/TEST-CONTRACT.md, SPEC §4 gates, and W9 (rules not confirmed → no buy / add liquidity; exits stay).
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Status = typeof import("../../src/lib/status.ts");
let st: Status;
before(async () => {
  st = await import("../../src/lib/status.ts");
});

const W = 1_764_856_800; // window_end
type O = "Yes" | "No" | "Void" | null;
const mk = (status: string, outcome: O = null) => ({ status, outcome, window_end: W });

describe("marketPhase (§3.2), every row at its boundary", () => {
  const cases: [string, ReturnType<typeof mk>, number, boolean, string][] = [
    ["Trading, now = window_end − 1", mk("Trading"), W - 1, false, "open"],
    ["Trading, now = window_end", mk("Trading"), W, false, "waiting"],
    ["Trading, now > window_end", mk("Trading"), W + 86_400, false, "waiting"],
    ["Trading, paused, before the end", mk("Trading"), W - 1, true, "paused"],
    ["Trading, paused, at the end (waiting wins over paused)", mk("Trading"), W, true, "waiting"],
    ["Created", mk("Created"), W - 10, false, "opening"],
    ["Created, paused, after the end", mk("Created"), W + 1, true, "opening"],
    ["Proposed", mk("Proposed"), W + 10, false, "result_in"],
    ["Proposed early (before window_end), paused", mk("Proposed"), W - 100, true, "result_in"],
    ["Disputed", mk("Disputed"), W + 10, true, "challenged"],
    ["Finalized YES", mk("Finalized", "Yes"), W + 10, false, "settled_yes"],
    ["Finalized NO", mk("Finalized", "No"), W + 10, false, "settled_no"],
    ["Finalized VOID", mk("Finalized", "Void"), W + 300_000, true, "called_off"],
    [
      "Finalized YES before window_end (early YES)",
      mk("Finalized", "Yes"),
      W - 5_000,
      false,
      "settled_yes",
    ],
  ];
  for (const [name, m, now, paused, want] of cases) {
    it(`${name} → ${want}`, () => assert.equal(st.marketPhase(m, now, paused), want));
  }
});

type A = "buy" | "sell" | "add_liquidity" | "remove_liquidity" | "merge" | "claim" | "challenge";
const sorted = (s: Set<string>) => [...s].sort();

describe("allowedActions (contract + SPEC §4 gates)", () => {
  const D = W + 43_200; // dispute_deadline
  // remove_liquidity in settled phases is part of Claim (§5.5); not asserted there (see ambiguity list).
  const expected: Record<string, A[]> = {
    opening: ["merge"],
    open: ["add_liquidity", "buy", "merge", "remove_liquidity", "sell"],
    paused: ["merge", "remove_liquidity"],
    waiting: ["merge", "remove_liquidity"],
    challenged: ["merge", "remove_liquidity"],
  };
  for (const [phase, want] of Object.entries(expected)) {
    it(`${phase}`, () => {
      assert.deepEqual(sorted(st.allowedActions(phase as never, true, D - 1, D)), [...want].sort());
    });
  }
  it("result_in: challenge only while chain_now < dispute_deadline", () => {
    assert.deepEqual(sorted(st.allowedActions("result_in", true, D - 1, D)), [
      "challenge",
      "merge",
      "remove_liquidity",
    ]);
    assert.deepEqual(sorted(st.allowedActions("result_in", true, D, D)), [
      "merge",
      "remove_liquidity",
    ]);
    assert.deepEqual(sorted(st.allowedActions("result_in", true, D + 1, D)), [
      "merge",
      "remove_liquidity",
    ]);
    assert.deepEqual(sorted(st.allowedActions("result_in", true, D - 1, null)), [
      "merge",
      "remove_liquidity",
    ]);
  });
  it("challenge never outside result_in, even before the deadline", () => {
    for (const ph of [
      "opening",
      "open",
      "paused",
      "waiting",
      "challenged",
      "settled_yes",
      "settled_no",
      "called_off",
    ])
      assert.ok(!st.allowedActions(ph as never, true, D - 1, D).has("challenge"), ph);
  });
  it("settled phases: claim; never buy, sell, add, merge or challenge", () => {
    for (const ph of ["settled_yes", "settled_no", "called_off"]) {
      const a = st.allowedActions(ph as never, true, D + 1, D);
      assert.ok(a.has("claim"), ph);
      for (const no of ["buy", "sell", "add_liquidity", "merge", "challenge"])
        assert.ok(!a.has(no as A), `${ph} ${no}`);
    }
  });
  it("claim only in the three settled phases; sell only in open", () => {
    for (const ph of ["opening", "open", "paused", "waiting", "result_in", "challenged"]) {
      assert.ok(!st.allowedActions(ph as never, true, D - 1, D).has("claim"), ph);
      if (ph !== "open") assert.ok(!st.allowedActions(ph as never, true, D - 1, D).has("sell"), ph);
    }
  });
  it("rules not confirmed (W9): removes buy and add_liquidity only, in every phase", () => {
    for (const ph of [
      "opening",
      "open",
      "paused",
      "waiting",
      "result_in",
      "challenged",
      "settled_yes",
      "settled_no",
      "called_off",
    ]) {
      const ok = st.allowedActions(ph as never, true, D - 1, D);
      const bad = st.allowedActions(ph as never, false, D - 1, D);
      ok.delete("buy");
      ok.delete("add_liquidity");
      assert.deepEqual(sorted(bad), sorted(ok), ph);
    }
    assert.deepEqual(sorted(st.allowedActions("open", false, D - 1, D)), [
      "merge",
      "remove_liquidity",
      "sell",
    ]);
  });
});
