//! SPEC v0.5 §5.1, §5.2, §7.4 `propose_resolution(report: [u8; 175])`, with real ed25519
//! precompile instructions (LiteSVM `precompiles` feature).
//!
//! Every rejection is checked with exactly one rule broken: the report is otherwise valid and signed
//! by enough configured signers, so the named error can only come from the broken rule. After a
//! rejection the market, its token accounts and the Config are unchanged, and a valid proposal
//! still succeeds afterwards.

use crate::common::*;
use litesvm::types::TransactionResult;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("propose_resolution: {s}")
}

struct S {
    env: Env,
    mk: MarketKeys,
}

fn setup() -> S {
    let (env, mk, _) = Env::resolution_market();
    S { env, mk }
}

impl S {
    /// Report signed by oracle signers 0 and 1 (one shared ed25519 instruction).
    fn send(&mut self, r: &Report) -> TransactionResult {
        let b = r.to_bytes();
        let mk = self.mk;
        self.env
            .propose_raw(&mk, &b, vec![oracle_sigs(&[0, 1], &b)], vec![])
    }

    fn send_with(
        &mut self,
        r: &Report,
        pre: Vec<Instruction>,
        post: Vec<Instruction>,
    ) -> TransactionResult {
        let b = r.to_bytes();
        let mk = self.mk;
        self.env.propose_raw(&mk, &b, pre, post)
    }

    /// `res` must fail (with `err` if given) and change nothing.
    #[track_caller]
    fn rejected(
        &mut self,
        res: TransactionResult,
        err: Option<&str>,
        name: &str,
        before: &PoolSnap,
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
        self.env.check_invariants();
    }

    #[track_caller]
    fn reject(&mut self, r: &Report, err: &str, name: &str) {
        let before = self.env.pool_snap(&self.mk);
        let res = self.send(r);
        self.rejected(res, Some(err), name, &before);
    }

    /// A valid YES proposal works afterwards (so the rejection came from the broken rule only).
    fn control_yes(&mut self) {
        let mk = self.mk;
        self.env.propose_yes_now(&mk);
    }

    fn yes(&self) -> Report {
        self.env.yes_report(&self.mk)
    }
}

// ---- happy paths (§5.2) ----

// SPEC v0.5 update (§5.2): YES now also needs `observed_until > window_start`, so an early YES is
// possible only once the window has started (the old "even before window_start" case is gone and is
// tested as a failure in `yes_before_window_start_is_impossible`).
#[test]
fn early_yes_inside_the_window_before_window_end() {
    let mut s = setup();
    let m = s.env.market(&s.mk);
    assert!(m.window_start < s.env.now() && s.env.now() < m.window_end);
    let r = s.yes();
    let before = s.env.pool_snap(&s.mk);
    assert_ok(&s.send(&r), &ctx("early YES"));
    s.env.verify_proposed(&s.mk, &before, &r);
    let m = s.env.market(&s.mk);
    assert_eq!(m.status, MarketStatus::Proposed);
    assert_eq!(m.report_outcome, Some(Outcome::Yes));
    assert_eq!(m.proposed_at, NOW);
    assert_eq!(m.dispute_deadline, NOW + DISPUTE_WINDOW);
    assert_eq!(m.outcome, None, "outcome only at finalisation");
}

#[test]
fn yes_values_at_and_above_threshold() {
    for v in [300u32, 301, u32::MAX] {
        let mut s = setup();
        let now = s.env.now();
        let r = s.env.report(&s.mk, OUTCOME_YES, v, now, 1);
        s.env.propose_ok(&s.mk.clone(), &r);
        assert_eq!(s.env.market(&s.mk).report_value_mm, v);
    }
}

#[test]
fn yes_inside_window_and_after_window_end() {
    for t in [
        NOW + 2 * DAY,
        NOW + 4 * DAY,
        NOW + 4 * DAY + 1,
        NOW + 4 * DAY + NO_DATA_TIMEOUT - 1,
    ] {
        let mut s = setup();
        s.env.warp_to(t);
        let r = s.env.report(&s.mk, OUTCOME_YES, 300, t - 3_600, 7);
        s.env.propose_ok(&s.mk.clone(), &r);
    }
}

#[test]
fn yes_observed_until_any_value_inside_the_window_up_to_now() {
    // v0.5 §5.2: window_start < observed_until <= now. (The other side of the boundary is in
    // `yes_observed_until_at_or_before_window_start_fails_outcome_not_allowed`.)
    let start = default_market_args(0).window_start;
    for ou in [start + 1, start + 3_600, NOW - 1, NOW] {
        let mut s = setup();
        let r = s.env.report(&s.mk, OUTCOME_YES, 300, ou, 1);
        s.env.propose_ok(&s.mk.clone(), &r);
        assert_eq!(s.env.market(&s.mk).report_observed_until, ou);
    }
}

#[test]
fn no_at_exactly_window_end() {
    // NO: value < threshold and observed_until >= window_end (so now >= window_end).
    let mut s = setup();
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    let r = s.env.no_report(&s.mk);
    assert_eq!((r.value_mm, r.observed_until), (299, end));
    s.env.propose_ok(&s.mk.clone(), &r);
    let m = s.env.market(&s.mk);
    assert_eq!(m.report_outcome, Some(Outcome::No));
    assert_eq!(m.dispute_deadline, end + DISPUTE_WINDOW);
}

#[test]
fn no_with_zero_value_and_later_observation() {
    let mut s = setup();
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + 5 * 3_600);
    let r = s.env.report(&s.mk, OUTCOME_NO, 0, end + 3_600, 42);
    s.env.propose_ok(&s.mk.clone(), &r);
    assert_eq!(s.env.market(&s.mk).last_report_nonce, 42);
}

#[test]
fn any_wallet_may_propose_and_raw_hash_is_stored_uninterpreted() {
    let mut s = setup();
    let mut r = s.yes();
    r.raw_data_hash = [0xee; 32];
    let proposer = Keypair::new();
    s.env
        .svm
        .airdrop(&proposer.pubkey(), 1_000_000_000)
        .unwrap();
    let b = r.to_bytes();
    let a = ProposeAccounts::new(proposer.pubkey(), &s.mk);
    let before = s.env.pool_snap(&s.mk);
    let res = s
        .env
        .send_propose(&proposer, &a, &b, vec![oracle_sigs(&[1, 2], &b)], vec![]);
    assert_ok(&res, &ctx("random proposer, signers 1 and 2"));
    s.env.verify_proposed(&s.mk, &before, &r);
    assert_eq!(s.env.market(&s.mk).report_raw_data_hash, [0xee; 32]);
}

#[test]
fn nonce_boundaries_one_and_max_are_accepted() {
    for nonce in [1u64, u64::MAX] {
        let mut s = setup();
        let now = s.env.now();
        let r = s.env.report(&s.mk, OUTCOME_YES, 300, now, nonce);
        s.env.propose_ok(&s.mk.clone(), &r);
        assert_eq!(s.env.market(&s.mk).last_report_nonce, nonce);
    }
}

#[test]
fn dispute_deadline_uses_market_copy_not_config() {
    // Market.dispute_window is copied at create_market (§7.1); a later Config value is ignored.
    let mut s = setup();
    s.env.set_config_dispute_params(1, 1);
    let r = s.yes();
    s.env.propose_ok(&s.mk.clone(), &r);
    assert_eq!(s.env.market(&s.mk).dispute_deadline, NOW + DISPUTE_WINDOW);
}

#[test]
fn propose_works_while_paused() {
    let mut s = setup();
    s.env.set_paused(true);
    let r = s.yes();
    s.env.propose_ok(&s.mk.clone(), &r);
}

// ---- check 1: status ----

#[test]
fn created_market_cannot_be_proposed() {
    let mut env = Env::ready();
    let mk = env.create_market_default();
    let r = env.yes_report(&mk);
    let before = env.pool_snap(&mk);
    let res = env.try_propose(&mk, &r, &[0, 1]);
    assert_err(&res, "InvalidState", &ctx("Created"));
    assert_eq!(env.pool_snap(&mk), before);
    env.check_invariants();
}

#[test]
fn replay_after_proposal_fails_invalid_state() {
    let mut s = setup();
    let r = s.yes();
    s.env.propose_ok(&s.mk.clone(), &r);
    // Same report again, and a newer-nonce report: status is no longer Trading.
    // The exact replay also breaks the nonce rule (nonce 1 <= last 1): either error (§7.1, §5.1).
    let before = s.env.pool_snap(&s.mk);
    let res = s.send(&r);
    assert_err_any(
        &res,
        &["InvalidState", "StaleReport"],
        &ctx("replay of the accepted report"),
    );
    assert_eq!(s.env.pool_snap(&s.mk), before);
    let mut r2 = r.clone();
    r2.nonce = 2;
    s.reject(&r2, "InvalidState", "newer nonce after a proposal");
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    let no = s.env.no_report(&s.mk);
    let mut no = no;
    no.nonce = 3;
    s.reject(&no, "InvalidState", "NO after a YES proposal");
}

#[test]
fn proposed_disputed_and_finalized_markets_reject_reports() {
    let mut s = setup();
    let r = s.yes();
    s.env.propose_ok(&s.mk.clone(), &r);
    let d = s.env.new_wallet(&s.mk, 10 * USDC);
    s.env.dispute_ok(&d, &s.mk.clone());
    let mut r2 = r.clone();
    r2.nonce = 2;
    s.reject(&r2, "InvalidState", "Disputed");
    s.env.admin_resolve_ok(&s.mk.clone(), Outcome::Yes, d.usdc);
    r2.nonce = 3;
    s.reject(&r2, "InvalidState", "Finalized");
}

// ---- check 2: report fields (§5.1 table) ----

#[test]
fn wrong_domain_tag_fails_report_mismatch() {
    let mut s = setup();
    for (name, tag) in [
        ("RPT2", *b"POW_MARKETS_RPT2"),
        ("lower case", *b"pow_markets_rpt1"),
        ("zeros", [0u8; 16]),
    ] {
        let mut r = s.yes();
        r.domain_tag = tag;
        s.reject(&r, "ReportMismatch", &format!("domain tag {name}"));
    }
    s.control_yes();
}

#[test]
fn wrong_program_id_fails_report_mismatch() {
    let mut s = setup();
    for (name, pid) in [
        ("token program", TOKEN_PROGRAM_ID.to_bytes()),
        ("ed25519 program", ED25519_PROGRAM_ID.to_bytes()),
        ("random", Keypair::new().pubkey().to_bytes()),
        ("zeros", [0u8; 32]),
    ] {
        let mut r = s.yes();
        r.program_id = pid;
        s.reject(&r, "ReportMismatch", &format!("program id {name}"));
    }
    s.control_yes();
}

#[test]
fn wrong_market_address_or_id_fails_report_mismatch() {
    let mut s = setup();
    let other = MarketKeys::derive(1);
    let mut r = s.yes();
    r.market = other.market.to_bytes();
    s.reject(
        &r,
        "ReportMismatch",
        "market field = another market's address",
    );
    let mut r = s.yes();
    r.market = s.mk.vault.to_bytes();
    s.reject(&r, "ReportMismatch", "market field = the vault");
    let mut r = s.yes();
    r.market_id = 1;
    s.reject(&r, "ReportMismatch", "market_id 1 for market 0");
    let mut r = s.yes();
    r.market_id = u64::MAX;
    s.reject(&r, "ReportMismatch", "market_id u64::MAX");
    s.control_yes();
}

#[test]
fn report_for_market_a_submitted_to_market_b_fails() {
    // Two markets with the same source and rules hash: only the market binding differs.
    let mut env = Env::ready();
    let a = env.create_market_default();
    let mut args_b = default_market_args(1);
    args_b.rules_hash = env.market(&a).rules_hash;
    let b = env.create_market_args(&args_b);
    env.seed_market(&a, 100 * USDC);
    env.seed_market(&b, 100 * USDC);
    let ra = env.yes_report(&a);
    let bytes = ra.to_bytes();
    let before = env.pool_snap(&b);
    let res = env.propose_raw(&b, &bytes, vec![oracle_sigs(&[0, 1], &bytes)], vec![]);
    assert_err(&res, "ReportMismatch", &ctx("A's report on B"));
    assert_eq!(env.pool_snap(&b), before);
    // A's report still works on A, and B is still Trading.
    env.propose_ok(&a, &ra);
    assert_eq!(env.market(&b).status, MarketStatus::Trading);
    // ...and replaying A's accepted report on B still fails.
    let res = env.propose_raw(&b, &bytes, vec![oracle_sigs(&[0, 1], &bytes)], vec![]);
    assert_err(
        &res,
        "ReportMismatch",
        &ctx("A's accepted report replayed on B"),
    );
    env.check_invariants();
}

#[test]
fn wrong_source_id_or_rules_hash_fails_wrong_source() {
    let mut s = setup();
    for sid in [0u16, 2, u16::MAX] {
        let mut r = s.yes();
        r.source_id = sid;
        s.reject(&r, "WrongSource", &format!("source_id {sid}"));
    }
    let mut r = s.yes();
    r.rules_hash[31] ^= 1;
    s.reject(&r, "WrongSource", "rules_hash one bit off");
    let mut r = s.yes();
    r.rules_hash = [0; 32];
    s.reject(&r, "WrongSource", "rules_hash zeros");
    s.control_yes();
}

#[test]
fn outcome_byte_above_two_fails_invalid_report() {
    let mut s = setup();
    for b in [3u8, 4, 255] {
        let mut r = s.yes();
        r.outcome = b;
        s.reject(&r, "InvalidReport", &format!("outcome byte {b}"));
    }
    s.control_yes();
}

#[test]
fn observed_until_in_the_future_fails_invalid_report() {
    let mut s = setup();
    let now = s.env.now();
    for ou in [now + 1, now + DAY, i64::MAX] {
        let mut r = s.yes();
        r.observed_until = ou;
        s.reject(
            &r,
            "InvalidReport",
            &format!("YES observed_until now + {}", ou.wrapping_sub(now)),
        );
    }
    // NO after window_end with observed_until > now.
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + 10);
    let mut r = s.env.no_report(&s.mk);
    r.observed_until = end + 11;
    s.reject(&r, "InvalidReport", "NO observed_until now + 1");
    s.control_yes();
}

#[test]
fn nonce_zero_fails_stale_report() {
    // §5.1: nonce must be > Market.last_report_nonce, which is 0 on a Trading market, so nonce 0
    // is the reachable StaleReport case. (A nonce below an accepted one cannot reach this check:
    // after a proposal the status is no longer Trading and InvalidState comes first, see
    // `replay_after_proposal_fails_invalid_state`.)
    let mut s = setup();
    assert_eq!(s.env.market(&s.mk).last_report_nonce, 0);
    let mut r = s.yes();
    r.nonce = 0;
    s.reject(&r, "StaleReport", "nonce 0");
    s.control_yes();
}

// ---- check 3: outcome rules (§5.2) ----

#[test]
fn yes_below_threshold_fails_outcome_not_allowed() {
    let mut s = setup();
    for v in [0u32, 1, 299] {
        let now = s.env.now();
        let r = s.env.report(&s.mk, OUTCOME_YES, v, now, 1);
        s.reject(&r, "OutcomeNotAllowed", &format!("YES with {v} mm < 300"));
    }
    // Also after window_end.
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + 1);
    let r = s.env.report(&s.mk, OUTCOME_YES, 299, end, 1);
    s.reject(
        &r,
        "OutcomeNotAllowed",
        "YES below threshold after window_end",
    );
    s.control_yes();
}

#[test]
fn void_report_fails_outcome_not_allowed() {
    let mut s = setup();
    let now = s.env.now();
    let r = s.env.report(&s.mk, OUTCOME_VOID, 0, now, 1);
    s.reject(&r, "OutcomeNotAllowed", "VOID report before window_end");
    // (v0.5: at window_end + 72 h ReportTooLate also applies, so the last valid second is used.)
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + NO_DATA_TIMEOUT - 1);
    let r = s.env.report(&s.mk, OUTCOME_VOID, 0, end, 1);
    s.reject(
        &r,
        "OutcomeNotAllowed",
        "VOID report one second before the no-data timeout",
    );
    s.control_yes();
}

#[test]
fn no_at_or_above_threshold_fails_outcome_not_allowed() {
    let mut s = setup();
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end);
    for v in [300u32, 301, u32::MAX] {
        let r = s.env.report(&s.mk, OUTCOME_NO, v, end, 1);
        s.reject(&r, "OutcomeNotAllowed", &format!("NO with {v} mm"));
    }
    let r = s.env.no_report(&s.mk);
    s.env.propose_ok(&s.mk.clone(), &r);
}

#[test]
fn no_before_window_end_fails_outcome_not_allowed() {
    let mut s = setup();
    let end = s.env.market(&s.mk).window_end;
    for now in [NOW, end - DAY, end - 1] {
        s.env.warp_to(now);
        // observed_until = now (<= now, so only the NO rule is broken).
        let r = s.env.report(&s.mk, OUTCOME_NO, 0, now, 1);
        s.reject(
            &r,
            "OutcomeNotAllowed",
            &format!("NO at window_end - {}", end - now),
        );
    }
    s.env.warp_to(end);
    let r = s.env.no_report(&s.mk);
    s.env.propose_ok(&s.mk.clone(), &r);
}

#[test]
fn no_with_observed_until_before_window_end_fails_outcome_not_allowed() {
    // The source has not published the whole window yet (observed_until < window_end), even
    // though the clock is past window_end.
    let mut s = setup();
    let end = s.env.market(&s.mk).window_end;
    s.env.warp_to(end + DAY);
    for ou in [end - 1, end - DAY, 0] {
        let r = s.env.report(&s.mk, OUTCOME_NO, 10, ou, 1);
        s.reject(
            &r,
            "OutcomeNotAllowed",
            &format!("NO observed_until window_end - {}", end - ou),
        );
    }
    let r = s.env.report(&s.mk, OUTCOME_NO, 10, end, 1);
    s.env.propose_ok(&s.mk.clone(), &r);
}

// ---- check 4: signatures (§5.1) ----

#[test]
fn no_ed25519_instruction_fails_not_enough_signers() {
    let mut s = setup();
    let r = s.yes();
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![], vec![]);
    s.rejected(
        res,
        Some("NotEnoughSigners"),
        "no ed25519 instruction",
        &before,
    );
    s.control_yes();
}

#[test]
fn only_m_minus_one_valid_signers_fails_not_enough_signers() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    for i in 0..3u8 {
        let before = s.env.pool_snap(&s.mk);
        let res = s.send_with(&r, vec![oracle_sigs(&[i], &b)], vec![]);
        s.rejected(
            res,
            Some("NotEnoughSigners"),
            &format!("only signer {i}"),
            &before,
        );
    }
    s.control_yes();
}

#[test]
fn same_signer_twice_counts_once() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    // Twice in one instruction.
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![oracle_sigs(&[0, 0], &b)], vec![]);
    s.rejected(
        res,
        Some("NotEnoughSigners"),
        "signer 0 twice in one ix",
        &before,
    );
    // Once in each of two instructions.
    let res = s.send_with(
        &r,
        vec![oracle_sigs(&[1], &b), oracle_sigs(&[1], &b)],
        vec![],
    );
    s.rejected(
        res,
        Some("NotEnoughSigners"),
        "signer 1 in two ixs",
        &before,
    );
    // Three entries, two distinct: enough for 2-of-3.
    let res = s.send_with(&r, vec![oracle_sigs(&[2, 2, 0], &b)], vec![]);
    assert_ok(&res, &ctx("2, 2, 0"));
    s.env.verify_proposed(&s.mk, &before, &r);
}

#[test]
fn all_signer_combinations_and_layouts_reaching_threshold_work() {
    for (name, layout) in [
        ("0+1 shared", 0u8),
        ("1+2 shared", 1),
        ("0+1+2 shared", 2),
        ("0 and 2 in separate ixs", 3),
        ("0+1 per-entry data blocks", 4),
    ] {
        let mut s = setup();
        let r = s.yes();
        let b = r.to_bytes();
        let pre = match layout {
            0 => vec![oracle_sigs(&[0, 1], &b)],
            1 => vec![oracle_sigs(&[1, 2], &b)],
            2 => vec![oracle_sigs(&[0, 1, 2], &b)],
            3 => vec![oracle_sigs(&[0], &b), oracle_sigs(&[2], &b)],
            _ => vec![ed25519_ix(&[
                SigEntry::signed(&oracle_keypair(0), &b),
                SigEntry::signed(&oracle_keypair(1), &b),
            ])],
        };
        let before = s.env.pool_snap(&s.mk);
        assert_ok(&s.send_with(&r, pre, vec![]), &ctx(name));
        s.env.verify_proposed(&s.mk, &before, &r);
    }
}

#[test]
fn signer_not_in_config_fails_unknown_signer() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let stranger = Keypair::new();
    let fourth = oracle_keypair(3); // deterministic but not configured (only 0..3 are)
    for (name, extra) in [("random key", &stranger), ("oracle_keypair(3)", &fourth)] {
        let before = s.env.pool_snap(&s.mk);
        // Two valid signers plus the unknown one in the same instruction.
        let ix = ed25519_ix_shared(&[&oracle_keypair(0), &oracle_keypair(1), extra], &b);
        let res = s.send_with(&r, vec![ix], vec![]);
        s.rejected(
            res,
            Some("UnknownSigner"),
            &format!("{name} with 2 valid"),
            &before,
        );
        // The unknown signer alone, in its own instruction after a valid one.
        let res = s.send_with(
            &r,
            vec![oracle_sigs(&[0, 1], &b), ed25519_ix_shared(&[extra], &b)],
            vec![],
        );
        s.rejected(
            res,
            Some("UnknownSigner"),
            &format!("{name} in a second ix"),
            &before,
        );
        let res = s.send_with(&r, vec![ed25519_ix_shared(&[extra], &b)], vec![]);
        s.rejected(
            res,
            Some("UnknownSigner"),
            &format!("{name} alone"),
            &before,
        );
    }
    // The admin's key is not an oracle signer either.
    let admin = s.env.admin.insecure_clone();
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(
        &r,
        vec![ed25519_ix_shared(&[&admin, &oracle_keypair(0)], &b)],
        vec![],
    );
    s.rejected(res, Some("UnknownSigner"), "admin key", &before);
    s.control_yes();
}

#[test]
fn forged_signature_fails_the_transaction() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let mut forged = SigEntry::signed(&oracle_keypair(1), &b);
    forged.signature[0] ^= 0x01;
    let ix = ed25519_ix(&[SigEntry::signed(&oracle_keypair(0), &b), forged]);
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![ix], vec![]);
    s.rejected(res, None, "forged signature of signer 1", &before);
    // A signature by signer 0 presented as signer 1's.
    let mut stolen = SigEntry::signed(&oracle_keypair(0), &b);
    stolen.pubkey = oracle_keypair(1).pubkey().to_bytes();
    let ix = ed25519_ix(&[SigEntry::signed(&oracle_keypair(0), &b), stolen]);
    let res = s.send_with(&r, vec![ix], vec![]);
    s.rejected(
        res,
        None,
        "signer 0's signature under signer 1's key",
        &before,
    );
    s.control_yes();
}

#[test]
fn signature_over_different_bytes_fails_invalid_signature_instruction() {
    // Valid signatures (the precompile passes) over a message that is not the submitted report.
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let mut other = r.clone();
    other.nonce = 99;
    let ob = other.to_bytes();
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![oracle_sigs(&[0, 1], &ob)], vec![]);
    s.rejected(
        res,
        Some("InvalidSignatureInstruction"),
        "both over another report",
        &before,
    );
    // One entry over the report, one over another report, in one instruction.
    let ix = ed25519_ix(&[
        SigEntry::signed(&oracle_keypair(0), &b),
        SigEntry::signed(&oracle_keypair(1), &ob),
    ]);
    let res = s.send_with(&r, vec![ix], vec![]);
    s.rejected(
        res,
        Some("InvalidSignatureInstruction"),
        "one entry over other bytes",
        &before,
    );
    // A valid instruction for our report plus an unrelated ed25519 instruction before ours.
    let res = s.send_with(
        &r,
        vec![oracle_sigs(&[0, 1], &b), oracle_sigs(&[2], &[9u8; 175])],
        vec![],
    );
    s.rejected(
        res,
        Some("InvalidSignatureInstruction"),
        "unrelated ed25519 ix before ours",
        &before,
    );
    s.control_yes();
}

#[test]
fn instruction_index_other_than_u16_max_fails_invalid_signature_instruction() {
    // The ed25519 instruction is at transaction index 1 (after the compute-budget instruction), so
    // index 1 points at itself: the precompile verifies it, but §5.1 requires u16::MAX in all
    // three index fields.
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    for field in 0..3 {
        let mut e = SigEntry::signed(&oracle_keypair(1), &b);
        match field {
            0 => e.signature_instruction_index = 1,
            1 => e.public_key_instruction_index = 1,
            _ => e.message_instruction_index = 1,
        }
        let ix = ed25519_ix(&[SigEntry::signed(&oracle_keypair(0), &b), e]);
        let before = s.env.pool_snap(&s.mk);
        let res = s.send_with(&r, vec![ix], vec![]);
        s.rejected(
            res,
            Some("InvalidSignatureInstruction"),
            &format!("index field {field} = 1"),
            &before,
        );
    }
    s.control_yes();
}

#[test]
fn wrong_message_size_fails_invalid_signature_instruction() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    // Signatures over the first 174 bytes (message_data_size 174).
    let short = oracle_sigs(&[0, 1], &b[..174]);
    // Signatures over the report plus one extra byte (message_data_size 176).
    let mut long = b.to_vec();
    long.push(0);
    let long = oracle_sigs(&[0, 1], &long);
    for (name, ix) in [("174 bytes", short), ("176 bytes", long)] {
        let before = s.env.pool_snap(&s.mk);
        let res = s.send_with(&r, vec![ix], vec![]);
        s.rejected(res, Some("InvalidSignatureInstruction"), name, &before);
    }
    s.control_yes();
}

#[test]
fn zero_signature_ed25519_instruction_fails_invalid_signature_instruction() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let empty = Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data: vec![0, 0],
    };
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![oracle_sigs(&[0, 1], &b), empty.clone()], vec![]);
    s.rejected(
        res,
        Some("InvalidSignatureInstruction"),
        "zero-signature ix after a valid one",
        &before,
    );
    let res = s.send_with(&r, vec![empty, oracle_sigs(&[0, 1], &b)], vec![]);
    s.rejected(
        res,
        Some("InvalidSignatureInstruction"),
        "zero-signature ix first",
        &before,
    );
    s.control_yes();
}

#[test]
fn ed25519_instructions_after_ours_are_not_counted() {
    // §5.1: only instructions at an index lower than the current one are examined.
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let before = s.env.pool_snap(&s.mk);
    let res = s.send_with(&r, vec![], vec![oracle_sigs(&[0, 1], &b)]);
    s.rejected(
        res,
        Some("NotEnoughSigners"),
        "signatures only after the program ix",
        &before,
    );
    let res = s.send_with(&r, vec![oracle_sigs(&[0], &b)], vec![oracle_sigs(&[1], &b)]);
    s.rejected(
        res,
        Some("NotEnoughSigners"),
        "second signer only after",
        &before,
    );
    s.control_yes();
}

#[test]
fn threshold_comes_from_config() {
    // 3-of-3: two signers are not enough; 1-of-3: one is.
    for (m, signers, ok) in [
        (3u8, vec![0u8, 1], false),
        (3, vec![0, 1, 2], true),
        (1, vec![2], true),
    ] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.threshold = m;
        assert_ok(&env.try_init_config(&args), "init_config");
        let mk = env.create_market_default();
        env.seed_market(&mk, 10 * USDC);
        let r = env.yes_report(&mk);
        let before = env.pool_snap(&mk);
        let res = env.try_propose(&mk, &r, &signers);
        if ok {
            assert_ok(&res, &ctx(&format!("{}-of-3 with {signers:?}", m)));
            env.verify_proposed(&mk, &before, &r);
        } else {
            assert_err(
                &res,
                "NotEnoughSigners",
                &ctx(&format!("{m}-of-3 with {signers:?}")),
            );
            assert_eq!(env.pool_snap(&mk), before);
        }
    }
}

#[test]
fn five_configured_signers_any_two_of_them() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.oracle_signers = (0..5)
        .map(|i| oracle_keypair(i).pubkey().to_bytes())
        .collect();
    assert_ok(&env.try_init_config(&args), "init_config 2-of-5");
    let mk = env.create_market_default();
    env.seed_market(&mk, 10 * USDC);
    let r = env.yes_report(&mk);
    let before = env.pool_snap(&mk);
    assert_ok(
        &env.try_propose(&mk, &r, &[4, 3]),
        &ctx("signers 4 and 3 of 5"),
    );
    env.verify_proposed(&mk, &before, &r);
}

// ---- accounts ----

#[test]
fn wrong_instructions_sysvar_account_fails() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let fake = Keypair::new().pubkey();
    for (name, acc) in [
        ("clock sysvar", CLOCK_SYSVAR_ID),
        ("random key", fake),
        ("the market", s.mk.market),
        ("ed25519 program", ED25519_PROGRAM_ID),
    ] {
        let proposer = s.env.funded_keypair();
        let mut a = ProposeAccounts::new(proposer.pubkey(), &s.mk);
        a.instructions_sysvar = acc;
        let before = s.env.pool_snap(&s.mk);
        let res = s
            .env
            .send_propose(&proposer, &a, &b, vec![oracle_sigs(&[0, 1], &b)], vec![]);
        s.rejected(res, None, &format!("instructions_sysvar = {name}"), &before);
    }
    s.control_yes();
}

#[test]
fn wrong_config_or_market_account_fails() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let forged_config = s.env.forge_config_copy(|c| c.threshold = 1);
    let forged_market = s.env.forge_market_copy(&s.mk, |_| {});
    for (name, edit) in [
        ("forged config copy with threshold 1", 0u8),
        ("config = market", 1),
        ("forged market copy", 2),
    ] {
        let proposer = s.env.funded_keypair();
        let mut a = ProposeAccounts::new(proposer.pubkey(), &s.mk);
        match edit {
            0 => a.config = forged_config,
            1 => a.config = s.mk.market,
            _ => a.market = forged_market,
        }
        let rb = if edit == 2 {
            let mut rr = r.clone();
            rr.market = forged_market.to_bytes();
            rr.to_bytes()
        } else {
            b
        };
        let sig = if edit == 0 {
            oracle_sigs(&[0], &rb)
        } else {
            oracle_sigs(&[0, 1], &rb)
        };
        let before = s.env.pool_snap(&s.mk);
        let res = s.env.send_propose(&proposer, &a, &rb, vec![sig], vec![]);
        s.rejected(res, None, name, &before);
    }
    s.control_yes();
}

#[test]
fn proposer_must_sign() {
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    let payer = s.env.funded_keypair();
    let proposer = Keypair::new().pubkey();
    let mut a = ProposeAccounts::new(proposer, &s.mk);
    a.proposer_signs = false;
    let before = s.env.pool_snap(&s.mk);
    let res = s
        .env
        .send_propose(&payer, &a, &b, vec![oracle_sigs(&[0, 1], &b)], vec![]);
    s.rejected(res, None, "proposer not a signer", &before);
    s.control_yes();
}

#[test]
fn report_argument_of_wrong_length_fails() {
    // §7.4: the argument is [u8; 175]; a shorter argument cannot deserialise.
    let mut s = setup();
    let r = s.yes();
    let b = r.to_bytes();
    for len in [0usize, 1, 174] {
        let proposer = s.env.funded_keypair();
        let a = ProposeAccounts::new(proposer.pubkey(), &s.mk);
        let ix = propose_resolution_ix_raw(&a, &b[..len]);
        let before = s.env.pool_snap(&s.mk);
        let res = s.env.send(&[oracle_sigs(&[0, 1], &b), ix], &[&proposer]);
        s.rejected(res, None, &format!("{len}-byte report"), &before);
    }
    s.control_yes();
}

// ---- early YES halts trading immediately (§4, §5.2) ----

#[test]
fn early_yes_halts_buy_sell_add_and_mint_but_not_exits() {
    let (mut env, mk, admin) = Env::resolution_market();
    let w = env.new_wallet(&mk, 50 * USDC);
    env.do_mint_set(&w, &mk, 10 * USDC);
    env.do_buy(&w, &mk, Side::Yes, 5 * USDC, 0);
    let end = env.market(&mk).window_end;
    assert!(env.now() < end);
    env.propose_yes_now(&mk);
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    assert_err(
        &env.try_buy(&w, &mk, Side::Yes, USDC, 0),
        "InvalidState",
        "buy after early YES",
    );
    assert_err(
        &env.try_buy(&w, &mk, Side::No, USDC, 0),
        "InvalidState",
        "buy NO after early YES",
    );
    assert_err(
        &env.try_sell(&w, &mk, Side::Yes, 1_000, u64::MAX),
        "InvalidState",
        "sell after early YES",
    );
    assert_err(
        &env.try_add(&w, &mk, USDC, 0, u64::MAX, u64::MAX),
        "InvalidState",
        "add_liquidity after early YES",
    );
    assert_err(
        &env.try_mint_set_w(&w, &mk, USDC),
        "InvalidState",
        "mint_set after early YES",
    );
    env.assert_unchanged(&mk, &w, &pool, &ws);
    // Exits stay open: merge_set and remove_liquidity (§4).
    assert_ok(
        &env.try_merge_set_w(&w, &mk, USDC),
        "merge_set while Proposed",
    );
    env.check_invariants();
    let lp = env.balance(&admin.lp);
    env.do_remove(&admin, &mk, lp / 2, 0, 0);
}

#[test]
fn dispute_deadline_overflow_fails_math_error() {
    // §7.4 propose check 7: `now + Market.dispute_window` must fit in i64. v0.5: check 2 also needs
    // `window_end + NO_DATA_TIMEOUT` to fit and `now` before it, so window_end = i64::MAX - 72 h
    // (the sum is exactly i64::MAX) and a clock in the last 12 h before it.
    let mut env = Env::ready();
    let mut args = default_market_args(0);
    args.window_end = i64::MAX - NO_DATA_TIMEOUT;
    let mk = env.create_market_args(&args);
    env.seed_market(&mk, 10 * USDC);
    let now = i64::MAX - DISPUTE_WINDOW + 1;
    env.warp_to(now);
    let r = env.report(&mk, OUTCOME_YES, 300, now, 1);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_propose(&mk, &r, &[0, 1]),
        "MathError",
        &ctx("deadline overflow"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    // One second earlier the deadline is exactly i64::MAX: accepted.
    env.warp_to(now - 1);
    let r = env.report(&mk, OUTCOME_YES, 300, now - 1, 1);
    env.propose_ok(&mk, &r);
    assert_eq!(env.market(&mk).dispute_deadline, i64::MAX);
}

// =============================================================================================
// v0.5 regression tests (audit L-1, L-2; §5.1, §5.2, §7.4 checks 2, 4, 5)
// =============================================================================================

#[test]
fn yes_observed_until_at_or_before_window_start_fails_outcome_not_allowed() {
    let mut s = setup();
    let start = s.env.market(&s.mk).window_start;
    for ou in [start, start - 1, 0, i64::MIN] {
        let r = s.env.report(&s.mk, OUTCOME_YES, 300, ou, 1);
        s.reject(
            &r,
            "OutcomeNotAllowed",
            &format!(
                "YES observed_until = window_start - {}",
                start.wrapping_sub(ou)
            ),
        );
    }
    // window_start + 1 works.
    let r = s.env.report(&s.mk, OUTCOME_YES, 300, start + 1, 1);
    s.env.propose_ok(&s.mk.clone(), &r);
}

#[test]
fn yes_before_window_start_is_impossible() {
    // A market whose window has not started: observed_until <= now < window_start always breaks
    // the YES rule.
    let mut env = Env::ready();
    let mut args = default_market_args(0);
    args.window_start = NOW + DAY;
    let mk = env.create_market_args(&args);
    env.seed_market(&mk, 10 * USDC);
    let r = env.report(&mk, OUTCOME_YES, 300, NOW, 1);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_propose(&mk, &r, &[0, 1]),
        "OutcomeNotAllowed",
        &ctx("YES before window_start"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    // At exactly window_start the report still covers nothing; one second later it does.
    env.warp_to(NOW + DAY);
    let r = env.report(&mk, OUTCOME_YES, 300, NOW + DAY, 1);
    assert_err(
        &env.try_propose(&mk, &r, &[0, 1]),
        "OutcomeNotAllowed",
        &ctx("YES at window_start"),
    );
    env.warp_to(NOW + DAY + 1);
    let r = env.report(&mk, OUTCOME_YES, 300, NOW + DAY + 1, 1);
    env.propose_ok(&mk, &r);
}

#[test]
fn report_at_window_end_plus_72h_fails_report_too_late_and_void_wins() {
    for outcome in [OUTCOME_YES, OUTCOME_NO] {
        let mut s = setup();
        let m = s.env.market(&s.mk);
        let limit = m.window_end + NO_DATA_TIMEOUT;
        for t in [limit, limit + 1, limit + 30 * DAY] {
            s.env.warp_to(t);
            let r = match outcome {
                OUTCOME_YES => s.env.report(&s.mk, OUTCOME_YES, 300, m.window_end, 1),
                _ => s.env.report(&s.mk, OUTCOME_NO, 0, m.window_end, 1),
            };
            s.reject(
                &r,
                "ReportTooLate",
                &format!("outcome {outcome} at window_end + 72 h + {}", t - limit),
            );
        }
        // At that moment void_market succeeds, and afterwards the market is Finalized (VOID).
        s.env.warp_to(limit);
        let mk = s.mk;
        s.env.void_ok(&mk);
        assert_eq!(s.env.market(&mk).outcome, Some(Outcome::Void));
    }
}

#[test]
fn report_one_second_before_the_limit_is_accepted_and_void_then_fails() {
    for outcome in [OUTCOME_YES, OUTCOME_NO] {
        let mut s = setup();
        let m = s.env.market(&s.mk);
        let t = m.window_end + NO_DATA_TIMEOUT - 1;
        s.env.warp_to(t);
        let caller = s.env.funded_keypair();
        let mk = s.mk;
        assert_err(
            &s.env.try_void(&mk, &caller),
            "TooEarly",
            &ctx("void one second early"),
        );
        let r = match outcome {
            OUTCOME_YES => s.env.report(&mk, OUTCOME_YES, 300, t, 1),
            _ => s.env.report(&mk, OUTCOME_NO, 0, m.window_end, 1),
        };
        s.env.propose_ok(&mk, &r);
        // propose and void never both succeed for the same market (§8.6).
        s.env.warp_to(t + 1);
        assert_err(
            &s.env.try_void(&mk, &caller),
            "InvalidState",
            &ctx("void after the proposal"),
        );
    }
}

#[test]
fn report_too_late_overflow_fails_math_error() {
    // §7.4 propose check 2: `window_end + NO_DATA_TIMEOUT` is a checked sum.
    let mut env = Env::ready();
    let mut args = default_market_args(0);
    args.window_end = i64::MAX - NO_DATA_TIMEOUT + 1;
    let mk = env.create_market_args(&args);
    env.seed_market(&mk, 10 * USDC);
    let r = env.yes_report(&mk);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_propose(&mk, &r, &[0, 1]),
        "MathError",
        &ctx("window_end + 72 h overflows"),
    );
    assert_eq!(env.pool_snap(&mk), before);
}

/// `[ed25519, <other>, propose]` must fail with UnexpectedInstruction and roll back `<other>`.
fn reject_with_instruction_before(
    other: impl Fn(&mut Env, &MarketKeys, &Wallet) -> solana_instruction::Instruction,
    other_first: bool,
    name: &str,
) {
    let (mut env, mk, _) = Env::resolution_market();
    let w = env.new_wallet(&mk, 20 * USDC);
    env.do_mint_set(&w, &mk, 5 * USDC);
    let r = env.yes_report(&mk);
    let b = r.to_bytes();
    let ix = other(&mut env, &mk, &w);
    let sig = oracle_sigs(&[0, 1], &b);
    let pre = if other_first {
        vec![ix, sig]
    } else {
        vec![sig, ix]
    };
    let a = ProposeAccounts::new(w.key(), &mk);
    let kp = w.kp.insecure_clone();
    let (pool, ws) = (env.pool_snap(&mk), env.wallet_snap(&w));
    let lamports = env.lamports(&w.key());
    let res = env.send_propose(&kp, &a, &b, pre, vec![]);
    assert_err(&res, "UnexpectedInstruction", &ctx(name));
    // The whole transaction failed: the earlier instruction did not land either.
    env.assert_unchanged(&mk, &w, &pool, &ws);
    assert!(
        env.lamports(&w.key()) + 100_000 >= lamports,
        "{name}: only the fee is charged"
    );
    // The same report alone (Compute Budget + ed25519 + propose) is accepted.
    env.propose_ok(&mk, &r);
}

#[test]
fn buy_before_propose_in_the_same_transaction_fails_unexpected_instruction() {
    // Audit L-2: a buy at the stale price followed by the proposal.
    reject_with_instruction_before(
        |_, mk, w| buy_ix(&TradeAccounts::new(mk, w, Side::Yes), Side::Yes, USDC, 0),
        false,
        "[ed25519, buy, propose]",
    );
    reject_with_instruction_before(
        |_, mk, w| buy_ix(&TradeAccounts::new(mk, w, Side::Yes), Side::Yes, USDC, 0),
        true,
        "[buy, ed25519, propose]",
    );
    reject_with_instruction_before(
        |_, mk, w| {
            sell_ix(
                &TradeAccounts::new(mk, w, Side::No),
                Side::No,
                1_000,
                u64::MAX,
            )
        },
        false,
        "[ed25519, sell, propose]",
    );
}

#[test]
fn mint_set_before_propose_fails_unexpected_instruction() {
    reject_with_instruction_before(
        |_, mk, w| {
            mint_set_ix(
                &MintSetAccounts::new(w.key(), mk, w.usdc, w.yes, w.no),
                USDC,
            )
        },
        false,
        "[ed25519, mint_set, propose]",
    );
}

#[test]
fn system_transfer_before_propose_fails_unexpected_instruction() {
    reject_with_instruction_before(
        |_, _, w| system_transfer_ix(w.key(), Keypair::new().pubkey(), 10_000_000),
        false,
        "[ed25519, system transfer, propose]",
    );
}

#[test]
fn compute_budget_and_ed25519_before_propose_are_accepted() {
    // Env::send already puts SetComputeUnitLimit at index 0; add SetComputeUnitPrice too, in front
    // of and after the ed25519 instruction.
    for price_first in [true, false] {
        let (mut env, mk, _) = Env::resolution_market();
        let r = env.yes_report(&mk);
        let b = r.to_bytes();
        let sig = oracle_sigs(&[0, 1], &b);
        let pre = if price_first {
            vec![compute_price_ix(1), sig]
        } else {
            vec![sig, compute_price_ix(1)]
        };
        let before = env.pool_snap(&mk);
        let res = env.propose_raw(&mk, &b, pre, vec![]);
        assert_ok(
            &res,
            &ctx(&format!(
                "compute budget + ed25519 (price first: {price_first})"
            )),
        );
        env.verify_proposed(&mk, &before, &r);
    }
}

#[test]
fn instructions_after_propose_are_not_restricted() {
    // §5.1 restricts only lower indices; a later instruction in the same transaction is allowed by
    // the order rule (it then hits its own gates: here merge_set, allowed while Proposed).
    let (mut env, mk, _) = Env::resolution_market();
    let w = env.new_wallet(&mk, 10 * USDC);
    env.do_mint_set(&w, &mk, 2 * USDC);
    let r = env.yes_report(&mk);
    let b = r.to_bytes();
    let a = ProposeAccounts::new(w.key(), &mk);
    let kp = w.kp.insecure_clone();
    let merge = merge_set_ix(
        &MergeSetAccounts::new(w.key(), &mk, w.usdc, w.yes, w.no),
        USDC,
    );
    let before = env.pool_snap(&mk);
    let res = env.send_propose(&kp, &a, &b, vec![oracle_sigs(&[0, 1], &b)], vec![merge]);
    assert_ok(&res, &ctx("propose then merge_set"));
    assert_eq!(env.market(&mk).status, MarketStatus::Proposed);
    assert_eq!(env.balance(&w.usdc), 10 * USDC - 2 * USDC + USDC);
    assert_eq!(env.balance(&mk.vault), before.vault - USDC);
    env.check_invariants();
}

// The "No CPI" half of §5.1 (`get_stack_height() == 1`, else UnexpectedInstruction) needs a second
// on-chain program that CPIs into `propose_resolution` (e.g. buy + propose inside one wrapper
// instruction). Building and deploying such a program is out of scope for these tests, so that rule
// is not exercised here; it must be covered by review of `propose_resolution` (and by a later CPI
// test program if the team adds one).
