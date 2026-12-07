//! `remove_liquidity` (SPEC §3.3, §7.3): burn LP shares for YES and NO out of the pool.
//! Not blocked by pause or by the clock, and moves no USDC (exits must always be possible, SPEC §4).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::constants::{
    LP_MINT_SEED, MARKET_SEED, NO_MINT_SEED, POOL_NO_SEED, POOL_YES_SEED, YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::math::quote_remove_liquidity;
use crate::state::{Market, MarketStatus};

#[derive(Accounts)]
pub struct RemoveLiquidity<'info> {
    pub user: Signer<'info>,

    // Check 2.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status != MarketStatus::Created @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        seeds = [YES_MINT_SEED, market.key().as_ref()],
        bump = market.yes_mint_bump,
        mint::authority = market,
    )]
    pub yes_mint: Box<Account<'info, Mint>>,

    #[account(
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
        token::mint = lp_mint,
        token::authority = user,
    )]
    pub user_lp: Box<Account<'info, TokenAccount>>,

    // Owner of the destinations is not checked; passing a pool only donates to it (SPEC §7.3).
    // Token accounts are not serialised by this program on exit, so `dup` is safe.
    #[account(mut, dup, token::mint = yes_mint)]
    pub user_yes: Box<Account<'info, TokenAccount>>,

    #[account(mut, dup, token::mint = no_mint)]
    pub user_no: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_remove_liquidity(
    ctx: Context<RemoveLiquidity>,
    shares: u64,
    min_yes_out: u64,
    min_no_out: u64,
) -> Result<()> {
    // Check 1.
    require!(shares > 0, PowError::ZeroAmount);
    let (y, n, total_shares) = {
        let m = &ctx.accounts.market;
        (m.y, m.n, m.total_shares)
    };
    // Check 3: reserves from Market only.
    let q = quote_remove_liquidity(shares, y, n, total_shares).ok_or(PowError::QuoteFailed)?;
    // Check 4.
    require!(
        q.yes_out >= min_yes_out && q.no_out >= min_no_out,
        PowError::SlippageExceeded
    );
    let y_new = y.checked_sub(q.yes_out).ok_or(PowError::MathError)?;
    let n_new = n.checked_sub(q.no_out).ok_or(PowError::MathError)?;
    let total_new = total_shares
        .checked_sub(shares)
        .ok_or(PowError::MathError)?;

    let a = &ctx.accounts;
    let token_program = a.token_program.key();

    // Burn LP (user signs). Insufficient balance fails in SPL Token (check 5).
    token::burn(
        CpiContext::new(
            token_program,
            Burn {
                mint: a.lp_mint.to_account_info(),
                from: a.user_lp.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        shares,
    )?;

    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds: &[&[u8]] = &[MARKET_SEED, &id_bytes, &bump];
    let signer_seeds = &[market_seeds];
    let pay_out = |from, to, qty: u64| -> Result<()> {
        if qty == 0 {
            return Ok(());
        }
        token::transfer(
            CpiContext::new_with_signer(
                token_program,
                Transfer {
                    from,
                    to,
                    authority: a.market.to_account_info(),
                },
                signer_seeds,
            ),
            qty,
        )
    };
    pay_out(
        a.pool_yes.to_account_info(),
        a.user_yes.to_account_info(),
        q.yes_out,
    )?;
    pay_out(
        a.pool_no.to_account_info(),
        a.user_no.to_account_info(),
        q.no_out,
    )?;

    let market = &mut ctx.accounts.market;
    market.y = y_new;
    market.n = n_new;
    market.total_shares = total_new;
    Ok(())
}
