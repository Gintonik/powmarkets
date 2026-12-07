//! `init_config` (SPEC §7.1): one-time setup by the program's upgrade authority.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::{
    CONFIG_SEED, FEE_VAULT_SEED, MAX_DISPUTE_WINDOW, MAX_FEE_BPS, MAX_ORACLE_SIGNERS,
    MAX_PROTOCOL_FEE_SHARE_BPS, MIN_FEE_BPS, USDC_DECIMALS,
};
use crate::errors::PowError;
use crate::program::PowMarkets;
use crate::state::Config;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitConfigArgs {
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub oracle_signers: Vec<Pubkey>,
    pub threshold: u8,
    pub dispute_window: i64,
    pub dispute_bond: u64,
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    // Check 9: `init` fails if the Config already exists.
    #[account(
        init,
        payer = admin,
        space = 8 + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump,
    )]
    pub config: Box<Account<'info, Config>>,

    #[account(
        init,
        payer = admin,
        seeds = [FEE_VAULT_SEED],
        bump,
        token::mint = usdc_mint,
        token::authority = config,
        token::token_program = token_program,
    )]
    pub fee_vault: Box<Account<'info, TokenAccount>>,

    // Check 2: classic SPL Token mint (owner checked by `Account<Mint>`), 6 decimals and no
    // freeze authority (`freeze_authority` is a `COption<Pubkey>`). A custom constraint is used
    // instead of `mint::freeze_authority = None` so the error is `InvalidMint`.
    #[account(
        mint::token_program = token_program,
        constraint = usdc_mint.decimals == USDC_DECIMALS @ PowError::InvalidMint,
        constraint = usdc_mint.freeze_authority.is_none() @ PowError::InvalidMint,
    )]
    pub usdc_mint: Box<Account<'info, Mint>>,

    // Check 1: `program_data` is this program's ProgramData account ...
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, PowMarkets>,

    // ... and its upgrade authority is the signer.
    #[account(
        constraint = program_data.upgrade_authority_address == Some(admin.key())
            @ PowError::Unauthorized,
    )]
    pub program_data: Box<Account<'info, ProgramData>>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn process_init_config(ctx: Context<InitConfig>, args: InitConfigArgs) -> Result<()> {
    // Check 3 (v0.5): MIN_FEE_BPS <= fee_bps <= MAX_FEE_BPS.
    require!(args.fee_bps >= MIN_FEE_BPS, PowError::FeeTooLow);
    require!(args.fee_bps <= MAX_FEE_BPS, PowError::FeeTooHigh);
    // Check 4 (v0.5).
    require!(
        args.protocol_fee_share_bps <= MAX_PROTOCOL_FEE_SHARE_BPS,
        PowError::ProtocolShareTooHigh
    );

    // Check 5: 1..=5 signers, all distinct, none the default key.
    let signers = &args.oracle_signers;
    require!(
        !signers.is_empty() && signers.len() <= MAX_ORACLE_SIGNERS,
        PowError::InvalidOracleSigners
    );
    for (i, s) in signers.iter().enumerate() {
        require!(*s != Pubkey::default(), PowError::InvalidOracleSigners);
        require!(!signers[..i].contains(s), PowError::InvalidOracleSigners);
    }
    // Infallible: `1 <= len <= MAX_ORACLE_SIGNERS (5)` was checked above, so `len` fits in a u8.
    let count = signers.len() as u8;

    // Check 6.
    require!(
        args.threshold >= 1 && args.threshold <= count,
        PowError::InvalidThreshold
    );
    // Check 7.
    require!(
        args.dispute_window > 0 && args.dispute_window <= MAX_DISPUTE_WINDOW,
        PowError::InvalidDisputeWindow
    );
    // Check 8.
    require!(args.dispute_bond > 0, PowError::InvalidDisputeBond);

    let mut oracle_signers = [Pubkey::default(); MAX_ORACLE_SIGNERS];
    oracle_signers[..signers.len()].copy_from_slice(signers);

    ctx.accounts.config.set_inner(Config {
        admin: ctx.accounts.admin.key(),
        usdc_mint: ctx.accounts.usdc_mint.key(),
        fee_bps: args.fee_bps,
        protocol_fee_share_bps: args.protocol_fee_share_bps,
        oracle_signers,
        oracle_signer_count: count,
        threshold: args.threshold,
        dispute_window: args.dispute_window,
        dispute_bond: args.dispute_bond,
        paused: false,
        next_market_id: 0,
        bump: ctx.bumps.config,
        fee_vault_bump: ctx.bumps.fee_vault,
    });
    Ok(())
}
