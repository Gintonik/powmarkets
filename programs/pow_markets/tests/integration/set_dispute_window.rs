//! SPEC v0.12 §7.7 `set_dispute_window(seconds: i64)`, the `DisputeWindowSet` event, the §4 gate row
//! (works while paused, reads no market), §5.2 (the window is the market's own copy) and §8
//! invariant 16 (the copy rule; `set_dispute_window` changes only `Config.dispute_window`).
//!
//! Written from SPEC.md only. Instruction data and the event bytes are built by hand (see the
//! v0.12 section of `common.rs`).

use crate::common::*;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_signer::Signer;

const W1: i64 = DISPUTE_WINDOW; // 43_200, the default init window (old devnet value)
const W2: i64 = 7_200; // the new devnet value

fn ctx(s: &str) -> String {
    format!("set_dispute_window: {s}")
}

/// Asserts a failed call left everything as it was and logged no event.
#[track_caller]
fn assert_nothing_changed(
    env: &Env,
    r: &litesvm::types::TransactionResult,
    config_before: &[u8],
    world_before: &[(solana_address::Address, Option<Account>)],
    name: &str,
) {
    assert_eq!(
        env.raw_data(&config_pda().0),
        config_before,
        "{name}: Config unchanged"
    );
    assert_eq!(
        &env.world_snapshot()[..],
        world_before,
        "{name}: no market account changed"
    );
    assert!(
        program_data_lines(r).is_empty(),
        "{name}: a failed call logs no `Program data:` line, got {:?}",
        program_data_lines(r)
    );
    env.check_invariants();
}

/// `set_dispute_window(s)` signed and paid by `signer`, with an explicit `config` account.
fn send_as(
    env: &mut Env,
    signer: &Keypair,
    config: solana_address::Address,
    s: i64,
) -> litesvm::types::TransactionResult {
    let ix = set_dispute_window_ix(signer.pubkey(), true, config, s);
    env.send(&[ix], &[signer])
}

/// A deployment with markets in every reachable status, all created at window W1:
/// 0 Created (unseeded), 1 Trading (seeded, with a trader), 2 Proposed (YES at NOW),
/// 3 Disputed (at NOW), 4 Finalized (YES proposed at NOW - W1 - 100, finalised at its deadline).
/// The clock ends at NOW.
fn busy_env() -> Env {
    let mut env = Env::ready();
    let start = NOW - W1 - 100;
    env.warp_to(start);
    let created = env.create_market_default();
    let trading = env.create_market_default();
    env.seed_market(&trading, 100 * USDC);
    let proposed = env.create_market_default();
    env.seed_market(&proposed, 100 * USDC);
    let disputed = env.create_market_default();
    env.seed_market(&disputed, 100 * USDC);
    let finalized = env.create_market_default();
    env.seed_market(&finalized, 100 * USDC);
    // A trader with outcome tokens in the trading market (so balances are not trivial).
    let t = env.new_wallet(&trading, 50 * USDC);
    env.do_buy(&t, &trading, Side::Yes, 10 * USDC, 0);
    env.propose_yes_now(&finalized);
    env.warp_to(start + W1);
    env.finalize_ok(&finalized);
    env.warp_to(NOW);
    env.propose_yes_now(&proposed);
    env.propose_yes_now(&disputed);
    let d = env.new_wallet(&disputed, 70 * USDC);
    env.dispute_ok(&d, &disputed);
    assert_eq!(env.market(&created).status, MarketStatus::Created);
    assert_eq!(env.market(&trading).status, MarketStatus::Trading);
    assert_eq!(env.market(&proposed).status, MarketStatus::Proposed);
    assert_eq!(env.market(&disputed).status, MarketStatus::Disputed);
    assert_eq!(env.market(&finalized).status, MarketStatus::Finalized);
    assert!(env.exists(&disputed.bond_escrow));
    env.check_invariants();
    env
}

// =============================================================================== happy path

#[test]
fn set_dispute_window_happy_path_changes_only_the_window() {
    let mut env = busy_env();
    let key = config_pda().0;
    let config_acc_before = env.account(&key);
    let world_before = env.world_snapshot();
    let admin = env.admin.pubkey();
    let admin_lamports = env.lamports(&admin);
    assert_eq!(env.config().dispute_window, W1);

    let r = env.try_set_dispute_window(W2);
    assert_ok(&r, &ctx("7_200 by the admin"));
    let fee = r.as_ref().unwrap().fee;

    // Config: only the 8 `dispute_window` bytes change; same owner, size and lamports (no rent).
    let config_acc_after = env.account(&key);
    let mut expected = config_acc_before.data.clone();
    expected[CONFIG_DISPUTE_WINDOW_RANGE].copy_from_slice(&W2.to_le_bytes());
    assert_eq!(
        config_acc_after.data, expected,
        "only Config.dispute_window changes"
    );
    assert_eq!(config_acc_after.owner, PROGRAM_ID);
    assert_eq!(
        config_acc_after.lamports, config_acc_before.lamports,
        "Config lamports"
    );
    assert_eq!(config_acc_after.data.len(), config_acc_before.data.len());
    assert_eq!(env.config().dispute_window, W2);

    // Every Market, mint, vault, pool, lp_locked, bond escrow and the fee vault: byte-identical.
    assert_eq!(
        env.world_snapshot(),
        world_before,
        "no other account changes"
    );
    // The admin pays only the transaction fee.
    assert_eq!(
        env.lamports(&admin),
        admin_lamports - fee,
        "admin pays only the fee"
    );
    // Event.
    let lines = program_data_lines(&r);
    assert_eq!(lines.len(), 1, "exactly one Program data line: {lines:?}");
    assert_eq!(
        base64_decode(&lines[0]),
        Some(dispute_window_set_event(W1, W2, &admin))
    );
    env.check_invariants();
}

#[test]
fn set_dispute_window_helper_round_trip() {
    // The checked helper (event, bytes, invariants) through several values.
    let mut env = Env::ready();
    for s in [W2, 1, MAX_DISPUTE_WINDOW, W1, W2] {
        env.set_dispute_window(s);
        assert_eq!(env.config().dispute_window, s);
    }
}

// =============================================================================== bounds

#[test]
fn set_dispute_window_rejects_out_of_bounds_values() {
    let mut env = busy_env();
    for s in [
        0,
        -1,
        i64::MIN,
        i64::MIN + 1,
        -W2,
        MAX_DISPUTE_WINDOW + 1,
        i64::MAX,
    ] {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = env.try_set_dispute_window(s);
        let name = ctx(&format!("seconds = {s}"));
        assert_err(&r, "InvalidDisputeWindow", &name);
        assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    }
    // Control.
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_accepts_the_bounds_1_and_max() {
    let mut env = Env::ready();
    env.set_dispute_window(1);
    assert_eq!(env.config().dispute_window, 1);
    env.set_dispute_window(MAX_DISPUTE_WINDOW);
    assert_eq!(env.config().dispute_window, MAX_DISPUTE_WINDOW);
    // MAX + 1 still fails after MAX was set.
    let r = env.try_set_dispute_window(MAX_DISPUTE_WINDOW + 1);
    assert_err(&r, "InvalidDisputeWindow", &ctx("MAX + 1 after MAX"));
    assert_eq!(env.config().dispute_window, MAX_DISPUTE_WINDOW);
    // 0 fails after 1 was set (no off-by-one around the lower bound).
    env.set_dispute_window(1);
    assert_err(
        &env.try_set_dispute_window(0),
        "InvalidDisputeWindow",
        &ctx("0 after 1"),
    );
    assert_eq!(env.config().dispute_window, 1);
}

// =============================================================================== signer / config

#[test]
fn set_dispute_window_by_non_admin_fails_unauthorized() {
    let mut env = busy_env();
    let attacker = env.funded_keypair();
    for s in [W2, 1, MAX_DISPUTE_WINDOW, W1] {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = send_as(&mut env, &attacker, config_pda().0, s);
        let name = ctx(&format!("non-admin, seconds = {s}"));
        assert_err(&r, "Unauthorized", &name);
        assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    }
    // Two rules broken at once (non-admin and out of bounds): one of the two errors.
    for s in [0, -1, MAX_DISPUTE_WINDOW + 1] {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = send_as(&mut env, &attacker, config_pda().0, s);
        let name = ctx(&format!("non-admin and invalid, seconds = {s}"));
        assert_err_any(&r, &["Unauthorized", "InvalidDisputeWindow"], &name);
        assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    }
    // An oracle signer is not the admin either.
    let oracle = oracle_keypair(0);
    env.svm.airdrop(&oracle.pubkey(), 1_000_000_000).unwrap();
    let r = send_as(&mut env, &oracle, config_pda().0, W2);
    assert_err(&r, "Unauthorized", &ctx("oracle signer"));
    assert_eq!(env.config().dispute_window, W1);
    // Control.
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_admin_must_sign() {
    let mut env = busy_env();
    let payer = env.funded_keypair();
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();
    let ix = set_dispute_window_ix(env.admin.pubkey(), false, config_pda().0, W2);
    let r = env.send(&[ix], &[&payer]);
    let name = ctx("admin key passed but not signing");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    // Control.
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_rejects_forged_config_at_another_address() {
    let mut env = busy_env();
    let attacker = env.funded_keypair();
    let attacker_key = attacker.pubkey();

    // A program-owned copy of Config at a non-PDA address naming the attacker as admin.
    let forged = env.forge_config_copy(|c| c.admin = attacker_key.to_bytes());
    let forged_before = env.raw_data(&forged);
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();
    let r = send_as(&mut env, &attacker, forged, W2);
    let name = ctx("forged copy naming the attacker");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    assert_eq!(
        env.raw_data(&forged),
        forged_before,
        "forged copy unchanged"
    );

    // An exact copy (real admin) at another address, signed by the admin.
    let copy = env.forge_config_copy(|_| {});
    let copy_before = env.raw_data(&copy);
    let admin = env.admin.insecure_clone();
    let r = send_as(&mut env, &admin, copy, W2);
    let name = ctx("exact copy at another address");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    assert_eq!(env.raw_data(&copy), copy_before, "copy unchanged");

    // Some other program-owned account (a Market) passed as config.
    let market0 = MarketKeys::derive(0).market;
    let r = send_as(&mut env, &admin, market0, W2);
    let name = ctx("a Market account as config");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);

    // Control.
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_rejects_config_copy_owned_by_another_program() {
    let mut env = busy_env();
    let admin = env.admin.insecure_clone();
    let real = env.account(&config_pda().0);
    let config_before = real.data.clone();
    let world_before = env.world_snapshot();

    // Copies of the Config data at fresh addresses, owned by other programs.
    for owner in [
        SYSTEM_PROGRAM_ID,
        TOKEN_PROGRAM_ID,
        BPF_UPGRADEABLE_LOADER_ID,
    ] {
        let addr = Keypair::new().pubkey();
        env.svm
            .set_account(
                addr,
                Account {
                    owner,
                    ..real.clone()
                },
            )
            .unwrap();
        let r = send_as(&mut env, &admin, addr, W2);
        let name = ctx(&format!("copy owned by {owner}"));
        assert_fails(&r, &name);
        assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
        assert_eq!(env.account(&addr).data, real.data, "{name}: copy unchanged");
    }

    // The real `["config"]` address itself, but owned by another program (same data).
    let key = config_pda().0;
    env.svm
        .set_account(
            key,
            Account {
                owner: TOKEN_PROGRAM_ID,
                ..real.clone()
            },
        )
        .unwrap();
    let r = send_as(&mut env, &admin, key, W2);
    let name = ctx("config PDA owned by another program");
    assert_fails(&r, &name);
    assert!(program_data_lines(&r).is_empty(), "{name}: no event");
    assert_eq!(env.svm.get_account(&key).unwrap().data, real.data);

    // The real address and owner, wrong account discriminator.
    let mut bad = real.clone();
    bad.data[0] ^= 0xff;
    env.svm.set_account(key, bad.clone()).unwrap();
    let r = send_as(&mut env, &admin, key, W2);
    let name = ctx("config PDA with a wrong discriminator");
    assert_fails(&r, &name);
    assert!(program_data_lines(&r).is_empty(), "{name}: no event");
    assert_eq!(env.svm.get_account(&key).unwrap().data, bad.data);

    // Restore and control.
    env.svm.set_account(key, real).unwrap();
    assert_eq!(env.raw_data(&key), config_before);
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_before_init_config_fails() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let r = send_as(&mut env, &admin, config_pda().0, W2);
    assert_fails(&r, &ctx("no Config yet"));
    assert!(program_data_lines(&r).is_empty());
    // Control.
    env.init_config_default();
    env.set_dispute_window(W2);
}

#[test]
fn set_dispute_window_rejects_truncated_instruction_data() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    for len in [0usize, 4, 7] {
        let mut ix = set_dispute_window_ix(admin.pubkey(), true, config_pda().0, W2);
        ix.data.truncate(8 + len);
        let before = env.raw_data(&config_pda().0);
        let r = env.send(&[ix], &[&admin]);
        let name = ctx(&format!("{len} argument bytes instead of 8"));
        assert_fails(&r, &name);
        assert_eq!(env.raw_data(&config_pda().0), before, "{name}");
        assert!(program_data_lines(&r).is_empty(), "{name}: no event");
    }
    // Control.
    env.set_dispute_window(W2);
}

// =============================================================================== pause

#[test]
fn set_dispute_window_works_while_paused_and_paused_stays_true() {
    let mut env = busy_env();
    env.set_paused(true);
    let world_before = env.world_snapshot();
    env.set_dispute_window(W2);
    let c = env.config();
    assert!(c.paused, "paused stays true");
    assert_eq!(c.dispute_window, W2);
    assert_eq!(env.world_snapshot(), world_before);
    // Bounds and signer rules still apply while paused.
    assert_err(
        &env.try_set_dispute_window(0),
        "InvalidDisputeWindow",
        &ctx("0 while paused"),
    );
    let attacker = env.funded_keypair();
    let r = send_as(&mut env, &attacker, config_pda().0, 1);
    assert_err(&r, "Unauthorized", &ctx("non-admin while paused"));
    assert_eq!(env.config().dispute_window, W2);
    assert!(env.config().paused);
    // Unpausing later leaves the new window in place.
    env.set_paused(false);
    assert_eq!(env.config().dispute_window, W2);
}

// =============================================================================== idempotence

#[test]
fn set_dispute_window_same_value_succeeds_and_emits_the_event() {
    let mut env = busy_env();
    let admin = env.admin.pubkey();
    for s in [W1, W1] {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = env.try_set_dispute_window(s);
        assert_ok(&r, &ctx("same value"));
        assert_eq!(
            env.raw_data(&config_pda().0),
            config_before,
            "same value: Config byte-identical"
        );
        assert_eq!(env.world_snapshot(), world_before);
        let lines = program_data_lines(&r);
        assert_eq!(lines.len(), 1, "same value still emits: {lines:?}");
        assert_eq!(
            base64_decode(&lines[0]),
            Some(dispute_window_set_event(W1, W1, &admin)),
            "old_seconds == new_seconds"
        );
    }
    env.set_dispute_window(W2);
    env.set_dispute_window(W2);
}

// =============================================================================== event

#[test]
fn set_dispute_window_event_bytes_are_exact() {
    let mut env = Env::ready();
    let admin = env.admin.pubkey();
    let disc = event_discriminator("DisputeWindowSet");
    let mut old = W1;
    for new in [W2, 1, MAX_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW, W2, W1] {
        let r = env.try_set_dispute_window(new);
        assert_ok(&r, &ctx(&format!("{old} -> {new}")));
        let all = program_data_lines(&r);
        assert_eq!(
            all.len(),
            1,
            "exactly one Program data line in the tx: {all:?}"
        );
        let ours = program_data_lines_of_pow(&r);
        assert_eq!(ours, all, "the Program data line comes from this program");
        let data = base64_decode(&all[0]).expect("valid base64");
        assert_eq!(data.len(), DISPUTE_WINDOW_SET_EVENT_LEN, "56 bytes");
        assert_eq!(&data[..8], &disc, "sha256(\"event:DisputeWindowSet\")[..8]");
        assert_eq!(&data[8..16], &old.to_le_bytes(), "old_seconds");
        assert_eq!(&data[16..24], &new.to_le_bytes(), "new_seconds");
        assert_eq!(&data[24..56], admin.as_ref(), "admin");
        assert_eq!(data, dispute_window_set_event(old, new, &admin));
        assert_eq!(env.config().dispute_window, new);
        old = new;
    }
}

#[test]
fn set_dispute_window_event_discriminator_is_the_anchor_one() {
    // Guard against a typo in the helper: sha256 of the literal preimage.
    let h = sha256(b"event:DisputeWindowSet");
    assert_eq!(event_discriminator("DisputeWindowSet"), h[..8]);
    let i = sha256(b"global:set_dispute_window");
    assert_eq!(ix_discriminator("set_dispute_window"), i[..8]);
    // Instruction data = discriminator ‖ i64 LE.
    let ix = set_dispute_window_ix(solana_address::Address::default(), true, config_pda().0, -2);
    assert_eq!(ix.data.len(), 16);
    assert_eq!(&ix.data[8..], &(-2i64).to_le_bytes());
    assert_eq!(ix.accounts.len(), 2);
    assert!(ix.accounts[0].is_signer && !ix.accounts[0].is_writable);
    assert!(!ix.accounts[1].is_signer && ix.accounts[1].is_writable);
}

#[test]
fn base64_decoder_matches_known_vectors() {
    assert_eq!(base64_decode("TWFu"), Some(b"Man".to_vec()));
    assert_eq!(base64_decode("TWE="), Some(b"Ma".to_vec()));
    assert_eq!(base64_decode("TQ=="), Some(b"M".to_vec()));
    assert_eq!(base64_decode("+/+/"), Some(vec![0xfb, 0xff, 0xbf]));
    assert_eq!(base64_decode("TQ="), None);
    assert_eq!(base64_decode("T==="), None);
    assert_eq!(base64_decode("TQ==TWFu"), None);
    assert_eq!(base64_decode("TW!u"), None);
}

#[test]
fn set_dispute_window_failures_log_no_event() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let admin = env.admin.insecure_clone();
    let forged = env.forge_config_copy(|_| {});
    let mut results = vec![
        ("0", env.try_set_dispute_window(0)),
        ("-1", env.try_set_dispute_window(-1)),
        ("i64::MIN", env.try_set_dispute_window(i64::MIN)),
        (
            "MAX + 1",
            env.try_set_dispute_window(MAX_DISPUTE_WINDOW + 1),
        ),
        ("i64::MAX", env.try_set_dispute_window(i64::MAX)),
        (
            "non-admin",
            send_as(&mut env, &attacker, config_pda().0, W2),
        ),
        ("forged config", send_as(&mut env, &admin, forged, W2)),
    ];
    let payer = env.funded_keypair();
    let ix = set_dispute_window_ix(admin.pubkey(), false, config_pda().0, W2);
    results.push(("admin not signing", env.send(&[ix], &[&payer])));
    for (name, r) in &results {
        assert_fails(r, &ctx(name));
        assert!(
            program_data_lines(r).is_empty(),
            "{name}: no Program data line on failure, got {:?}",
            program_data_lines(r)
        );
    }
    assert_eq!(env.config().dispute_window, W1, "nothing changed");
}

// =============================================================================== scope (§7.7, §5.2)

/// Market 0 created (and seeded) at W1, then the window is set to `w2`, then the clock moves on and
/// market 0 gets a YES proposal. Returns the env, market 0 and a disputer wallet.
fn trading_then_changed(w2: i64) -> (Env, MarketKeys, Wallet) {
    let (mut env, mk, _) = Env::resolution_market();
    assert_eq!(env.market(&mk).dispute_window, W1);
    env.warp_to(NOW + 60);
    env.set_dispute_window(w2);
    env.warp_to(NOW + 120);
    env.propose_yes_now(&mk);
    let m = env.market(&mk);
    assert_eq!(m.proposed_at, NOW + 120);
    assert_eq!(m.dispute_window, W1, "existing market keeps its window");
    assert_eq!(
        m.dispute_deadline,
        NOW + 120 + W1,
        "dispute_deadline = proposed_at + OLD window"
    );
    let d = env.new_wallet(&mk, 70 * USDC);
    (env, mk, d)
}

#[test]
fn trading_market_proposed_after_the_change_uses_its_old_window() {
    for w2 in [W2, 1, MAX_DISPUTE_WINDOW] {
        let (env, mk, _) = trading_then_changed(w2);
        let m = env.market(&mk);
        assert_eq!(m.dispute_deadline, m.proposed_at + W1, "w2 = {w2}");
        assert_eq!(env.config().dispute_window, w2);
    }
}

#[test]
fn trading_market_proposed_after_the_change_dispute_boundary_follows_old_window() {
    // Shorter new window: the dispute boundary is the OLD-window deadline.
    let (mut env, mk, d) = trading_then_changed(W2);
    let deadline = env.market(&mk).dispute_deadline;
    // Disputing at the deadline (and after it) fails.
    for t in [deadline, deadline + 1] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_dispute(&d, &mk),
            "DisputeWindowClosed",
            &ctx(&format!(
                "dispute at old-window deadline + {}",
                t - deadline
            )),
        );
        assert_eq!(env.pool_snap(&mk), before);
        assert!(!env.exists(&mk.bond_escrow));
    }
    // At deadline - 1 it works.
    env.warp_to(deadline - 1);
    env.dispute_ok(&d, &mk);
    assert_eq!(env.market(&mk).status, MarketStatus::Disputed);

    // Same with the new-window deadline (a separate run): dispute there works too.
    let (mut env, mk, d) = trading_then_changed(W2);
    let p = env.market(&mk).proposed_at;
    env.warp_to(p + W2);
    env.dispute_ok(&d, &mk);
}

#[test]
fn trading_market_proposed_after_the_change_finalize_boundary_follows_old_window() {
    // Shorter new window: finalize is still blocked until the old deadline.
    let (mut env, mk, _) = trading_then_changed(W2);
    let m = env.market(&mk);
    let deadline = m.dispute_deadline;
    for t in [m.proposed_at + W2, m.proposed_at + W2 + 1, deadline - 1] {
        env.warp_to(t);
        let before = env.pool_snap(&mk);
        assert_err(
            &env.try_finalize(&mk),
            "DisputeWindowOpen",
            &ctx(&format!("finalize at deadline - {}", deadline - t)),
        );
        assert_eq!(env.pool_snap(&mk), before);
    }
    env.warp_to(deadline);
    env.finalize_ok(&mk);
    assert_eq!(env.market(&mk).outcome, Some(Outcome::Yes));

    // Longer new window: finalize works at the old deadline (not extended).
    let (mut env, mk, _) = trading_then_changed(MAX_DISPUTE_WINDOW);
    let deadline = env.market(&mk).dispute_deadline;
    env.warp_to(deadline - 1);
    assert_err(
        &env.try_finalize(&mk),
        "DisputeWindowOpen",
        &ctx("finalize at old deadline - 1 (longer new window)"),
    );
    env.warp_to(deadline);
    env.finalize_ok(&mk);
    // And after the deadline as well (separate run).
    let (mut env, mk, _) = trading_then_changed(MAX_DISPUTE_WINDOW);
    let deadline = env.market(&mk).dispute_deadline;
    env.warp_to(deadline + 1);
    env.finalize_ok(&mk);
}

#[test]
fn market_already_proposed_keeps_its_deadline() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let raw_before = env.raw_data(&mk.market);
    let m = env.market(&mk);
    assert_eq!(m.dispute_deadline, NOW + W1);
    env.warp_to(NOW + 30);
    env.set_dispute_window(W2);
    assert_eq!(
        env.raw_data(&mk.market),
        raw_before,
        "Market byte-identical"
    );
    let deadline = m.dispute_deadline;
    // Finalize before the kept deadline fails, also at the new-window moment.
    for t in [NOW + W2, deadline - 1] {
        env.warp_to(t);
        assert_err(
            &env.try_finalize(&mk),
            "DisputeWindowOpen",
            &ctx(&format!("already proposed: finalize at {t}")),
        );
    }
    // Dispute at deadline fails, at deadline - 1 works.
    let d = env.new_wallet(&mk, 70 * USDC);
    env.warp_to(deadline);
    assert_err(
        &env.try_dispute(&d, &mk),
        "DisputeWindowClosed",
        &ctx("already proposed: dispute at the deadline"),
    );
    env.warp_to(deadline - 1);
    env.dispute_ok(&d, &mk);

    // Separate run: finalize exactly at the kept deadline works.
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let deadline = env.market(&mk).dispute_deadline;
    env.set_dispute_window(1);
    env.warp_to(deadline - 1);
    assert_err(
        &env.try_finalize(&mk),
        "DisputeWindowOpen",
        &ctx("already proposed, window set to 1: finalize at deadline - 1"),
    );
    env.warp_to(deadline);
    env.finalize_ok(&mk);
}

#[test]
fn disputed_market_is_unaffected() {
    let (mut env, mk, _) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 70 * USDC);
    env.warp_to(NOW + 10);
    env.dispute_ok(&d, &mk);
    let raw = env.raw_data(&mk.market);
    let esc = env.account(&mk.bond_escrow);
    let ruling_deadline = env.ruling_deadline(&mk);
    env.set_dispute_window(W2);
    assert_eq!(env.raw_data(&mk.market), raw);
    assert_eq!(env.account(&mk.bond_escrow), esc);
    assert_eq!(env.ruling_deadline(&mk), ruling_deadline);
    // The ruling deadline still counts from disputed_at.
    env.warp_to(ruling_deadline);
    let r = env.try_admin_resolve(&mk, Outcome::Yes, d.usdc);
    assert_ok(
        &r,
        &ctx("admin_resolve at the ruling deadline after the change"),
    );
    env.check_invariants();
}

#[test]
fn market_created_after_the_change_gets_the_new_window() {
    let (mut env, a, _) = Env::resolution_market();
    env.set_dispute_window(W2);
    let b = env.create_market_default();
    assert_eq!(env.market(&b).dispute_window, W2, "B copies the new value");
    assert_eq!(env.market(&a).dispute_window, W1, "A keeps the old value");
    env.seed_market(&b, 100 * USDC);
    env.warp_to(NOW + 500);
    env.propose_yes_now(&b);
    env.propose_yes_now(&a);
    let mb = env.market(&b);
    let ma = env.market(&a);
    assert_eq!(mb.proposed_at, NOW + 500);
    assert_eq!(mb.dispute_deadline, NOW + 500 + W2, "B: proposed_at + W2");
    assert_eq!(ma.dispute_deadline, NOW + 500 + W1, "A: proposed_at + W1");

    // B: dispute at its deadline fails, finalize before it fails, at it works.
    let d = env.new_wallet(&b, 70 * USDC);
    env.warp_to(mb.dispute_deadline - 1);
    assert_err(
        &env.try_finalize(&b),
        "DisputeWindowOpen",
        &ctx("B: finalize at deadline - 1"),
    );
    env.warp_to(mb.dispute_deadline);
    assert_err(
        &env.try_dispute(&d, &b),
        "DisputeWindowClosed",
        &ctx("B: dispute at deadline"),
    );
    env.finalize_ok(&b);
    // A at the same moment: still open.
    assert_err(
        &env.try_finalize(&a),
        "DisputeWindowOpen",
        &ctx("A at B's deadline"),
    );
    env.warp_to(ma.dispute_deadline);
    env.finalize_ok(&a);
}

#[test]
fn market_created_after_setting_one_second_finalizes_one_second_after_the_proposal() {
    let mut env = Env::ready();
    env.set_dispute_window(1);
    let mk = env.create_market_default();
    assert_eq!(env.market(&mk).dispute_window, 1);
    env.seed_market(&mk, 100 * USDC);
    env.propose_yes_now(&mk);
    let p = env.market(&mk).proposed_at;
    assert_eq!(env.market(&mk).dispute_deadline, p + 1);
    // At proposed_at: finalize fails, dispute works (separate run below).
    assert_err(
        &env.try_finalize(&mk),
        "DisputeWindowOpen",
        &ctx("1 s window: finalize at proposed_at"),
    );
    env.warp_to(p + 1);
    env.finalize_ok(&mk);

    let mut env = Env::ready();
    env.set_dispute_window(1);
    let mk = env.create_market_default();
    env.seed_market(&mk, 100 * USDC);
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 70 * USDC);
    env.dispute_ok(&d, &mk);
}

/// Audit I1: with a 1 s window, `dispute` one second after the proposal (= the deadline) is
/// already closed (the exact-T cases are in the test above).
#[test]
fn one_second_window_dispute_at_proposed_at_plus_one_is_closed() {
    let mut env = Env::ready();
    env.set_dispute_window(1);
    let mk = env.create_market_default();
    assert_eq!(env.market(&mk).dispute_window, 1);
    env.seed_market(&mk, 100 * USDC);
    env.propose_yes_now(&mk);
    let p = env.market(&mk).proposed_at;
    assert_eq!(env.market(&mk).dispute_deadline, p + 1);
    let d = env.new_wallet(&mk, 70 * USDC);
    env.warp_to(p + 1);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_dispute(&d, &mk),
        "DisputeWindowClosed",
        &ctx("1 s window: dispute at proposed_at + 1"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    assert!(!env.exists(&mk.bond_escrow));
    assert_eq!(env.market(&mk).status, MarketStatus::Proposed);
    env.check_invariants();
    // Finalize works at that same second.
    env.finalize_ok(&mk);
    env.check_invariants();
}

/// Audit I1: a market created under the maximum window (604_800 s) cannot finalize at
/// deadline - 1 and finalizes at the deadline exactly.
#[test]
fn max_window_market_finalizes_exactly_at_the_deadline() {
    assert_eq!(MAX_DISPUTE_WINDOW, 604_800);
    let mut env = Env::ready();
    env.set_dispute_window(MAX_DISPUTE_WINDOW);
    let mk = env.create_market_default();
    assert_eq!(env.market(&mk).dispute_window, MAX_DISPUTE_WINDOW);
    env.seed_market(&mk, 100 * USDC);
    env.propose_yes_now(&mk);
    let m = env.market(&mk);
    let deadline = m.dispute_deadline;
    assert_eq!(deadline, m.proposed_at + 604_800);
    env.warp_to(deadline - 1);
    let before = env.pool_snap(&mk);
    assert_err(
        &env.try_finalize(&mk),
        "DisputeWindowOpen",
        &ctx("604_800 s window: finalize at deadline - 1"),
    );
    assert_eq!(env.pool_snap(&mk), before);
    env.warp_to(deadline);
    env.finalize_ok(&mk);
    assert_eq!(env.market(&mk).outcome, Some(Outcome::Yes));
    env.check_invariants();
}

#[test]
fn every_market_keeps_the_window_of_its_creation_time() {
    let mut env = Env::ready();
    let windows = [W1, W2, 1, MAX_DISPUTE_WINDOW, W2];
    let mut markets = Vec::new();
    for (i, &w) in windows.iter().enumerate() {
        if i > 0 {
            env.set_dispute_window(w);
        }
        let mk = env.create_market_default();
        env.seed_market(&mk, 100 * USDC);
        markets.push((mk, w));
        for (m, mw) in &markets {
            assert_eq!(env.market(m).dispute_window, *mw, "market {}", m.id);
        }
    }
    // Change again after all were created; then propose all.
    env.set_dispute_window(3_600);
    env.warp_to(NOW + 1_000);
    for (mk, w) in &markets {
        env.propose_yes_now(mk);
        let m = env.market(mk);
        assert_eq!(m.dispute_window, *w);
        assert_eq!(m.dispute_deadline, NOW + 1_000 + *w, "market {}", mk.id);
    }
    env.check_invariants();
}

// =============================================================================== invariant 16 / isolation

/// Harness self-test (§8.16 bookkeeping): a market created by a raw `create_market_ix` through
/// `Env::send` (not `create_market_with`) is recorded with the pre-transaction Config window, and
/// `check_invariants` compares the market against that record even after the window changes.
#[test]
fn raw_create_market_is_recorded_with_the_creation_time_window() {
    let mut env = Env::ready();
    env.set_dispute_window(W2);
    let admin = env.admin.insecure_clone();
    let args = default_market_args(0);
    let mk = MarketKeys::derive(0);
    let a = CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk);
    assert_ok(
        &env.send(&[create_market_ix(&a, &args)], &[&admin]),
        &ctx("raw create_market"),
    );
    assert!(
        env.creation_windows.borrow().contains(&(mk.market, W2)),
        "send records the creation-time window"
    );
    env.markets.push(mk);
    let p = MarketParams::of(&env.market(&mk)).bytes();
    env.params.push((mk.market, p));
    env.set_dispute_window(MAX_DISPUTE_WINDOW);
    env.check_invariants();
    assert_eq!(env.market(&mk).dispute_window, W2);
}

#[test]
fn set_dispute_window_leaves_every_other_account_byte_identical() {
    let mut env = busy_env();
    let key = config_pda().0;
    for s in [W2, 1, MAX_DISPUTE_WINDOW, W1] {
        let config_before = env.raw_data(&key);
        let world_before = env.world_snapshot();
        env.set_dispute_window(s);
        let config_after = env.raw_data(&key);
        assert_eq!(config_after.len(), config_before.len());
        for (i, (a, b)) in config_before.iter().zip(config_after.iter()).enumerate() {
            if !CONFIG_DISPUTE_WINDOW_RANGE.contains(&i) {
                assert_eq!(a, b, "Config byte {i} changed (seconds = {s})");
            }
        }
        assert_eq!(
            &config_after[CONFIG_DISPUTE_WINDOW_RANGE],
            &s.to_le_bytes(),
            "Config.dispute_window bytes"
        );
        assert_eq!(
            env.world_snapshot(),
            world_before,
            "Markets, vaults, pools, fee vault, mints unchanged (seconds = {s})"
        );
    }
}

#[test]
fn existing_markets_still_work_normally_after_the_change() {
    // The busy deployment keeps trading, exits and resolution after the change, by its own windows.
    let mut env = busy_env();
    env.set_dispute_window(W2);
    let trading = MarketKeys::derive(1);
    let proposed = MarketKeys::derive(2);
    let t = env.new_wallet(&trading, 30 * USDC);
    env.do_buy(&t, &trading, Side::No, 5 * USDC, 0);
    let deadline = env.market(&proposed).dispute_deadline;
    assert_eq!(deadline, NOW + W1);
    env.warp_to(NOW + W2);
    assert_err(
        &env.try_finalize(&proposed),
        "DisputeWindowOpen",
        &ctx("proposed market at NOW + W2"),
    );
    env.warp_to(deadline);
    env.finalize_ok(&proposed);
    env.check_invariants();
}

// =============================================================================== errors / IDL

#[test]
fn error_numbers_are_unchanged_by_v0_12() {
    // §7.7: no new error; the list (and so every number) is unchanged.
    assert_eq!(pow_error_code("Unauthorized"), Some(6000));
    assert_eq!(pow_error_code("InvalidDisputeWindow"), Some(6011));
    assert_eq!(POW_ERRORS.last(), Some(&"InvalidTokenMetadata"));
    assert_eq!(pow_error_code("InvalidTokenMetadata"), Some(6037));
    assert_eq!(POW_ERRORS.len(), 38);
    // And the program reports those numbers for this instruction (assert_err checks the code).
    let mut env = Env::ready();
    let r = env.try_set_dispute_window(0);
    assert_custom_code(&r, "InvalidDisputeWindow", 6011, &ctx("0"));
    let attacker = env.funded_keypair();
    let r = send_as(&mut env, &attacker, config_pda().0, W2);
    assert_custom_code(&r, "Unauthorized", 6000, &ctx("non-admin"));
}

/// Whitespace-free IDL text (`target/idl/pow_markets.json`, written by `anchor build`).
fn idl_compact() -> String {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let path = manifest.join("../../target/idl/pow_markets.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}. run scripts/build-program.sh first",
            path.display()
        )
    });
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

fn bytes_json(b: &[u8]) -> String {
    let parts: Vec<String> = b.iter().map(|x| x.to_string()).collect();
    format!("[{}]", parts.join(","))
}

/// The `"type":"..."` string that follows `"name":"<field>"` in `text` (first occurrence).
fn field_type<'a>(text: &'a str, field: &str) -> Option<(usize, &'a str)> {
    let at = text.find(&format!("\"name\":\"{field}\""))?;
    let rest = &text[at..];
    let t = rest.find("\"type\":\"")? + "\"type\":\"".len();
    let end = rest[t..].find('"')?;
    Some((at, &rest[t..t + end]))
}

#[test]
fn idl_lists_the_instruction_and_the_event() {
    // §7.7: "The event appears in the IDL (`events`)." Plus the instruction's interface.
    let idl = idl_compact();

    // Instruction: discriminator, accounts (admin signer and not writable, then config writable), args.
    let start = idl
        .find("{\"name\":\"set_dispute_window\"")
        .expect("IDL: instruction set_dispute_window");
    let rest = &idl[start..];
    let args_pos = rest.find("\"args\":[").expect("IDL: args");
    let args_close = rest[args_pos..].find(']').expect("IDL: args end");
    let ix = &rest[..args_pos + args_close + 1];
    let disc = bytes_json(&ix_discriminator("set_dispute_window"));
    assert!(
        ix.contains(&format!("\"discriminator\":{disc}")),
        "IDL: instruction discriminator {disc} in {ix}"
    );
    assert!(
        ix.ends_with("\"args\":[{\"name\":\"seconds\",\"type\":\"i64\"}]"),
        "IDL: args (seconds: i64) in {ix}"
    );
    let acc_start = ix.find("\"accounts\":[").expect("IDL: accounts") + "\"accounts\":[".len();
    let acc_end = ix.rfind("],\"args\"").expect("IDL: end of accounts");
    let accounts = &ix[acc_start..acc_end];
    let admin_obj_end = accounts.find('}').expect("admin object");
    let admin_obj = &accounts[..=admin_obj_end];
    assert!(
        admin_obj.starts_with("{\"name\":\"admin\"") && admin_obj.contains("\"signer\":true"),
        "IDL: first account is admin, signer: {admin_obj}"
    );
    assert!(
        !admin_obj.contains("\"writable\":true"),
        "IDL: admin is not writable: {admin_obj}"
    );
    let after_admin = &accounts[admin_obj_end + 1..];
    assert!(
        after_admin.starts_with(",{\"name\":\"config\""),
        "IDL: second account is config: {after_admin}"
    );
    assert!(
        after_admin.contains("\"writable\":true") && !after_admin.contains("\"signer\":true"),
        "IDL: config is writable, not a signer: {after_admin}"
    );
    assert_eq!(
        accounts.matches("{\"name\":").count(),
        2,
        "IDL: exactly two accounts: {accounts}"
    );

    // Event: name and discriminator in `events`.
    let ev_start = idl.find("\"events\":[").expect("IDL: events section");
    let events = &idl[ev_start..];
    let ev_disc = bytes_json(&event_discriminator("DisputeWindowSet"));
    assert!(
        events.contains(&format!(
            "{{\"name\":\"DisputeWindowSet\",\"discriminator\":{ev_disc}}}"
        )),
        "IDL: event DisputeWindowSet with discriminator {ev_disc}"
    );

    // Type: a struct with fields old_seconds: i64, new_seconds: i64, admin: pubkey, in that order.
    let types_start = idl.find("\"types\":[").expect("IDL: types section");
    let types = &idl[types_start..];
    let ty_start = types
        .find("{\"name\":\"DisputeWindowSet\"")
        .expect("IDL: type DisputeWindowSet");
    let ty = &types[ty_start..];
    let fields_start = ty.find("\"fields\":[").expect("IDL: struct fields");
    let fields = &ty[fields_start..];
    let (a, ta) = field_type(fields, "old_seconds").expect("field old_seconds");
    let (b, tb) = field_type(fields, "new_seconds").expect("field new_seconds");
    let (c, tc) = field_type(fields, "admin").expect("field admin");
    assert_eq!((ta, tb, tc), ("i64", "i64", "pubkey"), "IDL: field types");
    assert!(
        a < b && b < c,
        "IDL: field order old_seconds, new_seconds, admin"
    );
}
