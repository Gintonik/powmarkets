//! `add_liquidity` (SPEC §3.3, §7.3): anyone adds `amount` sets to a trading pool for LP shares.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

use crate::constants::{
    CONFIG_SEED, LP_MINT_SEED, MARKET_SEED, NO_MINT_SEED, POOL_NO_SEED, POOL_YES_SEED, VAULT_SEED,
    YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::instructions::{market_signer_seeds, mint_to_nonzero, require_k_not_decreased};
use crate::math::quote_add_liquidity;
use crate::state::{Config, Market, MarketStatus};

#[derive(Accounts)]
pub struct AddLiquidity<'info> {
    pub user: Signer<'info>,

    // Check 2.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        constraint = !config.paused @ PowError::Paused,
    )]
    pub config: Box<Account<'info, Config>>,

    // Check 3 (status part; the clock part is in the handler).
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Trading @ PowError::InvalidState,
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
        seeds = [LP_MINT_SEED, market.key().as_ref()],
        bump = market.lp_mint_bump,
        mint::authority = market,
    )]
    pub lp_mint: Box<Account<'info, Mint>>,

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
        seeds = [POOL_YES_SEED, market.key().as_ref()],
        bump = market.pool_yes_bump,
        token::mint = yes_mint,
        token::authority = market,
    )]
    pub pool_yes: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        seeds = [POOL_NO_SEED, market.key().as_ref()],
        bump = market.pool_no_bump,
        token::mint = no_mint,
        token::authority = market,
    )]
    pub pool_no: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = user,
    )]
    pub user_usdc: Box<Account<'info, TokenAccount>>,

    // Owner of the destinations is not checked; passing a pool only donates to it (SPEC §7.3).
    // Token accounts are not serialised by this program on exit, so `dup` is safe.
    #[account(mut, dup, token::mint = yes_mint)]
    pub user_yes: Box<Account<'info, TokenAccount>>,

    #[account(mut, dup, token::mint = no_mint)]
    pub user_no: Box<Account<'info, TokenAccount>>,

    // Must not be owned by the market PDA, so `lp_locked` cannot be passed (SPEC §7.3).
    #[account(
        mut,
        token::mint = lp_mint,
        constraint = user_lp.owner != market.key(),
    )]
    pub user_lp: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_add_liquidity(
    ctx: Context<AddLiquidity>,
    amount: u64,
    min_shares: u64,
    max_yes_in: u64,
    max_no_in: u64,
) -> Result<()> {
    // Check 1.
    require!(amount > 0, PowError::ZeroAmount);
    // Check 3 (clock part).
    let now = Clock::get()?.unix_timestamp;
    let (y, n, total_shares) = {
        let m = &ctx.accounts.market;
        require!(now < m.window_end, PowError::InvalidState);
        (m.y, m.n, m.total_shares)
    };
    // Check 4: reserves from Market only.
    let q = quote_add_liquidity(amount, y, n, total_shares).ok_or(PowError::QuoteFailed)?;
    // Check 5.
    require!(q.shares >= min_shares, PowError::SlippageExceeded);
    // Check 6.
    require!(q.add_yes <= max_yes_in, PowError::SlippageExceeded);
    require!(q.add_no <= max_no_in, PowError::SlippageExceeded);
    // Check 7: k never decreases.
    let y_new = y.checked_add(q.add_yes).ok_or(PowError::MathError)?;
    let n_new = n.checked_add(q.add_no).ok_or(PowError::MathError)?;
    // Unreachable defence: `quote_add_liquidity` already requires `total_shares + shares` to fit.
    let total_new = total_shares
        .checked_add(q.shares)
        .ok_or(PowError::MathError)?;
    require_k_not_decreased(y, n, y_new, n_new)?;

    let a = &ctx.accounts;
    let token_program = a.token_program.key();

    // USDC user -> vault (user signs). Insufficient balance fails in SPL Token (check 8).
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
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds: &[&[&[u8]]] = &[&market_seeds];
    let market_info = a.market.to_account_info();
    let mint_to = |mint, to, qty: u64| {
        mint_to_nonzero(
            token_program,
            mint,
            to,
            market_info.clone(),
            signer_seeds,
            qty,
        )
    };

    let yes_mint = a.yes_mint.to_account_info();
    let no_mint = a.no_mint.to_account_info();
    // `amount` YES: add_yes to the pool, the rest back to the user.
    mint_to(yes_mint.clone(), a.pool_yes.to_account_info(), q.add_yes)?;
    mint_to(
        yes_mint.clone(),
        a.user_yes.to_account_info(),
        q.yes_returned,
    )?;
    // `amount` NO: add_no to the pool, the rest back to the user.
    mint_to(no_mint.clone(), a.pool_no.to_account_info(), q.add_no)?;
    mint_to(no_mint.clone(), a.user_no.to_account_info(), q.no_returned)?;
    // LP shares.
    mint_to(
        a.lp_mint.to_account_info(),
        a.user_lp.to_account_info(),
        q.shares,
    )?;

    let market = &mut ctx.accounts.market;
    market.y = y_new;
    market.n = n_new;
    market.total_shares = total_new;
    Ok(())
}
