//! `void_market` (SPEC §5.4, §7.4): anyone voids a `Created` or `Trading` market that has no
//! accepted proposal by `window_end + NO_DATA_TIMEOUT`. Not blocked by pause; no tokens move.

use anchor_lang::prelude::*;

use crate::constants::{MARKET_SEED, NO_DATA_TIMEOUT};
use crate::errors::PowError;
use crate::state::{Market, MarketStatus, Outcome};

#[derive(Accounts)]
pub struct VoidMarket<'info> {
    pub caller: Signer<'info>,

    // Check 1.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = matches!(market.status, MarketStatus::Created | MarketStatus::Trading)
            @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,
}

pub fn process_void_market(ctx: Context<VoidMarket>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market = &mut ctx.accounts.market;
    // Check 2 (checked sum).
    let void_at = market
        .window_end
        .checked_add(NO_DATA_TIMEOUT)
        .ok_or(PowError::MathError)?;
    require!(now >= void_at, PowError::TooEarly);
    market.outcome = Some(Outcome::Void);
    market.status = MarketStatus::Finalized;
    Ok(())
}
