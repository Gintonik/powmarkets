//! SPEC v0.4 §3.1 / §7.3 `buy(side, amount_in, min_out)`.

use crate::common::*;
use solana_keypair::Keypair;

fn ctx(s: &str) -> String {
    format!("buy: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    user: Wallet,
}

/// Market at `p_bps` with config fee `fee_bps`, seeded with 100 USDC; a user with `usdc`.
fn setup(fee_bps: u16, p_bps: u16, usdc: u64) -> Setup {
    let (mut env, mk, _) = Env::with_seeded_market(fee_bps, p_bps, 100 * USDC);
    let user = env.new_wallet(&mk, usdc);
    Setup { env, mk, user }
}

impl Setup {
    fn buy(
        &mut self,
        side: Side,
        amount_in: u64,
        min_out: u64,
    ) -> litesvm::types::TransactionResult {
        self.env
            .try_buy(&self.user, &self.mk, side, amount_in, min_out)
    }

    fn do_buy(&mut self, side: Side, amount_in: u64, min_out: u64) -> BuySplitQuote {
        let (user, mk) = (&self.user, self.mk);
        self.env.do_buy(user, &mk, side, amount_in, min_out)
    }

    fn snaps(&self) -> (PoolSnap, WalletSnap) {
        (
            self.env.pool_snap(&self.mk),
            self.env.wallet_snap(&self.user),
        )
    }

    fn accounts(&self, side: Side) -> TradeAccounts {
        TradeAccounts::new(&self.mk, &self.user, side)
    }

    fn kp(&self) -> Keypair {
        self.user.kp.insecure_clone()
    }

    #[track_caller]
    fn rejected(
        &mut self,
        r: litesvm::types::TransactionResult,
        err: Option<&str>,
        name: &str,
        before: &(PoolSnap, WalletSnap),
    ) {
        match err {
            Some(e) => assert_err(&r, e, &ctx(name)),
            None => assert_fails(&r, &ctx(name)),
        }
        self.env
            .assert_unchanged(&self.mk, &self.user, &before.0, &before.1);
    }

    fn control(&mut self) {
        self.do_buy(Side::Yes, USDC, 1);
    }
}

// ---- happy paths ----

// SPEC v0.5 §7.4 "Test changes required": fee 0 can no longer be configured, so the v0.4 fee-0
// numbers are replaced by the minimum fee (50 bps), protocol share 0.
#[test]
fn buy_yes_independent_numbers_min_fee() {
    // §3.1 by hand, y = n = 1e8, a = 1e7, fee 50: fee = ceil(1e7 · 50 / 1e4) = 50_000,
    // y' = n' = 100_050_000, k = 10_010_002_500_000_000, n1 = 1.1e8,
    // y2 = ceil(k / 1.1e8) = ceil(91_000_022.7..) = 91_000_023, out = 18_999_977.
    let mut s = setup(MIN_FEE_BPS, 5_000, 10 * USDC);
    let q = s.do_buy(Side::Yes, 10 * USDC, 18_999_977);
    assert_eq!((q.fee, q.out), (50_000, 18_999_977));
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (91_000_023, 110_000_000));
    assert_eq!(s.env.balance(&s.user.yes), 18_999_977);
    assert_eq!(s.env.balance(&s.user.usdc), 0);
}

#[test]
fn buy_yes_independent_numbers_fee_two_percent() {
    // fee = ceil(1e7 · 200 / 1e4) = 200_000; y' = n' = 100_200_000, k = y' · n';
    // y1 = n1 = 1.1e8; y2 = ceil(k / 1.1e8) = 91_273_091; out = 18_726_909.
    let mut s = setup(200, 5_000, 10 * USDC);
    let q = s.do_buy(Side::Yes, 10 * USDC, 0);
    assert_eq!((q.fee, q.out), (200_000, 18_726_909));
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (91_273_091, 110_000_000));
}

#[test]
fn buy_no_is_the_mirror_image() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let q = s.do_buy(Side::No, 10 * USDC, 0);
    assert_eq!(q.out, 18_726_909);
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (110_000_000, 91_273_091));
    assert_eq!(s.env.balance(&s.user.no), 18_726_909);
    assert_eq!(s.env.balance(&s.user.yes), 0);
}

#[test]
fn buy_both_sides_at_skewed_prices() {
    for p in [3_000u16, 6_000, 7_000] {
        let mut s = setup(200, p, 30 * USDC);
        s.do_buy(Side::Yes, 10 * USDC, 0);
        s.do_buy(Side::No, 7 * USDC + 1, 0);
        s.do_buy(Side::Yes, 1_234_567, 0);
        s.do_buy(Side::No, 3, 0);
    }
}

#[test]
fn buy_whole_balance_and_status_unchanged() {
    let mut s = setup(200, 6_000, 5 * USDC);
    s.do_buy(Side::No, 5 * USDC, 0);
    assert_eq!(s.env.balance(&s.user.usdc), 0);
    let m = s.env.market(&s.mk);
    assert_eq!(m.status, MarketStatus::Trading);
    assert_eq!(m.total_shares, 100 * USDC);
}

#[test]
fn buy_smallest_amounts_that_give_output() {
    // v0.5: fee 0 is no longer configurable (§7.4 "Test changes required"). With the minimum fee
    // (50 bps) 1 base unit pays fee = 1 and gets nothing (QuoteFailed); 2 units: fee 1,
    // y' = n' = 1e8 + 1, y1 = n1 = 1e8 + 2, y2 = ceil((1e8+1)^2 / (1e8+2)) = 1e8 + 1, out = 1.
    let mut s = setup(MIN_FEE_BPS, 5_000, 10);
    let before = s.snaps();
    let r = s.buy(Side::Yes, 1, 0);
    s.rejected(r, Some("QuoteFailed"), "1 unit at the minimum fee", &before);
    let q = s.do_buy(Side::Yes, 2, 1);
    assert_eq!((q.fee, q.out), (1, 1));
    let mut s = setup(200, 5_000, 10);
    assert!(s.env.quote_buy_now(&s.mk, Side::Yes, 1).is_none());
    let before = s.snaps();
    let r = s.buy(Side::Yes, 1, 0);
    s.rejected(
        r,
        Some("QuoteFailed"),
        "1 unit with fee 2% gives 0",
        &before,
    );
    let mut a = 2;
    while s.env.quote_buy_now(&s.mk, Side::Yes, a).is_none() {
        a += 1;
    }
    s.do_buy(Side::Yes, a, 1);
}

// ---- numbered checks ----

#[test]
fn buy_zero_fails_zero_amount() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let before = s.snaps();
    for side in [Side::Yes, Side::No] {
        let r = s.buy(side, 0, 0);
        s.rejected(r, Some("ZeroAmount"), "amount_in 0", &before);
    }
    s.control();
}

#[test]
fn buy_while_paused_fails_paused() {
    let mut s = setup(200, 5_000, 10 * USDC);
    s.env.set_paused(true);
    let before = s.snaps();
    for side in [Side::Yes, Side::No] {
        let r = s.buy(side, USDC, 0);
        s.rejected(r, Some("Paused"), "paused", &before);
    }
    s.env.set_paused(false);
    s.control();
}

#[test]
fn buy_on_unseeded_market_fails_invalid_state_not_quote_failed() {
    let mut env = Env::ready();
    let mk = env.create_market_p(5_000);
    let w = env.new_wallet(&mk, 10 * USDC);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_buy(&w, &mk, Side::Yes, USDC, 0),
        "InvalidState",
        &ctx("Created"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

#[test]
fn buy_in_other_statuses_fails_invalid_state() {
    for status in [
        MarketStatus::Created,
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(200, 5_000, 10 * USDC);
        s.env.set_market_status(&s.mk, status);
        let before = s.snaps();
        let r = s.buy(Side::No, USDC, 0);
        s.rejected(r, Some("InvalidState"), &format!("{status:?}"), &before);
    }
}

#[test]
fn buy_at_or_after_window_end_fails_invalid_state() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    for t in [end, end + 1, end + 7 * DAY] {
        s.env.warp_to(t);
        let before = s.snaps();
        let r = s.buy(Side::Yes, USDC, 0);
        s.rejected(
            r,
            Some("InvalidState"),
            &format!("window_end + {}", t - end),
            &before,
        );
    }
    // Trading inside the window is intentional; the last second before window_end works.
    s.env.warp_to(end - 1);
    s.control();
}

#[test]
fn buy_too_large_fails_quote_failed() {
    let mut s = setup(200, 5_000, u64::MAX);
    assert!(s.env.quote_buy_now(&s.mk, Side::Yes, u64::MAX).is_none());
    let before = s.snaps();
    let r = s.buy(Side::Yes, u64::MAX, 0);
    s.rejected(r, Some("QuoteFailed"), "u64::MAX", &before);
}

#[test]
fn buy_min_out_boundaries() {
    for side in [Side::Yes, Side::No] {
        let mut s = setup(200, 6_000, 10 * USDC);
        let q = s.env.quote_buy_now(&s.mk, side, 3 * USDC).unwrap();
        let before = s.snaps();
        let r = s.buy(side, 3 * USDC, q.out + 1);
        s.rejected(r, Some("SlippageExceeded"), "min_out = out + 1", &before);
        let r = s.buy(side, 3 * USDC, u64::MAX);
        s.rejected(r, Some("SlippageExceeded"), "min_out = u64::MAX", &before);
        let got = s.do_buy(side, 3 * USDC, q.out);
        assert_eq!(got, q, "min_out = out passes");
    }
}

#[test]
fn buy_insufficient_usdc_fails() {
    let mut s = setup(200, 5_000, USDC - 1);
    let before = s.snaps();
    let r = s.buy(Side::Yes, USDC, 0);
    s.rejected(r, None, "not enough USDC", &before);
    s.do_buy(Side::Yes, USDC - 1, 0);
}

// ---- fee: Market.fee_bps, never Config.fee_bps ----

#[test]
fn buy_uses_market_fee_not_config_fee() {
    let mut s = setup(200, 5_000, 30 * USDC);
    assert_eq!(s.env.market(&s.mk).fee_bps, 200);
    // Stand-in for a future fee update: the stored config fee changes, the market's must not.
    // (v0.5: the stand-in values are valid config fees; 0 can no longer be configured.)
    for config_fee in [MIN_FEE_BPS, 1_000] {
        s.env.set_config_fee_bps(config_fee);
        let q = s.do_buy(Side::Yes, 10 * USDC, 0);
        let expected_fee = (10 * USDC * 200).div_ceil(10_000);
        assert_eq!(
            q.fee, expected_fee,
            "config fee {config_fee}: market fee 200 applies"
        );
        assert_eq!(s.env.market(&s.mk).fee_bps, 200);
    }
}

#[test]
fn markets_created_at_different_config_fees_keep_their_own() {
    let mut env = Env::ready_with_fee(200);
    let m_a = env.create_market_p(5_000);
    env.seed_market(&m_a, 100 * USDC);
    env.set_config_fee_bps(1_000);
    let m_b = env.create_market_p(5_000);
    env.seed_market(&m_b, 100 * USDC);
    assert_eq!(env.market(&m_a).fee_bps, 200);
    assert_eq!(env.market(&m_b).fee_bps, 1_000);
    env.set_config_fee_bps(MIN_FEE_BPS);
    let wa = env.new_wallet(&m_a, 10 * USDC);
    let wb = env.new_wallet(&m_b, 10 * USDC);
    let qa = env.do_buy(&wa, &m_a, Side::Yes, 10 * USDC, 0);
    let qb = env.do_buy(&wb, &m_b, Side::Yes, 10 * USDC, 0);
    assert_eq!(qa.fee, 200_000);
    assert_eq!(qb.fee, 1_000_000);
    assert!(qb.out < qa.out);
}

// v0.5: the lowest configurable fees are 50 and 51 (fee 0 and 1 now fail at init, §7.4).
#[test]
fn buy_fee_min_min_plus_one_and_max() {
    let mut outs = vec![];
    for fee in [MIN_FEE_BPS, MIN_FEE_BPS + 1, 1_000] {
        let mut s = setup(fee, 5_000, 10 * USDC);
        assert_eq!(s.env.market(&s.mk).fee_bps, fee);
        let q = s.do_buy(Side::No, 10 * USDC, 0);
        assert_eq!(q.fee, (10 * USDC * u64::from(fee)).div_ceil(10_000));
        outs.push(q.out);
    }
    assert!(
        outs[0] > outs[1] && outs[1] > outs[2],
        "higher fee, less out: {outs:?}"
    );
}

#[test]
fn buy_fees_increase_k() {
    let mut s = setup(200, 5_000, 50 * USDC);
    let mut k = k_of(&s.env.market(&s.mk));
    for (i, a) in [10 * USDC, 1, 7, 5 * USDC + 3, 20 * USDC]
        .into_iter()
        .enumerate()
    {
        let side = if i % 2 == 0 { Side::Yes } else { Side::No };
        if s.env.quote_buy_now(&s.mk, side, a).is_none() {
            continue;
        }
        s.do_buy(side, a, 0);
        let k2 = k_of(&s.env.market(&s.mk));
        assert!(k2 >= k, "§8.3 k decreased");
        k = k2;
    }
}

// ---- account checks ----

#[test]
fn buy_user_must_sign() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let payer = s.env.funded_keypair();
    let mut a = s.accounts(Side::Yes);
    a.user_signs = false;
    let before = s.snaps();
    let r = s.env.buy_with(&a, Side::Yes, USDC, 0, &[&payer]);
    s.rejected(r, None, "user not signing", &before);
    s.control();
}

#[test]
fn buy_invalid_side_byte_fails() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let kp = s.kp();
    let a = s.accounts(Side::Yes);
    for byte in [2u8, 255] {
        let before = s.snaps();
        let ix = trade_ix_raw_side("buy", &a, byte, USDC, 0);
        let r = s.env.send(&[ix], &[&kp]);
        s.rejected(r, None, &format!("side byte {byte}"), &before);
    }
    s.control();
}

#[test]
fn buy_rejects_wrong_accounts() {
    let mut s = setup(200, 6_000, 10 * USDC);
    let kp = s.kp();
    let user = s.user.key();
    let mk2 = s.env.create_market_p(5_000);
    s.env.seed_market(&mk2, 50 * USDC);
    let w2 = s.env.new_wallet(&mk2, 0);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s.env.create_token_account(other_mint, user, 10 * USDC);
    let victim = s.env.new_wallet(&s.mk, 10 * USDC);
    let fake_vault = s.env.create_token_account(s.env.usdc_mint, s.mk.market, 0);
    let fake_pool_yes = s.env.create_token_account(s.mk.yes_mint, s.mk.market, 0);
    let t22_usdc =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.env.usdc_mint, user, 10 * USDC);
    let t22_yes = s
        .env
        .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.mk.yes_mint, user, 0);
    let forged_market = s.env.forge_market_copy(&s.mk, |m| m.fee_bps = 0);
    let mk = s.mk;
    type Edit = Box<dyn Fn(&mut TradeAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "user_usdc of another mint",
            Box::new(move |a| a.user_usdc = wrong_usdc),
        ),
        (
            "user_usdc owned by someone else",
            Box::new({
                let v = victim.usdc;
                move |a| a.user_usdc = v
            }),
        ),
        (
            "user_usdc is Token-2022",
            Box::new(move |a| a.user_usdc = t22_usdc),
        ),
        (
            "user_outcome is a NO account for side Yes",
            Box::new({
                let n = s.user.no;
                move |a| a.user_outcome = n
            }),
        ),
        (
            "user_outcome is a USDC account",
            Box::new(|a| a.user_outcome = a.user_usdc),
        ),
        (
            "user_outcome of another market",
            Box::new({
                let y = w2.yes;
                move |a| a.user_outcome = y
            }),
        ),
        (
            "user_outcome is Token-2022",
            Box::new(move |a| a.user_outcome = t22_yes),
        ),
        (
            "yes_mint / no_mint swapped",
            Box::new(|a| std::mem::swap(&mut a.yes_mint, &mut a.no_mint)),
        ),
        (
            "yes_mint of another market",
            Box::new(move |a| a.yes_mint = mk2.yes_mint),
        ),
        (
            "vault of another market",
            Box::new(move |a| a.vault = mk2.vault),
        ),
        (
            "fake vault owned by the market",
            Box::new(move |a| a.vault = fake_vault),
        ),
        (
            "pool_yes / pool_no swapped",
            Box::new(|a| std::mem::swap(&mut a.pool_yes, &mut a.pool_no)),
        ),
        (
            "pool_yes of another market",
            Box::new(move |a| a.pool_yes = mk2.pool_yes),
        ),
        (
            "fake pool_yes owned by the market",
            Box::new(move |a| a.pool_yes = fake_pool_yes),
        ),
        (
            "another market with these PDAs",
            Box::new(move |a| a.market = mk2.market),
        ),
        (
            "forged market copy with fee 0",
            Box::new(move |a| a.market = forged_market),
        ),
        ("config = market", Box::new(move |a| a.config = mk.market)),
        (
            "token program Token-2022",
            Box::new(|a| a.token_program = TOKEN_2022_PROGRAM_ID),
        ),
        (
            "token program = system",
            Box::new(|a| a.token_program = SYSTEM_PROGRAM_ID),
        ),
    ];
    for (name, edit) in cases {
        let mut a = s.accounts(Side::Yes);
        edit(&mut a);
        let before = s.snaps();
        let pool2 = s.env.pool_snap(&mk2);
        let v = s.env.wallet_snap(&victim);
        let r = s.env.buy_with(&a, Side::Yes, USDC, 0, &[&kp]);
        s.rejected(r, None, name, &before);
        assert_eq!(s.env.pool_snap(&mk2), pool2, "{name}: market 2 untouched");
        assert_eq!(s.env.wallet_snap(&victim), v, "{name}: victim untouched");
    }
    // Side No with a YES account as user_outcome.
    let mut a = s.accounts(Side::No);
    a.user_outcome = s.user.yes;
    let before = s.snaps();
    let r = s.env.buy_with(&a, Side::No, USDC, 0, &[&kp]);
    s.rejected(r, None, "side No into a YES account", &before);
    // Forged unpaused config while paused.
    s.env.set_paused(true);
    let forged_config = s.env.forge_config_copy(|c| c.paused = false);
    let mut a = s.accounts(Side::Yes);
    a.config = forged_config;
    let before = s.snaps();
    let r = s.env.buy_with(&a, Side::Yes, USDC, 0, &[&kp]);
    s.rejected(r, None, "forged unpaused config", &before);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn buy_user_outcome_owner_not_checked() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let bob = s.env.new_wallet(&s.mk, 0);
    let mut a = s.accounts(Side::No);
    a.user_outcome = bob.no;
    let q = s.env.quote_buy_now(&s.mk, Side::No, 4 * USDC).unwrap();
    let kp = s.kp();
    assert_ok(
        &s.env.buy_with(&a, Side::No, 4 * USDC, q.out, &[&kp]),
        &ctx("to bob"),
    );
    assert_eq!(s.env.balance(&bob.no), q.out);
    assert_eq!(s.env.balance(&s.user.usdc), 6 * USDC);
    s.env.check_invariants();
}

#[test]
fn buy_into_the_pool_account_only_donates() {
    // §7.3: passing the side pool as user_outcome is not checked; it only donates `out` to the
    // pool. Market reserves follow the quote, not the balance.
    let mut s = setup(200, 5_000, 10 * USDC);
    let mut a = s.accounts(Side::Yes);
    a.user_outcome = s.mk.pool_yes;
    let q = s.env.quote_buy_now(&s.mk, Side::Yes, 2 * USDC).unwrap();
    let kp = s.kp();
    let r = s.env.buy_with(&a, Side::Yes, 2 * USDC, q.out, &[&kp]);
    assert_ok(&r, &ctx("user_outcome = pool_yes"));
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (q.new_reserve_bought, q.new_reserve_other));
    assert_eq!(s.env.balance(&s.mk.pool_yes), m.y + q.out);
    s.env.outside_actions = true;
    s.env.check_solvency_relaxed();
    // The next trade is priced from Market, unaffected by the extra balance.
    s.control();
}
