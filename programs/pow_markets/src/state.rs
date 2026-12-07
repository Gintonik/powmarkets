//! Account layouts (SPEC §7, §7.1, v0.5). Field order is the order of the §7.1 layout tables.

use anchor_lang::prelude::*;

use crate::constants::{MAX_ORACLE_SIGNERS, MAX_RESORT_LEN};

/// Lifecycle states, in SPEC §4 order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum MarketStatus {
    Created,
    Trading,
    Proposed,
    Disputed,
    Finalized,
}

/// Market result (SPEC §2, §5). Borsh: `Yes = 0`, `No = 1`, `Void = 2`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Outcome {
    Yes,
    No,
    Void,
}

/// Settlement metric (SPEC §1). v1: sum of daily new-snow (HN) readings over the window.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum Metric {
    HnSum,
}

/// Trade side (SPEC §7.3). Instruction argument only, never stored. Borsh: `Yes = 0`, `No = 1`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Side {
    Yes,
    No,
}

/// Global configuration, PDA `["config"]` (SPEC §7.1).
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub usdc_mint: Pubkey,
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub oracle_signers: [Pubkey; MAX_ORACLE_SIGNERS],
    pub oracle_signer_count: u8,
    pub threshold: u8,
    pub dispute_window: i64,
    pub dispute_bond: u64,
    pub paused: bool,
    pub next_market_id: u64,
    pub bump: u8,
    pub fee_vault_bump: u8,
}

/// One market, PDA `["market", market_id u64 LE]` (SPEC §7.1).
#[account]
#[derive(InitSpace)]
pub struct Market {
    pub market_id: u64,
    #[max_len(MAX_RESORT_LEN)]
    pub resort: String,
    pub threshold_mm: u32,
    pub window_start: i64,
    pub window_end: i64,
    pub source_id: u16,
    pub rules_hash: [u8; 32],
    pub metric: Metric,
    pub opening_p_bps: u16,
    pub low_confidence: bool,
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub dispute_window: i64,
    pub dispute_bond: u64,
    pub status: MarketStatus,
    pub y: u64,
    pub n: u64,
    pub total_shares: u64,
    pub outcome: Option<Outcome>,
    pub report_outcome: Option<Outcome>,
    pub report_value_mm: u32,
    pub report_observed_until: i64,
    pub report_raw_data_hash: [u8; 32],
    pub last_report_nonce: u64,
    pub proposed_at: i64,
    pub dispute_deadline: i64,
    pub disputer: Pubkey,
    pub disputed_at: i64,
    pub bump: u8,
    pub yes_mint_bump: u8,
    pub no_mint_bump: u8,
    pub lp_mint_bump: u8,
    pub vault_bump: u8,
    pub pool_yes_bump: u8,
    pub pool_no_bump: u8,
    pub bond_escrow_bump: u8,
}
