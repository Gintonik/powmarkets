//! `set_market_token_metadata` (SPEC §7.6, v0.10): the admin writes or rewrites the Metaplex Token
//! Metadata label (name, symbol, uri) of one of a market's YES, NO or LP mints. Not blocked by pause,
//! allowed in every market status. Changes no account of this program, no token account and no mint;
//! the only accounts written are the mint's metadata account (via Metaplex) and the admin's lamports.
//!
//! The Metaplex CPIs are hand-built (`CreateMetadataAccountV3`, `UpdateMetadataAccountV2`) to keep
//! the program binary small and avoid the `mpl-token-metadata` crate. The market PDA signs as mint
//! authority and update authority.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::constants::{
    CONFIG_SEED, LP_MINT_SEED, MARKET_SEED, MAX_TOKEN_NAME_LEN, MAX_TOKEN_SYMBOL_LEN,
    MAX_TOKEN_URI_LEN, METADATA_SEED, NO_MINT_SEED, TOKEN_METADATA_PROGRAM_ID, TOKEN_URI_PREFIX,
    YES_MINT_SEED,
};
use crate::errors::PowError;
use crate::instructions::market_signer_seeds;
use crate::state::{Config, Market};

/// Metaplex `MetadataInstruction` borsh tags (enum index).
const IX_UPDATE_METADATA_ACCOUNT_V2: u8 = 15;
const IX_CREATE_METADATA_ACCOUNT_V3: u8 = 33;

/// Which of the market's mints to label (SPEC §7.6). Borsh: `Yes = 0`, `No = 1`, `Lp = 2`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum TokenKind {
    Yes,
    No,
    Lp,
}

impl TokenKind {
    fn seed(self) -> &'static [u8] {
        match self {
            TokenKind::Yes => YES_MINT_SEED,
            TokenKind::No => NO_MINT_SEED,
            TokenKind::Lp => LP_MINT_SEED,
        }
    }

    fn bump(self, market: &Market) -> u8 {
        match self {
            TokenKind::Yes => market.yes_mint_bump,
            TokenKind::No => market.no_mint_bump,
            TokenKind::Lp => market.lp_mint_bump,
        }
    }
}

/// Arguments of `set_market_token_metadata` (SPEC §7.6).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct SetTokenMetadataArgs {
    pub kind: TokenKind,
    pub name: String,
    pub symbol: String,
    pub uri: String,
}

#[derive(Accounts)]
#[instruction(args: SetTokenMetadataArgs)]
pub struct SetMarketTokenMetadata<'info> {
    /// Pays the metadata account's rent and Metaplex's creation fee.
    #[account(mut)]
    pub admin: Signer<'info>,

    // Check 1.
    #[account(
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = admin @ PowError::Unauthorized,
    )]
    pub config: Box<Account<'info, Config>>,

    /// Read-only; signs the CPI as mint authority and update authority.
    #[account(
        seeds = [MARKET_SEED, &market.market_id.to_le_bytes()],
        bump = market.bump,
    )]
    pub market: Box<Account<'info, Market>>,

    /// CHECK: must be exactly this market's YES / NO / LP mint PDA for `args.kind`, checked by the
    /// seeds constraint with the bump stored in `Market` (any other account fails). It is a mint
    /// created by `create_market`; Metaplex itself re-checks it is an SPL mint whose mint
    /// authority is the signing market PDA. Read-only here.
    #[account(
        seeds = [args.kind.seed(), market.key().as_ref()],
        bump = args.kind.bump(&market),
    )]
    pub mint: UncheckedAccount<'info>,

    /// CHECK: Metaplex metadata PDA `["metadata", TOKEN_METADATA_PROGRAM_ID, mint]` under the
    /// Metaplex program (seeds constraint below). Owned and written only by Metaplex through the CPI;
    /// this program only reads its data length to choose create vs update.
    #[account(
        mut,
        seeds = [METADATA_SEED, TOKEN_METADATA_PROGRAM_ID.as_ref(), mint.key().as_ref()],
        bump,
        seeds::program = TOKEN_METADATA_PROGRAM_ID,
    )]
    pub metadata: UncheckedAccount<'info>,

    /// CHECK: pinned to the Metaplex Token Metadata program ID by the address constraint, so no
    /// other program can be invoked here; the runtime rejects the CPI if it is not executable.
    #[account(address = TOKEN_METADATA_PROGRAM_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

/// SPEC §7.6 check 2.
fn validate_args(args: &SetTokenMetadataArgs) -> Result<()> {
    let name = args.name.len();
    let symbol = args.symbol.len();
    let uri = args.uri.as_bytes();
    // The file name after the prefix: non-empty, only `A-Z a-z 0-9 . _ -`, no `..`. A non-empty
    // tail plus the prefix check also gives `uri.len() >= 1`.
    let tail = uri.get(TOKEN_URI_PREFIX.len()..).unwrap_or_default();
    let mut ok = !tail.is_empty();
    let mut prev = 0u8;
    for &b in tail {
        ok &= (b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
            && !(b == b'.' && prev == b'.');
        prev = b;
    }
    require!(
        ok && (1..=MAX_TOKEN_NAME_LEN).contains(&name)
            && (1..=MAX_TOKEN_SYMBOL_LEN).contains(&symbol)
            && uri.len() <= MAX_TOKEN_URI_LEN
            && uri.starts_with(TOKEN_URI_PREFIX),
        PowError::InvalidTokenMetadata
    );
    Ok(())
}

/// Borsh `String`: u32 LE byte length + bytes. Lengths are bounded by `validate_args`.
fn put_str(buf: &mut Vec<u8>, s: &str) {
    // `s.len() <= MAX_TOKEN_URI_LEN` (checked), so the cast cannot truncate.
    buf.extend_from_slice(&(s.len() as u32).to_le_bytes());
    buf.extend_from_slice(s.as_bytes());
}

/// Metaplex `DataV2 { name, symbol, uri, seller_fee_basis_points: 0, creators: None,
/// collection: None, uses: None }`.
fn put_data_v2(buf: &mut Vec<u8>, args: &SetTokenMetadataArgs) {
    put_str(buf, &args.name);
    put_str(buf, &args.symbol);
    put_str(buf, &args.uri);
    buf.extend_from_slice(&0u16.to_le_bytes()); // seller_fee_basis_points
    buf.extend_from_slice(&[0, 0, 0]); // creators, collection, uses: None
}

pub fn process_set_market_token_metadata(
    ctx: Context<SetMarketTokenMetadata>,
    args: SetTokenMetadataArgs,
) -> Result<()> {
    validate_args(&args)?;

    let a = &ctx.accounts;
    let market_key = a.market.key();
    let id_bytes = a.market.market_id.to_le_bytes();
    let bump = [a.market.bump];
    let market_seeds = market_signer_seeds(&id_bytes, &bump);
    let signer_seeds = &[&market_seeds[..]];

    // Grows as the instruction data is written (at most a few hundred bytes).
    let mut data = Vec::new();

    if a.metadata.data_is_empty() {
        // CreateMetadataAccountV3 (rent account omitted).
        data.push(IX_CREATE_METADATA_ACCOUNT_V3);
        put_data_v2(&mut data, &args);
        data.push(1); // is_mutable: true
        data.push(0); // collection_details: None
        let ix = Instruction {
            program_id: TOKEN_METADATA_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(a.metadata.key(), false),
                AccountMeta::new_readonly(a.mint.key(), false),
                AccountMeta::new_readonly(market_key, true),
                AccountMeta::new(a.admin.key(), true),
                AccountMeta::new_readonly(market_key, true),
                AccountMeta::new_readonly(a.system_program.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.metadata.to_account_info(),
                a.mint.to_account_info(),
                a.market.to_account_info(),
                a.admin.to_account_info(),
                a.system_program.to_account_info(),
                a.token_metadata_program.to_account_info(),
            ],
            signer_seeds,
        )?;
    } else {
        // UpdateMetadataAccountV2.
        data.push(IX_UPDATE_METADATA_ACCOUNT_V2);
        data.push(1); // data: Some
        put_data_v2(&mut data, &args);
        data.push(0); // new_update_authority: None
        data.push(0); // primary_sale_happened: None
        data.extend_from_slice(&[1, 1]); // is_mutable: Some(true)
        let ix = Instruction {
            program_id: TOKEN_METADATA_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(a.metadata.key(), false),
                AccountMeta::new_readonly(market_key, true),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.metadata.to_account_info(),
                a.market.to_account_info(),
                a.token_metadata_program.to_account_info(),
            ],
            signer_seeds,
        )?;
    }
    Ok(())
}
