//! `create_market` (SPEC §1, §7.1): admin creates a market and its seven accounts.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::{
    CONFIG_SEED, LP_MINT_SEED, MARKET_SEED, MAX_OPENING_P_BPS, MAX_RESORT_LEN, MIN_OPENING_P_BPS,
    NO_MINT_SEED, POOL_NO_SEED, POOL_YES_SEED, USDC_DECIMALS, VAULT_SEED, YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::state::{Config, Market, MarketStatus, Metric};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CreateMarketArgs {
    pub market_id: u64,
    pub resort: String,
    pub threshold_mm: u32,
    pub window_start: i64,
    pub window_end: i64,
    pub source_id: u16,
    pub rules_hash: [u8; 32],
    pub metric: Metric,
    pub opening_p_bps: u16,
    pub low_confidence: bool,
}

#[derive(Accounts)]
#[instruction(args: CreateMarketArgs)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    // Checks 1 and 2.
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
        constraint = !config.paused @ PowError::Paused,
    )]
    pub config: Box<Account<'info, Config>>,

    #[account(
        init,
        payer = admin,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, &args.market_id.to_le_bytes()],
        bump,
    )]
    pub market: Box<Account<'info, Market>>,

    #[account(
        init,
        payer = admin,
        seeds = [YES_MINT_SEED, market.key().as_ref()],
        bump,
        mint::decimals = USDC_DECIMALS,
        mint::authority = market,
        mint::token_program = token_program,
    )]
    pub yes_mint: Box<Account<'info, Mint>>,

    #[account(
        init,
        payer = admin,
        seeds = [NO_MINT_SEED, market.key().as_ref()],
        bump,
        mint::decimals = USDC_DECIMALS,
        mint::authority = market,
        mint::token_program = token_program,
    )]
    pub no_mint: Box<Account<'info, Mint>>,

    #[account(
        init,
        payer = admin,
        seeds = [LP_MINT_SEED, market.key().as_ref()],
        bump,
        mint::decimals = USDC_DECIMALS,
        mint::authority = market,
        mint::token_program = token_program,
    )]
    pub lp_mint: Box<Account<'info, Mint>>,

    #[account(
        init,
        payer = admin,
        seeds = [VAULT_SEED, market.key().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = market,
        token::token_program = token_program,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        init,
        payer = admin,
        seeds = [POOL_YES_SEED, market.key().as_ref()],
        bump,
        token::mint = yes_mint,
        token::authority = market,
        token::token_program = token_program,
    )]
    pub pool_yes: Box<Account<'info, TokenAccount>>,

    #[account(
        init,
        payer = admin,
        seeds = [POOL_NO_SEED, market.key().as_ref()],
        bump,
        token::mint = no_mint,
        token::authority = market,
        token::token_program = token_program,
    )]
    pub pool_no: Box<Account<'info, TokenAccount>>,

    #[account(
        address = config.usdc_mint,
        mint::token_program = token_program,
    )]
    pub usdc_mint: Box<Account<'info, Mint>>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn process_create_market(ctx: Context<CreateMarket>, args: CreateMarketArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &mut ctx.accounts.config;

    // Check 3.
    require!(
        args.market_id == config.next_market_id,
        PowError::InvalidMarketId
    );
    // Check 4 (length in UTF-8 bytes).
    require!(
        !args.resort.is_empty() && args.resort.len() <= MAX_RESORT_LEN,
        PowError::InvalidResort
    );
    // Check 5.
    require!(args.threshold_mm > 0, PowError::InvalidSnowThreshold);
    // Check 6.
    require!(
        args.window_start < args.window_end && args.window_end > now,
        PowError::InvalidWindow
    );
    // Check 7 (v0.5): rules_hash is not all zeros. Any source_id is accepted.
    require!(args.rules_hash != [0u8; 32], PowError::InvalidSources);
    // Check 8.
    require!(
        (MIN_OPENING_P_BPS..=MAX_OPENING_P_BPS).contains(&args.opening_p_bps),
        PowError::InvalidOpeningPrice
    );

    config.next_market_id = config
        .next_market_id
        .checked_add(1)
        .ok_or(PowError::MathError)?;
    // Copied from Config and never changed afterwards (SPEC §3, §7.1).
    let fee_bps = config.fee_bps;
    let protocol_fee_share_bps = config.protocol_fee_share_bps;
    let dispute_window = config.dispute_window;
    let dispute_bond = config.dispute_bond;

    let bumps = &ctx.bumps;
    ctx.accounts.market.set_inner(Market {
        market_id: args.market_id,
        resort: args.resort,
        threshold_mm: args.threshold_mm,
        window_start: args.window_start,
        window_end: args.window_end,
        source_id: args.source_id,
        rules_hash: args.rules_hash,
        metric: args.metric,
        opening_p_bps: args.opening_p_bps,
        low_confidence: args.low_confidence,
        fee_bps,
        protocol_fee_share_bps,
        dispute_window,
        dispute_bond,
        status: MarketStatus::Created,
        y: 0,
        n: 0,
        total_shares: 0,
        outcome: None,
        report_outcome: None,
        report_value_mm: 0,
        report_observed_until: 0,
        report_raw_data_hash: [0u8; 32],
        last_report_nonce: 0,
        proposed_at: 0,
        dispute_deadline: 0,
        disputer: Pubkey::default(),
        disputed_at: 0,
        bump: bumps.market,
        yes_mint_bump: bumps.yes_mint,
        no_mint_bump: bumps.no_mint,
        lp_mint_bump: bumps.lp_mint,
        vault_bump: bumps.vault,
        pool_yes_bump: bumps.pool_yes,
        pool_no_bump: bumps.pool_no,
        bond_escrow_bump: 0,
    });
    Ok(())
}
