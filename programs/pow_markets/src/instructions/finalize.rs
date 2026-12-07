//! `finalize` (SPEC §5.3, §7.4): anyone finalises an undisputed proposal once
//! `now ≥ dispute_deadline`. The outcome is the proposal. Not blocked by pause; no tokens move.

use anchor_lang::prelude::*;

use crate::constants::MARKET_SEED;
use crate::errors::PowError;
use crate::state::{Market, MarketStatus};

#[derive(Accounts)]
pub struct Finalize<'info> {
    // Check 1. A `Disputed` market cannot be finalised.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Proposed @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,
}

pub fn process_finalize(ctx: Context<Finalize>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market = &mut ctx.accounts.market;
    // Check 2.
    require!(now >= market.dispute_deadline, PowError::DisputeWindowOpen);
    // `report_outcome` is always `Some` in `Proposed` (set by `propose_resolution`).
    require!(market.report_outcome.is_some(), PowError::InvalidState);
    market.outcome = market.report_outcome;
    market.status = MarketStatus::Finalized;
    Ok(())
}
