import type { PublicKey } from "@solana/web3.js";

export type MarketStatus = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
export type OutcomeName = "Yes" | "No" | "Void";

export interface ConfigAccount {
  admin: PublicKey;
  usdc_mint: PublicKey;
  fee_bps: number;
  protocol_fee_share_bps: number;
  oracle_signers: PublicKey[];
  oracle_signer_count: number;
  threshold: number;
  dispute_window: bigint;
  dispute_bond: bigint;
  paused: boolean;
  next_market_id: bigint;
  bump: number;
  fee_vault_bump: number;
}

export interface MarketAccount {
  market_id: bigint;
  resort: string;
  threshold_mm: number;
  window_start: bigint;
  window_end: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  metric: "HnSum";
  opening_p_bps: number;
  low_confidence: boolean;
  fee_bps: number;
  protocol_fee_share_bps: number;
  dispute_window: bigint;
  dispute_bond: bigint;
  status: MarketStatus;
  y: bigint;
  n: bigint;
  total_shares: bigint;
  outcome: OutcomeName | null;
  report_outcome: OutcomeName | null;
  report_value_mm: number;
  report_observed_until: bigint;
  report_raw_data_hash: Uint8Array;
  last_report_nonce: bigint;
  proposed_at: bigint;
  dispute_deadline: bigint;
  disputer: PublicKey;
  disputed_at: bigint;
  bump: number;
  yes_mint_bump: number;
  no_mint_bump: number;
  lp_mint_bump: number;
  vault_bump: number;
  pool_yes_bump: number;
  pool_no_bump: number;
  bond_escrow_bump: number;
}
