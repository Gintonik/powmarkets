//! Constants of SPEC §7.1, §7.4 (v0.5), §7.5 (v0.6) and §7.6 (v0.10), and the PDA seeds of SPEC §7.

use anchor_lang::prelude::*;

use crate::math::BPS;

/// Decimals of the collateral mint and of every YES, NO and LP mint (SPEC §7.1).
pub const USDC_DECIMALS: u8 = 6;
/// Fee cap (SPEC §3): 10%.
pub const MAX_FEE_BPS: u16 = 1_000;
/// Fee floor (SPEC §3, v0.5): 0.5%.
pub const MIN_FEE_BPS: u16 = 50;
/// Cap on the protocol part of the fee (SPEC §3, v0.5): LPs always get at least half.
pub const MAX_PROTOCOL_FEE_SHARE_BPS: u16 = 5_000;
/// Maximum number of oracle signers in `Config` (SPEC §5.1, §7.1).
pub const MAX_ORACLE_SIGNERS: usize = 5;
/// Maximum dispute window in seconds: 7 days (SPEC §7.1).
pub const MAX_DISPUTE_WINDOW: i64 = 604_800;
/// Maximum resort name length in bytes (UTF-8) (SPEC §7.1).
pub const MAX_RESORT_LEN: usize = 32;
/// Opening probability bounds in bps (SPEC §1, §3.3, §7.1).
pub const MIN_OPENING_P_BPS: u16 = 3_000;
pub const MAX_OPENING_P_BPS: u16 = 7_000;

/// Oracle report length in bytes (SPEC §5.1, §7.4).
pub const REPORT_LEN: usize = 175;
/// Oracle report domain tag (SPEC §5.1, §7.4).
pub const REPORT_DOMAIN_TAG: &[u8; 16] = b"POW_MARKETS_RPT1";
/// No-data VOID timeout after `window_end`, in seconds: 72 h (SPEC §5.4, §7.4).
pub const NO_DATA_TIMEOUT: i64 = 259_200;
/// Ruling timeout after `disputed_at`, in seconds: 7 days (SPEC §5.3, §7.5, v0.6).
pub const RULING_TIMEOUT: i64 = 604_800;

/// Metaplex Token Metadata program (SPEC §7.6, v0.10).
pub const TOKEN_METADATA_PROGRAM_ID: Pubkey =
    pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// Token label limits in bytes (UTF-8; Metaplex limits) (SPEC §7.6).
pub const MAX_TOKEN_NAME_LEN: usize = 32;
pub const MAX_TOKEN_SYMBOL_LEN: usize = 10;
pub const MAX_TOKEN_URI_LEN: usize = 200;
/// Every token label `uri` must start with this (SPEC §7.6).
pub const TOKEN_URI_PREFIX: &[u8] = b"https://pow.markets/brand/tokens/";

// Compile-time sanity: the config caps stay within the pure-math domain (SPEC §3.0).
const _: () = assert!((MAX_FEE_BPS as u64) < BPS);
const _: () = assert!((MAX_OPENING_P_BPS as u64) < BPS);
const _: () = assert!(MIN_FEE_BPS <= MAX_FEE_BPS);
const _: () = assert!((MAX_PROTOCOL_FEE_SHARE_BPS as u64) <= BPS);

/// PDA seeds (SPEC §7).
pub const CONFIG_SEED: &[u8] = b"config";
pub const FEE_VAULT_SEED: &[u8] = b"fees";
pub const MARKET_SEED: &[u8] = b"market";
pub const YES_MINT_SEED: &[u8] = b"yes";
pub const NO_MINT_SEED: &[u8] = b"no";
pub const LP_MINT_SEED: &[u8] = b"lp";
pub const VAULT_SEED: &[u8] = b"vault";
pub const POOL_YES_SEED: &[u8] = b"pool_yes";
pub const POOL_NO_SEED: &[u8] = b"pool_no";
pub const LP_LOCKED_SEED: &[u8] = b"lp_locked";
pub const BOND_ESCROW_SEED: &[u8] = b"bond";
/// Metaplex metadata PDA seed, derived under `TOKEN_METADATA_PROGRAM_ID` (SPEC §7.6).
pub const METADATA_SEED: &[u8] = b"metadata";
