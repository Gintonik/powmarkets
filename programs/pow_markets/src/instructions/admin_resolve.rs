//! `admin_resolve` (SPEC §5.3, §7.4, §7.5): the admin rules on a disputed market (YES, NO or VOID;
//! NO only once `now ≥ window_end`; v0.6: only while `now ≤ disputed_at + RULING_TIMEOUT`). The
//! bond goes to the treasury if the ruling equals the proposal, else back to the disputer. Not
//! blocked by pause.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::{
    BOND_ESCROW_SEED, CONFIG_SEED, FEE_VAULT_SEED, MARKET_SEED, RULING_TIMEOUT,
};
use crate::errors::PowError;
use crate::instructions::market_signer_seeds;
use crate::state::{Config, Market, MarketStatus, Outcome};

#[derive(Accounts)]
pub struct AdminResolve<'info> {
    pub admin: Signer<'info>,

    // Check 1.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,

    // Check 2.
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
        seeds = [FEE_VAULT_SEED],
        bump = config.fee_vault_bump,
        token::mint = config.usdc_mint,
        token::authority = config,
    )]
    pub fee_vault: Box<Account<'info, TokenAccount>>,

    // Required even when the bond goes to the treasury (SPEC §7.4).
    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = market.disputer,
    )]
    pub disputer_usdc: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_admin_resolve(ctx: Context<AdminResolve>, outcome: Outcome) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    // Check 3 (v0.6, SPEC §7.4/§7.5): rule only up to and including the ruling deadline.
    let ruling_deadline = a
        .market
        .disputed_at
        .checked_add(RULING_TIMEOUT)
        .ok_or(PowError::MathError)?;
    require!(now <= ruling_deadline, PowError::RulingTimeoutPassed);
    // Check 4: NO only once the window has ended.
    if outcome == Outcome::No {
        require!(now >= a.market.window_end, PowError::OutcomeNotAllowed);
    }

    // Upheld -> forfeited to the treasury; overturned -> returned to the disputer.
    let to = if a.market.report_outcome == Some(outcome) {
        a.fee_vault.to_account_info()
    } else {
        a.disputer_usdc.to_account_info()
    };
    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds = &[&market_seeds[..]];
    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Transfer {
                from: a.bond_escrow.to_account_info(),
                to,
                authority: a.market.to_account_info(),
            },
            signer_seeds,
        ),
        a.market.dispute_bond,
    )?;

    // Report fields stay as proposed (history).
    let market = &mut ctx.accounts.market;
    market.outcome = Some(outcome);
    market.status = MarketStatus::Finalized;
    Ok(())
}
