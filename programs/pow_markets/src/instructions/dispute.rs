//! `dispute` (SPEC §5.3, §7.4): any wallet posts `Market.dispute_bond` USDC into the per-market
//! bond escrow while `now < dispute_deadline`. Not blocked by pause.
//!
//! The escrow (`["bond", market]`, owner = market PDA) is created in the handler, after checks 1
//! and 2, instead of with Anchor's `init`: Anchor runs every `init` before the constraints of the
//! other accounts, so with `init` a second dispute would fail on "account already in use" instead
//! of the `InvalidState` that SPEC §7.4 check 1 names. The creation mirrors Anchor's own `init`
//! (including an address that was pre-funded with lamports).

use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Allocate, Assign, CreateAccount};
use anchor_spl::token::{self, InitializeAccount3, Mint, Token, TokenAccount, Transfer};

use crate::constants::{BOND_ESCROW_SEED, CONFIG_SEED, MARKET_SEED};
use crate::errors::PowError;
use crate::state::{Config, Market, MarketStatus};

#[derive(Accounts)]
pub struct Dispute<'info> {
    #[account(mut)]
    pub disputer: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    // Check 1.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Proposed @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    /// CHECK: the PDA `["bond", market]` (canonical bump, checked by `seeds`). It does not exist
    /// yet: the handler creates it as a classic SPL token account (mint = `usdc_mint`, owner =
    /// market PDA) after checks 1 and 2. Creation fails if the address already holds an account.
    #[account(
        mut,
        seeds = [BOND_ESCROW_SEED, market.key().as_ref()],
        bump,
    )]
    pub bond_escrow: UncheckedAccount<'info>,

    #[account(
        address = config.usdc_mint,
        mint::token_program = token_program,
    )]
    pub usdc_mint: Box<Account<'info, Mint>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
        token::authority = disputer,
    )]
    pub disputer_usdc: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn process_dispute(ctx: Context<Dispute>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = &ctx.accounts;
    // Check 2.
    require!(
        now < a.market.dispute_deadline,
        PowError::DisputeWindowClosed
    );

    // Create the bond escrow (the disputer pays rent).
    let market_key = a.market.key();
    let escrow_bump = ctx.bumps.bond_escrow;
    let escrow_bump_bytes = [escrow_bump];
    let escrow_seeds: &[&[u8]] = &[BOND_ESCROW_SEED, market_key.as_ref(), &escrow_bump_bytes];
    let escrow_signer = &[escrow_seeds];
    let token_program = a.token_program.key();
    let system_program_id = a.system_program.key();
    let space = TokenAccount::LEN;
    let space_u64 = u64::try_from(space).map_err(|_| PowError::MathError)?;
    let rent_lamports = Rent::get()?.minimum_balance(space);
    let escrow_info = a.bond_escrow.to_account_info();
    let current_lamports = escrow_info.lamports();

    if current_lamports == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                system_program_id,
                CreateAccount {
                    from: a.disputer.to_account_info(),
                    to: escrow_info.clone(),
                },
                escrow_signer,
            ),
            rent_lamports,
            space_u64,
            &token_program,
        )?;
    } else {
        // Pre-funded address: top up to rent exemption, then allocate and assign (as Anchor does).
        let shortfall = rent_lamports.saturating_sub(current_lamports);
        if shortfall > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program_id,
                    system_program::Transfer {
                        from: a.disputer.to_account_info(),
                        to: escrow_info.clone(),
                    },
                ),
                shortfall,
            )?;
        }
        system_program::allocate(
            CpiContext::new_with_signer(
                system_program_id,
                Allocate {
                    account_to_allocate: escrow_info.clone(),
                },
                escrow_signer,
            ),
            space_u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                system_program_id,
                Assign {
                    account_to_assign: escrow_info.clone(),
                },
                escrow_signer,
            ),
            &token_program,
        )?;
    }
    token::initialize_account3(CpiContext::new(
        token_program,
        InitializeAccount3 {
            account: escrow_info.clone(),
            mint: a.usdc_mint.to_account_info(),
            authority: a.market.to_account_info(),
        },
    ))?;

    // Effect: the bond disputer_usdc -> bond_escrow (disputer signs). Insufficient balance fails
    // in SPL Token (check 3).
    token::transfer(
        CpiContext::new(
            token_program,
            Transfer {
                from: a.disputer_usdc.to_account_info(),
                to: escrow_info,
                authority: a.disputer.to_account_info(),
            },
        ),
        a.market.dispute_bond,
    )?;

    let disputer = a.disputer.key();
    let market = &mut ctx.accounts.market;
    market.status = MarketStatus::Disputed;
    market.disputer = disputer;
    market.disputed_at = now;
    market.bond_escrow_bump = escrow_bump;
    Ok(())
}
