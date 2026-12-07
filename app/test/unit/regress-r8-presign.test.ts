// Regression, docs/webapp.md §13 ruling 8 (client checks, §5) and ruling 11 (Back the pool re-reads the
// market, ≤ 10 s old, before sending). Before signing, the app asserts market address == marketPda(programId,
// market_id) and refuses when the fresh read is stale or rules_status != "ok" — for buys and adds only; sells,
// claims and removes stay allowed. Paused at confirm → "Betting is paused right now."
//
// NEW CONTRACT HOOK:
//   src/lib/presign.ts
//   export type PreSignAction = "buy" | "add_liquidity" | "sell" | "remove_liquidity" | "merge" | "claim" | "challenge";
//   export function preSignCheck(a: { action: PreSignAction; programId: PublicKey;
//     market: { address: string; market_id: string; rules_status: string }; stale: boolean; paused: boolean }):
//     { ok: true } | { ok: false; reason: "wrong_address" | "stale" | "rules" | "paused"; text: string };
//   export function marketReadFresh(readAtMs: number, nowMs: number): boolean;   // nowMs − readAtMs ≤ 10_000
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as X from "../helpers/chain.ts";

type Pre = typeof import("../../src/lib/presign.ts");
let ps: Pre;
before(async () => {
  ps = await import("../../src/lib/presign.ts");
});

const ID = 12n;
const good = { address: X.expMarket(ID).toBase58(), market_id: ID.toString(), rules_status: "ok" };
const base = { programId: X.PROGRAM_ID, market: good, stale: false, paused: false };
const ALL = [
  "buy",
  "add_liquidity",
  "sell",
  "remove_liquidity",
  "merge",
  "claim",
  "challenge",
] as const;
const ENTRY = new Set(["buy", "add_liquidity"]);
const PAUSABLE = new Set(["buy", "add_liquidity", "sell"]);

describe("R8: market address must be the PDA of its market_id", () => {
  it("all good → ok for every action", () => {
    for (const action of ALL)
      assert.deepEqual(ps.preSignCheck({ ...base, action }), { ok: true }, action);
  });
  it("address of another market id → refused for every action", () => {
    const bad = { ...good, address: X.expMarket(13n).toBase58() };
    for (const action of ALL) {
      const r = ps.preSignCheck({ ...base, action, market: bad });
      assert.equal(r.ok, false, action);
      assert.equal((r as { reason: string }).reason, "wrong_address", action);
    }
  });
  it("an arbitrary non-PDA address (e.g. a user wallet) → refused", () => {
    const r = ps.preSignCheck({
      ...base,
      action: "claim",
      market: { ...good, address: X.USER.publicKey.toBase58() },
    });
    assert.equal(r.ok, false);
  });
  it("market_id compared as u64 (no Number rounding): id 2^53+1 vs PDA of 2^53", () => {
    const big = (1n << 53n) + 1n;
    const r = ps.preSignCheck({
      ...base,
      action: "sell",
      market: { ...good, market_id: big.toString(), address: X.expMarket(1n << 53n).toBase58() },
    });
    assert.equal(r.ok, false);
    const ok = ps.preSignCheck({
      ...base,
      action: "sell",
      market: { ...good, market_id: big.toString(), address: X.expMarket(big).toBase58() },
    });
    assert.deepEqual(ok, { ok: true });
  });
});

describe("R8: stale reads and unconfirmed rules block only buys and adds", () => {
  for (const action of ALL) {
    it(`${action}: stale`, () => {
      const r = ps.preSignCheck({ ...base, action, stale: true });
      if (ENTRY.has(action)) assert.equal(r.ok, false);
      else assert.deepEqual(r, { ok: true });
    });
    for (const rs of ["mismatch", "unknown_source", "source_not_enabled"]) {
      it(`${action}: rules_status ${rs}`, () => {
        const r = ps.preSignCheck({ ...base, action, market: { ...good, rules_status: rs } });
        if (ENTRY.has(action)) assert.equal(r.ok, false);
        else assert.deepEqual(r, { ok: true });
      });
    }
  }
});

describe("R8: paused at confirm", () => {
  for (const action of ALL) {
    it(action, () => {
      const r = ps.preSignCheck({ ...base, action, paused: true });
      if (PAUSABLE.has(action)) {
        assert.equal(r.ok, false);
        assert.equal((r as { text: string }).text, "Betting is paused right now.");
        assert.equal((r as { reason: string }).reason, "paused");
      } else assert.deepEqual(r, { ok: true }, `${action} must stay available while paused`);
    });
  }
});

describe("R11: Back the pool re-reads the market (≤ 10 s old) before sending", () => {
  it("marketReadFresh boundary", () => {
    assert.equal(ps.marketReadFresh(1_000_000, 1_000_000), true);
    assert.equal(ps.marketReadFresh(1_000_000, 1_010_000), true);
    assert.equal(ps.marketReadFresh(1_000_000, 1_010_001), false);
  });
});
