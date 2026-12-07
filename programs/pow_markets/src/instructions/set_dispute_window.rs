//! `set_dispute_window` (SPEC §7.7, v0.12): admin-only, idempotent, works while paused.

use anchor_lang::prelude::*;

use crate::constants::{CONFIG_SEED, MAX_DISPUTE_WINDOW};
use crate::errors::PowError;
use crate::events::DisputeWindowSet;
use crate::state::Config;

#[derive(Accounts)]
pub struct SetDisputeWindow<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
}

pub fn process_set_dispute_window(ctx: Context<SetDisputeWindow>, seconds: i64) -> Result<()> {
    require!(
        seconds > 0 && seconds <= MAX_DISPUTE_WINDOW,
        PowError::InvalidDisputeWindow
    );
    let config = &mut ctx.accounts.config;
    let old_seconds = config.dispute_window;
    config.dispute_window = seconds;
    emit!(DisputeWindowSet {
        old_seconds,
        new_seconds: seconds,
        admin: ctx.accounts.admin.key(),
    });
    Ok(())
}
