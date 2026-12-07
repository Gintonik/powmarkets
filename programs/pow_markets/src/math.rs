//! Pure constant-product AMM math (SPEC §3, fee split §3.4). No Solana dependencies, so it can be
//! unit- and property-tested on its own. Every function returns `None` on overflow,
//! division by zero, or an empty result, and rounds in favour of the pool.

pub const BPS: u64 = 10_000;
pub const MIN_LIQUIDITY: u64 = 1_000;

/// Result of a buy (SPEC §3.1): tokens out and the new reserves (bought side, other side).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuyQuote {
    pub fee: u64,
    pub out: u64,
    pub new_reserve_bought: u64,
    pub new_reserve_other: u64,
}

/// Result of a sell (SPEC §3.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SellQuote {
    pub fee: u64,
    pub gross: u64,
    pub tokens_in: u64,
    pub new_reserve_sold: u64,
    pub new_reserve_other: u64,
}

/// Initial reserves for a seed of `amount` sets at opening YES probability `p_bps`
/// (SPEC §3.3). Returns (yes_reserve, no_reserve, yes_returned, no_returned).
pub fn seed_reserves(amount: u64, p_bps: u64) -> Option<(u64, u64, u64, u64)> {
    // Step 1: require L > MIN_LIQUIDITY and 100 <= p <= 9_900.
    if amount <= MIN_LIQUIDITY || !(100..=9_900).contains(&p_bps) {
        return None;
    }
    let l = u128::from(amount);
    let p = u128::from(p_bps);
    let q = u128::from(BPS).checked_sub(p)?;
    if p_bps >= 5_000 {
        // Step 3 (p >= 5000): n = L, y = floor(L * (BPS - p) / p).
        let y = to_u64(l.checked_mul(q)?.checked_div(p)?)?;
        // Step 3: require the smaller reserve > 0.
        if y == 0 {
            return None;
        }
        Some((y, amount, amount.checked_sub(y)?, 0))
    } else {
        // Step 3 (p < 5000): y = L, n = floor(L * p / (BPS - p)).
        let n = to_u64(l.checked_mul(p)?.checked_div(q)?)?;
        // Step 3: require the smaller reserve > 0.
        if n == 0 {
            return None;
        }
        Some((amount, n, 0, amount.checked_sub(n)?))
    }
}

/// Buy outcome tokens with `amount_in` USDC against reserves
/// (`reserve_bought`, `reserve_other`).
pub fn quote_buy(
    amount_in: u64,
    reserve_bought: u64,
    reserve_other: u64,
    fee_bps: u64,
) -> Option<BuyQuote> {
    // §3.0: reject zero inputs and fee_bps >= BPS.
    if amount_in == 0 || reserve_bought == 0 || reserve_other == 0 || fee_bps >= BPS {
        return None;
    }
    // Step 3 bound first: y1 = y + a and n1 = n + a must fit in u64 (so k below fits in u128).
    let y1 = u128::from(reserve_bought.checked_add(amount_in)?);
    let n1 = u128::from(reserve_other.checked_add(amount_in)?);
    // Step 1: fee = ceil(a * fee_bps / BPS).
    let fee = to_u64(ceil_div(
        u128::from(amount_in).checked_mul(u128::from(fee_bps))?,
        u128::from(BPS),
    )?)?;
    // Step 2: k = (y + fee) * (n + fee), the post-fee product.
    let k = u128::from(reserve_bought)
        .checked_add(u128::from(fee))?
        .checked_mul(u128::from(reserve_other).checked_add(u128::from(fee))?)?;
    // Step 4: y2 = ceil(k / n1), rounded up in favour of the pool.
    let y2 = ceil_div(k, n1)?;
    // Step 5: out = y1 - y2, require out > 0.
    let out = to_u64(y1.checked_sub(y2)?)?;
    if out == 0 {
        return None;
    }
    // Step 6: build the quote.
    Some(BuyQuote {
        fee,
        out,
        new_reserve_bought: to_u64(y2)?,
        new_reserve_other: to_u64(n1)?,
    })
}

/// Sell outcome tokens so the user receives exactly `amount_out` USDC net.
pub fn quote_sell(
    amount_out: u64,
    reserve_sold: u64,
    reserve_other: u64,
    fee_bps: u64,
) -> Option<SellQuote> {
    // §3.0: reject zero inputs and fee_bps >= BPS.
    if amount_out == 0 || reserve_sold == 0 || reserve_other == 0 || fee_bps >= BPS {
        return None;
    }
    let y = u128::from(reserve_sold);
    let n = u128::from(reserve_other);
    // Pre-trade k = y * n (fits: product of two u64 values).
    let k = y.checked_mul(n)?;
    // Step 1: r_gross = ceil(r * BPS / (BPS - fee_bps)), fee = r_gross - r.
    let gross = ceil_div(
        u128::from(amount_out).checked_mul(u128::from(BPS))?,
        u128::from(BPS.checked_sub(fee_bps)?),
    )?;
    let fee = gross.checked_sub(u128::from(amount_out))?;
    // Step 2: require r_gross < n; n1 = n - r_gross, y2 = ceil(k / n1).
    if gross >= n {
        return None;
    }
    let n1 = n.checked_sub(gross)?;
    let y2 = ceil_div(k, n1)?;
    // Step 3: tokens_in = y2 + r_gross - y, require tokens_in > 0.
    let tokens_in = to_u64(y2.checked_add(gross)?.checked_sub(y)?)?;
    if tokens_in == 0 {
        return None;
    }
    // Step 5: final reserves (y2 + fee, n1 + fee).
    Some(SellQuote {
        fee: to_u64(fee)?,
        gross: to_u64(gross)?,
        tokens_in,
        new_reserve_sold: to_u64(y2.checked_add(fee)?)?,
        new_reserve_other: to_u64(n1.checked_add(fee)?)?,
    })
}

/// Result of a buy with the fee split (SPEC §3.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuySplitQuote {
    pub fee: u64,
    pub lp_fee: u64,
    pub protocol_fee: u64,
    pub out: u64,
    pub new_reserve_bought: u64,
    pub new_reserve_other: u64,
}

/// Result of a sell with the fee split (SPEC §3.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SellSplitQuote {
    pub fee: u64,
    pub lp_fee: u64,
    pub protocol_fee: u64,
    pub gross: u64,
    pub tokens_in: u64,
    pub new_reserve_sold: u64,
    pub new_reserve_other: u64,
}

/// Split `fee` into `(lp_fee, protocol_fee)` with `protocol_share_bps` (SPEC §3.4).
/// `protocol_fee = floor(fee * s / BPS)` (rounded down, in favour of the pool). Accepts `fee = 0`.
pub fn split_fee(fee: u64, protocol_share_bps: u64) -> Option<(u64, u64)> {
    if protocol_share_bps > BPS {
        return None;
    }
    let protocol_fee = to_u64(
        u128::from(fee)
            .checked_mul(u128::from(protocol_share_bps))?
            .checked_div(u128::from(BPS))?,
    )?;
    let lp_fee = fee.checked_sub(protocol_fee)?;
    Some((lp_fee, protocol_fee))
}

/// Buy with the fee split (SPEC §3.4): the protocol part goes to the treasury, the LP part is
/// added to both reserves before the swap.
pub fn quote_buy_split(
    amount_in: u64,
    reserve_bought: u64,
    reserve_other: u64,
    fee_bps: u64,
    protocol_share_bps: u64,
) -> Option<BuySplitQuote> {
    // Step 1: same None rules as quote_buy, plus s > BPS.
    if amount_in == 0
        || reserve_bought == 0
        || reserve_other == 0
        || fee_bps >= BPS
        || protocol_share_bps > BPS
    {
        return None;
    }
    let y_plus_a = reserve_bought.checked_add(amount_in)?;
    let n_plus_a = reserve_other.checked_add(amount_in)?;
    // Step 2: fee = ceil(a * fee_bps / BPS), split it.
    let fee = to_u64(ceil_div(
        u128::from(amount_in).checked_mul(u128::from(fee_bps))?,
        u128::from(BPS),
    )?)?;
    let (lp_fee, protocol_fee) = split_fee(fee, protocol_share_bps)?;
    // Step 4: k = (y + lp_fee) * (n + lp_fee).
    let k = u128::from(reserve_bought)
        .checked_add(u128::from(lp_fee))?
        .checked_mul(u128::from(reserve_other).checked_add(u128::from(lp_fee))?)?;
    // Step 5: y1 = y + a - protocol_fee, n1 = n + a - protocol_fee.
    let y1 = u128::from(y_plus_a.checked_sub(protocol_fee)?);
    let n1 = u128::from(n_plus_a.checked_sub(protocol_fee)?);
    // Step 6: y2 = ceil(k / n1), out = y1 - y2 > 0.
    let y2 = ceil_div(k, n1)?;
    let out = to_u64(y1.checked_sub(y2)?)?;
    if out == 0 {
        return None;
    }
    // Step 7.
    Some(BuySplitQuote {
        fee,
        lp_fee,
        protocol_fee,
        out,
        new_reserve_bought: to_u64(y2)?,
        new_reserve_other: to_u64(n1)?,
    })
}

/// Sell with the fee split (SPEC §3.4): the seller pays exactly what `quote_sell` says; the
/// protocol part of the fee leaves the reserves for the treasury.
pub fn quote_sell_split(
    amount_out: u64,
    reserve_sold: u64,
    reserve_other: u64,
    fee_bps: u64,
    protocol_share_bps: u64,
) -> Option<SellSplitQuote> {
    // Step 1.
    let q = quote_sell(amount_out, reserve_sold, reserve_other, fee_bps)?;
    if protocol_share_bps > BPS {
        return None;
    }
    // Step 2.
    let (lp_fee, protocol_fee) = split_fee(q.fee, protocol_share_bps)?;
    // Steps 3 and 5.
    Some(SellSplitQuote {
        fee: q.fee,
        lp_fee,
        protocol_fee,
        gross: q.gross,
        tokens_in: q.tokens_in,
        new_reserve_sold: q.new_reserve_sold.checked_sub(protocol_fee)?,
        new_reserve_other: q.new_reserve_other.checked_sub(protocol_fee)?,
    })
}

/// Result of adding liquidity (SPEC §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddLiquidityQuote {
    pub shares: u64,
    pub add_yes: u64,
    pub add_no: u64,
    pub yes_returned: u64,
    pub no_returned: u64,
}

/// Result of removing liquidity (SPEC §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoveLiquidityQuote {
    pub yes_out: u64,
    pub no_out: u64,
}

/// Add `amount` sets of liquidity to reserves (`y`, `n`) with `total_shares` outstanding.
pub fn quote_add_liquidity(
    amount: u64,
    y: u64,
    n: u64,
    total_shares: u64,
) -> Option<AddLiquidityQuote> {
    // §3.0 / step 3: reject zero inputs and total_shares == 0.
    if amount == 0 || y == 0 || n == 0 || total_shares == 0 {
        return None;
    }
    // Step 1: max and min of the reserves.
    let (max, min) = if y >= n { (y, n) } else { (n, y) };
    let l = u128::from(amount);
    // Step 2: the smaller side gets c = ceil(L * min / max); equal reserves give c = L.
    let c = to_u64(ceil_div(l.checked_mul(u128::from(min))?, u128::from(max))?)?;
    // The larger side gets L; equal reserves give c = L.
    let (add_yes, add_no) = if y >= n { (amount, c) } else { (c, amount) };
    // Step 3: shares = floor(L * total_shares / max), require shares > 0.
    let shares = to_u64(
        l.checked_mul(u128::from(total_shares))?
            .checked_div(u128::from(max))?,
    )?;
    if shares == 0 {
        return None;
    }
    // Step 3: new reserves and total_shares must fit in u64.
    y.checked_add(add_yes)?;
    n.checked_add(add_no)?;
    total_shares.checked_add(shares)?;
    // Step 4: the rest of each side is returned to the LP.
    Some(AddLiquidityQuote {
        shares,
        add_yes,
        add_no,
        yes_returned: amount.checked_sub(add_yes)?,
        no_returned: amount.checked_sub(add_no)?,
    })
}

/// Burn `shares` of `total_shares` against reserves (`y`, `n`).
pub fn quote_remove_liquidity(
    shares: u64,
    y: u64,
    n: u64,
    total_shares: u64,
) -> Option<RemoveLiquidityQuote> {
    // §3.0: reject zero inputs.
    if shares == 0 || y == 0 || n == 0 || total_shares == 0 {
        return None;
    }
    // Step 1: require s <= total_shares - MIN_LIQUIDITY (None if total_shares <= MIN_LIQUIDITY).
    let max_shares = total_shares.checked_sub(MIN_LIQUIDITY)?;
    if shares > max_shares {
        return None;
    }
    let s = u128::from(shares);
    let t = u128::from(total_shares);
    // Step 2: yes_out = floor(s * y / T), no_out = floor(s * n / T).
    let yes_out = to_u64(s.checked_mul(u128::from(y))?.checked_div(t)?)?;
    let no_out = to_u64(s.checked_mul(u128::from(n))?.checked_div(t)?)?;
    // Step 2: None only if both outputs are 0.
    if yes_out == 0 && no_out == 0 {
        return None;
    }
    Some(RemoveLiquidityQuote { yes_out, no_out })
}

/// Integer division rounded up; `None` if `den == 0`.
fn ceil_div(num: u128, den: u128) -> Option<u128> {
    let q = num.checked_div(den)?;
    if num.checked_rem(den)? == 0 {
        Some(q)
    } else {
        q.checked_add(1)
    }
}

/// Narrow a u128 to u64; `None` if it does not fit.
fn to_u64(x: u128) -> Option<u64> {
    u64::try_from(x).ok()
}

#[cfg(test)]
mod tests;
