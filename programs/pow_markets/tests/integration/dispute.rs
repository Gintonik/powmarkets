//! SPEC v0.5 §5.3, §7.4 `dispute()`.

use crate::common::*;
use litesvm::types::TransactionResult;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("dispute: {s}")
}

struct S {
    env: Env,
    mk: MarketKeys,
    d: Wallet,
}

/// Seeded market with a YES proposal at NOW; a disputer with 20 USDC.
fn setup() -> S {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 70 * USDC);
    S { env, mk, d }
}

impl S {
    fn accounts(&self) -> DisputeAccounts {
        DisputeAccounts::new(self.d.key(), self.d.usdc, self.env.usdc_mint, &self.mk)
    }

    fn send(&mut self, a: &DisputeAccounts, signers: &[&Keypair]) -> TransactionResult {
        self.env.send(&[dispute_ix(a)], signers)
    }

    #[track_caller]
    fn rejected(
        &mut self,
        res: TransactionResult,
        err: Option<&str>,
        name: &str,
        before: &PoolSnap,
        du: u64,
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
            self.env.balance(&self.d.usdc),
            du,
            "{name}: disputer USDC unchanged"
        );
        assert!(
            !self.env.exists(&self.mk.bond_escrow),
            "{name}: no escrow created"
        );
        self.env.check_invariants();
    }

    fn snap(&self) -> (PoolSnap, u64) {
        (self.env.pool_snap(&self.mk), self.env.balance(&self.d.usdc))
    }

    fn control(&mut self) {
        let (d, mk) = (&self.d, self.mk);
        self.env.dispute_ok(d, &mk);
    }
}

#[test]
fn dispute_happy_path_moves_bond_into_escrow() {
    let mut s = setup();
    let fee_vault0 = s.env.fee_vault_balance();
    s.env.warp_to(NOW + 100);
    s.control();
    let m = s.env.market(&s.mk);
    assert_eq!(m.status, MarketStatus::Disputed);
    assert_eq!(m.disputer, s.d.key().to_bytes());
    assert_eq!(m.disputed_at, NOW + 100);
    assert_eq!(m.bond_escrow_bump, bond_escrow_pda(&s.mk.market).1);
    assert_eq!(s.env.balance(&s.mk.bond_escrow), DISPUTE_BOND);
    assert_eq!(s.env.balance(&s.d.usdc), 70 * USDC - DISPUTE_BOND);
    // §5.3 / §8.12: the bond is never in the treasury while pending.
    assert_eq!(s.env.fee_vault_balance(), fee_vault0);
    // Report fields are kept.
    assert_eq!(m.report_outcome, Some(Outcome::Yes));
}

#[test]
fn second_dispute_fails() {
    let mut s = setup();
    s.control();
    let other = s.env.new_wallet(&s.mk, 70 * USDC);
    let before = s.env.pool_snap(&s.mk);
    let esc = s.env.raw_data(&s.mk.bond_escrow);
    let r = s.env.try_dispute(&other, &s.mk);
    assert_err(&r, "InvalidState", &ctx("second dispute by another wallet"));
    // Strict reading of §7.4 dispute check 1: InvalidState also for the same wallet (the escrow
    // already exists, but the spec names InvalidState for "a second dispute").
    let d = s.d.clone_wallet();
    let r = s.env.try_dispute(&d, &s.mk);
    assert_err(
        &r,
        "InvalidState",
        &ctx("second dispute by the same wallet"),
    );
    assert_eq!(s.env.pool_snap(&s.mk), before);
    assert_eq!(s.env.raw_data(&s.mk.bond_escrow), esc, "escrow unchanged");
    assert_eq!(s.env.balance(&other.usdc), 70 * USDC);
    s.env.check_invariants();
}

#[test]
fn dispute_window_boundaries() {
    // dispute: now < dispute_deadline; at exactly dispute_deadline only finalize works (§5.3).
    let mut s = setup();
    let deadline = s.env.market(&s.mk).dispute_deadline;
    assert_eq!(deadline, NOW + DISPUTE_WINDOW);
    for t in [deadline, deadline + 1, deadline + DAY] {
        s.env.warp_to(t);
        let (b, du) = s.snap();
        let a = s.accounts();
        let kp = s.d.kp.insecure_clone();
        let res = s.send(&a, &[&kp]);
        s.rejected(
            res,
            Some("DisputeWindowClosed"),
            &format!("deadline + {}", t - deadline),
            &b,
            du,
        );
    }
    s.env.warp_to(deadline - 1);
    s.control();
}

#[test]
fn dispute_at_the_proposal_second_works() {
    let mut s = setup();
    assert_eq!(s.env.now(), s.env.market(&s.mk).proposed_at);
    s.control();
}

#[test]
fn not_enough_usdc_fails() {
    let mut s = setup();
    for bal in [0u64, DISPUTE_BOND - 1] {
        let poor = s.env.new_wallet(&s.mk, bal);
        let before = s.env.pool_snap(&s.mk);
        let r = s.env.try_dispute(&poor, &s.mk);
        assert_fails(&r, &ctx(&format!("balance {bal}")));
        assert_eq!(s.env.pool_snap(&s.mk), before);
        assert_eq!(s.env.balance(&poor.usdc), bal);
        assert!(!s.env.exists(&s.mk.bond_escrow));
    }
    // Exactly the bond is enough.
    let exact = s.env.new_wallet(&s.mk, DISPUTE_BOND);
    s.env.dispute_ok(&exact, &s.mk.clone());
    assert_eq!(s.env.balance(&exact.usdc), 0);
}

#[test]
fn dispute_works_while_paused() {
    let mut s = setup();
    s.env.set_paused(true);
    s.control();
}

#[test]
fn proposer_and_admin_may_dispute() {
    // "Anyone may dispute, including the proposer or the admin."
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let admin = env.admin_wallet(&mk, 60 * USDC);
    env.dispute_ok(&admin, &mk);
    assert_eq!(env.market(&mk).disputer, env.admin.pubkey().to_bytes());
}

#[test]
fn dispute_uses_market_bond_not_config_bond() {
    let mut s = setup();
    s.env.set_config_dispute_params(DISPUTE_WINDOW, 1);
    s.control();
    assert_eq!(s.env.balance(&s.mk.bond_escrow), DISPUTE_BOND);
}

#[test]
fn dispute_requires_proposed_status() {
    // Trading (no proposal) and Created markets.
    let (mut env, mk, _) = Env::resolution_market();
    let d = env.new_wallet(&mk, 70 * USDC);
    // Without a proposal `dispute_deadline` is 0, so `now < dispute_deadline` is broken too: two
    // rules at once, either error is allowed (§7.1).
    let both = ["InvalidState", "DisputeWindowClosed"];
    assert_err_any(&env.try_dispute(&d, &mk), &both, &ctx("Trading"));
    let mk2 = env.create_market_default();
    // Review T1: snapshot after create_market (which rightly bumps Config.next_market_id).
    let before = env.pool_snap(&mk);
    let before2 = env.pool_snap(&mk2);
    assert_err_any(&env.try_dispute(&d, &mk), &both, &ctx("Trading again"));
    let d2 = env.new_wallet(&mk2, 70 * USDC);
    assert_err_any(&env.try_dispute(&d2, &mk2), &both, &ctx("Created"));
    assert_eq!(env.pool_snap(&mk), before);
    assert_eq!(env.pool_snap(&mk2), before2);
    assert!(!env.exists(&mk.bond_escrow) && !env.exists(&mk2.bond_escrow));
    // Finalized (undisputed).
    env.propose_yes_now(&mk);
    env.finalize_at_deadline(&mk);
    let before = env.pool_snap(&mk);
    // Finalized at the deadline: the window is closed as well (two rules).
    assert_err_any(&env.try_dispute(&d, &mk), &both, &ctx("Finalized"));
    assert_eq!(env.pool_snap(&mk), before);
    assert_eq!(env.balance(&d.usdc), 70 * USDC);
    env.check_invariants();
}

#[test]
fn dispute_account_checks() {
    let mut s = setup();
    let victim = s.env.new_wallet(&s.mk, 70 * USDC);
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s.env.create_token_account(other_mint, s.d.key(), 70 * USDC);
    let t22 = s.env.create_token_account_with(
        TOKEN_2022_PROGRAM_ID,
        s.env.usdc_mint,
        s.d.key(),
        70 * USDC,
    );
    let mk1 = {
        let id = s.env.config().next_market_id;
        s.env.create_market_args(&default_market_args(id))
    };
    let random = Keypair::new().pubkey();
    let forged_market = s.env.forge_market_copy(&s.mk, |_| {});
    let vault = s.mk.vault;
    type Edit = Box<dyn Fn(&mut DisputeAccounts)>;
    let cases: Vec<(&str, Edit)> = vec![
        (
            "disputer_usdc owned by someone else",
            Box::new({
                let v = victim.usdc;
                move |a| a.disputer_usdc = v
            }),
        ),
        (
            "disputer_usdc of another mint",
            Box::new(move |a| a.disputer_usdc = wrong_usdc),
        ),
        (
            "Token-2022 disputer_usdc",
            Box::new(move |a| a.disputer_usdc = t22),
        ),
        (
            "usdc_mint = other mint",
            Box::new(move |a| a.usdc_mint = other_mint),
        ),
        (
            "bond_escrow = another market's PDA",
            Box::new(move |a| a.bond_escrow = mk1.bond_escrow),
        ),
        (
            "bond_escrow = random address",
            Box::new(move |a| a.bond_escrow = random),
        ),
        (
            "bond_escrow = vault",
            Box::new(move |a| a.bond_escrow = vault),
        ),
        (
            "forged market copy",
            Box::new(move |a| a.market = forged_market),
        ),
        (
            "token program Token-2022",
            Box::new(|a| a.token_program = TOKEN_2022_PROGRAM_ID),
        ),
        (
            "token program = system",
            Box::new(|a| a.token_program = SYSTEM_PROGRAM_ID),
        ),
        (
            "system program = token",
            Box::new(|a| a.system_program = TOKEN_PROGRAM_ID),
        ),
        (
            "config = market",
            Box::new({
                let m = s.mk.market;
                move |a| a.config = m
            }),
        ),
    ];
    for (name, edit) in cases {
        let mut a = s.accounts();
        edit(&mut a);
        let (b, du) = s.snap();
        let kp = s.d.kp.insecure_clone();
        let res = s.send(&a, &[&kp]);
        s.rejected(res, None, name, &b, du);
        assert_eq!(
            s.env.balance(&victim.usdc),
            70 * USDC,
            "{name}: victim untouched"
        );
    }
    // Disputer must sign.
    let mut a = s.accounts();
    a.disputer_signs = false;
    let payer = s.env.funded_keypair();
    let (b, du) = s.snap();
    let res = s.send(&a, &[&payer]);
    s.rejected(res, None, "disputer not a signer", &b, du);
    s.control();
}

#[test]
fn remove_liquidity_and_merge_work_while_disputed() {
    // §7.3 remove_liquidity check 2 (v0.5: Disputed now reachable); merge_set in all but Finalized.
    let (mut env, mk, admin) = Env::resolution_market();
    let w = env.new_wallet(&mk, 70 * USDC);
    env.do_mint_set(&w, &mk, 3 * USDC);
    env.propose_yes_now(&mk);
    env.dispute_ok(&w, &mk);
    let lp = env.balance(&admin.lp);
    env.do_remove(&admin, &mk, lp, 0, 0);
    assert_ok(
        &env.try_merge_set_w(&w, &mk, 3 * USDC),
        "merge_set while Disputed",
    );
    env.check_invariants();
    // Trading stays stopped.
    assert_err(
        &env.try_buy(&w, &mk, Side::No, USDC, 0),
        "InvalidState",
        "buy while Disputed",
    );
}

// =============================================================================================
// v0.5 regression tests (review T1, T4; audit I-1)
// =============================================================================================

#[test]
fn dispute_after_admin_resolve_before_the_deadline_fails_exactly_invalid_state() {
    // Review T1, isolated case: Finalized by admin_resolve while `now < dispute_deadline`, so the
    // window rule still holds and the escrow exists: only the status rule is broken.
    let mut s = setup();
    s.control();
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Void, du);
    let m = s.env.market(&mk);
    assert!(s.env.now() < m.dispute_deadline);
    let other = s.env.new_wallet(&mk, 70 * USDC);
    let before = s.env.pool_snap(&mk);
    let esc = s.env.raw_data(&mk.bond_escrow);
    assert_err(
        &s.env.try_dispute(&other, &mk),
        "InvalidState",
        &ctx("dispute after the ruling"),
    );
    let d = s.d.clone_wallet();
    assert_err(
        &s.env.try_dispute(&d, &mk),
        "InvalidState",
        &ctx("same disputer after the ruling"),
    );
    assert_eq!(s.env.pool_snap(&mk), before);
    assert_eq!(s.env.raw_data(&mk.bond_escrow), esc);
    assert_eq!(s.env.balance(&other.usdc), 70 * USDC);
    s.env.check_invariants();
}

/// Disputes with a separate fee payer, so the disputer's lamport change is exactly the rent it pays.
fn dispute_paid_by_other(s: &mut S) -> (u64, u64) {
    let payer = s.env.funded_keypair();
    let a = s.accounts();
    let kp = s.d.kp.insecure_clone();
    let lamports0 = s.env.lamports(&s.d.key());
    let esc0 = s.env.lamports(&s.mk.bond_escrow);
    let before = s.env.pool_snap(&s.mk);
    let du = s.env.balance(&s.d.usdc);
    let r = s.env.send(&[dispute_ix(&a)], &[&payer, &kp]);
    assert_ok(&r, &ctx("dispute with a separate fee payer"));
    assert_eq!(s.env.balance(&s.d.usdc), du - DISPUTE_BOND);
    let m = s.env.market(&s.mk);
    assert_eq!(m.status, MarketStatus::Disputed);
    assert_eq!(m.disputer, s.d.key().to_bytes());
    assert_eq!(m.bond_escrow_bump, bond_escrow_pda(&s.mk.market).1);
    let mut b = before.clone();
    b.market = m;
    assert_eq!(s.env.pool_snap(&s.mk), b, "dispute: nothing else changes");
    // The escrow is a classic SPL token account (mint USDC, owner market PDA) holding the bond.
    let acc = s.env.account(&s.mk.bond_escrow);
    assert_eq!(
        acc.owner, TOKEN_PROGRAM_ID,
        "escrow owned by the SPL Token program"
    );
    let t = s.env.token_info(&s.mk.bond_escrow);
    assert_eq!(
        (t.mint, t.owner, t.amount, t.state),
        (s.env.usdc_mint, s.mk.market, DISPUTE_BOND, 1)
    );
    assert!(
        acc.lamports >= token_account_rent(&s.env),
        "escrow rent-exempt"
    );
    s.env.check_invariants();
    (lamports0 - s.env.lamports(&s.d.key()), esc0)
}

#[test]
fn disputer_pays_the_escrow_rent() {
    // Review T4, normal case: the escrow address is empty; the disputer pays exactly its rent.
    let mut s = setup();
    assert_eq!(s.env.lamports(&s.mk.bond_escrow), 0);
    let (paid, _) = dispute_paid_by_other(&mut s);
    assert_eq!(
        paid,
        token_account_rent(&s.env),
        "disputer pays the rent-exempt minimum"
    );
    assert_eq!(
        s.env.lamports(&s.mk.bond_escrow),
        token_account_rent(&s.env)
    );
}

#[test]
fn prefunded_escrow_with_one_lamport_still_works() {
    // Audit I-1: anyone can send lamports to ["bond", market] before the dispute. A system
    // transfer of 1 lamport to an empty address is refused by the runtime (below the 0-byte rent
    // minimum), so the 1-lamport account is planted directly in the test SVM.
    let mut s = setup();
    let esc = s.mk.bond_escrow;
    s.env.put_account(esc, SYSTEM_PROGRAM_ID, vec![]);
    let mut acc = s.env.account(&esc);
    acc.lamports = 1;
    s.env.svm.set_account(esc, acc).unwrap();
    assert_eq!(s.env.lamports(&esc), 1);
    let (paid, _) = dispute_paid_by_other(&mut s);
    assert_eq!(
        paid,
        token_account_rent(&s.env) - 1,
        "disputer tops up to the rent minimum"
    );
    assert_eq!(s.env.lamports(&esc), token_account_rent(&s.env));
}

#[test]
fn prefunded_escrow_above_rent_still_works_and_disputer_pays_no_rent() {
    let mut s = setup();
    let esc = s.mk.bond_escrow;
    let griefer = s.env.funded_keypair();
    let gift = token_account_rent(&s.env) + 1_000_000;
    assert_ok(
        &s.env.send(
            &[system_transfer_ix(griefer.pubkey(), esc, gift)],
            &[&griefer],
        ),
        "griefer pre-funds the escrow",
    );
    assert_eq!(s.env.account(&esc).owner, SYSTEM_PROGRAM_ID);
    let (paid, _) = dispute_paid_by_other(&mut s);
    assert_eq!(paid, 0, "no top-up needed: the disputer pays no rent");
    assert_eq!(s.env.lamports(&esc), gift, "the gift stays in the escrow");
    // The market then resolves normally and the bond leaves exactly once.
    let (mk, du) = (s.mk, s.d.usdc);
    s.env.admin_resolve_ok(&mk, Outcome::Void, du);
    assert_eq!(s.env.balance(&du), 70 * USDC);
}
