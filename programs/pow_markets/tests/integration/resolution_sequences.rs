//! Random multi-step sequences over the whole v0.5 lifecycle: buy / sell / add / remove / mint /
//! merge, clock warps, propose / dispute / admin_resolve / finalize / void_market, redeem,
//! withdraw_treasury and pause, by several wallets including an attacker (who also tries admin-only
//! and oracle-only actions). v0.6: void_stale_dispute (anyone) and the ruling timeout of
//! admin_resolve (§7.5), with clock warps to `disputed_at + RULING_TIMEOUT` and one second after.
//! v0.13: void_stale_dispute settles at the proposal and forfeits the bond to the treasury.
//!
//! Every step's outcome is predicted from SPEC v0.6 (§4 gate table, §5, §7.3, §7.4, §7.5): exact error
//! when exactly one rule is broken, "fails" when several are (unspecified which, §7.1), success
//! otherwise; successes are checked against the spec's effects. After **every** step:
//! - §8.1 / §8.2 / §8.4 / §8.6 / §8.9 / §8.11 / §8.13 via `Env::check_invariants` (vault == YES ==
//!   NO supply until finalisation, vault covers the redeemable value after, pools == reserves,
//!   parameters byte-identical, bond escrow exactly the bond while disputed, outcome None until
//!   Finalized);
//! - §8.3: k non-decreasing across buy / sell / add; resolution instructions never change y, n,
//!   total_shares;
//! - §8.6: only §4 transitions, Finalized terminal, outcome never changes, nonce never decreases;
//! - §8.12: fee vault == Σ protocol fees + Σ forfeited bonds (upheld by admin_resolve or settled by
//!   void_stale_dispute, v0.13) − Σ withdrawals (independent ledger);
//! - every wallet's USDC == an independent ledger of what the spec says it paid and received.
//!
//! At the end everything is resolved and redeemed: USDC is conserved, total payouts never exceed
//! deposits, and (single-actor runs, §8.5 a) the attacker never took out more than it put in apart
//! from its redeem winnings.

use crate::common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;

enum Expect {
    Ok,
    Err(&'static str),
    Fails,
}

/// First-broken-rule prediction: `early` = the instruction's numbered checks that are broken (in
/// order), `late` = a quote / slippage error that is only reached when every early check passes,
/// `short` = the wallet lacks the tokens. More than one broken rule → only "fails" (§7.1).
fn expect(early: &[&'static str], late: Option<&'static str>, short: bool) -> Expect {
    match (early.len(), late, short) {
        (0, None, false) => Expect::Ok,
        (0, None, true) => Expect::Fails,
        (0, Some(e), false) => Expect::Err(e),
        (0, Some(_), true) => Expect::Fails,
        (1, _, false) => Expect::Err(early[0]),
        _ => Expect::Fails,
    }
}

struct Actor {
    w: Wallet,
    /// Independent ledger of the wallet's USDC balance.
    usdc: u64,
    /// USDC the wallet put into the program (buy, mint_set, add_liquidity, seed, dispute bond).
    put_in: u128,
    /// USDC it got back other than redeem winnings (sell, merge_set, returned bond, withdrawals).
    taken_out: u128,
    /// Redeem payouts.
    winnings: u128,
}

struct Seq {
    env: Env,
    mk: MarketKeys,
    actors: Vec<Actor>,
    /// Index of the admin (seeder) and of the attacker in `actors`.
    admin: usize,
    attacker: usize,
    paused: bool,
    treasury: u64,
    log: Vec<String>,
    prev: MarketState,
    /// The finalising instruction that succeeded in the current step, if any (§8.14 check).
    finalised_by: Option<&'static str>,
}

const STEPS_PER_RUN: usize = 70;

impl Seq {
    /// Default v0.5 deployment with `fee` / `share`, one market at `p`, seeded with 100 USDC by the
    /// admin (who keeps 50 USDC for disputes), plus `users` wallets with 200 USDC and an attacker
    /// with 100 USDC.
    fn new(fee: u16, share: u16, p: u16, users: usize) -> Self {
        let mut env = Env::ready_with(fee, share);
        let mk = env.create_market_p(p);
        let admin = env.admin_wallet(&mk, 150 * USDC);
        assert_ok(&env.try_seed(&admin, &mk, 100 * USDC), "seed");
        env.check_invariants();
        let mut actors = vec![Actor {
            w: admin,
            usdc: 50 * USDC,
            put_in: 100 * u128::from(USDC),
            taken_out: 0,
            winnings: 0,
        }];
        for _ in 0..users {
            let w = env.new_wallet(&mk, 200 * USDC);
            actors.push(Actor {
                w,
                usdc: 200 * USDC,
                put_in: 0,
                taken_out: 0,
                winnings: 0,
            });
        }
        let w = env.new_wallet(&mk, 100 * USDC);
        actors.push(Actor {
            w,
            usdc: 100 * USDC,
            put_in: 0,
            taken_out: 0,
            winnings: 0,
        });
        let attacker = actors.len() - 1;
        let prev = env.market(&mk);
        Self {
            env,
            mk,
            actors,
            admin: 0,
            attacker,
            paused: false,
            treasury: 0,
            log: vec![],
            prev,
            finalised_by: None,
        }
    }

    fn ctx(&self, step: usize) -> String {
        let tail: Vec<_> = self.log.iter().rev().take(8).rev().cloned().collect();
        format!("step {step}; recent: {}", tail.join(" | "))
    }

    #[track_caller]
    fn check(&self, r: &TransactionResult, e: &Expect, step: usize) -> bool {
        let c = self.ctx(step);
        match e {
            Expect::Ok => {
                assert_ok(r, &c);
                true
            }
            Expect::Err(name) => {
                assert_err(r, name, &c);
                false
            }
            Expect::Fails => {
                assert_fails(r, &c);
                false
            }
        }
    }

    fn amount(rng: &mut Rng, scale: u64) -> u64 {
        match rng.range(0, 19) {
            0 => 0,
            1 => 1,
            2 => rng.range(2, 2_000),
            3 => scale.saturating_add(1),
            4 => scale,
            _ => rng.range(1, scale.max(1)),
        }
    }

    fn pick(&self, rng: &mut Rng) -> usize {
        rng.range(0, self.actors.len() as u64 - 1) as usize
    }

    fn trading_open(&self, m: &MarketState) -> bool {
        m.status == MarketStatus::Trading && self.env.now() < m.window_end
    }

    /// One random step; `only` restricts the acting wallet (single-actor runs).
    fn step(&mut self, rng: &mut Rng, step: usize, only: Option<usize>) {
        let mk = self.mk;
        let m = self.env.market(&mk);
        let now = self.env.now();
        let paused = self.paused;
        let i = only.unwrap_or_else(|| self.pick(rng));
        let w = self.actors[i].w.clone_wallet();
        let pool = self.env.pool_snap(&mk);
        let ws = self.env.wallet_snap(&w);
        let state_trade = !self.trading_open(&m);
        // 0..=99 as in v0.5; 100..=104 = void_stale_dispute (v0.6).
        let op = rng.range(0, 104);
        // (succeeded, is_resolution_instruction)
        let mut resolution = false;
        let ok: Option<bool> = match op {
            // ---- buy ----
            0..=13 => {
                let side = rng.side();
                let a = Self::amount(rng, ws.usdc.max(10 * USDC));
                let q = buy_quote_of(&m, side, a);
                let min_out = match (rng.range(0, 4), q) {
                    (0, Some(q)) => q.out,
                    (1, Some(q)) => q.out + 1,
                    _ => 0,
                };
                let mut early = vec![];
                if a == 0 {
                    early.push("ZeroAmount");
                }
                if paused {
                    early.push("Paused");
                }
                if state_trade {
                    early.push("InvalidState");
                }
                let late = match q {
                    None => Some("QuoteFailed"),
                    Some(q) if min_out > q.out => Some("SlippageExceeded"),
                    _ => None,
                };
                let e = expect(&early, late, ws.usdc < a);
                self.log.push(format!("#{i} buy({side:?}, {a}, {min_out})"));
                let r = self.env.try_buy(&w, &mk, side, a, min_out);
                let ok = self.check(&r, &e, step);
                if ok {
                    let q = self.env.verify_buy(&mk, &w, &pool, &ws, side, a);
                    self.treasury += q.protocol_fee;
                    let act = &mut self.actors[i];
                    act.usdc -= a;
                    act.put_in += u128::from(a);
                }
                Some(ok)
            }
            // ---- sell ----
            14..=25 => {
                let side = rng.side();
                let held = match side {
                    Side::Yes => ws.yes,
                    Side::No => ws.no,
                };
                let best = if m.y > 0 {
                    max_sell_out(&m, side, held)
                } else {
                    0
                };
                let r_out = Self::amount(rng, best.max(USDC));
                let q = sell_quote_of(&m, side, r_out);
                let max_in = match (rng.range(0, 4), q) {
                    (0, Some(q)) => q.tokens_in,
                    (1, Some(q)) => q.tokens_in - 1,
                    _ => u64::MAX,
                };
                let mut early = vec![];
                if r_out == 0 {
                    early.push("ZeroAmount");
                }
                if paused {
                    early.push("Paused");
                }
                if state_trade {
                    early.push("InvalidState");
                }
                let late = match q {
                    None => Some("QuoteFailed"),
                    Some(q) if q.tokens_in > max_in => Some("SlippageExceeded"),
                    _ => None,
                };
                let short = q.is_some_and(|q| held < q.tokens_in);
                let e = expect(&early, late, short);
                self.log
                    .push(format!("#{i} sell({side:?}, {r_out}, {max_in})"));
                let r = self.env.try_sell(&w, &mk, side, r_out, max_in);
                let ok = self.check(&r, &e, step);
                if ok {
                    let q = self.env.verify_sell(&mk, &w, &pool, &ws, side, r_out);
                    self.treasury += q.protocol_fee;
                    let act = &mut self.actors[i];
                    act.usdc += r_out;
                    act.taken_out += u128::from(r_out);
                }
                Some(ok)
            }
            // ---- add_liquidity ----
            26..=31 => {
                let a = Self::amount(rng, ws.usdc.max(USDC));
                let q = quote_add_liquidity(a, m.y, m.n, m.total_shares);
                let mut early = vec![];
                if a == 0 {
                    early.push("ZeroAmount");
                }
                if paused {
                    early.push("Paused");
                }
                if state_trade {
                    early.push("InvalidState");
                }
                let late = if q.is_none() {
                    Some("QuoteFailed")
                } else {
                    None
                };
                let e = expect(&early, late, ws.usdc < a);
                self.log.push(format!("#{i} add({a})"));
                let r = self.env.try_add(&w, &mk, a, 0, u64::MAX, u64::MAX);
                let ok = self.check(&r, &e, step);
                if ok {
                    self.env.verify_add(&mk, &w, &pool, &ws, a);
                    let act = &mut self.actors[i];
                    act.usdc -= a;
                    act.put_in += u128::from(a);
                }
                Some(ok)
            }
            // ---- remove_liquidity (any status but Created, paused, after the window) ----
            32..=37 => {
                let s_ = Self::amount(rng, ws.lp.max(1));
                let q = quote_remove_liquidity(s_, m.y, m.n, m.total_shares);
                let early: Vec<&str> = if s_ == 0 { vec!["ZeroAmount"] } else { vec![] };
                let late = if q.is_none() {
                    Some("QuoteFailed")
                } else {
                    None
                };
                let e = expect(&early, late, ws.lp < s_);
                self.log.push(format!("#{i} remove({s_})"));
                let r = self.env.try_remove(&w, &mk, s_, 0, 0);
                let ok = self.check(&r, &e, step);
                if ok {
                    self.env.verify_remove(&mk, &w, &pool, &ws, s_);
                }
                Some(ok)
            }
            // ---- mint_set ----
            38..=42 => {
                let a = Self::amount(rng, ws.usdc.max(USDC));
                let mut early = vec![];
                if a == 0 {
                    early.push("ZeroAmount");
                }
                if paused {
                    early.push("Paused");
                }
                if !matches!(m.status, MarketStatus::Created | MarketStatus::Trading) {
                    early.push("InvalidState");
                }
                let e = expect(&early, None, ws.usdc < a);
                self.log.push(format!("#{i} mint_set({a})"));
                let r = self.env.try_mint_set_w(&w, &mk, a);
                let ok = self.check(&r, &e, step);
                if ok {
                    let aw = self.env.wallet_snap(&w);
                    assert_eq!(
                        (aw.yes, aw.no),
                        (ws.yes + a, ws.no + a),
                        "{}",
                        self.ctx(step)
                    );
                    let act = &mut self.actors[i];
                    act.usdc -= a;
                    act.put_in += u128::from(a);
                }
                Some(ok)
            }
            // ---- merge_set (everything but Finalized, also paused) ----
            43..=47 => {
                let pairs = ws.yes.min(ws.no);
                let a = Self::amount(rng, pairs.max(1));
                let mut early = vec![];
                if a == 0 {
                    early.push("ZeroAmount");
                }
                if m.status == MarketStatus::Finalized {
                    early.push("InvalidState");
                }
                let e = expect(&early, None, pairs < a);
                self.log.push(format!("#{i} merge_set({a})"));
                let r = self.env.try_merge_set_w(&w, &mk, a);
                let ok = self.check(&r, &e, step);
                if ok {
                    let aw = self.env.wallet_snap(&w);
                    assert_eq!(
                        (aw.yes, aw.no),
                        (ws.yes - a, ws.no - a),
                        "{}",
                        self.ctx(step)
                    );
                    let act = &mut self.actors[i];
                    act.usdc += a;
                    act.taken_out += u128::from(a);
                }
                Some(ok)
            }
            // ---- clock warp (forward only) ----
            48..=55 => {
                let end = m.window_end;
                let ruling = m.disputed_at + RULING_TIMEOUT;
                let target = match rng.range(0, 11) {
                    0 => now + rng.range(1, 3_600) as i64,
                    1 => end - 1,
                    2 => end,
                    3 if m.dispute_deadline > 0 => m.dispute_deadline - 1,
                    4 if m.dispute_deadline > 0 => m.dispute_deadline,
                    5 => end + NO_DATA_TIMEOUT - 1,
                    6 => end + NO_DATA_TIMEOUT,
                    // v0.6 §7.5: the ruling deadline itself and one second after it.
                    8 if m.disputed_at > 0 => ruling,
                    9 if m.disputed_at > 0 => ruling + 1,
                    _ => now + rng.range(3_600, DAY as u64) as i64,
                };
                let t = target.max(now);
                self.log.push(format!("warp(+{})", t - now));
                self.env.warp_to(t);
                None
            }
            // ---- propose_resolution (anyone) ----
            56..=62 => {
                resolution = true;
                let kind = rng.range(0, 6);
                let nonce = rng.range(1, u64::MAX / 2);
                let thr = m.threshold_mm;
                let (report, signers, rule): (Report, Vec<Keypair>, Option<&'static str>) =
                    match kind {
                        0 | 1 => {
                            let v = thr + rng.range(0, 100) as u32;
                            (
                                self.env.report(&mk, OUTCOME_YES, v, now, nonce),
                                vec![oracle_keypair(0), oracle_keypair(1)],
                                None,
                            )
                        }
                        2 | 3 => {
                            let v = rng.range(0, u64::from(thr) - 1) as u32;
                            let r = self.env.report(&mk, OUTCOME_NO, v, m.window_end, nonce);
                            // observed_until = window_end must be <= now (else InvalidReport).
                            let rule = if m.window_end > now {
                                Some("InvalidReport")
                            } else {
                                None
                            };
                            (r, vec![oracle_keypair(2), oracle_keypair(0)], rule)
                        }
                        4 => {
                            let v = rng.range(0, u64::from(thr) - 1) as u32;
                            (
                                self.env.report(&mk, OUTCOME_YES, v, now, nonce),
                                vec![oracle_keypair(0), oracle_keypair(1)],
                                Some("OutcomeNotAllowed"),
                            )
                        }
                        5 => (
                            self.env.report(&mk, OUTCOME_YES, thr, now, nonce),
                            vec![oracle_keypair(1)],
                            Some("NotEnoughSigners"),
                        ),
                        _ => (
                            self.env.report(&mk, OUTCOME_YES, thr, now, nonce),
                            vec![
                                oracle_keypair(0),
                                self.actors[self.attacker].w.kp.insecure_clone(),
                            ],
                            Some("UnknownSigner"),
                        ),
                    };
                let mut early = vec![];
                if m.status != MarketStatus::Trading {
                    early.push("InvalidState");
                }
                // v0.5 §7.4 check 2 (audit L-1).
                if now >= m.window_end + NO_DATA_TIMEOUT {
                    early.push("ReportTooLate");
                }
                if nonce <= m.last_report_nonce {
                    early.push("StaleReport");
                }
                if let Some(rule) = rule {
                    early.push(rule);
                }
                let e = expect(&early, None, false);
                self.log.push(format!("#{i} propose(kind {kind})"));
                let b = report.to_bytes();
                let refs: Vec<&Keypair> = signers.iter().collect();
                let proposer = w.kp.insecure_clone();
                let a = ProposeAccounts::new(proposer.pubkey(), &mk);
                let r = self.env.send_propose(
                    &proposer,
                    &a,
                    &b,
                    vec![ed25519_ix_shared(&refs, &b)],
                    vec![],
                );
                let ok = self.check(&r, &e, step);
                if ok {
                    self.env.verify_proposed(&mk, &pool, &report);
                }
                Some(ok)
            }
            // ---- dispute (anyone) ----
            63..=67 => {
                resolution = true;
                let mut early = vec![];
                if m.status != MarketStatus::Proposed {
                    early.push("InvalidState");
                }
                if now >= m.dispute_deadline {
                    early.push("DisputeWindowClosed");
                }
                let e = expect(&early, None, ws.usdc < m.dispute_bond);
                self.log.push(format!("#{i} dispute"));
                let r = self.env.try_dispute(&w, &mk);
                let ok = self.check(&r, &e, step);
                if ok {
                    assert_eq!(self.env.balance(&w.usdc), ws.usdc - m.dispute_bond);
                    let act = &mut self.actors[i];
                    act.usdc -= m.dispute_bond;
                    act.put_in += u128::from(m.dispute_bond);
                }
                Some(ok)
            }
            // ---- admin_resolve (the admin, or the attacker trying) ----
            68..=72 => {
                resolution = true;
                let o = match rng.range(0, 2) {
                    0 => Outcome::Yes,
                    1 => Outcome::No,
                    _ => Outcome::Void,
                };
                let by_attacker = rng.range(0, 3) == 0;
                let disputer = self
                    .actors
                    .iter()
                    .position(|a| a.w.key().to_bytes() == m.disputer);
                let disputer_usdc = disputer
                    .map(|d| self.actors[d].w.usdc)
                    .unwrap_or(self.actors[self.admin].w.usdc);
                let mut early = vec![];
                if by_attacker {
                    early.push("Unauthorized");
                }
                if m.status != MarketStatus::Disputed {
                    early.push("InvalidState");
                }
                // v0.6 §7.4 check 3 (§7.5 "Test changes required"). Only a Disputed market has a
                // live ruling deadline: once finalised (after a dispute or not) the only broken rule
                // is the status one, so it expects exactly InvalidState again, as in v0.5 (§7.5
                // "After it, admin_resolve fails with InvalidState").
                if m.status == MarketStatus::Disputed && now > m.disputed_at + RULING_TIMEOUT {
                    early.push("RulingTimeoutPassed");
                }
                if o == Outcome::No && now < m.window_end {
                    early.push("OutcomeNotAllowed");
                }
                // Without a dispute the escrow does not exist / the disputer account cannot match:
                // an account-level failure on top of InvalidState.
                let account_issue = disputer.is_none();
                let e = if account_issue && !early.is_empty() {
                    Expect::Fails
                } else {
                    expect(&early, None, false)
                };
                self.log.push(format!(
                    "{} admin_resolve({o:?})",
                    if by_attacker { "attacker" } else { "admin" }
                ));
                let signer = if by_attacker {
                    self.actors[self.attacker].w.kp.insecure_clone()
                } else {
                    self.env.admin.insecure_clone()
                };
                let a = AdminResolveAccounts::new(signer.pubkey(), &mk, disputer_usdc);
                let r = self.env.send(&[admin_resolve_ix(&a, o)], &[&signer]);
                let ok = self.check(&r, &e, step);
                if ok {
                    let d = disputer.expect("disputed");
                    let bond = m.dispute_bond;
                    if m.report_outcome == Some(o) {
                        self.treasury += bond;
                    } else {
                        let act = &mut self.actors[d];
                        act.usdc += bond;
                        act.taken_out += u128::from(bond);
                    }
                    assert_eq!(self.env.balance(&mk.bond_escrow), 0, "bond left the escrow");
                    self.finalised_by = Some("admin_resolve");
                }
                Some(ok)
            }
            // ---- finalize (anyone) ----
            73..=76 => {
                resolution = true;
                let mut early = vec![];
                if m.status != MarketStatus::Proposed {
                    early.push("InvalidState");
                }
                if now < m.dispute_deadline {
                    early.push("DisputeWindowOpen");
                }
                let e = expect(&early, None, false);
                self.log.push("finalize".into());
                let payer = w.kp.insecure_clone();
                let r = self.env.send(&[finalize_ix(mk.market)], &[&payer]);
                let ok = self.check(&r, &e, step);
                if ok {
                    assert_eq!(
                        self.env.market(&mk).outcome,
                        m.report_outcome,
                        "§8.6 finalize outcome"
                    );
                }
                Some(ok)
            }
            // ---- void_market (anyone) ----
            77..=79 => {
                resolution = true;
                let mut early = vec![];
                if !matches!(m.status, MarketStatus::Created | MarketStatus::Trading) {
                    early.push("InvalidState");
                }
                if now < m.window_end + NO_DATA_TIMEOUT {
                    early.push("TooEarly");
                }
                let e = expect(&early, None, false);
                self.log.push(format!("#{i} void_market"));
                let caller = w.kp.insecure_clone();
                let r = self.env.try_void(&mk, &caller);
                Some(self.check(&r, &e, step))
            }
            // ---- redeem ----
            80..=89 => {
                resolution = true;
                let (y, n) = match rng.range(0, 5) {
                    0 => (0, 0),
                    1 => (ws.yes + 1, 0),
                    2 => (ws.yes, ws.no),
                    _ => (rng.range(0, ws.yes), rng.range(0, ws.no)),
                };
                let mut early = vec![];
                if y == 0 && n == 0 {
                    early.push("ZeroAmount");
                }
                if m.status != MarketStatus::Finalized {
                    early.push("InvalidState");
                }
                let e = expect(&early, None, y > ws.yes || n > ws.no);
                self.log.push(format!("#{i} redeem({y}, {n})"));
                let r = self.env.try_redeem(&w, &mk, y, n);
                let ok = self.check(&r, &e, step);
                if ok {
                    let pay = payout(m.outcome.unwrap(), y, n);
                    let aw = self.env.wallet_snap(&w);
                    assert_eq!(
                        (aw.usdc, aw.yes, aw.no),
                        (ws.usdc + pay, ws.yes - y, ws.no - n),
                        "redeem effects {}",
                        self.ctx(step)
                    );
                    assert_eq!(self.env.balance(&mk.vault), pool.vault - pay);
                    let act = &mut self.actors[i];
                    act.usdc += pay;
                    act.winnings += u128::from(pay);
                }
                Some(ok)
            }
            // ---- withdraw_treasury (admin, or the attacker trying) ----
            90..=93 => {
                resolution = true;
                let by_attacker = rng.range(0, 2) == 0;
                let amt = match rng.range(0, 4) {
                    0 => 0,
                    1 => self.treasury + 1,
                    2 => self.treasury,
                    _ => rng.range(1, self.treasury.max(1)),
                };
                let mut early = vec![];
                if amt == 0 {
                    early.push("ZeroAmount");
                }
                if by_attacker {
                    early.push("Unauthorized");
                }
                let e = expect(&early, None, amt > self.treasury);
                let (signer, dest_i) = if by_attacker {
                    (
                        self.actors[self.attacker].w.kp.insecure_clone(),
                        self.attacker,
                    )
                } else {
                    (self.env.admin.insecure_clone(), self.admin)
                };
                self.log.push(format!(
                    "{} withdraw({amt})",
                    if by_attacker { "attacker" } else { "admin" }
                ));
                let a = WithdrawAccounts::new(signer.pubkey(), self.actors[dest_i].w.usdc);
                let r = self.env.send(&[withdraw_treasury_ix(&a, amt)], &[&signer]);
                let ok = self.check(&r, &e, step);
                if ok {
                    self.treasury -= amt;
                    let act = &mut self.actors[dest_i];
                    act.usdc += amt;
                    act.taken_out += u128::from(amt);
                }
                Some(ok)
            }
            // ---- pause toggle (admin) ----
            94..=96 => {
                if only.is_none() {
                    self.paused = !self.paused;
                    self.log.push(format!("set_paused({})", self.paused));
                    self.env.set_paused(self.paused);
                }
                None
            }
            // ---- void_stale_dispute (anyone, v0.13 §7.5) ----
            100..=104 => {
                resolution = true;
                let disputer = self
                    .actors
                    .iter()
                    .position(|a| a.w.key().to_bytes() == m.disputer);
                // Mostly the real treasury; sometimes the caller tries to take the bond by passing
                // its own USDC account as `fee_vault`.
                let steal = rng.range(0, 3) == 0;
                let mut a = VoidStaleAccounts::new(w.key(), &mk);
                if steal {
                    a.fee_vault = w.usdc;
                }
                let mut early = vec![];
                if m.status != MarketStatus::Disputed {
                    early.push("InvalidState");
                }
                if now <= m.disputed_at + RULING_TIMEOUT {
                    early.push("RulingTimeoutNotReached");
                }
                // A fee_vault that is not the ["fees"] PDA (or no dispute, so no escrow): an
                // account-level failure (§7.1).
                let account_issue = disputer.is_none() || steal;
                let e = if account_issue {
                    Expect::Fails
                } else {
                    expect(&early, None, false)
                };
                self.log.push(format!(
                    "#{i} void_stale_dispute{}",
                    if steal {
                        " (fee_vault = own account)"
                    } else {
                        ""
                    }
                ));
                let caller = w.kp.insecure_clone();
                let r = self.env.send(&[void_stale_dispute_ix(&a)], &[&caller]);
                let ok = self.check(&r, &e, step);
                if ok {
                    assert!(disputer.is_some(), "disputed");
                    let bond = m.dispute_bond;
                    // v0.13 §7.5: the bond is forfeited to the treasury; the disputer gets nothing.
                    self.treasury += bond;
                    assert_eq!(self.env.balance(&mk.bond_escrow), 0, "bond left the escrow");
                    self.finalised_by = Some("void_stale_dispute");
                    let mut expected = m.clone();
                    expected.status = MarketStatus::Finalized;
                    expected.outcome = m.report_outcome;
                    let mut b = pool.clone();
                    b.market = expected;
                    b.fee_vault = pool.fee_vault + bond;
                    assert_eq!(
                        self.env.pool_snap(&mk),
                        b,
                        "void_stale_dispute: only outcome (= proposal) / status change; vault, \
                         pools, supplies unchanged; fee vault + bond: {}",
                        self.ctx(step)
                    );
                }
                Some(ok)
            }
            // ---- attacker tricks: a forged report signed by itself, and a NO before window_end ----
            _ => {
                resolution = true;
                let atk = self.actors[self.attacker].w.kp.insecure_clone();
                let r = self.env.report(&mk, OUTCOME_YES, m.threshold_mm, now, 1);
                let b = r.to_bytes();
                let a = ProposeAccounts::new(atk.pubkey(), &mk);
                let mut forged = SigEntry::signed(&oracle_keypair(0), &b);
                forged.signature = [7u8; 64];
                let ix = ed25519_ix(&[forged, SigEntry::signed(&oracle_keypair(1), &b)]);
                self.log.push("attacker forged propose".into());
                let res = self.env.send_propose(&atk, &a, &b, vec![ix], vec![]);
                assert_fails(&res, &self.ctx(step));
                Some(false)
            }
        };
        if ok == Some(false) {
            // A rejected step changes nothing.
            self.env.assert_unchanged(&mk, &w, &pool, &ws);
        }
        let m2 = self.env.market(&mk);
        if matches!(op, 0..=31) && ok == Some(true) {
            assert!(
                k_of(&m2) >= k_of(&m),
                "§8.3 k decreased: {}",
                self.ctx(step)
            );
        }
        if resolution {
            assert_eq!(
                (m2.y, m2.n, m2.total_shares),
                (m.y, m.n, m.total_shares),
                "§8.3 resolution instructions never change y, n, total_shares: {}",
                self.ctx(step)
            );
        }
        self.after_step(step);
    }

    #[track_caller]
    fn after_step(&mut self, step: usize) {
        let c = self.ctx(step);
        self.env.check_invariants();
        let m = self.env.market(&self.mk);
        let p = &self.prev;
        // §8.6: only §4 transitions; Finalized is terminal; outcome never changes once set.
        use MarketStatus::*;
        let allowed = p.status == m.status
            || matches!(
                (p.status, m.status),
                (Created, Trading)
                    | (Trading, Proposed)
                    | (Proposed, Disputed)
                    | (Proposed, Finalized)
                    | (Disputed, Finalized)
                    | (Created, Finalized)
                    | (Trading, Finalized)
            );
        assert!(
            allowed,
            "§8.6 transition {:?} -> {:?}: {c}",
            p.status, m.status
        );
        if p.outcome.is_some() {
            assert_eq!(m.outcome, p.outcome, "§8.6 outcome changed: {c}");
        }
        assert!(
            m.last_report_nonce >= p.last_report_nonce,
            "§8.6 nonce decreased: {c}"
        );
        // §8.6 / §8.14 (v0.13): a disputed market is finalised by admin_resolve only at
        // now <= disputed_at + RULING_TIMEOUT; after that only by void_stale_dispute, at the
        // proposed result.
        if p.status == Disputed
            && m.status == Finalized
            && self.env.now() > p.disputed_at + RULING_TIMEOUT
        {
            assert_eq!(
                m.outcome, p.report_outcome,
                "§8.14 finalised after the ruling deadline but not at the proposal: {c}"
            );
        }
        // §8.14, both directions, per instruction: admin_resolve succeeded only at
        // now <= disputed_at + RULING_TIMEOUT, void_stale_dispute only at now > it, and each only
        // on a market that was Disputed before the step.
        if let Some(by) = self.finalised_by.take() {
            let ruling = p.disputed_at + RULING_TIMEOUT;
            let now = self.env.now();
            assert_eq!(
                (p.status, m.status),
                (Disputed, Finalized),
                "§8.14 {by} succeeded on a market that was not Disputed: {c}"
            );
            if by == "admin_resolve" {
                assert!(
                    now <= ruling,
                    "§8.14 admin_resolve succeeded at {now} > ruling deadline {ruling}: {c}"
                );
            } else {
                assert!(
                    now > ruling,
                    "§8.14 void_stale_dispute succeeded at {now} <= ruling deadline {ruling}: {c}"
                );
                assert_eq!(
                    m.outcome, p.report_outcome,
                    "§8.14 void_stale_dispute: the proposal stands: {c}"
                );
            }
        }
        if p.status == Trading && m.status == Finalized {
            assert_eq!(
                m.outcome,
                Some(Outcome::Void),
                "Trading -> Finalized only by void: {c}"
            );
            assert!(
                self.env.now() >= m.window_end + NO_DATA_TIMEOUT,
                "void before 72 h: {c}"
            );
        }
        // §8.12: treasury ledger.
        assert_eq!(
            self.env.fee_vault_balance(),
            self.treasury,
            "§8.12 treasury: {c}"
        );
        // Every wallet's USDC matches the spec ledger.
        for (k, a) in self.actors.iter().enumerate() {
            assert_eq!(
                self.env.balance(&a.w.usdc),
                a.usdc,
                "wallet #{k} USDC ledger: {c}"
            );
        }
        self.prev = m;
    }

    /// Drives the market to Finalized (whatever state it is in), then every wallet removes its LP
    /// and redeems everything.
    fn settle(&mut self, step: usize) {
        let mk = self.mk;
        if self.paused {
            self.paused = false;
            self.env.set_paused(false);
        }
        let m = self.env.market(&mk);
        match m.status {
            MarketStatus::Trading | MarketStatus::Created => {
                let t = (m.window_end + NO_DATA_TIMEOUT).max(self.env.now());
                self.env.warp_to(t);
                self.env.void_ok(&mk);
            }
            MarketStatus::Proposed => {
                self.env.finalize_at_deadline(&mk);
            }
            MarketStatus::Disputed => {
                let d = self
                    .actors
                    .iter()
                    .position(|a| a.w.key().to_bytes() == m.disputer)
                    .unwrap();
                let du = self.actors[d].w.usdc;
                let ruling = m.disputed_at + RULING_TIMEOUT;
                let bond = m.dispute_bond;
                if self.env.now() > ruling {
                    // v0.13 §7.5: past the ruling deadline only void_stale_dispute settles it, at
                    // the proposal; the bond is forfeited to the treasury.
                    self.env.void_stale_ok(&mk, du);
                    self.finalised_by = Some("void_stale_dispute");
                    self.treasury += bond;
                } else {
                    let t = m.window_end.max(self.env.now()).min(ruling);
                    self.env.warp_to(t);
                    self.env.admin_resolve_ok(&mk, Outcome::Void, du);
                    self.finalised_by = Some("admin_resolve");
                    // VOID always differs from a YES / NO proposal: the bond goes back.
                    self.actors[d].usdc += bond;
                    self.actors[d].taken_out += u128::from(bond);
                }
            }
            MarketStatus::Finalized => {}
        }
        self.log.push("settle".into());
        self.after_step(step);
        let outcome = self.env.market(&mk).outcome.unwrap();
        for k in 0..self.actors.len() {
            let w = self.actors[k].w.clone_wallet();
            let lp = self.env.balance(&w.lp);
            if lp > 0 && self.env.quote_remove_now(&mk, lp).is_some() {
                self.env.do_remove(&w, &mk, lp, 0, 0);
            }
            let (y, n) = (self.env.balance(&w.yes), self.env.balance(&w.no));
            if y > 0 || n > 0 {
                let pay = self.env.redeem_ok(&w, &mk, y, n);
                assert_eq!(pay, payout(outcome, y, n));
                self.actors[k].usdc += pay;
                self.actors[k].winnings += u128::from(pay);
            }
            self.after_step(step);
        }
    }

    fn total_usdc(&self) -> u128 {
        let mut t =
            u128::from(self.env.balance(&self.mk.vault)) + u128::from(self.env.fee_vault_balance());
        if self.env.exists(&self.mk.bond_escrow) {
            t += u128::from(self.env.balance(&self.mk.bond_escrow));
        }
        t + self
            .actors
            .iter()
            .map(|a| u128::from(self.env.balance(&a.w.usdc)))
            .sum::<u128>()
    }
}

#[test]
fn random_lifecycle_sequences_with_several_wallets_and_an_attacker() {
    // (seed, fee, protocol share, opening p): a few hundred steps in total.
    for (seed, fee, share, p) in [
        (0x0505_0001u64, 200u16, 2_500u16, 5_000u16),
        (0x0505_0002, MIN_FEE_BPS, MAX_PROTOCOL_FEE_SHARE_BPS, 3_000),
        (0x0505_0003, 1_000, 0, 7_000),
        (0x0505_0004, 200, 2_500, 6_000),
    ] {
        let mut seq = Seq::new(fee, share, p, 3);
        let total0 = seq.total_usdc();
        let mut rng = Rng(seed);
        for step in 0..STEPS_PER_RUN {
            seq.step(&mut rng, step, None);
            assert_eq!(
                seq.total_usdc(),
                total0,
                "seed {seed:#x}: USDC conservation, {}",
                seq.ctx(step)
            );
        }
        seq.settle(STEPS_PER_RUN);
        assert_eq!(
            seq.total_usdc(),
            total0,
            "seed {seed:#x}: USDC conservation after settle"
        );
        // Total payouts never exceed deposits.
        let put_in: u128 = seq.actors.iter().map(|a| a.put_in).sum();
        let out: u128 = seq.actors.iter().map(|a| a.taken_out + a.winnings).sum();
        assert!(
            out <= put_in,
            "seed {seed:#x}: payouts {out} > deposits {put_in}"
        );
        // What is left in the program is the locked pool's share (and VOID dust).
        let m = seq.env.market(&seq.mk);
        assert_eq!(m.status, MarketStatus::Finalized);
        assert!(m.total_shares >= MIN_LIQUIDITY);
        seq.env.check_invariants();
    }
}

#[test]
fn attacker_alone_through_resolution_never_extracts_more_than_put_in_plus_winnings() {
    // §8.5 (a) with resolution: only the attacker acts after the admin's seed (the admin only
    // arbitrates disputes / withdraws fees inside the random ops). Outside redeem winnings, it can
    // never take out more than it put in.
    for (seed, fee, share, p) in [
        (0xa77a_0501u64, 200u16, 2_500u16, 5_000u16),
        (0xa77a_0502, MIN_FEE_BPS, 0, 3_000),
        (0xa77a_0503, 1_000, MAX_PROTOCOL_FEE_SHARE_BPS, 7_000),
    ] {
        let mut seq = Seq::new(fee, share, p, 0);
        let total0 = seq.total_usdc();
        let atk = seq.attacker;
        let start = seq.actors[atk].usdc;
        let mut rng = Rng(seed);
        for step in 0..STEPS_PER_RUN {
            seq.step(&mut rng, step, Some(atk));
            let a = &seq.actors[atk];
            assert!(
                a.taken_out <= a.put_in,
                "seed {seed:#x}: attacker took out {} > put in {} before winnings; {}",
                a.taken_out,
                a.put_in,
                seq.ctx(step)
            );
        }
        seq.settle(STEPS_PER_RUN);
        let a = &seq.actors[atk];
        let end = seq.env.balance(&a.w.usdc);
        assert!(
            a.taken_out <= a.put_in,
            "seed {seed:#x}: attacker extraction outside winnings"
        );
        assert!(
            u128::from(end) <= u128::from(start) + a.winnings,
            "seed {seed:#x}: attacker {start} -> {end} with winnings {}",
            a.winnings
        );
        assert_eq!(seq.total_usdc(), total0);
    }
}

#[test]
fn whole_lifecycle_works_while_paused() {
    // §4: pause blocks none of the seven v0.5 instructions.
    let (mut env, mk, admin) = Env::resolution_market();
    let w = env.new_wallet(&mk, 30 * USDC);
    env.do_buy(&w, &mk, Side::Yes, 10 * USDC, 0);
    env.set_paused(true);
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 60 * USDC);
    env.dispute_ok(&d, &mk);
    env.admin_resolve_ok(&mk, Outcome::Yes, d.usdc);
    env.redeem_all(&w, &mk);
    let lp = env.balance(&admin.lp);
    env.do_remove(&admin, &mk, lp, 0, 0);
    env.redeem_all(&admin, &mk);
    let dest = env.create_token_account(env.usdc_mint, env.admin.pubkey(), 0);
    let t = env.fee_vault_balance();
    assert_ok(&env.try_withdraw(t, dest), "withdraw while paused");
    // finalize and void_market while paused on two more markets.
    let b = env.create_market_default_unpaused();
    env.seed_market_unpaused(&b);
    env.propose_yes_now(&b);
    env.finalize_at_deadline(&b);
    let c = env.create_market_default_unpaused();
    let end = env.market(&c).window_end;
    env.warp_to(end + NO_DATA_TIMEOUT);
    env.void_ok(&c);
    assert!(env.config().paused);
    env.check_invariants();
}

trait Unpaused {
    fn create_market_default_unpaused(&mut self) -> MarketKeys;
    fn seed_market_unpaused(&mut self, mk: &MarketKeys);
}

impl Unpaused for Env {
    /// create_market / seed are blocked by pause: unpause around them, then pause again.
    fn create_market_default_unpaused(&mut self) -> MarketKeys {
        self.set_paused(false);
        let mk = self.create_market_default();
        self.set_paused(true);
        mk
    }

    fn seed_market_unpaused(&mut self, mk: &MarketKeys) {
        self.set_paused(false);
        self.seed_market(mk, 10 * USDC);
        self.set_paused(true);
    }
}
