//! Random multi-step sequences over `mint_set`, `merge_set`, `buy`, `sell`, `add_liquidity`,
//! `remove_liquidity` (and `set_paused`) with several wallets, including failing steps.
//!
//! Every step's outcome is predicted from SPEC §7.1 / §7.3 (exact error name, or exact effects via
//! the `verify_*` helpers). After every step: §8 invariant 1 (vault == YES supply == NO supply),
//! 2 (pool_yes == Market.y, pool_no == Market.n, LP supply == total_shares, lp_locked ==
//! MIN_LIQUIDITY), 3 (k never decreases across buy / sell / add), 9 (y > 0, n > 0,
//! total_shares >= MIN_LIQUIDITY) and 10 (reserves per share never decrease through add / remove).
//! Invariant 5 (a) is checked with an attacker wallet that starts with a fixed balance and is the
//! only actor against the seeded pool (no other user acts in between): after any sequence it can
//! never hold more USDC than it put in (no resolution in this step, so "plus winnings" is 0).
//! Invariant 5 (b) (sandwiches with all guards set) is in `amm_attacks.rs`. In the multi-wallet
//! sequences only conservation of USDC is asserted: §8.5 promises nothing to a user whose guards
//! are off or loose, so no per-wallet "no profit" check applies there.

use crate::common::*;

/// What the spec says a step must do.
enum Expect {
    Ok,
    Err(&'static str),
    /// An account-level failure (insufficient balance): "the transaction fails".
    Fails,
}

struct Seq {
    env: Env,
    mk: MarketKeys,
    paused: bool,
    log: Vec<String>,
}

impl Seq {
    fn new(fee_bps: u16, p_bps: u16, seed_amount: u64) -> (Self, Wallet) {
        let (env, mk, admin) = Env::with_seeded_market(fee_bps, p_bps, seed_amount);
        (
            Self {
                env,
                mk,
                paused: false,
                log: Vec::new(),
            },
            admin,
        )
    }

    fn ctx(&self, step: usize) -> String {
        let tail: Vec<_> = self.log.iter().rev().take(6).rev().cloned().collect();
        format!("step {step}; recent: {}", tail.join(" | "))
    }

    #[track_caller]
    fn check(&mut self, r: litesvm::types::TransactionResult, e: &Expect, step: usize) -> bool {
        let c = self.ctx(step);
        match e {
            Expect::Ok => {
                assert_ok(&r, &c);
                true
            }
            Expect::Err(name) => {
                assert_err(&r, name, &c);
                false
            }
            Expect::Fails => {
                assert_fails(&r, &c);
                false
            }
        }
    }

    /// An amount near `scale`, with the boundary values mixed in.
    fn amount(rng: &mut Rng, scale: u64, allow_zero: bool) -> u64 {
        match rng.range(0, 19) {
            0 if allow_zero => 0,
            0 | 1 => 1,
            2 => rng.range(2, 2_000),
            3 => u64::MAX,
            4 => scale.saturating_add(1),
            5 => scale,
            _ => rng.range(1, scale.max(1)),
        }
    }

    /// The spec's expectation given the first broken rule among the instruction's own checks
    /// (`primary`, `None` = all pass) and whether the wallet's balance is also too low. When the
    /// balance is short *and* another rule (other than `ZeroAmount`) is broken, two rules are broken
    /// at once and SPEC §7.1 leaves the reported error unspecified, so only "the transaction
    /// fails" is asserted.
    fn expect(primary: Option<&'static str>, short: bool) -> Expect {
        match (primary, short) {
            (None, false) => Expect::Ok,
            (None, true) => Expect::Fails,
            (Some("ZeroAmount"), _) => Expect::Err("ZeroAmount"),
            (Some(_), true) => Expect::Fails,
            (Some(e), false) => Expect::Err(e),
        }
    }

    /// One random step by wallet `w`. Panics on any spec violation.
    fn step(&mut self, w: &Wallet, rng: &mut Rng, step: usize, allow_pause: bool) {
        let mk = self.mk;
        let paused = self.paused;
        let pool = self.env.pool_snap(&mk);
        let ws = self.env.wallet_snap(w);
        let m = pool.market.clone();
        let op = rng.range(0, 99);
        // `Some(true)` = the step succeeded, `Some(false)` = rejected, `None` = admin action.
        let outcome: Option<bool> = match op {
            // buy
            0..=24 => {
                let side = rng.side();
                let a = Self::amount(rng, ws.usdc.max(10 * USDC), !paused);
                let q = buy_quote_of(&m, side, a);
                let min_out = match (rng.range(0, 5), q) {
                    (0, Some(q)) => q.out,
                    (1, Some(q)) => q.out + 1,
                    (2, _) => u64::MAX,
                    _ => 0,
                };
                let primary = if a == 0 {
                    Some("ZeroAmount")
                } else if paused {
                    Some("Paused")
                } else {
                    match q {
                        None => Some("QuoteFailed"),
                        Some(q) if min_out > q.out => Some("SlippageExceeded"),
                        Some(_) => None,
                    }
                };
                let e = Self::expect(primary, ws.usdc < a);
                self.log.push(format!("buy({side:?}, {a}, {min_out})"));
                let r = self.env.try_buy(w, &mk, side, a, min_out);
                let ok = self.check(r, &e, step);
                if ok {
                    self.env.verify_buy(&mk, w, &pool, &ws, side, a);
                }
                Some(ok)
            }
            // sell
            25..=49 => {
                let side = rng.side();
                let held = match side {
                    Side::Yes => ws.yes,
                    Side::No => ws.no,
                };
                let best = max_sell_out(&m, side, held);
                let r_out = Self::amount(rng, best.max(USDC), !paused);
                let q = sell_quote_of(&m, side, r_out);
                let max_in = match (rng.range(0, 5), q) {
                    (0, Some(q)) => q.tokens_in,
                    (1, Some(q)) => q.tokens_in - 1,
                    (2, _) => 0,
                    _ => u64::MAX,
                };
                let primary = if r_out == 0 {
                    Some("ZeroAmount")
                } else if paused {
                    Some("Paused")
                } else {
                    match q {
                        None => Some("QuoteFailed"),
                        Some(q) if q.tokens_in > max_in => Some("SlippageExceeded"),
                        Some(_) => None,
                    }
                };
                // Without a quote there is no token amount to be short of; with one, the
                // instruction needs `tokens_in` side tokens.
                let short = q.is_some_and(|q| held < q.tokens_in);
                let e = Self::expect(primary, short);
                self.log.push(format!("sell({side:?}, {r_out}, {max_in})"));
                let r = self.env.try_sell(w, &mk, side, r_out, max_in);
                let ok = self.check(r, &e, step);
                if ok {
                    self.env.verify_sell(&mk, w, &pool, &ws, side, r_out);
                }
                Some(ok)
            }
            // add_liquidity
            50..=61 => {
                let a = Self::amount(rng, ws.usdc.max(USDC), !paused);
                let q = quote_add_liquidity(a, m.y, m.n, m.total_shares);
                let min_shares = match (rng.range(0, 4), q) {
                    (0, Some(q)) => q.shares,
                    (1, Some(q)) => q.shares + 1,
                    _ => 0,
                };
                let primary = if a == 0 {
                    Some("ZeroAmount")
                } else if paused {
                    Some("Paused")
                } else {
                    match q {
                        None => Some("QuoteFailed"),
                        Some(q) if min_shares > q.shares => Some("SlippageExceeded"),
                        Some(_) => None,
                    }
                };
                let e = Self::expect(primary, ws.usdc < a);
                self.log.push(format!("add({a}, {min_shares})"));
                let r = self.env.try_add(w, &mk, a, min_shares, u64::MAX, u64::MAX);
                let ok = self.check(r, &e, step);
                if ok {
                    self.env.verify_add(&mk, w, &pool, &ws, a);
                }
                Some(ok)
            }
            // remove_liquidity (open while paused)
            62..=73 => {
                let s_ = Self::amount(rng, ws.lp.max(1), true);
                let q = quote_remove_liquidity(s_, m.y, m.n, m.total_shares);
                let (min_y, min_n) = match (rng.range(0, 5), q) {
                    (0, Some(q)) => (q.yes_out, q.no_out),
                    (1, Some(q)) => (q.yes_out + 1, 0),
                    (2, Some(q)) => (0, q.no_out + 1),
                    _ => (0, 0),
                };
                let primary = if s_ == 0 {
                    Some("ZeroAmount")
                } else {
                    match q {
                        None => Some("QuoteFailed"),
                        Some(q) if q.yes_out < min_y || q.no_out < min_n => {
                            Some("SlippageExceeded")
                        }
                        Some(_) => None,
                    }
                };
                let e = Self::expect(primary, ws.lp < s_);
                self.log.push(format!("remove({s_}, {min_y}, {min_n})"));
                let r = self.env.try_remove(w, &mk, s_, min_y, min_n);
                let ok = self.check(r, &e, step);
                if ok {
                    self.env.verify_remove(&mk, w, &pool, &ws, s_);
                }
                Some(ok)
            }
            // mint_set
            74..=83 => {
                let a = Self::amount(rng, ws.usdc.max(USDC), !paused);
                let primary = if a == 0 {
                    Some("ZeroAmount")
                } else if paused {
                    Some("Paused")
                } else {
                    None
                };
                let e = Self::expect(primary, ws.usdc < a);
                self.log.push(format!("mint_set({a})"));
                let r = self.env.try_mint_set_w(w, &mk, a);
                let ok = self.check(r, &e, step);
                if ok {
                    let aw = self.env.wallet_snap(w);
                    assert_eq!(
                        (aw.usdc, aw.yes, aw.no),
                        (ws.usdc - a, ws.yes + a, ws.no + a)
                    );
                    assert_eq!(self.env.market(&mk), m, "mint_set leaves Market unchanged");
                }
                Some(ok)
            }
            // merge_set (open while paused)
            84..=95 => {
                let pairs = ws.yes.min(ws.no);
                let a = Self::amount(rng, pairs.max(1), true);
                let primary = if a == 0 { Some("ZeroAmount") } else { None };
                let e = Self::expect(primary, pairs < a);
                self.log.push(format!("merge_set({a})"));
                let r = self.env.try_merge_set_w(w, &mk, a);
                let ok = self.check(r, &e, step);
                if ok {
                    let aw = self.env.wallet_snap(w);
                    assert_eq!(
                        (aw.usdc, aw.yes, aw.no),
                        (ws.usdc + a, ws.yes - a, ws.no - a)
                    );
                    assert_eq!(self.env.market(&mk), m, "merge_set leaves Market unchanged");
                }
                Some(ok)
            }
            // pause toggle
            _ => {
                if allow_pause {
                    self.paused = !self.paused;
                    self.log.push(format!("set_paused({})", self.paused));
                    self.env.set_paused(self.paused);
                } else {
                    self.log.push("noop".into());
                }
                None
            }
        };
        if outcome == Some(false) {
            // A rejected step changes nothing.
            self.env.assert_unchanged(&mk, w, &pool, &ws);
        }
        self.env.check_invariants();
        let m2 = self.env.market(&mk);
        if matches!(op, 0..=61) {
            assert!(
                k_of(&m2) >= k_of(&m),
                "§8.3 k decreased: {}",
                self.ctx(step)
            );
        }
        if matches!(op, 50..=73) {
            assert_per_share_not_decreased(&m, &m2, &self.ctx(step));
        }
    }
}

fn usdc_total(env: &Env, mk: &MarketKeys, wallets: &[&Wallet]) -> u128 {
    // v0.5: the protocol treasury is part of the closed system (0 here: protocol share 0).
    u128::from(env.balance(&mk.vault))
        + u128::from(env.fee_vault_balance())
        + wallets
            .iter()
            .map(|w| u128::from(env.balance(&w.usdc)))
            .sum::<u128>()
}

#[test]
fn random_multi_wallet_sequences() {
    // (rng seed, fee, opening p, steps): ~240 steps in total.
    for (seed, fee, p, steps) in [
        (0x5eed_0001u64, 200u16, 6_000u16, 80usize),
        // (v0.5: minimum fee instead of fee 0, §7.4 "Test changes required".)
        (0x5eed_0002, MIN_FEE_BPS, 3_000, 80),
        (0x5eed_0003, 1_000, 7_000, 80),
    ] {
        let (mut seq, admin) = Seq::new(fee, p, 100 * USDC);
        let mk = seq.mk;
        let mut rng = Rng(seed);
        let mut wallets = vec![admin];
        for _ in 0..3 {
            let w = seq.env.new_wallet(&mk, 200 * USDC);
            wallets.push(w);
        }
        let refs: Vec<&Wallet> = wallets.iter().collect();
        let total0 = usdc_total(&seq.env, &mk, &refs);
        for step in 0..steps {
            let w = &wallets[rng.range(0, wallets.len() as u64 - 1) as usize];
            seq.step(w, &mut rng, step, true);
            assert_eq!(
                usdc_total(&seq.env, &mk, &refs),
                total0,
                "seed {seed:#x}: USDC conservation, {}",
                seq.ctx(step)
            );
        }
        // Window ends: trading stops, exits stay open.
        if seq.paused {
            seq.env.set_paused(false);
        }
        let end = seq.env.market(&mk).window_end;
        seq.env.warp_to(end);
        // A fresh wallet with USDC and sets, so only the window rule is broken (mint_set
        // ignores the clock, so it can still mint after the warp).
        let late = seq.env.new_wallet(&mk, 2 * USDC);
        seq.env.do_mint_set(&late, &mk, USDC);
        let (pool, ws) = (seq.env.pool_snap(&mk), seq.env.wallet_snap(&late));
        assert_err(
            &seq.env.try_buy(&late, &mk, Side::Yes, 1_000, 0),
            "InvalidState",
            "buy after window_end",
        );
        assert_err(
            &seq.env.try_add(&late, &mk, 1_000, 0, u64::MAX, u64::MAX),
            "InvalidState",
            "add after window_end",
        );
        assert_err(
            &seq.env.try_sell(&late, &mk, Side::No, 1_000, u64::MAX),
            "InvalidState",
            "sell after window_end",
        );
        seq.env.assert_unchanged(&mk, &late, &pool, &ws);
        seq.env.liquidate(&late, &mk);
        assert_eq!(
            seq.env.balance(&late.usdc),
            2 * USDC,
            "late wallet merges back"
        );
        for w in &wallets {
            seq.env.liquidate(w, &mk);
        }
        // Everyone has left except the locked shares and LP dust whose remove quote is (0, 0).
        let mut dust = 0;
        for w in &wallets {
            let lp = seq.env.balance(&w.lp);
            if lp > 0 {
                assert!(
                    seq.env.quote_remove_now(&mk, lp).is_none(),
                    "LP left behind"
                );
                dust += lp;
            }
        }
        assert_eq!(seq.env.market(&mk).total_shares, MIN_LIQUIDITY + dust);
        seq.env.check_invariants();
        assert_eq!(usdc_total(&seq.env, &mk, &refs), total0);
    }
}

#[test]
fn attacker_alone_never_profits() {
    // §8 invariant 5 (a): a single actor (fixed starting balance, the only actor after the admin's
    // seed, nobody acting in between) tries random sequences of every operation, then sells /
    // merges / removes everything. It must not extract more USDC than it put in (no winnings
    // without resolution).
    for (seed, fee, p) in [
        (0xa77a_c001u64, 200u16, 5_000u16),
        (0xa77a_c002, MIN_FEE_BPS, 3_000),
        (0xa77a_c003, 1_000, 7_000),
    ] {
        let (mut seq, _admin) = Seq::new(fee, p, 100 * USDC);
        let mk = seq.mk;
        let attacker = seq.env.new_wallet(&mk, 50 * USDC);
        let start = seq.env.balance(&attacker.usdc);
        let mut rng = Rng(seed);
        for step in 0..40 {
            seq.step(&attacker, &mut rng, step, false);
        }
        seq.env.liquidate(&attacker, &mk);
        let end = seq.env.balance(&attacker.usdc);
        assert!(
            end <= start,
            "seed {seed:#x} fee {fee} p {p}: attacker turned {start} into {end}; {}",
            seq.ctx(40)
        );
        seq.env.check_invariants();
    }
}

#[test]
fn repeated_add_remove_round_trips_keep_per_share_reserves() {
    // §8 invariant 10 under a random walk of adds and immediate removes by one LP.
    let (mut seq, _admin) = Seq::new(200, 6_000, 100 * USDC);
    let mk = seq.mk;
    let w = seq.env.new_wallet(&mk, 500 * USDC);
    let t = seq.env.new_wallet(&mk, 100 * USDC);
    let mut rng = Rng(0x10_0001);
    for _ in 0..12 {
        let side = rng.side();
        let a = rng.range(1, 5 * USDC);
        if seq.env.quote_buy_now(&mk, side, a).is_some() {
            seq.env.do_buy(&t, &mk, side, a, 0);
        }
        let l = rng.range(MIN_LIQUIDITY, 40 * USDC);
        let Some(_) = seq.env.quote_add_now(&mk, l) else {
            continue;
        };
        let q = seq.env.do_add(&w, &mk, l, 0, u64::MAX, u64::MAX);
        let r = seq.env.do_remove(&w, &mk, q.shares, 0, 0);
        assert!(
            r.yes_out <= q.add_yes && r.no_out <= q.add_no,
            "§8.10 round trip returned more"
        );
    }
    seq.env.liquidate(&w, &mk);
    assert!(seq.env.balance(&w.usdc) <= 500 * USDC);
}
