//! `merge_set` (SPEC §2, §7.1): burn `amount` YES + `amount` NO, `amount` USDC out.
//! Not blocked by pause (exits must always be possible, SPEC §4).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::constants::{MARKET_SEED, NO_MINT_SEED, VAULT_SEED, YES_MINT_SEED};
use crate::errors::PowError;
use crate::state::{Market, MarketStatus};

#[derive(Accounts)]
pub struct MergeSet<'info> {
    pub user: Signer<'info>,

    // Check 2. The Market account is not changed by this instruction.
    #[account(
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status != MarketStatus::Finalized @ PowError::InvalidState,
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

    // Owner of the USDC destination is not checked (SPEC §7.1).
    #[account(mut, token::mint = vault.mint)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_merge_set(ctx: Context<MergeSet>, amount: u64) -> Result<()> {
    // Check 1.
    require!(amount > 0, PowError::ZeroAmount);

    let a = &ctx.accounts;
    let token_program = a.token_program.key();

    // Burn YES and NO (user signs). Insufficient balance fails in SPL Token (check 3).
    token::burn(
        CpiContext::new(
            token_program,
            Burn {
                mint: a.yes_mint.to_account_info(),
                from: a.user_yes.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        amount,
    )?;
    token::burn(
        CpiContext::new(
            token_program,
            Burn {
                mint: a.no_mint.to_account_info(),
                from: a.user_no.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        amount,
    )?;

    // USDC vault -> user, signed by the market PDA.
    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds: &[&[u8]] = &[MARKET_SEED, &id_bytes, &bump];
    let signer_seeds = &[market_seeds];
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
        amount,
    )?;
    Ok(())
}
