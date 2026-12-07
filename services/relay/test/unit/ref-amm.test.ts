// Self-check of the test-side reference AMM (helpers/ref-amm.ts, a copy of the app's) against the
// golden vectors produced from the real programs/pow_markets/src/math.rs. The guard-bound tests use
// it as their oracle, so it must be exact.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_ROOT } from "../../../common/test/helpers/env.ts";
import { REF } from "../helpers/ref-amm.ts";

interface Vector {
  fn: string;
  args: string[];
  result: Record<string, string> | null;
}

const VECTORS = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "app/test/fixtures/amm-vectors.json"), "utf8"),
) as Vector[];

const TUPLES: Record<string, string[]> = {
  seed_reserves: ["yes_reserve", "no_reserve", "yes_returned", "no_returned"],
  split_fee: ["lp_fee", "protocol_fee"],
};

function normal(fn: string, v: unknown, keys: string[]): Record<string, string> | null {
  if (v === null) return null;
  if (Array.isArray(v)) {
    const names = TUPLES[fn]!;
    return Object.fromEntries(names.map((k, i) => [k, String(v[i])]));
  }
  const o = v as Record<string, bigint>;
  return Object.fromEntries(keys.map((k) => [k, String(o[k])]));
}

describe("ref-amm.ts equals math.rs on every golden vector", () => {
  for (const fn of Object.keys(REF)) {
    it(fn, () => {
      let n = 0;
      for (const [i, v] of VECTORS.entries()) {
        if (v.fn !== fn) continue;
        const got = normal(
          fn,
          REF[fn]!(...v.args.map(BigInt)),
          v.result ? Object.keys(v.result) : [],
        );
        assert.deepEqual(got, v.result, `#${i} ${fn}(${v.args.join(", ")})`);
        n++;
      }
      assert.ok(n > 0);
    });
  }
});
