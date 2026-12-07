//! `set_paused` (SPEC §4, §7.1): admin-only, idempotent, works while paused.

use anchor_lang::prelude::*;

use crate::constants::CONFIG_SEED;
use crate::errors::PowError;
use crate::state::Config;

#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
}

pub fn process_set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    ctx.accounts.config.paused = paused;
    Ok(())
}
