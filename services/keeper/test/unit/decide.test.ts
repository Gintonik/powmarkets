// docs/services.md §2.3 decide / alertsDue, §7(a): every deadline d tested at d − 1, d, d + 1.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  alertsDue,
  decide,
  DISPUTE_DAY5_AFTER,
  NO_DATA_TIMEOUT,
  RULING_TIMEOUT,
} from "../../src/decide.ts";
import { RUST_CONSTANTS } from "../../../common/test/helpers/env.ts";
import { makeMarket, prng } from "../helpers/market.ts";

const WS = 1_800_000_000n;
const WE = WS + 3n * 86_400n;

describe("constants", () => {
  it("NO_DATA_TIMEOUT = 259_200, RULING_TIMEOUT = 604_800, day 5 = 432_000 (bigint)", () => {
    assert.equal(NO_DATA_TIMEOUT, 259_200n);
    assert.equal(RULING_TIMEOUT, 604_800n);
    assert.equal(DISPUTE_DAY5_AFTER, 432_000n);
  });

  it("match programs/pow_markets/src/constants.rs (the IDL exports no constants)", () => {
    const rs = readFileSync(RUST_CONSTANTS, "utf8");
    const grab = (name: string): bigint => {
      const m = new RegExp(`pub const ${name}: i64 = ([0-9_]+);`).exec(rs);
      assert.ok(m?.[1], `${name} not found in constants.rs`);
      return BigInt(m[1].replaceAll("_", ""));
    };
    assert.equal(grab("NO_DATA_TIMEOUT"), NO_DATA_TIMEOUT);
    assert.equal(grab("RULING_TIMEOUT"), RULING_TIMEOUT);
  });
});

describe("decide: Finalized", () => {
  for (const now of [0n, WS, WE, WE + NO_DATA_TIMEOUT + 1n, 2n ** 62n]) {
    it(`null at now = ${now}`, () => {
      assert.equal(
        decide(makeMarket({ status: "Finalized", window_start: WS, window_end: WE }), now),
        null,
      );
    });
  }
});

describe("decide: Created, d = window_end + NO_DATA_TIMEOUT", () => {
  const m = makeMarket({ status: "Created", window_start: WS, window_end: WE });
  const d = WE + NO_DATA_TIMEOUT;
  it("d − 1 → null", () => {
    assert.equal(decide(m, d - 1n), null);
  });
  it("d → void_market", () => {
    assert.equal(decide(m, d), "void_market");
  });
  it("d + 1 → void_market", () => {
    assert.equal(decide(m, d + 1n), "void_market");
  });
  it("inside the window → null (unseeded markets cannot be proposed)", () => {
    assert.equal(decide(m, WS + 1n), null);
    assert.equal(decide(m, WE), null);
  });
});

describe("decide: Trading, d = window_end + NO_DATA_TIMEOUT", () => {
  const m = makeMarket({ status: "Trading", window_start: WS, window_end: WE });
  const d = WE + NO_DATA_TIMEOUT;
  it("d − 1 → try_propose", () => {
    assert.equal(decide(m, d - 1n), "try_propose");
  });
  it("d → void_market", () => {
    assert.equal(decide(m, d), "void_market");
  });
  it("d + 1 → void_market", () => {
    assert.equal(decide(m, d + 1n), "void_market");
  });
});

describe("decide: Trading, d = window_start (try_propose starts at d + 1)", () => {
  const m = makeMarket({ status: "Trading", window_start: WS, window_end: WE });
  it("d − 1 → null", () => {
    assert.equal(decide(m, WS - 1n), null);
  });
  it("d → null", () => {
    assert.equal(decide(m, WS), null);
  });
  it("d + 1 → try_propose", () => {
    assert.equal(decide(m, WS + 1n), "try_propose");
  });
  it("at window_end → try_propose (NO may be proposed then)", () => {
    assert.equal(decide(m, WE), "try_propose");
  });
});

describe("decide: Proposed, d = dispute_deadline", () => {
  const d = WS + 100_000n;
  const m = makeMarket({
    status: "Proposed",
    window_start: WS,
    window_end: WE,
    dispute_deadline: d,
  });
  it("d − 1 → null", () => {
    assert.equal(decide(m, d - 1n), null);
  });
  it("d → finalize", () => {
    assert.equal(decide(m, d), "finalize");
  });
  it("d + 1 → finalize", () => {
    assert.equal(decide(m, d + 1n), "finalize");
  });
  it("never void_market, even long after window_end + NO_DATA_TIMEOUT", () => {
    const late = makeMarket({
      status: "Proposed",
      window_start: WS,
      window_end: WE,
      dispute_deadline: WE + 10n * NO_DATA_TIMEOUT,
    });
    assert.equal(decide(late, WE + NO_DATA_TIMEOUT + 1n), null);
  });
});

describe("decide: Disputed, d = disputed_at + RULING_TIMEOUT (void at d + 1 only)", () => {
  const da = WS + 50_000n;
  const d = da + RULING_TIMEOUT;
  const m = makeMarket({
    status: "Disputed",
    window_start: WS,
    window_end: WE,
    disputed_at: da,
    dispute_deadline: da + 10n,
  });
  it("d − 1 → null", () => {
    assert.equal(decide(m, d - 1n), null);
  });
  it("d → null (the admin may still rule)", () => {
    assert.equal(decide(m, d), null);
  });
  it("d + 1 → void_stale_dispute", () => {
    assert.equal(decide(m, d + 1n), "void_stale_dispute");
  });
  it("never void_market or finalize while Disputed", () => {
    assert.equal(decide(m, WE + NO_DATA_TIMEOUT + 1n), null);
    assert.equal(decide(m, da + 10n), null);
  });
});

describe("decide: bigint arithmetic, no overflow", () => {
  it("window_end near i64::MAX never voids and still proposes", () => {
    const max = 2n ** 63n - 1n;
    const m = makeMarket({ status: "Trading", window_start: 0n, window_end: max });
    assert.equal(decide(m, max), "try_propose");
  });
  it("disputed_at near i64::MAX never voids", () => {
    const max = 2n ** 63n - 1n;
    const m = makeMarket({ status: "Disputed", disputed_at: max });
    assert.equal(decide(m, max), null);
  });
});

describe("decide: property — returned action always matches the §4 gate of the program", () => {
  it("10_000 random markets", () => {
    const r = prng(42n);
    const statuses = ["Created", "Trading", "Proposed", "Disputed", "Finalized"] as const;
    for (let i = 0; i < 10_000; i++) {
      const status = statuses[Number(r() % 5n)]!;
      const ws = r() % 2_000_000_000n;
      const we = ws + 1n + (r() % 2_000_000n);
      const dd = r() % 2_100_000_000n;
      const da = r() % 2_100_000_000n;
      const now = r() % 2_200_000_000n;
      const m = makeMarket({
        status,
        window_start: ws,
        window_end: we,
        dispute_deadline: dd,
        disputed_at: da,
      });
      const a = decide(m, now);
      if (a === "void_market") {
        assert.ok(status === "Created" || status === "Trading");
        assert.ok(now >= we + NO_DATA_TIMEOUT);
      } else if (a === "finalize") {
        assert.equal(status, "Proposed");
        assert.ok(now >= dd);
      } else if (a === "void_stale_dispute") {
        assert.equal(status, "Disputed");
        assert.ok(now > da + RULING_TIMEOUT);
      } else if (a === "try_propose") {
        assert.equal(status, "Trading");
        assert.ok(now > ws && now < we + NO_DATA_TIMEOUT);
      } else {
        assert.equal(a, null);
      }
    }
  });
});

describe("alertsDue, d = disputed_at + 432_000", () => {
  const da = WS + 50_000n;
  const d = da + 432_000n;
  const m = makeMarket({ status: "Disputed", disputed_at: da, dispute_deadline: da + 10n });
  it("right after the dispute → [dispute_new]", () => {
    assert.deepEqual(alertsDue(m, da), ["dispute_new"]);
  });
  it("d − 1 → [dispute_new]", () => {
    assert.deepEqual(alertsDue(m, d - 1n), ["dispute_new"]);
  });
  it("d → [dispute_new, dispute_day5]", () => {
    assert.deepEqual(alertsDue(m, d), ["dispute_new", "dispute_day5"]);
  });
  it("d + 1 → [dispute_new, dispute_day5]", () => {
    assert.deepEqual(alertsDue(m, d + 1n), ["dispute_new", "dispute_day5"]);
  });
  it("first seen at day 6 → dispute_new then dispute_day5 (in that order)", () => {
    assert.deepEqual(alertsDue(m, da + 6n * 86_400n), ["dispute_new", "dispute_day5"]);
  });
  for (const status of ["Created", "Trading", "Proposed", "Finalized"] as const) {
    it(`${status} → [] (even with a stale disputed_at)`, () => {
      assert.deepEqual(alertsDue(makeMarket({ status, disputed_at: da }), d + 1n), []);
    });
  }
});
