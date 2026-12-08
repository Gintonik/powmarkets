//! SPEC v0.5 §7.4 `withdraw_treasury(amount)` and §8 invariant 12 (treasury ledger).

use crate::common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("withdraw_treasury: {s}")
}

/// Default deployment; trading fees (share 2_500) put a known amount into the treasury.
fn funded_treasury() -> (Env, MarketKeys, u64) {
    let (mut env, mk, _) = Env::resolution_market();
    let w = env.new_wallet(&mk, 100 * USDC);
    let mut expected = 0;
    expected += env.do_buy(&w, &mk, Side::Yes, 40 * USDC, 0).protocol_fee;
    expected += env.do_buy(&w, &mk, Side::No, 30 * USDC, 0).protocol_fee;
    let held = env.balance(&w.yes);
    let r = max_sell_out(&env.market(&mk), Side::Yes, held);
    expected += env.do_sell(&w, &mk, Side::Yes, r, held).protocol_fee;
    assert!(expected > 0);
    assert_eq!(
        env.fee_vault_balance(),
        expected,
        "§8.12 treasury = Σ protocol fees"
    );
    (env, mk, expected)
}

fn send_as(
    env: &mut Env,
    signer: &Keypair,
    a: &WithdrawAccounts,
    amount: u64,
) -> TransactionResult {
    env.send(&[withdraw_treasury_ix(a, amount)], &[signer])
}

#[test]
fn admin_withdraws_to_any_usdc_account() {
    let (mut env, _mk, total) = funded_treasury();
    let admin_usdc = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    let friend_usdc = env.create_token_account(env.usdc_mint, Keypair::new().pubkey(), 0);
    let config_raw = env.raw_data(&config_pda().0);
    assert_ok(
        &env.try_withdraw(1, admin_usdc),
        &ctx("1 base unit to admin"),
    );
    assert_eq!(env.balance(&admin_usdc), 1);
    assert_ok(
        &env.try_withdraw(total / 2, friend_usdc),
        &ctx("half to a friend"),
    );
    assert_eq!(env.balance(&friend_usdc), total / 2);
    let rest = total - 1 - total / 2;
    assert_eq!(env.fee_vault_balance(), rest);
    assert_ok(
        &env.try_withdraw(rest, admin_usdc),
        &ctx("exactly the rest"),
    );
    assert_eq!(env.fee_vault_balance(), 0);
    assert_eq!(env.balance(&admin_usdc), 1 + rest);
    assert_eq!(
        env.raw_data(&config_pda().0),
        config_raw,
        "Config unchanged"
    );
    env.check_invariants();
}

#[test]
fn more_than_the_balance_fails() {
    let (mut env, _mk, total) = funded_treasury();
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    for amt in [total + 1, u64::MAX] {
        assert_fails(&env.try_withdraw(amt, dest), &ctx(&format!("{amt}")));
        assert_eq!(env.fee_vault_balance(), total);
        assert_eq!(env.balance(&dest), 0);
    }
    let (mut env, _) = Env::with_market();
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_fails(&env.try_withdraw(1, dest), &ctx("empty treasury"));
}

#[test]
fn zero_fails_zero_amount() {
    let (mut env, _mk, total) = funded_treasury();
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_err(&env.try_withdraw(0, dest), "ZeroAmount", &ctx("0"));
    assert_eq!(env.fee_vault_balance(), total);
}

#[test]
fn non_admin_drain_attempts_fail_unauthorized() {
    let (mut env, _mk, total) = funded_treasury();
    let attacker = env.funded_keypair();
    let loot = env.create_token_account(env.usdc_mint, attacker.pubkey(), 0);
    // The attacker signs in the admin slot.
    for amt in [1, total] {
        let a = WithdrawAccounts::new(attacker.pubkey(), loot);
        assert_err(
            &send_as(&mut env, &attacker, &a, amt),
            "Unauthorized",
            &ctx("attacker as admin"),
        );
    }
    // The real admin's key without its signature.
    let mut a = WithdrawAccounts::new(env.admin.pubkey(), loot);
    a.admin_signs = false;
    assert_fails(
        &send_as(&mut env, &attacker, &a, total),
        &ctx("admin not signing"),
    );
    // A forged Config naming the attacker as admin.
    let forged = env.forge_config_copy(|c| c.admin = attacker.pubkey().to_bytes());
    let mut a = WithdrawAccounts::new(attacker.pubkey(), loot);
    a.config = forged;
    assert_fails(
        &send_as(&mut env, &attacker, &a, total),
        &ctx("forged config"),
    );
    // A fake "fee vault" (USDC account owned by the Config PDA but not the PDA ["fees"]).
    let fake = env.create_token_account(env.usdc_mint, config_pda().0, 0);
    let admin = env.admin.insecure_clone();
    let mut a = WithdrawAccounts::new(admin.pubkey(), loot);
    a.fee_vault = fake;
    assert_fails(&send_as(&mut env, &admin, &a, 1), &ctx("fake fee vault"));
    // A market vault passed as the fee vault (owned by the market PDA).
    let mut a = WithdrawAccounts::new(admin.pubkey(), loot);
    a.fee_vault = MarketKeys::derive(0).vault;
    let vault0 = env.balance(&a.fee_vault);
    assert_fails(
        &send_as(&mut env, &admin, &a, 1),
        &ctx("market vault as fee vault"),
    );
    assert_eq!(env.balance(&a.fee_vault), vault0);
    assert_eq!(env.balance(&loot), 0);
    assert_eq!(env.fee_vault_balance(), total);
    env.check_invariants();
}

#[test]
fn destination_and_token_program_checks() {
    let (mut env, _mk, total) = funded_treasury();
    let admin = env.admin.insecure_clone();
    let other_mint = env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong = env.create_token_account(other_mint, admin.pubkey(), 0);
    let t22 =
        env.create_token_account_with(TOKEN_2022_PROGRAM_ID, env.usdc_mint, admin.pubkey(), 0);
    let good = env.create_token_account(env.usdc_mint, admin.pubkey(), 0);
    for (name, dest, tp) in [
        ("destination of another mint", wrong, TOKEN_PROGRAM_ID),
        ("Token-2022 destination", t22, TOKEN_PROGRAM_ID),
        ("Token-2022 program", good, TOKEN_2022_PROGRAM_ID),
        ("system program as token program", good, SYSTEM_PROGRAM_ID),
    ] {
        let mut a = WithdrawAccounts::new(admin.pubkey(), dest);
        a.token_program = tp;
        assert_fails(&send_as(&mut env, &admin, &a, 1), &ctx(name));
        assert_eq!(env.fee_vault_balance(), total);
    }
    assert_ok(&env.try_withdraw(1, good), &ctx("control"));
}

#[test]
fn withdraw_works_while_paused() {
    let (mut env, _mk, total) = funded_treasury();
    env.set_paused(true);
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_ok(&env.try_withdraw(total, dest), &ctx("paused"));
    assert_eq!(env.balance(&dest), total);
}

#[test]
fn pending_bonds_are_not_in_the_fee_vault() {
    let (mut env, mk, total) = funded_treasury();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 60 * USDC);
    env.dispute_ok(&d, &mk);
    assert_eq!(
        env.fee_vault_balance(),
        total,
        "the bond is escrowed, not in the treasury"
    );
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_fails(
        &env.try_withdraw(total + 1, dest),
        &ctx("treasury + 1 while a bond is pending"),
    );
    assert_fails(
        &env.try_withdraw(total + DISPUTE_BOND, dest),
        &ctx("treasury + bond"),
    );
    assert_ok(&env.try_withdraw(total, dest), &ctx("whole treasury"));
    assert_eq!(env.balance(&mk.bond_escrow), DISPUTE_BOND, "bond untouched");
    // Once forfeited, the bond is treasury money and can be withdrawn.
    env.admin_resolve_ok(&mk, Outcome::Yes, d.usdc);
    assert_eq!(env.fee_vault_balance(), DISPUTE_BOND);
    assert_ok(
        &env.try_withdraw(DISPUTE_BOND, dest),
        &ctx("forfeited bond"),
    );
    assert_eq!(env.balance(&dest), total + DISPUTE_BOND);
    env.check_invariants();
}

#[test]
fn donation_into_the_fee_vault_makes_the_ledger_ge_and_can_be_withdrawn() {
    // Review T2, §8.12: with an outside transfer into the fee vault the ledger becomes `>=`, and the
    // donation is ordinary treasury money for withdraw_treasury.
    let (mut env, mk, total) = funded_treasury();
    env.outside_actions = true;
    let donor = env.new_wallet(&mk, 2 * USDC);
    let dk = donor.kp.insecure_clone();
    env.spl_transfer(donor.usdc, fee_vault_pda().0, &dk, 2 * USDC);
    assert!(env.fee_vault_balance() >= total, "§8.12 ledger becomes >=");
    assert_eq!(env.fee_vault_balance(), total + 2 * USDC);
    env.check_solvency_relaxed();
    // Further trades still add exactly their protocol fee on top.
    let w = env.new_wallet(&mk, 10 * USDC);
    let pf = env.do_buy(&w, &mk, Side::Yes, 5 * USDC, 0).protocol_fee;
    let all = total + 2 * USDC + pf;
    assert_eq!(env.fee_vault_balance(), all);
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_fails(
        &env.try_withdraw(all + 1, dest),
        &ctx("more than fees + donation"),
    );
    assert_ok(&env.try_withdraw(all, dest), &ctx("fees + donation"));
    assert_eq!(env.balance(&dest), all);
    assert_eq!(env.fee_vault_balance(), 0);
    env.check_solvency_relaxed();
}

#[test]
fn treasury_ledger_fees_plus_forfeits_minus_withdrawals() {
    // §8.12 over three markets: only buy, sell, an upheld admin_resolve and (v0.13)
    // void_stale_dispute add; only
    // withdraw_treasury takes. Everything else (mint, merge, add, remove, propose, dispute,
    // finalize, void, redeem, overturned rulings) leaves the fee vault unchanged.
    let (mut env, a, admin) = Env::resolution_market();
    let b = env.create_market_default();
    let admin_b = env.seed_market(&b, 50 * USDC);
    // C (v0.13) is created now, while its window is still open for creation.
    let c = env.create_market_default();
    env.seed_market(&c, 10 * USDC);
    let w = env.new_wallet(&a, 100 * USDC);
    let wb = env.new_wallet(&b, 100 * USDC);
    let mut ledger = 0u64;
    let fv = |env: &Env| env.fee_vault_balance();
    ledger += env.do_buy(&w, &a, Side::Yes, 10 * USDC, 0).protocol_fee;
    ledger += env.do_buy(&wb, &b, Side::No, 10 * USDC, 0).protocol_fee;
    env.do_mint_set(&w, &a, 5 * USDC);
    assert_ok(&env.try_merge_set_w(&w, &a, USDC), "merge");
    env.do_add(&w, &a, 5 * USDC, 0, u64::MAX, u64::MAX);
    let lp = env.balance(&w.lp);
    env.do_remove(&w, &a, lp, 0, 0);
    assert_eq!(fv(&env), ledger);
    let q = env.quote_sell_now(&b, Side::No, USDC).unwrap();
    ledger += env
        .do_sell(&wb, &b, Side::No, USDC, q.tokens_in)
        .protocol_fee;
    assert_eq!(fv(&env), ledger);
    // A: proposed, disputed, overturned (bond returned): ledger unchanged.
    env.propose_yes_now(&a);
    env.dispute_ok(&w, &a);
    assert_eq!(fv(&env), ledger);
    env.admin_resolve_ok(&a, Outcome::Void, w.usdc);
    assert_eq!(fv(&env), ledger);
    env.redeem_all(&w, &a);
    let lp = env.balance(&admin.lp);
    env.do_remove(&admin, &a, lp, 0, 0);
    env.redeem_all(&admin, &a);
    assert_eq!(fv(&env), ledger);
    // B: proposed NO, disputed, upheld (bond forfeited).
    env.propose_no_at_end(&b);
    env.dispute_ok(&wb, &b);
    env.admin_resolve_ok(&b, Outcome::No, wb.usdc);
    ledger += DISPUTE_BOND;
    assert_eq!(fv(&env), ledger);
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    assert_ok(&env.try_withdraw(ledger / 3, dest), "withdraw a third");
    ledger -= ledger / 3;
    assert_eq!(fv(&env), ledger);
    env.redeem_all(&wb, &b);
    let lp = env.balance(&admin_b.lp);
    env.do_remove(&admin_b, &b, lp, 0, 0);
    env.redeem_all(&admin_b, &b);
    assert_eq!(fv(&env), ledger);
    // C (v0.13): proposed, disputed, no ruling in time, settled by void_stale_dispute: the bond
    // is forfeited to the treasury like an upheld one.
    env.propose_yes_now(&c);
    let dc = env.new_wallet(&c, DISPUTE_BOND);
    env.dispute_ok(&dc, &c);
    assert_eq!(fv(&env), ledger, "a pending bond is not in the treasury");
    let t = env.ruling_deadline(&c) + 1;
    env.warp_to(t);
    env.void_stale_ok(&c, dc.usdc);
    ledger += DISPUTE_BOND;
    assert_eq!(fv(&env), ledger);
    assert_ok(&env.try_withdraw(ledger, dest), "withdraw everything");
    ledger = 0;
    assert_eq!(fv(&env), ledger);
    env.check_invariants();
}
