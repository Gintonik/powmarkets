//! `mint_set` (SPEC §2, §7.1): `amount` USDC in, `amount` YES + `amount` NO out.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount, Transfer};

use crate::constants::{CONFIG_SEED, MARKET_SEED, NO_MINT_SEED, VAULT_SEED, YES_MINT_SEED};
use crate::errors::PowError;
use crate::state::{Config, Market, MarketStatus};

#[derive(Accounts)]
pub struct MintSet<'info> {
    pub user: Signer<'info>,

    // Check 2.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        constraint = !config.paused @ PowError::Paused,
    )]
    pub config: Box<Account<'info, Config>>,

    // Check 3. The Market account is not changed by this instruction.
    #[account(
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = matches!(market.status, MarketStatus::Created | MarketStatus::Trading)
            @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        mut,
        seeds = [YES_MINT_SEED, market.key().as_ref()],
        bump = market.yes_mint_bump,
        mint::authority = market,
    )]
    pub yes_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        seeds = [NO_MINT_SEED, market.key().as_ref()],
        bump = market.no_mint_bump,
        mint::authority = market,
    )]
    pub no_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        seeds = [VAULT_SEED, market.key().as_ref()],
        bump = market.vault_bump,
        token::mint = config.usdc_mint,
        token::authority = market,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = user,
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,

    // Owner of the outcome accounts is not checked (SPEC §7.1).
    #[account(mut, token::mint = yes_mint)]
    pub user_yes: Box<Account<'info, TokenAccount>>,

    #[account(mut, token::mint = no_mint)]
    pub user_no: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_mint_set(ctx: Context<MintSet>, amount: u64) -> Result<()> {
    // Check 1.
    require!(amount > 0, PowError::ZeroAmount);

    let a = &ctx.accounts;
    let token_program = a.token_program.key();

    // USDC user -> vault (user signs). Insufficient balance fails in SPL Token (check 4).
    token::transfer(
        CpiContext::new(
            token_program,
            Transfer {
                from: a.user_usdc.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        amount,
    )?;

    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds: &[&[u8]] = &[MARKET_SEED, &id_bytes, &bump];
    let signer_seeds = &[market_seeds];

    token::mint_to(
        CpiContext::new_with_signer(
            token_program,
            MintTo {
                mint: a.yes_mint.to_account_info(),
                to: a.user_yes.to_account_info(),
                authority: a.market.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
    )?;
    token::mint_to(
        CpiContext::new_with_signer(
            token_program,
            MintTo {
                mint: a.no_mint.to_account_info(),
                to: a.user_no.to_account_info(),
                authority: a.market.to_account_info(),
            },
            signer_seeds,
        ),
        amount,
    )?;
    Ok(())
}
