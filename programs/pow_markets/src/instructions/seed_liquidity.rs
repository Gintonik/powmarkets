//! `seed_liquidity` (SPEC §3.3, §7.3): the admin opens the pool of a `Created` market at
//! `Market.opening_p_bps`; `MIN_LIQUIDITY` LP shares are locked forever in `lp_locked`.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

use crate::constants::{
    CONFIG_SEED, LP_LOCKED_SEED, LP_MINT_SEED, MARKET_SEED, NO_MINT_SEED, POOL_NO_SEED,
    POOL_YES_SEED, VAULT_SEED, YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::instructions::{market_signer_seeds, mint_to_nonzero};
use crate::math::{seed_reserves, MIN_LIQUIDITY};
use crate::state::{Config, Market, MarketStatus};

#[derive(Accounts)]
pub struct SeedLiquidity<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    // Checks 2 and 3.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
        constraint = !config.paused @ PowError::Paused,
    )]
    pub config: Box<Account<'info, Config>>,

    // Check 4 (status part; the clock part is in the handler).
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Created @ PowError::InvalidState,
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

    // Program PDA; nobody can sign for it, so the locked shares never move (SPEC §3.3, §7).
    #[account(
        init,
        payer = admin,
        seeds = [LP_LOCKED_SEED, market.key().as_ref()],
        bump,
        token::mint = lp_mint,
        token::authority = market,
        token::token_program = token_program,
    )]
    pub lp_locked: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = admin,
    )]
    pub admin_usdc: Box<Account<'info, TokenAccount>>,

    // Owner of the returned-token destinations is not checked; passing a pool only donates to it
    // (SPEC §7.3). Token accounts are not serialised by this program on exit, so `dup` is safe.
    #[account(mut, dup, token::mint = yes_mint)]
    pub admin_yes: Box<Account<'info, TokenAccount>>,

    #[account(mut, dup, token::mint = no_mint)]
    pub admin_no: Box<Account<'info, TokenAccount>>,

    // Must not be owned by the market PDA, so `lp_locked` cannot be passed (SPEC §7.3).
    #[account(
        mut,
        token::mint = lp_mint,
        constraint = admin_lp.owner != market.key(),
    )]
    pub admin_lp: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn process_seed_liquidity(ctx: Context<SeedLiquidity>, amount: u64) -> Result<()> {
    // Check 1.
    require!(amount > 0, PowError::ZeroAmount);
    // Check 4 (clock part).
    let now = Clock::get()?.unix_timestamp;
    require!(now < ctx.accounts.market.window_end, PowError::InvalidState);
    // Check 5.
    require!(amount > MIN_LIQUIDITY, PowError::AmountTooSmall);
    // Check 6. Unreachable given checks 1 and 5 and `3_000 <= opening_p_bps <= 7_000`; kept as
    // defence in depth.
    let (y, n, yes_returned, no_returned) =
        seed_reserves(amount, u64::from(ctx.accounts.market.opening_p_bps))
            .ok_or(PowError::QuoteFailed)?;
    // Unreachable defence: check 5 guarantees `amount > MIN_LIQUIDITY`.
    let admin_shares = amount
        .checked_sub(MIN_LIQUIDITY)
        .ok_or(PowError::MathError)?;

    let a = &ctx.accounts;
    let token_program = a.token_program.key();

    // USDC admin -> vault (admin signs). Insufficient balance fails in SPL Token (check 7).
    token::transfer(
        CpiContext::new(
            token_program,
            Transfer {
                from: a.admin_usdc.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.admin.to_account_info(),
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
    let lp_mint = a.lp_mint.to_account_info();
    // `amount` YES: y to the pool, the rest back to the admin.
    mint_to(yes_mint.clone(), a.pool_yes.to_account_info(), y)?;
    mint_to(
        yes_mint.clone(),
        a.admin_yes.to_account_info(),
        yes_returned,
    )?;
    // `amount` NO: n to the pool, the rest back to the admin.
    mint_to(no_mint.clone(), a.pool_no.to_account_info(), n)?;
    mint_to(no_mint.clone(), a.admin_no.to_account_info(), no_returned)?;
    // LP: MIN_LIQUIDITY locked forever, the rest to the admin.
    mint_to(
        lp_mint.clone(),
        a.lp_locked.to_account_info(),
        MIN_LIQUIDITY,
    )?;
    mint_to(lp_mint.clone(), a.admin_lp.to_account_info(), admin_shares)?;

    let market = &mut ctx.accounts.market;
    market.y = y;
    market.n = n;
    market.total_shares = amount;
    market.status = MarketStatus::Trading;
    Ok(())
}
