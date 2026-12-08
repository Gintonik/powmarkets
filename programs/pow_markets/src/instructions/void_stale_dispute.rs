//! `void_stale_dispute` (SPEC §5.3, §5.4, §7.5, v0.13): anyone settles a `Disputed` market the admin
//! did not rule on by `disputed_at + RULING_TIMEOUT`. The proposed result stands (the market finalises
//! with `report_outcome`, exactly as an upholding `admin_resolve` would) and the bond is forfeited to
//! the treasury. The name is historical (v0.6 voided the market and returned the bond); it is kept so
//! the instruction discriminator, the keeper allowlist and the indexer's history stay unchanged.
//! Not blocked by pause; moves no vault USDC and no outcome tokens.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::{
    BOND_ESCROW_SEED, CONFIG_SEED, FEE_VAULT_SEED, MARKET_SEED, RULING_TIMEOUT,
};
use crate::errors::PowError;
use crate::instructions::market_signer_seeds;
use crate::state::{Config, Market, MarketStatus};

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

    /// The protocol treasury (SPEC §7.1); the forfeited bond goes here (v0.13).
    #[account(
        mut,
        seeds = [FEE_VAULT_SEED],
        bump = config.fee_vault_bump,
        token::mint = config.usdc_mint,
        token::authority = config,
    )]
    pub fee_vault: Box<Account<'info, TokenAccount>>,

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
    // Check 3: `report_outcome` is always `Some` in `Disputed` (a dispute needs a proposal).
    let proposed = a.market.report_outcome.ok_or(PowError::InvalidState)?;

    // The bond is forfeited to the treasury, as when the admin upholds the proposal. The amount is
    // the market's own `dispute_bond` (the value it copied at creation), so bonds posted under an
    // older `Config.dispute_bond` settle at the amount actually posted. The escrow stays open.
    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds = &[&market_seeds[..]];
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Transfer {
                from: a.bond_escrow.to_account_info(),
                to: a.fee_vault.to_account_info(),
                authority: a.market.to_account_info(),
            },
            signer_seeds,
        ),
        a.market.dispute_bond,
    )?;

    // Report fields, disputer and disputed_at stay as they are (history).
    let market = &mut ctx.accounts.market;
    market.outcome = Some(proposed);
    market.status = MarketStatus::Finalized;
    Ok(())
}
