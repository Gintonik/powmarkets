// Harness self-checks (no src/ import, so these run even before the app exists): the golden-vector fixture
// covers what docs/webapp.md §9(a) asks for, and the test-only reference port used by trade.test.ts agrees
// with every vector from the real math.rs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { VECTORS, pick } from "../helpers/vectors.ts";
import { REF, U64_MAX as REF_U64_MAX } from "../helpers/ref-amm.ts";

const ARITY: Record<string, number> = {
  seed_reserves: 2,
  quote_buy: 4,
  quote_sell: 4,
  split_fee: 2,
  quote_buy_split: 5,
  quote_sell_split: 5,
  quote_add_liquidity: 4,
  quote_remove_liquidity: 4,
};

describe("amm-vectors.json (fixture sanity, from math.rs)", () => {
  it("has ≥ 5000 cases covering every function, None and Some, fee 0/50/200/1000/9999, share 0/2500/5000/10000, u64 bounds", () => {
    assert.ok(VECTORS.length >= 5_000, `only ${VECTORS.length} cases`);
    for (const fn of Object.keys(ARITY)) {
      const vs = VECTORS.filter((v) => v.fn === fn);
      assert.ok(
        vs.some((v) => v.result === null),
        `${fn}: no None case`,
      );
      assert.ok(
        vs.some((v) => v.result !== null),
        `${fn}: no Some case`,
      );
      assert.ok(
        vs.every((v) => v.args.length === ARITY[fn]),
        `${fn}: wrong arity`,
      );
      assert.ok(
        vs.some((v) => v.args.includes(REF_U64_MAX.toString())),
        `${fn}: no u64::MAX argument`,
      );
      assert.ok(
        vs.some((v) => v.args.includes("0")),
        `${fn}: no zero argument`,
      );
    }
    for (const fn of ["quote_buy_split", "quote_sell_split"]) {
      const vs = VECTORS.filter((v) => v.fn === fn && v.result !== null);
      for (const f of ["0", "50", "200", "1000", "9999"])
        assert.ok(
          vs.some((v) => v.args[3] === f),
          `${fn}: no Some case with fee_bps ${f}`,
        );
      for (const s of ["0", "2500", "5000", "10000"])
        assert.ok(
          vs.some((v) => v.args[4] === s),
          `${fn}: no Some case with share ${s}`,
        );
    }
  });

  it("the test-only reference port agrees with every vector (guards the trade.ts oracle)", () => {
    for (const [i, v] of VECTORS.entries()) {
      const f = REF[v.fn];
      assert.ok(f, `unknown fn ${v.fn}`);
      const got = pick(v.fn, f(...v.args.map(BigInt)), v.result ? Object.keys(v.result) : []);
      assert.deepEqual(got, v.result, `ref-amm vector #${i} ${v.fn}(${v.args.join(", ")})`);
    }
  });
});
