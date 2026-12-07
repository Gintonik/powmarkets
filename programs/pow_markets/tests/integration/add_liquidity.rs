//! SPEC v0.4 §3.3 / §7.3 `add_liquidity(amount, min_shares, max_yes_in, max_no_in)`.

use crate::common::*;
use solana_keypair::Keypair;

fn ctx(s: &str) -> String {
    format!("add_liquidity: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    admin: Wallet,
    user: Wallet,
}

/// Fee 2%, market at `p_bps` seeded with 100 USDC, a user with `usdc`.
fn setup(p_bps: u16, usdc: u64) -> Setup {
    let (mut env, mk, admin) = Env::with_seeded_market(200, p_bps, 100 * USDC);
    let user = env.new_wallet(&mk, usdc);
    Setup {
        env,
        mk,
        admin,
        user,
    }
}

impl Setup {
    fn add(&mut self, amount: u64, min_shares: u64) -> litesvm::types::TransactionResult {
        self.env
            .try_add(&self.user, &self.mk, amount, min_shares, u64::MAX, u64::MAX)
    }

    /// All four arguments (§7.3 v0.4 signature).
    fn add4(
        &mut self,
        amount: u64,
        min_shares: u64,
        max_yes_in: u64,
        max_no_in: u64,
    ) -> litesvm::types::TransactionResult {
        self.env.try_add(
            &self.user, &self.mk, amount, min_shares, max_yes_in, max_no_in,
        )
    }

    fn snaps(&self) -> (PoolSnap, WalletSnap) {
        (
            self.env.pool_snap(&self.mk),
            self.env.wallet_snap(&self.user),
        )
    }

    fn accounts(&self) -> AddLiquidityAccounts {
        AddLiquidityAccounts::new(&self.mk, &self.user)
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

    /// Control after a rejection: a valid add of 1 USDC succeeds.
    fn control(&mut self) {
        let (user, mk) = (&self.user, self.mk);
        self.env.do_add(user, &mk, USDC, 0, u64::MAX, u64::MAX);
    }
}

// ---- happy paths ----

#[test]
fn add_when_no_is_larger() {
    // p = 6000: y < n. Independent numbers (§3.3 Add): L = 10 USDC, y = 66_666_666, n = 100_000_000,
    // total_shares = 100_000_000. add_no = L, add_yes = ceil(1e7 · 66_666_666 / 1e8) = 6_666_667,
    // yes_returned = 3_333_333, shares = floor(1e7 · 1e8 / 1e8) = 1e7.
    let mut s = setup(6_000, 50 * USDC);
    let m = s.env.market(&s.mk);
    assert_eq!(
        (m.y, m.n, m.total_shares),
        (66_666_666, 100_000_000, 100_000_000)
    );
    let (user, mk) = (&s.user, s.mk);
    let q = s.env.do_add(user, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
    assert_eq!(
        (q.shares, q.add_yes, q.add_no, q.yes_returned, q.no_returned),
        (10_000_000, 6_666_667, 10_000_000, 3_333_333, 0)
    );
    assert_eq!(s.env.balance(&s.user.yes), 3_333_333);
    assert_eq!(s.env.balance(&s.user.no), 0);
    assert_eq!(s.env.balance(&s.user.lp), 10 * USDC);
    assert_eq!(s.env.market(&s.mk).status, MarketStatus::Trading);
}

#[test]
fn add_when_yes_is_larger() {
    let mut s = setup(4_000, 50 * USDC);
    let (user, mk) = (&s.user, s.mk);
    let q = s.env.do_add(user, &mk, 7 * USDC + 3, 0, u64::MAX, u64::MAX);
    assert_eq!(q.add_yes, 7 * USDC + 3, "larger side gets all L");
    assert_eq!(q.yes_returned, 0);
    assert!(q.no_returned > 0);
}

#[test]
fn add_when_balanced_returns_nothing() {
    let mut s = setup(5_000, 50 * USDC);
    let (user, mk) = (&s.user, s.mk);
    let q = s.env.do_add(user, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
    assert_eq!((q.yes_returned, q.no_returned), (0, 0));
    assert_eq!(q.shares, 10 * USDC);
}

#[test]
fn add_after_trades_and_by_admin_and_twice() {
    let mut s = setup(6_000, 50 * USDC);
    let t = s.env.new_wallet(&s.mk, 20 * USDC);
    let mk = s.mk;
    s.env.do_buy(&t, &mk, Side::Yes, 15 * USDC, 0);
    let user = &s.user;
    s.env.do_add(user, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
    s.env.do_add(user, &mk, 3 * USDC + 7, 1, u64::MAX, u64::MAX);
    s.env.do_buy(&t, &mk, Side::No, 5 * USDC, 0);
    let admin_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, s.admin.key(), 4 * USDC);
    let admin = Wallet {
        kp: s.admin.kp.insecure_clone(),
        usdc: admin_usdc,
        yes: s.admin.yes,
        no: s.admin.no,
        lp: s.admin.lp,
    };
    s.env.do_add(&admin, &mk, 4 * USDC, 0, u64::MAX, u64::MAX);
}

#[test]
fn add_whole_balance_and_amount_one() {
    let mut s = setup(5_000, 3 * USDC);
    let (user, mk) = (&s.user, s.mk);
    // y == n == total_shares, so 1 base unit gives exactly 1 share.
    let q = s.env.do_add(user, &mk, 1, 1, u64::MAX, u64::MAX);
    assert_eq!(q.shares, 1);
    s.env.do_add(user, &mk, 3 * USDC - 1, 0, u64::MAX, u64::MAX);
    assert_eq!(s.env.balance(&s.user.usdc), 0);
}

// ---- numbered checks ----

#[test]
fn add_zero_fails_zero_amount() {
    let mut s = setup(5_000, 10 * USDC);
    let before = s.snaps();
    let r = s.add(0, 0);
    s.rejected(r, Some("ZeroAmount"), "amount 0", &before);
    s.control();
}

#[test]
fn add_while_paused_fails_paused() {
    let mut s = setup(5_000, 10 * USDC);
    s.env.set_paused(true);
    let before = s.snaps();
    let r = s.add(USDC, 0);
    s.rejected(r, Some("Paused"), "paused", &before);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn add_on_unseeded_market_fails_invalid_state() {
    let mut env = Env::ready();
    let mk = env.create_market_p(5_000);
    let w = env.new_wallet(&mk, 10 * USDC);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    // Created, reserves 0: InvalidState, not QuoteFailed (§7.3 check order).
    assert_err(
        &env.try_add(&w, &mk, USDC, 0, u64::MAX, u64::MAX),
        "InvalidState",
        &ctx("Created market"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

#[test]
fn add_in_other_statuses_fails_invalid_state() {
    for status in [
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(5_000, 10 * USDC);
        s.env.set_market_status(&s.mk, status);
        let before = s.snaps();
        let r = s.add(USDC, 0);
        s.rejected(r, Some("InvalidState"), &format!("{status:?}"), &before);
    }
}

#[test]
fn add_at_or_after_window_end_fails_invalid_state() {
    let mut s = setup(5_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    for t in [end, end + 1, end + DAY] {
        s.env.warp_to(t);
        let before = s.snaps();
        let r = s.add(USDC, 0);
        s.rejected(
            r,
            Some("InvalidState"),
            &format!("now = window_end + {}", t - end),
            &before,
        );
    }
    s.env.warp_to(end - 1);
    s.control();
}

#[test]
fn add_that_gives_zero_shares_fails_quote_failed() {
    // p = 6000 seed: n = total_shares. After a YES buy n grows above total_shares, so
    // shares = floor(1 · total_shares / n) = 0.
    let mut s = setup(6_000, 10 * USDC);
    let t = s.env.new_wallet(&s.mk, 30 * USDC);
    let mk = s.mk;
    s.env.do_buy(&t, &mk, Side::Yes, 30 * USDC, 0);
    assert!(s.env.quote_add_now(&mk, 1).is_none(), "spec quote is None");
    let before = s.snaps();
    let r = s.add(1, 0);
    s.rejected(r, Some("QuoteFailed"), "shares would be 0", &before);
    // The smallest amount that gives a share works.
    let mut a = 2;
    while s.env.quote_add_now(&mk, a).is_none() {
        a += 1;
    }
    let user = &s.user;
    let q = s.env.do_add(user, &mk, a, 1, u64::MAX, u64::MAX);
    assert_eq!(q.shares, 1);
}

#[test]
fn add_too_large_for_u64_fails_quote_failed() {
    // shares = floor(L · total_shares / max) does not fit (total_shares + shares overflows).
    let mut s = setup(5_000, u64::MAX);
    assert!(s.env.quote_add_now(&s.mk, u64::MAX).is_none());
    let before = s.snaps();
    let r = s.add(u64::MAX, 0);
    s.rejected(r, Some("QuoteFailed"), "u64::MAX", &before);
}

#[test]
fn add_min_shares_boundary() {
    let mut s = setup(6_000, 20 * USDC);
    let mk = s.mk;
    let q = s.env.quote_add_now(&mk, 10 * USDC).unwrap();
    let before = s.snaps();
    let r = s.add(10 * USDC, q.shares + 1);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "min_shares = quote + 1",
        &before,
    );
    let r = s.add(10 * USDC, u64::MAX);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "min_shares = u64::MAX",
        &before,
    );
    let user = &s.user;
    let got = s
        .env
        .do_add(user, &mk, 10 * USDC, q.shares, u64::MAX, u64::MAX);
    assert_eq!(got.shares, q.shares, "min_shares = quote passes");
}

#[test]
fn add_insufficient_usdc_fails() {
    let mut s = setup(5_000, USDC - 1);
    let before = s.snaps();
    let r = s.add(USDC, 0);
    s.rejected(r, None, "not enough USDC", &before);
    let (user, mk) = (&s.user, s.mk);
    s.env.do_add(user, &mk, USDC - 1, 0, u64::MAX, u64::MAX);
}

// ---- account checks ----

#[test]
fn add_user_must_sign() {
    let mut s = setup(5_000, 10 * USDC);
    let payer = s.env.funded_keypair();
    let mut a = s.accounts();
    a.user_signs = false;
    let before = s.snaps();
    let r = s.env.add_with(&a, USDC, 0, u64::MAX, u64::MAX, &[&payer]);
    s.rejected(r, None, "user not signing", &before);
    s.control();
}

#[test]
fn add_rejects_wrong_accounts() {
    let mut s = setup(6_000, 10 * USDC);
    let kp = s.kp();
    let user = s.user.key();
    // A second, seeded market so mixing could move real money.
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
    s.env.set_paused(true);
    let forged_config = s.env.forge_config_copy(|c| c.paused = false);
    s.env.set_paused(false);
    let mk = s.mk;

    type Edit = Box<dyn Fn(&mut AddLiquidityAccounts)>;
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
            "user_yes is a NO account",
            Box::new(|a| a.user_yes = a.user_no),
        ),
        (
            "user_no is a YES account",
            Box::new(|a| a.user_no = a.user_yes),
        ),
        (
            "user_lp is a YES account",
            Box::new(|a| a.user_lp = a.user_yes),
        ),
        (
            "user_lp of another market",
            Box::new({
                let l = w2.lp;
                move |a| a.user_lp = l
            }),
        ),
        (
            "user_yes of another market",
            Box::new({
                let y = w2.yes;
                move |a| a.user_yes = y
            }),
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
        let mut a = s.accounts();
        edit(&mut a);
        let before = s.snaps();
        let pool2 = s.env.pool_snap(&mk2);
        let v = s.env.wallet_snap(&victim);
        let r = s.env.add_with(&a, USDC, 0, u64::MAX, u64::MAX, &[&kp]);
        s.rejected(r, None, name, &before);
        assert_eq!(s.env.pool_snap(&mk2), pool2, "{name}: market 2 untouched");
        assert_eq!(s.env.wallet_snap(&victim), v, "{name}: victim untouched");
    }
    // Forged unpaused config while the real one is paused.
    s.env.set_paused(true);
    let mut a = s.accounts();
    a.config = forged_config;
    let before = s.snaps();
    let r = s.env.add_with(&a, USDC, 0, u64::MAX, u64::MAX, &[&kp]);
    s.rejected(r, None, "forged unpaused config", &before);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn add_returned_and_lp_owner_not_checked() {
    let mut s = setup(6_000, 10 * USDC);
    let bob = s.env.new_wallet(&s.mk, 0);
    let mut a = s.accounts();
    a.user_yes = bob.yes;
    a.user_no = bob.no;
    a.user_lp = bob.lp;
    let kp = s.kp();
    let q = s.env.quote_add_now(&s.mk, 10 * USDC).unwrap();
    let pool = s.env.pool_snap(&s.mk);
    assert_ok(
        &s.env
            .add_with(&a, 10 * USDC, q.shares, u64::MAX, u64::MAX, &[&kp]),
        &ctx("to bob"),
    );
    assert_eq!(s.env.balance(&bob.yes), q.yes_returned);
    assert_eq!(s.env.balance(&bob.no), q.no_returned);
    assert_eq!(s.env.balance(&bob.lp), q.shares);
    assert_eq!(s.env.balance(&s.user.usdc), 0);
    assert_eq!(
        s.env.market(&s.mk).total_shares,
        pool.market.total_shares + q.shares
    );
    s.env.check_invariants();
}

// ---- fees: none on add ----

#[test]
fn add_quote_does_not_depend_on_fee() {
    // (v0.5: the configurable fee range is 50..=1_000, §7.4 "Test changes required".)
    for fee in [MIN_FEE_BPS, 1_000] {
        let (mut env, mk, _) = Env::with_seeded_market(fee, 6_000, 100 * USDC);
        let w = env.new_wallet(&mk, 10 * USDC);
        let q = env.do_add(&w, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
        assert_eq!(q.shares, 10 * USDC, "fee {fee}");
    }
}

// ---- v0.4 (audit H-1): max_yes_in / max_no_in guards (§3.3 "Add", §7.3 check 6) ----

/// Boundary of one `max_*_in` guard at opening price `p`: the exact quote passes, one less and 0
/// fail `SlippageExceeded` with nothing changed, and `u64::MAX` disables it.
fn max_in_boundary(p_bps: u16, yes_guard: bool) {
    let mut s = setup(p_bps, 30 * USDC);
    let mk = s.mk;
    let l = 10 * USDC;
    let q = s.env.quote_add_now(&mk, l).unwrap();
    let exact = if yes_guard { q.add_yes } else { q.add_no };
    let guards = |v: u64| {
        if yes_guard {
            (v, u64::MAX)
        } else {
            (u64::MAX, v)
        }
    };
    let side = if yes_guard { "max_yes_in" } else { "max_no_in" };
    let before = s.snaps();
    for (v, name) in [(exact - 1, "quote - 1"), (0, "0")] {
        let (my, mn) = guards(v);
        let r = s.add4(l, q.shares, my, mn);
        s.rejected(
            r,
            Some("SlippageExceeded"),
            &format!("p {p_bps}: {side} = {name}"),
            &before,
        );
    }
    let (my, mn) = guards(exact);
    let (user, mk) = (&s.user, s.mk);
    let got = s.env.do_add(user, &mk, l, q.shares, my, mn);
    assert_eq!(got, q, "p {p_bps}: {side} = quote passes");
    // u64::MAX disables the guard (and min_shares = 0 disables that one).
    let q2 = s.env.quote_add_now(&mk, l).unwrap();
    let got = s.env.do_add(user, &mk, l, 0, u64::MAX, u64::MAX);
    assert_eq!(got, q2, "p {p_bps}: all guards disabled");
}

#[test]
fn add_max_yes_in_boundary() {
    // p = 6000: YES is the smaller side (add_yes = ceil(L·y/n) = 6_666_667 for L = 10 USDC, §3.3).
    // p = 4000: YES is the larger side (add_yes = L). p = 5000: both sides get L.
    let q = quote_add_liquidity(10 * USDC, 66_666_666, 100_000_000, 100_000_000).unwrap();
    assert_eq!(q.add_yes, 6_666_667, "independent number");
    for p in [6_000, 4_000, 5_000] {
        max_in_boundary(p, true);
    }
}

#[test]
fn add_max_no_in_boundary() {
    // p = 4000: NO is the smaller side; p = 6000: NO is the larger side (add_no = L).
    for p in [4_000, 6_000, 5_000] {
        max_in_boundary(p, false);
    }
}

#[test]
fn add_all_three_guards_at_quote_pass() {
    let mut s = setup(3_000, 30 * USDC);
    let mk = s.mk;
    let q = s.env.quote_add_now(&mk, 7 * USDC + 1).unwrap();
    let user = &s.user;
    let got = s
        .env
        .do_add(user, &mk, 7 * USDC + 1, q.shares, q.add_yes, q.add_no);
    assert_eq!(got, q);
}

#[test]
fn add_max_in_guards_check_order() {
    // §7.3: the slippage checks (5, 6) run only after checks 1-4 pass. With both max_*_in = 0 (which
    // always breaks check 6), each earlier broken rule still reports its own error.
    let mut s = setup(6_000, 10 * USDC);
    let before = s.snaps();
    let r = s.add4(0, 0, 0, 0);
    s.rejected(r, Some("ZeroAmount"), "check 1 before 6", &before);

    s.env.set_paused(true);
    let before = s.snaps();
    let r = s.add4(USDC, 0, 0, 0);
    s.rejected(r, Some("Paused"), "check 2 before 6", &before);
    s.env.set_paused(false);

    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    let before = s.snaps();
    let r = s.add4(USDC, 0, 0, 0);
    s.rejected(r, Some("InvalidState"), "check 3 before 6", &before);
    s.env.warp_to(NOW);

    // Check 4 (quote) before 6: amount u64::MAX overflows the quote. A wallet holding u64::MAX USDC,
    // so the quote is the only broken earlier rule.
    let mut rich = setup(6_000, u64::MAX);
    assert!(rich.env.quote_add_now(&rich.mk, u64::MAX).is_none());
    let before = rich.snaps();
    let r = rich.add4(u64::MAX, 0, 0, 0);
    rich.rejected(r, Some("QuoteFailed"), "check 4 before 6", &before);

    // Checks 5 and 6 both broken: SlippageExceeded either way.
    let q = s.env.quote_add_now(&s.mk, USDC).unwrap();
    let before = s.snaps();
    let r = s.add4(USDC, q.shares + 1, q.add_yes - 1, q.add_no - 1);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "checks 5 and 6 broken",
        &before,
    );
    // Only check 6 broken (min_shares at the quote).
    let r = s.add4(USDC, q.shares, q.add_yes, q.add_no - 1);
    s.rejected(
        r,
        Some("SlippageExceeded"),
        "only max_no_in broken",
        &before,
    );

    // Check 8 (balance) comes last. With too little USDC and a broken max_yes_in, two rules are
    // broken at once, so (§7.1) only "the transaction fails" is asserted; nothing may change.
    let r = s.add4(10 * USDC + 1, 0, 0, u64::MAX);
    s.rejected(r, None, "short balance and max_yes_in = 0", &before);
    s.control();
}

#[test]
fn add_max_in_guards_on_unseeded_market_fail_invalid_state() {
    let mut env = Env::ready();
    let mk = env.create_market_p(5_000);
    let w = env.new_wallet(&mk, 10 * USDC);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_add(&w, &mk, USDC, 0, 0, 0),
        "InvalidState",
        &ctx("Created market, max_*_in = 0"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

// ---- v0.4: user_lp must not be owned by the market PDA (so not lp_locked) ----

#[test]
fn add_user_lp_is_lp_locked_fails() {
    // §7.3 add_liquidity: user_lp must not be owned by the market PDA, so lp_locked cannot be
    // passed (else the transaction fails). Regression for minting new shares into lp_locked.
    let mut s = setup(6_000, 10 * USDC);
    let kp = s.kp();
    let mk = s.mk;
    let q = s.env.quote_add_now(&mk, USDC).unwrap();
    for (name, (ms, my, mn)) in [
        ("guards off", (0, u64::MAX, u64::MAX)),
        ("guards at quote", (q.shares, q.add_yes, q.add_no)),
    ] {
        let mut a = s.accounts();
        a.user_lp = mk.lp_locked;
        let before = s.snaps();
        let r = s.env.add_with(&a, USDC, ms, my, mn, &[&kp]);
        s.rejected(r, None, &format!("user_lp = lp_locked, {name}"), &before);
        assert_eq!(s.env.balance(&mk.lp_locked), MIN_LIQUIDITY);
    }
    s.control();
}

// ---- v0.4: returned tokens sent to the pool only donate (§7.3 common rules) ----

/// `add_liquidity` with `user_yes = pool_yes` (`yes_side`) or `user_no = pool_no`: succeeds; the
/// returned tokens land in the pool account as a donation; `Market` follows the quote exactly.
fn add_returned_into_pool(p_bps: u16, yes_side: bool) {
    let mut s = setup(p_bps, 20 * USDC);
    let mk = s.mk;
    let l = 10 * USDC;
    let q = s.env.quote_add_now(&mk, l).unwrap();
    let returned = if yes_side {
        q.yes_returned
    } else {
        q.no_returned
    };
    assert!(returned > 0, "test setup: nonzero returned on that side");
    let mut a = s.accounts();
    if yes_side {
        a.user_yes = mk.pool_yes;
    } else {
        a.user_no = mk.pool_no;
    }
    let kp = s.kp();
    let (pool, ws) = s.snaps();
    assert_ok(
        &s.env.add_with(&a, l, q.shares, q.add_yes, q.add_no, &[&kp]),
        &ctx(&format!("p {p_bps}: returned into the pool")),
    );
    let after = s.env.pool_snap(&mk);
    let aw = s.env.wallet_snap(&s.user);
    let mut expected = pool.market.clone();
    expected.y += q.add_yes;
    expected.n += q.add_no;
    expected.total_shares += q.shares;
    assert_eq!(after.market, expected, "Market follows the quote exactly");
    assert_eq!(after.config_raw, pool.config_raw, "Config unchanged");
    assert_eq!(aw.usdc, ws.usdc - l, "user USDC - amount");
    assert_eq!(aw.lp, ws.lp + q.shares, "shares to user_lp");
    assert_eq!(after.vault, pool.vault + l, "vault + amount");
    assert_eq!(after.yes_supply, pool.yes_supply + l, "YES supply + amount");
    assert_eq!(after.no_supply, pool.no_supply + l, "NO supply + amount");
    assert_eq!(after.lp_supply, pool.lp_supply + q.shares, "LP supply");
    assert_eq!(after.lp_locked, pool.lp_locked, "lp_locked unchanged");
    if yes_side {
        assert_eq!(aw.no, ws.no + q.no_returned, "no_returned to user_no");
        assert_eq!(after.pool_no, pool.pool_no + q.add_no, "pool_no + add_no");
        assert_eq!(
            after.pool_yes,
            pool.pool_yes + q.add_yes + returned,
            "yes_returned lands in pool_yes"
        );
        assert_eq!(after.pool_yes, expected.y + returned);
    } else {
        assert_eq!(aw.yes, ws.yes + q.yes_returned, "yes_returned to user_yes");
        assert_eq!(
            after.pool_yes,
            pool.pool_yes + q.add_yes,
            "pool_yes + add_yes"
        );
        assert_eq!(
            after.pool_no,
            pool.pool_no + q.add_no + returned,
            "no_returned lands in pool_no"
        );
        assert_eq!(after.pool_no, expected.n + returned);
    }
    // §7.3: the balance equalities become ≥.
    s.env.outside_actions = true;
    s.env.check_solvency_relaxed();
    // The next add is priced from Market only (do_add checks every effect against the quote).
    s.control();
}

#[test]
fn add_yes_returned_into_pool_yes_only_donates() {
    // p = 6000: YES is the smaller side, yes_returned = 3_333_333 for L = 10 USDC.
    add_returned_into_pool(6_000, true);
}

#[test]
fn add_no_returned_into_pool_no_only_donates() {
    // p = 4000: NO is the smaller side, no_returned > 0.
    add_returned_into_pool(4_000, false);
}
