// A decoded-Market value (the shape `createCoder().decodeMarket` returns) for unit tests.
import { Keypair, PublicKey } from "@solana/web3.js";
import type { MarketAccount } from "../../../common/src/types.ts";
import { pdas, sha256 } from "../../../common/test/helpers/program.ts";

export type KeeperMarketValue = MarketAccount & { address: PublicKey };

export function makeMarket(over: Partial<KeeperMarketValue> = {}): KeeperMarketValue {
  const id = over.market_id ?? 3n;
  const m: KeeperMarketValue = {
    address: pdas.market(id)[0],
    market_id: id,
    resort: "Test Resort",
    threshold_mm: 300,
    window_start: 1_800_000_000n,
    window_end: 1_800_259_200n,
    source_id: 7,
    rules_hash: sha256("rules"),
    metric: "HnSum",
    opening_p_bps: 5_000,
    low_confidence: false,
    fee_bps: 200,
    protocol_fee_share_bps: 2_500,
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    status: "Trading",
    y: 1_000_000n,
    n: 1_000_000n,
    total_shares: 1_000_000n,
    outcome: null,
    report_outcome: null,
    report_value_mm: 0,
    report_observed_until: 0n,
    report_raw_data_hash: new Uint8Array(32),
    last_report_nonce: 0n,
    proposed_at: 0n,
    dispute_deadline: 0n,
    disputer: PublicKey.default,
    disputed_at: 0n,
    bump: 255,
    yes_mint_bump: 255,
    no_mint_bump: 255,
    lp_mint_bump: 255,
    vault_bump: 255,
    pool_yes_bump: 255,
    pool_no_bump: 255,
    bond_escrow_bump: 0,
    ...over,
  };
  return m;
}

export function randomKey(): PublicKey {
  return Keypair.generate().publicKey;
}

/** Small seeded PRNG (xorshift64*) for property tests; reproducible failures. */
export function prng(seed: bigint): () => bigint {
  let s = seed === 0n ? 0x9e3779b97f4a7c15n : seed;
  const mask = (1n << 64n) - 1n;
  return () => {
    s ^= (s >> 12n) & mask;
    s ^= (s << 25n) & mask;
    s ^= (s >> 27n) & mask;
    return (s * 0x2545f4914f6cdd1dn) & mask;
  };
}
