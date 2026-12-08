//! SPEC v0.3 §7.1, v0.4 §7.3 and v0.5 §7.4 integration tests: `init_config`, `set_paused`,
//! `create_market`, `mint_set`, `merge_set`, `seed_liquidity`, `add_liquidity`, `remove_liquidity`,
//! `buy`, `sell`, `propose_resolution`, `dispute`, `admin_resolve`, `finalize`, `void_market`,
//! `redeem`, `withdraw_treasury`, and v0.6 §7.5 `void_stale_dispute` (plus the `admin_resolve`
//! ruling timeout), and v0.10 §7.6 `set_market_token_metadata` (token labels; loads the Metaplex
//! fixture `tests/fixtures/mpl_token_metadata.so`), and v0.12 §7.7 `set_dispute_window` (with the
//! `DisputeWindowSet` event and §8 invariant 16), and v0.13: §7.5 `void_stale_dispute` settles at the
//! proposed result and forfeits the bond to the treasury, §7.8 `set_dispute_bond` (with the
//! `DisputeBondSet` event; markets keep the bond they copied at creation).
//! One test binary (one link of litesvm). Requires `anchor build` first (loads
//! `target/deploy/pow_markets.so`). See `common.rs` for the account-order and layout assumptions.

// `litesvm::types::TransactionResult` is litesvm's own type (large `Err` variant with logs); the
// helpers return it unchanged so tests can inspect the logs.
#![allow(clippy::result_large_err)]

mod add_liquidity;
mod admin_resolve;
mod amm_attacks;
mod amm_sequences;
mod buy;
mod common;
mod create_market;
mod dispute;
mod fee_split;
mod finalize;
mod harness;
mod init_config;
mod merge_set;
mod mint_set;
mod propose;
mod redeem;
mod remove_liquidity;
mod resolution_sequences;
mod seed_liquidity;
mod sell;
mod sequences;
mod set_dispute_bond;
mod set_dispute_window;
mod set_paused;
mod token_metadata;
mod void_stale_dispute;
mod withdraw_treasury;
