//! Shared helpers for the SPEC v0.3 §7.1, v0.4 §7.3 and v0.5 §7.4 integration tests (LiteSVM,
//! in-process). Updated to the v0.5 interface (§7.1 layouts / args, §7.3 buy / sell with `fee_vault`).
//!
//! These tests are written from SPEC.md only. They do not use the program's Rust types:
//! instructions are built by hand and accounts are decoded through local mirrors. Expected AMM
//! numbers come from the pure, separately tested `pow_markets::math` library (SPEC §3.0), which the
//! spec defines as the one source of the quotes (§7.3 "Pure math is called exactly as defined").
//!
//! ASSUMPTIONS (program-dev must follow them; they come straight from SPEC §7.1 and §7.3):
//!
//! * Instruction data = Anchor discriminator `sha256("global:<ix_name>")[..8]` followed by the
//!   borsh encoding of the arguments exactly as written in the spec:
//!   - `init_config(args: InitConfigArgs)` (v0.5)
//!     `InitConfigArgs { fee_bps: u16, protocol_fee_share_bps: u16, oracle_signers: Vec<Pubkey>, threshold: u8,
//!      dispute_window: i64, dispute_bond: u64 }`
//!   - `set_paused(paused: bool)`
//!   - `create_market(args: CreateMarketArgs)` (v0.5)
//!     `CreateMarketArgs { market_id: u64, resort: String, threshold_mm: u32, window_start: i64, window_end: i64,
//!      source_id: u16, rules_hash: [u8; 32], metric: Metric, opening_p_bps: u16, low_confidence: bool }`
//!     with `enum Metric { HnSum }` (borsh: one byte, `HnSum = 0`).
//!   - `mint_set(amount: u64)`, `merge_set(amount: u64)`
//!   - v0.4 (§7.3), arguments as separate borsh values in signature order (no wrapper struct):
//!     `seed_liquidity(amount: u64)`,
//!     `add_liquidity(amount: u64, min_shares: u64, max_yes_in: u64, max_no_in: u64)` (v0.4 audit H-1),
//!     `remove_liquidity(shares: u64, min_yes_out: u64, min_no_out: u64)`,
//!     `buy(side: Side, amount_in: u64, min_out: u64)`, `sell(side: Side, amount_out: u64, max_in: u64)`,
//!     with `enum Side { Yes, No }` (borsh: one byte, `Yes = 0`, `No = 1`; any other byte must fail).
//!   - v0.5 (§7.4): `propose_resolution(report: [u8; 175])` (raw 175 bytes, no length prefix),
//!     `dispute()`, `admin_resolve(outcome: Outcome)`, `finalize()`, `void_market()`,
//!     `redeem(yes_amount: u64, no_amount: u64)`, `withdraw_treasury(amount: u64)`.
//! * Account order = the order of the spec's "Accounts:" line for each instruction:
//!   - init_config:   admin, config, fee_vault, usdc_mint, program, program_data, token_program, system_program
//!   - set_paused:    admin, config
//!   - create_market: admin, config, market, yes_mint, no_mint, lp_mint, vault, pool_yes, pool_no, usdc_mint,
//!     token_program, system_program
//!   - mint_set:      user, config, market, yes_mint, no_mint, vault, user_usdc, user_yes, user_no, token_program
//!   - merge_set:     user, market, yes_mint, no_mint, vault, user_yes, user_no, user_usdc, token_program
//!   - seed_liquidity:   admin, config, market, yes_mint, no_mint, lp_mint, vault, pool_yes, pool_no, lp_locked,
//!     admin_usdc, admin_yes, admin_no, admin_lp, token_program, system_program
//!   - add_liquidity:    user, config, market, yes_mint, no_mint, lp_mint, vault, pool_yes, pool_no, user_usdc,
//!     user_yes, user_no, user_lp, token_program
//!   - remove_liquidity: user, market, yes_mint, no_mint, lp_mint, pool_yes, pool_no, user_lp, user_yes, user_no,
//!     token_program
//!   - buy:              user, config, market, yes_mint, no_mint, vault, pool_yes, pool_no, fee_vault (v0.5),
//!     user_usdc, user_outcome, token_program
//!   - sell:             user, config, market, yes_mint, no_mint, vault, pool_yes, pool_no, fee_vault (v0.5),
//!     user_usdc, user_outcome, token_program
//!   - propose_resolution: proposer, config, market, instructions_sysvar
//!   - dispute:          disputer, config, market, bond_escrow, usdc_mint, disputer_usdc, token_program,
//!     system_program
//!   - admin_resolve:    admin, config, market, bond_escrow, fee_vault, disputer_usdc, token_program
//!   - finalize:         market
//!   - void_market:      caller, market
//!   - redeem:           user, market, yes_mint, no_mint, vault, user_yes, user_no, user_usdc, token_program
//!   - withdraw_treasury: admin, config, fee_vault, destination, token_program
//!   - void_stale_dispute (v0.13 §7.5, no arguments): caller, config, market, bond_escrow, fee_vault,
//!     token_program (v0.6 passed `disputer_usdc` where `fee_vault` now is: the bond is forfeited)
//!   - set_dispute_window (v0.12 §7.7, `seconds: i64`): admin (signer, read-only), config
//!   - set_dispute_bond (v0.13 §7.8, `amount: u64`): admin (signer, read-only), config
//! * No other accounts (no rent sysvar, no associated-token program). Every non-program account is passed
//!   writable (passing an account writable when the program only reads it is always accepted); `program`,
//!   `program_data`, `token_program`, `system_program` and the instructions sysvar are passed read-only.
//! * PDA seeds (SPEC §7): config `["config"]`, fee vault `["fees"]`, market `["market", id u64 LE]`,
//!   `["yes"|"no"|"lp"|"vault"|"pool_yes"|"pool_no"|"lp_locked"|"bond", market]`.
//! * Account data = 8-byte Anchor account discriminator, then borsh of the §7.1 layout tables, fields in
//!   table order (v0.5 tables). `MarketStatus` variants in §4 order: Created=0, Trading=1,
//!   Proposed=2, Disputed=3, Finalized=4. `Outcome`: Yes=0, No=1, Void=2.
//! * A market counts as "seeded" for the invariant checks once its `lp_locked` account exists.
//! * Clients prepend a ComputeBudget `SetComputeUnitLimit(1_400_000)` instruction to every transaction, so
//!   in `Env::send` the first instruction of `ixs` is at transaction index 1.
//! * Oracle signers: `oracle_keypair(i)` are deterministic test keys; `default_init_args()` configures
//!   the first three (2-of-3). Reports are signed with real ed25519 precompile instructions.

#![allow(dead_code)]

use borsh::{BorshDeserialize, BorshSerialize};
use litesvm::types::TransactionResult;
use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::{address, Address};
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

// ---------------------------------------------------------------------------------------------
// Program ids and constants
// ---------------------------------------------------------------------------------------------

pub const PROGRAM_ID: Address = address!("2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb");
pub const TOKEN_PROGRAM_ID: Address = address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM_ID: Address = address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const SYSTEM_PROGRAM_ID: Address = address!("11111111111111111111111111111111");
pub const BPF_UPGRADEABLE_LOADER_ID: Address =
    address!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const COMPUTE_BUDGET_ID: Address = address!("ComputeBudget111111111111111111111111111111");
pub const ED25519_PROGRAM_ID: Address = address!("Ed25519SigVerify111111111111111111111111111");
pub const INSTRUCTIONS_SYSVAR_ID: Address = address!("Sysvar1nstructions1111111111111111111111111");
pub const CLOCK_SYSVAR_ID: Address = address!("SysvarC1ock11111111111111111111111111111111");

/// SPEC §7.1 constants.
pub const MAX_FEE_BPS: u16 = 1_000;
/// SPEC v0.4 §7.3 constants (`math.rs`).
pub const BPS: u64 = 10_000;
pub const MIN_LIQUIDITY: u64 = 1_000;
pub const MAX_ORACLE_SIGNERS: usize = 5;
pub const MAX_DISPUTE_WINDOW: i64 = 604_800;
pub const MAX_RESORT_LEN: usize = 32;
/// SPEC v0.5 §7.1 / §7.4 constants (`MAX_FALLBACK_SOURCES` is removed in v0.5).
pub const MIN_FEE_BPS: u16 = 50;
pub const MAX_PROTOCOL_FEE_SHARE_BPS: u16 = 5_000;
pub const REPORT_LEN: usize = 175;
pub const REPORT_DOMAIN_TAG: &[u8; 16] = b"POW_MARKETS_RPT1";
pub const NO_DATA_TIMEOUT: i64 = 259_200;
pub const BOND_ESCROW_SEED: &[u8] = b"bond";
/// SPEC v0.6 §7.5: the admin must rule by `disputed_at + RULING_TIMEOUT` (7 days, inclusive).
pub const RULING_TIMEOUT: i64 = 604_800;
/// Devnet values used by `default_init_args` (§5.3): 12 h window, 50 USDC bond (v0.13; 5 USDC before).
pub const DISPUTE_WINDOW: i64 = 43_200;
pub const DISPUTE_BOND: u64 = 50_000_000;
/// The devnet bond before v0.13 (markets created under it keep it, §7.8).
pub const OLD_DISPUTE_BOND: u64 = 5_000_000;
/// Deploy value of `protocol_fee_share_bps` (§7.1).
pub const DEFAULT_PROTOCOL_SHARE_BPS: u16 = 2_500;
pub const MIN_OPENING_P_BPS: u16 = 3_000;
pub const MAX_OPENING_P_BPS: u16 = 7_000;
pub const USDC_DECIMALS: u8 = 6;

/// Test clock (`Clock::unix_timestamp`) at the start of every test.
pub const NOW: i64 = 1_800_000_000;
pub const DAY: i64 = 86_400;
pub const USDC: u64 = 1_000_000;

const MINT_LEN: usize = 82;
const TOKEN_ACCOUNT_LEN: usize = 165;
const PROGRAMDATA_METADATA_LEN: usize = 45;

// ---------------------------------------------------------------------------------------------
// Local mirrors of the spec's argument structs and account layouts
// ---------------------------------------------------------------------------------------------

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Metric {
    HnSum,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarketStatus {
    Created,
    Trading,
    Proposed,
    Disputed,
    Finalized,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Yes,
    No,
    Void,
}

#[derive(BorshSerialize, Clone, Debug)]
pub struct InitConfigArgs {
    pub fee_bps: u16,
    /// v0.5 (§7.1).
    pub protocol_fee_share_bps: u16,
    pub oracle_signers: Vec<[u8; 32]>,
    pub threshold: u8,
    pub dispute_window: i64,
    pub dispute_bond: u64,
}

#[derive(BorshSerialize, Clone, Debug)]
pub struct CreateMarketArgs {
    pub market_id: u64,
    pub resort: String,
    pub threshold_mm: u32,
    pub window_start: i64,
    pub window_end: i64,
    /// v0.5: the one named resolution source (replaces `primary_source` / `fallback_sources`).
    pub source_id: u16,
    /// v0.5: SHA-256 of the market's rules text (§6.2); must not be all zeros.
    pub rules_hash: [u8; 32],
    pub metric: Metric,
    pub opening_p_bps: u16,
    pub low_confidence: bool,
}

/// Mirror of the `Config` layout table (SPEC §7.1), field order as in the table.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct ConfigState {
    pub admin: [u8; 32],
    pub usdc_mint: [u8; 32],
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub oracle_signers: [[u8; 32]; 5],
    pub oracle_signer_count: u8,
    pub threshold: u8,
    pub dispute_window: i64,
    pub dispute_bond: u64,
    pub paused: bool,
    pub next_market_id: u64,
    pub bump: u8,
    pub fee_vault_bump: u8,
}

/// Mirror of the `Market` layout table (SPEC §7.1), field order as in the table.
#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct MarketState {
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
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub dispute_window: i64,
    pub dispute_bond: u64,
    pub status: MarketStatus,
    pub y: u64,
    pub n: u64,
    pub total_shares: u64,
    pub outcome: Option<Outcome>,
    pub report_outcome: Option<Outcome>,
    pub report_value_mm: u32,
    pub report_observed_until: i64,
    pub report_raw_data_hash: [u8; 32],
    pub last_report_nonce: u64,
    pub proposed_at: i64,
    pub dispute_deadline: i64,
    pub disputer: [u8; 32],
    pub disputed_at: i64,
    pub bump: u8,
    pub yes_mint_bump: u8,
    pub no_mint_bump: u8,
    pub lp_mint_bump: u8,
    pub vault_bump: u8,
    pub pool_yes_bump: u8,
    pub pool_no_bump: u8,
    pub bond_escrow_bump: u8,
}

/// The market **parameters** (SPEC v0.5 §7.1 list, §8 invariant 11): fixed at `create_market`, never
/// changed afterwards. Compared byte for byte (borsh encoding).
#[derive(BorshSerialize, Clone, Debug, PartialEq, Eq)]
pub struct MarketParams {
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
    pub fee_bps: u16,
    pub protocol_fee_share_bps: u16,
    pub dispute_window: i64,
    pub dispute_bond: u64,
    pub bumps: [u8; 7],
}

impl MarketParams {
    pub fn of(m: &MarketState) -> Self {
        Self {
            market_id: m.market_id,
            resort: m.resort.clone(),
            threshold_mm: m.threshold_mm,
            window_start: m.window_start,
            window_end: m.window_end,
            source_id: m.source_id,
            rules_hash: m.rules_hash,
            metric: m.metric,
            opening_p_bps: m.opening_p_bps,
            low_confidence: m.low_confidence,
            fee_bps: m.fee_bps,
            protocol_fee_share_bps: m.protocol_fee_share_bps,
            dispute_window: m.dispute_window,
            dispute_bond: m.dispute_bond,
            bumps: [
                m.bump,
                m.yes_mint_bump,
                m.no_mint_bump,
                m.lp_mint_bump,
                m.vault_bump,
                m.pool_yes_bump,
                m.pool_no_bump,
            ],
        }
    }

    pub fn bytes(&self) -> Vec<u8> {
        borsh::to_vec(self).unwrap()
    }
}

// ---------------------------------------------------------------------------------------------
// PDAs
// ---------------------------------------------------------------------------------------------

pub fn pda(seeds: &[&[u8]]) -> (Address, u8) {
    Address::find_program_address(seeds, &PROGRAM_ID)
}

pub fn config_pda() -> (Address, u8) {
    pda(&[b"config"])
}

pub fn fee_vault_pda() -> (Address, u8) {
    pda(&[b"fees"])
}

pub fn market_pda(market_id: u64) -> (Address, u8) {
    pda(&[b"market", &market_id.to_le_bytes()])
}

pub fn programdata_address(program_id: &Address) -> Address {
    Address::find_program_address(&[program_id.as_ref()], &BPF_UPGRADEABLE_LOADER_ID).0
}

/// All PDAs of one market (SPEC §7).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MarketKeys {
    pub id: u64,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub lp_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    /// `["lp_locked", market]` (SPEC v0.4 §7): created by `seed_liquidity`.
    pub lp_locked: Address,
    /// `["bond", market]` (SPEC v0.5 §7): created by `dispute`.
    pub bond_escrow: Address,
}

impl MarketKeys {
    pub fn derive(id: u64) -> Self {
        let market = market_pda(id).0;
        let m = market.as_ref();
        Self {
            id,
            market,
            yes_mint: pda(&[b"yes", m]).0,
            no_mint: pda(&[b"no", m]).0,
            lp_mint: pda(&[b"lp", m]).0,
            vault: pda(&[b"vault", m]).0,
            pool_yes: pda(&[b"pool_yes", m]).0,
            pool_no: pda(&[b"pool_no", m]).0,
            lp_locked: pda(&[b"lp_locked", m]).0,
            bond_escrow: pda(&[BOND_ESCROW_SEED, m]).0,
        }
    }

    /// Canonical bumps in the order of the `Market` layout table.
    pub fn bumps(&self) -> [u8; 7] {
        let m = self.market.as_ref();
        [
            market_pda(self.id).1,
            pda(&[b"yes", m]).1,
            pda(&[b"no", m]).1,
            pda(&[b"lp", m]).1,
            pda(&[b"vault", m]).1,
            pda(&[b"pool_yes", m]).1,
            pda(&[b"pool_no", m]).1,
        ]
    }
}

// ---------------------------------------------------------------------------------------------
// Instruction builders (by hand, from the spec)
// ---------------------------------------------------------------------------------------------

pub fn ix_discriminator(name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("global:{name}").as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&h[..8]);
    d
}

fn anchor_ix(name: &str, args: &impl BorshSerialize, metas: Vec<AccountMeta>) -> Instruction {
    let mut data = ix_discriminator(name).to_vec();
    args.serialize(&mut data).expect("borsh serialize");
    Instruction {
        program_id: PROGRAM_ID,
        accounts: metas,
        data,
    }
}

fn w(key: Address) -> AccountMeta {
    AccountMeta::new(key, false)
}

fn ro(key: Address) -> AccountMeta {
    AccountMeta::new_readonly(key, false)
}

fn signer_w(key: Address, is_signer: bool) -> AccountMeta {
    AccountMeta::new(key, is_signer)
}

#[derive(Clone, Debug)]
pub struct InitConfigAccounts {
    pub admin: Address,
    pub admin_signs: bool,
    pub config: Address,
    pub fee_vault: Address,
    pub usdc_mint: Address,
    pub program: Address,
    pub program_data: Address,
    pub token_program: Address,
    pub system_program: Address,
}

impl InitConfigAccounts {
    pub fn new(admin: Address, usdc_mint: Address) -> Self {
        Self {
            admin,
            admin_signs: true,
            config: config_pda().0,
            fee_vault: fee_vault_pda().0,
            usdc_mint,
            program: PROGRAM_ID,
            program_data: programdata_address(&PROGRAM_ID),
            token_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
    }
}

pub fn init_config_ix(a: &InitConfigAccounts, args: &InitConfigArgs) -> Instruction {
    anchor_ix(
        "init_config",
        args,
        vec![
            signer_w(a.admin, a.admin_signs),
            w(a.config),
            w(a.fee_vault),
            w(a.usdc_mint),
            ro(a.program),
            ro(a.program_data),
            ro(a.token_program),
            ro(a.system_program),
        ],
    )
}

pub fn set_paused_ix(
    admin: Address,
    admin_signs: bool,
    config: Address,
    paused: bool,
) -> Instruction {
    anchor_ix(
        "set_paused",
        &paused,
        vec![signer_w(admin, admin_signs), w(config)],
    )
}

#[derive(Clone, Debug)]
pub struct CreateMarketAccounts {
    pub admin: Address,
    pub admin_signs: bool,
    pub config: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub lp_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    pub usdc_mint: Address,
    pub token_program: Address,
    pub system_program: Address,
}

impl CreateMarketAccounts {
    pub fn new(admin: Address, usdc_mint: Address, keys: &MarketKeys) -> Self {
        Self {
            admin,
            admin_signs: true,
            config: config_pda().0,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            lp_mint: keys.lp_mint,
            vault: keys.vault,
            pool_yes: keys.pool_yes,
            pool_no: keys.pool_no,
            usdc_mint,
            token_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
    }
}

pub fn create_market_ix(a: &CreateMarketAccounts, args: &CreateMarketArgs) -> Instruction {
    anchor_ix(
        "create_market",
        args,
        vec![
            signer_w(a.admin, a.admin_signs),
            w(a.config),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.lp_mint),
            w(a.vault),
            w(a.pool_yes),
            w(a.pool_no),
            w(a.usdc_mint),
            ro(a.token_program),
            ro(a.system_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct MintSetAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub config: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub user_usdc: Address,
    pub user_yes: Address,
    pub user_no: Address,
    pub token_program: Address,
}

impl MintSetAccounts {
    pub fn new(
        user: Address,
        keys: &MarketKeys,
        user_usdc: Address,
        user_yes: Address,
        user_no: Address,
    ) -> Self {
        Self {
            user,
            user_signs: true,
            config: config_pda().0,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            vault: keys.vault,
            user_usdc,
            user_yes,
            user_no,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn mint_set_ix(a: &MintSetAccounts, amount: u64) -> Instruction {
    anchor_ix(
        "mint_set",
        &amount,
        vec![
            signer_w(a.user, a.user_signs),
            w(a.config),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.vault),
            w(a.user_usdc),
            w(a.user_yes),
            w(a.user_no),
            ro(a.token_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct MergeSetAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub user_yes: Address,
    pub user_no: Address,
    pub user_usdc: Address,
    pub token_program: Address,
}

impl MergeSetAccounts {
    pub fn new(
        user: Address,
        keys: &MarketKeys,
        user_usdc: Address,
        user_yes: Address,
        user_no: Address,
    ) -> Self {
        Self {
            user,
            user_signs: true,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            vault: keys.vault,
            user_yes,
            user_no,
            user_usdc,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn merge_set_ix(a: &MergeSetAccounts, amount: u64) -> Instruction {
    anchor_ix(
        "merge_set",
        &amount,
        vec![
            signer_w(a.user, a.user_signs),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.vault),
            w(a.user_yes),
            w(a.user_no),
            w(a.user_usdc),
            ro(a.token_program),
        ],
    )
}

/// ComputeBudget `SetComputeUnitLimit` (discriminant 2, u32 LE).
pub fn compute_limit_ix(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET_ID,
        accounts: vec![],
        data,
    }
}

/// System program `Transfer` (discriminant 2, u32 LE, then lamports u64 LE).
pub fn system_transfer_ix(from: Address, to: Address, lamports: u64) -> Instruction {
    let mut data = 2u32.to_le_bytes().to_vec();
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(from, true), w(to)],
        data,
    }
}

/// Classic SPL Token `Transfer` (tag 3) — used for actions outside the program.
pub fn spl_transfer_ix(
    source: Address,
    dest: Address,
    authority: Address,
    amount: u64,
) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            w(source),
            w(dest),
            AccountMeta::new_readonly(authority, true),
        ],
        data,
    }
}

/// Classic SPL Token `Burn` (tag 8) — a holder burning their own tokens outside the program.
pub fn spl_burn_ix(
    account: Address,
    mint: Address,
    authority: Address,
    amount: u64,
) -> Instruction {
    let mut data = vec![8u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            w(account),
            w(mint),
            AccountMeta::new_readonly(authority, true),
        ],
        data,
    }
}

// ---------------------------------------------------------------------------------------------
// Default arguments
// ---------------------------------------------------------------------------------------------

/// Deterministic oracle signer keypair `i` (test only).
pub fn oracle_keypair(i: u8) -> Keypair {
    Keypair::new_from_array([0xA0u8.wrapping_add(i); 32])
}

pub fn signer_keys(count: usize) -> Vec<[u8; 32]> {
    (0..count)
        .map(|_| Keypair::new().pubkey().to_bytes())
        .collect()
}

/// Devnet-like defaults: fee 2%, protocol share 25% (v0.5 deploy value), 2-of-3 oracle with the
/// deterministic `oracle_keypair(0..3)`, 12 h dispute window, 50 USDC bond.
pub fn default_init_args() -> InitConfigArgs {
    InitConfigArgs {
        fee_bps: 200,
        protocol_fee_share_bps: DEFAULT_PROTOCOL_SHARE_BPS,
        oracle_signers: (0..3)
            .map(|i| oracle_keypair(i).pubkey().to_bytes())
            .collect(),
        threshold: 2,
        dispute_window: DISPUTE_WINDOW,
        dispute_bond: DISPUTE_BOND,
    }
}

/// Unix seconds -> (year, month, day, hour, minute, second) in UTC (proleptic Gregorian,
/// days-from-civil inverse), for the §6.2 rules text without a date crate.
pub fn utc_parts(t: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = t.div_euclid(86_400);
    let secs = t.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (
        y,
        m,
        d,
        (secs / 3_600) as u32,
        ((secs % 3_600) / 60) as u32,
        (secs % 60) as u32,
    )
}

/// `YYYY-MM-DDTHH:MM:SSZ` (§6.2 `window_utc`).
pub fn fmt_utc_iso(t: i64) -> String {
    let (y, mo, d, h, mi, s) = utc_parts(t);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

/// `YYYY-MM-DD HH:MM` (§6.2 local times; the test markets use the `Etc/UTC` zone).
pub fn fmt_local_minutes(t: i64) -> String {
    let (y, mo, d, h, mi, _) = utc_parts(t);
    format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}")
}

/// The SPEC §6.2 canonical rules text, **rules v2** (v0.6), for `args`, with the time zone
/// `Etc/UTC` (so local times equal UTC times), a test source name / URL for `source_id`, and the
/// `dispute_window` / `dispute_bond` the market copies from `Config`. The program only checks that
/// `rules_hash` is not all zeros (§6.2); matching the text to the market is the data-verifier's and
/// the oracle's job, so the test markets merely use a well-formed v2 text.
pub fn rules_text_v2(args: &CreateMarketArgs, dispute_window: i64, dispute_bond: u64) -> String {
    let tz = "Etc/UTC";
    let t = args.threshold_mm;
    format!(
        "pow.markets rules v2\n\
         market_id: {id}\n\
         question: Will {resort} get at least {cm}.{dmm} cm of new snow between {ls} and {le} ({tz})?\n\
         source_id: {sid}\n\
         source: Test station {sid} (https://example.invalid/sources/{sid})\n\
         metric: sum of the daily new-snow values published by the source for each day of the window; snow-depth changes are not used\n\
         window_utc: {us} to {ue}\n\
         time_zone: {tz}\n\
         threshold_mm: {t}\n\
         rounding: each daily value is converted to whole millimetres, rounding down; YES if the sum is at least threshold_mm\n\
         early_yes: the market resolves YES as soon as the values published for the window reach the threshold\n\
         finality: otherwise it resolves only after the source has published every day of the window; the first complete publication counts and later corrections are ignored\n\
         void: if the source has not published the whole window within 72 hours after the window end, the market is VOID and each YES and each NO pays 0.5 USDC\n\
         disputes: anyone may dispute a proposed result within {dw} seconds by posting {db} USDC base units; the admin then decides; if the admin has not decided within {rt} seconds after the dispute, anyone can make the market VOID and the deposit is returned\n",
        id = args.market_id,
        resort = args.resort,
        cm = t / 10,
        dmm = t % 10,
        ls = fmt_local_minutes(args.window_start),
        le = fmt_local_minutes(args.window_end),
        sid = args.source_id,
        us = fmt_utc_iso(args.window_start),
        ue = fmt_utc_iso(args.window_end),
        dw = dispute_window,
        db = dispute_bond,
        rt = RULING_TIMEOUT,
    )
}

/// The rules text the default test markets hash: §6.2 rules v2 with the default deployment's
/// dispute parameters (12 h, 50 USDC).
pub fn placeholder_rules_text(args: &CreateMarketArgs) -> String {
    rules_text_v2(args, DISPUTE_WINDOW, DISPUTE_BOND)
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub fn default_market_args(market_id: u64) -> CreateMarketArgs {
    let mut args = CreateMarketArgs {
        market_id,
        resort: "Cervinia".to_string(),
        threshold_mm: 300,
        // v0.5 §5.2: a YES report needs `observed_until > window_start` and `observed_until <= now`,
        // so the default window has already started (window_start may be in the past, §7.1 check 6)
        // and an early YES at NOW is valid.
        window_start: NOW - DAY,
        window_end: NOW + 4 * DAY,
        source_id: 1,
        rules_hash: [0; 32],
        metric: Metric::HnSum,
        opening_p_bps: 5_000,
        low_confidence: false,
    };
    args.rules_hash = sha256(placeholder_rules_text(&args).as_bytes());
    args
}

// ---------------------------------------------------------------------------------------------
// Token account / mint packing (classic SPL Token layouts)
// ---------------------------------------------------------------------------------------------

fn put_coption_key(buf: &mut [u8], key: Option<Address>) {
    match key {
        Some(k) => {
            buf[..4].copy_from_slice(&1u32.to_le_bytes());
            buf[4..36].copy_from_slice(k.as_ref());
        }
        None => buf[..36].fill(0),
    }
}

fn get_coption_key(buf: &[u8]) -> Option<Address> {
    let tag = u32::from_le_bytes(buf[..4].try_into().unwrap());
    if tag == 0 {
        None
    } else {
        Some(Address::new_from_array(buf[4..36].try_into().unwrap()))
    }
}

pub fn pack_mint(
    mint_authority: Option<Address>,
    supply: u64,
    decimals: u8,
    freeze: Option<Address>,
) -> Vec<u8> {
    let mut d = vec![0u8; MINT_LEN];
    put_coption_key(&mut d[0..36], mint_authority);
    d[36..44].copy_from_slice(&supply.to_le_bytes());
    d[44] = decimals;
    d[45] = 1;
    put_coption_key(&mut d[46..82], freeze);
    d
}

pub fn pack_token_account(mint: Address, owner: Address, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; TOKEN_ACCOUNT_LEN];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // AccountState::Initialized
    d
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintInfo {
    pub mint_authority: Option<Address>,
    pub supply: u64,
    pub decimals: u8,
    pub is_initialized: bool,
    pub freeze_authority: Option<Address>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenAccountInfo {
    pub mint: Address,
    pub owner: Address,
    pub amount: u64,
    pub state: u8,
}

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub enum UpgradeAuthority {
    /// The test's `admin` keypair is the upgrade authority.
    Admin,
    /// Some other key is the upgrade authority.
    Other(Address),
    /// The program is immutable (no upgrade authority).
    None,
}

pub struct Trader {
    pub kp: Keypair,
    pub usdc: Address,
}

impl Trader {
    pub fn key(&self) -> Address {
        self.kp.pubkey()
    }
}

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub usdc_mint: Address,
    /// Markets created successfully through `create_market` (for the invariant checks).
    pub markets: Vec<MarketKeys>,
    /// Set by tests that act outside the program (donations, holder burns): the §7.3 `do_*`
    /// helpers then check the relaxed invariants instead of the strict ones.
    pub outside_actions: bool,
    /// Markets whose status a test rewrote directly (`set_market_status`): the v0.5 state-machine
    /// checks (§8.4, §8.6, §8.13) do not apply to them; strict solvency (§8.1) still does.
    pub forced: Vec<Address>,
    /// Encoded parameters of every market right after `create_market` (§8 invariant 11).
    pub params: Vec<(Address, Vec<u8>)>,
    /// v0.10: metadata accounts a test rewrote by hand outside every program (e.g. a foreign update
    /// authority patched in): the §8.15 label checks do not apply to them.
    pub foreign_labels: Vec<Address>,
    /// §8 invariant 16 (v0.12): `Config.dispute_window` at the creation of each market, recorded by
    /// `send` for markets a transaction creates (pre-transaction Config value) and, for markets
    /// created outside `send` (raw `svm.send_transaction`), the first time `check_invariants` sees
    /// them. Every creation path is checked against it in `check_invariants`.
    pub creation_windows: std::cell::RefCell<Vec<(Address, i64)>>,
}

/// Newest modification time of any file under `dir` (recursive, std::fs only).
pub fn newest_mtime_under(dir: &std::path::Path) -> Option<std::time::SystemTime> {
    let mut newest: Option<std::time::SystemTime> = None;
    let entries = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("cannot read directory {}: {e}", dir.display()));
    for entry in entries {
        let entry = entry.expect("read_dir entry");
        let meta = entry.metadata().expect("metadata");
        let t = if meta.is_dir() {
            newest_mtime_under(&entry.path())
        } else if entry.file_name() == "tests.rs" {
            // `#[cfg(test)]` unit tests (e.g. src/math/tests.rs) are not part of the program binary,
            // so editing them does not make the .so stale.
            None
        } else {
            Some(meta.modified().expect("mtime"))
        };
        if let Some(t) = t {
            newest = Some(newest.map_or(t, |n| n.max(t)));
        }
    }
    newest
}

/// Panics when the program binary is older than the newest source file, so the tests never run
/// against a stale build.
pub fn assert_so_not_stale(so: &std::path::Path, src_dir: &std::path::Path) {
    let so_mtime = std::fs::metadata(so)
        .and_then(|m| m.modified())
        .unwrap_or_else(|e| {
            panic!(
                "cannot stat program binary {}: {e}. run scripts/build-program.sh first",
                so.display()
            )
        });
    if let Some(src_mtime) = newest_mtime_under(src_dir) {
        if so_mtime < src_mtime {
            panic!(
                "pow_markets.so is older than programs/pow_markets/src — run scripts/build-program.sh first"
            );
        }
    }
}

/// ELF64 `e_flags` (offset 48, u32 LE): the SBPF version of the binary.
pub fn elf_sbpf_version(bytes: &[u8]) -> Option<u32> {
    let raw: [u8; 4] = bytes.get(48..52)?.try_into().ok()?;
    Some(u32::from_le_bytes(raw))
}

/// The only SBPF version devnet accepts for deploys and upgrades since SIMD-0500.
pub const DEPLOYED_SBPF_VERSION: u32 = 3;

fn program_so_bytes() -> Vec<u8> {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let path = manifest.join("../../target/deploy/pow_markets.so");
    assert_so_not_stale(&path, &manifest.join("src"));
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read program binary {}: {e}. run scripts/build-program.sh first",
            path.display()
        )
    });
    // The tests must exercise the binary we deploy: SBPFv3 (a plain `anchor build` emits v0).
    let version = elf_sbpf_version(&bytes);
    assert_eq!(
        version,
        Some(DEPLOYED_SBPF_VERSION),
        "pow_markets.so is SBPF {version:?}, not v3 — run scripts/build-program.sh (devnet only accepts v3)"
    );
    bytes
}

/// Loads `pow_markets.so` at `program_id` under the BPF Upgradeable Loader (Program + ProgramData
/// accounts), then rewrites the ProgramData's `upgrade_authority_address`.
///
/// ProgramData account layout (bincode `UpgradeableLoaderState::ProgramData`):
/// `[0..4] = 3u32 LE`, `[4..12] = slot u64`, `[12] = Option tag`, `[13..45] = authority`, then the ELF.
pub fn load_program(svm: &mut LiteSVM, program_id: Address, authority: Option<Address>) {
    let bytes = program_so_bytes();
    svm.add_program(program_id, &bytes).unwrap_or_else(|e| {
        panic!("failed to load target/deploy/pow_markets.so ({e:?}). run scripts/build-program.sh first")
    });
    let pd_addr = programdata_address(&program_id);
    let mut pd = svm
        .get_account(&pd_addr)
        .expect("litesvm did not create a ProgramData account");
    assert_eq!(pd.owner, BPF_UPGRADEABLE_LOADER_ID);
    assert_eq!(
        &pd.data[0..4],
        &3u32.to_le_bytes(),
        "not a ProgramData account"
    );
    assert!(pd.data.len() > PROGRAMDATA_METADATA_LEN);
    match authority {
        Some(a) => {
            pd.data[12] = 1;
            pd.data[13..45].copy_from_slice(a.as_ref());
        }
        None => {
            pd.data[12] = 0;
            pd.data[13..45].fill(0);
        }
    }
    svm.set_account(pd_addr, pd).expect("set ProgramData");
    let prog = svm.get_account(&program_id).expect("program account");
    assert!(prog.executable);
    assert_eq!(prog.owner, BPF_UPGRADEABLE_LOADER_ID);
    // UpgradeableLoaderState::Program { programdata_address }
    assert_eq!(&prog.data[0..4], &2u32.to_le_bytes());
    assert_eq!(&prog.data[4..36], pd_addr.as_ref());
}

impl Env {
    /// Fresh SVM, program loaded as upgradeable with `admin` as the upgrade authority,
    /// clock at `NOW`, a classic 6-decimals USDC mint. Config NOT initialised.
    pub fn new() -> Self {
        Self::with_authority(UpgradeAuthority::Admin)
    }

    pub fn with_authority(authority: UpgradeAuthority) -> Self {
        let mut svm = LiteSVM::new().with_log_bytes_limit(None);
        let admin = Keypair::new();
        let auth = match authority {
            UpgradeAuthority::Admin => Some(admin.pubkey()),
            UpgradeAuthority::Other(a) => Some(a),
            UpgradeAuthority::None => None,
        };
        load_program(&mut svm, PROGRAM_ID, auth);
        svm.airdrop(&admin.pubkey(), 1_000_000_000_000)
            .expect("airdrop");
        let mut env = Self {
            svm,
            admin,
            usdc_mint: Address::default(),
            markets: Vec::new(),
            outside_actions: false,
            forced: Vec::new(),
            params: Vec::new(),
            foreign_labels: Vec::new(),
            creation_windows: std::cell::RefCell::new(Vec::new()),
        };
        env.set_clock(NOW);
        env.usdc_mint = env.create_mint(TOKEN_PROGRAM_ID, USDC_DECIMALS);
        env
    }

    /// `new()` + a successful default `init_config`.
    pub fn ready() -> Self {
        let mut env = Self::new();
        env.init_config_default();
        env
    }

    /// `ready()` + one market (id 0) created with the default args.
    pub fn with_market() -> (Self, MarketKeys) {
        let mut env = Self::ready();
        let mk = env.create_market_default();
        (env, mk)
    }

    // ---- clock ----

    pub fn set_clock(&mut self, unix_timestamp: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    // ---- keys and accounts ----

    pub fn funded_keypair(&mut self) -> Keypair {
        let kp = Keypair::new();
        self.svm
            .airdrop(&kp.pubkey(), 100_000_000_000)
            .expect("airdrop");
        kp
    }

    pub fn create_mint(&mut self, token_program: Address, decimals: u8) -> Address {
        let addr = Keypair::new().pubkey();
        let authority = Keypair::new().pubkey();
        let data = pack_mint(Some(authority), 0, decimals, None);
        self.put_account(addr, token_program, data);
        addr
    }

    pub fn put_account(&mut self, addr: Address, owner: Address, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(
                addr,
                Account {
                    lamports,
                    data,
                    owner,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .expect("set_account");
    }

    /// Creates a token account owned by `token_program` at a fresh address. If the mint exists and is
    /// owned by the same token program, its supply is increased by `amount` (saturating) so the mint
    /// stays roughly consistent.
    pub fn create_token_account_with(
        &mut self,
        token_program: Address,
        mint: Address,
        owner: Address,
        amount: u64,
    ) -> Address {
        let addr = Keypair::new().pubkey();
        self.put_account(addr, token_program, pack_token_account(mint, owner, amount));
        if amount > 0 {
            if let Some(mut m) = self.svm.get_account(&mint) {
                if m.owner == token_program && m.data.len() == MINT_LEN {
                    let s = u64::from_le_bytes(m.data[36..44].try_into().unwrap())
                        .saturating_add(amount);
                    m.data[36..44].copy_from_slice(&s.to_le_bytes());
                    self.svm.set_account(mint, m).unwrap();
                }
            }
        }
        addr
    }

    pub fn create_token_account(&mut self, mint: Address, owner: Address, amount: u64) -> Address {
        self.create_token_account_with(TOKEN_PROGRAM_ID, mint, owner, amount)
    }

    /// A funded wallet with a classic USDC token account holding `usdc_amount`.
    pub fn new_trader(&mut self, usdc_amount: u64) -> Trader {
        let kp = self.funded_keypair();
        let usdc = self.create_token_account(self.usdc_mint, kp.pubkey(), usdc_amount);
        Trader { kp, usdc }
    }

    /// Empty YES and NO token accounts for `owner` in market `mk`.
    pub fn outcome_accounts(&mut self, owner: Address, mk: &MarketKeys) -> (Address, Address) {
        let yes = self.create_token_account(mk.yes_mint, owner, 0);
        let no = self.create_token_account(mk.no_mint, owner, 0);
        (yes, no)
    }

    // ---- reading state ----

    pub fn account(&self, addr: &Address) -> Account {
        self.svm
            .get_account(addr)
            .unwrap_or_else(|| panic!("account {addr} does not exist"))
    }

    pub fn exists(&self, addr: &Address) -> bool {
        self.svm
            .get_account(addr)
            .map(|a| a.lamports > 0)
            .unwrap_or(false)
    }

    pub fn config(&self) -> ConfigState {
        let acc = self.account(&config_pda().0);
        assert_eq!(acc.owner, PROGRAM_ID, "Config must be owned by the program");
        ConfigState::deserialize(&mut &acc.data[8..]).expect("decode Config (SPEC §7.1 layout)")
    }

    pub fn market(&self, mk: &MarketKeys) -> MarketState {
        self.market_at(&mk.market)
    }

    pub fn market_at(&self, addr: &Address) -> MarketState {
        let acc = self.account(addr);
        assert_eq!(acc.owner, PROGRAM_ID, "Market must be owned by the program");
        MarketState::deserialize(&mut &acc.data[8..]).expect("decode Market (SPEC §7.1 layout)")
    }

    pub fn mint_info(&self, addr: &Address) -> MintInfo {
        let acc = self.account(addr);
        assert_eq!(
            acc.owner, TOKEN_PROGRAM_ID,
            "mint {addr} must be a classic SPL Token mint"
        );
        let d = &acc.data;
        assert_eq!(d.len(), MINT_LEN, "mint {addr} has unexpected size");
        MintInfo {
            mint_authority: get_coption_key(&d[0..36]),
            supply: u64::from_le_bytes(d[36..44].try_into().unwrap()),
            decimals: d[44],
            is_initialized: d[45] == 1,
            freeze_authority: get_coption_key(&d[46..82]),
        }
    }

    pub fn token_info(&self, addr: &Address) -> TokenAccountInfo {
        let acc = self.account(addr);
        assert_eq!(
            acc.owner, TOKEN_PROGRAM_ID,
            "token account {addr} must be classic SPL Token"
        );
        let d = &acc.data;
        assert_eq!(
            d.len(),
            TOKEN_ACCOUNT_LEN,
            "token account {addr} has unexpected size"
        );
        TokenAccountInfo {
            mint: Address::new_from_array(d[0..32].try_into().unwrap()),
            owner: Address::new_from_array(d[32..64].try_into().unwrap()),
            amount: u64::from_le_bytes(d[64..72].try_into().unwrap()),
            state: d[108],
        }
    }

    pub fn balance(&self, token_account: &Address) -> u64 {
        self.token_info(token_account).amount
    }

    pub fn supply(&self, mint: &Address) -> u64 {
        self.mint_info(mint).supply
    }

    pub fn raw_data(&self, addr: &Address) -> Vec<u8> {
        self.account(addr).data
    }

    // ---- direct state edits (to reach states no v0.3 instruction can reach) ----

    /// Rewrites `Market.status` in place (decode, change, re-encode; trailing bytes kept).
    pub fn set_market_status(&mut self, mk: &MarketKeys, status: MarketStatus) {
        let mut acc = self.account(&mk.market);
        let mut m = MarketState::deserialize(&mut &acc.data[8..]).expect("decode Market");
        m.status = status;
        let enc = borsh::to_vec(&m).unwrap();
        acc.data[8..8 + enc.len()].copy_from_slice(&enc);
        self.svm.set_account(mk.market, acc).unwrap();
        assert_eq!(self.market(mk).status, status);
        if !self.forced.contains(&mk.market) {
            self.forced.push(mk.market);
        }
    }

    /// Copies a program-owned account to a fresh address, letting `edit` mutate the decoded copy.
    pub fn forge_config_copy(&mut self, edit: impl FnOnce(&mut ConfigState)) -> Address {
        let mut acc = self.account(&config_pda().0);
        let mut c = ConfigState::deserialize(&mut &acc.data[8..]).unwrap();
        edit(&mut c);
        let enc = borsh::to_vec(&c).unwrap();
        acc.data[8..8 + enc.len()].copy_from_slice(&enc);
        let addr = Keypair::new().pubkey();
        self.svm.set_account(addr, acc).unwrap();
        addr
    }

    pub fn forge_market_copy(
        &mut self,
        mk: &MarketKeys,
        edit: impl FnOnce(&mut MarketState),
    ) -> Address {
        let mut acc = self.account(&mk.market);
        let mut m = MarketState::deserialize(&mut &acc.data[8..]).unwrap();
        edit(&mut m);
        let enc = borsh::to_vec(&m).unwrap();
        acc.data[8..8 + enc.len()].copy_from_slice(&enc);
        let addr = Keypair::new().pubkey();
        self.svm.set_account(addr, acc).unwrap();
        addr
    }

    // ---- transactions ----

    /// Sends `ixs` (a compute-limit instruction is prepended). `signers[0]` pays the fee.
    /// Every account of `ixs` whose key is in `signers` is flagged as a signer (so e.g. a keypair
    /// address passed in place of a PDA really signs). The blockhash is expired first so identical
    /// repeated transactions are never duplicates.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        self.svm.expire_blockhash();
        let payer = signers[0].pubkey();
        let mut uniq: Vec<&Keypair> = Vec::new();
        for s in signers {
            if !uniq.iter().any(|u| u.pubkey() == s.pubkey()) {
                uniq.push(s);
            }
        }
        let mut all = vec![compute_limit_ix(1_400_000)];
        for ix in ixs {
            let mut ix = ix.clone();
            for meta in ix.accounts.iter_mut() {
                if uniq.iter().any(|u| u.pubkey() == meta.pubkey) {
                    meta.is_signer = true;
                }
            }
            all.push(ix);
        }
        let tx = Transaction::new_signed_with_payer(
            &all,
            Some(&payer),
            &uniq,
            self.svm.latest_blockhash(),
        );
        let before = self.config_window_and_next_id();
        let r = self.svm.send_transaction(tx);
        if r.is_ok() {
            self.record_created_markets(before);
        }
        r
    }

    /// `(Config.dispute_window, Config.next_market_id)` if a decodable program-owned Config exists.
    fn config_window_and_next_id(&self) -> Option<(i64, u64)> {
        let acc = self
            .svm
            .get_account(&config_pda().0)
            .filter(|a| a.owner == PROGRAM_ID && a.data.len() > 8)?;
        let c = ConfigState::deserialize(&mut &acc.data[8..]).ok()?;
        Some((c.dispute_window, c.next_market_id))
    }

    /// §8.16 bookkeeping: markets with ids in `[next_market_id before, next_market_id after)` were
    /// created by the transaction just sent; they must carry the pre-transaction Config window.
    /// Skipped when the same transaction also changed the window (ambiguous order); those markets
    /// fall back to first-seen recording in `check_invariants`.
    fn record_created_markets(&self, before: Option<(i64, u64)>) {
        let Some((window_before, next_before)) = before else {
            return;
        };
        let Some((window_after, next_after)) = self.config_window_and_next_id() else {
            return;
        };
        if window_after != window_before {
            return;
        }
        let mut rec = self.creation_windows.borrow_mut();
        for id in next_before..next_after {
            let market = market_pda(id).0;
            if self.svm.get_account(&market).is_some() && !rec.iter().any(|(a, _)| *a == market) {
                rec.push((market, window_before));
            }
        }
    }

    /// §8 invariant 16 (v0.12): every recorded market holds the Config window of its creation
    /// time. Markets not yet recorded (created outside `send`) take the current Config value.
    fn check_creation_window(&self, mk: &MarketKeys, m: &MarketState) {
        let mut rec = self.creation_windows.borrow_mut();
        let expected = match rec.iter().find(|(a, _)| *a == mk.market) {
            Some((_, w)) => *w,
            None => {
                let w = self.config().dispute_window;
                rec.push((mk.market, w));
                w
            }
        };
        assert_eq!(
            m.dispute_window, expected,
            "§8.16 market {}: dispute_window must be Config.dispute_window at creation",
            mk.id
        );
    }

    pub fn init_config(
        &mut self,
        accounts: &InitConfigAccounts,
        args: &InitConfigArgs,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = init_config_ix(accounts, args);
        self.send(&[ix], signers)
    }

    /// `init_config` by `admin` with default accounts.
    pub fn try_init_config(&mut self, args: &InitConfigArgs) -> TransactionResult {
        let accounts = InitConfigAccounts::new(self.admin.pubkey(), self.usdc_mint);
        let admin = self.admin.insecure_clone();
        self.init_config(&accounts, args, &[&admin])
    }

    pub fn init_config_default(&mut self) -> InitConfigArgs {
        let args = default_init_args();
        let r = self.try_init_config(&args);
        assert_ok(&r, "init_config (default args)");
        args
    }

    pub fn try_set_paused(&mut self, paused: bool) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let ix = set_paused_ix(admin.pubkey(), true, config_pda().0, paused);
        self.send(&[ix], &[&admin])
    }

    pub fn set_paused(&mut self, paused: bool) {
        let r = self.try_set_paused(paused);
        assert_ok(&r, "set_paused");
        assert_eq!(self.config().paused, paused);
    }

    /// `create_market` with explicit accounts; on success the market is recorded for invariants.
    pub fn create_market_with(
        &mut self,
        accounts: &CreateMarketAccounts,
        args: &CreateMarketArgs,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = create_market_ix(accounts, args);
        let config_window = self
            .svm
            .get_account(&config_pda().0)
            .filter(|a| a.owner == PROGRAM_ID && a.data.len() >= CONFIG_DISPUTE_WINDOW_RANGE.end)
            .map(|a| i64::from_le_bytes(a.data[CONFIG_DISPUTE_WINDOW_RANGE].try_into().unwrap()));
        let config_bond = self
            .svm
            .get_account(&config_pda().0)
            .filter(|a| a.owner == PROGRAM_ID && a.data.len() > 8)
            .and_then(|a| ConfigState::deserialize(&mut &a.data[8..]).ok())
            .map(|c| c.dispute_bond);
        let r = self.send(&[ix], signers);
        if r.is_ok() {
            let mk = MarketKeys::derive(args.market_id);
            if mk.market == accounts.market && !self.markets.contains(&mk) {
                // §7.8 (v0.13): the market copies the Config bond of its creation time; a later
                // `set_dispute_bond` never changes it (§8.11 keeps it byte-identical afterwards).
                assert_eq!(
                    Some(self.market(&mk).dispute_bond),
                    config_bond,
                    "§7.8 market {}: dispute_bond must be Config.dispute_bond at creation",
                    mk.id
                );
                // §8 invariant 16 (v0.12): the market copies the Config window of its creation time.
                assert_eq!(
                    Some(self.market(&mk).dispute_window),
                    config_window,
                    "§8.16 market {}: dispute_window must be Config.dispute_window at creation",
                    mk.id
                );
                self.markets.push(mk);
                let p = MarketParams::of(&self.market(&mk)).bytes();
                self.params.push((mk.market, p));
            }
        }
        r
    }

    /// `create_market` by `admin` with the canonical PDAs for `args.market_id`.
    pub fn try_create_market(&mut self, args: &CreateMarketArgs) -> TransactionResult {
        let mk = MarketKeys::derive(args.market_id);
        let accounts = CreateMarketAccounts::new(self.admin.pubkey(), self.usdc_mint, &mk);
        let admin = self.admin.insecure_clone();
        self.create_market_with(&accounts, args, &[&admin])
    }

    pub fn create_market_args(&mut self, args: &CreateMarketArgs) -> MarketKeys {
        let r = self.try_create_market(args);
        assert_ok(&r, "create_market");
        let mk = MarketKeys::derive(args.market_id);
        self.check_invariants();
        mk
    }

    /// Creates the next market (`id = Config.next_market_id`) with default args.
    pub fn create_market_default(&mut self) -> MarketKeys {
        let id = self.config().next_market_id;
        self.create_market_args(&default_market_args(id))
    }

    pub fn try_mint_set(
        &mut self,
        t: &Trader,
        mk: &MarketKeys,
        yes: Address,
        no: Address,
        amount: u64,
    ) -> TransactionResult {
        let a = MintSetAccounts::new(t.key(), mk, t.usdc, yes, no);
        let ix = mint_set_ix(&a, amount);
        self.send(&[ix], &[&t.kp])
    }

    pub fn mint_set_with(
        &mut self,
        a: &MintSetAccounts,
        amount: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = mint_set_ix(a, amount);
        self.send(&[ix], signers)
    }

    pub fn try_merge_set(
        &mut self,
        t: &Trader,
        mk: &MarketKeys,
        yes: Address,
        no: Address,
        amount: u64,
    ) -> TransactionResult {
        let a = MergeSetAccounts::new(t.key(), mk, t.usdc, yes, no);
        let ix = merge_set_ix(&a, amount);
        self.send(&[ix], &[&t.kp])
    }

    pub fn merge_set_with(
        &mut self,
        a: &MergeSetAccounts,
        amount: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = merge_set_ix(a, amount);
        self.send(&[ix], signers)
    }

    /// Trader with USDC plus empty YES/NO accounts in `mk`.
    pub fn trader_in(&mut self, mk: &MarketKeys, usdc_amount: u64) -> (Trader, Address, Address) {
        let t = self.new_trader(usdc_amount);
        let (yes, no) = self.outcome_accounts(t.key(), mk);
        (t, yes, no)
    }

    // ---- invariants (SPEC §7.1 / §8 invariants 1 and 2) ----

    /// Strict form: for every market, vault USDC == YES supply == NO supply until finalisation
    /// (§8.1, §8.2), and after it vault == the winning supply (YES / NO) or covers
    /// `floor((YES + NO) / 2)` (VOID) (§8.4); the v0.5 state-machine, parameter and bond-escrow rules
    /// (§8.6, §8.11, §8.13); and `Config.next_market_id == number of markets created`.
    pub fn check_invariants(&self) {
        for mk in &self.markets {
            let vault = self.balance(&mk.vault);
            let yes = self.supply(&mk.yes_mint);
            let no = self.supply(&mk.no_mint);
            let m = self.market(mk);
            let forced = self.forced.contains(&mk.market);
            if forced || m.status != MarketStatus::Finalized {
                assert_eq!(
                    vault, yes,
                    "§8.1 solvency: market {} vault {vault} != YES supply {yes}",
                    mk.id
                );
                assert_eq!(
                    yes, no,
                    "§8.2 market {}: YES supply {yes} != NO supply {no}",
                    mk.id
                );
            } else {
                self.check_redeemable(mk, &m, true);
            }
            if !forced {
                self.check_state_machine(mk, &m);
                self.check_bond_escrow(mk, &m, true);
            }
            self.check_params(mk, &m);
            self.check_creation_window(mk, &m);
            if self.is_seeded(mk) {
                self.check_pool_strict(mk);
            }
        }
        if self.exists(&config_pda().0) {
            let c = self.config();
            assert_eq!(
                c.next_market_id,
                self.markets.len() as u64,
                "next_market_id must equal the number of markets created"
            );
            // §8 invariant 16 (v0.12): the Config window is always within bounds.
            assert!(
                c.dispute_window > 0 && c.dispute_window <= MAX_DISPUTE_WINDOW,
                "§8.16 Config.dispute_window {} out of (0, MAX_DISPUTE_WINDOW]",
                c.dispute_window
            );
        }
        self.check_labels();
    }

    /// Relaxed form after actions outside the program (donations, holder burns):
    /// vault USDC >= max(YES supply, NO supply) until finalisation, >= redeemable value after.
    pub fn check_solvency_relaxed(&self) {
        for mk in &self.markets {
            let vault = self.balance(&mk.vault);
            let yes = self.supply(&mk.yes_mint);
            let no = self.supply(&mk.no_mint);
            let m = self.market(mk);
            let forced = self.forced.contains(&mk.market);
            if forced || m.status != MarketStatus::Finalized {
                assert!(
                    vault >= yes.max(no),
                    "§8.1 hard rule: market {} vault {vault} < max({yes}, {no})",
                    mk.id
                );
            } else {
                self.check_redeemable(mk, &m, false);
            }
            if !forced {
                self.check_state_machine(mk, &m);
                self.check_bond_escrow(mk, &m, false);
            }
            self.check_params(mk, &m);
            if self.is_seeded(mk) {
                self.check_pool_relaxed(mk);
            }
        }
        self.check_labels();
    }

    /// §8.4: after finalisation the vault covers the total redeemable value. `strict` (nobody acted
    /// outside the program): YES → vault == YES supply, NO → vault == NO supply (each redeem pays
    /// exactly what it burns of the winning side); VOID → vault >= floor((YES + NO) / 2).
    pub fn check_redeemable(&self, mk: &MarketKeys, m: &MarketState, strict: bool) {
        let vault = self.balance(&mk.vault);
        let yes = self.supply(&mk.yes_mint);
        let no = self.supply(&mk.no_mint);
        let need = match m.outcome {
            Some(Outcome::Yes) => yes,
            Some(Outcome::No) => no,
            Some(Outcome::Void) => (yes + no) / 2,
            None => panic!("§8.6 market {}: Finalized with outcome None", mk.id),
        };
        assert!(
            vault >= need,
            "§8.4 market {}: vault {vault} < redeemable {need} ({:?}, YES {yes}, NO {no})",
            mk.id,
            m.outcome
        );
        if strict && m.outcome != Some(Outcome::Void) {
            assert_eq!(
                vault, need,
                "§8.4 market {}: vault != winning supply ({:?})",
                mk.id, m.outcome
            );
        }
    }

    /// §8.6 (per state): `outcome` is `None` until `Finalized`, `Some` after; a proposal exists from
    /// `Proposed` on; `dispute_deadline = proposed_at + dispute_window` once proposed; a disputer is
    /// recorded exactly when disputed.
    pub fn check_state_machine(&self, mk: &MarketKeys, m: &MarketState) {
        let id = mk.id;
        match m.status {
            MarketStatus::Finalized => {
                assert!(
                    m.outcome.is_some(),
                    "§8.6 market {id}: Finalized without outcome"
                )
            }
            _ => assert_eq!(
                m.outcome, None,
                "§8.6 market {id}: outcome before Finalized"
            ),
        }
        match m.status {
            MarketStatus::Created | MarketStatus::Trading => {
                assert_eq!(
                    m.report_outcome, None,
                    "market {id}: report before proposal"
                );
                assert_eq!(m.proposed_at, 0, "market {id}: proposed_at before proposal");
                assert_eq!(
                    m.dispute_deadline, 0,
                    "market {id}: deadline before proposal"
                );
                assert_eq!(m.last_report_nonce, 0, "market {id}: nonce before proposal");
            }
            MarketStatus::Proposed | MarketStatus::Disputed => {
                assert!(
                    matches!(m.report_outcome, Some(Outcome::Yes) | Some(Outcome::No)),
                    "§5.1 market {id}: a report carries YES or NO only"
                );
                assert!(m.last_report_nonce > 0, "market {id}: nonce stored");
                assert_eq!(
                    m.dispute_deadline,
                    m.proposed_at + m.dispute_window,
                    "§5.2 market {id}: dispute_deadline = proposed_at + dispute_window"
                );
            }
            MarketStatus::Finalized => {
                // Assumes admin_resolve, void_stale_dispute and finalize never touch proposed_at or
                // dispute_deadline.
                if m.report_outcome.is_some() {
                    // §8 invariant 16 (v0.12): whenever a market has a proposal.
                    assert_eq!(
                        m.dispute_deadline,
                        m.proposed_at + m.dispute_window,
                        "§8.16 market {id}: dispute_deadline = proposed_at + dispute_window"
                    );
                }
            }
        }
        if m.status == MarketStatus::Disputed {
            assert_ne!(m.disputer, [0u8; 32], "market {id}: disputer recorded");
        }
        if matches!(
            m.status,
            MarketStatus::Created | MarketStatus::Trading | MarketStatus::Proposed
        ) {
            assert_eq!(
                m.disputer, [0u8; 32],
                "market {id}: disputer before dispute"
            );
            assert_eq!(m.disputed_at, 0, "market {id}: disputed_at before dispute");
        }
        if m.report_outcome.is_some() {
            // §8.6 (v0.5 update): every accepted report came before window_end + 72 h, and every
            // accepted YES has observed_until > window_start.
            assert!(
                m.proposed_at < m.window_end.saturating_add(NO_DATA_TIMEOUT),
                "§8.6 market {id}: report accepted at or after window_end + 72 h"
            );
            if m.report_outcome == Some(Outcome::Yes) {
                assert!(
                    m.report_observed_until > m.window_start,
                    "§8.6 market {id}: accepted YES with observed_until <= window_start"
                );
            }
        }
        if m.status == MarketStatus::Finalized && m.report_outcome.is_none() {
            // Finalized without any proposal: only `void_market` (§8.6).
            assert_eq!(
                m.outcome,
                Some(Outcome::Void),
                "market {id}: unproposed but not VOID"
            );
        }
        if m.status == MarketStatus::Finalized
            && m.report_outcome.is_some()
            && m.disputer == [0u8; 32]
        {
            // Proposed and never disputed: only `finalize`, outcome = proposal (§8.6).
            assert_eq!(
                m.outcome, m.report_outcome,
                "§8.6 market {id}: finalize outcome"
            );
        }
    }

    /// §8.13: the bond escrow exists only after `dispute`; while `Disputed` it holds exactly
    /// `Market.dispute_bond` (`>=` with donations); after `admin_resolve` or `void_stale_dispute`
    /// it holds 0 (or only donations): the bond left exactly once, to the treasury or the disputer.
    pub fn check_bond_escrow(&self, mk: &MarketKeys, m: &MarketState, strict: bool) {
        let id = mk.id;
        let disputed = m.disputer != [0u8; 32];
        if !disputed {
            assert!(
                !self.exists(&mk.bond_escrow),
                "§8.13 market {id}: bond escrow exists without a dispute"
            );
            return;
        }
        let t = self.token_info(&mk.bond_escrow);
        assert_eq!(t.mint, self.usdc_mint, "market {id}: bond escrow mint");
        assert_eq!(
            t.owner, mk.market,
            "market {id}: bond escrow owner = market PDA"
        );
        let expected = if m.status == MarketStatus::Disputed {
            m.dispute_bond
        } else {
            0
        };
        if strict {
            assert_eq!(t.amount, expected, "§8.13 market {id}: bond escrow balance");
        } else {
            assert!(
                t.amount >= expected,
                "§8.13 market {id}: bond escrow balance"
            );
        }
    }

    /// §8.11: parameters byte-identical to the ones right after `create_market`.
    pub fn check_params(&self, mk: &MarketKeys, m: &MarketState) {
        if let Some((_, p)) = self.params.iter().find(|(a, _)| *a == mk.market) {
            assert_eq!(
                &MarketParams::of(m).bytes(),
                p,
                "§8.11 market {}: parameters changed after create_market",
                mk.id
            );
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Result assertions
// ---------------------------------------------------------------------------------------------

pub fn logs_of(r: &TransactionResult) -> &[String] {
    match r {
        Ok(m) => &m.logs,
        Err(f) => &f.meta.logs,
    }
}

fn fmt_logs(r: &TransactionResult) -> String {
    logs_of(r).join("\n")
}

fn assert_no_panic(r: &TransactionResult, ctx: &str) {
    let logs = fmt_logs(r);
    assert!(
        !logs.contains("panicked"),
        "{ctx}: the program panicked (SPEC §8.8 forbids panics on user input). Logs:\n{logs}"
    );
}

/// Rejects failures that only mean "this instruction does not exist yet" so a stub program can never
/// satisfy a negative test.
fn assert_not_missing_instruction(r: &TransactionResult, ctx: &str) {
    let logs = fmt_logs(r);
    assert!(
        !logs.contains("InstructionFallbackNotFound")
            && !logs.contains("Fallback functions are not supported"),
        "{ctx}: instruction is not implemented by the loaded program. Logs:\n{logs}"
    );
}

#[track_caller]
pub fn assert_ok(r: &TransactionResult, ctx: &str) {
    if let Err(f) = r {
        panic!(
            "{ctx}: expected success, got {:?}. Logs:\n{}",
            f.err,
            f.meta.logs.join("\n")
        );
    }
}

/// The transaction must fail (any error), without a program panic and not because the instruction
/// is missing. Used for account-validation cases (SPEC §7.1 common rules).
#[track_caller]
pub fn assert_fails(r: &TransactionResult, ctx: &str) {
    assert!(
        r.is_err(),
        "{ctx}: expected the transaction to fail, but it succeeded. Logs:\n{}",
        fmt_logs(r)
    );
    assert_no_panic(r, ctx);
    assert_not_missing_instruction(r, ctx);
}

/// The transaction must fail with the custom `PowError` variant `name` (matched by name in the logs:
/// Anchor logs `Error Code: <Name>.`). For a `PowError` name the error number must also follow the
/// spec's order: `InstructionError(_, Custom(6000 + index in POW_ERRORS))` (`assert_custom_code`).
#[track_caller]
pub fn assert_err(r: &TransactionResult, name: &str, ctx: &str) {
    assert!(
        r.is_err(),
        "{ctx}: expected error {name}, but the transaction succeeded. Logs:\n{}",
        fmt_logs(r)
    );
    assert_no_panic(r, ctx);
    let needle = format!("Error Code: {name}.");
    assert!(
        logs_of(r).iter().any(|l| l.contains(&needle)),
        "{ctx}: expected error `{name}`, got {:?}. Logs:\n{}",
        r.as_ref().err().map(|f| &f.err),
        fmt_logs(r)
    );
    // Review (v0.10): the error number must follow the spec's order too (`6000 + index`).
    if let Some(code) = pow_error_code(name) {
        assert_custom_code(r, name, code, ctx);
    }
}

pub fn addr(bytes: [u8; 32]) -> Address {
    Address::new_from_array(bytes)
}

// =============================================================================================
// SPEC v0.4 §7.3: liquidity and trading
// =============================================================================================

pub use pow_markets::math::{
    quote_add_liquidity, quote_buy_split, quote_remove_liquidity, quote_sell, quote_sell_split,
    seed_reserves, AddLiquidityQuote, BuySplitQuote, RemoveLiquidityQuote, SellSplitQuote,
};

/// `enum Side { Yes, No }` (SPEC §7.3): borsh one byte, `Yes = 0`, `No = 1`.
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Yes,
    No,
}

impl Side {
    pub fn other(self) -> Side {
        match self {
            Side::Yes => Side::No,
            Side::No => Side::Yes,
        }
    }
}

pub fn lp_locked_pda(market: &Address) -> (Address, u8) {
    pda(&[b"lp_locked", market.as_ref()])
}

// ---- builders ----

#[derive(Clone, Debug)]
pub struct SeedLiquidityAccounts {
    pub admin: Address,
    pub admin_signs: bool,
    pub config: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub lp_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    pub lp_locked: Address,
    pub admin_usdc: Address,
    pub admin_yes: Address,
    pub admin_no: Address,
    pub admin_lp: Address,
    pub token_program: Address,
    pub system_program: Address,
}

impl SeedLiquidityAccounts {
    pub fn new(admin: Address, keys: &MarketKeys, w: &Wallet) -> Self {
        Self {
            admin,
            admin_signs: true,
            config: config_pda().0,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            lp_mint: keys.lp_mint,
            vault: keys.vault,
            pool_yes: keys.pool_yes,
            pool_no: keys.pool_no,
            lp_locked: keys.lp_locked,
            admin_usdc: w.usdc,
            admin_yes: w.yes,
            admin_no: w.no,
            admin_lp: w.lp,
            token_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
    }
}

pub fn seed_liquidity_ix(a: &SeedLiquidityAccounts, amount: u64) -> Instruction {
    anchor_ix(
        "seed_liquidity",
        &amount,
        vec![
            signer_w(a.admin, a.admin_signs),
            w(a.config),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.lp_mint),
            w(a.vault),
            w(a.pool_yes),
            w(a.pool_no),
            w(a.lp_locked),
            w(a.admin_usdc),
            w(a.admin_yes),
            w(a.admin_no),
            w(a.admin_lp),
            ro(a.token_program),
            ro(a.system_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct AddLiquidityAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub config: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub lp_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    pub user_usdc: Address,
    pub user_yes: Address,
    pub user_no: Address,
    pub user_lp: Address,
    pub token_program: Address,
}

impl AddLiquidityAccounts {
    pub fn new(keys: &MarketKeys, w: &Wallet) -> Self {
        Self {
            user: w.key(),
            user_signs: true,
            config: config_pda().0,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            lp_mint: keys.lp_mint,
            vault: keys.vault,
            pool_yes: keys.pool_yes,
            pool_no: keys.pool_no,
            user_usdc: w.usdc,
            user_yes: w.yes,
            user_no: w.no,
            user_lp: w.lp,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

/// `add_liquidity(amount, min_shares, max_yes_in, max_no_in)` (SPEC v0.4 §7.3). `u64::MAX` disables
/// each `max_*_in` guard, `0` disables `min_shares`.
pub fn add_liquidity_ix(
    a: &AddLiquidityAccounts,
    amount: u64,
    min_shares: u64,
    max_yes_in: u64,
    max_no_in: u64,
) -> Instruction {
    anchor_ix(
        "add_liquidity",
        &(amount, min_shares, max_yes_in, max_no_in),
        vec![
            signer_w(a.user, a.user_signs),
            w(a.config),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.lp_mint),
            w(a.vault),
            w(a.pool_yes),
            w(a.pool_no),
            w(a.user_usdc),
            w(a.user_yes),
            w(a.user_no),
            w(a.user_lp),
            ro(a.token_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct RemoveLiquidityAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub lp_mint: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    pub user_lp: Address,
    pub user_yes: Address,
    pub user_no: Address,
    pub token_program: Address,
}

impl RemoveLiquidityAccounts {
    pub fn new(keys: &MarketKeys, w: &Wallet) -> Self {
        Self {
            user: w.key(),
            user_signs: true,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            lp_mint: keys.lp_mint,
            pool_yes: keys.pool_yes,
            pool_no: keys.pool_no,
            user_lp: w.lp,
            user_yes: w.yes,
            user_no: w.no,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn remove_liquidity_ix(
    a: &RemoveLiquidityAccounts,
    shares: u64,
    min_yes_out: u64,
    min_no_out: u64,
) -> Instruction {
    anchor_ix(
        "remove_liquidity",
        &(shares, min_yes_out, min_no_out),
        vec![
            signer_w(a.user, a.user_signs),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.lp_mint),
            w(a.pool_yes),
            w(a.pool_no),
            w(a.user_lp),
            w(a.user_yes),
            w(a.user_no),
            ro(a.token_program),
        ],
    )
}

/// Accounts of `buy` and `sell` (same order, SPEC §7.3).
#[derive(Clone, Debug)]
pub struct TradeAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub config: Address,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub pool_yes: Address,
    pub pool_no: Address,
    /// v0.5: `["fees"]`, after `pool_no`.
    pub fee_vault: Address,
    pub user_usdc: Address,
    pub user_outcome: Address,
    pub token_program: Address,
}

impl TradeAccounts {
    /// `user_outcome` = the wallet's account of the side mint.
    pub fn new(keys: &MarketKeys, w: &Wallet, side: Side) -> Self {
        Self {
            user: w.key(),
            user_signs: true,
            config: config_pda().0,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            vault: keys.vault,
            pool_yes: keys.pool_yes,
            pool_no: keys.pool_no,
            fee_vault: fee_vault_pda().0,
            user_usdc: w.usdc,
            user_outcome: w.outcome(side),
            token_program: TOKEN_PROGRAM_ID,
        }
    }

    fn metas(&self) -> Vec<AccountMeta> {
        vec![
            signer_w(self.user, self.user_signs),
            w(self.config),
            w(self.market),
            w(self.yes_mint),
            w(self.no_mint),
            w(self.vault),
            w(self.pool_yes),
            w(self.pool_no),
            w(self.fee_vault),
            w(self.user_usdc),
            w(self.user_outcome),
            ro(self.token_program),
        ]
    }
}

pub fn buy_ix(a: &TradeAccounts, side: Side, amount_in: u64, min_out: u64) -> Instruction {
    anchor_ix("buy", &(side, amount_in, min_out), a.metas())
}

pub fn sell_ix(a: &TradeAccounts, side: Side, amount_out: u64, max_in: u64) -> Instruction {
    anchor_ix("sell", &(side, amount_out, max_in), a.metas())
}

/// `buy` / `sell` with a raw `Side` byte (to test invalid encodings).
pub fn trade_ix_raw_side(
    name: &str,
    a: &TradeAccounts,
    side_byte: u8,
    x: u64,
    y: u64,
) -> Instruction {
    anchor_ix(name, &(side_byte, x, y), a.metas())
}

// ---- wallets ----

/// A funded wallet with a USDC account and empty YES / NO / LP accounts in one market.
pub struct Wallet {
    pub kp: Keypair,
    pub usdc: Address,
    pub yes: Address,
    pub no: Address,
    pub lp: Address,
}

impl Wallet {
    pub fn key(&self) -> Address {
        self.kp.pubkey()
    }

    pub fn outcome(&self, side: Side) -> Address {
        match side {
            Side::Yes => self.yes,
            Side::No => self.no,
        }
    }

    pub fn clone_wallet(&self) -> Wallet {
        Wallet {
            kp: self.kp.insecure_clone(),
            usdc: self.usdc,
            yes: self.yes,
            no: self.no,
            lp: self.lp,
        }
    }

    pub fn trader(&self) -> Trader {
        Trader {
            kp: self.kp.insecure_clone(),
            usdc: self.usdc,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WalletSnap {
    pub usdc: u64,
    pub yes: u64,
    pub no: u64,
    pub lp: u64,
}

/// Every balance and account a §7.3 instruction may touch in one market.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolSnap {
    pub vault: u64,
    pub yes_supply: u64,
    pub no_supply: u64,
    pub lp_supply: u64,
    pub pool_yes: u64,
    pub pool_no: u64,
    pub lp_locked: Option<u64>,
    /// v0.5: the protocol treasury `["fees"]`.
    pub fee_vault: u64,
    pub market: MarketState,
    pub config_raw: Vec<u8>,
}

/// `(side reserve, other reserve)` of a market state for `side`.
pub fn side_reserves(m: &MarketState, side: Side) -> (u64, u64) {
    match side {
        Side::Yes => (m.y, m.n),
        Side::No => (m.n, m.y),
    }
}

/// Market state after setting (side reserve, other reserve).
pub fn with_side_reserves(m: &MarketState, side: Side, side_r: u64, other_r: u64) -> MarketState {
    let mut m = m.clone();
    match side {
        Side::Yes => {
            m.y = side_r;
            m.n = other_r;
        }
        Side::No => {
            m.n = side_r;
            m.y = other_r;
        }
    }
    m
}

/// The quote `buy` must use (SPEC v0.5 §7.3 check 4) for a stored market state.
pub fn buy_quote_of(m: &MarketState, side: Side, amount_in: u64) -> Option<BuySplitQuote> {
    let (s, o) = side_reserves(m, side);
    quote_buy_split(
        amount_in,
        s,
        o,
        u64::from(m.fee_bps),
        u64::from(m.protocol_fee_share_bps),
    )
}

/// The quote `sell` must use (SPEC v0.5 §7.3 check 4) for a stored market state.
pub fn sell_quote_of(m: &MarketState, side: Side, amount_out: u64) -> Option<SellSplitQuote> {
    let (s, o) = side_reserves(m, side);
    quote_sell_split(
        amount_out,
        s,
        o,
        u64::from(m.fee_bps),
        u64::from(m.protocol_fee_share_bps),
    )
}

pub fn k_of(m: &MarketState) -> u128 {
    u128::from(m.y) * u128::from(m.n)
}

/// Largest net USDC `r` a holder of `held` side tokens can receive from `sell` (binary search over
/// `r`, the SPEC §3.2 off-chain helper). 0 if nothing can be sold.
pub fn max_sell_out(m: &MarketState, side: Side, held: u64) -> u64 {
    let (s, o) = side_reserves(m, side);
    let fee = u64::from(m.fee_bps);
    let ok = |r: u64| quote_sell(r, s, o, fee).is_some_and(|q| q.tokens_in <= held);
    let (mut lo, mut hi) = (0u64, o);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        if ok(mid) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo
}

/// Deterministic SplitMix64 for the random sequences.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform-ish in `lo..=hi`.
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        if hi <= lo {
            return lo;
        }
        let span = hi - lo;
        if span == u64::MAX {
            return self.next();
        }
        lo + self.next() % (span + 1)
    }

    pub fn side(&mut self) -> Side {
        if self.next() & 1 == 0 {
            Side::Yes
        } else {
            Side::No
        }
    }
}

impl Env {
    /// `new()` + `init_config` with the default args but `fee_bps` and **protocol share 0**: the
    /// v0.4 trading tests keep their exact numbers this way (SPEC v0.5 §7.4 "Test changes required":
    /// with share 0 the split quotes equal the old quotes). New tests use `ready_with`.
    pub fn ready_with_fee(fee_bps: u16) -> Self {
        Self::ready_with(fee_bps, 0)
    }

    /// `new()` + `init_config` with the default args but `fee_bps` and `protocol_fee_share_bps`.
    pub fn ready_with(fee_bps: u16, protocol_share_bps: u16) -> Self {
        let mut env = Self::new();
        let mut args = default_init_args();
        args.fee_bps = fee_bps;
        args.protocol_fee_share_bps = protocol_share_bps;
        assert_ok(
            &env.try_init_config(&args),
            "init_config (custom fee / share)",
        );
        env
    }

    /// `ready_with(fee, share)` + one market at `p_bps` seeded with `amount` by the admin.
    pub fn with_seeded_market_share(
        fee_bps: u16,
        share_bps: u16,
        p_bps: u16,
        amount: u64,
    ) -> (Self, MarketKeys, Wallet) {
        let mut env = Self::ready_with(fee_bps, share_bps);
        let mk = env.create_market_p(p_bps);
        let admin = env.seed_market(&mk, amount);
        (env, mk, admin)
    }

    /// Creates the next market with default args and `opening_p_bps = p_bps`.
    pub fn create_market_p(&mut self, p_bps: u16) -> MarketKeys {
        let id = self.config().next_market_id;
        let mut args = default_market_args(id);
        args.opening_p_bps = p_bps;
        self.create_market_args(&args)
    }

    /// Wallet for an existing keypair (USDC account with `usdc`, empty YES/NO/LP accounts of `mk`).
    pub fn wallet_for(&mut self, kp: Keypair, mk: &MarketKeys, usdc: u64) -> Wallet {
        let owner = kp.pubkey();
        let usdc = self.create_token_account(self.usdc_mint, owner, usdc);
        let (yes, no) = self.outcome_accounts(owner, mk);
        let lp = self.create_token_account(mk.lp_mint, owner, 0);
        Wallet {
            kp,
            usdc,
            yes,
            no,
            lp,
        }
    }

    pub fn new_wallet(&mut self, mk: &MarketKeys, usdc: u64) -> Wallet {
        let kp = self.funded_keypair();
        self.wallet_for(kp, mk, usdc)
    }

    pub fn admin_wallet(&mut self, mk: &MarketKeys, usdc: u64) -> Wallet {
        let kp = self.admin.insecure_clone();
        self.wallet_for(kp, mk, usdc)
    }

    // ---- clock ----

    /// Sets the clock to `unix_timestamp` (alias of `set_clock`, for readability).
    pub fn warp_to(&mut self, unix_timestamp: i64) {
        self.set_clock(unix_timestamp);
    }

    /// Sets the clock to exactly `Market.window_end` (the first second at which `now < window_end`
    /// is false).
    pub fn warp_to_window_end(&mut self, mk: &MarketKeys) {
        let end = self.market(mk).window_end;
        self.set_clock(end);
    }

    // ---- §7.3 transactions ----

    pub fn seed_with(
        &mut self,
        a: &SeedLiquidityAccounts,
        amount: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = seed_liquidity_ix(a, amount);
        self.send(&[ix], signers)
    }

    /// `seed_liquidity` signed by `w` (as `admin`) with `w`'s accounts.
    pub fn try_seed(&mut self, w: &Wallet, mk: &MarketKeys, amount: u64) -> TransactionResult {
        let a = SeedLiquidityAccounts::new(w.key(), mk, w);
        let kp = w.kp.insecure_clone();
        self.seed_with(&a, amount, &[&kp])
    }

    /// Seeds `mk` with `amount` by the admin (funded with exactly `amount` USDC) and returns the
    /// admin's wallet.
    pub fn seed_market(&mut self, mk: &MarketKeys, amount: u64) -> Wallet {
        let w = self.admin_wallet(mk, amount);
        assert_ok(&self.try_seed(&w, mk, amount), "seed_liquidity");
        self.check_invariants();
        w
    }

    /// `ready_with_fee(fee_bps)` + one market at `p_bps` seeded with `amount` by the admin.
    pub fn with_seeded_market(fee_bps: u16, p_bps: u16, amount: u64) -> (Self, MarketKeys, Wallet) {
        let mut env = Self::ready_with_fee(fee_bps);
        let mk = env.create_market_p(p_bps);
        let admin = env.seed_market(&mk, amount);
        (env, mk, admin)
    }

    pub fn add_with(
        &mut self,
        a: &AddLiquidityAccounts,
        amount: u64,
        min_shares: u64,
        max_yes_in: u64,
        max_no_in: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = add_liquidity_ix(a, amount, min_shares, max_yes_in, max_no_in);
        self.send(&[ix], signers)
    }

    pub fn try_add(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        amount: u64,
        min_shares: u64,
        max_yes_in: u64,
        max_no_in: u64,
    ) -> TransactionResult {
        let a = AddLiquidityAccounts::new(mk, w);
        let kp = w.kp.insecure_clone();
        self.add_with(&a, amount, min_shares, max_yes_in, max_no_in, &[&kp])
    }

    pub fn remove_with(
        &mut self,
        a: &RemoveLiquidityAccounts,
        shares: u64,
        min_yes_out: u64,
        min_no_out: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = remove_liquidity_ix(a, shares, min_yes_out, min_no_out);
        self.send(&[ix], signers)
    }

    pub fn try_remove(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        shares: u64,
        min_yes_out: u64,
        min_no_out: u64,
    ) -> TransactionResult {
        let a = RemoveLiquidityAccounts::new(mk, w);
        let kp = w.kp.insecure_clone();
        self.remove_with(&a, shares, min_yes_out, min_no_out, &[&kp])
    }

    pub fn buy_with(
        &mut self,
        a: &TradeAccounts,
        side: Side,
        amount_in: u64,
        min_out: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = buy_ix(a, side, amount_in, min_out);
        self.send(&[ix], signers)
    }

    pub fn try_buy(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        side: Side,
        amount_in: u64,
        min_out: u64,
    ) -> TransactionResult {
        let a = TradeAccounts::new(mk, w, side);
        let kp = w.kp.insecure_clone();
        self.buy_with(&a, side, amount_in, min_out, &[&kp])
    }

    pub fn sell_with(
        &mut self,
        a: &TradeAccounts,
        side: Side,
        amount_out: u64,
        max_in: u64,
        signers: &[&Keypair],
    ) -> TransactionResult {
        let ix = sell_ix(a, side, amount_out, max_in);
        self.send(&[ix], signers)
    }

    pub fn try_sell(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        side: Side,
        amount_out: u64,
        max_in: u64,
    ) -> TransactionResult {
        let a = TradeAccounts::new(mk, w, side);
        let kp = w.kp.insecure_clone();
        self.sell_with(&a, side, amount_out, max_in, &[&kp])
    }

    pub fn try_mint_set_w(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        amount: u64,
    ) -> TransactionResult {
        let t = w.trader();
        self.try_mint_set(&t, mk, w.yes, w.no, amount)
    }

    pub fn try_merge_set_w(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        amount: u64,
    ) -> TransactionResult {
        let t = w.trader();
        self.try_merge_set(&t, mk, w.yes, w.no, amount)
    }

    // ---- quotes from the stored Market state (SPEC §7.3: reserves come from Market only) ----

    /// v0.5 (§7.3 buy check 4): the split quote with `Market.fee_bps` and
    /// `Market.protocol_fee_share_bps` (equal to `quote_buy` when the share is 0).
    pub fn quote_buy_now(
        &self,
        mk: &MarketKeys,
        side: Side,
        amount_in: u64,
    ) -> Option<BuySplitQuote> {
        buy_quote_of(&self.market(mk), side, amount_in)
    }

    /// v0.5 (§7.3 sell check 4): the split quote.
    pub fn quote_sell_now(
        &self,
        mk: &MarketKeys,
        side: Side,
        amount_out: u64,
    ) -> Option<SellSplitQuote> {
        sell_quote_of(&self.market(mk), side, amount_out)
    }

    pub fn quote_add_now(&self, mk: &MarketKeys, amount: u64) -> Option<AddLiquidityQuote> {
        let m = self.market(mk);
        quote_add_liquidity(amount, m.y, m.n, m.total_shares)
    }

    pub fn quote_remove_now(&self, mk: &MarketKeys, shares: u64) -> Option<RemoveLiquidityQuote> {
        let m = self.market(mk);
        quote_remove_liquidity(shares, m.y, m.n, m.total_shares)
    }

    // ---- snapshots ----

    pub fn wallet_snap(&self, w: &Wallet) -> WalletSnap {
        WalletSnap {
            usdc: self.balance(&w.usdc),
            yes: self.balance(&w.yes),
            no: self.balance(&w.no),
            lp: self.balance(&w.lp),
        }
    }

    pub fn pool_snap(&self, mk: &MarketKeys) -> PoolSnap {
        PoolSnap {
            vault: self.balance(&mk.vault),
            yes_supply: self.supply(&mk.yes_mint),
            no_supply: self.supply(&mk.no_mint),
            lp_supply: self.supply(&mk.lp_mint),
            pool_yes: self.balance(&mk.pool_yes),
            pool_no: self.balance(&mk.pool_no),
            lp_locked: if self.exists(&mk.lp_locked) {
                Some(self.balance(&mk.lp_locked))
            } else {
                None
            },
            fee_vault: self.balance(&fee_vault_pda().0),
            market: self.market(mk),
            config_raw: self.raw_data(&config_pda().0),
        }
    }

    // ---- direct state edits ----

    /// Rewrites `Config.fee_bps` in place, standing in for a future fee-update instruction
    /// (SPEC §3: changing the config fee must not change existing markets).
    pub fn set_config_fee_bps(&mut self, fee_bps: u16) {
        let key = config_pda().0;
        let mut acc = self.account(&key);
        let mut c = ConfigState::deserialize(&mut &acc.data[8..]).expect("decode Config");
        c.fee_bps = fee_bps;
        let enc = borsh::to_vec(&c).unwrap();
        acc.data[8..8 + enc.len()].copy_from_slice(&enc);
        self.svm.set_account(key, acc).unwrap();
        assert_eq!(self.config().fee_bps, fee_bps);
    }

    /// Moves `amount` tokens from `from` (owned by `owner`) with the SPL Token program directly.
    pub fn spl_transfer(&mut self, from: Address, to: Address, owner: &Keypair, amount: u64) {
        let ix = spl_transfer_ix(from, to, owner.pubkey(), amount);
        assert_ok(&self.send(&[ix], &[owner]), "direct SPL transfer");
    }

    // ---- §7.3 invariants ----

    /// A market is seeded once its `lp_locked` account exists.
    pub fn is_seeded(&self, mk: &MarketKeys) -> bool {
        self.exists(&mk.lp_locked)
    }

    /// §7.3: `lp_locked ≥ MIN_LIQUIDITY` always from seeding on; `== MIN_LIQUIDITY` when nobody acts
    /// outside the program (`strict`). Anyone may SPL-transfer LP into it (a gift to the pool), so
    /// after outside actions only `≥` holds.
    pub fn check_lp_locked(&self, mk: &MarketKeys, strict: bool) {
        let li = self.token_info(&mk.lp_locked);
        assert_eq!(li.mint, mk.lp_mint, "market {}: lp_locked mint", mk.id);
        assert_eq!(li.owner, mk.market, "market {}: lp_locked owner", mk.id);
        if strict {
            assert_eq!(
                li.amount, MIN_LIQUIDITY,
                "market {}: lp_locked must hold exactly MIN_LIQUIDITY",
                mk.id
            );
        } else {
            assert!(
                li.amount >= MIN_LIQUIDITY,
                "market {}: lp_locked {} < MIN_LIQUIDITY",
                mk.id,
                li.amount
            );
        }
    }

    fn check_reserves_positive(&self, mk: &MarketKeys, m: &MarketState) {
        assert!(
            m.y > 0 && m.n > 0,
            "§8.9 market {}: reserves must stay > 0 (y {}, n {})",
            mk.id,
            m.y,
            m.n
        );
        assert!(
            m.total_shares >= MIN_LIQUIDITY,
            "§8.9 market {}: total_shares {} < MIN_LIQUIDITY",
            mk.id,
            m.total_shares
        );
    }

    /// §7.3 strict form (nobody acted outside the program): pool_yes == y, pool_no == n,
    /// LP supply == total_shares, lp_locked == MIN_LIQUIDITY, y > 0, n > 0, total_shares ≥ MIN.
    pub fn check_pool_strict(&self, mk: &MarketKeys) {
        let m = self.market(mk);
        assert_eq!(
            self.balance(&mk.pool_yes),
            m.y,
            "§8.2 market {}: pool_yes != Market.y",
            mk.id
        );
        assert_eq!(
            self.balance(&mk.pool_no),
            m.n,
            "§8.2 market {}: pool_no != Market.n",
            mk.id
        );
        assert_eq!(
            self.supply(&mk.lp_mint),
            m.total_shares,
            "market {}: LP supply != total_shares",
            mk.id
        );
        self.check_lp_locked(mk, true);
        self.check_reserves_positive(mk, &m);
    }

    /// Relaxed form after donations or holder burns, or after a pool / vault / `lp_locked` account was
    /// passed as a destination (§7.3): pools cover the reserves, LP supply never exceeds
    /// total_shares, `lp_locked ≥ MIN_LIQUIDITY`.
    pub fn check_pool_relaxed(&self, mk: &MarketKeys) {
        let m = self.market(mk);
        assert!(
            self.balance(&mk.pool_yes) >= m.y,
            "§8.2 market {}: pool_yes < Market.y",
            mk.id
        );
        assert!(
            self.balance(&mk.pool_no) >= m.n,
            "§8.2 market {}: pool_no < Market.n",
            mk.id
        );
        assert!(
            self.supply(&mk.lp_mint) <= m.total_shares,
            "market {}: LP supply > total_shares",
            mk.id
        );
        self.check_lp_locked(mk, false);
        self.check_reserves_positive(mk, &m);
    }
}

// ---- §7.3 "do and verify every Effect" helpers ----

impl Env {
    /// Strict invariants, or the relaxed ones once a test acted outside the program.
    pub fn check_after_step(&self) {
        if self.outside_actions {
            self.check_solvency_relaxed();
        } else {
            self.check_invariants();
        }
    }

    /// A rejected instruction must leave the market, its accounts and the wallet unchanged.
    #[track_caller]
    pub fn assert_unchanged(&self, mk: &MarketKeys, w: &Wallet, pool: &PoolSnap, ws: &WalletSnap) {
        assert_eq!(
            &self.pool_snap(mk),
            pool,
            "rejected: pool / market unchanged"
        );
        assert_eq!(&self.wallet_snap(w), ws, "rejected: wallet unchanged");
        self.check_after_step();
    }

    /// Checks every Effect of `add_liquidity(amount, ..)` by `w` given the snapshots before.
    #[track_caller]
    pub fn verify_add(
        &self,
        mk: &MarketKeys,
        w: &Wallet,
        pool: &PoolSnap,
        ws: &WalletSnap,
        amount: u64,
    ) -> AddLiquidityQuote {
        let m0 = &pool.market;
        let q = quote_add_liquidity(amount, m0.y, m0.n, m0.total_shares)
            .expect("test bug: expected add quote");
        let after = self.pool_snap(mk);
        let aw = self.wallet_snap(w);
        assert_eq!(aw.usdc, ws.usdc - amount, "add: user USDC - amount");
        assert_eq!(aw.yes, ws.yes + q.yes_returned, "add: yes_returned to user");
        assert_eq!(aw.no, ws.no + q.no_returned, "add: no_returned to user");
        assert_eq!(aw.lp, ws.lp + q.shares, "add: shares to user_lp");
        assert_eq!(after.vault, pool.vault + amount, "add: vault + amount");
        assert_eq!(
            after.yes_supply,
            pool.yes_supply + amount,
            "add: YES supply"
        );
        assert_eq!(after.no_supply, pool.no_supply + amount, "add: NO supply");
        assert_eq!(after.pool_yes, pool.pool_yes + q.add_yes, "add: pool_yes");
        assert_eq!(after.pool_no, pool.pool_no + q.add_no, "add: pool_no");
        assert_eq!(after.lp_supply, pool.lp_supply + q.shares, "add: LP supply");
        assert_eq!(after.lp_locked, pool.lp_locked, "add: lp_locked unchanged");
        let mut expected = m0.clone();
        expected.y = m0.y + q.add_yes;
        expected.n = m0.n + q.add_no;
        expected.total_shares = m0.total_shares + q.shares;
        assert_eq!(after.market, expected, "add: Market fields");
        assert_eq!(after.config_raw, pool.config_raw, "add: Config unchanged");
        assert!(k_of(&after.market) >= k_of(m0), "§8.3 k decreased in add");
        assert_per_share_not_decreased(m0, &after.market, "add");
        q
    }

    /// Checks every Effect of `remove_liquidity(shares, ..)` by `w`.
    #[track_caller]
    pub fn verify_remove(
        &self,
        mk: &MarketKeys,
        w: &Wallet,
        pool: &PoolSnap,
        ws: &WalletSnap,
        shares: u64,
    ) -> RemoveLiquidityQuote {
        let m0 = &pool.market;
        let q = quote_remove_liquidity(shares, m0.y, m0.n, m0.total_shares)
            .expect("test bug: expected remove quote");
        let after = self.pool_snap(mk);
        let aw = self.wallet_snap(w);
        assert_eq!(aw.usdc, ws.usdc, "remove: no USDC moves");
        assert_eq!(aw.yes, ws.yes + q.yes_out, "remove: yes_out to user");
        assert_eq!(aw.no, ws.no + q.no_out, "remove: no_out to user");
        assert_eq!(aw.lp, ws.lp - shares, "remove: LP burned");
        assert_eq!(after.vault, pool.vault, "remove: vault unchanged");
        assert_eq!(
            after.yes_supply, pool.yes_supply,
            "remove: YES supply unchanged"
        );
        assert_eq!(
            after.no_supply, pool.no_supply,
            "remove: NO supply unchanged"
        );
        assert_eq!(
            after.pool_yes,
            pool.pool_yes - q.yes_out,
            "remove: pool_yes"
        );
        assert_eq!(after.pool_no, pool.pool_no - q.no_out, "remove: pool_no");
        assert_eq!(
            after.lp_supply,
            pool.lp_supply - shares,
            "remove: LP supply"
        );
        assert_eq!(
            after.lp_locked, pool.lp_locked,
            "remove: lp_locked unchanged"
        );
        let mut expected = m0.clone();
        expected.y = m0.y - q.yes_out;
        expected.n = m0.n - q.no_out;
        expected.total_shares = m0.total_shares - shares;
        assert_eq!(after.market, expected, "remove: Market fields");
        assert_eq!(
            after.config_raw, pool.config_raw,
            "remove: Config unchanged"
        );
        assert_per_share_not_decreased(m0, &after.market, "remove");
        q
    }

    /// Checks every Effect of `buy(side, amount_in, _)` by `w` (user_outcome = `w`'s side account),
    /// SPEC v0.5 §7.3: `protocol_fee` to the fee vault, `amount_in - protocol_fee` into the vault.
    #[track_caller]
    pub fn verify_buy(
        &self,
        mk: &MarketKeys,
        w: &Wallet,
        pool: &PoolSnap,
        ws: &WalletSnap,
        side: Side,
        amount_in: u64,
    ) -> BuySplitQuote {
        let m0 = &pool.market;
        let (s0, o0) = side_reserves(m0, side);
        let q = buy_quote_of(m0, side, amount_in).expect("test bug: expected buy quote");
        let pf = q.protocol_fee;
        let net = amount_in - pf;
        let after = self.pool_snap(mk);
        let aw = self.wallet_snap(w);
        assert_eq!(aw.usdc, ws.usdc - amount_in, "buy: user USDC - amount_in");
        let (got, other_held) = match side {
            Side::Yes => ((aw.yes, ws.yes), (aw.no, ws.no)),
            Side::No => ((aw.no, ws.no), (aw.yes, ws.yes)),
        };
        assert_eq!(got.0, got.1 + q.out, "buy: user + out");
        assert_eq!(
            other_held.0, other_held.1,
            "buy: other side of user unchanged"
        );
        assert_eq!(aw.lp, ws.lp, "buy: user LP unchanged");
        assert_eq!(
            after.fee_vault,
            pool.fee_vault + pf,
            "§7.3 buy: fee_vault + protocol_fee"
        );
        assert_eq!(
            after.vault,
            pool.vault + net,
            "buy: vault + (amount_in - protocol_fee)"
        );
        assert_eq!(after.yes_supply, pool.yes_supply + net, "buy: YES supply");
        assert_eq!(after.no_supply, pool.no_supply + net, "buy: NO supply");
        let (side_pool, other_pool, side_pool0, other_pool0) = match side {
            Side::Yes => (after.pool_yes, after.pool_no, pool.pool_yes, pool.pool_no),
            Side::No => (after.pool_no, after.pool_yes, pool.pool_no, pool.pool_yes),
        };
        assert_eq!(side_pool, side_pool0 + net - q.out, "buy: side pool");
        assert_eq!(other_pool, other_pool0 + net, "buy: other pool");
        assert_eq!(s0 + net - q.out, q.new_reserve_bought, "§3.4 buy identity");
        assert_eq!(o0 + net, q.new_reserve_other, "§3.4 buy identity");
        assert_eq!(after.lp_supply, pool.lp_supply, "buy: LP supply unchanged");
        assert_eq!(after.lp_locked, pool.lp_locked, "buy: lp_locked unchanged");
        let expected = with_side_reserves(m0, side, q.new_reserve_bought, q.new_reserve_other);
        assert_eq!(after.market, expected, "buy: Market fields");
        assert_eq!(after.config_raw, pool.config_raw, "buy: Config unchanged");
        assert!(k_of(&after.market) >= k_of(m0), "§8.3 k decreased in buy");
        q
    }

    /// Checks every Effect of `sell(side, amount_out, _)` by `w` (paying from `w`'s side account,
    /// USDC to `w.usdc`), SPEC v0.5 §7.3: `amount_out + protocol_fee` sets burned and out of the
    /// vault, `protocol_fee` to the fee vault.
    #[track_caller]
    pub fn verify_sell(
        &self,
        mk: &MarketKeys,
        w: &Wallet,
        pool: &PoolSnap,
        ws: &WalletSnap,
        side: Side,
        amount_out: u64,
    ) -> SellSplitQuote {
        let m0 = &pool.market;
        let (s0, o0) = side_reserves(m0, side);
        let q = sell_quote_of(m0, side, amount_out).expect("test bug: expected sell quote");
        let pf = q.protocol_fee;
        let burned = amount_out + pf;
        let after = self.pool_snap(mk);
        let aw = self.wallet_snap(w);
        assert_eq!(
            aw.usdc,
            ws.usdc + amount_out,
            "sell: user + amount_out USDC"
        );
        let (paid, other_held) = match side {
            Side::Yes => ((aw.yes, ws.yes), (aw.no, ws.no)),
            Side::No => ((aw.no, ws.no), (aw.yes, ws.yes)),
        };
        assert_eq!(paid.0, paid.1 - q.tokens_in, "sell: user - tokens_in");
        assert_eq!(
            other_held.0, other_held.1,
            "sell: other side of user unchanged"
        );
        assert_eq!(aw.lp, ws.lp, "sell: user LP unchanged");
        assert_eq!(
            after.fee_vault,
            pool.fee_vault + pf,
            "§7.3 sell: fee_vault + protocol_fee"
        );
        assert_eq!(after.vault, pool.vault - burned, "sell: vault - (r + pf)");
        assert_eq!(
            after.yes_supply,
            pool.yes_supply - burned,
            "sell: YES supply"
        );
        assert_eq!(after.no_supply, pool.no_supply - burned, "sell: NO supply");
        let (side_pool, other_pool, side_pool0, other_pool0) = match side {
            Side::Yes => (after.pool_yes, after.pool_no, pool.pool_yes, pool.pool_no),
            Side::No => (after.pool_no, after.pool_yes, pool.pool_no, pool.pool_yes),
        };
        assert_eq!(
            side_pool,
            side_pool0 + q.tokens_in - burned,
            "sell: side pool"
        );
        assert_eq!(other_pool, other_pool0 - burned, "sell: other pool");
        assert_eq!(
            s0 + q.tokens_in - burned,
            q.new_reserve_sold,
            "§3.4 sell identity"
        );
        assert_eq!(o0 - burned, q.new_reserve_other, "§3.4 sell identity");
        assert_eq!(after.lp_supply, pool.lp_supply, "sell: LP supply unchanged");
        assert_eq!(after.lp_locked, pool.lp_locked, "sell: lp_locked unchanged");
        let expected = with_side_reserves(m0, side, q.new_reserve_sold, q.new_reserve_other);
        assert_eq!(after.market, expected, "sell: Market fields");
        assert_eq!(after.config_raw, pool.config_raw, "sell: Config unchanged");
        assert!(k_of(&after.market) >= k_of(m0), "§8.3 k decreased in sell");
        q
    }

    #[track_caller]
    pub fn do_add(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        amount: u64,
        min_shares: u64,
        max_yes_in: u64,
        max_no_in: u64,
    ) -> AddLiquidityQuote {
        let (pool, ws) = (self.pool_snap(mk), self.wallet_snap(w));
        assert_ok(
            &self.try_add(w, mk, amount, min_shares, max_yes_in, max_no_in),
            &format!("add_liquidity({amount}, {min_shares}, {max_yes_in}, {max_no_in})"),
        );
        let q = self.verify_add(mk, w, &pool, &ws, amount);
        self.check_after_step();
        q
    }

    #[track_caller]
    pub fn do_remove(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        shares: u64,
        min_yes_out: u64,
        min_no_out: u64,
    ) -> RemoveLiquidityQuote {
        let (pool, ws) = (self.pool_snap(mk), self.wallet_snap(w));
        assert_ok(
            &self.try_remove(w, mk, shares, min_yes_out, min_no_out),
            &format!("remove_liquidity({shares}, {min_yes_out}, {min_no_out})"),
        );
        let q = self.verify_remove(mk, w, &pool, &ws, shares);
        self.check_after_step();
        q
    }

    #[track_caller]
    pub fn do_buy(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        side: Side,
        amount_in: u64,
        min_out: u64,
    ) -> BuySplitQuote {
        let (pool, ws) = (self.pool_snap(mk), self.wallet_snap(w));
        assert_ok(
            &self.try_buy(w, mk, side, amount_in, min_out),
            &format!("buy({side:?}, {amount_in}, {min_out})"),
        );
        let q = self.verify_buy(mk, w, &pool, &ws, side, amount_in);
        self.check_after_step();
        q
    }

    #[track_caller]
    pub fn do_sell(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        side: Side,
        amount_out: u64,
        max_in: u64,
    ) -> SellSplitQuote {
        let (pool, ws) = (self.pool_snap(mk), self.wallet_snap(w));
        assert_ok(
            &self.try_sell(w, mk, side, amount_out, max_in),
            &format!("sell({side:?}, {amount_out}, {max_in})"),
        );
        let q = self.verify_sell(mk, w, &pool, &ws, side, amount_out);
        self.check_after_step();
        q
    }

    /// Mints `amount` complete sets for `w` (asserts success).
    pub fn do_mint_set(&mut self, w: &Wallet, mk: &MarketKeys, amount: u64) {
        assert_ok(&self.try_mint_set_w(w, mk, amount), "mint_set");
        self.check_after_step();
    }

    /// Turns everything `w` holds in `mk` back into USDC as far as possible: removes all LP (if the
    /// quote allows), merges matching pairs, sells the rest (largest affordable `r`), repeated.
    /// Uses only program instructions; leftover dust stays with the wallet.
    pub fn liquidate(&mut self, w: &Wallet, mk: &MarketKeys) {
        let lp = self.balance(&w.lp);
        if lp > 0 && self.quote_remove_now(mk, lp).is_some() {
            self.do_remove(w, mk, lp, 0, 0);
        }
        if self.market(mk).status == MarketStatus::Finalized {
            // v0.5: after finalisation pairs and singles are turned into USDC with `redeem`.
            self.redeem_all(w, mk);
            return;
        }
        let trading = {
            let m = self.market(mk);
            let now = self.svm.get_sysvar::<Clock>().unix_timestamp;
            m.status == MarketStatus::Trading && now < m.window_end && !self.config().paused
        };
        for _ in 0..4 {
            let pairs = self.balance(&w.yes).min(self.balance(&w.no));
            if pairs > 0 {
                assert_ok(&self.try_merge_set_w(w, mk, pairs), "liquidate: merge");
                self.check_after_step();
            }
            if !trading {
                break;
            }
            for side in [Side::Yes, Side::No] {
                let held = self.balance(&w.outcome(side));
                let r = max_sell_out(&self.market(mk), side, held);
                if r > 0 {
                    self.do_sell(w, mk, side, r, held);
                }
            }
        }
    }
}

/// §8.10: reserves per share (`y / total_shares`, `n / total_shares`) never decrease.
#[track_caller]
pub fn assert_per_share_not_decreased(before: &MarketState, after: &MarketState, ctx: &str) {
    let ts0 = u128::from(before.total_shares);
    let ts1 = u128::from(after.total_shares);
    assert!(
        u128::from(after.y) * ts0 >= u128::from(before.y) * ts1,
        "§8.10 {ctx}: YES per share decreased ({}/{} -> {}/{})",
        before.y,
        before.total_shares,
        after.y,
        after.total_shares
    );
    assert!(
        u128::from(after.n) * ts0 >= u128::from(before.n) * ts1,
        "§8.10 {ctx}: NO per share decreased ({}/{} -> {}/{})",
        before.n,
        before.total_shares,
        after.n,
        after.total_shares
    );
}

// =============================================================================================
// SPEC v0.5 §5 / §7.4: resolution, payouts, treasury
// =============================================================================================

pub fn bond_escrow_pda(market: &Address) -> (Address, u8) {
    pda(&[BOND_ESCROW_SEED, market.as_ref()])
}

/// The 175-byte oracle report of SPEC §5.1 (all integers little-endian).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub domain_tag: [u8; 16],
    pub program_id: [u8; 32],
    pub market: [u8; 32],
    pub market_id: u64,
    pub source_id: u16,
    pub rules_hash: [u8; 32],
    /// `0` = YES, `1` = NO, `2` = VOID (raw byte so invalid values can be tested).
    pub outcome: u8,
    pub value_mm: u32,
    pub observed_until: i64,
    pub raw_data_hash: [u8; 32],
    pub nonce: u64,
}

pub const OUTCOME_YES: u8 = 0;
pub const OUTCOME_NO: u8 = 1;
pub const OUTCOME_VOID: u8 = 2;

impl Report {
    pub fn to_bytes(&self) -> [u8; REPORT_LEN] {
        let mut b = [0u8; REPORT_LEN];
        b[0..16].copy_from_slice(&self.domain_tag);
        b[16..48].copy_from_slice(&self.program_id);
        b[48..80].copy_from_slice(&self.market);
        b[80..88].copy_from_slice(&self.market_id.to_le_bytes());
        b[88..90].copy_from_slice(&self.source_id.to_le_bytes());
        b[90..122].copy_from_slice(&self.rules_hash);
        b[122] = self.outcome;
        b[123..127].copy_from_slice(&self.value_mm.to_le_bytes());
        b[127..135].copy_from_slice(&self.observed_until.to_le_bytes());
        b[135..167].copy_from_slice(&self.raw_data_hash);
        b[167..175].copy_from_slice(&self.nonce.to_le_bytes());
        b
    }

    pub fn outcome_enum(&self) -> Outcome {
        match self.outcome {
            OUTCOME_YES => Outcome::Yes,
            OUTCOME_NO => Outcome::No,
            _ => Outcome::Void,
        }
    }
}

/// `raw_data_hash` of SPEC §6.3 for a list of `(YYYY-MM-DD, mm)` days.
pub fn raw_data_hash(source_id: u16, rules_hash: &[u8; 32], days: &[(&str, u32)]) -> [u8; 32] {
    let hex: String = rules_hash.iter().map(|b| format!("{b:02x}")).collect();
    let mut t = format!("POWOBS/1\nsource_id={source_id}\nrules_hash={hex}\n");
    for (d, v) in days {
        t.push_str(&format!("{d},{v}\n"));
    }
    sha256(t.as_bytes())
}

/// One signature entry of an ed25519 precompile instruction (layout of the native
/// `Ed25519SignatureOffsets`: seven u16 LE fields).
#[derive(Clone, Debug)]
pub struct SigEntry {
    pub pubkey: [u8; 32],
    pub signature: [u8; 64],
    /// Message bytes stored in this instruction for this entry.
    pub message: Vec<u8>,
    pub signature_instruction_index: u16,
    pub public_key_instruction_index: u16,
    pub message_instruction_index: u16,
    /// Overrides `message_data_size` (the data still holds `message`).
    pub message_size: Option<u16>,
}

impl SigEntry {
    /// A valid signature by `kp` over `msg`, all indices `u16::MAX` (data in the same instruction).
    pub fn signed(kp: &Keypair, msg: &[u8]) -> Self {
        let sig = kp.sign_message(msg);
        let mut signature = [0u8; 64];
        signature.copy_from_slice(sig.as_ref());
        Self {
            pubkey: kp.pubkey().to_bytes(),
            signature,
            message: msg.to_vec(),
            signature_instruction_index: u16::MAX,
            public_key_instruction_index: u16::MAX,
            message_instruction_index: u16::MAX,
            message_size: None,
        }
    }
}

const ED25519_OFFSETS_LEN: usize = 14;
const ED25519_HEADER_LEN: usize = 2;

fn push_offsets(d: &mut Vec<u8>, fields: [u16; 7]) {
    for f in fields {
        d.extend_from_slice(&f.to_le_bytes());
    }
}

/// An ed25519 precompile instruction with one data block (pubkey, signature, message) per entry.
pub fn ed25519_ix(entries: &[SigEntry]) -> Instruction {
    let n = entries.len();
    let mut d = vec![n as u8, 0u8];
    let mut cursor = ED25519_HEADER_LEN + ED25519_OFFSETS_LEN * n;
    let mut blocks = Vec::new();
    for e in entries {
        let pk_off = cursor;
        let sig_off = pk_off + 32;
        let msg_off = sig_off + 64;
        cursor = msg_off + e.message.len();
        push_offsets(
            &mut d,
            [
                sig_off as u16,
                e.signature_instruction_index,
                pk_off as u16,
                e.public_key_instruction_index,
                msg_off as u16,
                e.message_size.unwrap_or(e.message.len() as u16),
                e.message_instruction_index,
            ],
        );
        blocks.extend_from_slice(&e.pubkey);
        blocks.extend_from_slice(&e.signature);
        blocks.extend_from_slice(&e.message);
    }
    d.extend_from_slice(&blocks);
    Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data: d,
    }
}

/// The preferred shape (SPEC §5.1): one ed25519 instruction, the message stored once, one signature
/// per keypair.
pub fn ed25519_ix_shared(kps: &[&Keypair], msg: &[u8]) -> Instruction {
    let n = kps.len();
    let mut d = vec![n as u8, 0u8];
    let msg_off = ED25519_HEADER_LEN + ED25519_OFFSETS_LEN * n;
    let mut cursor = msg_off + msg.len();
    let mut blocks = msg.to_vec();
    for kp in kps {
        let pk_off = cursor;
        let sig_off = pk_off + 32;
        cursor = sig_off + 64;
        push_offsets(
            &mut d,
            [
                sig_off as u16,
                u16::MAX,
                pk_off as u16,
                u16::MAX,
                msg_off as u16,
                msg.len() as u16,
                u16::MAX,
            ],
        );
        blocks.extend_from_slice(kp.pubkey().as_ref());
        blocks.extend_from_slice(kp.sign_message(msg).as_ref());
    }
    d.extend_from_slice(&blocks);
    Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data: d,
    }
}

// ---- builders ----

#[derive(Clone, Debug)]
pub struct ProposeAccounts {
    pub proposer: Address,
    pub proposer_signs: bool,
    pub config: Address,
    pub market: Address,
    pub instructions_sysvar: Address,
}

impl ProposeAccounts {
    pub fn new(proposer: Address, keys: &MarketKeys) -> Self {
        Self {
            proposer,
            proposer_signs: true,
            config: config_pda().0,
            market: keys.market,
            instructions_sysvar: INSTRUCTIONS_SYSVAR_ID,
        }
    }
}

pub fn propose_resolution_ix(a: &ProposeAccounts, report: &[u8; REPORT_LEN]) -> Instruction {
    anchor_ix(
        "propose_resolution",
        report,
        vec![
            signer_w(a.proposer, a.proposer_signs),
            w(a.config),
            w(a.market),
            ro(a.instructions_sysvar),
        ],
    )
}

/// `propose_resolution` with raw argument bytes (to test other report lengths).
pub fn propose_resolution_ix_raw(a: &ProposeAccounts, raw: &[u8]) -> Instruction {
    let mut data = ix_discriminator("propose_resolution").to_vec();
    data.extend_from_slice(raw);
    Instruction {
        program_id: PROGRAM_ID,
        accounts: vec![
            signer_w(a.proposer, a.proposer_signs),
            w(a.config),
            w(a.market),
            ro(a.instructions_sysvar),
        ],
        data,
    }
}

#[derive(Clone, Debug)]
pub struct DisputeAccounts {
    pub disputer: Address,
    pub disputer_signs: bool,
    pub config: Address,
    pub market: Address,
    pub bond_escrow: Address,
    pub usdc_mint: Address,
    pub disputer_usdc: Address,
    pub token_program: Address,
    pub system_program: Address,
}

impl DisputeAccounts {
    pub fn new(
        disputer: Address,
        disputer_usdc: Address,
        usdc_mint: Address,
        keys: &MarketKeys,
    ) -> Self {
        Self {
            disputer,
            disputer_signs: true,
            config: config_pda().0,
            market: keys.market,
            bond_escrow: keys.bond_escrow,
            usdc_mint,
            disputer_usdc,
            token_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
    }
}

pub fn dispute_ix(a: &DisputeAccounts) -> Instruction {
    anchor_ix(
        "dispute",
        &(),
        vec![
            signer_w(a.disputer, a.disputer_signs),
            w(a.config),
            w(a.market),
            w(a.bond_escrow),
            w(a.usdc_mint),
            w(a.disputer_usdc),
            ro(a.token_program),
            ro(a.system_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct AdminResolveAccounts {
    pub admin: Address,
    pub admin_signs: bool,
    pub config: Address,
    pub market: Address,
    pub bond_escrow: Address,
    pub fee_vault: Address,
    pub disputer_usdc: Address,
    pub token_program: Address,
}

impl AdminResolveAccounts {
    pub fn new(admin: Address, keys: &MarketKeys, disputer_usdc: Address) -> Self {
        Self {
            admin,
            admin_signs: true,
            config: config_pda().0,
            market: keys.market,
            bond_escrow: keys.bond_escrow,
            fee_vault: fee_vault_pda().0,
            disputer_usdc,
            token_program: TOKEN_PROGRAM_ID,
        }
    }

    fn metas(&self) -> Vec<AccountMeta> {
        vec![
            signer_w(self.admin, self.admin_signs),
            w(self.config),
            w(self.market),
            w(self.bond_escrow),
            w(self.fee_vault),
            w(self.disputer_usdc),
            ro(self.token_program),
        ]
    }
}

pub fn admin_resolve_ix(a: &AdminResolveAccounts, outcome: Outcome) -> Instruction {
    anchor_ix("admin_resolve", &outcome, a.metas())
}

pub fn admin_resolve_ix_raw(a: &AdminResolveAccounts, outcome_byte: u8) -> Instruction {
    anchor_ix("admin_resolve", &outcome_byte, a.metas())
}

pub fn finalize_ix(market: Address) -> Instruction {
    anchor_ix("finalize", &(), vec![w(market)])
}

pub fn void_market_ix(caller: Address, caller_signs: bool, market: Address) -> Instruction {
    anchor_ix(
        "void_market",
        &(),
        vec![signer_w(caller, caller_signs), w(market)],
    )
}

/// SPEC v0.13 §7.5 `void_stale_dispute()`: accounts in the spec's order (same as `admin_resolve`
/// without `disputer_usdc`): caller, config, market, bond_escrow, fee_vault, token_program. The
/// forfeited bond goes to the treasury `["fees"]`.
#[derive(Clone, Debug)]
pub struct VoidStaleAccounts {
    pub caller: Address,
    pub caller_signs: bool,
    pub config: Address,
    pub market: Address,
    pub bond_escrow: Address,
    pub fee_vault: Address,
    pub token_program: Address,
}

impl VoidStaleAccounts {
    pub fn new(caller: Address, keys: &MarketKeys) -> Self {
        Self {
            caller,
            caller_signs: true,
            config: config_pda().0,
            market: keys.market,
            bond_escrow: keys.bond_escrow,
            fee_vault: fee_vault_pda().0,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn void_stale_dispute_ix(a: &VoidStaleAccounts) -> Instruction {
    anchor_ix(
        "void_stale_dispute",
        &(),
        vec![
            signer_w(a.caller, a.caller_signs),
            w(a.config),
            w(a.market),
            w(a.bond_escrow),
            w(a.fee_vault),
            ro(a.token_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct RedeemAccounts {
    pub user: Address,
    pub user_signs: bool,
    pub market: Address,
    pub yes_mint: Address,
    pub no_mint: Address,
    pub vault: Address,
    pub user_yes: Address,
    pub user_no: Address,
    pub user_usdc: Address,
    pub token_program: Address,
}

impl RedeemAccounts {
    pub fn new(keys: &MarketKeys, w: &Wallet) -> Self {
        Self {
            user: w.key(),
            user_signs: true,
            market: keys.market,
            yes_mint: keys.yes_mint,
            no_mint: keys.no_mint,
            vault: keys.vault,
            user_yes: w.yes,
            user_no: w.no,
            user_usdc: w.usdc,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn redeem_ix(a: &RedeemAccounts, yes_amount: u64, no_amount: u64) -> Instruction {
    anchor_ix(
        "redeem",
        &(yes_amount, no_amount),
        vec![
            signer_w(a.user, a.user_signs),
            w(a.market),
            w(a.yes_mint),
            w(a.no_mint),
            w(a.vault),
            w(a.user_yes),
            w(a.user_no),
            w(a.user_usdc),
            ro(a.token_program),
        ],
    )
}

#[derive(Clone, Debug)]
pub struct WithdrawAccounts {
    pub admin: Address,
    pub admin_signs: bool,
    pub config: Address,
    pub fee_vault: Address,
    pub destination: Address,
    pub token_program: Address,
}

impl WithdrawAccounts {
    pub fn new(admin: Address, destination: Address) -> Self {
        Self {
            admin,
            admin_signs: true,
            config: config_pda().0,
            fee_vault: fee_vault_pda().0,
            destination,
            token_program: TOKEN_PROGRAM_ID,
        }
    }
}

pub fn withdraw_treasury_ix(a: &WithdrawAccounts, amount: u64) -> Instruction {
    anchor_ix(
        "withdraw_treasury",
        &amount,
        vec![
            signer_w(a.admin, a.admin_signs),
            w(a.config),
            w(a.fee_vault),
            w(a.destination),
            ro(a.token_program),
        ],
    )
}

/// Redeem payout of SPEC §2 / §7.4.
pub fn payout(outcome: Outcome, yes_amount: u64, no_amount: u64) -> u64 {
    match outcome {
        Outcome::Yes => yes_amount,
        Outcome::No => no_amount,
        Outcome::Void => yes_amount / 2 + no_amount / 2,
    }
}

impl Env {
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn fee_vault_balance(&self) -> u64 {
        self.balance(&fee_vault_pda().0)
    }

    /// A report for `mk` with every field matching the stored market.
    pub fn report(
        &self,
        mk: &MarketKeys,
        outcome: u8,
        value_mm: u32,
        observed_until: i64,
        nonce: u64,
    ) -> Report {
        let m = self.market(mk);
        Report {
            domain_tag: *REPORT_DOMAIN_TAG,
            program_id: PROGRAM_ID.to_bytes(),
            market: mk.market.to_bytes(),
            market_id: m.market_id,
            source_id: m.source_id,
            rules_hash: m.rules_hash,
            outcome,
            value_mm,
            observed_until,
            raw_data_hash: raw_data_hash(
                m.source_id,
                &m.rules_hash,
                &[
                    ("2027-01-10", value_mm / 2),
                    ("2027-01-11", value_mm - value_mm / 2),
                ],
            ),
            nonce,
        }
    }

    /// Valid YES report: `value_mm = threshold_mm`, `observed_until = now`, nonce 1.
    pub fn yes_report(&self, mk: &MarketKeys) -> Report {
        let t = self.market(mk).threshold_mm;
        self.report(mk, OUTCOME_YES, t, self.now(), 1)
    }

    /// Valid NO report (needs `now >= window_end`): `value_mm = threshold_mm - 1`,
    /// `observed_until = window_end`, nonce 1.
    pub fn no_report(&self, mk: &MarketKeys) -> Report {
        let m = self.market(mk);
        self.report(mk, OUTCOME_NO, m.threshold_mm - 1, m.window_end, 1)
    }

    /// Sends `pre`, then `propose_resolution(report)` for `accounts`, then `post`, paid and signed by
    /// `proposer`.
    pub fn send_propose(
        &mut self,
        proposer: &Keypair,
        accounts: &ProposeAccounts,
        report: &[u8; REPORT_LEN],
        pre: Vec<Instruction>,
        post: Vec<Instruction>,
    ) -> TransactionResult {
        let mut ixs = pre;
        ixs.push(propose_resolution_ix(accounts, report));
        ixs.extend(post);
        self.send(&ixs, &[proposer])
    }

    /// `propose_resolution(report)` by a fresh wallet, signed (one shared ed25519 instruction) by
    /// the oracle keypairs with the given indices.
    pub fn try_propose(
        &mut self,
        mk: &MarketKeys,
        report: &Report,
        signers: &[u8],
    ) -> TransactionResult {
        let bytes = report.to_bytes();
        let kps: Vec<Keypair> = signers.iter().map(|&i| oracle_keypair(i)).collect();
        let refs: Vec<&Keypair> = kps.iter().collect();
        let proposer = self.funded_keypair();
        let a = ProposeAccounts::new(proposer.pubkey(), mk);
        self.send_propose(
            &proposer,
            &a,
            &bytes,
            vec![ed25519_ix_shared(&refs, &bytes)],
            vec![],
        )
    }

    /// Proposes `report` with oracle signers 0 and 1, asserts success and every §7.4 effect.
    #[track_caller]
    pub fn propose_ok(&mut self, mk: &MarketKeys, report: &Report) {
        let before = self.pool_snap(mk);
        let r = self.try_propose(mk, report, &[0, 1]);
        assert_ok(&r, "propose_resolution");
        self.verify_proposed(mk, &before, report);
    }

    /// §7.4 propose effects: only the listed `Market` fields change; no tokens move.
    #[track_caller]
    pub fn verify_proposed(&self, mk: &MarketKeys, before: &PoolSnap, report: &Report) {
        let now = self.now();
        let after = self.pool_snap(mk);
        let mut expected = before.market.clone();
        expected.status = MarketStatus::Proposed;
        expected.report_outcome = Some(report.outcome_enum());
        expected.report_value_mm = report.value_mm;
        expected.report_observed_until = report.observed_until;
        expected.report_raw_data_hash = report.raw_data_hash;
        expected.last_report_nonce = report.nonce;
        expected.proposed_at = now;
        expected.dispute_deadline = now + before.market.dispute_window;
        assert_eq!(after.market, expected, "propose: Market fields");
        let mut b = before.clone();
        b.market = expected;
        assert_eq!(after, b, "propose: no tokens move, Config unchanged");
        self.check_after_step();
    }

    pub fn try_dispute(&mut self, w: &Wallet, mk: &MarketKeys) -> TransactionResult {
        let a = DisputeAccounts::new(w.key(), w.usdc, self.usdc_mint, mk);
        let kp = w.kp.insecure_clone();
        self.send(&[dispute_ix(&a)], &[&kp])
    }

    /// Disputes with `w` and checks every §7.4 effect.
    #[track_caller]
    pub fn dispute_ok(&mut self, w: &Wallet, mk: &MarketKeys) {
        let before = self.pool_snap(mk);
        let wu = self.balance(&w.usdc);
        let bond = before.market.dispute_bond;
        assert_ok(&self.try_dispute(w, mk), "dispute");
        let now = self.now();
        assert_eq!(
            self.balance(&w.usdc),
            wu - bond,
            "dispute: bond leaves the disputer"
        );
        let esc = self.token_info(&mk.bond_escrow);
        assert_eq!(esc.amount, bond, "dispute: bond in escrow");
        assert_eq!(esc.mint, self.usdc_mint, "bond escrow mint");
        assert_eq!(esc.owner, mk.market, "bond escrow owner = market PDA");
        let mut expected = before.market.clone();
        expected.status = MarketStatus::Disputed;
        expected.disputer = w.key().to_bytes();
        expected.disputed_at = now;
        expected.bond_escrow_bump = bond_escrow_pda(&mk.market).1;
        let after = self.pool_snap(mk);
        assert_eq!(after.market, expected, "dispute: Market fields");
        let mut b = before.clone();
        b.market = expected;
        assert_eq!(
            after, b,
            "dispute: vault, pools, fee vault, Config unchanged"
        );
        self.check_after_step();
    }

    pub fn try_admin_resolve(
        &mut self,
        mk: &MarketKeys,
        outcome: Outcome,
        disputer_usdc: Address,
    ) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let a = AdminResolveAccounts::new(admin.pubkey(), mk, disputer_usdc);
        self.send(&[admin_resolve_ix(&a, outcome)], &[&admin])
    }

    /// Admin rules `outcome` on a disputed market; checks the bond goes to the treasury (upheld) or
    /// back to `disputer_usdc` (overturned), and the §7.4 effects.
    #[track_caller]
    pub fn admin_resolve_ok(&mut self, mk: &MarketKeys, outcome: Outcome, disputer_usdc: Address) {
        let before = self.pool_snap(mk);
        let du = self.balance(&disputer_usdc);
        let bond = before.market.dispute_bond;
        let upheld = before.market.report_outcome == Some(outcome);
        assert_ok(
            &self.try_admin_resolve(mk, outcome, disputer_usdc),
            &format!("admin_resolve({outcome:?})"),
        );
        let after = self.pool_snap(mk);
        assert_eq!(
            self.balance(&mk.bond_escrow),
            0,
            "admin_resolve: escrow emptied"
        );
        if upheld {
            assert_eq!(
                after.fee_vault,
                before.fee_vault + bond,
                "upheld: bond to fee_vault"
            );
            assert_eq!(
                self.balance(&disputer_usdc),
                du,
                "upheld: disputer gets nothing"
            );
        } else {
            assert_eq!(
                after.fee_vault, before.fee_vault,
                "overturned: fee_vault unchanged"
            );
            assert_eq!(
                self.balance(&disputer_usdc),
                du + bond,
                "overturned: bond returned"
            );
        }
        let mut expected = before.market.clone();
        expected.outcome = Some(outcome);
        expected.status = MarketStatus::Finalized;
        assert_eq!(
            after.market, expected,
            "admin_resolve: Market fields (report kept)"
        );
        let mut b = before.clone();
        b.market = expected;
        b.fee_vault = after.fee_vault;
        assert_eq!(
            after, b,
            "admin_resolve: vault, pools, supplies, Config unchanged"
        );
        self.check_after_step();
    }

    pub fn try_finalize(&mut self, mk: &MarketKeys) -> TransactionResult {
        let payer = self.funded_keypair();
        self.send(&[finalize_ix(mk.market)], &[&payer])
    }

    #[track_caller]
    pub fn finalize_ok(&mut self, mk: &MarketKeys) {
        let before = self.pool_snap(mk);
        assert_ok(&self.try_finalize(mk), "finalize");
        let mut expected = before.market.clone();
        expected.outcome = before.market.report_outcome;
        expected.status = MarketStatus::Finalized;
        let mut b = before.clone();
        b.market = expected;
        assert_eq!(
            self.pool_snap(mk),
            b,
            "finalize: only outcome and status change"
        );
        self.check_after_step();
    }

    pub fn try_void(&mut self, mk: &MarketKeys, caller: &Keypair) -> TransactionResult {
        self.send(
            &[void_market_ix(caller.pubkey(), true, mk.market)],
            &[caller],
        )
    }

    #[track_caller]
    pub fn void_ok(&mut self, mk: &MarketKeys) {
        let before = self.pool_snap(mk);
        let caller = self.funded_keypair();
        assert_ok(&self.try_void(mk, &caller), "void_market");
        let mut expected = before.market.clone();
        expected.outcome = Some(Outcome::Void);
        expected.status = MarketStatus::Finalized;
        let mut b = before.clone();
        b.market = expected;
        assert_eq!(
            self.pool_snap(mk),
            b,
            "void_market: only outcome and status change"
        );
        self.check_after_step();
    }

    /// `void_stale_dispute` (v0.13 §7.5) sent and signed by `caller`, canonical accounts.
    pub fn try_void_stale(&mut self, mk: &MarketKeys, caller: &Keypair) -> TransactionResult {
        let a = VoidStaleAccounts::new(caller.pubkey(), mk);
        self.send(&[void_stale_dispute_ix(&a)], &[caller])
    }

    /// `disputed_at + RULING_TIMEOUT` of a disputed market (§7.5 check 2).
    pub fn ruling_deadline(&self, mk: &MarketKeys) -> i64 {
        self.market(mk).disputed_at + RULING_TIMEOUT
    }

    /// `void_stale_dispute` by `caller`, checking every v0.13 §7.5 effect: exactly
    /// `Market.dispute_bond` moves from the escrow to the fee vault (the escrow keeps only
    /// donations and stays open), `disputer_usdc` (the disputer's USDC account, any account the
    /// test wants to watch) gets nothing back, the vault, pools, supplies and Config are unchanged,
    /// and in the Market only `outcome = report_outcome` (the proposal stands) and
    /// `status = Finalized` change (report fields, disputer, disputed_at kept).
    #[track_caller]
    pub fn void_stale_ok_by(&mut self, mk: &MarketKeys, caller: &Keypair, disputer_usdc: Address) {
        let before = self.pool_snap(mk);
        let esc = self.balance(&mk.bond_escrow);
        let bond = before.market.dispute_bond;
        let proposal = before.market.report_outcome;
        assert!(
            matches!(proposal, Some(Outcome::Yes | Outcome::No)),
            "void_stale_ok_by: a disputed market carries a YES / NO proposal"
        );
        let du = self.balance(&disputer_usdc);
        assert_ok(&self.try_void_stale(mk, caller), "void_stale_dispute");
        assert_eq!(
            self.balance(&mk.bond_escrow),
            esc - bond,
            "void_stale_dispute: exactly Market.dispute_bond leaves the escrow"
        );
        let t = self.token_info(&mk.bond_escrow);
        assert_eq!(
            (t.mint, t.owner),
            (self.usdc_mint, mk.market),
            "void_stale_dispute: escrow stays open (not closed, §7.5)"
        );
        assert_eq!(
            self.balance(&disputer_usdc),
            du,
            "void_stale_dispute: the disputer gets nothing back"
        );
        let after = self.pool_snap(mk);
        assert_eq!(
            after.fee_vault,
            before.fee_vault + bond,
            "void_stale_dispute: the bond is forfeited to the fee vault"
        );
        let mut expected = before.market.clone();
        expected.outcome = proposal;
        expected.status = MarketStatus::Finalized;
        let mut b = before.clone();
        b.market = expected;
        b.fee_vault = before.fee_vault + bond;
        assert_eq!(
            after, b,
            "void_stale_dispute: only outcome (= proposal) and status change; vault, pools, \
             supplies, Config unchanged; fee vault + bond"
        );
        self.check_after_step();
    }

    /// `void_stale_dispute` by a fresh third-party wallet; `disputer_usdc` is checked unchanged.
    #[track_caller]
    pub fn void_stale_ok(&mut self, mk: &MarketKeys, disputer_usdc: Address) {
        let caller = self.funded_keypair();
        self.void_stale_ok_by(mk, &caller, disputer_usdc);
    }

    pub fn try_redeem(
        &mut self,
        w: &Wallet,
        mk: &MarketKeys,
        yes: u64,
        no: u64,
    ) -> TransactionResult {
        let a = RedeemAccounts::new(mk, w);
        let kp = w.kp.insecure_clone();
        self.send(&[redeem_ix(&a, yes, no)], &[&kp])
    }

    /// Redeems and checks the §7.4 effects; returns the payout.
    #[track_caller]
    pub fn redeem_ok(&mut self, w: &Wallet, mk: &MarketKeys, yes: u64, no: u64) -> u64 {
        let before = self.pool_snap(mk);
        let ws = self.wallet_snap(w);
        let outcome = before
            .market
            .outcome
            .expect("redeem_ok on an unfinalised market");
        let pay = payout(outcome, yes, no);
        assert_ok(
            &self.try_redeem(w, mk, yes, no),
            &format!("redeem({yes}, {no})"),
        );
        let aw = self.wallet_snap(w);
        assert_eq!(aw.yes, ws.yes - yes, "redeem: YES burned");
        assert_eq!(aw.no, ws.no - no, "redeem: NO burned");
        assert_eq!(aw.usdc, ws.usdc + pay, "redeem: payout");
        assert_eq!(aw.lp, ws.lp, "redeem: LP unchanged");
        let mut b = before.clone();
        b.vault -= pay;
        b.yes_supply -= yes;
        b.no_supply -= no;
        assert_eq!(self.pool_snap(mk), b, "redeem: Market and pools unchanged");
        self.check_after_step();
        pay
    }

    /// Redeems everything `w` holds in a finalised market (both amounts, if any).
    pub fn redeem_all(&mut self, w: &Wallet, mk: &MarketKeys) -> u64 {
        let (y, n) = (self.balance(&w.yes), self.balance(&w.no));
        if y == 0 && n == 0 {
            return 0;
        }
        self.redeem_ok(w, mk, y, n)
    }

    pub fn try_withdraw(&mut self, amount: u64, destination: Address) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let a = WithdrawAccounts::new(admin.pubkey(), destination);
        self.send(&[withdraw_treasury_ix(&a, amount)], &[&admin])
    }

    /// Clock to `t` and a trading market with a YES proposal (by signers 0, 1).
    pub fn propose_yes_now(&mut self, mk: &MarketKeys) -> Report {
        let r = self.yes_report(mk);
        self.propose_ok(mk, &r);
        r
    }

    /// Warps to `window_end` and proposes NO.
    pub fn propose_no_at_end(&mut self, mk: &MarketKeys) -> Report {
        let end = self.market(mk).window_end;
        if self.now() < end {
            self.warp_to(end);
        }
        let r = self.no_report(mk);
        self.propose_ok(mk, &r);
        r
    }

    /// Warps to `dispute_deadline` and finalises.
    pub fn finalize_at_deadline(&mut self, mk: &MarketKeys) {
        let d = self.market(mk).dispute_deadline;
        if self.now() < d {
            self.warp_to(d);
        }
        self.finalize_ok(mk);
    }

    /// Overwrites `Config.dispute_window` / `dispute_bond` in place, standing in for a future
    /// dispute-parameter update (§7.2): existing markets must keep their own copies.
    pub fn set_config_dispute_params(&mut self, window: i64, bond: u64) {
        let key = config_pda().0;
        let mut acc = self.account(&key);
        let mut c = ConfigState::deserialize(&mut &acc.data[8..]).expect("decode Config");
        c.dispute_window = window;
        c.dispute_bond = bond;
        let enc = borsh::to_vec(&c).unwrap();
        acc.data[8..8 + enc.len()].copy_from_slice(&enc);
        self.svm.set_account(key, acc).unwrap();
    }
}

impl Env {
    /// The v0.5 default deployment (fee 200, protocol share 2_500, 2-of-3 oracle, 12 h window,
    /// 50 USDC bond) with one market (id 0, p = 50%, window NOW + 1 d .. NOW + 4 d, threshold 300 mm)
    /// seeded with 100 USDC by the admin.
    pub fn resolution_market() -> (Self, MarketKeys, Wallet) {
        let mut env = Self::ready();
        let mk = env.create_market_default();
        let admin = env.seed_market(&mk, 100 * USDC);
        (env, mk, admin)
    }

    /// Sends a `propose_resolution` of raw report bytes by a fresh wallet with `pre` / `post`
    /// instructions around it.
    pub fn propose_raw(
        &mut self,
        mk: &MarketKeys,
        bytes: &[u8; REPORT_LEN],
        pre: Vec<Instruction>,
        post: Vec<Instruction>,
    ) -> TransactionResult {
        let proposer = self.funded_keypair();
        let a = ProposeAccounts::new(proposer.pubkey(), mk);
        self.send_propose(&proposer, &a, bytes, pre, post)
    }
}

/// A shared ed25519 instruction over `msg` by the oracle keypairs with the given indices.
pub fn oracle_sigs(indices: &[u8], msg: &[u8]) -> Instruction {
    let kps: Vec<Keypair> = indices.iter().map(|&i| oracle_keypair(i)).collect();
    let refs: Vec<&Keypair> = kps.iter().collect();
    ed25519_ix_shared(&refs, msg)
}

/// Every `PowError` name of SPEC v0.10 (§7.1, §7.3, §7.4, §7.5, §7.6 lists), in the spec's order:
/// each list is appended after the previous one, so the error at index `i` is
/// `InstructionError::Custom(6000 + i)` (Anchor's custom error offset).
pub const POW_ERRORS: &[&str] = &[
    "Unauthorized",
    "Paused",
    "InvalidState",
    "ZeroAmount",
    "MathError",
    "SlippageExceeded",
    "FeeTooHigh",
    "InvalidOpeningPrice",
    "InvalidMint",
    "InvalidOracleSigners",
    "InvalidThreshold",
    "InvalidDisputeWindow",
    "InvalidDisputeBond",
    "InvalidMarketId",
    "InvalidResort",
    "InvalidSnowThreshold",
    "InvalidWindow",
    "InvalidSources",
    "AmountTooSmall",
    "QuoteFailed",
    "FeeTooLow",
    "ProtocolShareTooHigh",
    "ReportMismatch",
    "WrongSource",
    "InvalidReport",
    "StaleReport",
    "OutcomeNotAllowed",
    "InvalidSignatureInstruction",
    "UnknownSigner",
    "NotEnoughSigners",
    "DisputeWindowClosed",
    "DisputeWindowOpen",
    "TooEarly",
    "ReportTooLate",
    "UnexpectedInstruction",
    // v0.6 §7.5
    "RulingTimeoutNotReached",
    "RulingTimeoutPassed",
    // v0.10 §7.6 (appended after RulingTimeoutPassed)
    "InvalidTokenMetadata",
];

/// Anchor's first custom error number (`ERROR_CODE_OFFSET`).
pub const ANCHOR_ERROR_CODE_OFFSET: u32 = 6000;

/// The custom error number of the `PowError` variant `name` (`6000 + index in POW_ERRORS`), or
/// `None` if `name` is not a `PowError`.
pub fn pow_error_code(name: &str) -> Option<u32> {
    POW_ERRORS
        .iter()
        .position(|n| *n == name)
        .map(|i| ANCHOR_ERROR_CODE_OFFSET + i as u32)
}

/// The transaction failed with `InstructionError(_, Custom(code))` and Anchor logged
/// `Error Code: <name>. Error Number: <code>.`
#[track_caller]
pub fn assert_custom_code(r: &TransactionResult, name: &str, code: u32, ctx: &str) {
    let err = match r {
        Ok(_) => panic!(
            "{ctx}: expected error {name} ({code}), but the transaction succeeded. Logs:\n{}",
            fmt_logs(r)
        ),
        Err(f) => format!("{:?}", f.err),
    };
    assert!(
        err.starts_with("InstructionError(") && err.ends_with(&format!(", Custom({code}))")),
        "{ctx}: expected InstructionError(_, Custom({code})) for {name}, got {err}. Logs:\n{}",
        fmt_logs(r)
    );
    let needle = format!("Error Code: {name}. Error Number: {code}.");
    assert!(
        logs_of(r).iter().any(|l| l.contains(&needle)),
        "{ctx}: expected the log `{needle}`. Logs:\n{}",
        fmt_logs(r)
    );
}

fn reported_pow_errors(r: &TransactionResult) -> Vec<&'static str> {
    POW_ERRORS
        .iter()
        .copied()
        .filter(|n| {
            let needle = format!("Error Code: {n}.");
            logs_of(r).iter().any(|l| l.contains(&needle))
        })
        .collect()
}

/// Several rules are broken at once (SPEC §7.1: which error is reported is unspecified): the
/// transaction must fail with one of the `allowed` custom errors.
#[track_caller]
pub fn assert_err_any(r: &TransactionResult, allowed: &[&str], ctx: &str) {
    assert_fails(r, ctx);
    let got = reported_pow_errors(r);
    assert!(
        got.iter().any(|g| allowed.contains(g)),
        "{ctx}: expected one of {allowed:?}, got {got:?}. Logs:\n{}",
        fmt_logs(r)
    );
    for g in &got {
        assert_custom_code(r, g, pow_error_code(g).unwrap(), ctx);
    }
}

/// A custom rule and an account-level rule are broken at once (e.g. the bond escrow does not
/// exist yet): the transaction must fail, and if a `PowError` is reported it is one of `allowed`
/// (an Anchor / runtime account error is also accepted, SPEC §7.1).
#[track_caller]
pub fn assert_fails_with_one_of(r: &TransactionResult, allowed: &[&str], ctx: &str) {
    assert_fails(r, ctx);
    let got = reported_pow_errors(r);
    assert!(
        got.iter().all(|g| allowed.contains(g)),
        "{ctx}: only {allowed:?} (or an account error) may be reported, got {got:?}. Logs:\n{}",
        fmt_logs(r)
    );
    for g in &got {
        assert_custom_code(r, g, pow_error_code(g).unwrap(), ctx);
    }
}

// ---- v0.5 regression helpers (audit L-2, I-1, review T3) ----

/// ComputeBudget `SetComputeUnitPrice` (discriminant 3, u64 LE micro-lamports).
pub fn compute_price_ix(micro_lamports: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&micro_lamports.to_le_bytes());
    Instruction {
        program_id: COMPUTE_BUDGET_ID,
        accounts: vec![],
        data,
    }
}

/// System program `CreateAccount` (discriminant 0): lamports, space, owner.
pub fn system_create_account_ix(
    from: Address,
    new: Address,
    lamports: u64,
    space: u64,
    owner: Address,
) -> Instruction {
    let mut data = 0u32.to_le_bytes().to_vec();
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(from, true), AccountMeta::new(new, true)],
        data,
    }
}

/// Classic SPL Token `InitializeAccount3` (tag 18): accounts [account, mint], data = owner.
pub fn spl_initialize_account3_ix(account: Address, mint: Address, owner: Address) -> Instruction {
    let mut data = vec![18u8];
    data.extend_from_slice(owner.as_ref());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![w(account), ro(mint)],
        data,
    }
}

/// Classic SPL Token `CloseAccount` (tag 9): accounts [account, destination, owner (signer)].
pub fn spl_close_account_ix(account: Address, destination: Address, owner: Address) -> Instruction {
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            w(account),
            w(destination),
            AccountMeta::new_readonly(owner, true),
        ],
        data: vec![9u8],
    }
}

/// Rent-exempt minimum of a classic SPL token account (165 bytes).
pub fn token_account_rent(env: &Env) -> u64 {
    env.svm
        .minimum_balance_for_rent_exemption(TOKEN_ACCOUNT_LEN)
}

impl Env {
    pub fn lamports(&self, addr: &Address) -> u64 {
        self.svm.get_account(addr).map(|a| a.lamports).unwrap_or(0)
    }
}

// =============================================================================================
// SPEC v0.10 §7.6: token labels (`set_market_token_metadata`, Metaplex Token Metadata)
// =============================================================================================
//
// ASSUMPTIONS (from SPEC §7.6; program-dev must follow them):
// * `set_market_token_metadata(args: SetTokenMetadataArgs)`, data = discriminator
//   `sha256("global:set_market_token_metadata")[..8]` + borsh
//   `SetTokenMetadataArgs { kind: TokenKind, name: String, symbol: String, uri: String }` with
//   `enum TokenKind { Yes = 0, No = 1, Lp = 2 }` (one byte; any other byte fails to deserialise).
// * Accounts, in spec order: admin (signer, writable), config, market, mint, metadata (writable),
//   token_metadata_program, system_program. Unlike the older builders, config, market and mint are
//   passed **read-only** because §7.6 marks only `admin` and `metadata` writable and the market
//   explicitly "read-only" (so the instruction must not declare them `mut`).
// * The Metaplex binary (tests/fixtures/mpl_token_metadata.so, dumped from devnet) is loaded at
//   `TOKEN_METADATA_PROGRAM_ID` only by the tests that call `Env::load_token_metadata_program`.

pub const TOKEN_METADATA_PROGRAM_ID: Address =
    address!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
pub const MAX_TOKEN_NAME_LEN: usize = 32;
pub const MAX_TOKEN_SYMBOL_LEN: usize = 10;
pub const MAX_TOKEN_URI_LEN: usize = 200;
pub const TOKEN_URI_PREFIX: &str = "https://pow.markets/brand/tokens/";
/// Metaplex `Key::MetadataV1`.
pub const METAPLEX_KEY_METADATA_V1: u8 = 4;
/// Metaplex `TokenStandard::Fungible`.
pub const METAPLEX_TOKEN_STANDARD_FUNGIBLE: u8 = 2;
/// Metaplex instruction tags (borsh enum index of `MetadataInstruction`).
pub const METAPLEX_IX_UPDATE_METADATA_ACCOUNT_V2: u8 = 15;
pub const METAPLEX_IX_CREATE_METADATA_ACCOUNT_V3: u8 = 33;
/// The fixture's full sha256 (lower-case hex), the same value as `EXPECTED_SHA256` in
/// `scripts/fetch-metaplex-fixture.sh`.
pub const METAPLEX_FIXTURE_SHA256: &str =
    "bb0842f6d5740eabe8f9fb3b723b9ecd89cadf9f48ef9ad6a9dc6cfa8a9658e4";

/// `TokenKind` (SPEC §7.6): borsh one byte, `Yes = 0`, `No = 1`, `Lp = 2`.
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenKind {
    Yes,
    No,
    Lp,
}

pub const ALL_KINDS: [TokenKind; 3] = [TokenKind::Yes, TokenKind::No, TokenKind::Lp];

impl TokenKind {
    pub fn mint(self, mk: &MarketKeys) -> Address {
        match self {
            TokenKind::Yes => mk.yes_mint,
            TokenKind::No => mk.no_mint,
            TokenKind::Lp => mk.lp_mint,
        }
    }

    pub fn side_label(self) -> &'static str {
        match self {
            TokenKind::Yes => "YES",
            TokenKind::No => "NO",
            TokenKind::Lp => "LP",
        }
    }
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct SetTokenMetadataArgs {
    pub kind: TokenKind,
    pub name: String,
    pub symbol: String,
    pub uri: String,
}

impl SetTokenMetadataArgs {
    /// The admin tool's naming convention (§7.6): `"{resort} {SIDE} · {cm}cm {Mon D}"`,
    /// `POW-{SIDE}`, `https://pow.markets/brand/tokens/<mint base58>.json`.
    pub fn conventional(mk: &MarketKeys, kind: TokenKind) -> Self {
        Self {
            kind,
            name: format!("Cervinia {} · 30cm Dec 5", kind.side_label()),
            symbol: format!("POW-{}", kind.side_label()),
            uri: format!("{TOKEN_URI_PREFIX}{}.json", kind.mint(mk)),
        }
    }
}

/// Metaplex metadata PDA `["metadata", TOKEN_METADATA_PROGRAM_ID, mint]` under Metaplex.
pub fn metadata_pda(mint: &Address) -> Address {
    Address::find_program_address(
        &[
            b"metadata",
            TOKEN_METADATA_PROGRAM_ID.as_ref(),
            mint.as_ref(),
        ],
        &TOKEN_METADATA_PROGRAM_ID,
    )
    .0
}

#[derive(Clone, Debug)]
pub struct SetTokenMetadataAccounts {
    pub admin: Address,
    pub config: Address,
    pub market: Address,
    pub mint: Address,
    pub metadata: Address,
    pub token_metadata_program: Address,
    pub system_program: Address,
}

impl SetTokenMetadataAccounts {
    pub fn new(admin: Address, keys: &MarketKeys, kind: TokenKind) -> Self {
        let mint = kind.mint(keys);
        Self {
            admin,
            config: config_pda().0,
            market: keys.market,
            mint,
            metadata: metadata_pda(&mint),
            token_metadata_program: TOKEN_METADATA_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
        }
    }

    fn metas(&self) -> Vec<AccountMeta> {
        vec![
            signer_w(self.admin, true),
            ro(self.config),
            ro(self.market),
            ro(self.mint),
            w(self.metadata),
            ro(self.token_metadata_program),
            ro(self.system_program),
        ]
    }
}

pub fn set_market_token_metadata_ix(
    a: &SetTokenMetadataAccounts,
    args: &SetTokenMetadataArgs,
) -> Instruction {
    anchor_ix("set_market_token_metadata", args, a.metas())
}

/// Same, with an arbitrary `kind` byte (to send undefined enum values).
pub fn set_market_token_metadata_ix_raw(
    a: &SetTokenMetadataAccounts,
    kind_byte: u8,
    name: &str,
    symbol: &str,
    uri: &str,
) -> Instruction {
    let mut data = ix_discriminator("set_market_token_metadata").to_vec();
    data.push(kind_byte);
    for s in [name, symbol, uri] {
        s.to_string().serialize(&mut data).unwrap();
    }
    Instruction {
        program_id: PROGRAM_ID,
        accounts: a.metas(),
        data,
    }
}

/// Metaplex `DataV2` with the fixed fields of §7.6 (no creators, collection or uses).
fn metaplex_data_v2(buf: &mut Vec<u8>, name: &str, symbol: &str, uri: &str) {
    for s in [name, symbol, uri] {
        s.to_string().serialize(buf).unwrap();
    }
    buf.extend_from_slice(&0u16.to_le_bytes()); // seller_fee_basis_points
    buf.extend_from_slice(&[0, 0, 0]); // creators, collection, uses: None
}

/// Direct Metaplex `CreateMetadataAccountV3` (no rent account), as the powUSD script sends it.
/// Used only by harness self-checks (the program's own CPI is what the real tests exercise).
pub fn metaplex_create_v3_ix(
    mint: Address,
    mint_authority: Address,
    payer: Address,
    update_authority: Address,
    name: &str,
    symbol: &str,
    uri: &str,
) -> Instruction {
    let mut data = vec![METAPLEX_IX_CREATE_METADATA_ACCOUNT_V3];
    metaplex_data_v2(&mut data, name, symbol, uri);
    data.push(1); // is_mutable
    data.push(0); // collection_details: None
    Instruction {
        program_id: TOKEN_METADATA_PROGRAM_ID,
        accounts: vec![
            w(metadata_pda(&mint)),
            ro(mint),
            AccountMeta::new_readonly(mint_authority, true),
            AccountMeta::new(payer, true),
            AccountMeta::new_readonly(update_authority, true),
            ro(SYSTEM_PROGRAM_ID),
        ],
        data,
    }
}

/// Direct Metaplex `UpdateMetadataAccountV2` with `data: Some(..)`, `update_authority: None`,
/// `primary_sale_happened: None`, `is_mutable: Some(true)`.
pub fn metaplex_update_v2_ix(
    mint: Address,
    update_authority: Address,
    name: &str,
    symbol: &str,
    uri: &str,
) -> Instruction {
    let mut data = vec![METAPLEX_IX_UPDATE_METADATA_ACCOUNT_V2, 1];
    metaplex_data_v2(&mut data, name, symbol, uri);
    data.extend_from_slice(&[0, 0, 1, 1]); // update_authority None, psh None, is_mutable Some(true)
    Instruction {
        program_id: TOKEN_METADATA_PROGRAM_ID,
        accounts: vec![
            w(metadata_pda(&mint)),
            AccountMeta::new_readonly(update_authority, true),
        ],
        data,
    }
}

/// Hand-decoded Metaplex `Metadata` account (no mpl crate). Strings are raw (Metaplex pads them
/// with NUL bytes to 32 / 10 / 200); use the `*_trimmed` accessors to compare.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MetadataView {
    pub key: u8,
    pub update_authority: Address,
    pub mint: Address,
    pub name: String,
    pub symbol: String,
    pub uri: String,
    pub seller_fee_basis_points: u16,
    /// `(address, verified, share)` per creator.
    pub creators: Option<Vec<([u8; 32], bool, u8)>>,
    pub primary_sale_happened: bool,
    pub is_mutable: bool,
    pub edition_nonce: Option<u8>,
    pub token_standard: Option<u8>,
    /// `(verified, key)`.
    pub collection: Option<(bool, [u8; 32])>,
    /// `(use_method, remaining, total)`.
    pub uses: Option<(u8, u64, u64)>,
    /// Tag byte of `collection_details` (`None` = 0), if the account is long enough.
    pub collection_details_tag: Option<u8>,
}

fn trim_nul(s: &str) -> &str {
    s.trim_end_matches('\0')
}

impl MetadataView {
    pub fn decode(data: &[u8]) -> Self {
        let mut r: &[u8] = data;
        let rd = &mut r;
        let key = u8::deserialize(rd).expect("key");
        let update_authority = Address::new_from_array(<[u8; 32]>::deserialize(rd).unwrap());
        let mint = Address::new_from_array(<[u8; 32]>::deserialize(rd).unwrap());
        let name = String::deserialize(rd).expect("name");
        let symbol = String::deserialize(rd).expect("symbol");
        let uri = String::deserialize(rd).expect("uri");
        let seller_fee_basis_points = u16::deserialize(rd).unwrap();
        let creators = Option::<Vec<([u8; 32], bool, u8)>>::deserialize(rd).expect("creators");
        let primary_sale_happened = bool::deserialize(rd).unwrap();
        let is_mutable = bool::deserialize(rd).unwrap();
        let edition_nonce = Option::<u8>::deserialize(rd).unwrap();
        let token_standard = Option::<u8>::deserialize(rd).unwrap();
        let collection = Option::<(bool, [u8; 32])>::deserialize(rd).expect("collection");
        let uses = Option::<(u8, u64, u64)>::deserialize(rd).expect("uses");
        let collection_details_tag = rd.first().copied();
        Self {
            key,
            update_authority,
            mint,
            name,
            symbol,
            uri,
            seller_fee_basis_points,
            creators,
            primary_sale_happened,
            is_mutable,
            edition_nonce,
            token_standard,
            collection,
            uses,
            collection_details_tag,
        }
    }

    pub fn name_trimmed(&self) -> &str {
        trim_nul(&self.name)
    }

    pub fn symbol_trimmed(&self) -> &str {
        trim_nul(&self.symbol)
    }

    pub fn uri_trimmed(&self) -> &str {
        trim_nul(&self.uri)
    }

    /// The §7.6 fields of a label written by `set_market_token_metadata` for `mint` of the market
    /// at `market`.
    #[track_caller]
    pub fn assert_label(
        &self,
        market: &Address,
        mint: &Address,
        name: &str,
        symbol: &str,
        uri: &str,
        ctx: &str,
    ) {
        assert_eq!(self.key, METAPLEX_KEY_METADATA_V1, "{ctx}: Metaplex key");
        assert_eq!(&self.mint, mint, "{ctx}: metadata.mint");
        assert_eq!(
            &self.update_authority, market,
            "{ctx}: update authority = market PDA"
        );
        assert_eq!(self.name_trimmed(), name, "{ctx}: name");
        assert_eq!(self.symbol_trimmed(), symbol, "{ctx}: symbol");
        assert_eq!(self.uri_trimmed(), uri, "{ctx}: uri");
        assert_eq!(self.seller_fee_basis_points, 0, "{ctx}: seller fee");
        assert_eq!(self.creators, None, "{ctx}: creators None");
        assert!(!self.primary_sale_happened, "{ctx}: primary_sale_happened");
        assert!(self.is_mutable, "{ctx}: is_mutable = true");
        assert_eq!(
            self.token_standard,
            Some(METAPLEX_TOKEN_STANDARD_FUNGIBLE),
            "{ctx}: token standard Fungible"
        );
        assert_eq!(self.collection, None, "{ctx}: collection None");
        assert_eq!(self.uses, None, "{ctx}: uses None");
        assert!(
            matches!(self.collection_details_tag, None | Some(0)),
            "{ctx}: collection_details None"
        );
    }
}

/// Lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn metaplex_fixture_path() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mpl_token_metadata.so")
}

/// Serialized size of a legacy transaction: shortvec(signature count) + 64 bytes per signature +
/// the serialized message.
pub fn legacy_tx_size(tx: &Transaction) -> usize {
    let n = tx.signatures.len();
    assert!(n < 128, "one-byte shortvec");
    1 + 64 * n + tx.message.serialize().len()
}

/// Solana's packet limit (`PACKET_DATA_SIZE`).
pub const PACKET_DATA_SIZE: usize = 1232;

/// Every account a v0.10 label call must leave byte-identical (§8 invariant 15), as
/// `(address, account if it exists)`.
pub type AccountsSnap = Vec<(Address, Option<Account>)>;

impl Env {
    /// Loads the Metaplex Token Metadata fixture at `TOKEN_METADATA_PROGRAM_ID`.
    pub fn load_token_metadata_program(&mut self) {
        let path = metaplex_fixture_path();
        let bytes = std::fs::read(&path).unwrap_or_else(|e| {
            panic!(
                "cannot read Metaplex fixture {}: {e} (scripts/fetch-metaplex-fixture.sh)",
                path.display()
            )
        });
        self.svm
            .add_program(TOKEN_METADATA_PROGRAM_ID, &bytes)
            .unwrap_or_else(|e| panic!("failed to load the Metaplex fixture: {e:?}"));
    }

    /// Decoded Metaplex metadata of `mint`, if its account exists with data.
    pub fn metadata_of(&self, mint: &Address) -> Option<MetadataView> {
        let acc = self.svm.get_account(&metadata_pda(mint))?;
        if acc.data.is_empty() {
            return None;
        }
        assert_eq!(
            acc.owner, TOKEN_METADATA_PROGRAM_ID,
            "metadata account owned by Metaplex"
        );
        Some(MetadataView::decode(&acc.data))
    }

    /// §8 invariant 15 (second half): the metadata account of every YES/NO/LP mint, once it exists,
    /// has update authority = that market's PDA, `is_mutable = true` and a `uri` under
    /// `TOKEN_URI_PREFIX`.
    pub fn check_labels(&self) {
        for mk in &self.markets {
            for kind in ALL_KINDS {
                let mint = kind.mint(mk);
                if self.foreign_labels.contains(&metadata_pda(&mint)) {
                    continue;
                }
                let Some(acc) = self.svm.get_account(&metadata_pda(&mint)) else {
                    continue;
                };
                if acc.data.is_empty() || acc.owner != TOKEN_METADATA_PROGRAM_ID {
                    continue;
                }
                let m = MetadataView::decode(&acc.data);
                let ctx = format!("§8.15 market {} {kind:?} label", mk.id);
                assert_eq!(m.mint, mint, "{ctx}: mint");
                assert_eq!(m.update_authority, mk.market, "{ctx}: update authority");
                assert!(m.is_mutable, "{ctx}: is_mutable");
                assert!(
                    m.uri_trimmed().starts_with(TOKEN_URI_PREFIX),
                    "{ctx}: uri {:?} not under {TOKEN_URI_PREFIX}",
                    m.uri_trimmed()
                );
            }
        }
    }

    /// Every program-side account a label call must not touch: Config, the fee vault, and for every
    /// market its Market, mints, vault, pools, `lp_locked`, bond escrow and the metadata accounts of
    /// its mints except `except_metadata`; plus `extra` (user token accounts).
    pub fn label_snapshot(
        &self,
        except_metadata: Option<Address>,
        extra: &[Address],
    ) -> AccountsSnap {
        let mut keys = vec![config_pda().0, fee_vault_pda().0, self.usdc_mint];
        for mk in &self.markets {
            keys.extend_from_slice(&[
                mk.market,
                mk.yes_mint,
                mk.no_mint,
                mk.lp_mint,
                mk.vault,
                mk.pool_yes,
                mk.pool_no,
                mk.lp_locked,
                mk.bond_escrow,
            ]);
            for kind in ALL_KINDS {
                let md = metadata_pda(&kind.mint(mk));
                if Some(md) != except_metadata {
                    keys.push(md);
                }
            }
        }
        keys.extend_from_slice(extra);
        keys.into_iter()
            .map(|k| (k, self.svm.get_account(&k)))
            .collect()
    }

    /// `set_market_token_metadata` signed by the admin with the canonical accounts for `args.kind`.
    pub fn try_label(&mut self, mk: &MarketKeys, args: &SetTokenMetadataArgs) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let a = SetTokenMetadataAccounts::new(admin.pubkey(), mk, args.kind);
        self.send(&[set_market_token_metadata_ix(&a, args)], &[&admin])
    }

    /// Same with explicit accounts and signers.
    pub fn label_with(
        &mut self,
        a: &SetTokenMetadataAccounts,
        args: &SetTokenMetadataArgs,
        signers: &[&Keypair],
    ) -> TransactionResult {
        self.send(&[set_market_token_metadata_ix(a, args)], signers)
    }
}

// =============================================================================================
// SPEC v0.12 §7.7: `set_dispute_window(seconds: i64)` and the `DisputeWindowSet` event
// =============================================================================================
//
// ASSUMPTIONS (from §7.7 only):
// * Instruction data = `sha256("global:set_dispute_window")[..8]` ‖ `seconds` (i64 LE).
// * Accounts, in this order: `admin` (signer, read-only), `config` (writable). Nothing else.
// * Event wire form: one log line `Program data: <base64(data)>`, `data` =
//   `sha256("event:DisputeWindowSet")[..8]` ‖ `old_seconds` i64 LE ‖ `new_seconds` i64 LE ‖
//   `admin` 32 bytes (56 bytes).

/// Byte range of `Config.dispute_window` in the raw `Config` account data: the 8-byte account
/// discriminator, then `admin` (32), `usdc_mint` (32), `fee_bps` (2), `protocol_fee_share_bps` (2),
/// `oracle_signers` (5 x 32), `oracle_signer_count` (1), `threshold` (1) (§7.1 layout table).
pub const CONFIG_DISPUTE_WINDOW_OFFSET: usize = 8 + 32 + 32 + 2 + 2 + 5 * 32 + 1 + 1;
pub const CONFIG_DISPUTE_WINDOW_RANGE: std::ops::Range<usize> =
    CONFIG_DISPUTE_WINDOW_OFFSET..CONFIG_DISPUTE_WINDOW_OFFSET + 8;

/// Length of the `DisputeWindowSet` event data (8 + 8 + 8 + 32).
pub const DISPUTE_WINDOW_SET_EVENT_LEN: usize = 56;

/// Anchor event discriminator `sha256("event:<Name>")[..8]`.
pub fn event_discriminator(name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("event:{name}").as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&h[..8]);
    d
}

/// The expected `DisputeWindowSet` event bytes (SPEC §7.7 wire form).
pub fn dispute_window_set_event(old_seconds: i64, new_seconds: i64, admin: &Address) -> Vec<u8> {
    let mut v = event_discriminator("DisputeWindowSet").to_vec();
    v.extend_from_slice(&old_seconds.to_le_bytes());
    v.extend_from_slice(&new_seconds.to_le_bytes());
    v.extend_from_slice(admin.as_ref());
    assert_eq!(v.len(), DISPUTE_WINDOW_SET_EVENT_LEN);
    v
}

/// `set_dispute_window(seconds)` (SPEC §7.7). `admin` is passed read-only (the spec: signer, not
/// writable); `admin_signs = false` leaves the signer flag off.
pub fn set_dispute_window_ix(
    admin: Address,
    admin_signs: bool,
    config: Address,
    seconds: i64,
) -> Instruction {
    anchor_ix(
        "set_dispute_window",
        &seconds,
        vec![AccountMeta::new_readonly(admin, admin_signs), w(config)],
    )
}

/// Standard base64 (RFC 4648, with `=` padding) decoder; `None` on any malformed input. The
/// integration tests have no base64 dependency, and `sol_log_data` logs standard base64.
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a') as u32 + 26),
            b'0'..=b'9' => Some((c - b'0') as u32 + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let b = s.as_bytes();
    if b.is_empty() || !b.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(b.len() / 4 * 3);
    let chunks = b.len() / 4;
    for (i, chunk) in b.chunks(4).enumerate() {
        let last = i + 1 == chunks;
        let pad = chunk.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return None;
        }
        let mut n: u32 = 0;
        for (j, &c) in chunk.iter().enumerate() {
            let v = if j >= 4 - pad { 0 } else { val(c)? };
            n = (n << 6) | v;
        }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        out.extend_from_slice(&bytes[..3 - pad]);
    }
    Some(out)
}

/// Every `Program data:` log line of a transaction, in order, as raw text after the prefix.
pub fn program_data_lines(r: &TransactionResult) -> Vec<String> {
    logs_of(r)
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: ").map(|s| s.to_string()))
        .collect()
}

/// The `Program data:` lines logged while this program (`PROGRAM_ID`) is the innermost running
/// program, tracked through the runtime's `invoke [n]` / `success` / `failed` lines.
pub fn program_data_lines_of_pow(r: &TransactionResult) -> Vec<String> {
    let invoke = format!("Program {PROGRAM_ID} invoke [");
    let mut stack: Vec<bool> = Vec::new();
    let mut out = Vec::new();
    for l in logs_of(r) {
        let is_payload = l.starts_with("Program log:") || l.starts_with("Program data:");
        if !is_payload && l.starts_with("Program ") && l.contains(" invoke [") {
            stack.push(l.starts_with(&invoke));
        } else if l.starts_with("Program ")
            && (l.ends_with(" success") || l.contains(" failed: "))
            && !l.starts_with("Program log:")
            && !l.starts_with("Program data:")
            && !l.starts_with("Program return:")
            && !l.contains(" consumed ")
        {
            stack.pop();
        } else if let Some(d) = l.strip_prefix("Program data: ") {
            if stack.last() == Some(&true) {
                out.push(d.to_string());
            }
        }
    }
    out
}

impl Env {
    /// `set_dispute_window(seconds)` signed and paid by the admin, canonical `config`.
    pub fn try_set_dispute_window(&mut self, seconds: i64) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let ix = set_dispute_window_ix(admin.pubkey(), true, config_pda().0, seconds);
        self.send(&[ix], &[&admin])
    }

    /// `set_dispute_window(seconds)` by the admin; asserts success, the §7.7 effect on `Config`
    /// (only the 8 `dispute_window` bytes change), the event, and the invariants.
    #[track_caller]
    pub fn set_dispute_window(&mut self, seconds: i64) {
        let before = self.raw_data(&config_pda().0);
        let old = self.config().dispute_window;
        let r = self.try_set_dispute_window(seconds);
        assert_ok(&r, &format!("set_dispute_window({seconds})"));
        let after = self.raw_data(&config_pda().0);
        let mut expected = before.clone();
        expected[CONFIG_DISPUTE_WINDOW_RANGE].copy_from_slice(&seconds.to_le_bytes());
        assert_eq!(
            after, expected,
            "set_dispute_window({seconds}): only Config.dispute_window changes"
        );
        assert_eq!(self.config().dispute_window, seconds);
        let lines = program_data_lines(&r);
        assert_eq!(lines.len(), 1, "exactly one Program data line: {lines:?}");
        let admin = self.admin.pubkey();
        assert_eq!(
            base64_decode(&lines[0]),
            Some(dispute_window_set_event(old, seconds, &admin)),
            "DisputeWindowSet event bytes"
        );
        self.check_invariants();
    }

    /// Full account snapshot (lamports, owner, data, executable) of every account a market owns
    /// (Market, mints, vault, pools, `lp_locked`, bond escrow when they exist), the fee vault and
    /// the USDC mint. `None` = the account does not exist.
    pub fn world_snapshot(&self) -> Vec<(Address, Option<Account>)> {
        let mut keys = vec![fee_vault_pda().0, self.usdc_mint];
        for mk in &self.markets {
            keys.extend_from_slice(&[
                mk.market,
                mk.yes_mint,
                mk.no_mint,
                mk.lp_mint,
                mk.vault,
                mk.pool_yes,
                mk.pool_no,
                mk.lp_locked,
                mk.bond_escrow,
            ]);
        }
        keys.into_iter()
            .map(|k| (k, self.svm.get_account(&k)))
            .collect()
    }
}

// =============================================================================================
// SPEC v0.13 §7.8: `set_dispute_bond(amount: u64)` and the `DisputeBondSet` event
// =============================================================================================
//
// ASSUMPTIONS (from the v0.13 change, modelled on §7.7):
// * Instruction data = `sha256("global:set_dispute_bond")[..8]` ‖ `amount` (u64 LE).
// * Accounts, in this order: `admin` (signer, read-only), `config` (writable). Nothing else.
// * Event wire form: one log line `Program data: <base64(data)>`, `data` =
//   `sha256("event:DisputeBondSet")[..8]` ‖ `old_amount` u64 LE ‖ `new_amount` u64 LE ‖
//   `admin` 32 bytes (56 bytes).

/// Byte range of `Config.dispute_bond` in the raw `Config` account data (right after
/// `dispute_window`, §7.1 layout table).
pub const CONFIG_DISPUTE_BOND_RANGE: std::ops::Range<usize> =
    CONFIG_DISPUTE_WINDOW_RANGE.end..CONFIG_DISPUTE_WINDOW_RANGE.end + 8;

/// Length of the `DisputeBondSet` event data (8 + 8 + 8 + 32).
pub const DISPUTE_BOND_SET_EVENT_LEN: usize = 56;

/// The expected `DisputeBondSet` event bytes.
pub fn dispute_bond_set_event(old_amount: u64, new_amount: u64, admin: &Address) -> Vec<u8> {
    let mut v = event_discriminator("DisputeBondSet").to_vec();
    v.extend_from_slice(&old_amount.to_le_bytes());
    v.extend_from_slice(&new_amount.to_le_bytes());
    v.extend_from_slice(admin.as_ref());
    assert_eq!(v.len(), DISPUTE_BOND_SET_EVENT_LEN);
    v
}

/// `set_dispute_bond(amount)` (SPEC §7.8). `admin` is passed read-only; `admin_signs = false`
/// leaves the signer flag off.
pub fn set_dispute_bond_ix(
    admin: Address,
    admin_signs: bool,
    config: Address,
    amount: u64,
) -> Instruction {
    anchor_ix(
        "set_dispute_bond",
        &amount,
        vec![AccountMeta::new_readonly(admin, admin_signs), w(config)],
    )
}

impl Env {
    /// `set_dispute_bond(amount)` signed and paid by the admin, canonical `config`.
    pub fn try_set_dispute_bond(&mut self, amount: u64) -> TransactionResult {
        let admin = self.admin.insecure_clone();
        let ix = set_dispute_bond_ix(admin.pubkey(), true, config_pda().0, amount);
        self.send(&[ix], &[&admin])
    }

    /// `set_dispute_bond(amount)` by the admin; asserts success, the §7.8 effect on `Config` (only
    /// the 8 `dispute_bond` bytes change), no market account changes, the event, and the
    /// invariants.
    #[track_caller]
    pub fn set_dispute_bond(&mut self, amount: u64) {
        let before = self.raw_data(&config_pda().0);
        let world = self.world_snapshot();
        let old = self.config().dispute_bond;
        let r = self.try_set_dispute_bond(amount);
        assert_ok(&r, &format!("set_dispute_bond({amount})"));
        let mut expected = before.clone();
        expected[CONFIG_DISPUTE_BOND_RANGE].copy_from_slice(&amount.to_le_bytes());
        assert_eq!(
            self.raw_data(&config_pda().0),
            expected,
            "set_dispute_bond({amount}): only Config.dispute_bond changes"
        );
        assert_eq!(self.config().dispute_bond, amount);
        assert_eq!(
            self.world_snapshot(),
            world,
            "set_dispute_bond({amount}): no market account, fee vault or mint changes"
        );
        let lines = program_data_lines(&r);
        assert_eq!(lines.len(), 1, "exactly one Program data line: {lines:?}");
        let admin = self.admin.pubkey();
        assert_eq!(
            base64_decode(&lines[0]),
            Some(dispute_bond_set_event(old, amount, &admin)),
            "DisputeBondSet event bytes"
        );
        self.check_invariants();
    }
}
