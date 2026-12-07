//! `withdraw_treasury` (SPEC §7.4): the admin moves `amount` USDC out of the fee vault (the
//! protocol treasury) to any USDC account, signed by the Config PDA. Not blocked by pause.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::{CONFIG_SEED, FEE_VAULT_SEED};
use crate::errors::PowError;
use crate::state::Config;

#[derive(Accounts)]
pub struct WithdrawTreasury<'info> {
    pub admin: Signer<'info>,

    // Check 2.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,

    #[account(
        mut,
        seeds = [FEE_VAULT_SEED],
        bump = config.fee_vault_bump,
        token::mint = config.usdc_mint,
        token::authority = config,
    )]
    pub fee_vault: Box<Account<'info, TokenAccount>>,

    // Owner not checked (SPEC §7.4).
    #[account(mut, token::mint = config.usdc_mint)]
    pub destination: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_withdraw_treasury(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
    // Check 1.
    require!(amount > 0, PowError::ZeroAmount);

    let a = &ctx.accounts;
    let bump = [a.config.bump];
    let config_seeds: &[&[u8]] = &[CONFIG_SEED, &bump];
    let signer_seeds = &[config_seeds];
    // Insufficient balance fails in SPL Token (check 3).
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Transfer {
                from: a.fee_vault.to_account_info(),
                to: a.destination.to_account_info(),
                authority: a.config.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
    )?;
    Ok(())
}
