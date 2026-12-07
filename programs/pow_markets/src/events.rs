//! Program events (SPEC §7.7).

use anchor_lang::prelude::*;

/// SPEC §7.7 (v0.12): emitted once per successful `set_dispute_window`.
#[event]
pub struct DisputeWindowSet {
    pub old_seconds: i64,
    pub new_seconds: i64,
    pub admin: Pubkey,
}
