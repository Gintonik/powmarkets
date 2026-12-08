//! One module per instruction (SPEC §7.1, §7.3, §7.4, §7.5, §7.6, §7.7, §7.8).

use anchor_lang::prelude::*;
use anchor_spl::token::{self, MintTo};

use crate::constants::MARKET_SEED;
use crate::errors::PowError;

pub mod add_liquidity;
pub mod admin_resolve;
pub mod buy;
pub mod create_market;
pub mod dispute;
pub mod finalize;
pub mod init_config;
pub mod merge_set;
pub mod mint_set;
pub mod propose_resolution;
pub mod redeem;
pub mod remove_liquidity;
pub mod seed_liquidity;
pub mod sell;
pub mod set_dispute_bond;
pub mod set_dispute_window;
pub mod set_market_token_metadata;
pub mod set_paused;
pub mod void_market;
pub mod void_stale_dispute;
pub mod withdraw_treasury;

pub use add_liquidity::*;
pub use admin_resolve::*;
pub use buy::*;
pub use create_market::*;
pub use dispute::*;
pub use finalize::*;
pub use init_config::*;
pub use merge_set::*;
pub use mint_set::*;
pub use propose_resolution::*;
pub use redeem::*;
pub use remove_liquidity::*;
pub use seed_liquidity::*;
pub use sell::*;
pub use set_dispute_bond::*;
pub use set_dispute_window::*;
pub use set_market_token_metadata::*;
pub use set_paused::*;
pub use void_market::*;
pub use void_stale_dispute::*;
pub use withdraw_treasury::*;

/// SPEC §7.3 `k` check (defence in depth) for `add_liquidity`, `buy` and `sell`:
/// `y_new · n_new ≥ y · n` in u128 from the stored reserves, else `MathError`.
pub(crate) fn require_k_not_decreased(y: u64, n: u64, y_new: u64, n_new: u64) -> Result<()> {
    let k_old = u128::from(y)
        .checked_mul(u128::from(n))
        .ok_or(PowError::MathError)?;
    let k_new = u128::from(y_new)
        .checked_mul(u128::from(n_new))
        .ok_or(PowError::MathError)?;
    require!(k_new >= k_old, PowError::MathError);
    Ok(())
}

/// Market PDA signer seeds `["market", market_id LE, bump]` (SPEC §7.3, §7.4).
pub(crate) fn market_signer_seeds<'a>(id_bytes: &'a [u8; 8], bump: &'a [u8; 1]) -> [&'a [u8]; 3] {
    [MARKET_SEED, id_bytes, bump]
}

/// `mint_to` signed by the market PDA; a quantity of 0 is skipped (SPEC §7.3 allows either).
pub(crate) fn mint_to_nonzero<'info>(
    token_program: Pubkey,
    mint: AccountInfo<'info>,
    to: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    signer_seeds: &[&[&[u8]]],
    qty: u64,
) -> Result<()> {
    if qty == 0 {
        return Ok(());
    }
    token::mint_to(
        CpiContext::new_with_signer(
            token_program,
            MintTo {
                mint,
                to,
                authority,
            },
            signer_seeds,
        ),
        qty,
    )
}
