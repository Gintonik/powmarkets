//! SPEC v0.4 §3.3 / §7.3 `seed_liquidity(amount)`.

use crate::common::*;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("seed_liquidity: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    admin: Wallet,
}

/// Config (fee 2%), one market at `p_bps`, an admin wallet holding `usdc`. Not seeded.
fn setup(p_bps: u16, usdc: u64) -> Setup {
    let mut env = Env::ready();
    let mk = env.create_market_p(p_bps);
    let admin = env.admin_wallet(&mk, usdc);
    Setup { env, mk, admin }
}

impl Setup {
    fn seed(&mut self, amount: u64) -> litesvm::types::TransactionResult {
        self.env.try_seed(&self.admin, &self.mk, amount)
    }

    fn accounts(&self) -> SeedLiquidityAccounts {
        SeedLiquidityAccounts::new(self.admin.key(), &self.mk, &self.admin)
    }

    fn admin_kp(&self) -> Keypair {
        self.admin.kp.insecure_clone()
    }

    /// A rejected seed must leave everything as it was and must not create `lp_locked`.
    fn assert_untouched(&self, pool: &PoolSnap, wallet: &WalletSnap, name: &str) {
        assert_eq!(
            &self.env.pool_snap(&self.mk),
            pool,
            "{name}: pool unchanged"
        );
        assert_eq!(
            &self.env.wallet_snap(&self.admin),
            wallet,
            "{name}: admin unchanged"
        );
        assert!(
            !self.env.is_seeded(&self.mk),
            "{name}: lp_locked must not exist"
        );
        assert_eq!(self.env.market(&self.mk).status, MarketStatus::Created);
        self.env.check_invariants();
    }

    /// Checks every Effect of §7.3 `seed_liquidity` against the snapshots taken before.
    fn assert_seeded(&self, pool: &PoolSnap, wallet: &WalletSnap, amount: u64) {
        let p = u64::from(pool.market.opening_p_bps);
        let (y, n, yr, nr) = seed_reserves(amount, p).expect("spec quote");
        let after = self.env.pool_snap(&self.mk);
        let aw = self.env.wallet_snap(&self.admin);
        assert_eq!(aw.usdc, wallet.usdc - amount, "USDC admin_usdc -> vault");
        assert_eq!(aw.yes, wallet.yes + yr, "yes_returned to admin_yes");
        assert_eq!(aw.no, wallet.no + nr, "no_returned to admin_no");
        assert_eq!(aw.lp, wallet.lp + amount - MIN_LIQUIDITY, "admin_lp");
        assert_eq!(after.vault, pool.vault + amount, "vault + amount");
        assert_eq!(after.yes_supply, pool.yes_supply + amount, "YES supply");
        assert_eq!(after.no_supply, pool.no_supply + amount, "NO supply");
        assert_eq!(after.pool_yes, pool.pool_yes + y, "pool_yes = y");
        assert_eq!(after.pool_no, pool.pool_no + n, "pool_no = n");
        assert_eq!(after.lp_supply, amount, "LP supply = amount");
        assert_eq!(after.lp_locked, Some(MIN_LIQUIDITY), "lp_locked");
        let mut expected = pool.market.clone();
        expected.y = y;
        expected.n = n;
        expected.total_shares = amount;
        expected.status = MarketStatus::Trading;
        assert_eq!(
            after.market, expected,
            "only y, n, total_shares, status change"
        );
        assert_eq!(after.config_raw, pool.config_raw, "Config unchanged");
        let li = self.env.token_info(&self.mk.lp_locked);
        assert_eq!(li.mint, self.mk.lp_mint, "lp_locked mint = lp_mint");
        assert_eq!(li.owner, self.mk.market, "lp_locked owner = market PDA");
        let acc = self.env.account(&self.mk.lp_locked);
        assert!(
            acc.lamports
                >= self
                    .env
                    .svm
                    .minimum_balance_for_rent_exemption(acc.data.len()),
            "lp_locked rent-exempt"
        );
        self.env.check_invariants();
    }

    fn snaps(&self) -> (PoolSnap, WalletSnap) {
        (
            self.env.pool_snap(&self.mk),
            self.env.wallet_snap(&self.admin),
        )
    }
}

fn seed_ok(p_bps: u16, amount: u64) -> Setup {
    let mut s = setup(p_bps, amount);
    let (pool, wallet) = s.snaps();
    assert_ok(
        &s.seed(amount),
        &ctx(&format!("p {p_bps}, amount {amount}")),
    );
    s.assert_seeded(&pool, &wallet, amount);
    s
}

// ---- happy paths ----

#[test]
fn seed_above_half_returns_yes_to_admin() {
    // Independent numbers (§3.3 step 3): L = 10 USDC, p = 6000:
    // n = L, y = floor(1e7 · 4000 / 6000) = 6_666_666, yes_returned = 3_333_334, no_returned = 0.
    let s = seed_ok(6_000, 10 * USDC);
    let m = s.env.market(&s.mk);
    assert_eq!(
        (m.y, m.n, m.total_shares),
        (6_666_666, 10_000_000, 10_000_000)
    );
    assert_eq!(s.env.balance(&s.admin.yes), 3_333_334);
    assert_eq!(s.env.balance(&s.admin.no), 0);
    assert_eq!(s.env.balance(&s.admin.lp), 10 * USDC - 1_000);
    // p_yes = n / (y + n) >= p (§3.3 step 4).
    assert!(u128::from(m.n) * 10_000 >= 6_000 * u128::from(m.y + m.n));
}

#[test]
fn seed_below_half_returns_no_to_admin() {
    // L = 10 USDC, p = 3000: y = L, n = floor(1e7 · 3000 / 7000) = 4_285_714, no_returned = 5_714_286.
    let s = seed_ok(3_000, 10 * USDC);
    let m = s.env.market(&s.mk);
    assert_eq!(
        (m.y, m.n, m.total_shares),
        (10_000_000, 4_285_714, 10_000_000)
    );
    assert_eq!(s.env.balance(&s.admin.yes), 0);
    assert_eq!(s.env.balance(&s.admin.no), 5_714_286);
    assert!(u128::from(m.n) * 10_000 <= 3_000 * u128::from(m.y + m.n));
}

#[test]
fn seed_at_half_returns_nothing() {
    let s = seed_ok(5_000, 10 * USDC);
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n), (10 * USDC, 10 * USDC));
    assert_eq!(s.env.balance(&s.admin.yes), 0);
    assert_eq!(s.env.balance(&s.admin.no), 0);
}

#[test]
fn seed_at_opening_price_bounds_and_price_within_one_bp() {
    for p in [3_000u16, 3_333, 4_999, 5_001, 6_667, 7_000] {
        for amount in [10_000u64, 1_234_567, 100 * USDC] {
            let s = seed_ok(p, amount);
            let m = s.env.market(&s.mk);
            let sum = u128::from(m.y) + u128::from(m.n);
            let p_num = u128::from(m.n) * 10_000; // p_yes in bps · (y + n)
            let target = u128::from(p) * sum;
            assert!(
                p_num.abs_diff(target) <= sum,
                "p {p}, L {amount}: opening price off by more than 1 bp (y {}, n {})",
                m.y,
                m.n
            );
            if p >= 5_000 {
                assert!(p_num >= target, "p >= 5000 must err up");
            } else {
                assert!(p_num <= target, "p < 5000 must err down");
            }
        }
    }
}

#[test]
fn seed_then_complete_sets_still_work_in_trading() {
    let mut s = seed_ok(6_000, 10 * USDC);
    let w = s.env.new_wallet(&s.mk, 5 * USDC);
    assert_ok(
        &s.env.try_mint_set_w(&w, &s.mk, 5 * USDC),
        "mint_set in Trading",
    );
    s.env.check_invariants();
    assert_ok(
        &s.env.try_merge_set_w(&w, &s.mk, 2 * USDC),
        "merge_set in Trading",
    );
    s.env.check_invariants();
}

#[test]
fn seed_admin_pays_rent_for_lp_locked() {
    let mut s = setup(5_000, 10 * USDC);
    let before = s.env.account(&s.admin.key()).lamports;
    assert_ok(&s.seed(10 * USDC), &ctx("seed"));
    let after = s.env.account(&s.admin.key()).lamports;
    let rent = s.env.svm.minimum_balance_for_rent_exemption(165);
    assert!(before - after >= rent, "admin paid lp_locked rent");
}

#[test]
fn seed_only_touches_its_own_market() {
    let mut env = Env::ready();
    let m0 = env.create_market_p(5_000);
    let m1 = env.create_market_p(6_000);
    let before0 = env.pool_snap(&m0);
    let admin = env.admin_wallet(&m1, 10 * USDC);
    assert_ok(&env.try_seed(&admin, &m1, 10 * USDC), &ctx("seed market 1"));
    assert_eq!(env.pool_snap(&m0), before0, "market 0 untouched");
    assert!(!env.is_seeded(&m0));
    env.check_invariants();
}

// ---- amount boundaries ----

#[test]
fn seed_zero_fails_zero_amount() {
    let mut s = setup(5_000, 10 * USDC);
    let (pool, wallet) = s.snaps();
    assert_err(&s.seed(0), "ZeroAmount", &ctx("amount 0"));
    s.assert_untouched(&pool, &wallet, "amount 0");
}

#[test]
fn seed_at_or_below_min_liquidity_fails_amount_too_small() {
    let mut s = setup(5_000, 10 * USDC);
    let (pool, wallet) = s.snaps();
    for amount in [1, 2, MIN_LIQUIDITY - 1, MIN_LIQUIDITY] {
        assert_err(
            &s.seed(amount),
            "AmountTooSmall",
            &ctx(&format!("amount {amount}")),
        );
        s.assert_untouched(&pool, &wallet, &format!("amount {amount}"));
    }
}

#[test]
fn seed_min_liquidity_plus_one_succeeds() {
    for p in [3_000u16, 5_000, 7_000] {
        let s = seed_ok(p, MIN_LIQUIDITY + 1);
        assert_eq!(
            s.env.balance(&s.admin.lp),
            1,
            "LP gets L - MIN_LIQUIDITY = 1"
        );
        assert_eq!(s.env.market(&s.mk).total_shares, MIN_LIQUIDITY + 1);
    }
}

#[test]
fn seed_u64_max_succeeds() {
    let s = seed_ok(6_000, u64::MAX);
    assert_eq!(s.env.supply(&s.mk.yes_mint), u64::MAX);
    assert_eq!(s.env.balance(&s.mk.vault), u64::MAX);
}

#[test]
fn seed_insufficient_usdc_fails() {
    let mut s = setup(5_000, 10 * USDC - 1);
    let (pool, wallet) = s.snaps();
    assert_fails(&s.seed(10 * USDC), &ctx("not enough USDC"));
    s.assert_untouched(&pool, &wallet, "not enough USDC");
    // Control: the whole balance is enough.
    assert_ok(&s.seed(10 * USDC - 1), &ctx("whole balance"));
    s.assert_seeded(&pool, &wallet, 10 * USDC - 1);
    assert_eq!(s.env.balance(&s.admin.usdc), 0);
}

// ---- signer / pause / state ----

#[test]
fn seed_by_non_admin_fails_unauthorized() {
    let mut s = setup(5_000, 10 * USDC);
    let eve = s.env.new_wallet(&s.mk, 10 * USDC);
    let (pool, _) = s.snaps();
    assert_err(
        &s.env.try_seed(&eve, &s.mk, 10 * USDC),
        "Unauthorized",
        &ctx("non-admin"),
    );
    assert_eq!(s.env.pool_snap(&s.mk), pool);
    assert_eq!(s.env.balance(&eve.usdc), 10 * USDC);
    assert!(!s.env.is_seeded(&s.mk));
    // Control: the admin can.
    let (pool, wallet) = s.snaps();
    assert_ok(&s.seed(10 * USDC), &ctx("admin"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}

#[test]
fn seed_admin_must_sign() {
    let mut s = setup(5_000, 10 * USDC);
    let payer = s.env.funded_keypair();
    let mut a = s.accounts();
    a.admin_signs = false;
    let (pool, wallet) = s.snaps();
    assert_fails(
        &s.env.seed_with(&a, 10 * USDC, &[&payer]),
        &ctx("admin not signing"),
    );
    s.assert_untouched(&pool, &wallet, "admin not signing");
}

#[test]
fn seed_while_paused_fails_paused() {
    let mut s = setup(5_000, 10 * USDC);
    s.env.set_paused(true);
    let (pool, wallet) = s.snaps();
    assert_err(&s.seed(10 * USDC), "Paused", &ctx("paused"));
    s.assert_untouched(&pool, &wallet, "paused");
    s.env.set_paused(false);
    let (pool, wallet) = s.snaps();
    assert_ok(&s.seed(10 * USDC), &ctx("after unpause"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}

#[test]
fn seed_requires_created_status() {
    for status in [
        MarketStatus::Trading,
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(5_000, 10 * USDC);
        s.env.set_market_status(&s.mk, status);
        let (pool, wallet) = s.snaps();
        assert_err(
            &s.seed(10 * USDC),
            "InvalidState",
            &ctx(&format!("{status:?}")),
        );
        assert_eq!(s.env.pool_snap(&s.mk), pool);
        assert_eq!(s.env.wallet_snap(&s.admin), wallet);
        assert!(!s.env.is_seeded(&s.mk));
    }
}

#[test]
fn seed_after_window_end_fails_invalid_state() {
    let mut s = setup(5_000, 10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    for t in [end, end + 1, end + 30 * DAY] {
        s.env.warp_to(t);
        let (pool, wallet) = s.snaps();
        assert_err(
            &s.seed(10 * USDC),
            "InvalidState",
            &ctx(&format!("now = window_end + {}", t - end)),
        );
        s.assert_untouched(&pool, &wallet, "after window_end");
    }
    // Only complete sets work on such a market.
    let w = s.env.new_wallet(&s.mk, USDC);
    assert_ok(
        &s.env.try_mint_set_w(&w, &s.mk, USDC),
        "mint_set still works",
    );
    s.env.check_invariants();
}

#[test]
fn seed_one_second_before_window_end_succeeds() {
    let mut s = setup(6_000, 10 * USDC);
    let m = s.env.market(&s.mk);
    // Window already started: only window_end matters.
    s.env.warp_to(m.window_end - 1);
    let (pool, wallet) = s.snaps();
    assert_ok(&s.seed(10 * USDC), &ctx("now = window_end - 1"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}

#[test]
fn seed_twice_fails() {
    let mut s = setup(6_000, 20 * USDC);
    let (pool, wallet) = s.snaps();
    assert_ok(&s.seed(10 * USDC), &ctx("first seed"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
    let (pool, wallet) = s.snaps();
    assert_fails(&s.seed(10 * USDC), &ctx("second seed"));
    assert_eq!(s.env.pool_snap(&s.mk), pool, "second seed changes nothing");
    assert_eq!(s.env.wallet_snap(&s.admin), wallet);
    s.env.check_invariants();
}

// ---- account checks ("the transaction fails") ----

#[test]
fn seed_rejects_wrong_accounts() {
    let mut s = setup(6_000, 10 * USDC);
    let kp = s.admin_kp();
    let admin = s.admin.key();
    let mk2 = s.env.create_market_p(4_000);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s.env.create_token_account(other_mint, admin, 10 * USDC);
    let victim = s.env.new_wallet(&s.mk, 10 * USDC);
    let admin2 = s.env.admin_wallet(&mk2, 0);
    let fake_vault = s.env.create_token_account(s.env.usdc_mint, s.mk.market, 0);
    let fake_lp_locked = Keypair::new().pubkey();
    let t22_usdc =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.env.usdc_mint, admin, 10 * USDC);
    let forged_config = s.env.forge_config_copy(|_| {});

    let base = s.accounts();
    type Edit = Box<dyn Fn(&mut SeedLiquidityAccounts)>;
    let mk = s.mk;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "admin_usdc of another mint",
            Box::new(move |a| a.admin_usdc = wrong_usdc),
        ),
        (
            "admin_usdc owned by someone else",
            Box::new({
                let v = victim.usdc;
                move |a| a.admin_usdc = v
            }),
        ),
        (
            "admin_usdc is Token-2022",
            Box::new(move |a| a.admin_usdc = t22_usdc),
        ),
        (
            "admin_yes is a NO account",
            Box::new(move |a| a.admin_yes = a.admin_no),
        ),
        (
            "admin_no is a YES account",
            Box::new(move |a| a.admin_no = a.admin_yes),
        ),
        (
            "admin_lp is a USDC account",
            Box::new(move |a| a.admin_lp = a.admin_usdc),
        ),
        (
            "admin_lp of another market",
            Box::new({
                let l = admin2.lp;
                move |a| a.admin_lp = l
            }),
        ),
        (
            "admin_yes of another market",
            Box::new({
                let y = admin2.yes;
                move |a| a.admin_yes = y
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
            "lp_locked not at the PDA",
            Box::new(move |a| a.lp_locked = fake_lp_locked),
        ),
        (
            "lp_locked PDA of another market",
            Box::new(move |a| a.lp_locked = mk2.lp_locked),
        ),
        (
            "another market with these PDAs",
            Box::new(move |a| a.market = mk2.market),
        ),
        (
            "forged config copy",
            Box::new(move |a| a.config = forged_config),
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
        (
            "system program = token",
            Box::new(|a| a.system_program = TOKEN_PROGRAM_ID),
        ),
    ];
    for (name, edit) in cases {
        let mut a = base.clone();
        edit(&mut a);
        let (pool, wallet) = s.snaps();
        let pool2 = s.env.pool_snap(&mk2);
        let v = s.env.balance(&victim.usdc);
        assert_fails(&s.env.seed_with(&a, 10 * USDC, &[&kp]), &ctx(name));
        s.assert_untouched(&pool, &wallet, name);
        assert_eq!(s.env.pool_snap(&mk2), pool2, "{name}: market 2 untouched");
        assert!(!s.env.is_seeded(&mk2), "{name}: market 2 not seeded");
        assert_eq!(s.env.balance(&victim.usdc), v, "{name}: victim untouched");
    }
    // Control.
    let (pool, wallet) = s.snaps();
    assert_ok(&s.seed(10 * USDC), &ctx("control"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}

#[test]
fn seed_returned_and_lp_accounts_owner_not_checked() {
    let mut env = Env::ready();
    let m_hi = env.create_market_p(6_000);
    let m_lo = env.create_market_p(4_000);
    for mk in [m_hi, m_lo] {
        let admin = env.admin_wallet(&mk, 10 * USDC);
        let bob = env.new_wallet(&mk, 0);
        let mut a = SeedLiquidityAccounts::new(admin.key(), &mk, &admin);
        a.admin_yes = bob.yes;
        a.admin_no = bob.no;
        a.admin_lp = bob.lp;
        let kp = admin.kp.insecure_clone();
        assert_ok(
            &env.seed_with(&a, 10 * USDC, &[&kp]),
            &ctx("returned and LP to bob's accounts"),
        );
        let p = u64::from(env.market(&mk).opening_p_bps);
        let (_, _, yr, nr) = seed_reserves(10 * USDC, p).unwrap();
        assert_eq!(env.balance(&bob.yes), yr);
        assert_eq!(env.balance(&bob.no), nr);
        assert_eq!(env.balance(&bob.lp), 10 * USDC - MIN_LIQUIDITY);
        assert_eq!(env.balance(&admin.usdc), 0);
        env.check_invariants();
    }
}

#[test]
fn seed_admin_lp_is_lp_locked_fails() {
    // §7.3 seed_liquidity (v0.4): admin_lp must not be owned by the market PDA, so lp_locked cannot
    // be passed (else the transaction fails). Regression test: nothing moves, lp_locked not created.
    let mut s = setup(6_000, 10 * USDC);
    let kp = s.admin_kp();
    let mut a = s.accounts();
    a.admin_lp = s.mk.lp_locked;
    let (pool, wallet) = s.snaps();
    assert_fails(
        &s.env.seed_with(&a, 10 * USDC, &[&kp]),
        &ctx("admin_lp = lp_locked"),
    );
    s.assert_untouched(&pool, &wallet, "admin_lp = lp_locked");
    assert_ok(&s.seed(10 * USDC), &ctx("control"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}

/// §7.3 common rules: passing a pool account as a returned-token destination is not checked; it only
/// donates. `admin_yes = pool_yes` (`yes_side`, needs `p > 5000`) or `admin_no = pool_no` (`p < 5000`).
fn seed_returned_into_pool(p_bps: u16, yes_side: bool) {
    let mut s = setup(p_bps, 10 * USDC);
    let amount = 10 * USDC;
    let (y, n, yr, nr) = seed_reserves(amount, u64::from(p_bps)).unwrap();
    let returned = if yes_side { yr } else { nr };
    assert!(returned > 0, "test setup: nonzero returned on that side");
    let kp = s.admin_kp();
    let mut a = s.accounts();
    if yes_side {
        a.admin_yes = s.mk.pool_yes;
    } else {
        a.admin_no = s.mk.pool_no;
    }
    let (pool, wallet) = s.snaps();
    assert_ok(
        &s.env.seed_with(&a, amount, &[&kp]),
        &ctx(&format!("p {p_bps}: returned into the pool")),
    );
    let after = s.env.pool_snap(&s.mk);
    let aw = s.env.wallet_snap(&s.admin);
    let mut expected = pool.market.clone();
    expected.y = y;
    expected.n = n;
    expected.total_shares = amount;
    expected.status = MarketStatus::Trading;
    assert_eq!(after.market, expected, "Market follows the quote exactly");
    assert_eq!(after.config_raw, pool.config_raw, "Config unchanged");
    assert_eq!(aw.usdc, wallet.usdc - amount, "USDC admin_usdc -> vault");
    assert_eq!(aw.lp, wallet.lp + amount - MIN_LIQUIDITY, "admin_lp");
    assert_eq!(after.vault, pool.vault + amount, "vault + amount");
    assert_eq!(after.yes_supply, pool.yes_supply + amount, "YES supply");
    assert_eq!(after.no_supply, pool.no_supply + amount, "NO supply");
    assert_eq!(after.lp_supply, amount, "LP supply");
    assert_eq!(after.lp_locked, Some(MIN_LIQUIDITY), "lp_locked");
    if yes_side {
        assert_eq!(after.pool_yes, y + yr, "yes_returned lands in pool_yes");
        assert_eq!(after.pool_no, n, "pool_no = n");
        assert_eq!(aw.no, wallet.no + nr);
    } else {
        assert_eq!(after.pool_no, n + nr, "no_returned lands in pool_no");
        assert_eq!(after.pool_yes, y, "pool_yes = y");
        assert_eq!(aw.yes, wallet.yes + yr);
    }
    // §7.3: pool_yes ≥ Market.y, pool_no ≥ Market.n (relaxed checks).
    s.env.outside_actions = true;
    s.env.check_solvency_relaxed();
    // Trading is priced from Market only.
    let t = s.env.new_wallet(&s.mk, USDC);
    let mk = s.mk;
    s.env.do_buy(&t, &mk, Side::Yes, USDC, 0);
}

#[test]
fn seed_admin_yes_is_pool_yes_only_donates() {
    // p = 6000: yes_returned = 3_333_334 for 10 USDC.
    seed_returned_into_pool(6_000, true);
}

#[test]
fn seed_admin_no_is_pool_no_only_donates() {
    // p = 3000: no_returned = 5_714_286 for 10 USDC.
    seed_returned_into_pool(3_000, false);
}

#[test]
fn seed_lp_locked_cannot_be_preinitialised_by_attacker() {
    // An attacker cannot create an account at the lp_locked PDA (nobody can sign for it); a token
    // account for the LP mint at another address is not lp_locked. Seeding still works.
    let mut s = setup(5_000, 10 * USDC);
    let eve = s.env.funded_keypair();
    let eve_lp: Address = s.env.create_token_account(s.mk.lp_mint, eve.pubkey(), 0);
    let mut a = s.accounts();
    a.lp_locked = eve_lp;
    let kp = s.admin_kp();
    let (pool, wallet) = s.snaps();
    assert_fails(
        &s.env.seed_with(&a, 10 * USDC, &[&kp]),
        &ctx("lp_locked = attacker's LP account"),
    );
    s.assert_untouched(&pool, &wallet, "attacker lp_locked");
    assert_eq!(s.env.balance(&eve_lp), 0);
    assert_ok(&s.seed(10 * USDC), &ctx("control"));
    s.assert_seeded(&pool, &wallet, 10 * USDC);
}
