//! Tests for the pure AMM math, written from SPEC.md v0.2 §3 (incl. §3.0) and §8 only.
//!
//! Notation in comments: `ceil(a/b)` and `floor(a/b)` are integer division rounded up/down.
//! `MAX` is `u64::MAX` = 18_446_744_073_709_551_615.

use super::*;
use proptest::prelude::*;

const MAX: u64 = u64::MAX;

fn w(x: u64) -> u128 {
    x as u128
}

// =====================================================================================
// §3.1 quote_buy: hand-computed unit tests
// =====================================================================================

#[test]
fn buy_yes_symmetric_pool_default_fee() {
    // a=1000, y=n=10_000, fee_bps=200
    // fee = ceil(1000*200/10_000) = ceil(20) = 20
    // y' = n' = 10_020, k = 10_020^2 = 100_400_400
    // y1 = n1 = 11_000
    // y2 = ceil(100_400_400 / 11_000) = ceil(9127.309..) = 9128
    // out = 11_000 - 9128 = 1872
    assert_eq!(
        quote_buy(1000, 10_000, 10_000, 200),
        Some(BuyQuote {
            fee: 20,
            out: 1872,
            new_reserve_bought: 9128,
            new_reserve_other: 11_000
        })
    );
}

#[test]
fn buy_yes_asymmetric_pool() {
    // Buy YES: a=1000, y=6000, n=4000, fee 200
    // fee = 20, y' = 6020, n' = 4020, k = 6020*4020 = 24_200_400
    // y1 = 7000, n1 = 5000, y2 = ceil(24_200_400/5000) = ceil(4840.08) = 4841
    // out = 7000 - 4841 = 2159
    assert_eq!(
        quote_buy(1000, 6000, 4000, 200),
        Some(BuyQuote {
            fee: 20,
            out: 2159,
            new_reserve_bought: 4841,
            new_reserve_other: 5000
        })
    );
}

#[test]
fn buy_no_mirror_asymmetric_pool() {
    // Buy NO on the same pool (y=6000, n=4000): reserve_bought = n = 4000, reserve_other = y = 6000.
    // fee = 20, n' = 4020, y' = 6020, k = 24_200_400
    // n1 = 5000, y1 = 7000, n2 = ceil(24_200_400/7000) = ceil(3457.2) = 3458
    // out = 5000 - 3458 = 1542
    assert_eq!(
        quote_buy(1000, 4000, 6000, 200),
        Some(BuyQuote {
            fee: 20,
            out: 1542,
            new_reserve_bought: 3458,
            new_reserve_other: 7000
        })
    );
}

#[test]
fn buy_fee_zero_is_valid() {
    // a=1000, y=n=10_000, fee 0: fee=0, k=10^8, y1=n1=11_000
    // y2 = ceil(10^8/11_000) = ceil(9090.909..) = 9091, out = 1909
    assert_eq!(
        quote_buy(1000, 10_000, 10_000, 0),
        Some(BuyQuote {
            fee: 0,
            out: 1909,
            new_reserve_bought: 9091,
            new_reserve_other: 11_000
        })
    );
}

#[test]
fn buy_fee_is_rounded_up() {
    // y=n=1_000_000, fee 200.
    // a=49: fee = ceil(9800/10_000) = 1  (floor would be 0)
    //   y'=n'=1_000_001, y1=n1=1_000_049, y2=ceil(1_000_001^2/1_000_049)=999_954, out=95
    assert_eq!(
        quote_buy(49, 1_000_000, 1_000_000, 200),
        Some(BuyQuote {
            fee: 1,
            out: 95,
            new_reserve_bought: 999_954,
            new_reserve_other: 1_000_049
        })
    );
    // a=50: fee = ceil(10_000/10_000) = 1 exactly
    //   y'=n'=1_000_001, y1=n1=1_000_050, y2=999_953, out=97
    assert_eq!(
        quote_buy(50, 1_000_000, 1_000_000, 200),
        Some(BuyQuote {
            fee: 1,
            out: 97,
            new_reserve_bought: 999_953,
            new_reserve_other: 1_000_050
        })
    );
    // a=51: fee = ceil(10_200/10_000) = 2  (floor would be 1)
    //   y'=n'=1_000_002, y1=n1=1_000_051, y2=ceil(1_000_002^2/1_000_051)=999_954, out=97
    assert_eq!(
        quote_buy(51, 1_000_000, 1_000_000, 200),
        Some(BuyQuote {
            fee: 2,
            out: 97,
            new_reserve_bought: 999_954,
            new_reserve_other: 1_000_051
        })
    );
}

#[test]
fn buy_y2_is_rounded_up() {
    // a=1, y=n=10_000, fee 0: k=10^8, y1=n1=10_001
    // 10_001*9_999 = 99_999_999 < 10^8, so y2 = ceil(10^8/10_001) = 10_000 (floor would be 9_999)
    // out = 10_001 - 10_000 = 1
    assert_eq!(
        quote_buy(1, 10_000, 10_000, 0),
        Some(BuyQuote {
            fee: 0,
            out: 1,
            new_reserve_bought: 10_000,
            new_reserve_other: 10_001
        })
    );
}

#[test]
fn buy_smallest_pool_and_amount() {
    // a=1, y=n=1, fee 0: k=1, y1=n1=2, y2=ceil(1/2)=1, out=1
    assert_eq!(
        quote_buy(1, 1, 1, 0),
        Some(BuyQuote {
            fee: 0,
            out: 1,
            new_reserve_bought: 1,
            new_reserve_other: 2
        })
    );
}

#[test]
fn buy_near_u64_max_reserves_fits() {
    // y=n=MAX-10, a=10, fee 0: y1=n1=MAX (fits), k=(MAX-10)^2 = MAX^2 - 20*MAX + 100
    // y2 = ceil(k/MAX) = ceil(MAX - 20 + 100/MAX) = MAX - 19, out = 19
    assert_eq!(
        quote_buy(10, MAX - 10, MAX - 10, 0),
        Some(BuyQuote {
            fee: 0,
            out: 19,
            new_reserve_bought: MAX - 19,
            new_reserve_other: MAX
        })
    );
}

#[test]
fn buy_none_cases() {
    // zero amount / zero reserves
    assert_eq!(quote_buy(0, 10_000, 10_000, 200), None);
    assert_eq!(quote_buy(1000, 0, 10_000, 200), None);
    assert_eq!(quote_buy(1000, 10_000, 0, 200), None);
    assert_eq!(quote_buy(0, 0, 0, 0), None);
    // fee_bps >= BPS
    assert_eq!(quote_buy(1000, 10_000, 10_000, BPS), None);
    assert_eq!(quote_buy(1000, 10_000, 10_000, BPS + 1), None);
    assert_eq!(quote_buy(1000, 10_000, 10_000, MAX), None);
    // out == 0: a=1, fee 200 -> fee=ceil(0.02)=1, a'=0; y=n=10_001 after fee, y2=10_001, out=0
    assert_eq!(quote_buy(1, 10_000, 10_000, 200), None);
    // out == 0: a=1, fee 9999 -> fee=1, a'=0
    assert_eq!(quote_buy(1, 10_000, 10_000, 9_999), None);
    // new reserves overflow u64: y+a or n+a > MAX
    assert_eq!(quote_buy(1, MAX, 10_000, 0), None);
    assert_eq!(quote_buy(1, 10_000, MAX, 0), None);
    assert_eq!(quote_buy(1, MAX, MAX, 0), None);
    assert_eq!(quote_buy(MAX, 1, 1, 0), None);
    assert_eq!(quote_buy(MAX, MAX, MAX, 200), None);
    // one past the near-max case above: y1 = MAX + 1
    assert_eq!(quote_buy(11, MAX - 10, MAX - 10, 0), None);
}

#[test]
fn buy_fee_bps_just_below_bps_is_valid() {
    // fee_bps = 9_999 is < BPS, so it is valid when the result is non-zero.
    // a=10_000, y=n=10_000: fee = ceil(10_000*9_999/10_000) = 9_999, a'=1
    // y'=n'=19_999, k=19_999^2=399_960_001, y1=n1=20_000
    // y2 = ceil(399_960_001/20_000) = ceil(19_998.00005) = 19_999, out = 1
    assert_eq!(
        quote_buy(10_000, 10_000, 10_000, 9_999),
        Some(BuyQuote {
            fee: 9_999,
            out: 1,
            new_reserve_bought: 19_999,
            new_reserve_other: 20_000
        })
    );
}

// =====================================================================================
// §3.2 quote_sell: hand-computed unit tests
// =====================================================================================

#[test]
fn sell_yes_symmetric_pool_default_fee() {
    // r=1000, y=n=10_000, fee 200
    // r_gross = ceil(1000*10_000/9_800) = ceil(1020.408..) = 1021, fee = 21
    // k = 10^8 (pre-trade), n1 = 10_000 - 1021 = 8979
    // y2 = ceil(10^8/8979) = ceil(11137.09..) = 11_138
    // tokens_in = 11_138 + 1021 - 10_000 = 2159
    // final = (11_138 + 21, 8979 + 21) = (11_159, 9000)
    assert_eq!(
        quote_sell(1000, 10_000, 10_000, 200),
        Some(SellQuote {
            fee: 21,
            gross: 1021,
            tokens_in: 2159,
            new_reserve_sold: 11_159,
            new_reserve_other: 9000
        })
    );
}

#[test]
fn sell_yes_asymmetric_pool() {
    // Sell YES: r=1000, y=6000, n=4000, fee 200: r_gross=1021, fee=21
    // k = 24_000_000, n1 = 2979, y2 = ceil(24_000_000/2979) = ceil(8056.39..) = 8057
    // tokens_in = 8057 + 1021 - 6000 = 3078; final = (8078, 3000)
    assert_eq!(
        quote_sell(1000, 6000, 4000, 200),
        Some(SellQuote {
            fee: 21,
            gross: 1021,
            tokens_in: 3078,
            new_reserve_sold: 8078,
            new_reserve_other: 3000
        })
    );
}

#[test]
fn sell_no_mirror_asymmetric_pool() {
    // Sell NO on (y=6000, n=4000): reserve_sold = n = 4000, reserve_other = y = 6000.
    // r_gross=1021, fee=21, k=24_000_000, other1 = 6000-1021 = 4979
    // sold2 = ceil(24_000_000/4979) = ceil(4820.24..) = 4821
    // tokens_in = 4821 + 1021 - 4000 = 1842; final = (4842, 5000)
    assert_eq!(
        quote_sell(1000, 4000, 6000, 200),
        Some(SellQuote {
            fee: 21,
            gross: 1021,
            tokens_in: 1842,
            new_reserve_sold: 4842,
            new_reserve_other: 5000
        })
    );
}

#[test]
fn sell_fee_zero_is_valid() {
    // r=1000, y=n=10_000, fee 0: r_gross=1000, fee=0, n1=9000
    // y2 = ceil(10^8/9000) = ceil(11111.1..) = 11_112, tokens_in = 11_112 + 1000 - 10_000 = 2112
    assert_eq!(
        quote_sell(1000, 10_000, 10_000, 0),
        Some(SellQuote {
            fee: 0,
            gross: 1000,
            tokens_in: 2112,
            new_reserve_sold: 11_112,
            new_reserve_other: 9000
        })
    );
}

#[test]
fn sell_y2_is_rounded_up() {
    // r=1, y=n=10_000, fee 0: r_gross=1, n1=9999
    // 9999*10_001 = 99_999_999 < 10^8, so y2 = ceil(10^8/9999) = 10_002 (floor would be 10_001)
    // tokens_in = 10_002 + 1 - 10_000 = 3
    assert_eq!(
        quote_sell(1, 10_000, 10_000, 0),
        Some(SellQuote {
            fee: 0,
            gross: 1,
            tokens_in: 3,
            new_reserve_sold: 10_002,
            new_reserve_other: 9999
        })
    );
}

#[test]
fn sell_r_gross_just_below_n() {
    // fee 0: r=999, y=n=1000 -> r_gross=999 < 1000, n1=1, y2=10^6, tokens_in=10^6+999-1000=999_999
    assert_eq!(
        quote_sell(999, 1000, 1000, 0),
        Some(SellQuote {
            fee: 0,
            gross: 999,
            tokens_in: 999_999,
            new_reserve_sold: 1_000_000,
            new_reserve_other: 1
        })
    );
    // fee 200: r=979 -> r_gross = ceil(9_790_000/9800) = ceil(998.97..) = 999, fee=20
    // n1 = 1, y2 = 10^6, tokens_in = 999_999, final = (1_000_020, 21)
    assert_eq!(
        quote_sell(979, 1000, 1000, 200),
        Some(SellQuote {
            fee: 20,
            gross: 999,
            tokens_in: 999_999,
            new_reserve_sold: 1_000_020,
            new_reserve_other: 21
        })
    );
}

#[test]
fn sell_fee_bps_just_below_bps_is_valid() {
    // r=2, y=10_000, n=30_000, fee 9_999: r_gross = ceil(20_000/1) = 20_000, fee = 19_998
    // k = 3*10^8, n1 = 10_000, y2 = 30_000, tokens_in = 30_000 + 20_000 - 10_000 = 40_000
    // final = (30_000 + 19_998, 10_000 + 19_998) = (49_998, 29_998)
    assert_eq!(
        quote_sell(2, 10_000, 30_000, 9_999),
        Some(SellQuote {
            fee: 19_998,
            gross: 20_000,
            tokens_in: 40_000,
            new_reserve_sold: 49_998,
            new_reserve_other: 29_998
        })
    );
}

#[test]
fn sell_none_cases() {
    // zero amount / zero reserves
    assert_eq!(quote_sell(0, 10_000, 10_000, 200), None);
    assert_eq!(quote_sell(1000, 0, 10_000, 200), None);
    assert_eq!(quote_sell(1000, 10_000, 0, 200), None);
    assert_eq!(quote_sell(0, 0, 0, 0), None);
    // fee_bps >= BPS (BPS would also divide by zero)
    assert_eq!(quote_sell(1000, 10_000, 10_000, BPS), None);
    assert_eq!(quote_sell(1000, 10_000, 10_000, BPS + 1), None);
    assert_eq!(quote_sell(1000, 10_000, 10_000, MAX), None);
    // r_gross >= n: fee 200, r=980 -> r_gross = ceil(9_800_000/9800) = 1000 = n
    assert_eq!(quote_sell(980, 1000, 1000, 200), None);
    // r_gross == n with fee 0
    assert_eq!(quote_sell(1000, 1000, 1000, 0), None);
    // r_gross > n
    assert_eq!(quote_sell(1001, 1000, 1000, 0), None);
    // fee 9999, r=1 -> r_gross = 10_000 = n
    assert_eq!(quote_sell(1, 10_000, 10_000, 9_999), None);
    // r_gross does not fit u64: r=MAX, fee 200
    assert_eq!(quote_sell(MAX, 10, MAX, 200), None);
    assert_eq!(quote_sell(MAX, MAX, MAX, 200), None);
    // y2 does not fit u64: y=MAX, n=10, r=1, fee 0 -> n1=9, y2=ceil(10*MAX/9) > MAX
    assert_eq!(quote_sell(1, MAX, 10, 0), None);
    // tokens_in does not fit u64: r=MAX-1, y=1, n=MAX, fee 0
    //   r_gross = MAX-1 < n, n1 = 1, y2 = MAX (fits), tokens_in = MAX + (MAX-1) - 1 > MAX
    assert_eq!(quote_sell(MAX - 1, 1, MAX, 0), None);
    // new reserve y2 + fee does not fit u64 (y2 and tokens_in fit):
    //   r=1, y=MAX-2, n=MAX, fee 5000: r_gross = ceil(10_000/5000) = 2, fee = 1
    //   n1 = MAX-2, k = (MAX-2)*MAX, y2 = MAX, tokens_in = MAX + 2 - (MAX-2) = 4
    //   new_reserve_sold = MAX + 1 -> None
    assert_eq!(quote_sell(1, MAX - 2, MAX, 5_000), None);
}

// =====================================================================================
// §3.3 seed_reserves: hand-computed unit tests
// =====================================================================================

#[test]
fn seed_at_fifty_percent() {
    // p=5000 >= 5000: n = L, y = floor(L*5000/5000) = L, returns (L, L, 0, 0)
    assert_eq!(seed_reserves(10_000, 5_000), Some((10_000, 10_000, 0, 0)));
}

#[test]
fn seed_yes_favoured() {
    // L=10_000, p=6000: n = 10_000, y = floor(10_000*4000/6000) = floor(6666.6) = 6666
    // returned (L - y, 0) = (3334, 0). p_yes = 10_000/16_666 = 0.60002 >= 0.6
    assert_eq!(
        seed_reserves(10_000, 6_000),
        Some((6_666, 10_000, 3_334, 0))
    );
}

#[test]
fn seed_no_favoured_mirror() {
    // L=10_000, p=4000: y = 10_000, n = floor(10_000*4000/6000) = 6666
    // returned (0, L - n) = (0, 3334). p_yes = 6666/16_666 = 0.39998 <= 0.4
    assert_eq!(
        seed_reserves(10_000, 4_000),
        Some((10_000, 6_666, 0, 3_334))
    );
}

#[test]
fn seed_both_sides_of_5000() {
    // p=5001 (>= 5000 branch): n = 10_000, y = floor(10_000*4999/5001) = 9996 (5001*9996 = 49_989_996)
    assert_eq!(seed_reserves(10_000, 5_001), Some((9_996, 10_000, 4, 0)));
    // p=4999 (< 5000 branch): y = 10_000, n = floor(10_000*4999/5001) = 9996
    assert_eq!(seed_reserves(10_000, 4_999), Some((10_000, 9_996, 0, 4)));
}

#[test]
fn seed_probability_bounds() {
    // p=100: y = 10_000, n = floor(10_000*100/9900) = floor(101.01) = 101
    assert_eq!(seed_reserves(10_000, 100), Some((10_000, 101, 0, 9_899)));
    // p=9900: n = 10_000, y = floor(10_000*100/9900) = 101
    assert_eq!(seed_reserves(10_000, 9_900), Some((101, 10_000, 9_899, 0)));
}

#[test]
fn seed_smallest_allowed_amount() {
    // L = MIN_LIQUIDITY + 1 = 1001 is the smallest allowed.
    assert_eq!(seed_reserves(1_001, 5_000), Some((1_001, 1_001, 0, 0)));
    // p=100: n = floor(1001*100/9900) = floor(10.11) = 10, returned 991
    assert_eq!(seed_reserves(1_001, 100), Some((1_001, 10, 0, 991)));
    // p=9900: y = 10
    assert_eq!(seed_reserves(1_001, 9_900), Some((10, 1_001, 991, 0)));
}

#[test]
fn seed_u64_max_amount() {
    assert_eq!(seed_reserves(MAX, 5_000), Some((MAX, MAX, 0, 0)));
    // floor(MAX*100/9900) = 186_330_748_219_288_400
    let small = 186_330_748_219_288_400u64;
    assert_eq!(
        seed_reserves(MAX, 9_900),
        Some((small, MAX, MAX - small, 0))
    );
    assert_eq!(seed_reserves(MAX, 100), Some((MAX, small, 0, MAX - small)));
}

#[test]
fn seed_none_cases() {
    // L must be > MIN_LIQUIDITY
    assert_eq!(seed_reserves(0, 5_000), None);
    assert_eq!(seed_reserves(1, 5_000), None);
    assert_eq!(seed_reserves(MIN_LIQUIDITY - 1, 5_000), None);
    assert_eq!(seed_reserves(MIN_LIQUIDITY, 5_000), None);
    // p must be in 100..=9900
    assert_eq!(seed_reserves(10_000, 0), None);
    assert_eq!(seed_reserves(10_000, 1), None);
    assert_eq!(seed_reserves(10_000, 99), None);
    assert_eq!(seed_reserves(10_000, 9_901), None);
    assert_eq!(seed_reserves(10_000, BPS), None);
    assert_eq!(seed_reserves(10_000, MAX), None);
    assert_eq!(seed_reserves(MAX, MAX), None);
    assert_eq!(seed_reserves(0, 0), None);
}

// =====================================================================================
// §3.3 quote_add_liquidity: hand-computed unit tests
// =====================================================================================

#[test]
fn add_yes_larger_exact() {
    // L=1000, y=10_000, n=5000, T=10_000: max=y, min=n
    // add_yes = 1000, c = ceil(1000*5000/10_000) = 500, no_returned = 500
    // shares = floor(1000*10_000/10_000) = 1000
    assert_eq!(
        quote_add_liquidity(1000, 10_000, 5_000, 10_000),
        Some(AddLiquidityQuote {
            shares: 1000,
            add_yes: 1000,
            add_no: 500,
            yes_returned: 0,
            no_returned: 500
        })
    );
}

#[test]
fn add_smaller_side_rounded_up() {
    // L=1000, y=10_000, n=3333, T=7000
    // c = ceil(1000*3333/10_000) = ceil(333.3) = 334, no_returned = 666
    // shares = floor(1000*7000/10_000) = 700
    assert_eq!(
        quote_add_liquidity(1000, 10_000, 3_333, 7_000),
        Some(AddLiquidityQuote {
            shares: 700,
            add_yes: 1000,
            add_no: 334,
            yes_returned: 0,
            no_returned: 666
        })
    );
}

#[test]
fn add_no_larger_mirror() {
    // Mirror: y=3333, n=10_000 -> NO side is larger.
    // add_no = 1000, add_yes = ceil(1000*3333/10_000) = 334, yes_returned = 666, shares = 700
    assert_eq!(
        quote_add_liquidity(1000, 3_333, 10_000, 7_000),
        Some(AddLiquidityQuote {
            shares: 700,
            add_yes: 334,
            add_no: 1000,
            yes_returned: 666,
            no_returned: 0
        })
    );
}

#[test]
fn add_equal_reserves_both_sides_full() {
    // y == n: both sides are the larger side, nothing returned.
    // L=7, y=n=5000, T=5000: shares = floor(7*5000/5000) = 7
    assert_eq!(
        quote_add_liquidity(7, 5_000, 5_000, 5_000),
        Some(AddLiquidityQuote {
            shares: 7,
            add_yes: 7,
            add_no: 7,
            yes_returned: 0,
            no_returned: 0
        })
    );
}

#[test]
fn add_one_unit_on_lopsided_pool() {
    // L=1, y=10_000, n=1, T=10_000: c = ceil(1*1/10_000) = 1 (floor would be 0)
    // shares = floor(1*10_000/10_000) = 1
    assert_eq!(
        quote_add_liquidity(1, 10_000, 1, 10_000),
        Some(AddLiquidityQuote {
            shares: 1,
            add_yes: 1,
            add_no: 1,
            yes_returned: 0,
            no_returned: 0
        })
    );
}

#[test]
fn add_near_u64_max_fits() {
    // L=MAX-1, y=n=1, T=1: shares = MAX-1, new reserves = MAX (fit), new total = MAX (fits)
    assert_eq!(
        quote_add_liquidity(MAX - 1, 1, 1, 1),
        Some(AddLiquidityQuote {
            shares: MAX - 1,
            add_yes: MAX - 1,
            add_no: MAX - 1,
            yes_returned: 0,
            no_returned: 0
        })
    );
}

#[test]
fn add_none_cases() {
    // L = 0
    assert_eq!(quote_add_liquidity(0, 10_000, 10_000, 10_000), None);
    // y = 0
    assert_eq!(quote_add_liquidity(1000, 0, 10_000, 10_000), None);
    // n = 0
    assert_eq!(quote_add_liquidity(1000, 10_000, 0, 10_000), None);
    // total_shares = 0
    assert_eq!(quote_add_liquidity(1000, 10_000, 10_000, 0), None);
    // everything 0
    assert_eq!(quote_add_liquidity(0, 0, 0, 0), None);
    // shares == 0: floor(1*1000/10_000) = 0
    assert_eq!(quote_add_liquidity(1, 10_000, 10_000, 1_000), None);
    // shares == 0: floor(1*1000/MAX) = 0
    assert_eq!(quote_add_liquidity(1, MAX, MAX, 1_000), None);
    // shares do not fit u64: floor((MAX/2)*MAX/2) > MAX
    assert_eq!(quote_add_liquidity(MAX / 2, 2, 2, MAX), None);
    // new reserves 1 + MAX overflow (shares = MAX also overflows T + shares)
    assert_eq!(quote_add_liquidity(MAX, 1, 1, 1), None);
    // new reserves MAX + 1 overflow (T + shares = MAX + 1 also overflows)
    assert_eq!(quote_add_liquidity(1, MAX, MAX, MAX), None);
    // y + 2 = MAX + 1 overflows (T + shares = MAX - 1 + 2 also overflows)
    assert_eq!(quote_add_liquidity(2, MAX - 1, 1, MAX - 1), None);
}

#[test]
fn add_none_when_only_new_reserve_overflows() {
    // Regression (review): every case above that overflows a reserve also overflows
    // total_shares + shares. Here only the reserve overflows.
    // L=2, y=MAX-1, n=1, T=2^63: max = MAX-1 = 2^64-2
    // shares = floor(2 * 2^63 / (2^64 - 2)) = floor(2^64 / (2^64 - 2)) = 1; T + 1 = 2^63 + 1 fits
    // smaller side c = ceil(2*1/(MAX-1)) = 1, n + 1 = 2 fits
    // y + add_yes = MAX - 1 + 2 = MAX + 1 overflows -> None
    assert_eq!(quote_add_liquidity(2, MAX - 1, 1, 1u64 << 63), None);
    // Mirror: NO is the larger side, n + 2 overflows
    assert_eq!(quote_add_liquidity(2, 1, MAX - 1, 1u64 << 63), None);
}

#[test]
fn add_sandwich_cuts_shares_so_instruction_must_enforce_min_shares() {
    // Audit finding, pinned at the pure-math level. SPEC §3.3 therefore requires
    // `add_liquidity(amount, min_shares)` to fail with SlippageExceeded when shares < min_shares;
    // the pure quote itself cannot protect the depositor.
    let (y, n, t, fee_bps) = (1_000_000_000u64, 1_000_000_000u64, 1_000_000_000u64, 200u64);

    // Untouched pool: shares = floor(1e9 * 1e9 / 1e9) = 1e9
    let honest = quote_add_liquidity(1_000_000_000, y, n, t).unwrap();
    assert_eq!(honest.shares, 1_000_000_000);

    // Attacker front-runs with a 1e9 YES buy:
    // fee = ceil(1e9*200/1e4) = 20_000_000; y' = n' = 1_020_000_000, k = 1.0404e18
    // y1 = n1 = 2e9; y2 = ceil(1.0404e18 / 2e9) = 520_200_000; out = 2e9 - 520_200_000 = 1_479_800_000
    let b = quote_buy(1_000_000_000, y, n, fee_bps).unwrap();
    assert_eq!(
        b,
        BuyQuote {
            fee: 20_000_000,
            out: 1_479_800_000,
            new_reserve_bought: 520_200_000,
            new_reserve_other: 2_000_000_000
        }
    );

    // Victim adds 1e9 on (y=520_200_000, n=2e9, T=1e9): max = 2e9
    // shares = floor(1e9 * 1e9 / 2e9) = 500_000_000 (half of the honest quote)
    // add_no = 1e9; add_yes = ceil(1e9 * 520_200_000 / 2e9) = 260_100_000, yes_returned = 739_900_000
    let victim = quote_add_liquidity(1_000_000_000, b.new_reserve_bought, b.new_reserve_other, t);
    assert_eq!(
        victim,
        Some(AddLiquidityQuote {
            shares: 500_000_000,
            add_yes: 260_100_000,
            add_no: 1_000_000_000,
            yes_returned: 739_900_000,
            no_returned: 0
        })
    );
    // A depositor who quoted on the untouched pool and passes min_shares = honest.shares
    // must be rejected by the instruction.
    assert!(victim.unwrap().shares < honest.shares);
}

#[test]
fn add_none_when_total_shares_overflow() {
    // §3.3: None if total_shares + shares does not fit u64.
    // L=2, y=n=2, T=MAX-1: shares = floor(2*(MAX-1)/2) = MAX-1 (fits), new reserves 4 (fit),
    // but T + shares = 2*MAX - 2 > MAX -> None
    assert_eq!(quote_add_liquidity(2, 2, 2, MAX - 1), None);
    // L=1, y=n=1, T=MAX: shares = MAX (fits), T + shares overflows -> None
    assert_eq!(quote_add_liquidity(1, 1, 1, MAX), None);
    // L=1, y=n=2, T=MAX-1: shares = floor((MAX-1)/2) = MAX/2, T + shares > MAX -> None
    // L=1, y=n=1: shares = T. T = MAX/2 + 1 = 2^63 -> T + shares = 2^64 = MAX + 1 -> None;
    // T = MAX/2 = 2^63 - 1 -> T + shares = MAX - 1 fits -> Some.
    assert_eq!(quote_add_liquidity(1, 2, 2, MAX - 1), None);
    assert_eq!(quote_add_liquidity(1, 1, 1, MAX / 2 + 1), None);
    assert_eq!(
        quote_add_liquidity(1, 1, 1, MAX / 2),
        Some(AddLiquidityQuote {
            shares: MAX / 2,
            add_yes: 1,
            add_no: 1,
            yes_returned: 0,
            no_returned: 0
        })
    );
}

// =====================================================================================
// §3.3 quote_remove_liquidity: hand-computed unit tests
// =====================================================================================

#[test]
fn remove_basic() {
    // s=1000, y=10_000, n=5000, T=11_000
    // yes_out = floor(1000*10_000/11_000) = floor(909.09) = 909
    // no_out  = floor(1000*5000/11_000) = floor(454.54) = 454
    assert_eq!(
        quote_remove_liquidity(1000, 10_000, 5_000, 11_000),
        Some(RemoveLiquidityQuote {
            yes_out: 909,
            no_out: 454
        })
    );
}

#[test]
fn remove_mirror() {
    // swap y and n: outputs swap
    assert_eq!(
        quote_remove_liquidity(1000, 5_000, 10_000, 11_000),
        Some(RemoveLiquidityQuote {
            yes_out: 454,
            no_out: 909
        })
    );
}

#[test]
fn remove_limit_is_total_minus_min_liquidity() {
    // s = T - MIN_LIQUIDITY = 10_000 is allowed:
    // yes_out = floor(10_000*10_000/11_000) = 9090, no_out = floor(10_000*5000/11_000) = 4545
    assert_eq!(
        quote_remove_liquidity(10_000, 10_000, 5_000, 11_000),
        Some(RemoveLiquidityQuote {
            yes_out: 9_090,
            no_out: 4_545
        })
    );
    // s = T - MIN_LIQUIDITY + 1 is not
    assert_eq!(quote_remove_liquidity(10_001, 10_000, 5_000, 11_000), None);
    assert_eq!(quote_remove_liquidity(11_000, 10_000, 5_000, 11_000), None);
    assert_eq!(quote_remove_liquidity(MAX, 10_000, 5_000, 11_000), None);
}

#[test]
fn remove_total_at_min_liquidity_boundary() {
    // T = MIN_LIQUIDITY + 1, s = 1, y=n=1001: floor(1*1001/1001) = 1 each
    assert_eq!(
        quote_remove_liquidity(1, 1_001, 1_001, MIN_LIQUIDITY + 1),
        Some(RemoveLiquidityQuote {
            yes_out: 1,
            no_out: 1
        })
    );
    assert_eq!(
        quote_remove_liquidity(2, 1_001, 1_001, MIN_LIQUIDITY + 1),
        None
    );
    // T = MIN_LIQUIDITY: nothing can be removed
    assert_eq!(quote_remove_liquidity(1, 1_000, 1_000, MIN_LIQUIDITY), None);
    // T < MIN_LIQUIDITY: T - MIN_LIQUIDITY would underflow; must be None, not a panic
    assert_eq!(
        quote_remove_liquidity(1, 1_000, 1_000, MIN_LIQUIDITY - 1),
        None
    );
    assert_eq!(quote_remove_liquidity(1, 1_000, 1_000, 1), None);
}

#[test]
fn remove_one_side_zero_is_allowed() {
    // s=1, y=20_000, n=100, T=10_000: yes_out = 2, no_out = floor(100/10_000) = 0
    assert_eq!(
        quote_remove_liquidity(1, 20_000, 100, 10_000),
        Some(RemoveLiquidityQuote {
            yes_out: 2,
            no_out: 0
        })
    );
}

#[test]
fn remove_other_side_zero_is_allowed_mirror() {
    // Mirror: s=1, y=100, n=20_000, T=10_000: yes_out = floor(100/10_000) = 0,
    // no_out = floor(20_000/10_000) = 2 -> Some (only both-zero is None)
    assert_eq!(
        quote_remove_liquidity(1, 100, 20_000, 10_000),
        Some(RemoveLiquidityQuote {
            yes_out: 0,
            no_out: 2
        })
    );
}

#[test]
fn remove_u64_max() {
    // s = MAX - 1000, y=n=T=MAX: floor((MAX-1000)*MAX/MAX) = MAX - 1000 (needs u128)
    assert_eq!(
        quote_remove_liquidity(MAX - MIN_LIQUIDITY, MAX, MAX, MAX),
        Some(RemoveLiquidityQuote {
            yes_out: MAX - MIN_LIQUIDITY,
            no_out: MAX - MIN_LIQUIDITY
        })
    );
}

#[test]
fn remove_none_cases() {
    // s = 0
    assert_eq!(quote_remove_liquidity(0, 10_000, 10_000, 11_000), None);
    // zero reserves / zero total
    assert_eq!(quote_remove_liquidity(1000, 0, 10_000, 11_000), None);
    assert_eq!(quote_remove_liquidity(1000, 10_000, 0, 11_000), None);
    assert_eq!(quote_remove_liquidity(1000, 10_000, 10_000, 0), None);
    assert_eq!(quote_remove_liquidity(0, 0, 0, 0), None);
    // both outputs 0: s=1, y=n=100, T=10_000
    assert_eq!(quote_remove_liquidity(1, 100, 100, 10_000), None);
}

// =====================================================================================
// Property tests (SPEC §3, §8)
// =====================================================================================

/// u64 values biased toward the boundaries that matter.
fn edge_u64() -> impl Strategy<Value = u64> {
    prop_oneof![
        Just(0u64),
        Just(1u64),
        Just(2u64),
        Just(99u64),
        Just(100u64),
        Just(MIN_LIQUIDITY - 1),
        Just(MIN_LIQUIDITY),
        Just(MIN_LIQUIDITY + 1),
        Just(4_999u64),
        Just(5_000u64),
        Just(9_900u64),
        Just(9_901u64),
        Just(BPS - 1),
        Just(BPS),
        Just(BPS + 1),
        Just(MAX / 2),
        Just(MAX - MIN_LIQUIDITY),
        Just(MAX - 1),
        Just(MAX),
        0u64..20_000,
        any::<u64>(),
        any::<u64>(),
    ]
}

fn reserve() -> impl Strategy<Value = u64> {
    1u64..=1_000_000_000_000
}

fn fee() -> impl Strategy<Value = u64> {
    prop_oneof![
        Just(0u64),
        Just(200u64),
        Just(BPS - 1),
        0u64..BPS,
        0u64..1_000
    ]
}

fn cfg() -> ProptestConfig {
    ProptestConfig::with_cases(256)
}

proptest! {
    #![proptest_config(cfg())]

    // ---------------------------------------------------------------- 6. never panics

    #[test]
    fn prop_seed_never_panics(l in edge_u64(), p in edge_u64()) {
        // The assertion is trivially true; a panic inside the call is the failure.
        let r = seed_reserves(l, p);
        prop_assert!(r.is_some() || r.is_none());
    }

    #[test]
    fn prop_buy_never_panics(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        // The assertion is trivially true; a panic inside the call is the failure.
        let r = quote_buy(a, y, n, f);
        prop_assert!(r.is_some() || r.is_none());
    }

    #[test]
    fn prop_sell_never_panics(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        // The assertion is trivially true; a panic inside the call is the failure.
        let r = quote_sell(a, y, n, f);
        prop_assert!(r.is_some() || r.is_none());
    }

    #[test]
    fn prop_add_never_panics(l in edge_u64(), y in edge_u64(), n in edge_u64(), t in edge_u64()) {
        // The assertion is trivially true; a panic inside the call is the failure.
        let r = quote_add_liquidity(l, y, n, t);
        prop_assert!(r.is_some() || r.is_none());
    }

    #[test]
    fn prop_remove_never_panics(s in edge_u64(), y in edge_u64(), n in edge_u64(), t in edge_u64()) {
        // The assertion is trivially true; a panic inside the call is the failure.
        let r = quote_remove_liquidity(s, y, n, t);
        prop_assert!(r.is_some() || r.is_none());
    }

    // ------------------------------------- §3.0 preconditions + 7. conservation (any u64)

    #[test]
    fn prop_buy_some_implies_spec(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        if let Some(q) = quote_buy(a, y, n, f) {
            prop_assert!(a > 0 && y > 0 && n > 0 && f < BPS);
            prop_assert!(q.out > 0);
            prop_assert!(q.fee <= a);
            // fee = ceil(a * f / BPS)
            prop_assert!(w(q.fee) * w(BPS) >= w(a) * w(f));
            prop_assert!(q.fee == 0 || w(q.fee - 1) * w(BPS) < w(a) * w(f));
            // n1 = n + a; y2 + out = y1 = y + a
            prop_assert_eq!(w(q.new_reserve_other), w(n) + w(a));
            prop_assert_eq!(w(q.new_reserve_bought) + w(q.out), w(y) + w(a));
            prop_assert!(q.new_reserve_bought > 0);
            // y2 = ceil(k / n1), k = (y + fee)(n + fee)
            let k = (w(y) + w(q.fee)) * (w(n) + w(q.fee));
            let n1 = w(q.new_reserve_other);
            prop_assert!(w(q.new_reserve_bought) * n1 >= k);
            prop_assert!(w(q.new_reserve_bought - 1) * n1 < k);
        }
    }

    #[test]
    fn prop_sell_some_implies_spec(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        if let Some(q) = quote_sell(r, y, n, f) {
            prop_assert!(r > 0 && y > 0 && n > 0 && f < BPS);
            prop_assert!(q.tokens_in > 0);
            // gross = ceil(r * BPS / (BPS - f)), fee = gross - r
            prop_assert_eq!(w(q.gross), w(r) + w(q.fee));
            let den = w(BPS - f);
            prop_assert!(w(q.gross) * den >= w(r) * w(BPS));
            prop_assert!(w(q.gross - 1) * den < w(r) * w(BPS));
            // gross < n
            prop_assert!(q.gross < n);
            // final other = n - gross + fee = n - r
            prop_assert_eq!(w(q.new_reserve_other), w(n) - w(r));
            // y2 = final_sold - fee; tokens_in = y2 + gross - y
            prop_assert!(q.new_reserve_sold >= q.fee);
            let y2 = w(q.new_reserve_sold) - w(q.fee);
            prop_assert!(y2 > 0);
            prop_assert_eq!(w(q.tokens_in) + w(y), y2 + w(q.gross));
            // y2 = ceil(k / n1), k = y * n (pre-trade), n1 = n - gross
            let k = w(y) * w(n);
            let n1 = w(n) - w(q.gross);
            prop_assert!(y2 * n1 >= k);
            prop_assert!((y2 - 1) * n1 < k);
        }
    }

    #[test]
    fn prop_seed_some_implies_spec(l in edge_u64(), p in edge_u64()) {
        if let Some((y, n, yr, nr)) = seed_reserves(l, p) {
            prop_assert!(l > MIN_LIQUIDITY);
            prop_assert!((100..=9_900).contains(&p));
            prop_assert!(y > 0 && n > 0);
            prop_assert_eq!(w(y) + w(yr), w(l));
            prop_assert_eq!(w(n) + w(nr), w(l));
            if p >= 5_000 {
                prop_assert_eq!(n, l);
                prop_assert_eq!(nr, 0);
                prop_assert_eq!(w(y), w(l) * w(BPS - p) / w(p));
            } else {
                prop_assert_eq!(y, l);
                prop_assert_eq!(yr, 0);
                prop_assert_eq!(w(n), w(l) * w(p) / w(BPS - p));
            }
        }
    }

    #[test]
    fn prop_add_some_implies_spec(l in edge_u64(), y in edge_u64(), n in edge_u64(), t in edge_u64()) {
        if let Some(q) = quote_add_liquidity(l, y, n, t) {
            prop_assert!(l > 0 && y > 0 && n > 0 && t > 0);
            prop_assert!(q.shares > 0);
            prop_assert_eq!(w(q.add_yes) + w(q.yes_returned), w(l));
            prop_assert_eq!(w(q.add_no) + w(q.no_returned), w(l));
            // new reserves fit u64 (§3.0)
            prop_assert!(w(y) + w(q.add_yes) <= w(MAX));
            prop_assert!(w(n) + w(q.add_no) <= w(MAX));
            prop_assert!(w(t) + w(q.shares) <= w(MAX));
            let (mx, mn) = if y >= n { (y, n) } else { (n, y) };
            // shares = floor(L * T / max)
            prop_assert_eq!(w(q.shares), w(l) * w(t) / w(mx));
            // larger side gets all L; smaller side gets c = ceil(L * min / max)
            let c = (w(l) * w(mn)).div_ceil(w(mx));
            if y >= n {
                prop_assert_eq!(q.add_yes, l);
                prop_assert_eq!(q.yes_returned, 0);
            }
            if n >= y {
                prop_assert_eq!(q.add_no, l);
                prop_assert_eq!(q.no_returned, 0);
            }
            if y > n {
                prop_assert_eq!(w(q.add_no), c);
            }
            if n > y {
                prop_assert_eq!(w(q.add_yes), c);
            }
        }
    }

    #[test]
    fn prop_remove_some_implies_spec(s in edge_u64(), y in edge_u64(), n in edge_u64(), t in edge_u64()) {
        if let Some(q) = quote_remove_liquidity(s, y, n, t) {
            prop_assert!(s > 0 && y > 0 && n > 0);
            prop_assert!(t > MIN_LIQUIDITY);
            prop_assert!(s <= t - MIN_LIQUIDITY);
            prop_assert!(q.yes_out > 0 || q.no_out > 0);
            prop_assert_eq!(w(q.yes_out), w(s) * w(y) / w(t));
            prop_assert_eq!(w(q.no_out), w(s) * w(n) / w(t));
            // §8.9: pool never empties
            prop_assert!(q.yes_out < y);
            prop_assert!(q.no_out < n);
        }
    }

    // --------------------------------------------------- 1. k never decreases (buy/sell)

    #[test]
    fn prop_k_non_decreasing_buy(a in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in fee()) {
        if let Some(q) = quote_buy(a, y, n, f) {
            prop_assert!(w(q.new_reserve_bought) * w(q.new_reserve_other) >= w(y) * w(n));
        }
    }

    #[test]
    fn prop_k_non_decreasing_sell(r in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in fee()) {
        if let Some(q) = quote_sell(r, y, n, f) {
            prop_assert!(w(q.new_reserve_sold) * w(q.new_reserve_other) >= w(y) * w(n));
        }
    }

    #[test]
    fn prop_k_non_decreasing_any_u64(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        if let Some(q) = quote_buy(a, y, n, f) {
            prop_assert!(w(q.new_reserve_bought) * w(q.new_reserve_other) >= w(y) * w(n));
        }
        if let Some(q) = quote_sell(a, y, n, f) {
            prop_assert!(w(q.new_reserve_sold) * w(q.new_reserve_other) >= w(y) * w(n));
        }
    }

    #[test]
    fn prop_k_non_decreasing_trade_sequence(
        y0 in reserve(),
        n0 in reserve(),
        f in fee(),
        ops in proptest::collection::vec((any::<bool>(), any::<bool>(), 1u64..=10_000_000_000), 1..20),
    ) {
        // Random sequence of buy/sell YES/NO; k must never drop at any step.
        let (mut y, mut n) = (y0, n0);
        for (is_buy, yes_side, amt) in ops {
            let k_before = w(y) * w(n);
            if is_buy {
                let q = if yes_side { quote_buy(amt, y, n, f) } else { quote_buy(amt, n, y, f) };
                if let Some(q) = q {
                    if yes_side {
                        y = q.new_reserve_bought;
                        n = q.new_reserve_other;
                    } else {
                        n = q.new_reserve_bought;
                        y = q.new_reserve_other;
                    }
                }
            } else {
                let q = if yes_side { quote_sell(amt, y, n, f) } else { quote_sell(amt, n, y, f) };
                if let Some(q) = q {
                    if yes_side {
                        y = q.new_reserve_sold;
                        n = q.new_reserve_other;
                    } else {
                        n = q.new_reserve_sold;
                        y = q.new_reserve_other;
                    }
                }
            }
            prop_assert!(y > 0 && n > 0);
            prop_assert!(w(y) * w(n) >= k_before);
        }
    }

    // ------------------------------------------------------- 2. rounding favours the pool

    #[test]
    fn prop_buy_out_at_most_exact(a in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in fee()) {
        if let Some(q) = quote_buy(a, y, n, f) {
            // exact fee = a*f/BPS: fee >= exact
            prop_assert!(w(q.fee) * w(BPS) >= w(a) * w(f));
            // exact out* = y1 - k/n1. out <= out*  <=>  (y1 - out) * n1 >= k
            let k = (w(y) + w(q.fee)) * (w(n) + w(q.fee));
            let y1 = w(y) + w(a);
            let n1 = w(n) + w(a);
            prop_assert!((y1 - w(q.out)) * n1 >= k);
        }
    }

    #[test]
    fn prop_sell_tokens_in_at_least_exact(r in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in fee()) {
        if let Some(q) = quote_sell(r, y, n, f) {
            // exact gross = r*BPS/(BPS-f): gross >= exact
            prop_assert!(w(q.gross) * w(BPS - f) >= w(r) * w(BPS));
            // exact tokens_in* = k/n1 + gross - y, k = y*n, n1 = n - gross.
            // tokens_in >= tokens_in*  <=>  (tokens_in + y - gross) * n1 >= k
            let n1 = w(n) - w(q.gross);
            let k = w(y) * w(n);
            prop_assert!((w(q.tokens_in) + w(y) - w(q.gross)) * n1 >= k);
        }
    }

    #[test]
    fn prop_remove_out_at_most_exact(
        s in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), t in 1_001u64..=2_000_000_000_000,
    ) {
        if let Some(q) = quote_remove_liquidity(s, y, n, t) {
            prop_assert!(w(q.yes_out) * w(t) <= w(s) * w(y));
            prop_assert!(w(q.no_out) * w(t) <= w(s) * w(n));
        }
    }

    #[test]
    fn prop_add_rounding_favours_pool(
        l in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), t in 1u64..=2_000_000_000_000,
    ) {
        if let Some(q) = quote_add_liquidity(l, y, n, t) {
            let (mx, mn) = if y >= n { (y, n) } else { (n, y) };
            // shares <= exact L*T/max
            prop_assert!(w(q.shares) * w(mx) <= w(l) * w(t));
            // smaller-side deposit >= exact L*min/max
            let small_add = if y >= n { q.add_no } else { q.add_yes };
            prop_assert!(w(small_add) * w(mx) >= w(l) * w(mn));
        }
    }

    // -------------------------------------------------------- 3. round trips never profit

    #[test]
    fn prop_buy_then_sell_never_profits(
        a in 1u64..=1_000_000_000_000,
        y in reserve(),
        n in reserve(),
        f in fee(),
        r_frac in 0u64..=2_000,
    ) {
        if let Some(b) = quote_buy(a, y, n, f) {
            let (y2, n1) = (b.new_reserve_bought, b.new_reserve_other);
            // A random r in 1..=~2a: if selling `out` tokens (or fewer) yields r, then r <= a.
            let r = ((w(a) * w(r_frac)) / 1_000).max(1) as u64;
            if let Some(s) = quote_sell(r, y2, n1, f) {
                if s.tokens_in <= b.out {
                    prop_assert!(r <= a, "bought with {} got {} tokens; sold {} tokens for {}", a, b.out, s.tokens_in, r);
                    if f > 0 {
                        prop_assert!(r < a);
                    }
                }
            }
            // r = a exactly: with a fee, the `out` tokens are never enough.
            if f > 0 {
                if let Some(s) = quote_sell(a, y2, n1, f) {
                    prop_assert!(s.tokens_in > b.out);
                }
            }
            // r = a + 1: never reachable, with or without a fee.
            if let Some(s) = quote_sell(a + 1, y2, n1, f) {
                prop_assert!(s.tokens_in > b.out);
            }
        }
    }

    #[test]
    fn prop_sell_then_buy_never_profits(
        r in 1u64..=1_000_000_000_000,
        y in reserve(),
        n in reserve(),
        f in fee(),
    ) {
        // Sell `tokens_in` YES for r USDC, then spend those r USDC to buy YES back:
        // the trader must not end with more YES than they started with.
        if let Some(s) = quote_sell(r, y, n, f) {
            if let Some(b) = quote_buy(r, s.new_reserve_sold, s.new_reserve_other, f) {
                prop_assert!(b.out <= s.tokens_in, "sold {} for {}, rebought {}", s.tokens_in, r, b.out);
            }
        }
    }

    // ---------------------------------------------------------------- 4. seed accuracy

    #[test]
    fn prop_seed_within_one_bp(l in 10_000u64..=u64::MAX, p in 100u64..=9_900) {
        let (y, n, _, _) = seed_reserves(l, p).expect("valid seed inputs must return Some");
        // p_yes = n / (y + n). |p_yes * BPS - p| <= 1  <=>  |BPS*n - p*(y+n)| <= (y+n)
        let tot = w(y) + w(n);
        let lhs = w(BPS) * w(n);
        let rhs = w(p) * tot;
        let err = lhs.abs_diff(rhs);
        prop_assert!(err <= tot, "L={} p={} y={} n={}", l, p, y, n);
        // direction: away from 50%
        if p >= 5_000 {
            prop_assert!(lhs >= rhs, "p_yes must be >= p when p >= 5000");
        } else {
            prop_assert!(lhs <= rhs, "p_yes must be <= p when p < 5000");
        }
    }

    #[test]
    fn prop_seed_direction_and_nearest_any_l(l in (MIN_LIQUIDITY + 1)..=u64::MAX, p in 100u64..=9_900) {
        // For any allowed L: price errs away from 50%, and the smaller reserve is the nearest value
        // achievable with floor (one more unit would cross p).
        let (y, n, yr, nr) = seed_reserves(l, p).expect("valid seed inputs must return Some");
        prop_assert!(y > 0 && n > 0);
        prop_assert_eq!(w(y) + w(yr), w(l));
        prop_assert_eq!(w(n) + w(nr), w(l));
        if p >= 5_000 {
            prop_assert_eq!(n, l);
            // p_yes = L/(y+L) >= p/BPS
            prop_assert!(w(BPS) * w(l) >= w(p) * (w(y) + w(l)));
            // with y+1 it would drop below p
            prop_assert!(w(BPS) * w(l) < w(p) * (w(y) + 1 + w(l)));
        } else {
            prop_assert_eq!(y, l);
            // p_yes = n/(L+n) <= p/BPS
            prop_assert!(w(BPS) * w(n) <= w(p) * (w(l) + w(n)));
            // with n+1 it would rise above p
            prop_assert!(w(BPS) * (w(n) + 1) > w(p) * (w(l) + w(n) + 1));
        }
    }

    // ------------------------------------------------------- 5. add never dilutes (§8.10)

    #[test]
    fn prop_add_reserves_per_share_never_decrease(
        l in 1u64..=(1u64 << 40), y in 1u64..=(1u64 << 40), n in 1u64..=(1u64 << 40), t in MIN_LIQUIDITY..=(1u64 << 40),
    ) {
        if let Some(q) = quote_add_liquidity(l, y, n, t) {
            let y_new = w(y) + w(q.add_yes);
            let n_new = w(n) + w(q.add_no);
            let t_new = w(t) + w(q.shares);
            // y_new / t_new >= y / t  <=>  y_new * t >= y * t_new
            prop_assert!(y_new * w(t) >= w(y) * t_new);
            prop_assert!(n_new * w(t) >= w(n) * t_new);
        }
    }

    #[test]
    fn prop_remove_reserves_per_share_never_decrease(
        s in 1u64..=(1u64 << 40), y in 1u64..=(1u64 << 40), n in 1u64..=(1u64 << 40), t in (MIN_LIQUIDITY + 1)..=(1u64 << 41),
    ) {
        if let Some(q) = quote_remove_liquidity(s, y, n, t) {
            let y_new = w(y) - w(q.yes_out);
            let n_new = w(n) - w(q.no_out);
            let t_new = w(t) - w(s);
            prop_assert!(t_new >= w(MIN_LIQUIDITY));
            prop_assert!(y_new > 0 && n_new > 0);
            prop_assert!(y_new * w(t) >= w(y) * t_new);
            prop_assert!(n_new * w(t) >= w(n) * t_new);
        }
    }

    #[test]
    fn prop_add_then_remove_returns_at_most_deposit(
        l in 1u64..=(1u64 << 40), y in 1u64..=(1u64 << 40), n in 1u64..=(1u64 << 40), t in MIN_LIQUIDITY..=(1u64 << 40),
    ) {
        if let Some(a) = quote_add_liquidity(l, y, n, t) {
            let y_new = y + a.add_yes;
            let n_new = n + a.add_no;
            let t_new = t + a.shares;
            // a.shares <= t_new - MIN_LIQUIDITY because t >= MIN_LIQUIDITY
            if let Some(r) = quote_remove_liquidity(a.shares, y_new, n_new, t_new) {
                prop_assert!(r.yes_out <= a.add_yes, "yes_out {} > add_yes {}", r.yes_out, a.add_yes);
                prop_assert!(r.no_out <= a.add_no, "no_out {} > add_no {}", r.no_out, a.add_no);
            }
        }
    }

    #[test]
    fn prop_seed_then_add_then_remove_never_profits(
        l0 in (MIN_LIQUIDITY + 1)..=1_000_000_000_000, p in 100u64..=9_900, l in 1u64..=1_000_000_000_000,
    ) {
        // Realistic start: a seeded pool with total_shares = L0 (§3.3 step 5).
        let (y, n, _, _) = seed_reserves(l0, p).expect("valid seed inputs must return Some");
        if let Some(a) = quote_add_liquidity(l, y, n, l0) {
            if let Some(r) = quote_remove_liquidity(a.shares, y + a.add_yes, n + a.add_no, l0 + a.shares) {
                prop_assert!(r.yes_out <= a.add_yes);
                prop_assert!(r.no_out <= a.add_no);
            }
        }
    }
}

// =====================================================================================
// SPEC v0.5 §3.4 fee split: `split_fee`, `quote_buy_split`, `quote_sell_split`
// =====================================================================================
//
// Hand-computed vectors (independent of the implementation). Notation as above; `s` is
// `protocol_share_bps`, `pf` the protocol fee, `lp` the LP fee.

#[test]
fn split_fee_basic_values() {
    // pf = floor(fee * s / BPS), lp = fee - pf.
    assert_eq!(split_fee(200_000, 2_500), Some((150_000, 50_000)));
    // floor(3 * 2500 / 1e4) = floor(0.75) = 0: rounded down, in favour of the pool.
    assert_eq!(split_fee(3, 2_500), Some((3, 0)));
    // floor(1 * 5000 / 1e4) = 0.
    assert_eq!(split_fee(1, 5_000), Some((1, 0)));
    // floor(7 * 3333 / 1e4) = floor(2.3331) = 2.
    assert_eq!(split_fee(7, 3_333), Some((5, 2)));
    assert_eq!(split_fee(2, 5_000), Some((1, 1)));
    assert_eq!(split_fee(100, 0), Some((100, 0)));
}

#[test]
fn split_fee_zero_fee_is_some() {
    // §3.0 exception: split_fee accepts fee = 0.
    for s in [0, 1, 2_500, 5_000, BPS] {
        assert_eq!(split_fee(0, s), Some((0, 0)), "s {s}");
    }
}

#[test]
fn split_fee_share_bounds() {
    // s = BPS is the largest valid share (whole fee to the treasury); s > BPS is None.
    assert_eq!(split_fee(200, BPS), Some((0, 200)));
    assert_eq!(split_fee(200, BPS + 1), None);
    assert_eq!(split_fee(0, BPS + 1), None);
    assert_eq!(split_fee(200, MAX), None);
}

#[test]
fn split_fee_u64_max_fee_does_not_overflow() {
    // fee * s is computed in u128 (§3.0).
    assert_eq!(split_fee(MAX, BPS), Some((0, MAX)));
    // floor(MAX * 9999 / 1e4) = 18_444_899_399_302_180_659.
    assert_eq!(
        split_fee(MAX, BPS - 1),
        Some((1_844_674_407_370_956, 18_444_899_399_302_180_659))
    );
    assert_eq!(split_fee(MAX, 0), Some((MAX, 0)));
}

#[test]
fn buy_split_symmetric_pool_default_share() {
    // a = 1e7, y = n = 1e8, fee_bps 200, s = 2500.
    // fee = ceil(1e7 * 200 / 1e4) = 200_000; pf = floor(200_000 * 2500 / 1e4) = 50_000; lp = 150_000.
    // y' = n' = 100_150_000, k = 100_150_000^2 = 10_030_022_500_000_000.
    // y1 = n1 = 1e8 + 1e7 - 50_000 = 109_950_000.
    // y2 = ceil(k / 109_950_000) = ceil(91_223_487.95..) = 91_223_488; out = 18_726_512.
    assert_eq!(
        quote_buy_split(10_000_000, 100_000_000, 100_000_000, 200, 2_500),
        Some(BuySplitQuote {
            fee: 200_000,
            lp_fee: 150_000,
            protocol_fee: 50_000,
            out: 18_726_512,
            new_reserve_bought: 91_223_488,
            new_reserve_other: 109_950_000,
        })
    );
}

#[test]
fn buy_split_symmetric_pool_max_share_and_full_share() {
    // s = 5000: pf = lp = 100_000. y' = 100_100_000, k = 100_100_000^2; n1 = 109_900_000;
    // y2 = ceil(10_020_010_000_000_000 / 109_900_000) = 91_173_886; out = 18_726_114.
    assert_eq!(
        quote_buy_split(10_000_000, 100_000_000, 100_000_000, 200, 5_000),
        Some(BuySplitQuote {
            fee: 200_000,
            lp_fee: 100_000,
            protocol_fee: 100_000,
            out: 18_726_114,
            new_reserve_bought: 91_173_886,
            new_reserve_other: 109_900_000,
        })
    );
    // s = BPS (pure math accepts it): lp = 0, k = 1e16, n1 = 109_800_000,
    // y2 = ceil(1e16 / 109_800_000) = 91_074_682, out = 18_725_318.
    assert_eq!(
        quote_buy_split(10_000_000, 100_000_000, 100_000_000, 200, BPS),
        Some(BuySplitQuote {
            fee: 200_000,
            lp_fee: 0,
            protocol_fee: 200_000,
            out: 18_725_318,
            new_reserve_bought: 91_074_682,
            new_reserve_other: 109_800_000,
        })
    );
}

#[test]
fn buy_split_asymmetric_pool_and_mirror() {
    // Buy YES: a = 1000, y = 6000, n = 4000, fee 200, s 2500.
    // fee = 20, pf = floor(20 * 0.25) = 5, lp = 15. y' = 6015, n' = 4015, k = 24_150_225.
    // y1 = 6995, n1 = 4995. y2 = ceil(24_150_225 / 4995) = ceil(4834.88..) = 4835. out = 2160.
    assert_eq!(
        quote_buy_split(1000, 6000, 4000, 200, 2_500),
        Some(BuySplitQuote {
            fee: 20,
            lp_fee: 15,
            protocol_fee: 5,
            out: 2160,
            new_reserve_bought: 4835,
            new_reserve_other: 4995,
        })
    );
    // Buy NO on the same pool: bought = n = 4000, other = y = 6000.
    // k = 4015 * 6015 = 24_150_225, n1' = 3995... : bought1 = 4995, other1 = 6995,
    // bought2 = ceil(24_150_225 / 6995) = ceil(3452.5..) = 3453, out = 4995 - 3453 = 1542.
    assert_eq!(
        quote_buy_split(1000, 4000, 6000, 200, 2_500),
        Some(BuySplitQuote {
            fee: 20,
            lp_fee: 15,
            protocol_fee: 5,
            out: 1542,
            new_reserve_bought: 3453,
            new_reserve_other: 6995,
        })
    );
}

#[test]
fn buy_split_small_pool() {
    // a = 100, y = n = 1000, fee 200, s 5000: fee = 2, pf = 1, lp = 1. y' = n' = 1001,
    // k = 1_002_001; y1 = n1 = 1099; y2 = ceil(1_002_001 / 1099) = ceil(911.73..) = 912; out = 187.
    assert_eq!(
        quote_buy_split(100, 1000, 1000, 200, 5_000),
        Some(BuySplitQuote {
            fee: 2,
            lp_fee: 1,
            protocol_fee: 1,
            out: 187,
            new_reserve_bought: 912,
            new_reserve_other: 1099,
        })
    );
}

#[test]
fn buy_split_share_zero_equals_quote_buy_examples() {
    for (a, y, n, f) in [
        (10_000_000u64, 100_000_000u64, 100_000_000u64, 200u64),
        (1000, 6000, 4000, 200),
        (1000, 4000, 6000, 200),
        (1000, 10_000, 10_000, 0),
        (10_000_000, 100_000_000, 100_000_000, 50),
        (2, 100_000_000, 100_000_000, 50),
        (1, 1, 1, 0),
    ] {
        let b = quote_buy(a, y, n, f);
        let s = quote_buy_split(a, y, n, f, 0);
        assert_eq!(b.is_some(), s.is_some(), "a {a} y {y} n {n} f {f}");
        if let (Some(b), Some(s)) = (b, s) {
            assert_eq!(
                (s.fee, s.lp_fee, s.protocol_fee, s.out),
                (b.fee, b.fee, 0, b.out)
            );
            assert_eq!(
                (s.new_reserve_bought, s.new_reserve_other),
                (b.new_reserve_bought, b.new_reserve_other)
            );
        }
    }
}

#[test]
fn buy_split_min_fee_one_unit_and_two_units() {
    // fee_bps 50 (MIN_FEE_BPS): a = 1 → fee = ceil(50 / 1e4) = 1 = a, a' = 0, out = 0 → None.
    assert_eq!(
        quote_buy_split(1, 100_000_000, 100_000_000, 50, 2_500),
        None
    );
    // a = 2, s = 0: fee 1, lp 1. y' = n' = 1e8 + 1, k = (1e8 + 1)^2, y1 = n1 = 1e8 + 2,
    // y2 = ceil((1e8+1)^2 / (1e8+2)) = 1e8 + 1 (since (1e8+1)^2 = (1e8+2)·1e8 + 1), out = 1.
    assert_eq!(
        quote_buy_split(2, 100_000_000, 100_000_000, 50, 0),
        Some(BuySplitQuote {
            fee: 1,
            lp_fee: 1,
            protocol_fee: 0,
            out: 1,
            new_reserve_bought: 100_000_001,
            new_reserve_other: 100_000_002,
        })
    );
}

#[test]
fn buy_split_none_cases() {
    // Same None rules as quote_buy (§3.4 step 1) plus s > BPS.
    assert_eq!(quote_buy_split(0, 1000, 1000, 200, 2_500), None);
    assert_eq!(quote_buy_split(100, 0, 1000, 200, 2_500), None);
    assert_eq!(quote_buy_split(100, 1000, 0, 200, 2_500), None);
    assert_eq!(quote_buy_split(100, 1000, 1000, BPS, 2_500), None);
    assert_eq!(quote_buy_split(100, 1000, 1000, MAX, 2_500), None);
    assert_eq!(quote_buy_split(100, 1000, 1000, 200, BPS + 1), None);
    assert_eq!(quote_buy_split(100, 1000, 1000, 200, MAX), None);
    // y + a does not fit in u64 → None, even though y1 = y + a - pf would (strict reading of
    // §3.4 step 1: the overflow rule is on `y + a`, exactly as in quote_buy).
    let a = 1_000_000u64;
    let y = MAX - a + 1;
    assert!(y.checked_add(a).is_none());
    assert_eq!(quote_buy(a, y, 1_000_000, 200), None);
    assert_eq!(quote_buy_split(a, y, 1_000_000, 200, 5_000), None);
    assert_eq!(quote_buy_split(a, 1_000_000, y, 200, 5_000), None);
    // Output would be 0: 1 base unit with fee 200 (fee = 1 eats it).
    assert_eq!(quote_buy_split(1, 1000, 1000, 200, 0), None);
}

#[test]
fn sell_split_symmetric_pool_default_share() {
    // r = 1e7, y = n = 1e8, fee 200: q = quote_sell → fee 204_082, gross 10_204_082,
    // tokens_in 21_567_719, final (111_567_719, 90_000_000).
    // s 2500: pf = floor(204_082 * 2500 / 1e4) = floor(51_020.5) = 51_020; lp = 153_062.
    // new_reserve_sold = 111_567_719 - 51_020 = 111_516_699; other = 90_000_000 - 51_020 = 89_948_980.
    assert_eq!(
        quote_sell_split(10_000_000, 100_000_000, 100_000_000, 200, 2_500),
        Some(SellSplitQuote {
            fee: 204_082,
            lp_fee: 153_062,
            protocol_fee: 51_020,
            gross: 10_204_082,
            tokens_in: 21_567_719,
            new_reserve_sold: 111_516_699,
            new_reserve_other: 89_948_980,
        })
    );
}

#[test]
fn sell_split_max_and_full_share() {
    // s 5000: pf = floor(102_041) = 102_041, lp = 102_041.
    assert_eq!(
        quote_sell_split(10_000_000, 100_000_000, 100_000_000, 200, 5_000),
        Some(SellSplitQuote {
            fee: 204_082,
            lp_fee: 102_041,
            protocol_fee: 102_041,
            gross: 10_204_082,
            tokens_in: 21_567_719,
            new_reserve_sold: 111_465_678,
            new_reserve_other: 89_897_959,
        })
    );
    // s = BPS: final reserves are exactly (y2, n1) = (111_363_637, 89_795_918).
    assert_eq!(
        quote_sell_split(10_000_000, 100_000_000, 100_000_000, 200, BPS),
        Some(SellSplitQuote {
            fee: 204_082,
            lp_fee: 0,
            protocol_fee: 204_082,
            gross: 10_204_082,
            tokens_in: 21_567_719,
            new_reserve_sold: 111_363_637,
            new_reserve_other: 89_795_918,
        })
    );
}

#[test]
fn sell_split_asymmetric_pool() {
    // r = 1000, y = 6000, n = 4000, fee 200: gross = ceil(1e7 / 9800) = 1021, fee 21,
    // n1 = 2979, k = 24e6, y2 = ceil(24e6 / 2979) = 8057, tokens_in = 8057 + 1021 - 6000 = 3078;
    // quote_sell final (8078, 3000). s 2500: pf = floor(5.25) = 5, lp = 16 → (8073, 2995).
    assert_eq!(
        quote_sell_split(1000, 6000, 4000, 200, 2_500),
        Some(SellSplitQuote {
            fee: 21,
            lp_fee: 16,
            protocol_fee: 5,
            gross: 1021,
            tokens_in: 3078,
            new_reserve_sold: 8073,
            new_reserve_other: 2995,
        })
    );
}

#[test]
fn sell_split_small_pool() {
    // r = 100, y = n = 1000, fee 200: gross = ceil(1e6 / 9800) = 103, fee 3, n1 = 897,
    // y2 = ceil(1e6 / 897) = 1115, tokens_in = 1115 + 103 - 1000 = 218; s 5000: pf 1, lp 2;
    // final (1115 + 2, 897 + 2) = (1117, 899).
    assert_eq!(
        quote_sell_split(100, 1000, 1000, 200, 5_000),
        Some(SellSplitQuote {
            fee: 3,
            lp_fee: 2,
            protocol_fee: 1,
            gross: 103,
            tokens_in: 218,
            new_reserve_sold: 1117,
            new_reserve_other: 899,
        })
    );
}

#[test]
fn sell_split_share_zero_equals_quote_sell_examples() {
    for (r, y, n, f) in [
        (10_000_000u64, 100_000_000u64, 100_000_000u64, 200u64),
        (1000, 6000, 4000, 200),
        (1000, 4000, 6000, 200),
        (10_000_000, 100_000_000, 100_000_000, 0),
        (10_000_000, 100_000_000, 100_000_000, 50),
        (1, 2, 2, 0),
    ] {
        let q = quote_sell(r, y, n, f);
        let s = quote_sell_split(r, y, n, f, 0);
        assert_eq!(q.is_some(), s.is_some(), "r {r} y {y} n {n} f {f}");
        if let (Some(q), Some(s)) = (q, s) {
            assert_eq!(
                (s.fee, s.lp_fee, s.protocol_fee, s.gross, s.tokens_in),
                (q.fee, q.fee, 0, q.gross, q.tokens_in)
            );
            assert_eq!(
                (s.new_reserve_sold, s.new_reserve_other),
                (q.new_reserve_sold, q.new_reserve_other)
            );
        }
    }
}

#[test]
fn sell_split_none_cases() {
    assert_eq!(quote_sell_split(0, 1000, 1000, 200, 2_500), None);
    assert_eq!(quote_sell_split(10, 0, 1000, 200, 2_500), None);
    assert_eq!(quote_sell_split(10, 1000, 0, 200, 2_500), None);
    assert_eq!(quote_sell_split(10, 1000, 1000, BPS, 2_500), None);
    // gross >= other reserve.
    assert_eq!(quote_sell_split(1000, 1000, 1000, 0, 2_500), None);
    assert_eq!(quote_sell_split(MAX, 1000, 1000, 200, 2_500), None);
    // s > BPS with an otherwise valid sell.
    assert!(quote_sell(100, 1000, 1000, 200).is_some());
    assert_eq!(quote_sell_split(100, 1000, 1000, 200, BPS + 1), None);
    assert_eq!(quote_sell_split(100, 1000, 1000, 200, MAX), None);
}

#[test]
fn split_fee_is_at_least_one_unit_at_min_fee() {
    // §3.4 "fee >= 1 for every trade when fee_bps >= MIN_FEE_BPS (50)": ceil rounding.
    for a in [1u64, 2, 199, 200, 201, 1_000_000] {
        if let Some(q) = quote_buy_split(a, 1_000_000_000, 1_000_000_000, 50, 2_500) {
            assert!(q.fee >= 1, "buy a {a}");
        }
    }
    for r in [1u64, 2, 199, 200, 201, 1_000_000] {
        let q = quote_sell_split(r, 1_000_000_000, 1_000_000_000, 50, 2_500).unwrap();
        assert!(q.fee >= 1, "sell r {r}");
    }
}

fn share() -> impl Strategy<Value = u64> {
    prop_oneof![
        Just(0u64),
        Just(1u64),
        Just(2_500u64),
        Just(5_000u64),
        Just(BPS - 1),
        Just(BPS),
        0u64..=BPS,
        0u64..=5_000,
    ]
}

/// v0.5 config range of the fee: MIN_FEE_BPS (50) ..= MAX_FEE_BPS (1_000).
fn live_fee() -> impl Strategy<Value = u64> {
    prop_oneof![Just(50u64), Just(200u64), Just(1_000u64), 50u64..=1_000]
}

/// v0.5 config range of the protocol share: 0 ..= MAX_PROTOCOL_FEE_SHARE_BPS (5_000).
fn live_share() -> impl Strategy<Value = u64> {
    prop_oneof![Just(0u64), Just(2_500u64), Just(5_000u64), 0u64..=5_000]
}

proptest! {
    #![proptest_config(cfg())]

    // Review T5: these were pure no-panic smoke tests (`is_some() || is_none()`); they now also
    // assert the share bound of §3.4 (a panic inside the call is still a failure).
    #[test]
    fn prop_split_never_panics(f in edge_u64(), s in edge_u64()) {
        prop_assert_eq!(split_fee(f, s).is_some(), s <= BPS);
    }

    #[test]
    fn prop_buy_split_never_panics(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        let r = quote_buy_split(a, y, n, f, s);
        if s > BPS {
            prop_assert_eq!(r, None);
        }
        if let Some(q) = r {
            prop_assert!(q.protocol_fee <= q.fee && q.fee <= a && q.out > 0);
        }
    }

    #[test]
    fn prop_sell_split_never_panics(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        let q = quote_sell_split(r, y, n, f, s);
        if s > BPS {
            prop_assert_eq!(q, None);
        }
        if let Some(q) = q {
            prop_assert!(q.protocol_fee <= q.fee && q.tokens_in > 0 && q.gross >= r);
        }
    }

    #[test]
    fn prop_split_fee_spec(f in edge_u64(), s in edge_u64()) {
        match split_fee(f, s) {
            None => prop_assert!(s > BPS),
            Some((lp, pf)) => {
                prop_assert!(s <= BPS);
                prop_assert_eq!(w(lp) + w(pf), w(f));
                // pf = floor(f * s / BPS): rounded down, in favour of the pool (§8.7).
                prop_assert_eq!(w(pf), w(f) * w(s) / w(BPS));
                prop_assert!(pf <= f);
            }
        }
    }

    #[test]
    fn prop_split_fee_monotone_in_share(f in edge_u64(), s1 in 0u64..=BPS, s2 in 0u64..=BPS) {
        let (lo, hi) = if s1 <= s2 { (s1, s2) } else { (s2, s1) };
        let (_, p_lo) = split_fee(f, lo).unwrap();
        let (_, p_hi) = split_fee(f, hi).unwrap();
        prop_assert!(p_lo <= p_hi);
    }

    #[test]
    fn prop_buy_split_share_zero_equals_quote_buy(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        let b = quote_buy(a, y, n, f);
        let s = quote_buy_split(a, y, n, f, 0);
        prop_assert_eq!(b.is_some(), s.is_some());
        if let (Some(b), Some(s)) = (b, s) {
            prop_assert_eq!((s.fee, s.lp_fee, s.protocol_fee, s.out), (b.fee, b.fee, 0, b.out));
            prop_assert_eq!((s.new_reserve_bought, s.new_reserve_other), (b.new_reserve_bought, b.new_reserve_other));
        }
    }

    #[test]
    fn prop_sell_split_share_zero_equals_quote_sell(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64()) {
        let q = quote_sell(r, y, n, f);
        let s = quote_sell_split(r, y, n, f, 0);
        prop_assert_eq!(q.is_some(), s.is_some());
        if let (Some(q), Some(s)) = (q, s) {
            prop_assert_eq!((s.fee, s.lp_fee, s.protocol_fee, s.gross, s.tokens_in), (q.fee, q.fee, 0, q.gross, q.tokens_in));
            prop_assert_eq!((s.new_reserve_sold, s.new_reserve_other), (q.new_reserve_sold, q.new_reserve_other));
        }
    }

    #[test]
    fn prop_buy_split_none_rules(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        // §3.4 step 1: the quote_buy None rules apply, plus s > BPS.
        let pre = a == 0 || y == 0 || n == 0 || f >= BPS || s > BPS
            || y.checked_add(a).is_none() || n.checked_add(a).is_none();
        if pre {
            prop_assert_eq!(quote_buy_split(a, y, n, f, s), None);
        }
    }

    #[test]
    fn prop_sell_split_none_rules(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        // §3.4 sell step 1: None exactly when quote_sell is None or s > BPS.
        let q = quote_sell(r, y, n, f);
        let sp = quote_sell_split(r, y, n, f, s);
        if q.is_none() || s > BPS {
            prop_assert_eq!(sp, None);
        } else {
            prop_assert!(sp.is_some(), "quote_sell Some and s <= BPS must give Some");
        }
    }

    #[test]
    fn prop_buy_split_some_implies_spec(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        if let Some(q) = quote_buy_split(a, y, n, f, s) {
            prop_assert!(a > 0 && y > 0 && n > 0 && f < BPS && s <= BPS);
            prop_assert!(q.out > 0);
            // fee = ceil(a * f / BPS); split as split_fee.
            prop_assert!(w(q.fee) * w(BPS) >= w(a) * w(f));
            prop_assert!(q.fee == 0 || w(q.fee - 1) * w(BPS) < w(a) * w(f));
            prop_assert_eq!(split_fee(q.fee, s), Some((q.lp_fee, q.protocol_fee)));
            // y1 = y + a - pf, n1 = n + a - pf; y2 + out = y1.
            prop_assert_eq!(w(q.new_reserve_other), w(n) + w(a) - w(q.protocol_fee));
            prop_assert_eq!(w(q.new_reserve_bought) + w(q.out), w(y) + w(a) - w(q.protocol_fee));
            prop_assert!(q.new_reserve_bought > 0);
            // y2 = ceil(k / n1), k = (y + lp)(n + lp).
            let k = (w(y) + w(q.lp_fee)) * (w(n) + w(q.lp_fee));
            let n1 = w(q.new_reserve_other);
            prop_assert!(w(q.new_reserve_bought) * n1 >= k);
            prop_assert!(w(q.new_reserve_bought - 1) * n1 < k);
        }
    }

    #[test]
    fn prop_sell_split_some_implies_spec(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        if let Some(q) = quote_sell_split(r, y, n, f, s) {
            let base = quote_sell(r, y, n, f).expect("split Some implies quote_sell Some");
            prop_assert!(s <= BPS);
            prop_assert_eq!((q.fee, q.gross, q.tokens_in), (base.fee, base.gross, base.tokens_in));
            prop_assert_eq!(split_fee(q.fee, s), Some((q.lp_fee, q.protocol_fee)));
            prop_assert_eq!(q.new_reserve_sold, base.new_reserve_sold - q.protocol_fee);
            prop_assert_eq!(q.new_reserve_other, base.new_reserve_other - q.protocol_fee);
            // r_gross = r + pf + lp.
            prop_assert_eq!(w(q.gross), w(r) + w(q.protocol_fee) + w(q.lp_fee));
        }
    }

    // ------------------------------------------- §3.4 properties: pool balances and vault

    #[test]
    fn prop_buy_split_pool_balances_match_reserves(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        if let Some(q) = quote_buy_split(a, y, n, f, s) {
            // Mint a - pf sets into the pool, give `out` of the bought side.
            let minted = w(a) - w(q.protocol_fee);
            prop_assert_eq!(w(y) + minted - w(q.out), w(q.new_reserve_bought));
            prop_assert_eq!(w(n) + minted, w(q.new_reserve_other));
            prop_assert!(q.protocol_fee <= q.fee && q.fee <= a);
        }
    }

    #[test]
    fn prop_sell_split_pool_balances_match_reserves(r in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in edge_u64()) {
        if let Some(q) = quote_sell_split(r, y, n, f, s) {
            // Burn r + pf sets from the pool after receiving tokens_in of the sold side.
            let burned = w(r) + w(q.protocol_fee);
            prop_assert_eq!(w(y) + w(q.tokens_in) - burned, w(q.new_reserve_sold));
            prop_assert_eq!(w(n) - burned, w(q.new_reserve_other));
            prop_assert!(q.new_reserve_sold > 0 && q.new_reserve_other > 0);
        }
    }

    #[test]
    fn prop_split_fee_at_least_one_unit(a in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in live_fee(), s in live_share()) {
        if let Some(q) = quote_buy_split(a, y, n, f, s) {
            prop_assert!(q.fee >= 1);
        }
        if let Some(q) = quote_sell_split(a, y, n, f, s) {
            prop_assert!(q.fee >= 1);
        }
    }

    // ---------------------------------------------- §8.3 k never decreases, any s <= BPS

    #[test]
    fn prop_k_non_decreasing_split(a in edge_u64(), y in edge_u64(), n in edge_u64(), f in edge_u64(), s in share()) {
        if let Some(q) = quote_buy_split(a, y, n, f, s) {
            prop_assert!(w(q.new_reserve_bought) * w(q.new_reserve_other) >= w(y) * w(n));
        }
        if let Some(q) = quote_sell_split(a, y, n, f, s) {
            prop_assert!(w(q.new_reserve_sold) * w(q.new_reserve_other) >= w(y) * w(n));
        }
    }

    #[test]
    fn prop_k_non_decreasing_split_trade_sequence(
        y0 in reserve(),
        n0 in reserve(),
        f in live_fee(),
        s in live_share(),
        ops in proptest::collection::vec((any::<bool>(), any::<bool>(), 1u64..=10_000_000_000), 1..20),
    ) {
        let (mut y, mut n) = (y0, n0);
        for (is_buy, yes_side, amt) in ops {
            let k_before = w(y) * w(n);
            let (sr, or) = if yes_side { (y, n) } else { (n, y) };
            let next = if is_buy {
                quote_buy_split(amt, sr, or, f, s).map(|q| (q.new_reserve_bought, q.new_reserve_other))
            } else {
                quote_sell_split(amt, sr, or, f, s).map(|q| (q.new_reserve_sold, q.new_reserve_other))
            };
            if let Some((a, b)) = next {
                if yes_side { y = a; n = b; } else { n = a; y = b; }
            }
            prop_assert!(y > 0 && n > 0);
            prop_assert!(w(y) * w(n) >= k_before);
        }
    }

    // ------------------------------------------------- §8.5 round trips never profit (split)

    #[test]
    fn prop_buy_split_then_sell_split_never_profits(
        a in 1u64..=1_000_000_000_000,
        y in reserve(),
        n in reserve(),
        f in live_fee(),
        s in live_share(),
        r_frac in 0u64..=2_000,
    ) {
        if let Some(b) = quote_buy_split(a, y, n, f, s) {
            let (y2, n1) = (b.new_reserve_bought, b.new_reserve_other);
            let r = ((w(a) * w(r_frac)) / 1_000).max(1) as u64;
            if let Some(q) = quote_sell_split(r, y2, n1, f, s) {
                if q.tokens_in <= b.out {
                    // fee_bps >= 50: a round trip always costs something.
                    prop_assert!(r < a, "bought with {} got {} tokens; sold {} for {}", a, b.out, q.tokens_in, r);
                }
            }
            if let Some(q) = quote_sell_split(a, y2, n1, f, s) {
                prop_assert!(q.tokens_in > b.out);
            }
        }
    }

    #[test]
    fn prop_sell_split_then_buy_split_never_profits(
        r in 1u64..=1_000_000_000_000,
        y in reserve(),
        n in reserve(),
        f in live_fee(),
        s in live_share(),
    ) {
        if let Some(q) = quote_sell_split(r, y, n, f, s) {
            if let Some(b) = quote_buy_split(r, q.new_reserve_sold, q.new_reserve_other, f, s) {
                prop_assert!(b.out <= q.tokens_in, "sold {} for {}, rebought {}", q.tokens_in, r, b.out);
            }
        }
    }

    #[test]
    fn prop_buy_split_out_at_most_exact(a in 1u64..=1_000_000_000_000, y in reserve(), n in reserve(), f in fee(), s in share()) {
        if let Some(q) = quote_buy_split(a, y, n, f, s) {
            // Rounding favours the pool: (y1 - out) * n1 >= k.
            let k = (w(y) + w(q.lp_fee)) * (w(n) + w(q.lp_fee));
            let y1 = w(y) + w(a) - w(q.protocol_fee);
            let n1 = w(n) + w(a) - w(q.protocol_fee);
            prop_assert!((y1 - w(q.out)) * n1 >= k);
            // Protocol fee rounded down (favours the pool over the treasury, §8.7).
            prop_assert!(w(q.protocol_fee) * w(BPS) <= w(q.fee) * w(s));
        }
    }
}
