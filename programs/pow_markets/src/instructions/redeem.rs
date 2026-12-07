//! `redeem` (SPEC §2, §7.4): after finalisation, burn YES and NO and receive the payout. Free, and
//! not blocked by pause. VOID pays `floor(yes / 2) + floor(no / 2)`; the dust stays in the vault.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::constants::{MARKET_SEED, NO_MINT_SEED, VAULT_SEED, YES_MINT_SEED};
use crate::errors::PowError;
use crate::instructions::market_signer_seeds;
use crate::state::{Market, MarketStatus, Outcome};

#[derive(Accounts)]
pub struct Redeem<'info> {
    pub user: Signer<'info>,

    // Check 2. The Market account is not changed by this instruction.
    #[account(
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Finalized @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [YES_MINT_SEED, market.key().as_ref()],
        bump = market.yes_mint_bump,
    )]
    pub yes_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        seeds = [NO_MINT_SEED, market.key().as_ref()],
        bump = market.no_mint_bump,
    )]
    pub no_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_SEED, market.key().as_ref()],
        bump = market.vault_bump,
        token::authority = market,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = yes_mint,
        token::authority = user,
    )]
    pub user_yes: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = no_mint,
        token::authority = user,
    )]
    pub user_no: Box<Account<'info, TokenAccount>>,

    // Mint = the vault's mint (the `merge_set` USDC pin, SPEC §7.2); owner not checked.
    #[account(mut, token::mint = vault.mint)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_redeem(ctx: Context<Redeem>, yes_amount: u64, no_amount: u64) -> Result<()> {
    // Check 1.
    require!(yes_amount > 0 || no_amount > 0, PowError::ZeroAmount);

    let a = &ctx.accounts;
    let outcome = a.market.outcome.ok_or(PowError::InvalidState)?;
    let payout = match outcome {
        Outcome::Yes => yes_amount,
        Outcome::No => no_amount,
        Outcome::Void => (yes_amount / 2)
            .checked_add(no_amount / 2)
            .ok_or(PowError::MathError)?,
    };
    let token_program = a.token_program.key();

    // Burn (user signs). Insufficient balance fails in SPL Token (check 3).
    for (mint, from, qty) in [
        (
            a.yes_mint.to_account_info(),
            a.user_yes.to_account_info(),
            yes_amount,
        ),
        (
            a.no_mint.to_account_info(),
            a.user_no.to_account_info(),
            no_amount,
        ),
    ] {
        if qty == 0 {
            continue;
        }
        token::burn(
            CpiContext::new(
                token_program,
                Burn {
                    mint,
                    from,
                    authority: a.user.to_account_info(),
                },
            ),
            qty,
        )?;
    }

    // Payout vault -> user_usdc, signed by the market PDA (skipped when 0).
    if payout > 0 {
        let id_bytes = a.market.market_id.to_le_bytes();
        let bump = [a.market.bump];
        let market_seeds = market_signer_seeds(&id_bytes, &bump);
        let signer_seeds = &[&market_seeds[..]];
        token::transfer(
            CpiContext::new_with_signer(
                token_program,
                Transfer {
                    from: a.vault.to_account_info(),
                    to: a.user_usdc.to_account_info(),
                    authority: a.market.to_account_info(),
                },
                signer_seeds,
            ),
            payout,
        )?;
    }
    Ok(())
}
