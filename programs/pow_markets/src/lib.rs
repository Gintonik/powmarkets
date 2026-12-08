//! pow.markets: binary snowfall markets, outcome tokens + constant-product AMM.
//! Behaviour is defined by SPEC.md; this file only wires instructions together.

use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

pub use instructions::*;
pub use state::{Outcome, Side};

declare_id!("2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb");

#[program]
pub mod pow_markets {
    use super::*;

    /// SPEC §7.1: one-time setup by the program's upgrade authority, who becomes the admin.
    pub fn init_config(ctx: Context<InitConfig>, args: InitConfigArgs) -> Result<()> {
        instructions::init_config::process_init_config(ctx, args)
    }

    /// SPEC §4, §7.1: admin sets or clears the global pause flag.
    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        instructions::set_paused::process_set_paused(ctx, paused)
    }

    /// SPEC §1, §7.1: admin creates a market with its mints, vault and pool accounts.
    pub fn create_market(ctx: Context<CreateMarket>, args: CreateMarketArgs) -> Result<()> {
        instructions::create_market::process_create_market(ctx, args)
    }

    /// SPEC §2, §7.1: `amount` USDC in, `amount` YES + `amount` NO out.
    pub fn mint_set(ctx: Context<MintSet>, amount: u64) -> Result<()> {
        instructions::mint_set::process_mint_set(ctx, amount)
    }

    /// SPEC §2, §7.1: burn `amount` YES + `amount` NO, `amount` USDC out.
    pub fn merge_set(ctx: Context<MergeSet>, amount: u64) -> Result<()> {
        instructions::merge_set::process_merge_set(ctx, amount)
    }

    /// SPEC §3.3, §7.3: admin opens the pool of a `Created` market at `Market.opening_p_bps`.
    pub fn seed_liquidity(ctx: Context<SeedLiquidity>, amount: u64) -> Result<()> {
        instructions::seed_liquidity::process_seed_liquidity(ctx, amount)
    }

    /// SPEC §3.3, §7.3: `amount` USDC in as sets, at least `min_shares` LP shares out, at most
    /// `max_yes_in` YES and `max_no_in` NO into the pool.
    pub fn add_liquidity(
        ctx: Context<AddLiquidity>,
        amount: u64,
        min_shares: u64,
        max_yes_in: u64,
        max_no_in: u64,
    ) -> Result<()> {
        instructions::add_liquidity::process_add_liquidity(
            ctx, amount, min_shares, max_yes_in, max_no_in,
        )
    }

    /// SPEC §3.3, §7.3: burn `shares` LP for YES and NO out of the pool. Not blocked by pause.
    pub fn remove_liquidity(
        ctx: Context<RemoveLiquidity>,
        shares: u64,
        min_yes_out: u64,
        min_no_out: u64,
    ) -> Result<()> {
        instructions::remove_liquidity::process_remove_liquidity(
            ctx,
            shares,
            min_yes_out,
            min_no_out,
        )
    }

    /// SPEC §3.4, §7.3: spend exactly `amount_in` USDC for at least `min_out` side tokens.
    pub fn buy(ctx: Context<Buy>, side: Side, amount_in: u64, min_out: u64) -> Result<()> {
        instructions::buy::process_buy(ctx, side, amount_in, min_out)
    }

    /// SPEC §3.4, §7.3: receive exactly `amount_out` USDC for at most `max_in` side tokens.
    pub fn sell(ctx: Context<Sell>, side: Side, amount_out: u64, max_in: u64) -> Result<()> {
        instructions::sell::process_sell(ctx, side, amount_out, max_in)
    }

    /// SPEC §5.1, §5.2, §7.4: anyone proposes a result from an m-of-n signed oracle report.
    pub fn propose_resolution(
        ctx: Context<ProposeResolution>,
        report: [u8; constants::REPORT_LEN],
    ) -> Result<()> {
        instructions::propose_resolution::process_propose_resolution(ctx, report)
    }

    /// SPEC §5.3, §7.4: anyone disputes a proposal within the window by posting the bond.
    pub fn dispute(ctx: Context<Dispute>) -> Result<()> {
        instructions::dispute::process_dispute(ctx)
    }

    /// SPEC §5.3, §7.4: the admin rules YES, NO or VOID on a disputed market.
    pub fn admin_resolve(ctx: Context<AdminResolve>, outcome: Outcome) -> Result<()> {
        instructions::admin_resolve::process_admin_resolve(ctx, outcome)
    }

    /// SPEC §5.3, §7.4: anyone finalises an undisputed proposal after the dispute window.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        instructions::finalize::process_finalize(ctx)
    }

    /// SPEC §5.4, §7.4: anyone voids a market with no proposal 72 h after `window_end`.
    pub fn void_market(ctx: Context<VoidMarket>) -> Result<()> {
        instructions::void_market::process_void_market(ctx)
    }

    /// SPEC §2, §7.4: burn YES / NO of a finalised market for the payout.
    pub fn redeem(ctx: Context<Redeem>, yes_amount: u64, no_amount: u64) -> Result<()> {
        instructions::redeem::process_redeem(ctx, yes_amount, no_amount)
    }

    /// SPEC §7.4: the admin withdraws `amount` USDC from the protocol treasury.
    pub fn withdraw_treasury(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
        instructions::withdraw_treasury::process_withdraw_treasury(ctx, amount)
    }

    /// SPEC §5.3, §7.5 (v0.13): anyone settles a disputed market the admin did not rule on within
    /// `RULING_TIMEOUT`: the proposed result stands and the bond goes to the treasury. The name is
    /// historical (v0.6 voided the market). Not blocked by pause.
    pub fn void_stale_dispute(ctx: Context<VoidStaleDispute>) -> Result<()> {
        instructions::void_stale_dispute::process_void_stale_dispute(ctx)
    }

    /// SPEC §7.6 (v0.10): the admin writes or rewrites the Metaplex label (name, symbol, uri) of
    /// one of a market's YES / NO / LP mints. Not blocked by pause; any market status.
    pub fn set_market_token_metadata(
        ctx: Context<SetMarketTokenMetadata>,
        args: SetTokenMetadataArgs,
    ) -> Result<()> {
        instructions::set_market_token_metadata::process_set_market_token_metadata(ctx, args)
    }

    /// SPEC §7.7 (v0.12): the admin sets `Config.dispute_window` (1 s to 7 days) for markets
    /// created afterwards; emits `DisputeWindowSet`. Not blocked by pause.
    pub fn set_dispute_window(ctx: Context<SetDisputeWindow>, seconds: i64) -> Result<()> {
        instructions::set_dispute_window::process_set_dispute_window(ctx, seconds)
    }

    /// SPEC §7.8 (v0.13): the admin sets `Config.dispute_bond` (USDC base units, > 0) for markets
    /// created afterwards; emits `DisputeBondSet`. Not blocked by pause.
    pub fn set_dispute_bond(ctx: Context<SetDisputeBond>, amount: u64) -> Result<()> {
        instructions::set_dispute_bond::process_set_dispute_bond(ctx, amount)
    }

    // Instructions are added one step at a time through the SPEC → tests → implementation gates
    // (docs/how-its-built.md). Done: init_config, set_paused, create_market, mint_set, merge_set (SPEC §7.1);
    // seed_liquidity, add_liquidity, remove_liquidity, buy, sell (SPEC §7.3); propose_resolution,
    // dispute, admin_resolve, finalize, void_market, redeem, withdraw_treasury (SPEC §7.4);
    // void_stale_dispute (SPEC §7.5); set_market_token_metadata (SPEC §7.6);
    // set_dispute_window (SPEC §7.7); set_dispute_bond (SPEC §7.8).
    // Planned (SPEC §7.2, not yet specified): fee / admin / oracle-signer updates, rent recovery.
}
