//! SPEC v0.4 §3.3 / §7.3 `remove_liquidity(shares, min_yes_out, min_no_out)`.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("remove_liquidity: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    /// The admin: holds `L - MIN_LIQUIDITY` LP after the seed.
    lp: Wallet,
}

/// Fee 2%, market at `p_bps` seeded with `amount` by the admin.
fn setup(p_bps: u16, amount: u64) -> Setup {
    let (env, mk, lp) = Env::with_seeded_market(200, p_bps, amount);
    Setup { env, mk, lp }
}

impl Setup {
    fn remove(&mut self, shares: u64, min_y: u64, min_n: u64) -> litesvm::types::TransactionResult {
        self.env
            .try_remove(&self.lp, &self.mk, shares, min_y, min_n)
    }

    fn snaps(&self) -> (PoolSnap, WalletSnap) {
        (self.env.pool_snap(&self.mk), self.env.wallet_snap(&self.lp))
    }

    fn accounts(&self) -> RemoveLiquidityAccounts {
        RemoveLiquidityAccounts::new(&self.mk, &self.lp)
    }

    fn kp(&self) -> Keypair {
        self.lp.kp.insecure_clone()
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
            .assert_unchanged(&self.mk, &self.lp, &before.0, &before.1);
    }

    fn do_remove(&mut self, shares: u64, min_y: u64, min_n: u64) -> RemoveLiquidityQuote {
        let (lp, mk) = (&self.lp, self.mk);
        self.env.do_remove(lp, &mk, shares, min_y, min_n)
    }

    fn control(&mut self) {
        self.do_remove(USDC, 0, 0);
    }
}

// ---- happy paths ----

#[test]
fn remove_happy_path_independent_numbers() {
    // p = 6000, L = 100 USDC: y = 66_666_666, n = total_shares = 100_000_000.
    // Remove 10 USDC of shares: yes_out = floor(1e7 · 66_666_666 / 1e8) = 6_666_666, no_out = 1e7.
    let mut s = setup(6_000, 100 * USDC);
    let yes0 = s.env.balance(&s.lp.yes);
    let q = s.do_remove(10 * USDC, 0, 0);
    assert_eq!((q.yes_out, q.no_out), (6_666_666, 10_000_000));
    assert_eq!(s.env.balance(&s.lp.yes), yes0 + 6_666_666);
    assert_eq!(s.env.balance(&s.lp.no), 10_000_000);
    let m = s.env.market(&s.mk);
    assert_eq!(
        (m.y, m.n, m.total_shares),
        (60_000_000, 90_000_000, 90_000_000)
    );
    assert_eq!(m.status, MarketStatus::Trading);
    assert_eq!(s.env.balance(&s.mk.lp_locked), MIN_LIQUIDITY);
}

#[test]
fn remove_after_trades_and_merge_in_same_transaction() {
    let mut s = setup(4_000, 100 * USDC);
    let t = s.env.new_wallet(&s.mk, 30 * USDC);
    let mk = s.mk;
    s.env.do_buy(&t, &mk, Side::No, 20 * USDC, 0);
    s.env.do_buy(&t, &mk, Side::Yes, 3 * USDC, 0);
    s.do_remove(30 * USDC + 17, 0, 0);
    // remove + merge_set in one transaction (§7.3: the client may add merge_set).
    let q = s.env.quote_remove_now(&mk, 5 * USDC).unwrap();
    let ma = MergeSetAccounts::new(s.lp.key(), &mk, s.lp.usdc, s.lp.yes, s.lp.no);
    let pairs = (s.env.balance(&s.lp.yes) + q.yes_out).min(s.env.balance(&s.lp.no) + q.no_out);
    let usdc0 = s.env.balance(&s.lp.usdc);
    let ixs = [
        remove_liquidity_ix(&s.accounts(), 5 * USDC, q.yes_out, q.no_out),
        merge_set_ix(&ma, pairs),
    ];
    let kp = s.kp();
    assert_ok(&s.env.send(&ixs, &[&kp]), &ctx("remove + merge in one tx"));
    assert_eq!(s.env.balance(&s.lp.usdc), usdc0 + pairs);
    s.env.check_invariants();
}

#[test]
fn remove_one_output_zero_is_allowed() {
    // p = 6000: y < total_shares = n, so 1 share gives (0, 1): Some, the transaction succeeds.
    let mut s = setup(6_000, 100 * USDC);
    let q = s.do_remove(1, 0, 1);
    assert_eq!((q.yes_out, q.no_out), (0, 1));
}

#[test]
fn remove_down_to_min_liquidity_boundary() {
    let mut s = setup(6_000, 10 * USDC);
    let ts = s.env.market(&s.mk).total_shares;
    let held = s.env.balance(&s.lp.lp);
    assert_eq!(held, ts - MIN_LIQUIDITY);
    // One more than total_shares - MIN_LIQUIDITY: QuoteFailed (check 3 runs before the balance).
    let before = s.snaps();
    let r = s.remove(ts - MIN_LIQUIDITY + 1, 0, 0);
    s.rejected(r, Some("QuoteFailed"), "shares = total - MIN + 1", &before);
    let r = s.remove(u64::MAX, 0, 0);
    s.rejected(r, Some("QuoteFailed"), "shares = u64::MAX", &before);
    // Exactly down to MIN_LIQUIDITY passes.
    s.do_remove(ts - MIN_LIQUIDITY, 0, 0);
    let m = s.env.market(&s.mk);
    assert_eq!(m.total_shares, MIN_LIQUIDITY);
    assert!(m.y > 0 && m.n > 0);
    assert_eq!(s.env.supply(&s.mk.lp_mint), MIN_LIQUIDITY);
    // Nothing more can be removed, by anyone.
    let before = s.snaps();
    let r = s.remove(1, 0, 0);
    s.rejected(
        r,
        Some("QuoteFailed"),
        "total_shares == MIN_LIQUIDITY",
        &before,
    );
}

#[test]
fn remove_locked_min_liquidity_cannot_be_taken() {
    let mut s = setup(5_000, 10 * USDC);
    let kp = s.kp();
    // Pass lp_locked as user_lp: its owner is the market PDA, not the user.
    let mut a = s.accounts();
    a.user_lp = s.mk.lp_locked;
    let before = s.snaps();
    let r = s.env.remove_with(&a, MIN_LIQUIDITY, 0, 0, &[&kp]);
    s.rejected(r, None, "user_lp = lp_locked", &before);
    let r = s.env.remove_with(&a, 1, 0, 0, &[&kp]);
    s.rejected(r, None, "user_lp = lp_locked, 1 share", &before);
    assert_eq!(s.env.balance(&s.mk.lp_locked), MIN_LIQUIDITY);
    // The locked shares can't be moved with the token program either (nobody signs for the PDA).
    let eve = s.env.funded_keypair();
    let eve_lp = s.env.create_token_account(s.mk.lp_mint, eve.pubkey(), 0);
    let mut ix = spl_transfer_ix(s.mk.lp_locked, eve_lp, s.mk.market, MIN_LIQUIDITY);
    ix.accounts[2].is_signer = false;
    assert!(
        s.env.send(&[ix], &[&eve]).is_err(),
        "direct transfer out of lp_locked"
    );
    assert_eq!(s.env.balance(&s.mk.lp_locked), MIN_LIQUIDITY);
    s.control();
}

// ---- numbered checks ----

#[test]
fn remove_zero_fails_zero_amount() {
    let mut s = setup(5_000, 10 * USDC);
    let before = s.snaps();
    let r = s.remove(0, 0, 0);
    s.rejected(r, Some("ZeroAmount"), "shares 0", &before);
    s.control();
}

#[test]
fn remove_on_unseeded_market_fails_invalid_state() {
    let mut env = Env::ready();
    let mk = env.create_market_p(5_000);
    let w = env.new_wallet(&mk, 0);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_remove(&w, &mk, 1, 0, 0),
        "InvalidState",
        &ctx("Created market"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

#[test]
fn remove_works_while_paused() {
    let mut s = setup(6_000, 10 * USDC);
    s.env.set_paused(true);
    s.do_remove(USDC, 0, 0);
    s.do_remove(2 * USDC + 1, 0, 0);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn remove_works_at_and_after_window_end() {
    let mut s = setup(6_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    s.do_remove(USDC, 0, 0);
    s.env.warp_to(end + 30 * DAY);
    s.do_remove(USDC, 0, 0);
}

#[test]
fn remove_works_after_window_end_while_paused() {
    let mut s = setup(4_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + 1);
    s.env.set_paused(true);
    let held = s.env.balance(&s.lp.lp);
    s.do_remove(held, 0, 0);
    assert_eq!(s.env.market(&s.mk).total_shares, MIN_LIQUIDITY);
}

#[test]
fn remove_allowed_in_later_statuses() {
    // §7.3 check 2: allowed in Proposed, Disputed and Finalized (states forced directly; the
    // resolution step tests reaching them for real).
    for status in [
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(6_000, 10 * USDC);
        s.env.set_market_status(&s.mk, status);
        s.do_remove(USDC, 0, 0);
        assert_eq!(s.env.market(&s.mk).status, status, "status unchanged");
    }
}

#[test]
fn remove_both_outputs_zero_fails_quote_failed() {
    // p = 4000 seed: y = total_shares, n < total_shares. Selling NO lowers y below total_shares
    // while n stays below it, so 1 share gives (0, 0).
    let mut s = setup(4_000, 100 * USDC);
    let mk = s.mk;
    // The admin got 33_333_334 NO back from the seed and sells some of it.
    s.env.do_sell(&s.lp, &mk, Side::No, 10 * USDC, u64::MAX);
    let m = s.env.market(&mk);
    assert!(
        m.y < m.total_shares && m.n < m.total_shares,
        "test setup: {m:?}"
    );
    assert!(s.env.quote_remove_now(&mk, 1).is_none());
    let before = s.snaps();
    let r = s.remove(1, 0, 0);
    s.rejected(r, Some("QuoteFailed"), "both outputs 0", &before);
    s.control();
}

#[test]
fn remove_slippage_boundaries() {
    let mut s = setup(6_000, 100 * USDC);
    let shares = 7 * USDC + 3;
    let q = s.env.quote_remove_now(&s.mk, shares).unwrap();
    let before = s.snaps();
    let r = s.remove(shares, q.yes_out + 1, 0);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "min_yes_out = quote + 1",
        &before,
    );
    let r = s.remove(shares, 0, q.no_out + 1);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "min_no_out = quote + 1",
        &before,
    );
    let r = s.remove(shares, q.yes_out + 1, q.no_out + 1);
    s.rejected(r, Some("SlippageExceeded"), "both + 1", &before);
    let got = s.do_remove(shares, q.yes_out, q.no_out);
    assert_eq!(got, q, "exactly the quote passes");
}

#[test]
fn remove_more_than_held_fails() {
    let mut s = setup(5_000, 100 * USDC);
    let bob = s.env.new_wallet(&s.mk, 10 * USDC);
    let mk = s.mk;
    let q = s.env.do_add(&bob, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
    let (pool, ws) = (s.env.pool_snap(&mk), s.env.wallet_snap(&bob));
    // Valid quote (admin's shares exist), but bob holds only q.shares.
    assert_fails(
        &s.env.try_remove(&bob, &mk, q.shares + 1, 0, 0),
        &ctx("bob over-removes"),
    );
    s.env.assert_unchanged(&mk, &bob, &pool, &ws);
    s.env.do_remove(&bob, &mk, q.shares, 0, 0);
}

// ---- account checks ----

#[test]
fn remove_user_must_sign_and_own_user_lp() {
    let mut s = setup(5_000, 10 * USDC);
    let eve = s.env.new_wallet(&s.mk, 0);
    let ekp = eve.kp.insecure_clone();
    // Eve passes the admin's LP account as her user_lp.
    let mut a = RemoveLiquidityAccounts::new(&s.mk, &eve);
    a.user_lp = s.lp.lp;
    let before = s.snaps();
    let r = s.env.remove_with(&a, USDC, 0, 0, &[&ekp]);
    s.rejected(r, None, "eve spends the admin's LP", &before);
    assert_eq!(
        s.env.wallet_snap(&eve),
        WalletSnap {
            usdc: 0,
            yes: 0,
            no: 0,
            lp: 0
        }
    );
    // The real owner not signing.
    let mut a = s.accounts();
    a.user_signs = false;
    let r = s.env.remove_with(&a, USDC, 0, 0, &[&ekp]);
    s.rejected(r, None, "user not signing", &before);
    s.control();
}

#[test]
fn remove_rejects_wrong_accounts() {
    let mut s = setup(6_000, 10 * USDC);
    let kp = s.kp();
    let mk2 = s.env.create_market_p(5_000);
    s.env.seed_market(&mk2, 50 * USDC);
    let w2 = s.env.new_wallet(&mk2, 0);
    let fake_pool_no = s.env.create_token_account(s.mk.no_mint, s.mk.market, 0);
    let t22_yes =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.mk.yes_mint, s.lp.key(), 0);
    let forged = s.env.forge_market_copy(&s.mk, |m| m.total_shares *= 2);
    type Edit = Box<dyn Fn(&mut RemoveLiquidityAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "user_lp is a YES account",
            Box::new(|a| a.user_lp = a.user_yes),
        ),
        (
            "user_yes is a NO account",
            Box::new(|a| a.user_yes = a.user_no),
        ),
        (
            "user_no is a YES account",
            Box::new(|a| a.user_no = a.user_yes),
        ),
        (
            "user_yes of another market",
            Box::new({
                let y = w2.yes;
                move |a| a.user_yes = y
            }),
        ),
        (
            "user_yes is Token-2022",
            Box::new(move |a| a.user_yes = t22_yes),
        ),
        (
            "yes_mint / no_mint swapped",
            Box::new(|a| std::mem::swap(&mut a.yes_mint, &mut a.no_mint)),
        ),
        (
            "lp_mint of another market",
            Box::new(move |a| a.lp_mint = mk2.lp_mint),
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
            "fake pool_no owned by the market",
            Box::new(move |a| a.pool_no = fake_pool_no),
        ),
        (
            "another market with these PDAs",
            Box::new(move |a| a.market = mk2.market),
        ),
        ("forged market copy", Box::new(move |a| a.market = forged)),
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
        let mut a = s.accounts();
        edit(&mut a);
        let before = s.snaps();
        let pool2 = s.env.pool_snap(&mk2);
        let r = s.env.remove_with(&a, USDC, 0, 0, &[&kp]);
        s.rejected(r, None, name, &before);
        assert_eq!(s.env.pool_snap(&mk2), pool2, "{name}: market 2 untouched");
    }
    s.control();
}

#[test]
fn remove_outcome_owner_not_checked() {
    let mut s = setup(6_000, 10 * USDC);
    let bob = s.env.new_wallet(&s.mk, 0);
    let mut a = s.accounts();
    a.user_yes = bob.yes;
    a.user_no = bob.no;
    let q = s.env.quote_remove_now(&s.mk, USDC).unwrap();
    let kp = s.kp();
    assert_ok(&s.env.remove_with(&a, USDC, 0, 0, &[&kp]), &ctx("to bob"));
    assert_eq!(s.env.balance(&bob.yes), q.yes_out);
    assert_eq!(s.env.balance(&bob.no), q.no_out);
    s.env.check_invariants();
}

// ---- v0.4 §7.3 common rules: a pool account as destination only donates ----

/// `remove_liquidity` with `user_yes = pool_yes` (`yes_side`) or `user_no = pool_no`: succeeds; the
/// output on that side stays in the pool account as a donation; `Market` follows the quote exactly.
fn remove_into_pool(yes_side: bool) {
    let mut s = setup(6_000, 100 * USDC);
    let shares = 10 * USDC;
    let mk = s.mk;
    let q = s.env.quote_remove_now(&mk, shares).unwrap();
    assert!(q.yes_out > 0 && q.no_out > 0, "test setup");
    let mut a = s.accounts();
    if yes_side {
        a.user_yes = mk.pool_yes;
    } else {
        a.user_no = mk.pool_no;
    }
    let kp = s.kp();
    let (pool, ws) = s.snaps();
    assert_ok(
        &s.env.remove_with(&a, shares, q.yes_out, q.no_out, &[&kp]),
        &ctx(if yes_side {
            "user_yes = pool_yes"
        } else {
            "user_no = pool_no"
        }),
    );
    let after = s.env.pool_snap(&mk);
    let aw = s.env.wallet_snap(&s.lp);
    let mut expected = pool.market.clone();
    expected.y -= q.yes_out;
    expected.n -= q.no_out;
    expected.total_shares -= shares;
    assert_eq!(after.market, expected, "Market follows the quote exactly");
    assert_eq!(aw.lp, ws.lp - shares, "LP burned");
    assert_eq!(aw.usdc, ws.usdc, "no USDC moves");
    assert_eq!(after.lp_supply, pool.lp_supply - shares, "LP supply");
    assert_eq!(after.lp_locked, pool.lp_locked, "lp_locked unchanged");
    assert_eq!(after.vault, pool.vault, "vault unchanged");
    assert_eq!(after.yes_supply, pool.yes_supply, "YES supply unchanged");
    assert_eq!(after.no_supply, pool.no_supply, "NO supply unchanged");
    if yes_side {
        assert_eq!(after.pool_yes, pool.pool_yes, "yes_out stays in pool_yes");
        assert_eq!(after.pool_yes, expected.y + q.yes_out);
        assert_eq!(after.pool_no, pool.pool_no - q.no_out);
        assert_eq!(aw.no, ws.no + q.no_out);
        assert_eq!(aw.yes, ws.yes);
    } else {
        assert_eq!(after.pool_no, pool.pool_no, "no_out stays in pool_no");
        assert_eq!(after.pool_no, expected.n + q.no_out);
        assert_eq!(after.pool_yes, pool.pool_yes - q.yes_out);
        assert_eq!(aw.yes, ws.yes + q.yes_out);
        assert_eq!(aw.no, ws.no);
    }
    // §7.3: pool_yes ≥ Market.y, pool_no ≥ Market.n (relaxed checks).
    s.env.outside_actions = true;
    s.env.check_solvency_relaxed();
    // Further removes are priced from Market only.
    s.control();
}

#[test]
fn remove_into_pool_yes_only_donates() {
    remove_into_pool(true);
}

#[test]
fn remove_into_pool_no_only_donates() {
    remove_into_pool(false);
}

// ---- §8 invariant 10: add then remove never returns more than put in ----

#[test]
fn add_then_remove_round_trip_never_returns_more() {
    for (p, fee) in [
        (5_000u16, 200u16),
        (6_000, 200),
        (3_000, MIN_FEE_BPS),
        (7_000, 1_000),
    ] {
        let (mut env, mk, _) = Env::with_seeded_market(fee, p, 100 * USDC);
        let t = env.new_wallet(&mk, 50 * USDC);
        env.do_buy(&t, &mk, Side::Yes, 7 * USDC, 0);
        let w = env.new_wallet(&mk, 100 * USDC);
        for amount in [MIN_LIQUIDITY + 1, 333_333, 10 * USDC + 1, 37 * USDC] {
            let q = env.do_add(&w, &mk, amount, 0, u64::MAX, u64::MAX);
            let r = env.do_remove(&w, &mk, q.shares, 0, 0);
            assert!(
                r.yes_out <= q.add_yes && r.no_out <= q.add_no,
                "p {p} fee {fee} L {amount}: got back ({}, {}) for ({}, {})",
                r.yes_out,
                r.no_out,
                q.add_yes,
                q.add_no
            );
            assert_eq!(env.balance(&w.lp), 0);
        }
        // Everything merged back: never more USDC than put in.
        env.liquidate(&w, &mk);
        assert!(
            env.balance(&w.usdc) <= 100 * USDC,
            "p {p} fee {fee}: LP round trips profit"
        );
    }
}
