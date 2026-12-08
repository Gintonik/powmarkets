//! SPEC v0.5 §5.3, §7.4 `finalize()` and `void_market()`.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("finalize: {s}")
}

fn vctx(s: &str) -> String {
    format!("void_market: {s}")
}

// =============================================================================== finalize

#[test]
fn finalize_before_deadline_fails_dispute_window_open() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.market(&mk).dispute_deadline;
    for t in [NOW, NOW + 1, d - 1] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_finalize(&mk),
            "DisputeWindowOpen",
            &ctx(&format!("deadline - {}", d - t)),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    env.warp_to(d);
    env.finalize_ok(&mk);
}

#[test]
fn finalize_at_exactly_the_deadline_sets_outcome_to_the_proposal() {
    for proposal in [Outcome::Yes, Outcome::No] {
        let (mut env, mk, _) = Env::resolution_market();
        match proposal {
            Outcome::Yes => {
                env.propose_yes_now(&mk);
            }
            _ => {
                env.propose_no_at_end(&mk);
            }
        }
        let d = env.market(&mk).dispute_deadline;
        env.warp_to(d);
        env.finalize_ok(&mk);
        let m = env.market(&mk);
        assert_eq!(m.status, MarketStatus::Finalized);
        assert_eq!(m.outcome, Some(proposal));
        assert!(!env.exists(&mk.bond_escrow), "no escrow without a dispute");
    }
}

#[test]
fn finalize_long_after_deadline_and_while_paused() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    env.set_paused(true);
    let d = env.market(&mk).dispute_deadline;
    env.warp_to(d + 365 * DAY);
    env.finalize_ok(&mk);
}

#[test]
fn finalize_on_disputed_fails_invalid_state() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let w = env.new_wallet(&mk, 60 * USDC);
    env.dispute_ok(&w, &mk);
    let d = env.market(&mk).dispute_deadline;
    // Before the deadline the window rule is broken too (two rules, either error, §7.1).
    let before = env.pool_snap(&mk);
    assert_err_any(
        &env.try_finalize(&mk),
        &["InvalidState", "DisputeWindowOpen"],
        &ctx("Disputed before the deadline"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    for t in [d, d + DAY] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_finalize(&mk),
            "InvalidState",
            &ctx(&format!("Disputed at {t}")),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    env.admin_resolve_ok(&mk, Outcome::Yes, w.usdc);
}

#[test]
fn finalize_twice_fails() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    env.finalize_at_deadline(&mk);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_finalize(&mk),
        "InvalidState",
        &ctx("second finalize"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    env.warp_to(env.now() + DAY);
    assert_err(
        &env.try_finalize(&mk),
        "InvalidState",
        &ctx("second finalize, later"),
    );
    env.check_invariants();
}

#[test]
fn finalize_on_trading_or_created_fails_invalid_state() {
    let (mut env, mk, _) = Env::resolution_market();
    let created = env.create_market_default();
    let end = env.market(&mk).window_end;
    for t in [NOW, end, end + NO_DATA_TIMEOUT] {
        env.warp_to(t);
        for m in [mk, created] {
            let before = env.pool_snap(&m);
            assert_err(&env.try_finalize(&m), "InvalidState", &ctx("not Proposed"));
            assert_eq!(env.pool_snap(&m), before);
        }
    }
}

#[test]
fn finalize_rejects_a_forged_or_foreign_market_account() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    // A copy of the Proposed market with an early deadline at another address.
    let forged = env.forge_market_copy(&mk, |m| m.dispute_deadline = 0);
    let payer = env.funded_keypair();
    let before = env.pool_snap(&mk);
    assert_fails(
        &env.send(&[finalize_ix(forged)], &[&payer]),
        &ctx("forged market copy"),
    );
    // Config passed as the market.
    assert_fails(
        &env.send(&[finalize_ix(config_pda().0)], &[&payer]),
        &ctx("config as market"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    env.finalize_at_deadline(&mk);
}

// =============================================================================== void_market

#[test]
fn void_market_too_early_then_exactly_at_window_end_plus_72h_trading() {
    let (mut env, mk, _) = Env::resolution_market();
    let end = env.market(&mk).window_end;
    let caller = env.funded_keypair();
    for t in [NOW, end - 1, end, end + NO_DATA_TIMEOUT - 1] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_void(&mk, &caller),
            "TooEarly",
            &vctx(&format!("at window_end + {}", t - end)),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    env.warp_to(end + NO_DATA_TIMEOUT);
    env.void_ok(&mk);
    let m = env.market(&mk);
    assert_eq!(
        (m.status, m.outcome),
        (MarketStatus::Finalized, Some(Outcome::Void))
    );
    assert_eq!(m.report_outcome, None);
}

#[test]
fn void_market_created_market_at_exactly_window_end_plus_72h() {
    let mut env = Env::ready();
    let mk = env.create_market_default();
    let end = env.market(&mk).window_end;
    let caller = env.funded_keypair();
    let w = env.new_wallet(&mk, 10 * USDC);
    env.do_mint_set(&w, &mk, 3 * USDC);
    env.warp_to(end + NO_DATA_TIMEOUT - 1);
    assert_err(
        &env.try_void(&mk, &caller),
        "TooEarly",
        &vctx("Created, one second early"),
    );
    env.warp_to(end + NO_DATA_TIMEOUT);
    env.void_ok(&mk);
    // Complete sets pay 0.5 + 0.5 = 1 USDC each in VOID.
    assert_eq!(env.redeem_ok(&w, &mk, 3 * USDC, 3 * USDC), 3 * USDC);
}

#[test]
fn void_market_by_anyone_while_paused_and_long_after() {
    let (mut env, mk, _) = Env::resolution_market();
    env.set_paused(true);
    let end = env.market(&mk).window_end;
    env.warp_to(end + 100 * DAY);
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let before = env.pool_snap(&mk);
    assert_ok(&env.try_void(&mk, &stranger), &vctx("stranger, paused"));
    let mut b = before.clone();
    b.market.status = MarketStatus::Finalized;
    b.market.outcome = Some(Outcome::Void);
    assert_eq!(env.pool_snap(&mk), b);
    env.check_invariants();
}

#[test]
fn void_market_fails_on_proposed_disputed_finalized() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let end = env.market(&mk).window_end;
    let caller = env.funded_keypair();
    env.warp_to(end + NO_DATA_TIMEOUT);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_void(&mk, &caller),
        "InvalidState",
        &vctx("Proposed"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    // A late NO proposal (still before the void deadline) is in the same state.
    let (mut env2, mk2, _) = Env::resolution_market();
    env2.propose_no_at_end(&mk2);
    let w = env2.new_wallet(&mk2, 60 * USDC);
    env2.dispute_ok(&w, &mk2);
    env2.warp_to(env2.market(&mk2).window_end + NO_DATA_TIMEOUT);
    let c2 = env2.funded_keypair();
    let before = env2.pool_snap(&mk2);
    assert_err(&env2.try_void(&mk2, &c2), "InvalidState", &vctx("Disputed"));
    assert_eq!(env2.pool_snap(&mk2), before);
    env2.admin_resolve_ok(&mk2, Outcome::No, w.usdc);
    let before = env2.pool_snap(&mk2);
    assert_err(
        &env2.try_void(&mk2, &c2),
        "InvalidState",
        &vctx("Finalized NO"),
    );
    assert_eq!(env2.pool_snap(&mk2), before);
    // Finalized (undisputed) and already VOID.
    env.finalize_ok(&mk);
    assert_err(
        &env.try_void(&mk, &caller),
        "InvalidState",
        &vctx("Finalized YES"),
    );
    let (mut env3, mk3, _) = Env::resolution_market();
    env3.warp_to(env3.market(&mk3).window_end + NO_DATA_TIMEOUT);
    env3.void_ok(&mk3);
    let c3 = env3.funded_keypair();
    assert_err(
        &env3.try_void(&mk3, &c3),
        "InvalidState",
        &vctx("void twice"),
    );
    env3.check_invariants();
}

#[test]
fn void_market_window_end_overflow_fails_math_error() {
    // §7.4 void_market check 2: `window_end + NO_DATA_TIMEOUT` is a checked sum.
    let mut env = Env::ready();
    let mut args = default_market_args(0);
    args.window_end = i64::MAX - NO_DATA_TIMEOUT + 1;
    let mk = env.create_market_args(&args);
    let caller = env.funded_keypair();
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_void(&mk, &caller),
        "MathError",
        &vctx("window_end + 72h overflows"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    // One second less does not overflow: TooEarly.
    let mut args = default_market_args(1);
    args.window_end = i64::MAX - NO_DATA_TIMEOUT;
    let mk1 = env.create_market_args(&args);
    assert_err(
        &env.try_void(&mk1, &caller),
        "TooEarly",
        &vctx("window_end + 72h = i64::MAX"),
    );
}

#[test]
fn admin_cannot_void_early_any_other_way() {
    // §5.4: the only standalone void path is void_market after window_end + 72 h; the admin has
    // no other way (admin_resolve needs a dispute, §5.3).
    let (mut env, mk, _) = Env::resolution_market();
    let admin = env.admin.insecure_clone();
    let admin_usdc = env.create_token_account(env.usdc_mint, admin.pubkey(), 0);
    let end = env.market(&mk).window_end;
    for t in [NOW, end, end + NO_DATA_TIMEOUT - 1] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_void(&mk, &admin),
            "TooEarly",
            &vctx("admin, early"),
        );
        // No dispute: the bond escrow does not exist either (account error allowed, §7.1).
        assert_fails_with_one_of(
            &env.try_admin_resolve(&mk, Outcome::Void, admin_usdc),
            &["InvalidState"],
            &vctx("admin_resolve(Void) on Trading"),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    // With an undisputed proposal the admin cannot void either.
    env.warp_to(end);
    env.propose_no_at_end(&mk);
    assert_fails_with_one_of(
        &env.try_admin_resolve(&mk, Outcome::Void, admin_usdc),
        &["InvalidState"],
        &vctx("admin_resolve(Void) on Proposed"),
    );
    env.finalize_at_deadline(&mk);
    assert_eq!(env.market(&mk).outcome, Some(Outcome::No));
}

#[test]
fn void_market_caller_must_sign_and_market_must_be_real() {
    let (mut env, mk, _) = Env::resolution_market();
    env.warp_to(env.market(&mk).window_end + NO_DATA_TIMEOUT);
    let payer = env.funded_keypair();
    let not_signing = Keypair::new().pubkey();
    let before = env.pool_snap(&mk);
    assert_fails(
        &env.send(&[void_market_ix(not_signing, false, mk.market)], &[&payer]),
        &vctx("caller not a signer"),
    );
    let forged = env.forge_market_copy(&mk, |_| {});
    assert_fails(
        &env.send(&[void_market_ix(payer.pubkey(), true, forged)], &[&payer]),
        &vctx("forged market copy"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    env.void_ok(&mk);
}
