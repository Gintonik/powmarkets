//! Program events (SPEC §7.7, §7.8).

use anchor_lang::prelude::*;

/// SPEC §7.7 (v0.12): emitted once per successful `set_dispute_window`.
#[event]
pub struct DisputeWindowSet {
    pub old_seconds: i64,
    pub new_seconds: i64,
    pub admin: Pubkey,
}

/// SPEC §7.8 (v0.13): emitted once per successful `set_dispute_bond`.
#[event]
pub struct DisputeBondSet {
    pub old_amount: u64,
    pub new_amount: u64,
    pub admin: Pubkey,
}
