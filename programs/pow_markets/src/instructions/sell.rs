//! `sell` (SPEC §3.4, §7.3, v0.5): receive exactly `amount_out` USDC for at most `max_in` side
//! tokens. Uses the net form of §3.4: `amount_out + protocol_fee` sets burned and as much USDC out of
//! the vault (`amount_out` to the user, `protocol_fee` to the treasury).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};

use crate::constants::{
    CONFIG_SEED, FEE_VAULT_SEED, MARKET_SEED, NO_MINT_SEED, POOL_NO_SEED, POOL_YES_SEED,
    VAULT_SEED, YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::instructions::{market_signer_seeds, require_k_not_decreased};
use crate::math::quote_sell_split;
use crate::state::{Config, Market, MarketStatus, Side};

#[derive(Accounts)]
#[instruction(side: Side)]
pub struct Sell<'info> {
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

    // v0.5: protocol treasury, PDA `["fees"]`, owned by the Config PDA (SPEC §7, §7.3).
    #[account(
        mut,
        seeds = [FEE_VAULT_SEED],
        bump = config.fee_vault_bump,
        token::mint = config.usdc_mint,
        token::authority = config,
    )]
    pub fee_vault: Box<Account<'info, TokenAccount>>,

    // Owner is not checked; passing the vault only donates to it (SPEC §7.3). Token accounts are
    // not serialised by this program on exit, so `dup` is safe.
    #[account(mut, dup, token::mint = config.usdc_mint)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,

    // Mint = the side mint, owner = user (the account the user pays from).
    #[account(
        mut,
        token::authority = user,
        constraint = user_outcome.mint == match side {
            Side::Yes => yes_mint.key(),
            Side::No => no_mint.key(),
        } @ anchor_lang::error::ErrorCode::ConstraintTokenMint,
    )]
    pub user_outcome: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

pub fn process_sell(ctx: Context<Sell>, side: Side, amount_out: u64, max_in: u64) -> Result<()> {
    // Check 1.
    require!(amount_out > 0, PowError::ZeroAmount);
    // Check 3 (clock part).
    let now = Clock::get()?.unix_timestamp;
    let (y, n, fee_bps, share_bps) = {
        let m = &ctx.accounts.market;
        require!(now < m.window_end, PowError::InvalidState);
        (
            m.y,
            m.n,
            u64::from(m.fee_bps),
            u64::from(m.protocol_fee_share_bps),
        )
    };
    // Check 4: reserves from Market only, fee and share from Market.
    let (side_reserve, other_reserve) = match side {
        Side::Yes => (y, n),
        Side::No => (n, y),
    };
    let q = quote_sell_split(amount_out, side_reserve, other_reserve, fee_bps, share_bps)
        .ok_or(PowError::QuoteFailed)?;
    // Sets burned and USDC taken out of the vault (net form of §3.4 step 4).
    let burned = amount_out
        .checked_add(q.protocol_fee)
        .ok_or(PowError::MathError)?;
    // Check 5.
    require!(q.tokens_in <= max_in, PowError::SlippageExceeded);
    // Check 6.
    let (y_new, n_new) = match side {
        Side::Yes => (q.new_reserve_sold, q.new_reserve_other),
        Side::No => (q.new_reserve_other, q.new_reserve_sold),
    };
    require_k_not_decreased(y, n, y_new, n_new)?;

    let a = &ctx.accounts;
    let token_program = a.token_program.key();
    let side_pool = match side {
        Side::Yes => a.pool_yes.to_account_info(),
        Side::No => a.pool_no.to_account_info(),
    };

    // Effect 1: side tokens user -> side pool (user signs). Insufficient balance fails in
    // SPL Token (check 7). tokens_in > 0 by quote_sell.
    token::transfer(
        CpiContext::new(
            token_program,
            Transfer {
                from: a.user_outcome.to_account_info(),
                to: side_pool,
                authority: a.user.to_account_info(),
            },
        ),
        q.tokens_in,
    )?;

    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds = &[&market_seeds[..]];

    // Effect 2: burn `amount_out + protocol_fee` complete sets from the pools.
    for (mint, pool) in [
        (a.yes_mint.to_account_info(), a.pool_yes.to_account_info()),
        (a.no_mint.to_account_info(), a.pool_no.to_account_info()),
    ] {
        token::burn(
            CpiContext::new_with_signer(
                token_program,
                Burn {
                    mint,
                    from: pool,
                    authority: a.market.to_account_info(),
                },
                signer_seeds,
            ),
            burned,
        )?;
    }

    // Effect 3: `amount_out` USDC vault -> user.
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
        amount_out,
    )?;

    // Effect 4: protocol fee vault -> fee_vault (market PDA signs; skipped when 0).
    if q.protocol_fee > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                token_program,
                Transfer {
                    from: a.vault.to_account_info(),
                    to: a.fee_vault.to_account_info(),
                    authority: a.market.to_account_info(),
                },
                signer_seeds,
            ),
            q.protocol_fee,
        )?;
    }

    // Effect 5.
    let market = &mut ctx.accounts.market;
    market.y = y_new;
    market.n = n_new;
    Ok(())
}
