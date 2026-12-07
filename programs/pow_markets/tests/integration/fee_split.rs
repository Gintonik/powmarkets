//! SPEC v0.5 §3.4, §7.3 (buy / sell updated in v0.5): the protocol part of each trading fee goes to
//! the fee vault, the LP part stays in the pool. Also the trading close (§4: `now < window_end`).
//!
//! Exact numbers are hand-computed from §3.4 (and match the `math.rs` unit tests); the `do_*`
//! helpers check every effect (fee vault + protocol_fee, vault and both supplies + / − the net
//! amount, pool balances == reserves, k non-decreasing) and the §8 invariants after each step.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("fee split: {s}")
}

#[test]
fn buy_yes_share_2500_exact_numbers() {
    // a = 10 USDC, y = n = 100 USDC, fee 200, share 2500 (§3.4 by hand):
    // fee 200_000 → protocol 50_000, LP 150_000; y' = n' = 100_150_000; n1 = 109_950_000;
    // y2 = ceil(100_150_000^2 / 109_950_000) = 91_223_488; out = 18_726_512.
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 2_500, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 10 * USDC);
    let vault0 = env.balance(&mk.vault);
    let q = env.do_buy(&w, &mk, Side::Yes, 10 * USDC, 18_726_512);
    assert_eq!(
        (q.fee, q.lp_fee, q.protocol_fee, q.out),
        (200_000, 150_000, 50_000, 18_726_512)
    );
    assert_eq!(env.fee_vault_balance(), 50_000);
    assert_eq!(env.balance(&mk.vault), vault0 + 10 * USDC - 50_000);
    let m = env.market(&mk);
    assert_eq!((m.y, m.n), (91_223_488, 109_950_000));
    assert_eq!(env.balance(&mk.pool_yes), 91_223_488);
    assert_eq!(env.balance(&mk.pool_no), 109_950_000);
    assert_eq!(env.supply(&mk.yes_mint), env.balance(&mk.vault));
}

#[test]
fn buy_no_share_5000_exact_numbers() {
    // Mirror image, share 5000: protocol 100_000 = LP 100_000; out 18_726_114.
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 5_000, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 10 * USDC);
    let q = env.do_buy(&w, &mk, Side::No, 10 * USDC, 18_726_114);
    assert_eq!(
        (q.protocol_fee, q.lp_fee, q.out),
        (100_000, 100_000, 18_726_114)
    );
    let m = env.market(&mk);
    assert_eq!((m.y, m.n), (109_900_000, 91_173_886));
    assert_eq!(env.fee_vault_balance(), 100_000);
    assert_eq!(env.balance(&w.no), 18_726_114);
}

#[test]
fn sell_yes_share_2500_exact_numbers() {
    // r = 10 USDC: gross 10_204_082, fee 204_082 → protocol floor(51_020.5) = 51_020,
    // LP 153_062; tokens_in 21_567_719; final (111_516_699, 89_948_980).
    // Vault and both supplies drop by r + protocol fee = 10_051_020.
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 2_500, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 30 * USDC);
    env.do_mint_set(&w, &mk, 30 * USDC);
    let vault0 = env.balance(&mk.vault);
    let q = env.do_sell(&w, &mk, Side::Yes, 10 * USDC, 21_567_719);
    assert_eq!(
        (q.fee, q.lp_fee, q.protocol_fee, q.gross, q.tokens_in),
        (204_082, 153_062, 51_020, 10_204_082, 21_567_719)
    );
    let m = env.market(&mk);
    assert_eq!((m.y, m.n), (111_516_699, 89_948_980));
    assert_eq!(env.fee_vault_balance(), 51_020);
    assert_eq!(env.balance(&mk.vault), vault0 - 10_051_020);
    assert_eq!(env.supply(&mk.no_mint), vault0 - 10_051_020);
    assert_eq!(env.balance(&w.usdc), 10 * USDC);
}

#[test]
fn sell_no_share_5000_exact_numbers() {
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 5_000, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 30 * USDC);
    env.do_mint_set(&w, &mk, 30 * USDC);
    let q = env.do_sell(&w, &mk, Side::No, 10 * USDC, 21_567_719);
    assert_eq!((q.protocol_fee, q.lp_fee), (102_041, 102_041));
    let m = env.market(&mk);
    assert_eq!((m.y, m.n), (89_897_959, 111_465_678));
    assert_eq!(env.fee_vault_balance(), 102_041);
}

#[test]
fn share_zero_keeps_the_v04_numbers_and_an_empty_treasury() {
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 0, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 40 * USDC);
    let q = env.do_buy(&w, &mk, Side::Yes, 10 * USDC, 0);
    assert_eq!(
        (q.fee, q.protocol_fee, q.out),
        (200_000, 0, 18_726_909),
        "§3.1 numbers"
    );
    let q = env.do_sell(&w, &mk, Side::Yes, 5 * USDC, u64::MAX);
    assert_eq!(q.protocol_fee, 0);
    assert_eq!(env.fee_vault_balance(), 0);
}

#[test]
fn small_trades_protocol_fee_rounds_down_to_zero() {
    // fee = 1 unit (a ≤ 50 at fee 200): floor(1 · 2500 / 1e4) = 0 → everything stays in the pool.
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 2_500, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, USDC);
    let q = env.do_buy(&w, &mk, Side::Yes, 50, 0);
    assert_eq!((q.fee, q.protocol_fee, q.lp_fee), (1, 0, 1));
    // fee = 2 at share 5000: protocol 1.
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 5_000, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, USDC);
    let q = env.do_buy(&w, &mk, Side::Yes, 100, 0);
    assert_eq!((q.fee, q.protocol_fee, q.lp_fee), (2, 1, 1));
    assert_eq!(env.fee_vault_balance(), 1);
}

#[test]
fn each_share_and_fee_combination_keeps_every_invariant() {
    for fee in [MIN_FEE_BPS, 200, MAX_FEE_BPS] {
        for share in [0u16, 2_500, MAX_PROTOCOL_FEE_SHARE_BPS] {
            for p in [3_000u16, 7_000] {
                let (mut env, mk, _) = Env::with_seeded_market_share(fee, share, p, 100 * USDC);
                let w = env.new_wallet(&mk, 100 * USDC);
                let mut ledger = 0u64;
                let mut k = k_of(&env.market(&mk));
                for (i, a) in [3 * USDC, 1_234_567, 17, 40 * USDC].into_iter().enumerate() {
                    let side = if i % 2 == 0 { Side::Yes } else { Side::No };
                    if env.quote_buy_now(&mk, side, a).is_none() {
                        continue;
                    }
                    ledger += env.do_buy(&w, &mk, side, a, 0).protocol_fee;
                    let k2 = k_of(&env.market(&mk));
                    assert!(k2 >= k, "§8.3 fee {fee} share {share}");
                    k = k2;
                }
                for side in [Side::Yes, Side::No] {
                    let held = env.balance(&w.outcome(side));
                    let r = max_sell_out(&env.market(&mk), side, held);
                    if r > 0 {
                        ledger += env.do_sell(&w, &mk, side, r, held).protocol_fee;
                        let k2 = k_of(&env.market(&mk));
                        assert!(k2 >= k, "§8.3 fee {fee} share {share}");
                        k = k2;
                    }
                }
                assert_eq!(
                    env.fee_vault_balance(),
                    ledger,
                    "§8.12 fee {fee} share {share}"
                );
                // USDC conservation: wallet + vault + treasury + admin's seed.
                assert_eq!(
                    env.balance(&w.usdc) + env.balance(&mk.vault) + ledger,
                    200 * USDC,
                    "fee {fee} share {share} p {p}"
                );
            }
        }
    }
}

#[test]
fn market_keeps_the_share_it_was_created_with() {
    // §3: protocol_fee_share_bps is copied at create_market and never changed afterwards.
    let mut env = Env::ready_with(200, 5_000);
    let a = env.create_market_p(5_000);
    env.seed_market(&a, 100 * USDC);
    // Stand-in for a future Config update.
    let key = config_pda().0;
    let mut acc = env.account(&key);
    let mut c = <ConfigState as borsh::BorshDeserialize>::deserialize(&mut &acc.data[8..]).unwrap();
    c.protocol_fee_share_bps = 0;
    let enc = borsh::to_vec(&c).unwrap();
    acc.data[8..8 + enc.len()].copy_from_slice(&enc);
    env.svm.set_account(key, acc).unwrap();
    let b = env.create_market_p(5_000);
    env.seed_market(&b, 100 * USDC);
    assert_eq!(env.market(&a).protocol_fee_share_bps, 5_000);
    assert_eq!(env.market(&b).protocol_fee_share_bps, 0);
    let wa = env.new_wallet(&a, 10 * USDC);
    let wb = env.new_wallet(&b, 10 * USDC);
    let qa = env.do_buy(&wa, &a, Side::Yes, 10 * USDC, 0);
    assert_eq!(qa.protocol_fee, 100_000, "market A keeps share 5000");
    let qb = env.do_buy(&wb, &b, Side::Yes, 10 * USDC, 0);
    assert_eq!(qb.protocol_fee, 0, "market B has share 0");
    assert_eq!(env.fee_vault_balance(), 100_000);
}

#[test]
fn buy_and_sell_reject_a_wrong_fee_vault() {
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 2_500, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 20 * USDC);
    env.do_mint_set(&w, &mk, 5 * USDC);
    let fake_owned_by_config = env.create_token_account(env.usdc_mint, config_pda().0, 0);
    let attacker = Keypair::new().pubkey();
    let attacker_usdc = env.create_token_account(env.usdc_mint, attacker, 0);
    let other_mint = env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_mint = env.create_token_account(other_mint, config_pda().0, 0);
    for (name, fv) in [
        ("fake fee vault owned by config", fake_owned_by_config),
        ("attacker USDC account", attacker_usdc),
        ("fee vault of another mint", wrong_mint),
        ("the market vault", mk.vault),
        ("the user's own USDC", w.usdc),
    ] {
        for (is_buy, side) in [(true, Side::Yes), (false, Side::No)] {
            let mut a = TradeAccounts::new(&mk, &w, side);
            a.fee_vault = fv;
            let kp = w.kp.insecure_clone();
            let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
            let others = (
                env.balance(&fake_owned_by_config),
                env.balance(&attacker_usdc),
            );
            let r = if is_buy {
                env.buy_with(&a, side, USDC, 0, &[&kp])
            } else {
                env.sell_with(&a, side, USDC, u64::MAX, &[&kp])
            };
            assert_fails(
                &r,
                &ctx(&format!(
                    "{} with {name}",
                    if is_buy { "buy" } else { "sell" }
                )),
            );
            env.assert_unchanged(&mk, &w, &pool, &ws);
            assert_eq!(
                (
                    env.balance(&fake_owned_by_config),
                    env.balance(&attacker_usdc)
                ),
                others
            );
        }
    }
    env.do_buy(&w, &mk, Side::Yes, USDC, 0);
    env.do_sell(&w, &mk, Side::No, USDC, u64::MAX);
}

// ---- trading close (§4 gate table: add_liquidity, buy, sell need now < window_end) ----

#[test]
fn buy_sell_add_one_second_before_window_end_work_and_at_and_after_fail() {
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 2_500, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 50 * USDC);
    env.do_mint_set(&w, &mk, 10 * USDC);
    let end = env.market(&mk).window_end;
    env.warp_to(end - 1);
    env.do_buy(&w, &mk, Side::Yes, USDC, 0);
    env.do_sell(&w, &mk, Side::No, USDC, u64::MAX);
    env.do_add(&w, &mk, USDC, 0, u64::MAX, u64::MAX);
    for t in [end, end + 1, end + NO_DATA_TIMEOUT] {
        env.warp_to(t);
        let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
        assert_err(
            &env.try_buy(&w, &mk, Side::Yes, USDC, 0),
            "InvalidState",
            &ctx("buy at/after end"),
        );
        assert_err(
            &env.try_sell(&w, &mk, Side::No, USDC, u64::MAX),
            "InvalidState",
            &ctx("sell at/after end"),
        );
        assert_err(
            &env.try_add(&w, &mk, USDC, 0, u64::MAX, u64::MAX),
            "InvalidState",
            &ctx("add at/after end"),
        );
        env.assert_unchanged(&mk, &w, &pool, &ws);
    }
    // Exits stay open after the close.
    assert_ok(&env.try_merge_set_w(&w, &mk, USDC), "merge after close");
    let lp = env.balance(&w.lp);
    env.do_remove(&w, &mk, lp, 0, 0);
}

#[test]
fn buy_and_sell_while_paused_fail_paused_and_leave_treasury_unchanged() {
    let (mut env, mk, _) = Env::with_seeded_market_share(200, 5_000, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 20 * USDC);
    env.do_mint_set(&w, &mk, 5 * USDC);
    env.set_paused(true);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_buy(&w, &mk, Side::Yes, USDC, 0),
        "Paused",
        &ctx("buy paused"),
    );
    assert_err(
        &env.try_sell(&w, &mk, Side::Yes, USDC, u64::MAX),
        "Paused",
        &ctx("sell paused"),
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
    assert_eq!(env.fee_vault_balance(), 0);
    env.set_paused(false);
    env.do_buy(&w, &mk, Side::Yes, USDC, 0);
}
