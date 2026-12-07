//! `propose_resolution` (SPEC §5.1, §5.2, §7.4): anyone submits an m-of-n signed oracle report for
//! a `Trading` market. The ed25519 precompile verifies the signatures; this program only checks,
//! through the instructions sysvar, that enough configured signers signed exactly these bytes.
//! It must be a top-level instruction, preceded only by ed25519 and Compute Budget instructions
//! (§5.1, audit L-2), and is accepted only before `window_end + NO_DATA_TIMEOUT` (§5.2, audit L-1).
//! Not blocked by pause.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};

use crate::constants::{
    CONFIG_SEED, MARKET_SEED, MAX_ORACLE_SIGNERS, NO_DATA_TIMEOUT, REPORT_DOMAIN_TAG, REPORT_LEN,
};
use crate::errors::PowError;
use crate::state::{Config, Market, MarketStatus, Outcome};

/// The runtime's ed25519 signature-verification precompile (SPEC §5.1).
pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
/// The Compute Budget program, the only other program allowed before the proposal (SPEC §5.1).
pub const COMPUTE_BUDGET_PROGRAM_ID: Pubkey =
    pubkey!("ComputeBudget111111111111111111111111111111");

/// ed25519 precompile instruction layout: `num_signatures: u8`, one padding byte, then one
/// 14-byte `Ed25519SignatureOffsets` (seven u16 LE) per signature.
const ED25519_HEADER_LEN: usize = 2;
const ED25519_OFFSETS_LEN: usize = 14;
const ED25519_PUBKEY_LEN: usize = 32;
const ED25519_SIGNATURE_LEN: usize = 64;

#[derive(Accounts)]
pub struct ProposeResolution<'info> {
    pub proposer: Signer<'info>,

    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,

    // Check 1.
    #[account(
        mut,
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
        constraint = market.status == MarketStatus::Trading @ PowError::InvalidState,
    )]
    pub market: Box<Account<'info, Market>>,

    /// CHECK: address-checked to be the instructions sysvar (SPEC §7.4); it is only read through
    /// `load_current_index_checked` / `load_instruction_at_checked`, which check the address again.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
}

/// The report fields the program stores (SPEC §5.1).
struct ParsedReport {
    outcome: Outcome,
    value_mm: u32,
    observed_until: i64,
    raw_data_hash: [u8; 32],
    nonce: u64,
}

pub fn process_propose_resolution(
    ctx: Context<ProposeResolution>,
    report: [u8; REPORT_LEN],
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    let a = &ctx.accounts;

    // Check 2: reports are accepted only before the no-data VOID moment, for every outcome.
    let void_at = a
        .market
        .window_end
        .checked_add(NO_DATA_TIMEOUT)
        .ok_or(PowError::MathError)?;
    require!(now < void_at, PowError::ReportTooLate);

    // Checks 3 to 6: fields, outcome rules, instruction context, signatures.
    let r = verify_report(
        &report,
        &market_key,
        &a.market,
        &a.config,
        now,
        &a.instructions_sysvar.to_account_info(),
    )?;

    // Check 7: the deadline must fit in i64.
    let dispute_deadline = now
        .checked_add(a.market.dispute_window)
        .ok_or(PowError::MathError)?;

    let market = &mut ctx.accounts.market;
    market.status = MarketStatus::Proposed;
    market.report_outcome = Some(r.outcome);
    market.report_value_mm = r.value_mm;
    market.report_observed_until = r.observed_until;
    market.report_raw_data_hash = r.raw_data_hash;
    market.last_report_nonce = r.nonce;
    market.proposed_at = now;
    market.dispute_deadline = dispute_deadline;
    Ok(())
}

/// SPEC §7.4 `verify_report`: the §5.1 field checks in table order (check 3), the §5.2 outcome
/// rules (check 4), the §5.1 instruction context (check 5), then the §5.1 signature check (check 6).
fn verify_report(
    report: &[u8; REPORT_LEN],
    market_key: &Pubkey,
    market: &Market,
    config: &Config,
    now: i64,
    instructions_sysvar: &AccountInfo,
) -> Result<ParsedReport> {
    // §5.1 table, in order.
    require!(
        field::<16>(report, 0)? == *REPORT_DOMAIN_TAG,
        PowError::ReportMismatch
    );
    require!(
        field::<32>(report, 16)? == crate::ID.to_bytes(),
        PowError::ReportMismatch
    );
    require!(
        field::<32>(report, 48)? == market_key.to_bytes(),
        PowError::ReportMismatch
    );
    require!(
        u64::from_le_bytes(field::<8>(report, 80)?) == market.market_id,
        PowError::ReportMismatch
    );
    require!(
        u16::from_le_bytes(field::<2>(report, 88)?) == market.source_id,
        PowError::WrongSource
    );
    require!(
        field::<32>(report, 90)? == market.rules_hash,
        PowError::WrongSource
    );
    let outcome = match field::<1>(report, 122)?[0] {
        0 => Outcome::Yes,
        1 => Outcome::No,
        2 => return err!(PowError::OutcomeNotAllowed),
        _ => return err!(PowError::InvalidReport),
    };
    let value_mm = u32::from_le_bytes(field::<4>(report, 123)?);
    let observed_until = i64::from_le_bytes(field::<8>(report, 127)?);
    require!(observed_until <= now, PowError::InvalidReport);
    let raw_data_hash = field::<32>(report, 135)?;
    let nonce = u64::from_le_bytes(field::<8>(report, 167)?);
    require!(nonce > market.last_report_nonce, PowError::StaleReport);

    // §5.2 outcome rules (propose check 4).
    let allowed = match outcome {
        Outcome::Yes => value_mm >= market.threshold_mm && observed_until > market.window_start,
        Outcome::No => value_mm < market.threshold_mm && observed_until >= market.window_end,
        Outcome::Void => false,
    };
    require!(allowed, PowError::OutcomeNotAllowed);

    // §5.1 instruction context (check 5) and signatures (check 6).
    let ed25519_data = earlier_ed25519_data(instructions_sysvar)?;
    verify_signers(report, config, &ed25519_data)?;

    Ok(ParsedReport {
        outcome,
        value_mm,
        observed_until,
        raw_data_hash,
        nonce,
    })
}

/// Fixed-size field of the report at `offset` (bounds-checked; never panics).
fn field<const N: usize>(report: &[u8], offset: usize) -> Result<[u8; N]> {
    let end = offset.checked_add(N).ok_or(PowError::InvalidReport)?;
    let bytes = report.get(offset..end).ok_or(PowError::InvalidReport)?;
    <[u8; N]>::try_from(bytes).map_err(|_| error!(PowError::InvalidReport))
}

/// SPEC §5.1 instruction context (propose check 5): `propose_resolution` runs at top level (no
/// CPI), and every top-level instruction before it is ed25519 or Compute Budget, else
/// `UnexpectedInstruction`. Returns the data of the earlier ed25519 instructions, in order.
fn earlier_ed25519_data(instructions_sysvar: &AccountInfo) -> Result<Vec<Vec<u8>>> {
    require!(
        get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,
        PowError::UnexpectedInstruction
    );
    let current = load_current_index_checked(instructions_sysvar)?;
    let mut ed25519_data = Vec::new();
    for index in 0..current {
        let ix = load_instruction_at_checked(usize::from(index), instructions_sysvar)?;
        if ix.program_id == ED25519_PROGRAM_ID {
            ed25519_data.push(ix.data);
        } else {
            require!(
                ix.program_id == COMPUTE_BUDGET_PROGRAM_ID,
                PowError::UnexpectedInstruction
            );
        }
    }
    Ok(ed25519_data)
}

/// SPEC §5.1 signature check (propose check 6): every earlier ed25519 instruction must sign
/// exactly `report`, and the distinct configured signers must reach `Config.threshold`.
fn verify_signers(
    report: &[u8; REPORT_LEN],
    config: &Config,
    ed25519_data: &[Vec<u8>],
) -> Result<()> {
    let count = usize::from(config.oracle_signer_count);
    let signers = config
        .oracle_signers
        .get(..count)
        .ok_or(PowError::InvalidOracleSigners)?;
    let mut seen = [false; MAX_ORACLE_SIGNERS];
    for data in ed25519_data {
        check_ed25519_data(data, report, signers, &mut seen)?;
    }

    let distinct = seen.iter().filter(|s| **s).count();
    require!(
        distinct >= usize::from(config.threshold),
        PowError::NotEnoughSigners
    );
    Ok(())
}

/// Parses one ed25519 precompile instruction's data with bounds checks. Every entry must keep all
/// its data in this instruction (three indices `u16::MAX`), sign exactly the 175 report bytes, and
/// name a configured signer, which is marked in `seen`.
fn check_ed25519_data(
    data: &[u8],
    report: &[u8; REPORT_LEN],
    signers: &[Pubkey],
    seen: &mut [bool; MAX_ORACLE_SIGNERS],
) -> Result<()> {
    let num = usize::from(*data.first().ok_or(PowError::InvalidSignatureInstruction)?);
    require!(num > 0, PowError::InvalidSignatureInstruction);
    let offsets_end = num
        .checked_mul(ED25519_OFFSETS_LEN)
        .and_then(|x| x.checked_add(ED25519_HEADER_LEN))
        .ok_or(PowError::InvalidSignatureInstruction)?;
    require!(
        data.len() >= offsets_end,
        PowError::InvalidSignatureInstruction
    );

    for i in 0..num {
        let base = i
            .checked_mul(ED25519_OFFSETS_LEN)
            .and_then(|x| x.checked_add(ED25519_HEADER_LEN))
            .ok_or(PowError::InvalidSignatureInstruction)?;
        let signature_offset = read_u16(data, base, 0)?;
        let signature_instruction_index = read_u16(data, base, 1)?;
        let public_key_offset = read_u16(data, base, 2)?;
        let public_key_instruction_index = read_u16(data, base, 3)?;
        let message_data_offset = read_u16(data, base, 4)?;
        let message_data_size = read_u16(data, base, 5)?;
        let message_instruction_index = read_u16(data, base, 6)?;

        require!(
            signature_instruction_index == u16::MAX
                && public_key_instruction_index == u16::MAX
                && message_instruction_index == u16::MAX,
            PowError::InvalidSignatureInstruction
        );
        require!(
            usize::from(message_data_size) == REPORT_LEN,
            PowError::InvalidSignatureInstruction
        );
        let message = slice(data, usize::from(message_data_offset), REPORT_LEN)?;
        require!(
            message == report.as_slice(),
            PowError::InvalidSignatureInstruction
        );
        // The precompile already checked the signature; make sure it lies inside the data too.
        slice(data, usize::from(signature_offset), ED25519_SIGNATURE_LEN)?;
        let public_key = slice(data, usize::from(public_key_offset), ED25519_PUBKEY_LEN)?;

        let position = signers
            .iter()
            .position(|s| s.as_ref() == public_key)
            .ok_or(PowError::UnknownSigner)?;
        // Duplicates count once.
        *seen.get_mut(position).ok_or(PowError::UnknownSigner)? = true;
    }
    Ok(())
}

/// The `k`-th u16 LE field of the offsets struct that starts at `base`.
fn read_u16(data: &[u8], base: usize, k: usize) -> Result<u16> {
    let offset = k
        .checked_mul(2)
        .and_then(|x| x.checked_add(base))
        .ok_or(PowError::InvalidSignatureInstruction)?;
    let bytes = slice(data, offset, 2)?;
    let arr =
        <[u8; 2]>::try_from(bytes).map_err(|_| error!(PowError::InvalidSignatureInstruction))?;
    Ok(u16::from_le_bytes(arr))
}

/// `data[start..start + len]`, or `InvalidSignatureInstruction` if out of bounds.
fn slice(data: &[u8], start: usize, len: usize) -> Result<&[u8]> {
    let end = start
        .checked_add(len)
        .ok_or(PowError::InvalidSignatureInstruction)?;
    data.get(start..end)
        .ok_or_else(|| error!(PowError::InvalidSignatureInstruction))
}
