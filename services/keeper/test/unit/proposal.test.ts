// docs/services.md §2.3 proposalFor and §7(a): YES at value = threshold and observed_until =
// window_start + 1 (not at window_start); NO at value = threshold − 1 and observed_until =
// window_end (not at window_end − 1); observed_until = now ok, now + 1 → null; outcome never 2.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { proposalFor } from "../../src/decide.ts";
import { makeMarket, prng } from "../helpers/market.ts";

const WS = 1_800_000_000n;
const WE = WS + 3n * 86_400n;
const THR = 300;
const m = makeMarket({ status: "Trading", window_start: WS, window_end: WE, threshold_mm: THR });
const H = new Uint8Array(32).fill(7);
const obs = (value_mm: number, observed_until: bigint) => ({
  value_mm,
  observed_until,
  raw_data_hash: H,
});

describe("proposalFor: no data", () => {
  it("obs == null → null", () => {
    assert.equal(proposalFor(m, WE + 10n, null), null);
  });
});

describe("proposalFor: observed_until vs now", () => {
  const now = WE + 100n;
  it("observed_until = now → allowed (YES)", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR, now)), { outcome: 0 });
  });
  it("observed_until = now → allowed (NO)", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR - 1, now)), { outcome: 1 });
  });
  it("observed_until = now + 1 → null (YES data)", () => {
    assert.equal(proposalFor(m, now, obs(THR, now + 1n)), null);
  });
  it("observed_until = now + 1 → null (NO data)", () => {
    assert.equal(proposalFor(m, now, obs(0, now + 1n)), null);
  });
});

describe("proposalFor: YES", () => {
  const now = WS + 3_600n; // inside the window: early YES
  it("value = threshold, observed_until = window_start + 1 → YES (early YES before window_end)", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR, WS + 1n)), { outcome: 0 });
  });
  it("observed_until = window_start → null", () => {
    assert.equal(proposalFor(m, now, obs(THR, WS)), null);
  });
  it("observed_until = window_start − 1 → null", () => {
    assert.equal(proposalFor(m, now, obs(THR, WS - 1n)), null);
  });
  it("value = threshold + 1 → YES", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR + 1, WS + 1n)), { outcome: 0 });
  });
  it("value = u32::MAX → YES", () => {
    assert.deepEqual(proposalFor(m, now, obs(0xffff_ffff, WS + 1n)), { outcome: 0 });
  });
  it("value = threshold − 1 before window_end → null (wait)", () => {
    assert.equal(proposalFor(m, now, obs(THR - 1, WS + 1n)), null);
  });
  it("YES after window_end too", () => {
    assert.deepEqual(proposalFor(m, WE + 10n, obs(THR, WE)), { outcome: 0 });
  });
});

describe("proposalFor: NO", () => {
  const now = WE + 3_600n;
  it("value = threshold − 1, observed_until = window_end → NO", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR - 1, WE)), { outcome: 1 });
  });
  it("observed_until = window_end − 1 → null (source has not published the whole window)", () => {
    assert.equal(proposalFor(m, now, obs(THR - 1, WE - 1n)), null);
  });
  it("observed_until = window_end + 1 → NO", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR - 1, WE + 1n)), { outcome: 1 });
  });
  it("value = 0 → NO", () => {
    assert.deepEqual(proposalFor(m, now, obs(0, WE)), { outcome: 1 });
  });
  it("value = threshold with full window → YES, not NO", () => {
    assert.deepEqual(proposalFor(m, now, obs(THR, WE)), { outcome: 0 });
  });
});

describe("proposalFor: property — never VOID, and every result satisfies SPEC §5.2", () => {
  it("20_000 random inputs", () => {
    const r = prng(7n);
    for (let i = 0; i < 20_000; i++) {
      const ws = r() % 2_000_000_000n;
      const we = ws + 1n + (r() % 1_000_000n);
      const thr = 1 + Number(r() % 1_000n);
      const mk = makeMarket({
        status: "Trading",
        window_start: ws,
        window_end: we,
        threshold_mm: thr,
      });
      const now = ws - 10n + (r() % (we - ws + 400_000n));
      const value = Number(r() % 2_000n);
      const ou = ws - 10n + (r() % (we - ws + 400_000n));
      const p = proposalFor(mk, now, r() % 10n === 0n ? null : obs(value, ou));
      if (p === null) continue;
      const outcome: number = p.outcome;
      assert.ok(outcome === 0 || outcome === 1, `outcome ${String(outcome)}`);
      assert.ok(ou <= now, "observed_until ≤ now");
      if (p.outcome === 0) assert.ok(value >= thr && ou > ws);
      else assert.ok(value < thr && ou >= we);
    }
  });
});
