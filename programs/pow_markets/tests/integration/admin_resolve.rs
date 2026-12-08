//! SPEC v0.5 §5.3, §7.4 `admin_resolve(outcome)`.

use crate::common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("admin_resolve: {s}")
}

struct S {
    env: Env,
    mk: MarketKeys,
    d: Wallet,
}

/// Seeded market, early-YES proposal at NOW, disputed by `d` (20 USDC) at NOW.
fn disputed_yes() -> S {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 70 * USDC);
    env.dispute_ok(&d, &mk);
    S { env, mk, d }
}

/// Seeded market, NO proposal at window_end, disputed.
fn disputed_no() -> S {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_no_at_end(&mk);
    let d = env.new_wallet(&mk, 70 * USDC);
    env.dispute_ok(&d, &mk);
    S { env, mk, d }
}

impl S {
    fn send(
        &mut self,
        a: &AdminResolveAccounts,
        outcome: Outcome,
        signers: &[&Keypair],
    ) -> TransactionResult {
        self.env.send(&[admin_resolve_ix(a, outcome)], signers)
    }

    fn accounts(&self) -> AdminResolveAccounts {
        AdminResolveAccounts::new(self.env.admin.pubkey(), &self.mk, self.d.usdc)
    }

    #[track_caller]
    fn rejected(
        &mut self,
        res: TransactionResult,
        err: Option<&str>,
        name: &str,
        before: &PoolSnap,
    ) {
        match err {
            Some(e) => assert_err(&res, e, &ctx(name)),
            None => assert_fails(&res, &ctx(name)),
        }
        assert_eq!(
            &self.env.pool_snap(&self.mk),
            before,
            "{name}: nothing changed"
        );
        assert_eq!(
            self.env.balance(&self.mk.bond_escrow),
            DISPUTE_BOND,
            "{name}: bond still escrowed"
        );
        self.env.check_invariants();
    }
}

// ---- upheld: bond to the treasury ----

#[test]
fn upheld_yes_sends_bond_to_fee_vault() {
    let mut s = disputed_yes();
    let du = s.env.balance(&s.d.usdc);
    let fv = s.env.fee_vault_balance();
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Yes, d);
    assert_eq!(s.env.fee_vault_balance(), fv + DISPUTE_BOND);
    assert_eq!(s.env.balance(&s.d.usdc), du);
    let m = s.env.market(&s.mk);
    assert_eq!(
        (m.status, m.outcome),
        (MarketStatus::Finalized, Some(Outcome::Yes))
    );
    assert_eq!(
        m.report_outcome,
        Some(Outcome::Yes),
        "report kept as history"
    );
}

#[test]
fn upheld_no_sends_bond_to_fee_vault() {
    let mut s = disputed_no();
    let fv = s.env.fee_vault_balance();
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::No, d);
    assert_eq!(s.env.fee_vault_balance(), fv + DISPUTE_BOND);
}

// ---- overturned: bond back to the disputer ----

#[test]
fn overturned_yes_to_void_returns_bond() {
    // A disputed early YES ruled VOID at once (§5.3), before window_end.
    let mut s = disputed_yes();
    assert!(s.env.now() < s.env.market(&s.mk).window_end);
    let du = s.env.balance(&s.d.usdc);
    let fv = s.env.fee_vault_balance();
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Void, d);
    assert_eq!(s.env.balance(&s.d.usdc), du + DISPUTE_BOND);
    assert_eq!(s.env.fee_vault_balance(), fv);
    assert_eq!(s.env.market(&s.mk).outcome, Some(Outcome::Void));
}

#[test]
fn overturned_yes_to_no_after_window_end_returns_bond() {
    let mut s = disputed_yes();
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    let du = s.env.balance(&s.d.usdc);
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::No, d);
    assert_eq!(s.env.balance(&s.d.usdc), du + DISPUTE_BOND);
    assert_eq!(s.env.market(&s.mk).outcome, Some(Outcome::No));
}

#[test]
fn overturned_no_to_yes_and_to_void_return_bond() {
    for o in [Outcome::Yes, Outcome::Void] {
        let mut s = disputed_no();
        let du = s.env.balance(&s.d.usdc);
        let (mk, d) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, d);
        assert_eq!(s.env.balance(&s.d.usdc), du + DISPUTE_BOND, "{o:?}");
    }
}

#[test]
fn bond_returned_to_any_usdc_account_of_the_disputer() {
    // disputer_usdc: mint = usdc, owner = Market.disputer (not necessarily the paying account).
    let mut s = disputed_yes();
    let second = s.env.create_token_account(s.env.usdc_mint, s.d.key(), 0);
    let mk = s.mk;
    s.env.admin_resolve_ok(&mk, Outcome::Void, second);
    assert_eq!(s.env.balance(&second), DISPUTE_BOND);
}

/// v0.6 §7.5 "Test changes required": was `..._at_any_time_after_the_deadline` (warped to
/// `dispute_deadline + 30 days`, past the v0.6 ruling deadline). Now: works while paused, after the
/// dispute deadline, up to and including `disputed_at + RULING_TIMEOUT` (§7.4 check 3).
#[test]
fn admin_resolve_works_while_paused_after_the_deadline_up_to_and_including_the_ruling_deadline() {
    for (which, o) in [
        ("dispute_deadline", Outcome::Yes),
        ("dispute_deadline + 1 d", Outcome::Void),
        ("ruling_deadline - 1", Outcome::No),
        ("ruling_deadline", Outcome::Yes),
        ("ruling_deadline", Outcome::No),
        ("ruling_deadline", Outcome::Void),
    ] {
        let mut s = disputed_yes();
        s.env.set_paused(true);
        let m = s.env.market(&s.mk);
        let ruling = m.disputed_at + RULING_TIMEOUT;
        let t = match which {
            "dispute_deadline" => m.dispute_deadline,
            "dispute_deadline + 1 d" => m.dispute_deadline + DAY,
            "ruling_deadline - 1" => ruling - 1,
            _ => ruling,
        };
        assert!(t <= ruling && t >= m.dispute_deadline);
        s.env.warp_to(t);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, du);
        assert!(s.env.config().paused, "{which}: still paused");
    }
}

#[test]
fn admin_resolve_after_the_ruling_deadline_fails_ruling_timeout_passed() {
    // v0.6 §7.4 check 3: `now > disputed_at + RULING_TIMEOUT` → RulingTimeoutPassed, for every
    // outcome (NO is past window_end here, so only check 3 is broken), paused or not.
    type Setup = (&'static str, fn() -> S);
    let setups: [Setup; 2] = [
        ("disputed early YES", disputed_yes),
        ("disputed NO", disputed_no),
    ];
    for (name, setup) in setups {
        for paused in [false, true] {
            let mut s = setup();
            if paused {
                s.env.set_paused(true);
            }
            let ruling = s.env.ruling_deadline(&s.mk);
            assert!(ruling + 1 >= s.env.market(&s.mk).window_end);
            for t in [ruling + 1, ruling + 30 * DAY] {
                s.env.warp_to(t);
                for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
                    let a = s.accounts();
                    let admin = s.env.admin.insecure_clone();
                    let before = s.env.pool_snap(&s.mk);
                    let res = s.send(&a, o, &[&admin]);
                    s.rejected(
                        res,
                        Some("RulingTimeoutPassed"),
                        &format!(
                            "{name}, paused {paused}, {o:?} at ruling_deadline + {}",
                            t - ruling
                        ),
                        &before,
                    );
                }
            }
            // The market is not stuck: anyone settles it at the proposal now (§8.14, v0.13).
            let (mk, du) = (s.mk, s.d.usdc);
            s.env.void_stale_ok(&mk, du);
        }
    }
}

// ---- check 1: admin only ----

#[test]
fn non_admin_fails_unauthorized() {
    let mut s = disputed_yes();
    let attacker = s.env.funded_keypair();
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let mut a = s.accounts();
        a.admin = attacker.pubkey();
        let before = s.env.pool_snap(&s.mk);
        let res = s.send(&a, o, &[&attacker]);
        s.rejected(
            res,
            Some("Unauthorized"),
            &format!("attacker rules {o:?}"),
            &before,
        );
    }
    // The disputer itself cannot rule either.
    let mut a = s.accounts();
    a.admin = s.d.key();
    let kp = s.d.kp.insecure_clone();
    let before = s.env.pool_snap(&s.mk);
    let res = s.send(&a, Outcome::Void, &[&kp]);
    s.rejected(res, Some("Unauthorized"), "disputer rules", &before);
    // Admin key not signing.
    let mut a = s.accounts();
    a.admin_signs = false;
    let payer = s.env.funded_keypair();
    let res = s.send(&a, Outcome::Void, &[&payer]);
    s.rejected(res, None, "admin not a signer", &before);
    // A forged Config naming the attacker as admin.
    let forged = s
        .env
        .forge_config_copy(|c| c.admin = attacker.pubkey().to_bytes());
    let mut a = s.accounts();
    a.admin = attacker.pubkey();
    a.config = forged;
    let res = s.send(&a, Outcome::Void, &[&attacker]);
    s.rejected(res, None, "forged config", &before);
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Yes, d);
}

// ---- check 2: only Disputed ("admin tries to resolve without a dispute") ----

#[test]
fn admin_cannot_resolve_an_undisputed_proposal() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let anyone = env.new_wallet(&mk, 0);
    // Without a dispute there is no bond escrow (and no disputer), so an account-level failure
    // may come first (§7.1); the only custom error allowed is InvalidState (NO before window_end
    // also breaks OutcomeNotAllowed). It must never succeed.
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let before = env.pool_snap(&mk);
        let r = env.try_admin_resolve(&mk, o, anyone.usdc);
        assert_fails_with_one_of(
            &r,
            &["InvalidState", "OutcomeNotAllowed"],
            &ctx(&format!("Proposed, rules {o:?}")),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    // Also after the dispute window, before finalize.
    let d = env.market(&mk).dispute_deadline;
    env.warp_to(d);
    let r = env.try_admin_resolve(&mk, Outcome::Void, anyone.usdc);
    assert_fails_with_one_of(&r, &["InvalidState"], &ctx("Proposed at the deadline"));
    env.finalize_ok(&mk);
    env.check_invariants();
}

#[test]
fn admin_cannot_resolve_trading_created_or_finalized() {
    let (mut env, mk, _) = Env::resolution_market();
    let anyone = env.new_wallet(&mk, 0);
    let created = env.create_market_default();
    let end = env.market(&mk).window_end;
    for t in [NOW, end, end + NO_DATA_TIMEOUT] {
        env.warp_to(t);
        for (name, m) in [("Trading", mk), ("Created", created)] {
            for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
                let before = env.pool_snap(&m);
                let r = env.try_admin_resolve(&m, o, anyone.usdc);
                // No escrow / disputer yet: account error allowed (§7.1), else InvalidState.
                assert_fails_with_one_of(
                    &r,
                    &["InvalidState", "OutcomeNotAllowed"],
                    &ctx(&format!("{name} at {t}, {o:?}")),
                );
                assert_eq!(env.pool_snap(&m), before);
            }
        }
    }
    // Finalized by admin_resolve: a second ruling fails.
    let mut s = disputed_yes();
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Void, d);
    let before = s.env.pool_snap(&mk);
    let r = s.env.try_admin_resolve(&mk, Outcome::Yes, d);
    assert_err(&r, "InvalidState", &ctx("second ruling"));
    assert_eq!(s.env.pool_snap(&mk), before);
    assert_eq!(s.env.balance(&d), 70 * USDC, "bond paid out exactly once");
}

// ---- check 3: NO only once now >= window_end ----

#[test]
fn no_before_window_end_fails_outcome_not_allowed() {
    let mut s = disputed_yes();
    let end = s.env.market(&s.mk).window_end;
    for t in [NOW, end - 1] {
        s.env.warp_to(t);
        let a = s.accounts();
        let admin = s.env.admin.insecure_clone();
        let before = s.env.pool_snap(&s.mk);
        let res = s.send(&a, Outcome::No, &[&admin]);
        s.rejected(
            res,
            Some("OutcomeNotAllowed"),
            &format!("NO at window_end - {}", end - t),
            &before,
        );
    }
    s.env.warp_to(end);
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::No, d);
}

#[test]
fn yes_and_void_allowed_before_window_end() {
    for o in [Outcome::Yes, Outcome::Void] {
        let mut s = disputed_yes();
        assert!(s.env.now() < s.env.market(&s.mk).window_end);
        let (mk, d) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, d);
    }
}

// ---- accounts ----

#[test]
fn disputer_usdc_owned_by_someone_else_fails() {
    let mut s = disputed_yes();
    let admin_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, s.env.admin.pubkey(), 0);
    let attacker = s.env.new_wallet(&s.mk, 0);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_mint = s.env.create_token_account(other_mint, s.d.key(), 0);
    for (name, acc, o) in [
        ("admin's USDC, overturn", admin_usdc, Outcome::Void),
        ("admin's USDC, uphold", admin_usdc, Outcome::Yes),
        ("attacker's USDC, overturn", attacker.usdc, Outcome::Void),
        (
            "disputer's account of another mint",
            wrong_mint,
            Outcome::Void,
        ),
        (
            "fee vault as disputer_usdc",
            fee_vault_pda().0,
            Outcome::Void,
        ),
    ] {
        let mut a = s.accounts();
        a.disputer_usdc = acc;
        let admin = s.env.admin.insecure_clone();
        let before = s.env.pool_snap(&s.mk);
        let res = s.send(&a, o, &[&admin]);
        s.rejected(res, None, name, &before);
        assert_eq!(s.env.balance(&admin_usdc), 0);
        assert_eq!(s.env.balance(&attacker.usdc), 0);
    }
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Void, d);
}

#[test]
fn admin_resolve_other_account_checks() {
    let mut s = disputed_yes();
    // A second disputed market to borrow accounts from.
    let other = {
        let mk2 = s.env.create_market_default();
        s.env.seed_market(&mk2, 10 * USDC);
        s.env.propose_yes_now(&mk2);
        let d2 = s.env.new_wallet(&mk2, 70 * USDC);
        s.env.dispute_ok(&d2, &mk2);
        mk2
    };
    let fake_fee_vault = s
        .env
        .create_token_account(s.env.usdc_mint, config_pda().0, 0);
    let attacker_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, Keypair::new().pubkey(), 0);
    let mk = s.mk;
    type Edit = Box<dyn Fn(&mut AdminResolveAccounts)>;
    let cases: Vec<(&str, Outcome, Edit)> = vec![
        (
            "bond_escrow of another market",
            Outcome::Yes,
            Box::new(move |a| a.bond_escrow = other.bond_escrow),
        ),
        (
            "bond_escrow = vault",
            Outcome::Void,
            Box::new(move |a| a.bond_escrow = mk.vault),
        ),
        (
            "fee_vault = fake account owned by config",
            Outcome::Yes,
            Box::new(move |a| a.fee_vault = fake_fee_vault),
        ),
        (
            "fee_vault = attacker USDC",
            Outcome::Yes,
            Box::new(move |a| a.fee_vault = attacker_usdc),
        ),
        (
            "market = other disputed market",
            Outcome::Yes,
            Box::new(move |a| a.market = other.market),
        ),
        (
            "token program Token-2022",
            Outcome::Yes,
            Box::new(|a| a.token_program = TOKEN_2022_PROGRAM_ID),
        ),
        (
            "token program = system",
            Outcome::Void,
            Box::new(|a| a.token_program = SYSTEM_PROGRAM_ID),
        ),
    ];
    for (name, o, edit) in cases {
        let mut a = s.accounts();
        edit(&mut a);
        let admin = s.env.admin.insecure_clone();
        let before = s.env.pool_snap(&s.mk);
        let before_other = s.env.pool_snap(&other);
        let res = s.send(&a, o, &[&admin]);
        s.rejected(res, None, name, &before);
        assert_eq!(
            s.env.pool_snap(&other),
            before_other,
            "{name}: other market unchanged"
        );
        assert_eq!(s.env.balance(&fake_fee_vault), 0);
        assert_eq!(s.env.balance(&attacker_usdc), 0);
    }
    let d = s.d.usdc;
    s.env.admin_resolve_ok(&mk, Outcome::Yes, d);
}

#[test]
fn invalid_outcome_byte_fails_to_deserialise() {
    let mut s = disputed_yes();
    for b in [3u8, 255] {
        let a = s.accounts();
        let admin = s.env.admin.insecure_clone();
        let before = s.env.pool_snap(&s.mk);
        let res = s.env.send(&[admin_resolve_ix_raw(&a, b)], &[&admin]);
        s.rejected(res, None, &format!("outcome byte {b}"), &before);
    }
}

#[test]
fn disputer_closed_usdc_account_can_be_recreated_by_anyone() {
    // §7.4: "If the disputer closed their USDC account, anyone can create one for them first."
    // Review T3: really empty and close the disputer's USDC account, then a third party creates a
    // new one owned by the disputer with real system + SPL Token instructions.
    let mut s = disputed_yes();
    let mk = s.mk;
    let kp = s.d.kp.insecure_clone();
    let sink = s
        .env
        .create_token_account(s.env.usdc_mint, Keypair::new().pubkey(), 0);
    let left = s.env.balance(&s.d.usdc);
    s.env.spl_transfer(s.d.usdc, sink, &kp, left);
    let close = spl_close_account_ix(s.d.usdc, s.d.key(), s.d.key());
    assert_ok(
        &s.env.send(&[close], &[&kp]),
        "disputer closes its USDC account",
    );
    assert!(!s.env.exists(&s.d.usdc), "old account closed");
    // The closed account cannot receive the bond.
    let a = s.accounts();
    let admin = s.env.admin.insecure_clone();
    let before = s.env.pool_snap(&mk);
    let res = s.send(&a, Outcome::Void, &[&admin]);
    s.rejected(res, None, "closed disputer_usdc", &before);
    // A third party creates a fresh USDC account owned by the disputer.
    let helper = s.env.funded_keypair();
    let fresh = Keypair::new();
    let rent = token_account_rent(&s.env);
    let ixs = [
        system_create_account_ix(helper.pubkey(), fresh.pubkey(), rent, 165, TOKEN_PROGRAM_ID),
        spl_initialize_account3_ix(fresh.pubkey(), s.env.usdc_mint, s.d.key()),
    ];
    assert_ok(
        &s.env.send(&ixs, &[&helper, &fresh]),
        "third party creates the account",
    );
    let t = s.env.token_info(&fresh.pubkey());
    assert_eq!((t.mint, t.owner, t.amount), (s.env.usdc_mint, s.d.key(), 0));
    // VOID overturns the YES proposal (allowed before window_end), so the bond goes to it.
    s.env.admin_resolve_ok(&mk, Outcome::Void, fresh.pubkey());
    assert_eq!(s.env.balance(&fresh.pubkey()), DISPUTE_BOND);
}

#[test]
fn donation_into_the_bond_escrow_stays_and_exactly_the_bond_moves() {
    // Review T2, §8.13: while Disputed the escrow holds the bond (>= with donations); the ruling
    // moves exactly dispute_bond, the donation stays.
    for (o, upheld) in [(Outcome::Yes, true), (Outcome::Void, false)] {
        let mut s = disputed_yes();
        s.env.outside_actions = true;
        let donor = s.env.new_wallet(&s.mk, 3 * USDC);
        let dk = donor.kp.insecure_clone();
        s.env
            .spl_transfer(donor.usdc, s.mk.bond_escrow, &dk, 3 * USDC);
        assert_eq!(s.env.balance(&s.mk.bond_escrow), DISPUTE_BOND + 3 * USDC);
        s.env.check_solvency_relaxed();
        let fv = s.env.fee_vault_balance();
        let du = s.env.balance(&s.d.usdc);
        let (mk, d) = (s.mk, s.d.usdc);
        assert_ok(
            &s.env.try_admin_resolve(&mk, o, d),
            &ctx("ruling with a donated escrow"),
        );
        assert_eq!(
            s.env.balance(&mk.bond_escrow),
            3 * USDC,
            "{o:?}: the donation stays"
        );
        if upheld {
            assert_eq!(s.env.fee_vault_balance(), fv + DISPUTE_BOND);
            assert_eq!(s.env.balance(&d), du);
        } else {
            assert_eq!(s.env.fee_vault_balance(), fv);
            assert_eq!(s.env.balance(&d), du + DISPUTE_BOND);
        }
        assert_eq!(s.env.market(&mk).status, MarketStatus::Finalized);
        s.env.check_solvency_relaxed();
    }
}
