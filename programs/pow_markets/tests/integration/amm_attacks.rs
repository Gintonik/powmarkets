//! SPEC v0.4 §3 / §7.3 / §8: sandwiches around `add_liquidity` (away from 50%, and audit H-1 toward
//! or through 50%), donations into the pool accounts and `lp_locked`, and buy-then-sell round trips.

use crate::common::*;

// ---- sandwich around add_liquidity, away from 50% (§3.3 "Add": min_shares catches it) ----

#[test]
fn sandwich_around_add_liquidity() {
    // v0.4: the front-run moves the price away from 50%, which cuts the shares, so `min_shares`
    // alone refuses the deposit. The old final assertion ("the attacker loses after an unguarded
    // add") is not a spec rule any more: §8.5(b) protects only a victim with all guards set. It is
    // replaced by: (1) the refused add changes nothing, and the attacker's exit is then a
    // single-actor sequence, where §8.5(a) applies; (2) the unguarded add gets exactly the
    // post-attack quote (no promise about the attacker).
    let (mut env, mk, _admin) = Env::with_seeded_market(200, 5_000, 100 * USDC);
    let victim = env.new_wallet(&mk, 100 * USDC);
    let attacker = env.new_wallet(&mk, 30 * USDC);
    let start = env.balance(&attacker.usdc);

    // The victim's client quotes before the attack.
    let q0 = env.quote_add_now(&mk, 50 * USDC).unwrap();
    // Front-run: the attacker buys YES, inflating max(y, n).
    let b = env.do_buy(&attacker, &mk, Side::Yes, 30 * USDC, 0);
    assert!(b.out > 0);
    let q1 = env.quote_add_now(&mk, 50 * USDC).unwrap();
    assert!(
        q1.shares < q0.shares,
        "test setup: the attack must cut the shares"
    );

    // With the pre-attack quote as min_shares (max_*_in off), the deposit is refused and nothing
    // moves. The same with all three guards from the pre-attack quote.
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&victim));
    assert_err(
        &env.try_add(&victim, &mk, 50 * USDC, q0.shares, u64::MAX, u64::MAX),
        "SlippageExceeded",
        "victim add with pre-attack min_shares",
    );
    env.assert_unchanged(&mk, &victim, &pool, &ws);
    assert_err(
        &env.try_add(&victim, &mk, 50 * USDC, q0.shares, q0.add_yes, q0.add_no),
        "SlippageExceeded",
        "victim add with all three pre-attack guards",
    );
    env.assert_unchanged(&mk, &victim, &pool, &ws);

    // Nobody else acted (both adds were refused): the attacker trading back alone cannot end with
    // more than it put in (§8.5 a); with a 2% fee the round trip costs it the fee (as in
    // `buy_then_sell_never_profits`).
    env.liquidate(&attacker, &mk);
    let end = env.balance(&attacker.usdc);
    assert!(end <= start, "§8.5(a): attacker {start} -> {end}");
    assert!(end < start, "fee > 0: the round trip must cost the fee");

    // A victim who turns the guards off gets exactly the quote at the current (attacked) reserves:
    // fewer shares than the pre-attack quote. §8.5(b) does not protect this case.
    let (mut env, mk, _admin) = Env::with_seeded_market(200, 5_000, 100 * USDC);
    let victim = env.new_wallet(&mk, 50 * USDC);
    let attacker = env.new_wallet(&mk, 30 * USDC);
    let q0 = env.quote_add_now(&mk, 50 * USDC).unwrap();
    env.do_buy(&attacker, &mk, Side::Yes, 30 * USDC, 0);
    let q1 = env.quote_add_now(&mk, 50 * USDC).unwrap();
    let got = env.do_add(&victim, &mk, 50 * USDC, 0, u64::MAX, u64::MAX);
    assert_eq!(got, q1);
    assert!(got.shares < q0.shares);
    env.check_invariants();
}

// ---- audit H-1: sandwich toward / through 50% (§3.3 "Add", §8.5 b) ----

/// One H-1 scenario. Fee 2%, seed 100 USDC at `p`, the victim pre-quotes a 1000 USDC add, the
/// attacker buys 57 USDC of `side` (moving the price toward and through 50%).
struct H1 {
    env: Env,
    mk: MarketKeys,
    victim: Wallet,
    attacker: Wallet,
    q0: AddLiquidityQuote,
    bought: u64,
}

const H1_DEPOSIT: u64 = 1_000 * USDC;
const H1_FRONT_RUN: u64 = 57_000_000;

fn h1_setup(p_bps: u16, side: Side) -> H1 {
    let (mut env, mk, _admin) = Env::with_seeded_market(200, p_bps, 100 * USDC);
    // Independent numbers (§3.3 seed): p = 3000 → y = L, n = floor(1e8 · 3000 / 7000);
    // p = 7000 is the mirror.
    let m = env.market(&mk);
    let (big, small) = (100_000_000, 42_857_142);
    let expect = if p_bps < 5_000 {
        (big, small)
    } else {
        (small, big)
    };
    assert_eq!(
        (m.y, m.n, m.total_shares),
        (expect.0, expect.1, 100_000_000)
    );
    let victim = env.new_wallet(&mk, H1_DEPOSIT);
    let attacker = env.new_wallet(&mk, H1_FRONT_RUN);

    // The victim's pre-trade quote: shares = 1e9, larger side 1e9, smaller ceil(1e9 · 42857142 / 1e8).
    let q0 = env.quote_add_now(&mk, H1_DEPOSIT).unwrap();
    let (q_big, q_small) = if p_bps < 5_000 {
        (q0.add_yes, q0.add_no)
    } else {
        (q0.add_no, q0.add_yes)
    };
    assert_eq!(
        (q0.shares, q_big, q_small),
        (1_000_000_000, 1_000_000_000, 428_571_420)
    );

    // Front-run: buy the larger-reserve side (the cheap one), moving the price through 50%.
    let b = env.do_buy(&attacker, &mk, side, H1_FRONT_RUN, 0);
    assert_eq!(b.out, 112_437_629, "front-run out");
    let m = env.market(&mk);
    let (s_r, o_r) = side_reserves(&m, side);
    assert_eq!(
        (s_r, o_r),
        (44_562_371, 99_857_142),
        "reserves after the front-run"
    );
    H1 {
        env,
        mk,
        victim,
        attacker,
        q0,
        bought: b.out,
    }
}

/// (a) / (c): all three guards from the pre-quote refuse the deposit, nothing changes.
fn h1_guarded(p_bps: u16, side: Side) {
    let mut h = h1_setup(p_bps, side);
    let (mk, q0) = (h.mk, h.q0);
    let q1 = h.env.quote_add_now(&mk, H1_DEPOSIT).unwrap();
    // min_shares alone does not catch this direction (§3.3): the shares went up.
    assert!(q1.shares >= q0.shares, "shares go up toward 50%");
    let (pool, ws) = (h.env.pool_snap(&mk), h.env.wallet_snap(&h.victim));
    assert_err(
        &h.env
            .try_add(&h.victim, &mk, H1_DEPOSIT, q0.shares, q0.add_yes, q0.add_no),
        "SlippageExceeded",
        &format!("H-1 p {p_bps}: all three guards from the pre-quote"),
    );
    h.env.assert_unchanged(&mk, &h.victim, &pool, &ws);
    // The guard that catches it is the one on the pre-trade smaller side (it became the larger).
    let (my, mn) = match side {
        Side::Yes => (u64::MAX, q0.add_no),
        Side::No => (q0.add_yes, u64::MAX),
    };
    assert_err(
        &h.env.try_add(&h.victim, &mk, H1_DEPOSIT, 0, my, mn),
        "SlippageExceeded",
        &format!("H-1 p {p_bps}: the smaller-side max_*_in alone"),
    );
    h.env.assert_unchanged(&mk, &h.victim, &pool, &ws);
    // The attacker, now alone, cannot profit (§8.5 a).
    let attacker = h.attacker;
    h.env.liquidate(&attacker, &mk);
    assert!(
        h.env.balance(&attacker.usdc) <= H1_FRONT_RUN,
        "§8.5(a) after the refused add"
    );
    h.env.check_invariants();
}

/// (b) / mirror: only `min_shares` set; the add passes and the attacker sells back at a profit of
/// 17_482_737. Allowed by §8.5(b) because the victim turned the max_*_in guards off.
fn h1_min_shares_only(p_bps: u16, side: Side) {
    let mut h = h1_setup(p_bps, side);
    let (mk, q0) = (h.mk, h.q0);
    let victim = h.victim;
    let got = h
        .env
        .do_add(&victim, &mk, H1_DEPOSIT, q0.shares, u64::MAX, u64::MAX);
    // Independent numbers: max = 99_857_142, shares = floor(1e9 · 1e8 / 99_857_142),
    // smaller side ceil(1e9 · 44_562_371 / 99_857_142).
    let (g_side, g_other) = match side {
        Side::Yes => (got.add_yes, got.add_no),
        Side::No => (got.add_no, got.add_yes),
    };
    assert_eq!(
        (got.shares, g_side, g_other),
        (1_001_430_623, 446_261_230, 1_000_000_000)
    );
    // Back-run: the attacker sells all 112_437_629 tokens for 74_482_737 USDC.
    let attacker = h.attacker;
    let q = h.env.do_sell(&attacker, &mk, side, 74_482_737, h.bought);
    assert_eq!(q.tokens_in, h.bought, "sells back exactly what it bought");
    assert_eq!(h.env.balance(&attacker.outcome(side)), 0);
    assert_eq!(h.env.balance(&attacker.outcome(side.other())), 0);
    let end = h.env.balance(&attacker.usdc);
    assert_eq!(end, H1_FRONT_RUN + 17_482_737, "attacker ends +17_482_737");
    h.env.check_invariants();
}

#[test]
fn h1_toward_half_all_guards_refuse_add_yes() {
    // (a) p = 3000, attacker buys YES.
    h1_guarded(3_000, Side::Yes);
}

#[test]
fn h1_toward_half_min_shares_only_is_sandwiched_yes() {
    // (b) Why the max_*_in guards exist: with min_shares only, the sandwich profits.
    h1_min_shares_only(3_000, Side::Yes);
}

#[test]
fn h1_toward_half_all_guards_refuse_add_no_mirror() {
    // (c) p = 7000, attacker buys NO.
    h1_guarded(7_000, Side::No);
}

#[test]
fn h1_toward_half_min_shares_only_is_sandwiched_no_mirror() {
    h1_min_shares_only(7_000, Side::No);
}

#[test]
fn h1_sandwich_sweep_with_all_guards_never_profits() {
    // (d) §8.5(b): with all three guards set from the pre-trade quote, either the add fails with
    // SlippageExceeded (nothing changed) or the attacker who sells everything back does not profit.
    // The outcome of the add is predicted from the post-front-run quote.
    let mut refused = 0;
    let mut passed = 0;
    for p in [3_000u16, 4_000, 5_000, 6_000, 7_000] {
        for front_run in [1_000u64, USDC, 20 * USDC, 57 * USDC] {
            for side in [Side::Yes, Side::No] {
                let c = format!("p {p}, front-run {front_run} {side:?}");
                let (mut env, mk, _admin) = Env::with_seeded_market(200, p, 100 * USDC);
                let victim = env.new_wallet(&mk, H1_DEPOSIT);
                let attacker = env.new_wallet(&mk, front_run);
                let q0 = env.quote_add_now(&mk, H1_DEPOSIT).unwrap();
                env.do_buy(&attacker, &mk, side, front_run, 0);
                let q1 = env.quote_add_now(&mk, H1_DEPOSIT).unwrap();
                let trips =
                    q1.shares < q0.shares || q1.add_yes > q0.add_yes || q1.add_no > q0.add_no;
                let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&victim));
                let r = env.try_add(&victim, &mk, H1_DEPOSIT, q0.shares, q0.add_yes, q0.add_no);
                if trips {
                    assert_err(&r, "SlippageExceeded", &c);
                    env.assert_unchanged(&mk, &victim, &pool, &ws);
                    refused += 1;
                } else {
                    assert_ok(&r, &c);
                    env.verify_add(&mk, &victim, &pool, &ws, H1_DEPOSIT);
                    env.check_invariants();
                    passed += 1;
                }
                env.liquidate(&attacker, &mk);
                let end = env.balance(&attacker.usdc);
                assert!(
                    end <= front_run,
                    "§8.5(b) {c}: attacker {front_run} -> {end} (add refused: {trips})"
                );
                env.check_invariants();
            }
        }
    }
    assert_eq!(refused + passed, 40);
    assert!(refused > 0, "the sweep must contain refused adds");
}

// ---- donations: direct SPL transfers never move the price (§3, §7.3) ----

#[test]
fn donations_do_not_change_reserves_or_quotes_and_are_lost() {
    let (mut env, mk, admin) = Env::with_seeded_market(200, 6_000, 100 * USDC);
    let donor = env.new_wallet(&mk, 30 * USDC);
    env.do_mint_set(&donor, &mk, 20 * USDC);
    let trader = env.new_wallet(&mk, 40 * USDC);

    let m0 = env.market(&mk);
    let quotes_before = (
        env.quote_buy_now(&mk, Side::Yes, 10 * USDC),
        env.quote_sell_now(&mk, Side::No, 5 * USDC),
        env.quote_add_now(&mk, 10 * USDC),
        env.quote_remove_now(&mk, 10 * USDC),
    );

    // Donate 5 YES, 3 NO and 4 USDC straight into pool_yes, pool_no and vault.
    let dkp = donor.kp.insecure_clone();
    env.spl_transfer(donor.yes, mk.pool_yes, &dkp, 5 * USDC);
    env.spl_transfer(donor.no, mk.pool_no, &dkp, 3 * USDC);
    env.spl_transfer(donor.usdc, mk.vault, &dkp, 4 * USDC);
    env.outside_actions = true;
    env.check_solvency_relaxed();

    assert_eq!(env.market(&mk), m0, "donations do not touch Market");
    let quotes_after = (
        env.quote_buy_now(&mk, Side::Yes, 10 * USDC),
        env.quote_sell_now(&mk, Side::No, 5 * USDC),
        env.quote_add_now(&mk, 10 * USDC),
        env.quote_remove_now(&mk, 10 * USDC),
    );
    assert_eq!(quotes_after, quotes_before);

    // Every instruction pays exactly the Market-based quote (verify_* compares balances and the
    // stored reserves against it), never the extra balance.
    env.do_buy(&trader, &mk, Side::Yes, 10 * USDC, 0);
    let held_yes = env.balance(&trader.yes);
    let r = max_sell_out(&env.market(&mk), Side::Yes, held_yes);
    env.do_sell(&trader, &mk, Side::Yes, r, held_yes);
    env.do_add(&trader, &mk, 10 * USDC, 0, u64::MAX, u64::MAX);
    env.do_buy(&trader, &mk, Side::No, 3 * USDC, 0);
    env.do_remove(&admin, &mk, 10 * USDC, 0, 0);
    env.do_remove(&trader, &mk, env.balance(&trader.lp), 0, 0);

    // The donation stays stuck in the accounts, above the tracked numbers.
    let m = env.market(&mk);
    assert_eq!(env.balance(&mk.pool_yes) - m.y, 5 * USDC);
    assert_eq!(env.balance(&mk.pool_no) - m.n, 3 * USDC);
    assert_eq!(env.balance(&mk.vault) - env.supply(&mk.yes_mint), 4 * USDC);

    // The donor ends with less than before: 6 USDC + 15 YES + 17 NO left, which merges to
    // 21 USDC plus whatever 2 NO sell for (< 2 USDC). The donation is gone.
    env.liquidate(&donor, &mk);
    let end = env.balance(&donor.usdc);
    assert!(
        end < 23 * USDC,
        "donor recovered part of the donation: {end}"
    );
    env.check_solvency_relaxed();
}

#[test]
fn holder_burning_own_lp_only_shrinks_supply() {
    let (mut env, mk, admin) = Env::with_seeded_market(200, 5_000, 100 * USDC);
    let akp = admin.kp.insecure_clone();
    let ix = spl_burn_ix(admin.lp, mk.lp_mint, admin.key(), 10 * USDC);
    assert_ok(&env.send(&[ix], &[&akp]), "holder burns own LP");
    env.outside_actions = true;
    env.check_solvency_relaxed();
    let m = env.market(&mk);
    assert_eq!(m.total_shares, 100 * USDC, "Market.total_shares unchanged");
    assert_eq!(env.supply(&mk.lp_mint), 90 * USDC);
    // Remaining shares are priced from Market.total_shares.
    env.do_remove(&admin, &mk, 40 * USDC, 0, 0);
}

#[test]
fn lp_gift_into_lp_locked_is_allowed_and_removes_still_work() {
    // §7.3 invariants: anyone can SPL-transfer LP into lp_locked (a gift to the pool). Afterwards only
    // `lp_locked ≥ MIN_LIQUIDITY` holds (the relaxed check), its balance never decreases, and the
    // other LPs can still remove everything they hold.
    let (mut env, mk, admin) = Env::with_seeded_market(200, 6_000, 100 * USDC);
    let bob = env.new_wallet(&mk, 20 * USDC);
    env.do_add(&bob, &mk, 20 * USDC, 0, u64::MAX, u64::MAX);
    let gift = 5_000;
    let akp = admin.kp.insecure_clone();
    env.spl_transfer(admin.lp, mk.lp_locked, &akp, gift);
    env.outside_actions = true;
    assert_eq!(env.balance(&mk.lp_locked), MIN_LIQUIDITY + gift);
    env.check_lp_locked(&mk, false);
    env.check_solvency_relaxed();
    let m = env.market(&mk);
    assert_eq!(
        env.supply(&mk.lp_mint),
        m.total_shares,
        "a transfer keeps LP supply"
    );

    // Trading continues; every remaining holder exits fully (do_remove checks every effect and the
    // relaxed invariants, including lp_locked unchanged).
    let t = env.new_wallet(&mk, 10 * USDC);
    env.do_buy(&t, &mk, Side::No, 10 * USDC, 0);
    let bob_lp = env.balance(&bob.lp);
    env.do_remove(&bob, &mk, bob_lp, 0, 0);
    let admin_lp = env.balance(&admin.lp);
    env.do_remove(&admin, &mk, admin_lp, 0, 0);
    let m = env.market(&mk);
    assert_eq!(
        m.total_shares,
        MIN_LIQUIDITY + gift,
        "only lp_locked remains"
    );
    assert_eq!(env.balance(&mk.lp_locked), MIN_LIQUIDITY + gift);
    assert!(m.y > 0 && m.n > 0);
    env.check_solvency_relaxed();
}

// ---- buy then sell never profits the trader (§8.5, §8.7) ----

#[test]
fn buy_then_sell_never_profits() {
    // (v0.5: fee 0 can no longer be configured; MIN_FEE_BPS replaces it, §7.4.)
    for fee in [MIN_FEE_BPS, 200, 1_000] {
        for p in [3_000u16, 5_000, 7_000] {
            let (mut env, mk, _) = Env::with_seeded_market(fee, p, 100 * USDC);
            let w = env.new_wallet(&mk, 200 * USDC);
            for (i, a) in [3, 1_001, USDC, 37 * USDC, 90 * USDC]
                .into_iter()
                .enumerate()
            {
                let side = if i % 2 == 0 { Side::Yes } else { Side::No };
                if env.quote_buy_now(&mk, side, a).is_none() {
                    continue;
                }
                let b = env.do_buy(&w, &mk, side, a, 0);
                let r = max_sell_out(&env.market(&mk), side, b.out);
                if r > 0 {
                    env.do_sell(&w, &mk, side, r, b.out);
                }
                assert!(r <= a, "fee {fee} p {p}: bought for {a}, sold for {r}");
                if fee > 0 {
                    assert!(r < a, "fee {fee} p {p}: a round trip must cost the fee");
                }
            }
            env.liquidate(&w, &mk);
            assert!(
                env.balance(&w.usdc) <= 200 * USDC,
                "fee {fee} p {p}: profit"
            );
        }
    }
}

#[test]
fn buy_and_sell_in_one_transaction_never_profits() {
    // (v0.5: minimum fee instead of fee 0, §7.4 "Test changes required".)
    let (mut env, mk, _) = Env::with_seeded_market(MIN_FEE_BPS, 5_000, 100 * USDC);
    let w = env.new_wallet(&mk, 10 * USDC);
    let a = 10 * USDC;
    let b = env.quote_buy_now(&mk, Side::No, a).unwrap();
    let after = with_side_reserves(
        &env.market(&mk),
        Side::No,
        b.new_reserve_bought,
        b.new_reserve_other,
    );
    let r = max_sell_out(&after, Side::No, b.out);
    let ta = TradeAccounts::new(&mk, &w, Side::No);
    let ixs = [
        buy_ix(&ta, Side::No, a, b.out),
        sell_ix(&ta, Side::No, r, b.out),
    ];
    let kp = w.kp.insecure_clone();
    assert_ok(&env.send(&ixs, &[&kp]), "buy + sell in one tx");
    assert!(env.balance(&w.usdc) <= 10 * USDC);
    env.check_invariants();
    // Selling one more unit than affordable in the same pattern fails atomically.
    let before = (env.pool_snap(&mk), env.wallet_snap(&w));
    let b = env.quote_buy_now(&mk, Side::No, a / 2).unwrap();
    let after = with_side_reserves(
        &env.market(&mk),
        Side::No,
        b.new_reserve_bought,
        b.new_reserve_other,
    );
    let held = env.balance(&w.no) + b.out;
    let r = max_sell_out(&after, Side::No, held);
    let ixs = [
        buy_ix(&ta, Side::No, a / 2, b.out),
        sell_ix(&ta, Side::No, r + 1, u64::MAX),
    ];
    assert_fails(&env.send(&ixs, &[&kp]), "over-sell rolls back the buy too");
    env.assert_unchanged(&mk, &w, &before.0, &before.1);
}
