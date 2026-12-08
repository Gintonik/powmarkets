//! `set_dispute_bond` (SPEC §7.8, v0.13): admin-only, idempotent, works while paused. Sets
//! `Config.dispute_bond` for markets created afterwards; a market keeps the bond it copied at
//! creation, so bonds already posted (or still to be posted on older markets) are unaffected.

use anchor_lang::prelude::*;

use crate::constants::CONFIG_SEED;
use crate::errors::PowError;
use crate::events::DisputeBondSet;
use crate::state::Config;

#[derive(Accounts)]
pub struct SetDisputeBond<'info> {
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,
}

pub fn process_set_dispute_bond(ctx: Context<SetDisputeBond>, amount: u64) -> Result<()> {
    // Same rule as `init_config` check 8.
    require!(amount > 0, PowError::InvalidDisputeBond);
    let config = &mut ctx.accounts.config;
    let old_amount = config.dispute_bond;
    config.dispute_bond = amount;
    emit!(DisputeBondSet {
        old_amount,
        new_amount: amount,
        admin: ctx.accounts.admin.key(),
    });
    Ok(())
}
