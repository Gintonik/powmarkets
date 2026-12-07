//! SPEC v0.4 §3.2 / §7.3 `sell(side, amount_out, max_in)`.

use crate::common::*;
use solana_keypair::Keypair;

fn ctx(s: &str) -> String {
    format!("sell: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    user: Wallet,
}

/// Market at `p_bps`, config fee `fee_bps`, seeded with 100 USDC; a user who minted `sets`
/// complete sets (holds `sets` YES and `sets` NO, 0 USDC).
fn setup(fee_bps: u16, p_bps: u16, sets: u64) -> Setup {
    let (mut env, mk, _) = Env::with_seeded_market(fee_bps, p_bps, 100 * USDC);
    let user = env.new_wallet(&mk, sets);
    if sets > 0 {
        env.do_mint_set(&user, &mk, sets);
    }
    Setup { env, mk, user }
}

impl Setup {
    fn sell(
        &mut self,
        side: Side,
        amount_out: u64,
        max_in: u64,
    ) -> litesvm::types::TransactionResult {
        self.env
            .try_sell(&self.user, &self.mk, side, amount_out, max_in)
    }

    fn do_sell(&mut self, side: Side, amount_out: u64, max_in: u64) -> SellSplitQuote {
        let (user, mk) = (&self.user, self.mk);
        self.env.do_sell(user, &mk, side, amount_out, max_in)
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
        self.do_sell(Side::Yes, USDC / 10, u64::MAX);
    }
}

// ---- happy paths ----

// SPEC v0.5 §7.4 "Test changes required": fee 0 can no longer be configured, so the v0.4 fee-0
// numbers are replaced by the minimum fee (50 bps), protocol share 0.
#[test]
fn sell_yes_independent_numbers_min_fee() {
    // §3.2 by hand, y = n = 1e8, r = 1e7, fee 50: r_gross = ceil(1e11 / 9_950) = 10_050_252,
    // fee = 50_252, n1 = 89_949_748, k = 1e16, y2 = ceil(1e16 / n1) = 111_173_186,
    // tokens_in = 111_173_186 + 10_050_252 - 1e8 = 21_223_438;
    // final (y2 + fee, n1 + fee) = (111_223_438, 90_000_000).
    let mut s = setup(MIN_FEE_BPS, 5_000, 30 * USDC);
    let q = s.do_sell(Side::Yes, 10 * USDC, 21_223_438);
    assert_eq!(
        (q.fee, q.gross, q.tokens_in),
        (50_252, 10_050_252, 21_223_438)
    );
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (111_223_438, 90_000_000));
    assert_eq!(s.env.balance(&s.user.usdc), 10 * USDC);
    assert_eq!(s.env.balance(&s.user.yes), 30 * USDC - 21_223_438);
    assert_eq!(s.env.balance(&s.user.no), 30 * USDC);
}

#[test]
fn sell_yes_independent_numbers_fee_two_percent() {
    // r_gross = ceil(1e7 · 1e4 / 9_800) = 10_204_082, fee = 204_082, n1 = 89_795_918,
    // y2 = ceil(1e16 / n1) = 111_363_637, tokens_in = 21_567_719;
    // final reserves (y2 + fee, n1 + fee) = (111_567_719, 90_000_000).
    let mut s = setup(200, 5_000, 30 * USDC);
    let q = s.do_sell(Side::Yes, 10 * USDC, 0x7fff_ffff_ffff_ffff);
    assert_eq!(
        (q.fee, q.gross, q.tokens_in),
        (204_082, 10_204_082, 21_567_719)
    );
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (111_567_719, 90_000_000));
}

#[test]
fn sell_no_is_the_mirror_image() {
    let mut s = setup(200, 5_000, 30 * USDC);
    let q = s.do_sell(Side::No, 10 * USDC, u64::MAX);
    assert_eq!(q.tokens_in, 21_567_719);
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (90_000_000, 111_567_719));
    assert_eq!(s.env.balance(&s.user.yes), 30 * USDC);
    assert_eq!(s.env.balance(&s.user.no), 30 * USDC - 21_567_719);
}

#[test]
fn sell_both_sides_at_skewed_prices_and_amount_one() {
    for p in [3_000u16, 6_000, 7_000] {
        let mut s = setup(200, p, 40 * USDC);
        s.do_sell(Side::Yes, 5 * USDC, u64::MAX);
        s.do_sell(Side::No, 3 * USDC + 7, u64::MAX);
        s.do_sell(Side::Yes, 1, u64::MAX);
        s.do_sell(Side::No, 1, u64::MAX);
        assert_eq!(s.env.market(&s.mk).status, MarketStatus::Trading);
        assert_eq!(s.env.market(&s.mk).total_shares, 100 * USDC);
    }
}

#[test]
fn sell_tokens_bought_earlier() {
    let mut s = setup(200, 6_000, 0);
    let usdc = s
        .env
        .create_token_account(s.env.usdc_mint, s.user.key(), 10 * USDC);
    s.user.usdc = usdc;
    let (user, mk) = (&s.user, s.mk);
    let b = s.env.do_buy(user, &mk, Side::No, 10 * USDC, 0);
    let r = max_sell_out(&s.env.market(&mk), Side::No, b.out);
    let q = s.do_sell(Side::No, r, b.out);
    assert!(q.tokens_in <= b.out);
    assert!(r < 10 * USDC, "buy then sell must not profit");
}

// ---- numbered checks ----

#[test]
fn sell_zero_fails_zero_amount() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let before = s.snaps();
    for side in [Side::Yes, Side::No] {
        let r = s.sell(side, 0, u64::MAX);
        s.rejected(r, Some("ZeroAmount"), "amount_out 0", &before);
    }
    s.control();
}

#[test]
fn sell_while_paused_fails_paused() {
    let mut s = setup(200, 5_000, 10 * USDC);
    s.env.set_paused(true);
    let before = s.snaps();
    for side in [Side::Yes, Side::No] {
        let r = s.sell(side, USDC, u64::MAX);
        s.rejected(r, Some("Paused"), "paused", &before);
    }
    // Exits stay open: merge_set works while paused.
    let (user, mk) = (&s.user, s.mk);
    assert_ok(
        &s.env.try_merge_set_w(user, &mk, USDC),
        "merge while paused",
    );
    s.env.set_paused(false);
    s.control();
}

#[test]
fn sell_on_unseeded_market_fails_invalid_state_not_quote_failed() {
    let mut env = Env::ready();
    let mk = env.create_market_p(5_000);
    let w = env.new_wallet(&mk, 10 * USDC);
    env.do_mint_set(&w, &mk, 10 * USDC);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_sell(&w, &mk, Side::Yes, USDC, u64::MAX),
        "InvalidState",
        &ctx("Created"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

#[test]
fn sell_in_other_statuses_fails_invalid_state() {
    for status in [
        MarketStatus::Created,
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(200, 5_000, 10 * USDC);
        s.env.set_market_status(&s.mk, status);
        let before = s.snaps();
        let r = s.sell(Side::Yes, USDC, u64::MAX);
        s.rejected(r, Some("InvalidState"), &format!("{status:?}"), &before);
    }
}

#[test]
fn sell_at_or_after_window_end_fails_invalid_state() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    for t in [end, end + 1, end + 7 * DAY] {
        s.env.warp_to(t);
        let before = s.snaps();
        let r = s.sell(Side::No, USDC, u64::MAX);
        s.rejected(
            r,
            Some("InvalidState"),
            &format!("window_end + {}", t - end),
            &before,
        );
    }
    s.env.warp_to(end - 1);
    s.control();
}

#[test]
fn sell_more_than_the_other_reserve_fails_quote_failed() {
    // (v0.5: minimum fee instead of fee 0, §7.4 "Test changes required"; r >= n fails either way.)
    let mut s = setup(MIN_FEE_BPS, 5_000, 10 * USDC);
    let m = s.env.market(&s.mk);
    // r_gross >= other reserve (n for side Yes).
    for r in [m.n, m.n + 1, u64::MAX] {
        assert!(s.env.quote_sell_now(&s.mk, Side::Yes, r).is_none());
        let before = s.snaps();
        let res = s.sell(Side::Yes, r, u64::MAX);
        s.rejected(
            res,
            Some("QuoteFailed"),
            &format!("amount_out {r}"),
            &before,
        );
    }
    // With a fee, r_gross > r, so some r < n already fail: r = 0.98 · n + 1 gives
    // r_gross = ceil(r · 1e4 / 9_800) > n.
    let mut s = setup(200, 5_000, 10 * USDC);
    let n = s.env.market(&s.mk).n;
    let r_fail = n * 9_800 / 10_000 + 1;
    assert!(r_fail < n);
    assert!(s.env.quote_sell_now(&s.mk, Side::Yes, r_fail).is_none());
    let before = s.snaps();
    let res = s.sell(Side::Yes, r_fail, u64::MAX);
    s.rejected(res, Some("QuoteFailed"), "r_gross >= n with fee", &before);
}

#[test]
fn sell_max_in_boundaries() {
    for side in [Side::Yes, Side::No] {
        let mut s = setup(200, 6_000, 20 * USDC);
        let q = s.env.quote_sell_now(&s.mk, side, 3 * USDC).unwrap();
        let before = s.snaps();
        let r = s.sell(side, 3 * USDC, q.tokens_in - 1);
        s.rejected(
            r,
            Some("SlippageExceeded"),
            "max_in = tokens_in - 1",
            &before,
        );
        let r = s.sell(side, 3 * USDC, 0);
        s.rejected(r, Some("SlippageExceeded"), "max_in = 0", &before);
        let got = s.do_sell(side, 3 * USDC, q.tokens_in);
        assert_eq!(got, q, "max_in = tokens_in passes");
    }
}

#[test]
fn sell_insufficient_side_tokens_fails() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let q = s.env.quote_sell_now(&s.mk, Side::Yes, USDC).unwrap();
    // Keep exactly tokens_in - 1 YES (the rest goes to a friend through the token program).
    let friend = s.env.new_wallet(&s.mk, 0);
    let held = s.env.balance(&s.user.yes);
    let kp = s.kp();
    s.env
        .spl_transfer(s.user.yes, friend.yes, &kp, held - (q.tokens_in - 1));
    let before = s.snaps();
    let r = s.sell(Side::Yes, USDC, u64::MAX);
    s.rejected(r, None, "holds tokens_in - 1", &before);
    // One more YES makes it work.
    let fkp = friend.kp.insecure_clone();
    s.env.spl_transfer(friend.yes, s.user.yes, &fkp, 1);
    s.do_sell(Side::Yes, USDC, q.tokens_in);
    assert_eq!(s.env.balance(&s.user.yes), 0);
}

// ---- fee: Market.fee_bps, never Config.fee_bps ----

#[test]
fn sell_uses_market_fee_not_config_fee() {
    let mut s = setup(200, 5_000, 30 * USDC);
    // (v0.5: valid config fees as stand-ins; 0 can no longer be configured.)
    for config_fee in [MIN_FEE_BPS, 1_000] {
        s.env.set_config_fee_bps(config_fee);
        let q = s.do_sell(Side::No, 5 * USDC, u64::MAX);
        let gross = (5 * USDC * 10_000).div_ceil(9_800);
        assert_eq!(
            q.gross, gross,
            "config fee {config_fee}: market fee 200 applies"
        );
        assert_eq!(q.fee, gross - 5 * USDC);
    }
}

// v0.5: the lowest configurable fee is 50 (fee 0 now fails at init, §7.4).
#[test]
fn sell_fee_min_and_higher() {
    let mut ins = vec![];
    for fee in [MIN_FEE_BPS, 200, 1_000] {
        let mut s = setup(fee, 5_000, 30 * USDC);
        let q = s.do_sell(Side::Yes, 10 * USDC, u64::MAX);
        assert_eq!(
            q.gross,
            (10 * USDC * 10_000).div_ceil(10_000 - u64::from(fee))
        );
        ins.push(q.tokens_in);
    }
    assert!(
        ins[0] < ins[1] && ins[1] < ins[2],
        "higher fee, more tokens in: {ins:?}"
    );
}

// ---- account checks ----

#[test]
fn sell_user_must_sign_and_own_user_outcome() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let eve = s.env.new_wallet(&s.mk, 0);
    let ekp = eve.kp.insecure_clone();
    // Eve tries to pay with the user's YES.
    let mut a = TradeAccounts::new(&s.mk, &eve, Side::Yes);
    a.user_outcome = s.user.yes;
    let before = s.snaps();
    let r = s.env.sell_with(&a, Side::Yes, USDC, u64::MAX, &[&ekp]);
    s.rejected(r, None, "eve sells the user's YES", &before);
    assert_eq!(s.env.balance(&eve.usdc), 0);
    // The user not signing.
    let mut a = s.accounts(Side::Yes);
    a.user_signs = false;
    let r = s.env.sell_with(&a, Side::Yes, USDC, u64::MAX, &[&ekp]);
    s.rejected(r, None, "user not signing", &before);
    s.control();
}

#[test]
fn sell_invalid_side_byte_fails() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let kp = s.kp();
    let a = s.accounts(Side::Yes);
    for byte in [2u8, 255] {
        let before = s.snaps();
        let ix = trade_ix_raw_side("sell", &a, byte, USDC, u64::MAX);
        let r = s.env.send(&[ix], &[&kp]);
        s.rejected(r, None, &format!("side byte {byte}"), &before);
    }
    s.control();
}

#[test]
fn sell_rejects_wrong_accounts() {
    let mut s = setup(200, 6_000, 10 * USDC);
    let kp = s.kp();
    let user = s.user.key();
    let mk2 = s.env.create_market_p(5_000);
    s.env.seed_market(&mk2, 50 * USDC);
    let w2 = s.env.new_wallet(&mk2, 5 * USDC);
    s.env.do_mint_set(&w2, &mk2, 5 * USDC);
    // The user's own YES account in market 2, holding real market-2 YES.
    let own_yes2 = s.env.create_token_account(mk2.yes_mint, user, 0);
    let w2kp = w2.kp.insecure_clone();
    s.env.spl_transfer(w2.yes, own_yes2, &w2kp, 3 * USDC);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s.env.create_token_account(other_mint, user, 0);
    let fake_vault = s.env.create_token_account(s.env.usdc_mint, s.mk.market, 0);
    let t22_usdc = s
        .env
        .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.env.usdc_mint, user, 0);
    let forged_market = s.env.forge_market_copy(&s.mk, |m| m.fee_bps = 0);
    let mk = s.mk;
    type Edit = Box<dyn Fn(&mut TradeAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "user_usdc of another mint",
            Box::new(move |a| a.user_usdc = wrong_usdc),
        ),
        (
            "user_usdc is Token-2022",
            Box::new(move |a| a.user_usdc = t22_usdc),
        ),
        (
            "user_usdc is a YES account",
            Box::new(|a| a.user_usdc = a.user_outcome),
        ),
        (
            "user_outcome is a NO account for side Yes",
            Box::new({
                let n = s.user.no;
                move |a| a.user_outcome = n
            }),
        ),
        (
            "user_outcome: own YES of another market",
            Box::new(move |a| a.user_outcome = own_yes2),
        ),
        (
            "yes_mint / no_mint swapped",
            Box::new(|a| std::mem::swap(&mut a.yes_mint, &mut a.no_mint)),
        ),
        (
            "no_mint of another market",
            Box::new(move |a| a.no_mint = mk2.no_mint),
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
            "pool_no of another market",
            Box::new(move |a| a.pool_no = mk2.pool_no),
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
        let w2s = s.env.wallet_snap(&w2);
        let r = s.env.sell_with(&a, Side::Yes, USDC, u64::MAX, &[&kp]);
        s.rejected(r, None, name, &before);
        assert_eq!(s.env.pool_snap(&mk2), pool2, "{name}: market 2 untouched");
        assert_eq!(
            s.env.wallet_snap(&w2),
            w2s,
            "{name}: market 2 wallet untouched"
        );
    }
    s.env.set_paused(true);
    let forged_config = s.env.forge_config_copy(|c| c.paused = false);
    let mut a = s.accounts(Side::Yes);
    a.config = forged_config;
    let before = s.snaps();
    let r = s.env.sell_with(&a, Side::Yes, USDC, u64::MAX, &[&kp]);
    s.rejected(r, None, "forged unpaused config", &before);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn sell_user_usdc_owner_not_checked() {
    let mut s = setup(200, 5_000, 10 * USDC);
    let bob = s.env.new_wallet(&s.mk, 0);
    let mut a = s.accounts(Side::No);
    a.user_usdc = bob.usdc;
    let q = s.env.quote_sell_now(&s.mk, Side::No, 2 * USDC).unwrap();
    let kp = s.kp();
    assert_ok(
        &s.env.sell_with(&a, Side::No, 2 * USDC, q.tokens_in, &[&kp]),
        &ctx("pay bob"),
    );
    assert_eq!(s.env.balance(&bob.usdc), 2 * USDC);
    assert_eq!(s.env.balance(&s.user.no), 10 * USDC - q.tokens_in);
    s.env.check_invariants();
}

#[test]
fn sell_into_the_vault_only_donates() {
    // v0.4 §7.3 common rules: user_usdc = vault is not checked; the vault pays itself, so the
    // `amount_out` USDC stays in the vault as a donation while `amount_out` sets are burned.
    // Market follows the quote exactly; vault ≥ YES / NO supply (relaxed checks).
    for side in [Side::Yes, Side::No] {
        let mut s = setup(200, 6_000, 10 * USDC);
        let mk = s.mk;
        let r_out = 2 * USDC;
        let q = s.env.quote_sell_now(&mk, side, r_out).unwrap();
        let mut a = s.accounts(side);
        a.user_usdc = mk.vault;
        let kp = s.kp();
        let (pool, ws) = s.snaps();
        assert_ok(
            &s.env.sell_with(&a, side, r_out, q.tokens_in, &[&kp]),
            &ctx(&format!("{side:?}: user_usdc = vault")),
        );
        let after = s.env.pool_snap(&mk);
        let aw = s.env.wallet_snap(&s.user);
        let expected =
            with_side_reserves(&pool.market, side, q.new_reserve_sold, q.new_reserve_other);
        assert_eq!(after.market, expected, "{side:?}: Market follows the quote");
        assert_eq!(after.config_raw, pool.config_raw, "Config unchanged");
        assert_eq!(after.vault, pool.vault, "{side:?}: vault paid itself");
        assert_eq!(after.yes_supply, pool.yes_supply - r_out, "YES supply - r");
        assert_eq!(after.no_supply, pool.no_supply - r_out, "NO supply - r");
        assert_eq!(after.vault, after.yes_supply + r_out, "the r USDC donated");
        assert_eq!(aw.usdc, ws.usdc, "user receives nothing");
        let (paid, kept) = match side {
            Side::Yes => ((aw.yes, ws.yes), (aw.no, ws.no)),
            Side::No => ((aw.no, ws.no), (aw.yes, ws.yes)),
        };
        assert_eq!(paid.0, paid.1 - q.tokens_in, "user - tokens_in");
        assert_eq!(kept.0, kept.1, "other side unchanged");
        let (side_pool, other_pool) = match side {
            Side::Yes => (after.pool_yes, after.pool_no),
            Side::No => (after.pool_no, after.pool_yes),
        };
        assert_eq!(side_pool, q.new_reserve_sold, "side pool = Market");
        assert_eq!(other_pool, q.new_reserve_other, "other pool = Market");
        assert_eq!(after.lp_supply, pool.lp_supply);
        assert_eq!(after.lp_locked, pool.lp_locked);
        s.env.outside_actions = true;
        s.env.check_solvency_relaxed();
        s.control();
    }
}
