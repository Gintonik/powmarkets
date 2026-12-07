//! SPEC v0.6 §4, §5.3, §5.4, §7.5 `void_stale_dispute()`, the ruling timeout of a disputed market,
//! and §8 invariants 1, 4, 6, 12, 13 and 14 around it.
//!
//! Written from the spec only. `void_stale_dispute` (anyone, status `Disputed`,
//! `now > disputed_at + RULING_TIMEOUT`): the bond goes back to `Market.disputer` in full, the
//! market becomes `Finalized` with outcome VOID, nothing else moves. `admin_resolve` works up to
//! and including `disputed_at + RULING_TIMEOUT` and fails with `RulingTimeoutPassed` after it.

use crate::common::*;
use borsh::BorshDeserialize;
use litesvm::types::TransactionResult;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("void_stale_dispute: {s}")
}

struct S {
    env: Env,
    mk: MarketKeys,
    /// The disputer.
    d: Wallet,
}

/// Seeded market, early-YES proposal at NOW, disputed by `d` (20 USDC) at NOW.
fn disputed_yes() -> S {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    S { env, mk, d }
}

/// Seeded market, NO proposal at window_end, disputed at window_end.
fn disputed_no() -> S {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_no_at_end(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    S { env, mk, d }
}

impl S {
    fn ruling(&self) -> i64 {
        self.env.ruling_deadline(&self.mk)
    }

    fn accounts(&self, caller: Address) -> VoidStaleAccounts {
        VoidStaleAccounts::new(caller, &self.mk, self.d.usdc)
    }

    fn send(&mut self, a: &VoidStaleAccounts, signers: &[&Keypair]) -> TransactionResult {
        self.env.send(&[void_stale_dispute_ix(a)], signers)
    }

    /// A rejected call changes nothing: Market, vault, pools, supplies, fee vault, Config, the
    /// disputer's USDC, and the bond is still escrowed.
    #[track_caller]
    fn rejected(
        &mut self,
        res: TransactionResult,
        err: Option<&str>,
        name: &str,
        before: &PoolSnap,
        du_before: u64,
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
        assert_eq!(
            self.env.balance(&self.d.usdc),
            du_before,
            "{name}: disputer balance unchanged"
        );
        assert_eq!(self.env.market(&self.mk).status, MarketStatus::Disputed);
        self.env.check_invariants();
    }
}

// ---- builder layout (spec account order, no arguments) ----

#[test]
fn void_stale_dispute_ix_layout_follows_the_spec() {
    let mk = MarketKeys::derive(7);
    let caller = Keypair::new().pubkey();
    let du = Keypair::new().pubkey();
    let ix = void_stale_dispute_ix(&VoidStaleAccounts::new(caller, &mk, du));
    assert_eq!(ix.program_id, PROGRAM_ID);
    assert_eq!(
        ix.data,
        ix_discriminator("void_stale_dispute").to_vec(),
        "no arguments"
    );
    let keys: Vec<Address> = ix.accounts.iter().map(|m| m.pubkey).collect();
    assert_eq!(
        keys,
        vec![
            caller,
            config_pda().0,
            mk.market,
            bond_escrow_pda(&mk.market).0,
            du,
            TOKEN_PROGRAM_ID
        ]
    );
    assert!(ix.accounts[0].is_signer);
    assert!(!ix.accounts[5].is_writable);
    assert_eq!(RULING_TIMEOUT, 7 * DAY);
}

// ---- check 2: clock boundary ----

#[test]
fn at_and_before_the_ruling_deadline_fails_ruling_timeout_not_reached() {
    for (name, setup) in [
        ("disputed early YES", disputed_yes as fn() -> S),
        ("disputed NO", disputed_no),
    ] {
        let mut s = setup();
        let ruling = s.ruling();
        let disputed_at = s.env.market(&s.mk).disputed_at;
        let dd = s.env.market(&s.mk).dispute_deadline;
        for t in [disputed_at, dd, ruling - DAY, ruling - 1, ruling] {
            s.env.warp_to(t);
            let caller = s.env.funded_keypair();
            let a = s.accounts(caller.pubkey());
            let before = s.env.pool_snap(&s.mk);
            let du = s.env.balance(&s.d.usdc);
            let res = s.send(&a, &[&caller]);
            s.rejected(
                res,
                Some("RulingTimeoutNotReached"),
                &format!("{name} at ruling_deadline - {}", ruling - t),
                &before,
                du,
            );
        }
        // One second later it works.
        s.env.warp_to(ruling + 1);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.void_stale_ok(&mk, du);
    }
}

#[test]
fn one_second_after_the_ruling_deadline_voids_and_finalizes() {
    for (name, setup) in [
        ("disputed early YES", disputed_yes as fn() -> S),
        ("disputed NO", disputed_no),
    ] {
        let mut s = setup();
        let before = s.env.market(&s.mk);
        let ruling = s.ruling();
        s.env.warp_to(ruling + 1);
        let du0 = s.env.balance(&s.d.usdc);
        let fv0 = s.env.fee_vault_balance();
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.void_stale_ok(&mk, du);
        let m = s.env.market(&mk);
        assert_eq!(m.status, MarketStatus::Finalized, "{name}");
        assert_eq!(m.outcome, Some(Outcome::Void), "{name}");
        // Report fields, disputer, disputed_at stay as they are (history).
        assert_eq!(m.report_outcome, before.report_outcome, "{name}");
        assert_eq!(m.report_value_mm, before.report_value_mm, "{name}");
        assert_eq!(
            m.report_observed_until, before.report_observed_until,
            "{name}"
        );
        assert_eq!(m.report_raw_data_hash, before.report_raw_data_hash);
        assert_eq!(m.last_report_nonce, before.last_report_nonce);
        assert_eq!(m.disputer, before.disputer, "{name}: disputer kept");
        assert_eq!(
            m.disputed_at, before.disputed_at,
            "{name}: disputed_at kept"
        );
        assert_eq!(
            (m.y, m.n, m.total_shares),
            (before.y, before.n, before.total_shares)
        );
        // Bond back in full, never to the treasury (§8.12, §8.13).
        assert_eq!(s.env.balance(&du), du0 + DISPUTE_BOND, "{name}");
        assert_eq!(
            s.env.balance(&s.d.usdc),
            20 * USDC,
            "{name}: disputer whole again"
        );
        assert_eq!(s.env.balance(&mk.bond_escrow), 0, "{name}: escrow empty");
        assert!(s.env.exists(&mk.bond_escrow), "{name}: escrow not closed");
        assert_eq!(s.env.fee_vault_balance(), fv0, "{name}: treasury untouched");
        s.env.check_invariants();
    }
}

#[test]
fn long_after_the_ruling_deadline_still_works() {
    let mut s = disputed_yes();
    let ruling = s.ruling();
    s.env.warp_to(ruling + 365 * DAY);
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
}

// ---- interplay with admin_resolve (§4: exactly one way out at every moment, §8.14) ----

#[test]
fn admin_resolve_after_void_stale_dispute_fails_invalid_state() {
    let mut s = disputed_yes();
    let ruling = s.ruling();
    s.env.warp_to(ruling + 1);
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
    let paid = s.env.balance(&du);
    for t in [ruling + 1, ruling + 30 * DAY] {
        s.env.warp_to(t);
        for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
            let before = s.env.pool_snap(&mk);
            let r = s.env.try_admin_resolve(&mk, o, du);
            // §7.5: "After it, admin_resolve fails with InvalidState (status is no longer
            // Disputed)" (§7.4 check 2 comes before check 3).
            assert_err(
                &r,
                "InvalidState",
                &ctx(&format!(
                    "admin_resolve({o:?}) after the void at +{}",
                    t - ruling
                )),
            );
            assert_eq!(s.env.pool_snap(&mk), before);
        }
    }
    assert_eq!(s.env.balance(&du), paid, "bond paid out exactly once");
    assert_eq!(
        s.env.market(&mk).outcome,
        Some(Outcome::Void),
        "outcome never changes"
    );
    s.env.check_invariants();
}

#[test]
fn void_stale_dispute_twice_fails_invalid_state() {
    let mut s = disputed_no();
    let ruling = s.ruling();
    s.env.warp_to(ruling + 1);
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
    let paid = s.env.balance(&du);
    for t in [ruling + 1, ruling + 2, ruling + 30 * DAY] {
        s.env.warp_to(t);
        let caller = s.env.funded_keypair();
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_void_stale(&mk, &caller, du);
        assert_err(
            &r,
            "InvalidState",
            &ctx(&format!("second call at +{}", t - ruling)),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
    }
    assert_eq!(s.env.balance(&du), paid, "bond paid out exactly once");
    s.env.check_invariants();
}

#[test]
fn admin_resolve_one_second_after_the_ruling_deadline_fails_then_anyone_voids() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let mut s = disputed_yes();
        let ruling = s.ruling();
        s.env.warp_to(ruling + 1);
        let before = s.env.pool_snap(&s.mk);
        let (mk, du) = (s.mk, s.d.usdc);
        let r = s.env.try_admin_resolve(&mk, o, du);
        assert_err(
            &r,
            "RulingTimeoutPassed",
            &ctx(&format!("admin_resolve({o:?}) at +1")),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
        s.env.check_invariants();
        s.env.void_stale_ok(&mk, du);
    }
}

#[test]
fn admin_resolve_exactly_at_the_ruling_deadline_works_and_blocks_void_stale_dispute() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let mut s = disputed_yes();
        let ruling = s.ruling();
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.warp_to(ruling);
        s.env.admin_resolve_ok(&mk, o, du);
        assert_eq!(s.env.market(&mk).outcome, Some(o));
        let paid = s.env.balance(&du);
        let fv = s.env.fee_vault_balance();
        // Still at the deadline: InvalidState and RulingTimeoutNotReached both apply (§7.1).
        let caller = s.env.funded_keypair();
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_void_stale(&mk, &caller, du);
        assert_err_any(
            &r,
            &["InvalidState", "RulingTimeoutNotReached"],
            &ctx(&format!("after admin_resolve({o:?}), at the deadline")),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        // Past the deadline only the status rule is broken.
        s.env.warp_to(ruling + 1);
        let r = s.env.try_void_stale(&mk, &caller, du);
        assert_err(
            &r,
            "InvalidState",
            &ctx(&format!("after admin_resolve({o:?}), at +1")),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        assert_eq!(s.env.balance(&du), paid);
        assert_eq!(s.env.fee_vault_balance(), fv);
        assert_eq!(s.env.market(&mk).outcome, Some(o), "outcome never changes");
        s.env.check_invariants();
    }
}

// ---- pause (§4: not blocked) ----

#[test]
fn works_while_paused() {
    let mut s = disputed_yes();
    s.env.set_paused(true);
    let ruling = s.ruling();
    s.env.warp_to(ruling + 1);
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
    assert!(s.env.config().paused, "still paused");
    // A disputed NO, paused before the dispute; afterwards LPs exit and holders redeem, still paused.
    let (mut env, mk, admin) = Env::resolution_market();
    let t = env.new_wallet(&mk, 20 * USDC);
    env.do_buy(&t, &mk, Side::No, 5 * USDC, 0);
    env.set_paused(true);
    env.propose_no_at_end(&mk);
    let d = env.new_wallet(&mk, 10 * USDC);
    env.dispute_ok(&d, &mk);
    let ruling = env.ruling_deadline(&mk);
    env.warp_to(ruling + 1);
    env.void_stale_ok(&mk, d.usdc);
    let lp = env.balance(&admin.lp);
    assert!(lp > 0);
    env.do_remove(&admin, &mk, lp, 0, 0);
    env.redeem_all(&admin, &mk);
    env.redeem_all(&t, &mk);
    assert!(env.config().paused);
    env.check_invariants();
}

// ---- check 1: only Disputed ----

#[test]
fn not_callable_on_created_trading_or_proposed() {
    let (mut env, trading, _) = Env::resolution_market();
    let created = env.create_market_default();
    let proposed = {
        let mk = env.create_market_default();
        env.seed_market(&mk, 10 * USDC);
        env.propose_yes_now(&mk);
        mk
    };
    let anyone = env.new_wallet(&trading, 0);
    let end = env.market(&trading).window_end;
    // Undisputed: Market.disputer is unset and the bond escrow does not exist, so an account-level
    // failure may come first (§7.1); the only custom error allowed is InvalidState.
    for t in [
        NOW,
        NOW + RULING_TIMEOUT + 1,
        end,
        end + NO_DATA_TIMEOUT - 1,
    ] {
        env.warp_to(t);
        for (name, mk) in [
            ("Created", created),
            ("Trading", trading),
            ("Proposed", proposed),
        ] {
            let caller = env.funded_keypair();
            let before = env.pool_snap(&mk);
            for du in [
                anyone.usdc,
                env.create_token_account(env.usdc_mint, Address::default(), 0),
            ] {
                let r = env.try_void_stale(&mk, &caller, du);
                assert_fails_with_one_of(&r, &["InvalidState"], &ctx(&format!("{name} at {t}")));
                assert_eq!(env.pool_snap(&mk), before, "{name}: unchanged");
                assert!(!env.exists(&mk.bond_escrow), "{name}: no escrow created");
            }
        }
        env.check_invariants();
    }
}

#[test]
fn not_callable_on_markets_finalized_by_finalize_or_void_market() {
    // Finalized by finalize (undisputed YES).
    let (mut env, fin, _) = Env::resolution_market();
    env.propose_yes_now(&fin);
    env.finalize_at_deadline(&fin);
    // Finalized by void_market (no data).
    let voided = env.create_market_default();
    let end = env.market(&voided).window_end;
    env.warp_to(end + NO_DATA_TIMEOUT);
    env.void_ok(&voided);
    let anyone = env.new_wallet(&fin, 0);
    for t in [
        end + NO_DATA_TIMEOUT,
        NOW + RULING_TIMEOUT + 1,
        end + 60 * DAY,
    ] {
        env.warp_to(t.max(env.now()));
        for (name, mk) in [
            ("Finalized by finalize", fin),
            ("Finalized by void_market", voided),
        ] {
            let caller = env.funded_keypair();
            let before = env.pool_snap(&mk);
            let r = env.try_void_stale(&mk, &caller, anyone.usdc);
            assert_fails_with_one_of(&r, &["InvalidState"], &ctx(name));
            assert_eq!(env.pool_snap(&mk), before, "{name}: unchanged");
        }
    }
    assert_eq!(env.market(&fin).outcome, Some(Outcome::Yes));
    assert_eq!(env.market(&voided).outcome, Some(Outcome::Void));
    env.check_invariants();
}

#[test]
fn not_callable_on_a_market_finalized_by_admin_resolve() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let mut s = disputed_no();
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, du);
        let paid = s.env.balance(&du);
        let fv = s.env.fee_vault_balance();
        let ruling = s.ruling();
        // Before the ruling deadline two rules are broken (either error, §7.1).
        let caller = s.env.funded_keypair();
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_void_stale(&mk, &caller, du);
        assert_err_any(
            &r,
            &["InvalidState", "RulingTimeoutNotReached"],
            &ctx(&format!(
                "admin_resolve({o:?}) then void_stale_dispute early"
            )),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        // After it only InvalidState.
        for t in [ruling + 1, ruling + 30 * DAY] {
            s.env.warp_to(t);
            let r = s.env.try_void_stale(&mk, &caller, du);
            assert_err(
                &r,
                "InvalidState",
                &ctx(&format!(
                    "admin_resolve({o:?}) then void_stale_dispute at +{}",
                    t - ruling
                )),
            );
            assert_eq!(s.env.pool_snap(&mk), before);
        }
        assert_eq!(s.env.balance(&du), paid, "bond paid out exactly once");
        assert_eq!(s.env.fee_vault_balance(), fv);
        assert_eq!(s.env.market(&mk).outcome, Some(o), "outcome never changes");
        s.env.check_invariants();
    }
}

// ---- anyone may call ----

#[test]
fn any_signer_can_call() {
    for who in ["stranger", "admin", "disputer", "trader", "attacker"] {
        let mut s = disputed_yes();
        let trader = s.env.new_wallet(&s.mk, 10 * USDC);
        s.env.warp_to(s.ruling() + 1);
        let caller = match who {
            "stranger" => s.env.funded_keypair(),
            "admin" => s.env.admin.insecure_clone(),
            "disputer" => s.d.kp.insecure_clone(),
            "trader" => trader.kp.insecure_clone(),
            _ => Keypair::new(),
        };
        if who == "attacker" {
            // A brand-new wallet that only has SOL for fees.
            let funder = s.env.funded_keypair();
            let ix = system_transfer_ix(funder.pubkey(), caller.pubkey(), 1_000_000_000);
            assert_ok(&s.env.send(&[ix], &[&funder]), "fund attacker");
        }
        let caller_usdc_before = if who == "trader" {
            Some(s.env.balance(&trader.usdc))
        } else {
            None
        };
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.void_stale_ok_by(&mk, &caller, du);
        if let Some(b) = caller_usdc_before {
            assert_eq!(
                s.env.balance(&trader.usdc),
                b,
                "{who}: the caller gets nothing"
            );
        }
    }
}

#[test]
fn caller_must_sign() {
    let mut s = disputed_yes();
    s.env.warp_to(s.ruling() + 1);
    let caller = Keypair::new().pubkey();
    let mut a = s.accounts(caller);
    a.caller_signs = false;
    let payer = s.env.funded_keypair();
    let before = s.env.pool_snap(&s.mk);
    let du = s.env.balance(&s.d.usdc);
    let res = s.send(&a, &[&payer]);
    s.rejected(res, None, "caller not a signer", &before, du);
    let (mk, d) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, d);
}

// ---- bond destination ----

#[test]
fn bond_goes_to_the_disputer_in_full() {
    let mut s = disputed_yes();
    s.env.warp_to(s.ruling() + 1);
    let du0 = s.env.balance(&s.d.usdc);
    let fv0 = s.env.fee_vault_balance();
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
    assert_eq!(s.env.balance(&du), du0 + DISPUTE_BOND);
    assert_eq!(s.env.balance(&mk.bond_escrow), 0);
    assert_eq!(
        s.env.fee_vault_balance(),
        fv0,
        "§8.12: never touches the treasury"
    );
}

#[test]
fn bond_returned_to_any_usdc_account_of_the_disputer() {
    let mut s = disputed_yes();
    let second = s.env.create_token_account(s.env.usdc_mint, s.d.key(), 0);
    s.env.warp_to(s.ruling() + 1);
    let main = s.env.balance(&s.d.usdc);
    let mk = s.mk;
    s.env.void_stale_ok(&mk, second);
    assert_eq!(s.env.balance(&second), DISPUTE_BOND);
    assert_eq!(s.env.balance(&s.d.usdc), main);
}

#[test]
fn wrong_disputer_usdc_fails() {
    let mut s = disputed_yes();
    s.env.warp_to(s.ruling() + 1);
    let caller = s.env.funded_keypair();
    let caller_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, caller.pubkey(), 0);
    let admin_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, s.env.admin.pubkey(), 0);
    let attacker = s.env.new_wallet(&s.mk, 0);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_mint = s.env.create_token_account(other_mint, s.d.key(), 0);
    let fake_mint = s.env.create_token_account(s.mk.yes_mint, s.d.key(), 0);
    let watched = [
        caller_usdc,
        admin_usdc,
        attacker.usdc,
        wrong_mint,
        fake_mint,
    ];
    for (name, acc) in [
        ("the caller's own USDC", caller_usdc),
        ("admin's USDC", admin_usdc),
        ("attacker's USDC", attacker.usdc),
        ("disputer's account of another mint", wrong_mint),
        ("disputer's YES account", fake_mint),
        ("fee vault", fee_vault_pda().0),
        ("market vault", s.mk.vault),
        ("bond escrow itself", s.mk.bond_escrow),
    ] {
        let mut a = s.accounts(caller.pubkey());
        a.disputer_usdc = acc;
        let before = s.env.pool_snap(&s.mk);
        let du = s.env.balance(&s.d.usdc);
        let res = s.send(&a, &[&caller]);
        s.rejected(res, None, name, &before, du);
        for x in watched {
            assert_eq!(s.env.balance(&x), 0, "{name}: nothing paid to {x}");
        }
    }
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok_by(&mk, &caller, du);
}

#[test]
fn other_account_checks() {
    let mut s = disputed_yes();
    // A second disputed market (different disputer) to borrow accounts from, also past its deadline.
    let (other, other_d) = {
        let mk2 = s.env.create_market_default();
        s.env.seed_market(&mk2, 10 * USDC);
        s.env.propose_yes_now(&mk2);
        let d2 = s.env.new_wallet(&mk2, 20 * USDC);
        s.env.dispute_ok(&d2, &mk2);
        (mk2, d2)
    };
    s.env
        .warp_to(s.ruling().max(s.env.ruling_deadline(&other)) + 1);
    let forged = s.env.forge_config_copy(|_| {});
    let fake_escrow = s
        .env
        .create_token_account(s.env.usdc_mint, s.mk.market, DISPUTE_BOND);
    let caller = s.env.funded_keypair();
    let mk = s.mk;
    let od = other_d.usdc;
    type Edit = Box<dyn Fn(&mut VoidStaleAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "bond_escrow of another market",
            Box::new(move |a| a.bond_escrow = other.bond_escrow),
        ),
        (
            "bond_escrow = a non-PDA USDC account owned by the market",
            Box::new(move |a| a.bond_escrow = fake_escrow),
        ),
        (
            "bond_escrow = vault",
            Box::new(move |a| a.bond_escrow = mk.vault),
        ),
        (
            "market = other disputed market, our disputer's account",
            Box::new(move |a| a.market = other.market),
        ),
        (
            "our market, other market's disputer account",
            Box::new(move |a| a.disputer_usdc = od),
        ),
        ("config = forged copy", Box::new(move |a| a.config = forged)),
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
        let mut a = s.accounts(caller.pubkey());
        edit(&mut a);
        let before = s.env.pool_snap(&s.mk);
        let before_other = s.env.pool_snap(&other);
        let other_esc = s.env.balance(&other.bond_escrow);
        let du = s.env.balance(&s.d.usdc);
        let odu = s.env.balance(&other_d.usdc);
        let res = s.send(&a, &[&caller]);
        s.rejected(res, None, name, &before, du);
        assert_eq!(
            s.env.pool_snap(&other),
            before_other,
            "{name}: other market unchanged"
        );
        assert_eq!(s.env.balance(&other.bond_escrow), other_esc);
        assert_eq!(s.env.balance(&other_d.usdc), odu);
        assert_eq!(s.env.balance(&fake_escrow), DISPUTE_BOND);
    }
    let du = s.d.usdc;
    s.env.void_stale_ok_by(&mk, &caller, du);
    // The other market is still disputed and voids on its own.
    assert_eq!(s.env.market(&other).status, MarketStatus::Disputed);
    s.env.void_stale_ok(&other, od);
}

#[test]
fn disputer_closed_usdc_account_can_be_recreated_by_anyone() {
    // §7.5: "If the disputer closed their USDC account, anyone can create one for them first."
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
    s.env.warp_to(s.ruling() + 1);
    let caller = s.env.funded_keypair();
    let a = s.accounts(caller.pubkey());
    let before = s.env.pool_snap(&mk);
    let res = s.send(&a, &[&caller]);
    assert_fails(&res, &ctx("closed disputer_usdc"));
    assert_eq!(s.env.pool_snap(&mk), before);
    assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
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
    s.env.void_stale_ok_by(&mk, &caller, fresh.pubkey());
    assert_eq!(s.env.balance(&fresh.pubkey()), DISPUTE_BOND);
}

#[test]
fn donation_into_the_bond_escrow_stays_and_exactly_the_bond_moves() {
    // §8.13 / §7.5: the escrow keeps only donations afterwards.
    let mut s = disputed_yes();
    s.env.outside_actions = true;
    let donor = s.env.new_wallet(&s.mk, 3 * USDC);
    let dk = donor.kp.insecure_clone();
    s.env
        .spl_transfer(donor.usdc, s.mk.bond_escrow, &dk, 3 * USDC);
    s.env.check_solvency_relaxed();
    s.env.warp_to(s.ruling() + 1);
    let fv = s.env.fee_vault_balance();
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.void_stale_ok(&mk, du);
    assert_eq!(
        s.env.balance(&mk.bond_escrow),
        3 * USDC,
        "the donation stays"
    );
    assert_eq!(s.env.balance(&du), 20 * USDC);
    assert_eq!(s.env.fee_vault_balance(), fv);
    s.env.check_solvency_relaxed();
}

// ---- solvency and VOID payouts (§8.1, §8.4) ----

#[test]
fn solvent_afterwards_and_redeem_pays_half_per_token_and_drains_correctly() {
    let (mut env, mk, admin) = Env::resolution_market();
    let a = env.new_wallet(&mk, 50 * USDC);
    let b = env.new_wallet(&mk, 50 * USDC);
    let c = env.new_wallet(&mk, 50 * USDC);
    env.do_buy(&a, &mk, Side::Yes, 7 * USDC + 3, 0);
    env.do_buy(&b, &mk, Side::No, 11 * USDC + 1, 0);
    env.do_mint_set(&c, &mk, 5 * USDC + 1);
    env.do_buy(&c, &mk, Side::Yes, 1_234_567, 0);
    // An odd YES-only and an odd NO-only balance, plus a mixed one (floor per side, §2).
    let lp_user = env.new_wallet(&mk, 30 * USDC);
    env.do_add(&lp_user, &mk, 9 * USDC + 7, 0, u64::MAX, u64::MAX);
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 10 * USDC);
    env.dispute_ok(&d, &mk);
    let vault_before = env.balance(&mk.vault);
    let yes_before = env.supply(&mk.yes_mint);
    let no_before = env.supply(&mk.no_mint);
    let ruling = env.ruling_deadline(&mk);
    env.warp_to(ruling + 1);
    env.void_stale_ok(&mk, d.usdc);
    // §8.1 (v0.6): vault == outstanding sets right after it; nothing moved.
    let vault = env.balance(&mk.vault);
    assert_eq!(vault, vault_before, "no vault USDC moves");
    assert_eq!(env.supply(&mk.yes_mint), yes_before, "no YES moves");
    assert_eq!(env.supply(&mk.no_mint), no_before, "no NO moves");
    assert_eq!(vault, env.supply(&mk.yes_mint));
    assert_eq!(vault, env.supply(&mk.no_mint));
    env.check_invariants();
    // LPs exit (allowed in every status but Created), then everyone redeems at VOID.
    for w in [&lp_user, &admin] {
        let lp = env.balance(&w.lp);
        if lp > 0 && env.quote_remove_now(&mk, lp).is_some() {
            env.do_remove(w, &mk, lp, 0, 0);
        }
    }
    let mut paid = 0u64;
    for w in [&a, &b, &c, &lp_user, &admin, &d] {
        let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
        if y == 0 && n == 0 {
            continue;
        }
        // Redeem in two parts with odd amounts where possible: each part pays floor/2 per side.
        let (y1, n1) = ((y / 3) | 1, (n / 3) | 1);
        let (y1, n1) = (y1.min(y), n1.min(n));
        if y1 > 0 || n1 > 0 {
            let p = env.redeem_ok(w, &mk, y1, n1);
            assert_eq!(p, y1 / 2 + n1 / 2, "VOID payout floor(yes/2) + floor(no/2)");
            paid += p;
        }
        let (y2, n2) = (env.balance(&w.yes), env.balance(&w.no));
        if y2 > 0 || n2 > 0 {
            let p = env.redeem_ok(w, &mk, y2, n2);
            assert_eq!(p, y2 / 2 + n2 / 2);
            paid += p;
        }
        env.check_invariants();
        assert_eq!(env.balance(&w.yes), 0);
        assert_eq!(env.balance(&w.no), 0);
    }
    // Drained correctly: the vault paid exactly the sum and still covers what remains (the locked
    // pool share), §8.4.
    let left = env.balance(&mk.vault);
    assert_eq!(left, vault - paid);
    let (ry, rn) = (env.supply(&mk.yes_mint), env.supply(&mk.no_mint));
    assert!(
        left >= (ry + rn) / 2,
        "vault {left} covers floor(({ry} + {rn}) / 2)"
    );
    assert!(paid <= vault);
    env.check_invariants();
}

// ---- check 2 arithmetic: MathError ----

#[test]
fn ruling_deadline_overflow_fails_math_error() {
    // `disputed_at + RULING_TIMEOUT` is a checked sum (§7.4 check 3, §7.5 check 2). A real
    // disputed_at comes from the clock; here it is rewritten in place to force the overflow.
    let mut s = disputed_yes();
    let mut acc = s.env.account(&s.mk.market);
    let mut m = MarketState::deserialize(&mut &acc.data[8..]).expect("decode Market");
    m.disputed_at = i64::MAX - RULING_TIMEOUT + 1;
    let enc = borsh::to_vec(&m).unwrap();
    acc.data[8..8 + enc.len()].copy_from_slice(&enc);
    s.env.svm.set_account(s.mk.market, acc).unwrap();
    s.env.forced.push(s.mk.market);
    let (mk, du) = (s.mk, s.d.usdc);
    let caller = s.env.funded_keypair();
    let before = s.env.pool_snap(&mk);
    let r = s.env.try_void_stale(&mk, &caller, du);
    assert_err(&r, "MathError", &ctx("disputed_at near i64::MAX"));
    assert_eq!(s.env.pool_snap(&mk), before);
    let r = s.env.try_admin_resolve(&mk, Outcome::Void, du);
    assert_err(&r, "MathError", "admin_resolve: disputed_at near i64::MAX");
    assert_eq!(s.env.pool_snap(&mk), before);
    assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
}

// ---- §8.14: a Disputed market can always be finalised by someone ----

#[test]
fn every_second_around_the_deadline_has_exactly_one_way_out() {
    // For each probe time t, a fresh disputed market: exactly one of admin_resolve(Void) and
    // void_stale_dispute succeeds, the one the spec names for t.
    for off in [-2i64, -1, 0, 1, 2] {
        let mut s = disputed_yes();
        let ruling = s.ruling();
        s.env.warp_to(ruling + off);
        let (mk, du) = (s.mk, s.d.usdc);
        let caller = s.env.funded_keypair();
        if off <= 0 {
            let r = s.env.try_void_stale(&mk, &caller, du);
            assert_err(&r, "RulingTimeoutNotReached", &ctx(&format!("at {off:+}")));
            s.env.admin_resolve_ok(&mk, Outcome::Void, du);
        } else {
            let r = s.env.try_admin_resolve(&mk, Outcome::Void, du);
            assert_err(
                &r,
                "RulingTimeoutPassed",
                &format!("admin_resolve at {off:+}"),
            );
            s.env.void_stale_ok_by(&mk, &caller, du);
        }
        assert_eq!(s.env.market(&mk).status, MarketStatus::Finalized);
        assert_eq!(
            s.env.balance(&du),
            20 * USDC,
            "bond back once (VOID overturns)"
        );
    }
}

// ---- review regression: the ruling deadline counts from disputed_at, not from proposed_at ----

/// Early-YES proposal at NOW (`proposed_at = NOW`), disputed one second before the dispute
/// deadline, so `disputed_at = proposed_at + dispute_window - 1` is as far from `proposed_at` as
/// it can be.
fn disputed_at_last_second() -> (S, i64, i64) {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let dd = env.market(&mk).dispute_deadline;
    env.warp_to(dd - 1);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    let m = env.market(&mk);
    assert_eq!(m.dispute_deadline, m.proposed_at + DISPUTE_WINDOW);
    assert_eq!(m.disputed_at, m.dispute_deadline - 1);
    assert_eq!(m.disputed_at - m.proposed_at, DISPUTE_WINDOW - 1);
    (S { env, mk, d }, m.proposed_at, m.disputed_at)
}

#[test]
fn ruling_deadline_counts_from_disputed_at_not_from_proposed_at() {
    // Each probe runs on its own fresh, identical setup.
    // (1) proposed_at + RULING_TIMEOUT + 1 (still before disputed_at + RULING_TIMEOUT):
    //     void_stale_dispute is not yet allowed ...
    {
        let (mut s, proposed_at, disputed_at) = disputed_at_last_second();
        let t = proposed_at + RULING_TIMEOUT + 1;
        assert!(t <= disputed_at + RULING_TIMEOUT);
        s.env.warp_to(t);
        let caller = s.env.funded_keypair();
        let a = s.accounts(caller.pubkey());
        let before = s.env.pool_snap(&s.mk);
        let du = s.env.balance(&s.d.usdc);
        let res = s.send(&a, &[&caller]);
        s.rejected(
            res,
            Some("RulingTimeoutNotReached"),
            "at proposed_at + RULING_TIMEOUT + 1",
            &before,
            du,
        );
    }
    //     ... and the admin can still rule every outcome (NO: window_end has passed).
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut s, proposed_at, _) = disputed_at_last_second();
        s.env.warp_to(proposed_at + RULING_TIMEOUT + 1);
        assert!(s.env.now() >= s.env.market(&s.mk).window_end);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, du);
        assert_eq!(s.env.market(&mk).outcome, Some(o));
    }
    // (2) exactly disputed_at + RULING_TIMEOUT: void_stale_dispute still fails ...
    {
        let (mut s, _, disputed_at) = disputed_at_last_second();
        s.env.warp_to(disputed_at + RULING_TIMEOUT);
        let caller = s.env.funded_keypair();
        let a = s.accounts(caller.pubkey());
        let before = s.env.pool_snap(&s.mk);
        let du = s.env.balance(&s.d.usdc);
        let res = s.send(&a, &[&caller]);
        s.rejected(
            res,
            Some("RulingTimeoutNotReached"),
            "at disputed_at + RULING_TIMEOUT",
            &before,
            du,
        );
    }
    //     ... and admin_resolve still works.
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut s, _, disputed_at) = disputed_at_last_second();
        s.env.warp_to(disputed_at + RULING_TIMEOUT);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, du);
    }
    // (3) disputed_at + RULING_TIMEOUT + 1: void_stale_dispute works ...
    {
        let (mut s, _, disputed_at) = disputed_at_last_second();
        s.env.warp_to(disputed_at + RULING_TIMEOUT + 1);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.void_stale_ok(&mk, du);
        assert_eq!(s.env.balance(&du), 20 * USDC, "bond back in full");
    }
    //     ... and admin_resolve is refused.
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut s, _, disputed_at) = disputed_at_last_second();
        s.env.warp_to(disputed_at + RULING_TIMEOUT + 1);
        let (mk, du) = (s.mk, s.d.usdc);
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_admin_resolve(&mk, o, du);
        assert_err(
            &r,
            "RulingTimeoutPassed",
            &ctx(&format!(
                "admin_resolve({o:?}) at disputed_at + RULING_TIMEOUT + 1"
            )),
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
        s.env.check_invariants();
    }
}

// ---- security regressions documenting current, approved behaviour (SPEC §5.5) ----

#[test]
fn security_regression_documents_current_owner_approved_behaviour_profitable_stale_dispute() {
    // SPEC §5.5 "Open risk: profitable stale disputes while the admin is absent". This is NOT a
    // bug fix: it pins today's accepted behaviour so any change to it is a deliberate spec change
    // (open decision D2). The admin never acts in this test.
    let (mut env, mk, _seeder) = Env::resolution_market();
    let honest = env.new_wallet(&mk, 50 * USDC);
    let attacker = env.new_wallet(&mk, 50 * USDC);
    env.do_buy(&honest, &mk, Side::Yes, 10 * USDC, 0);
    let start = env.balance(&attacker.usdc);
    // The attacker takes the side that will lose, before the proposal.
    env.do_buy(&attacker, &mk, Side::No, 20 * USDC, 0);
    let spent = start - env.balance(&attacker.usdc);
    assert_eq!(spent, 20 * USDC);
    let no = env.balance(&attacker.no);
    let yes = env.balance(&honest.yes);
    assert!(no > 0 && yes > 0);
    assert_eq!(env.balance(&attacker.yes), 0);
    assert_eq!(env.balance(&honest.no), 0);
    // A correct early YES (value_mm = threshold_mm, observed now).
    let report = env.propose_yes_now(&mk);
    assert!(report.value_mm >= env.market(&mk).threshold_mm);
    // The attacker disputes it.
    let before_dispute = env.balance(&attacker.usdc);
    env.dispute_ok(&attacker, &mk);
    assert_eq!(env.balance(&attacker.usdc), before_dispute - DISPUTE_BOND);
    // Admin absent: 7 days and 1 second pass, the attacker voids the market itself.
    let disputed_at = env.market(&mk).disputed_at;
    env.warp_to(disputed_at + RULING_TIMEOUT + 1);
    let fv = env.fee_vault_balance();
    let attacker_signer = attacker.kp.insecure_clone();
    env.void_stale_ok_by(&mk, &attacker_signer, attacker.usdc);
    assert_eq!(env.market(&mk).outcome, Some(Outcome::Void));
    // Bond refunded in full; nothing to the treasury.
    assert_eq!(
        env.balance(&attacker.usdc),
        before_dispute,
        "bond refunded in full"
    );
    assert_eq!(env.fee_vault_balance(), fv);
    // The losing NO tokens redeem at 0.5 USDC each (floor), instead of 0 under the correct YES.
    let before_redeem = env.balance(&attacker.usdc);
    let paid = env.redeem_ok(&attacker, &mk, 0, no);
    assert_eq!(paid, no / 2);
    assert_eq!(env.balance(&attacker.usdc), before_redeem + no / 2);
    assert_eq!(
        env.balance(&attacker.usdc),
        start - spent + no / 2,
        "attacker: only the NO purchase was spent; the bond cost nothing"
    );
    assert!(
        no / 2 > 0,
        "gain over the correct outcome (NO pays 0 and an upheld bond is forfeited)"
    );
    // The holders of the correct side get only half.
    let h0 = env.balance(&honest.usdc);
    let paid_yes = env.redeem_ok(&honest, &mk, yes, 0);
    assert_eq!(paid_yes, yes / 2);
    assert_eq!(env.balance(&honest.usdc), h0 + yes / 2);
    assert!(
        yes / 2 < yes,
        "YES holders lose against the correct outcome"
    );
    env.check_invariants();
}

/// A market whose window ends a day after the ruling deadline of a dispute at NOW
/// (`window_end = disputed_at + RULING_TIMEOUT + 86_400`), with an early YES proposed and disputed.
fn long_window_disputed_early_yes() -> S {
    let mut env = Env::ready();
    let id = env.config().next_market_id;
    let mut args = default_market_args(id);
    args.window_end = env.now() + RULING_TIMEOUT + 86_400;
    args.rules_hash = sha256(placeholder_rules_text(&args).as_bytes());
    let mk = env.create_market_args(&args);
    env.seed_market(&mk, 100 * USDC);
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    let m = env.market(&mk);
    assert_eq!(m.window_end, m.disputed_at + RULING_TIMEOUT + 86_400);
    S { env, mk, d }
}

#[test]
fn security_regression_documents_current_owner_approved_behaviour_no_unreachable_for_long_windows()
{
    // SPEC §5.3 / §5.5 "Open risk: NO unreachable for long windows" (open decision D1). Pins
    // today's behaviour: the admin can never rule NO on this market. Probes on fresh setups.
    // At the ruling deadline: NO is refused (the window is not over).
    {
        let mut s = long_window_disputed_early_yes();
        let ruling = s.ruling();
        let end = s.env.market(&s.mk).window_end;
        s.env.warp_to(ruling);
        assert!(s.env.now() < end);
        let (mk, du) = (s.mk, s.d.usdc);
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_admin_resolve(&mk, Outcome::No, du);
        assert_err(
            &r,
            "OutcomeNotAllowed",
            "admin_resolve(No) at disputed_at + RULING_TIMEOUT",
        );
        assert_eq!(s.env.pool_snap(&mk), before);
        assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
        s.env.check_invariants();
    }
    // At window_end: NO is refused because the ruling deadline has passed; anyone then voids.
    {
        let mut s = long_window_disputed_early_yes();
        let end = s.env.market(&s.mk).window_end;
        s.env.warp_to(end);
        let (mk, du) = (s.mk, s.d.usdc);
        let before = s.env.pool_snap(&mk);
        let r = s.env.try_admin_resolve(&mk, Outcome::No, du);
        assert_err(&r, "RulingTimeoutPassed", "admin_resolve(No) at window_end");
        assert_eq!(s.env.pool_snap(&mk), before);
        assert_eq!(s.env.balance(&mk.bond_escrow), DISPUTE_BOND);
        s.env.void_stale_ok(&mk, du);
        assert_eq!(s.env.market(&mk).outcome, Some(Outcome::Void));
    }
    // No second at which NO succeeds, around the deadline and around window_end.
    {
        let mut s = long_window_disputed_early_yes();
        let ruling = s.ruling();
        let end = s.env.market(&s.mk).window_end;
        let (mk, du) = (s.mk, s.d.usdc);
        for t in [ruling - 1, ruling, ruling + 1, end - 1, end, end + 1] {
            s.env.warp_to(t);
            let before = s.env.pool_snap(&mk);
            let r = s.env.try_admin_resolve(&mk, Outcome::No, du);
            let allowed: &[&str] = if t <= ruling {
                &["OutcomeNotAllowed"]
            } else if t < end {
                &["OutcomeNotAllowed", "RulingTimeoutPassed"]
            } else {
                &["RulingTimeoutPassed"]
            };
            assert_err_any(&r, allowed, &ctx(&format!("admin_resolve(No) at {t}")));
            assert_eq!(s.env.pool_snap(&mk), before);
        }
        assert_eq!(s.env.market(&mk).status, MarketStatus::Disputed);
    }
    // YES and VOID still work at the deadline itself.
    for o in [Outcome::Yes, Outcome::Void] {
        let mut s = long_window_disputed_early_yes();
        let ruling = s.ruling();
        s.env.warp_to(ruling);
        let (mk, du) = (s.mk, s.d.usdc);
        s.env.admin_resolve_ok(&mk, o, du);
        assert_eq!(s.env.market(&mk).outcome, Some(o));
    }
}
