//! Multi-step sequences over the five v0.3 instructions, checking SPEC §8 invariants 1 and 2 and
//! `next_market_id == markets created` after every step.

use crate::common::*;

#[test]
fn multi_user_mint_partial_merge_merge_rest() {
    let (mut env, mk) = Env::with_market();
    let (alice, a_yes, a_no) = env.trader_in(&mk, 100 * USDC);
    let (bob, b_yes, b_no) = env.trader_in(&mk, 50 * USDC);
    env.check_invariants();

    assert_ok(
        &env.try_mint_set(&alice, &mk, a_yes, a_no, 100 * USDC),
        "alice mints 100",
    );
    env.check_invariants();
    assert_ok(
        &env.try_mint_set(&bob, &mk, b_yes, b_no, 50 * USDC),
        "bob mints 50",
    );
    env.check_invariants();
    assert_eq!(env.balance(&mk.vault), 150 * USDC);

    assert_ok(
        &env.try_merge_set(&alice, &mk, a_yes, a_no, 30 * USDC),
        "alice merges 30",
    );
    env.check_invariants();
    assert_ok(
        &env.try_merge_set(&bob, &mk, b_yes, b_no, 20 * USDC + 1),
        "bob merges 20.000001",
    );
    env.check_invariants();
    // Bob cannot merge more than he holds even though the vault holds plenty.
    assert_fails(
        &env.try_merge_set(&bob, &mk, b_yes, b_no, 30 * USDC),
        "bob over-merges",
    );
    env.check_invariants();
    assert_ok(
        &env.try_merge_set(&bob, &mk, b_yes, b_no, 30 * USDC - 1),
        "bob merges the rest",
    );
    env.check_invariants();
    assert_ok(
        &env.try_merge_set(&alice, &mk, a_yes, a_no, 70 * USDC),
        "alice merges the rest",
    );
    env.check_invariants();

    // Everyone is back to the start; nothing left in the market.
    assert_eq!(env.balance(&alice.usdc), 100 * USDC);
    assert_eq!(env.balance(&bob.usdc), 50 * USDC);
    for acc in [a_yes, a_no, b_yes, b_no, mk.vault] {
        assert_eq!(env.balance(&acc), 0);
    }
    assert_eq!(env.supply(&mk.yes_mint), 0);
    assert_eq!(env.supply(&mk.no_mint), 0);
    // A drained market still accepts new sets.
    assert_ok(
        &env.try_mint_set(&bob, &mk, b_yes, b_no, 1),
        "mint after drain",
    );
    env.check_invariants();
}

#[test]
fn outcome_tokens_received_from_others_can_be_merged() {
    let (mut env, mk) = Env::with_market();
    let (alice, a_yes, a_no) = env.trader_in(&mk, 10 * USDC);
    let (bob, b_yes, b_no) = env.trader_in(&mk, 0);
    assert_ok(
        &env.try_mint_set(&alice, &mk, a_yes, a_no, 10 * USDC),
        "alice mints",
    );
    // Alice gives Bob 4 YES and 3 NO through the token program.
    let ix1 = spl_transfer_ix(a_yes, b_yes, alice.key(), 4 * USDC);
    let ix2 = spl_transfer_ix(a_no, b_no, alice.key(), 3 * USDC);
    assert_ok(&env.send(&[ix1, ix2], &[&alice.kp]), "transfers");
    env.check_invariants();
    assert_fails(
        &env.try_merge_set(&bob, &mk, b_yes, b_no, 4 * USDC),
        "bob has only 3 NO",
    );
    assert_ok(
        &env.try_merge_set(&bob, &mk, b_yes, b_no, 3 * USDC),
        "bob merges 3",
    );
    env.check_invariants();
    assert_eq!(env.balance(&bob.usdc), 3 * USDC);
    assert_ok(
        &env.try_merge_set(&alice, &mk, a_yes, a_no, 6 * USDC),
        "alice merges 6",
    );
    env.check_invariants();
    assert_eq!(env.balance(&mk.vault), USDC);
    assert_eq!(env.balance(&b_yes), USDC);
    assert_eq!(env.balance(&a_no), USDC);
}

#[test]
fn pause_merge_unpause_sequence() {
    let (mut env, mk) = Env::with_market();
    let (t, yes, no) = env.trader_in(&mk, 10 * USDC);
    assert_ok(
        &env.try_mint_set(&t, &mk, yes, no, 6 * USDC),
        "mint before pause",
    );
    env.check_invariants();

    env.set_paused(true);
    env.check_invariants();
    assert_err(
        &env.try_mint_set(&t, &mk, yes, no, USDC),
        "Paused",
        "mint while paused",
    );
    assert_err(
        &env.try_create_market(&default_market_args(1)),
        "Paused",
        "create while paused",
    );
    env.check_invariants();
    assert_ok(
        &env.try_merge_set(&t, &mk, yes, no, 2 * USDC),
        "merge while paused",
    );
    env.check_invariants();
    assert_ok(&env.try_set_paused(true), "set_paused(true) while paused");
    assert_ok(
        &env.try_merge_set(&t, &mk, yes, no, USDC),
        "merge again while paused",
    );
    env.check_invariants();

    env.set_paused(false);
    assert_ok(
        &env.try_mint_set(&t, &mk, yes, no, USDC),
        "mint after unpause",
    );
    env.check_invariants();
    let mk2 = env.create_market_default();
    assert_eq!(mk2.id, 1);
    env.check_invariants();
    assert_eq!(env.balance(&t.usdc), 10 * USDC - 6 * USDC + 3 * USDC - USDC);
    assert_eq!(env.balance(&yes), 4 * USDC);
    assert_eq!(env.balance(&mk.vault), 4 * USDC);
}

#[test]
fn interleaved_operations_across_markets_keep_every_vault_exact() {
    let mut env = Env::ready();
    let m0 = env.create_market_default();
    let m1 = env.create_market_default();
    let traders: Vec<_> = (0..3)
        .map(|_| {
            let t = env.new_trader(1_000 * USDC);
            let (y0, n0) = env.outcome_accounts(t.key(), &m0);
            let (y1, n1) = env.outcome_accounts(t.key(), &m1);
            (t, [(m0, y0, n0), (m1, y1, n1)])
        })
        .collect();
    env.check_invariants();

    // Deterministic pseudo-random walk (LCG) over mint / merge / create / pause.
    let mut seed: u64 = 0x5eed_cafe;
    let mut next = || {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        seed >> 33
    };
    let mut paused = false;
    for step in 0..60 {
        let r = next();
        let (t, accts) = &traders[(r % 3) as usize];
        let (mk, y, n) = accts[((r >> 2) % 2) as usize];
        let amount = 1 + (r >> 4) % (50 * USDC);
        match (r >> 8) % 10 {
            0..=4 => {
                let funded = env.balance(&t.usdc) >= amount;
                let res = env.try_mint_set(t, &mk, y, n, amount);
                if paused {
                    assert_err(&res, "Paused", &format!("step {step}: mint while paused"));
                } else if funded {
                    assert_ok(&res, &format!("step {step}: mint {amount}"));
                } else {
                    assert_fails(&res, &format!("step {step}: mint over balance"));
                }
            }
            5..=7 => {
                let held = env.balance(&y).min(env.balance(&n));
                let amt = if held == 0 { amount } else { 1 + amount % held };
                let res = env.try_merge_set(t, &mk, y, n, amt);
                if amt <= held {
                    assert_ok(&res, &format!("step {step}: merge {amt} (paused {paused})"));
                } else {
                    assert_fails(&res, &format!("step {step}: merge over holdings"));
                }
            }
            8 => {
                paused = !paused;
                env.set_paused(paused);
            }
            _ => {
                if !paused {
                    env.create_market_default();
                } else {
                    let id = env.config().next_market_id;
                    assert_err(
                        &env.try_create_market(&default_market_args(id)),
                        "Paused",
                        "create while paused",
                    );
                }
            }
        }
        env.check_invariants();
    }
    // Conservation: every USDC base unit is either with a trader or in a vault.
    let in_vaults: u64 = env.markets.iter().map(|m| env.balance(&m.vault)).sum();
    let with_traders: u64 = traders.iter().map(|(t, _)| env.balance(&t.usdc)).sum();
    assert_eq!(in_vaults + with_traders, 3_000 * USDC);
}

#[test]
fn outside_donations_and_holder_burns_only_over_collateralise() {
    let (mut env, mk) = Env::with_market();
    let (t, yes, no) = env.trader_in(&mk, 20 * USDC);
    assert_ok(&env.try_mint_set(&t, &mk, yes, no, 10 * USDC), "mint");
    env.check_invariants();

    // Direct USDC donation into the vault (outside the program).
    let ix = spl_transfer_ix(t.usdc, mk.vault, t.key(), 3 * USDC);
    assert_ok(&env.send(&[ix], &[&t.kp]), "donation");
    env.check_solvency_relaxed();
    // Holder burns 2 of their own YES with the token program.
    let ix = spl_burn_ix(yes, mk.yes_mint, t.key(), 2 * USDC);
    assert_ok(&env.send(&[ix], &[&t.kp]), "holder burn");
    env.check_solvency_relaxed();

    // Merge pays exactly the amount, never the extra.
    let before = env.balance(&t.usdc);
    assert_ok(
        &env.try_merge_set(&t, &mk, yes, no, 8 * USDC),
        "merge all YES held",
    );
    assert_eq!(env.balance(&t.usdc), before + 8 * USDC);
    assert_eq!(env.balance(&mk.vault), 5 * USDC);
    assert_eq!(env.supply(&mk.yes_mint), 0);
    assert_eq!(env.supply(&mk.no_mint), 2 * USDC);
    env.check_solvency_relaxed();
    // Mint still works and moves exactly `amount`.
    assert_ok(
        &env.try_mint_set(&t, &mk, yes, no, USDC),
        "mint after donation",
    );
    assert_eq!(env.balance(&mk.vault), 6 * USDC);
    env.check_solvency_relaxed();
}

#[test]
fn attacker_cannot_extract_more_than_deposited() {
    // §8 invariant 5 for this step: a wallet with a fixed balance tries every v0.3 path.
    let (mut env, mk) = Env::with_market();
    let (victim, v_yes, v_no) = env.trader_in(&mk, 100 * USDC);
    assert_ok(
        &env.try_mint_set(&victim, &mk, v_yes, v_no, 100 * USDC),
        "victim mints",
    );
    let (atk, a_yes, a_no) = env.trader_in(&mk, 10 * USDC);
    let start = env.balance(&atk.usdc);

    assert_ok(
        &env.try_mint_set(&atk, &mk, a_yes, a_no, 10 * USDC),
        "attacker mints",
    );
    // Merge the same tokens twice in one transaction: the second must fail and roll back all.
    let a = MergeSetAccounts::new(atk.key(), &mk, atk.usdc, a_yes, a_no);
    let ixs = [merge_set_ix(&a, 10 * USDC), merge_set_ix(&a, 10 * USDC)];
    assert_fails(&env.send(&ixs, &[&atk.kp]), "double merge in one tx");
    env.check_invariants();
    assert_eq!(env.balance(&atk.usdc), 0);
    // Merge with the victim's NO and own YES.
    let a = MergeSetAccounts::new(atk.key(), &mk, atk.usdc, a_yes, v_no);
    assert_fails(&env.merge_set_with(&a, USDC, &[&atk.kp]), "merge victim NO");
    // Legit exit.
    assert_ok(
        &env.try_merge_set(&atk, &mk, a_yes, a_no, 10 * USDC),
        "attacker exits",
    );
    env.check_invariants();
    assert!(
        env.balance(&atk.usdc) <= start,
        "attacker never ends with more than deposited"
    );
    assert_eq!(env.balance(&atk.usdc), start);
    assert_eq!(
        env.balance(&mk.vault),
        100 * USDC,
        "victim's collateral intact"
    );

    // Two instructions in one tx (mint then merge) net to zero.
    let ma = MintSetAccounts::new(atk.key(), &mk, atk.usdc, a_yes, a_no);
    let ga = MergeSetAccounts::new(atk.key(), &mk, atk.usdc, a_yes, a_no);
    let ixs = [mint_set_ix(&ma, 5 * USDC), merge_set_ix(&ga, 5 * USDC)];
    assert_ok(&env.send(&ixs, &[&atk.kp]), "mint+merge in one tx");
    assert_eq!(env.balance(&atk.usdc), start);
    env.check_invariants();
}
