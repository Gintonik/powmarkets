//! SPEC v0.5 §2, §7.4 `redeem(yes_amount, no_amount)`, plus the complete-set and liquidity rules
//! after finalisation (§2 `merge_set` blocked in Finalized, §7.3 `remove_liquidity` in Finalized).

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("redeem: {s}")
}

/// Seeded market; `w` holds 10 YES + 10 NO from mint_set plus YES and NO from buys.
fn holders() -> (Env, MarketKeys, Wallet, Wallet) {
    let (mut env, mk, admin) = Env::resolution_market();
    let w = env.new_wallet(&mk, 50 * USDC);
    env.do_mint_set(&w, &mk, 10 * USDC);
    env.do_buy(&w, &mk, Side::Yes, 7 * USDC, 0);
    env.do_buy(&w, &mk, Side::No, 3 * USDC, 0);
    (env, mk, w, admin)
}

fn finalize_as(env: &mut Env, mk: &MarketKeys, o: Outcome) {
    match o {
        Outcome::Yes => {
            env.propose_yes_now(mk);
            env.finalize_at_deadline(mk);
        }
        Outcome::No => {
            env.propose_no_at_end(mk);
            env.finalize_at_deadline(mk);
        }
        Outcome::Void => {
            let end = env.market(mk).window_end;
            env.warp_to(end + NO_DATA_TIMEOUT);
            env.void_ok(mk);
        }
    }
    assert_eq!(env.market(mk).outcome, Some(o));
}

#[test]
fn yes_outcome_pays_one_per_yes_and_burns_no_for_zero() {
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::Yes);
    let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
    assert!(y > 0 && n > 0);
    let u = env.balance(&w.usdc);
    assert_eq!(env.redeem_ok(&w, &mk, y, n), y);
    assert_eq!(env.balance(&w.usdc), u + y);
    assert_eq!((env.balance(&w.yes), env.balance(&w.no)), (0, 0));
}

#[test]
fn no_outcome_pays_one_per_no() {
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::No);
    let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
    assert_eq!(env.redeem_ok(&w, &mk, 1, 0), 0, "a losing YES pays 0");
    assert_eq!(env.redeem_ok(&w, &mk, y - 1, n - 1), n - 1);
    assert_eq!(env.redeem_ok(&w, &mk, 0, 1), 1);
}

#[test]
fn void_pays_floor_half_per_side_and_dust_stays() {
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::Void);
    // §2: payout = floor(yes / 2) + floor(no / 2).
    for (y, n, pay) in [
        (3u64, 5u64, 3u64),
        (1, 1, 0),
        (1, 0, 0),
        (0, 1, 0),
        (7, 0, 3),
        (0, 9, 4),
        (2, 2, 2),
        (1_000_001, 999_999, 500_000 + 499_999),
    ] {
        let vault = env.balance(&mk.vault);
        assert_eq!(env.redeem_ok(&w, &mk, y, n), pay, "VOID redeem({y}, {n})");
        assert_eq!(env.balance(&mk.vault), vault - pay);
    }
    let pay = env.redeem_all(&w, &mk);
    assert!(pay > 0);
}

#[test]
fn losing_tokens_pay_zero_and_are_burned() {
    for (o, side) in [(Outcome::Yes, Side::No), (Outcome::No, Side::Yes)] {
        let (mut env, mk, w, _) = holders();
        finalize_as(&mut env, &mk, o);
        let held = env.balance(&w.outcome(side));
        let supply = env.supply(&match side {
            Side::Yes => mk.yes_mint,
            Side::No => mk.no_mint,
        });
        let (y, n) = match side {
            Side::Yes => (held, 0),
            Side::No => (0, held),
        };
        assert_eq!(env.redeem_ok(&w, &mk, y, n), 0, "{o:?}: losing side pays 0");
        assert_eq!(env.balance(&w.outcome(side)), 0);
        let supply2 = env.supply(&match side {
            Side::Yes => mk.yes_mint,
            Side::No => mk.no_mint,
        });
        assert_eq!(supply2, supply - held, "burned");
    }
}

#[test]
fn double_redeem_and_over_redeem_fail() {
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::Yes);
    let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
    env.redeem_ok(&w, &mk, y, n);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_fails(
        &env.try_redeem(&w, &mk, y, n),
        &ctx("second redeem of the same tokens"),
    );
    assert_fails(&env.try_redeem(&w, &mk, 1, 0), &ctx("1 YES with none left"));
    assert_fails(&env.try_redeem(&w, &mk, 0, 1), &ctx("1 NO with none left"));
    env.assert_unchanged(&mk, &w, &pool, &ws);
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::Void);
    let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_fails(&env.try_redeem(&w, &mk, y + 1, 0), &ctx("YES balance + 1"));
    assert_fails(&env.try_redeem(&w, &mk, 0, n + 1), &ctx("NO balance + 1"));
    assert_fails(
        &env.try_redeem(&w, &mk, u64::MAX, u64::MAX),
        &ctx("u64::MAX"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
}

#[test]
fn both_zero_fails_zero_amount() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut env, mk, w, _) = holders();
        finalize_as(&mut env, &mk, o);
        let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
        assert_err(
            &env.try_redeem(&w, &mk, 0, 0),
            "ZeroAmount",
            &ctx(&format!("{o:?} (0, 0)")),
        );
        env.assert_unchanged(&mk, &w, &pool, &ws);
    }
}

#[test]
fn redeem_before_finalized_fails_invalid_state() {
    let (mut env, mk, w, _) = holders();
    let created = env.create_market_default();
    let wc = env.new_wallet(&created, 5 * USDC);
    env.do_mint_set(&wc, &created, USDC);
    let (pool, ws) = (env.pool_snap(&created), env.wallet_snap(&wc));
    assert_err(
        &env.try_redeem(&wc, &created, 1, 1),
        "InvalidState",
        &ctx("Created"),
    );
    env.assert_unchanged(&created, &wc, &pool, &ws);
    let check = |env: &mut Env, name: &str| {
        let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
        for (y, n) in [(1u64, 0u64), (0, 1), (1, 1)] {
            assert_err(&env.try_redeem(&w, &mk, y, n), "InvalidState", &ctx(name));
        }
        env.assert_unchanged(&mk, &w, &pool, &ws);
    };
    check(&mut env, "Trading");
    let end = env.market(&mk).window_end;
    env.warp_to(end + NO_DATA_TIMEOUT - 1);
    check(&mut env, "Trading after window_end");
    env.warp_to(NOW);
    env.propose_yes_now(&mk);
    check(&mut env, "Proposed");
    let d = env.new_wallet(&mk, 60 * USDC);
    env.dispute_ok(&d, &mk);
    check(&mut env, "Disputed");
    env.admin_resolve_ok(&mk, Outcome::Yes, d.usdc);
    let y = env.balance(&w.yes);
    env.redeem_ok(&w, &mk, y, 0);
}

#[test]
fn redeem_works_while_paused() {
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::No);
    env.set_paused(true);
    env.redeem_all(&w, &mk);
}

#[test]
fn merge_and_mint_blocked_in_finalized_redeem_instead() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut env, mk, w, _) = holders();
        finalize_as(&mut env, &mk, o);
        let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
        assert_err(
            &env.try_merge_set_w(&w, &mk, 1),
            "InvalidState",
            &format!("merge_set in Finalized {o:?}"),
        );
        assert_err(
            &env.try_mint_set_w(&w, &mk, 1),
            "InvalidState",
            &format!("mint_set in Finalized {o:?}"),
        );
        assert_err(
            &env.try_buy(&w, &mk, Side::Yes, USDC, 0),
            "InvalidState",
            "buy in Finalized",
        );
        env.assert_unchanged(&mk, &w, &pool, &ws);
        // A complete set redeems to exactly 1 USDC whatever the outcome.
        assert_eq!(env.redeem_ok(&w, &mk, 2, 2), 2, "{o:?}: two complete sets");
    }
}

#[test]
fn lps_remove_liquidity_after_finalisation_then_redeem() {
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut env, mk, w, admin) = holders();
        let lp2 = env.new_wallet(&mk, 30 * USDC);
        env.do_add(&lp2, &mk, 20 * USDC, 0, u64::MAX, u64::MAX);
        finalize_as(&mut env, &mk, o);
        for who in [&admin, &lp2] {
            let lp = env.balance(&who.lp);
            env.do_remove(who, &mk, lp, 0, 0);
            env.redeem_all(who, &mk);
            assert_eq!((env.balance(&who.yes), env.balance(&who.no)), (0, 0));
        }
        env.redeem_all(&w, &mk);
        // Only the locked shares' reserves (and VOID dust) are left; the vault still covers them.
        let m = env.market(&mk);
        assert_eq!(m.total_shares, MIN_LIQUIDITY);
        assert_eq!(env.supply(&mk.yes_mint), env.balance(&mk.pool_yes));
        assert_eq!(env.supply(&mk.no_mint), env.balance(&mk.pool_no));
        env.check_invariants();
    }
}

#[test]
fn total_payouts_never_exceed_deposits() {
    // Everyone's USDC in == everyone's USDC out + what is left for the locked pool + VOID dust;
    // the vault never goes below the redeemable value (checked after every redeem by redeem_ok).
    for o in [Outcome::Yes, Outcome::No, Outcome::Void] {
        let (mut env, mk, admin) = Env::resolution_market();
        let ws: Vec<Wallet> = (0..3).map(|_| env.new_wallet(&mk, 40 * USDC)).collect();
        env.do_buy(&ws[0], &mk, Side::Yes, 20 * USDC, 0);
        env.do_buy(&ws[1], &mk, Side::No, 15 * USDC, 0);
        env.do_mint_set(&ws[2], &mk, 9 * USDC + 1);
        let q = env.quote_sell_now(&mk, Side::Yes, 5 * USDC).unwrap();
        env.do_sell(&ws[0], &mk, Side::Yes, 5 * USDC, q.tokens_in);
        let fees = env.fee_vault_balance();
        finalize_as(&mut env, &mk, o);
        let lp = env.balance(&admin.lp);
        env.do_remove(&admin, &mk, lp, 0, 0);
        let mut out = 0u64;
        for w in ws.iter().chain(std::iter::once(&admin)) {
            out += env.redeem_all(w, &mk);
        }
        let deposits = 100 * USDC + 20 * USDC + 15 * USDC + 9 * USDC + 1;
        let paid_out = out + 5 * USDC;
        assert!(
            paid_out + fees <= deposits,
            "{o:?}: paid {paid_out} + fees {fees} > deposits {deposits}"
        );
        assert_eq!(
            u128::from(paid_out) + u128::from(fees) + u128::from(env.balance(&mk.vault)),
            u128::from(deposits),
            "{o:?}: USDC conservation"
        );
        env.check_invariants();
    }
}

#[test]
fn redeem_to_someone_elses_usdc_account_is_allowed() {
    // §7.4: user_usdc owner is not checked (mint = the vault's mint).
    let (mut env, mk, w, _) = holders();
    finalize_as(&mut env, &mk, Outcome::Yes);
    let friend = env.create_token_account(env.usdc_mint, Keypair::new().pubkey(), 0);
    let mut a = RedeemAccounts::new(&mk, &w);
    a.user_usdc = friend;
    let kp = w.kp.insecure_clone();
    assert_ok(
        &env.send(&[redeem_ix(&a, 3, 0)], &[&kp]),
        &ctx("payout to a friend"),
    );
    assert_eq!(env.balance(&friend), 3);
    env.check_invariants();
}

#[test]
fn redeem_account_checks() {
    let (mut env, mk, w, _) = holders();
    // A second finalised market whose accounts an attacker might pass.
    let mk2 = env.create_market_default();
    env.seed_market(&mk2, 10 * USDC);
    let w2 = env.new_wallet(&mk2, 10 * USDC);
    env.do_mint_set(&w2, &mk2, 5 * USDC);
    finalize_as(&mut env, &mk, Outcome::Yes);
    let victim = env.new_wallet(&mk, 10 * USDC);
    env.spl_transfer(w.yes, victim.yes, &w.kp.insecure_clone(), 2);
    env.spl_transfer(w.no, victim.no, &w.kp.insecure_clone(), 2);
    let other_mint = env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = env.create_token_account(other_mint, w.key(), 0);
    let t22_usdc = env.create_token_account_with(TOKEN_2022_PROGRAM_ID, env.usdc_mint, w.key(), 0);
    let fake_vault = env.create_token_account(env.usdc_mint, mk.market, 0);
    type Edit = Box<dyn Fn(&mut RedeemAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "user_yes owned by the victim",
            Box::new({
                let v = victim.yes;
                move |a| a.user_yes = v
            }),
        ),
        (
            "user_no owned by the victim",
            Box::new({
                let v = victim.no;
                move |a| a.user_no = v
            }),
        ),
        (
            "user_yes = NO account",
            Box::new({
                let n = w.no;
                move |a| a.user_yes = n
            }),
        ),
        (
            "user_usdc of another mint",
            Box::new(move |a| a.user_usdc = wrong_usdc),
        ),
        (
            "Token-2022 user_usdc",
            Box::new(move |a| a.user_usdc = t22_usdc),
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
            "yes_mint of another market",
            Box::new(move |a| a.yes_mint = mk2.yes_mint),
        ),
        (
            "market = unfinalised other market",
            Box::new(move |a| a.market = mk2.market),
        ),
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
        let mut a = RedeemAccounts::new(&mk, &w);
        edit(&mut a);
        let kp = w.kp.insecure_clone();
        let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
        let (pool2, vs) = (env.pool_snap(&mk2), env.wallet_snap(&victim));
        assert_fails(&env.send(&[redeem_ix(&a, 1, 1)], &[&kp]), &ctx(name));
        env.assert_unchanged(&mk, &w, &pool, &ws);
        assert_eq!(env.pool_snap(&mk2), pool2, "{name}: other market unchanged");
        assert_eq!(env.wallet_snap(&victim), vs, "{name}: victim unchanged");
    }
    // User must sign (an attacker paying the fee for the victim's accounts).
    let attacker = env.funded_keypair();
    let mut a = RedeemAccounts::new(&mk, &victim);
    a.user_signs = false;
    a.user_usdc = env.create_token_account(env.usdc_mint, attacker.pubkey(), 0);
    let vs = env.wallet_snap(&victim);
    assert_fails(
        &env.send(&[redeem_ix(&a, 2, 2)], &[&attacker]),
        &ctx("victim not signing"),
    );
    assert_eq!(env.wallet_snap(&victim), vs);
    env.redeem_all(&w, &mk);
    env.redeem_all(&victim, &mk);
}

#[test]
fn vault_covers_redeemable_value_throughout_random_redeems() {
    for (seed, o) in [
        (0x7ed_0001u64, Outcome::Yes),
        (0x7ed_0002, Outcome::No),
        (0x7ed_0003, Outcome::Void),
    ] {
        let (mut env, mk, admin) = Env::resolution_market();
        let mut rng = Rng(seed);
        let ws: Vec<Wallet> = (0..3).map(|_| env.new_wallet(&mk, 30 * USDC)).collect();
        for w in &ws {
            let a = rng.range(MIN_LIQUIDITY, 10 * USDC);
            env.do_buy(w, &mk, rng.side(), a, 0);
            env.do_mint_set(w, &mk, rng.range(1, 5 * USDC));
        }
        finalize_as(&mut env, &mk, o);
        let lp = env.balance(&admin.lp);
        env.do_remove(&admin, &mk, lp, 0, 0);
        let all: Vec<&Wallet> = ws.iter().chain(std::iter::once(&admin)).collect();
        for _ in 0..12 {
            let w = all[rng.range(0, all.len() as u64 - 1) as usize];
            let (y, n) = (env.balance(&w.yes), env.balance(&w.no));
            if y == 0 && n == 0 {
                continue;
            }
            let ry = rng.range(0, y);
            let rn = rng.range(0, n);
            if ry == 0 && rn == 0 {
                continue;
            }
            // redeem_ok checks every effect and §8.4 (vault >= redeemable value) afterwards.
            env.redeem_ok(w, &mk, ry, rn);
        }
    }
}
