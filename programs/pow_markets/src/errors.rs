//! `PowError`: the error list of SPEC §7.1 (v0.3), with the §7.3 (v0.4), §7.4 (v0.5), §7.5
//! (v0.6) and §7.6 (v0.10) errors appended at the end so earlier error numbers do not change.

use anchor_lang::prelude::*;

#[error_code]
pub enum PowError {
    #[msg("Signer is not authorized for this action")]
    Unauthorized,
    #[msg("Program is paused")]
    Paused,
    #[msg("Market is not in the required state")]
    InvalidState,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Arithmetic overflow or division by zero")]
    MathError,
    #[msg("Slippage limit exceeded")]
    SlippageExceeded,
    #[msg("Fee is above MAX_FEE_BPS")]
    FeeTooHigh,
    #[msg("Opening price must be between MIN_OPENING_P_BPS and MAX_OPENING_P_BPS")]
    InvalidOpeningPrice,
    #[msg("Invalid collateral mint")]
    InvalidMint,
    #[msg("Invalid oracle signer list")]
    InvalidOracleSigners,
    #[msg("Invalid oracle signature threshold")]
    InvalidThreshold,
    #[msg("Invalid dispute window")]
    InvalidDisputeWindow,
    #[msg("Invalid dispute bond")]
    InvalidDisputeBond,
    #[msg("Market id must equal Config.next_market_id")]
    InvalidMarketId,
    #[msg("Resort name must be 1 to MAX_RESORT_LEN bytes")]
    InvalidResort,
    #[msg("Snow threshold must be greater than zero")]
    InvalidSnowThreshold,
    #[msg("Invalid market window")]
    InvalidWindow,
    #[msg("Invalid settlement source (rules_hash is all zeros)")]
    InvalidSources,
    // SPEC §7.3 (v0.4): appended so earlier error numbers do not change.
    #[msg("Amount must be greater than MIN_LIQUIDITY")]
    AmountTooSmall,
    #[msg("The pool cannot quote this amount")]
    QuoteFailed,
    // SPEC §7.4 (v0.5): appended in spec order.
    #[msg("Fee is below MIN_FEE_BPS")]
    FeeTooLow,
    #[msg("Protocol fee share is above MAX_PROTOCOL_FEE_SHARE_BPS")]
    ProtocolShareTooHigh,
    #[msg("Report is not for this program or market")]
    ReportMismatch,
    #[msg("Report source or rules hash differs from the market's")]
    WrongSource,
    #[msg("Invalid report")]
    InvalidReport,
    #[msg("Report nonce is not newer than the last accepted one")]
    StaleReport,
    #[msg("Outcome is not allowed now")]
    OutcomeNotAllowed,
    #[msg("Malformed or non-matching ed25519 instruction")]
    InvalidSignatureInstruction,
    #[msg("Signer is not a configured oracle signer")]
    UnknownSigner,
    #[msg("Not enough distinct oracle signers")]
    NotEnoughSigners,
    #[msg("Dispute window is closed")]
    DisputeWindowClosed,
    #[msg("Dispute window is still open")]
    DisputeWindowOpen,
    #[msg("Too early to void this market")]
    TooEarly,
    // SPEC §7.4 (v0.5 audit fixes): appended so earlier error numbers do not change.
    #[msg("Report arrives at or after window_end + NO_DATA_TIMEOUT")]
    ReportTooLate,
    #[msg(
        "propose_resolution must be top-level, after only ed25519 and Compute Budget instructions"
    )]
    UnexpectedInstruction,
    // SPEC §7.5 (v0.6): appended so earlier error numbers do not change.
    #[msg("Ruling timeout not reached: now <= disputed_at + RULING_TIMEOUT")]
    RulingTimeoutNotReached,
    #[msg("Ruling timeout passed: now > disputed_at + RULING_TIMEOUT")]
    RulingTimeoutPassed,
    // SPEC §7.6 (v0.10): appended so earlier error numbers do not change.
    #[msg("Token name, symbol or uri is empty, too long, or uri has the wrong prefix")]
    InvalidTokenMetadata,
}
