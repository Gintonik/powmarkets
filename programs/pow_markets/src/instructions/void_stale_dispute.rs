//! `void_stale_dispute` (SPEC §5.3, §5.4, §7.5, v0.6): anyone voids a `Disputed` market the admin
//! did not rule on by `disputed_at + RULING_TIMEOUT`. The bond goes back to the disputer in full.
//! Not blocked by pause; moves no vault USDC and no outcome tokens.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::{BOND_ESCROW_SEED, CONFIG_SEED, MARKET_SEED, RULING_TIMEOUT};
use crate::errors::PowError;
use crate::instructions::market_signer_seeds;
use crate::state::{Config, Market, MarketStatus, Outcome};

#[derive(Accounts)]
pub struct VoidStaleDispute<'info> {
    /// Anyone (SPEC §7.5).
    pub caller: Signer<'info>,

    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
    )]
    pub config: Box<Account<'info, Config>>,

    // Check 1.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Disputed @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [BOND_ESCROW_SEED, market.key().as_ref()],
        bump = market.bond_escrow_bump,
        token::mint = config.usdc_mint,
        token::authority = market,
    )]
    pub bond_escrow: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = market.disputer,
    )]
    pub disputer_usdc: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_void_stale_dispute(ctx: Context<VoidStaleDispute>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    // Check 2: only strictly after the ruling deadline.
    let ruling_deadline = a
        .market
        .disputed_at
        .checked_add(RULING_TIMEOUT)
        .ok_or(PowError::MathError)?;
    require!(now > ruling_deadline, PowError::RulingTimeoutNotReached);

    // Bond back to the disputer in full; the escrow stays open (SPEC §7.5).
    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds = &[&market_seeds[..]];
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Transfer {
                from: a.bond_escrow.to_account_info(),
                to: a.disputer_usdc.to_account_info(),
                authority: a.market.to_account_info(),
            },
            signer_seeds,
        ),
        a.market.dispute_bond,
    )?;

    // Report fields, disputer and disputed_at stay as they are (history).
    let market = &mut ctx.accounts.market;
    market.outcome = Some(Outcome::Void);
    market.status = MarketStatus::Finalized;
    Ok(())
}
